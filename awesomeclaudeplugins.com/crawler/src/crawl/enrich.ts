import type { Database, SQLQueryBindings, Statement } from 'bun:sqlite'
import type { GitHubGraphQLMarketplaceBlob } from '../github/client.js'
import { GitHubFatalError, type GitHubGraphQLRepo, type GitHubReader, type GitHubRepo, type RepoResult } from '../github/client.js'
import { isValidGitHubPathSegment, parseGitHubOwnerUrl } from '../github/identifiers.js'
import {
  MARKETPLACE_INVALID_CONTENT_CACHE_VERSION,
  MARKETPLACE_PARSER_VERSION,
  MarketplaceFormatError,
  parseMarketplace,
} from '../github/marketplace.js'
import { parsePluginSummariesJson, serializePluginSummaries } from '../github/pluginSummaries.js'
import type { GitHubRetryReason } from '../github/rateBudget.js'
import { parseRepositoryUrl } from '../github/repositoryUrl.js'
import { STANDALONE_PLUGIN_PARSER_VERSION } from '../github/standalonePlugin.js'
import type { Log } from '../logging.js'
import { recordRejectedCandidate } from '../storage/rejectedCandidates.js'
import {
  BLOCKED_REPOSITORY_RECHECK_INTERVAL_MS,
  clearRepositoryBlocked,
  deleteById,
  deleteCanonicalRows,
  type EnrichmentFields,
  getRepositoryById,
  isBlockedRepositoryCandidate,
  listForEnrichment,
  markRepositoryBlocked,
  prepareEnrichedUpdate,
  type RepositoryRow,
  rebindCanonicalUrl,
  updateEnriched,
} from '../storage/repositories.js'
import {
  advanceRunPhase,
  getRun,
  getSetting,
  prepareRunErrorWriter,
  recordRunError,
  runWhileActive,
  setSetting,
  startRunPhase,
} from '../storage/runs.js'

export type EnrichmentCounts = {
  updated: number
  unchangedOnError: number
  newReady: number
  newIncomplete: number
  deleted404: number
  deletedBlankUrl: number
  conclusive: number
  warnings: number
  deferredCandidates: number
  readyRefreshSelected: number
  readyRefreshSkipped: number
  pendingQueueBefore: number
  pendingQueueSelected: number
  pendingQueueAfter: number
  /** Discovery timestamp, not time spent waiting for enrichment. */
  oldestPendingCreatedAt: string | null
  pendingQueueHealth?: PendingQueueHealth
  knownInvalidSkipped?: number
}

export const MAX_PENDING_CANDIDATES_PER_RUN = 3000
export const MAX_READY_REFRESH_CANDIDATES_PER_RUN = 10000
const PENDING_CANDIDATE_CURSOR_SETTING = 'enrichment_pending_candidate_cursor'
const READY_REFRESH_CURSOR_SETTING = 'enrichment_ready_refresh_cursor'

/**
 * Refresh a bounded, rotating cohort of already-enriched repositories each day.
 * The persistent cursor prevents permanently failing low-id repositories from
 * starving the rest of the catalog. New/incomplete rows have a separate budget.
 */
function selectReadyRefreshIds(db: Database, cursor: number, limit: number): number[] {
  if (limit === 0) return []
  const after = db
    .prepare('SELECT id FROM repositories WHERE plugins_count IS NOT NULL AND id > ? ORDER BY id LIMIT ?')
    .all(cursor, limit) as Array<{ id: number }>
  const ids = after.map(({ id }) => id)
  const remaining = limit - ids.length
  if (remaining > 0 && cursor > 0) {
    const before = db
      .prepare('SELECT id FROM repositories WHERE plugins_count IS NOT NULL AND id <= ? ORDER BY id LIMIT ?')
      .all(cursor, remaining) as Array<{ id: number }>
    ids.push(...before.map(({ id }) => id))
  }
  return ids
}

// Use the same identity and strict TTL boundary as isBlockedRepositoryCandidate.
// Materialize blocked identities once per query instead of scanning them for every pending row.
const BLOCKED_PENDING = `
  (COALESCE(r.html_url COLLATE NOCASE IN (
    SELECT b.html_url FROM repositories b
    WHERE b.blocked_at IS NOT NULL AND julianday(b.blocked_at) > julianday(?) AND b.html_url IS NOT NULL
  ), 0) OR COALESCE(r.github_node_id IN (
    SELECT b.github_node_id FROM repositories b
    WHERE b.blocked_at IS NOT NULL AND julianday(b.blocked_at) > julianday(?) AND b.github_node_id IS NOT NULL
  ), 0))
`
const KNOWN_INVALID_MARKETPLACE = `
  r.marketplace_failed_oid IS NOT NULL AND r.marketplace_failed_parser_version IS NOT NULL
    AND r.marketplace_failed_parser_version = ?
`
// A known-invalid standalone manifest has a bounded cooldown, not permanent exclusion.
// Its parser version and conditional validator are checked again after the cooldown.
const STANDALONE_INVALID_RECHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000
const KNOWN_INVALID_STANDALONE = `
  r.plugin_manifest_failed_parser_version IS NOT NULL AND r.plugin_manifest_failed_parser_version = ?
    AND COALESCE(julianday(r.plugin_manifest_failed_checked_at) > julianday(?), 0)
`
const ACTIVE_PENDING = `
  r.plugins_count IS NULL AND NOT (${BLOCKED_PENDING}) AND NOT (${KNOWN_INVALID_MARKETPLACE})
    AND NOT (${KNOWN_INVALID_STANDALONE})
`

function pendingQueueBindings(at: string): [string, string, number, number, string] {
  const blockedCutoff = new Date(Date.parse(at) - BLOCKED_REPOSITORY_RECHECK_INTERVAL_MS).toISOString()
  return [
    blockedCutoff,
    blockedCutoff,
    MARKETPLACE_INVALID_CONTENT_CACHE_VERSION,
    STANDALONE_PLUGIN_PARSER_VERSION,
    new Date(Date.parse(at) - STANDALONE_INVALID_RECHECK_INTERVAL_MS).toISOString(),
  ]
}

function selectPendingCandidateIds(db: Database, cursor: number, limit: number, at: string): number[] {
  if (limit === 0) return []
  const bindings = pendingQueueBindings(at)
  const after = db
    .prepare(`SELECT r.id FROM repositories r WHERE ${ACTIVE_PENDING} AND r.id > ? ORDER BY r.id LIMIT ?`)
    .all(...bindings, cursor, limit) as Array<{ id: number }>
  const ids = after.map(({ id }) => id)
  const remaining = limit - ids.length
  if (remaining > 0 && cursor > 0) {
    const before = db
      .prepare(`SELECT r.id FROM repositories r WHERE ${ACTIVE_PENDING} AND r.id <= ? ORDER BY r.id LIMIT ?`)
      .all(...bindings, cursor, remaining) as Array<{ id: number }>
    ids.push(...before.map(({ id }) => id))
  }
  return ids
}

/** Count exactly the active pool eligible for the rotating per-run cap. */
function snapshotPendingCandidateQueue(db: Database, at: string): { count: number; oldestCreatedAt: string | null } {
  return db
    .prepare(`SELECT COUNT(*) AS count, MIN(r.createdAt) AS oldestCreatedAt FROM repositories r WHERE ${ACTIVE_PENDING}`)
    .get(...pendingQueueBindings(at)) as { count: number; oldestCreatedAt: string | null }
}

type PendingQueueHealth = {
  blockedCooldown: number
  knownInvalidMarketplace: number
  knownInvalidStandalone: number
  oldestActivePendingSince: string | null
  oldestActivePendingAgeDays: number | null
  p50PendingAgeDays: number | null
  p95PendingAgeDays: number | null
  pendingOlderThan30Days: number
  pendingAgeEstimated: number
  oldestActiveCandidates: Array<{
    id: number
    repositoryUrl: string | null
    createdAt: string
    pendingSince: string | null
    pendingSinceEstimated: number
    recentErrors: Array<{ errorType: string; occurredAt: string }>
  }>
}

type PendingCooldownCounts = Pick<PendingQueueHealth, 'blockedCooldown' | 'knownInvalidMarketplace' | 'knownInvalidStandalone'>

function pendingCooldownCounts(db: Database, at: string): PendingCooldownCounts {
  const buckets = db
    .prepare(`
      SELECT CASE
        WHEN ${BLOCKED_PENDING} THEN 'blockedCooldown'
        WHEN ${KNOWN_INVALID_MARKETPLACE} THEN 'knownInvalidMarketplace'
        WHEN ${KNOWN_INVALID_STANDALONE} THEN 'knownInvalidStandalone'
        ELSE 'active'
      END AS bucket, COUNT(*) AS count
      FROM repositories r WHERE r.plugins_count IS NULL
      GROUP BY bucket
    `)
    .all(...pendingQueueBindings(at)) as Array<{ bucket: keyof PendingCooldownCounts | 'active'; count: number }>
  const counts: PendingCooldownCounts = { blockedCooldown: 0, knownInvalidMarketplace: 0, knownInvalidStandalone: 0 }
  for (const { bucket, count } of buckets) {
    if (bucket !== 'active') counts[bucket] = count
  }
  return counts
}

function pendingQueueHealth(db: Database, at: string): PendingQueueHealth {
  const bindings = pendingQueueBindings(at)
  const oldest = db
    .prepare(`
      SELECT r.id, r.html_url AS repositoryUrl, r.createdAt, r.pending_since AS pendingSince,
        r.pending_since_estimated AS pendingSinceEstimated
      FROM repositories r WHERE ${ACTIVE_PENDING}
      ORDER BY julianday(r.pending_since), r.id LIMIT 20
    `)
    .all(...bindings) as Array<{
    id: number
    repositoryUrl: string | null
    createdAt: string
    pendingSince: string | null
    pendingSinceEstimated: number
  }>
  const recentErrors = db.prepare(`
    SELECT error_type AS errorType, occurred_at AS occurredAt FROM run_errors
    WHERE repository_id = ? AND phase = 'enrich' ORDER BY id DESC LIMIT 3
  `)
  const ages = db
    .prepare(`
      SELECT MAX(0, julianday(?) - julianday(r.pending_since)) AS ageDays, r.pending_since_estimated AS estimated
      FROM repositories r WHERE ${ACTIVE_PENDING} AND julianday(r.pending_since) IS NOT NULL
      ORDER BY ageDays
    `)
    .all(at, ...bindings) as Array<{ ageDays: number; estimated: number }>
  const percentile = (fraction: number) => {
    const age = ages[Math.ceil(ages.length * fraction) - 1]?.ageDays
    return age === undefined ? null : Math.round(age * 100) / 100
  }
  return {
    ...pendingCooldownCounts(db, at),
    oldestActivePendingSince: oldest[0]?.pendingSince ?? null,
    oldestActivePendingAgeDays: percentile(1),
    p50PendingAgeDays: percentile(0.5),
    p95PendingAgeDays: percentile(0.95),
    pendingOlderThan30Days: ages.filter(({ ageDays }) => ageDays > 30).length,
    pendingAgeEstimated: ages.filter(({ estimated }) => estimated === 1).length,
    oldestActiveCandidates: oldest.map((row) => ({
      ...row,
      recentErrors: recentErrors.all(row.id) as Array<{ errorType: string; occurredAt: string }>,
    })),
  }
}

type EnrichmentWriteBatch = {
  operations: Array<() => void>
  recordError: ReturnType<typeof prepareRunErrorWriter>
  updateEnriched: ReturnType<typeof prepareEnrichedUpdate>
  deleteRepository: Statement<unknown, SQLQueryBindings[]>
  clearMarketplaceFailure: Statement<unknown, SQLQueryBindings[]>
  clearMarketplaceEtag: Statement<unknown, SQLQueryBindings[]>
  setMarketplaceFailure: Statement<unknown, SQLQueryBindings[]>
  clearRepositoryIdentity: Statement<unknown, SQLQueryBindings[]>
  markBlocked: Statement<unknown, SQLQueryBindings[]>
}

function createEnrichmentWriteBatch(db: Database): EnrichmentWriteBatch {
  return {
    operations: [],
    recordError: prepareRunErrorWriter(db),
    updateEnriched: prepareEnrichedUpdate(db),
    deleteRepository: db.prepare('DELETE FROM repositories WHERE id = ?'),
    clearMarketplaceFailure: db.prepare(
      'UPDATE repositories SET marketplace_failed_oid = NULL, marketplace_failed_parser_version = NULL WHERE id = ?',
    ),
    clearMarketplaceEtag: db.prepare('UPDATE repositories SET marketplace_etag = NULL WHERE id = ?'),
    setMarketplaceFailure: db.prepare(
      'UPDATE repositories SET marketplace_failed_oid = ?, marketplace_failed_parser_version = ? WHERE id = ?',
    ),
    clearRepositoryIdentity: db.prepare(`
      UPDATE repositories SET
        owner = NULL,
        owner_url = NULL,
        repo_name = NULL,
        github_node_id = COALESCE(?, github_node_id),
        repository_etag = COALESCE(?, repository_etag),
        updatedAt = ?
      WHERE id = ?
    `),
    markBlocked: db.prepare(`
      UPDATE repositories SET
        blocked_at = ?,
        blocked_reason = ?,
        repository_etag = NULL,
        marketplace_etag = NULL,
        plugin_manifest_etag = NULL,
        last_health_check_at = COALESCE(last_health_check_at, ?),
        updatedAt = ?
      WHERE id = ? OR (html_url = ? COLLATE NOCASE OR (github_node_id IS NOT NULL AND github_node_id = ?))
    `),
  }
}

function persistEnrichmentWrite(db: Database, runId: string, batch: EnrichmentWriteBatch | undefined, operation: () => void): void {
  if (batch) batch.operations.push(operation)
  else runWhileActive(db, runId, operation)
}

function commitEnrichmentWriteBatch(db: Database, runId: string, batch: EnrichmentWriteBatch): void {
  if (batch.operations.length === 0) return
  runWhileActive(db, runId, () => {
    for (const operation of batch.operations) operation()
  })
}

function wasReady(row: RepositoryRow): boolean {
  if (!row.html_url) return false
  const identity = parseRepositoryUrl(row.html_url)
  return (
    identity !== null &&
    row.owner === identity.owner &&
    row.repo_name === identity.repo &&
    row.owner_url === `https://github.com/${identity.owner}` &&
    [row.stargazers_count, row.forks_count, row.subscribers_count].every(
      (value) => Number.isSafeInteger(value) && value !== null && value >= 0,
    ) &&
    (row.plugins_count === null || (Number.isSafeInteger(row.plugins_count) && row.plugins_count >= 0))
  )
}

type CanonicalIdentity = {
  htmlUrl: string
  owner: string
  ownerUrl: string
  repo: string
}

function canonicalIdentity(data: GitHubRepo): CanonicalIdentity | null {
  const identity = parseRepositoryUrl(data.html_url)
  const ownerFromUrl = parseGitHubOwnerUrl(data.owner.html_url)
  if (
    identity === null ||
    !isValidGitHubPathSegment(data.owner.login) ||
    data.owner.login.toLowerCase() !== identity.owner.toLowerCase() ||
    ownerFromUrl === undefined ||
    ownerFromUrl.toLowerCase() !== identity.owner.toLowerCase() ||
    !isValidGitHubPathSegment(data.name) ||
    data.name.toLowerCase() !== identity.repo.toLowerCase()
  ) {
    return null
  }
  return {
    htmlUrl: `https://github.com/${identity.owner}/${identity.repo}`,
    owner: identity.owner,
    ownerUrl: `https://github.com/${identity.owner}`,
    repo: identity.repo,
  }
}

function temporaryCategory(
  endpoint: 'repository' | 'marketplace',
  result: Extract<RepoResult<unknown>, { kind: 'temporary-error' }>,
): string {
  if (result.failureReason === 'primary_rate_limit' || result.failureReason === 'secondary_rate_limit' || result.status === 429) {
    return `${endpoint}_rate_limited`
  }
  if (result.failureReason === 'invalid_response' || result.failureReason === 'body_read' || result.reason === 'Invalid GitHub response') {
    return `${endpoint}_invalid_response`
  }
  if (result.failureReason === 'parser_internal') return `${endpoint}_parser_internal`
  return `${endpoint}_temporary_error`
}

function invalidContentCategory(failure: 'invalid-json' | 'invalid-manifest'): string {
  return failure === 'invalid-json' ? 'marketplace_invalid_json' : 'marketplace_invalid_manifest'
}

function recordProblem(
  db: Database,
  runId: string,
  counts: EnrichmentCounts,
  row: RepositoryRow,
  errorType: string,
  previouslyReady: boolean,
  warning = false,
  now: () => string = () => new Date().toISOString(),
  retryCount = 0,
  log?: Log,
  details: Record<string, unknown> = {},
  writes?: EnrichmentWriteBatch,
): void {
  persistEnrichmentWrite(db, runId, writes, () => {
    const record = writes ? writes.recordError : (error: Parameters<typeof recordRunError>[1]) => recordRunError(db, error)
    record({
      run_id: runId,
      phase: 'enrich',
      repository_id: row.id,
      error_type: errorType,
      retry_count: retryCount,
      occurred_at: now(),
    })
  })
  if (warning) counts.warnings++
  if (previouslyReady) counts.unchangedOnError++
  else counts.newIncomplete++
  const identity = parseRepositoryUrl(row.html_url ?? '')
  const repository = identity ? `${identity.owner}/${identity.repo}` : [row.owner, row.repo_name].filter(Boolean).join('/') || null
  const request = errorType.startsWith('marketplace_')
    ? `GET /repos/${repository ?? '<unknown>'}/contents/.claude-plugin/marketplace.json`
    : `GET /repos/${repository ?? '<unknown>'}`
  log?.({
    level: 'warn',
    event: 'crawl.repository_warning',
    phase: 'enrichment',
    category: errorType,
    runId,
    message: `${errorType} for ${repository ?? `repository id ${row.id}`}`,
    repository,
    repositoryId: row.id,
    repositoryUrl: row.html_url,
    request,
    retryCount,
    outcome: previouslyReady ? 'kept_previous_data' : 'left_incomplete',
    ...details,
  })
}

function handleBlockedRepository(
  db: Database,
  runId: string,
  row: RepositoryRow,
  identity: { owner?: string; repo?: string; htmlUrl?: string },
  result: Extract<RepoResult<unknown>, { kind: 'repository-blocked' }>,
  counts: EnrichmentCounts,
  previouslyReady: boolean,
  now: () => string,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): null {
  const at = now()
  const reason = result.blockReason ?? result.reason
  const parsedIdentity = identity.owner && identity.repo ? identity : parseRepositoryUrl(row.html_url ?? '')
  const repoName = parsedIdentity ? `${parsedIdentity.owner}/${parsedIdentity.repo}` : `repository id ${row.id}`
  log?.({
    level: 'warn',
    event: 'crawl.repository_blocked',
    phase: 'enrichment',
    category: 'repository_blocked',
    runId,
    message: `GitHub repository access blocked: ${repoName} (${reason}); isolating repository`,
    repository: repoName,
    repositoryId: row.id,
    repositoryUrl: row.html_url,
    request: `GET /repos/${repoName}`,
    status: result.status,
    reason,
    blockedAt: result.blockedAt ?? at,
    outcome: 'repository_blocked',
  })
  recordProblem(
    db,
    runId,
    counts,
    row,
    'repository_blocked',
    previouslyReady,
    true,
    now,
    result.retryCount ?? 0,
    log,
    {
      request: `GET /repos/${repoName}`,
      status: result.status,
      reason,
      blockReason: result.blockReason,
      githubBlockedAt: result.blockedAt,
    },
    writes,
  )
  persistEnrichmentWrite(db, runId, writes, () => {
    if (writes) writes.markBlocked.run(at, reason, at, at, row.id, row.html_url ?? '', row.github_node_id ?? null)
    else markRepositoryBlocked(db, row.id, reason, at, at)
  })
  counts.conclusive++
  return null
}

/** Only publish GitHub-declared SPDX identifiers, not an inferred license. */
function licenseFromGitHub(data: GitHubRepo): string | null | undefined {
  if (data.license === undefined) return undefined
  const value = data.license?.spdx_id?.trim()
  return value && value !== 'NOASSERTION' && value.length <= 80 ? value : null
}

type LoadedRepository = {
  data: GitHubRepo
  canonical: CanonicalIdentity
  moved: boolean
  ready: boolean
  owner: string
  repo: string
  ownerUrl: string
  githubNodeId: string | null
  marketplaceOid: string | null
  repositoryEtag: string | null
}
type EnrichmentTarget = { id: number; removedId: number | null; ready: boolean }

function buildEnrichmentFields(
  loaded: LoadedRepository,
  pluginsCount: number,
  marketplaceOid: string | null,
  marketplaceEtag: string | null,
  pluginsJson: string | null,
  manifestState?: MarketplaceState,
): EnrichmentFields {
  const pluginManifestEtag = manifestState?.pluginEtag
  const license = licenseFromGitHub(loaded.data)
  return {
    manifest_kind: manifestState?.manifestKind ?? 'marketplace',
    ...(pluginManifestEtag === undefined ? {} : { plugin_manifest_etag: pluginManifestEtag }),
    plugin_manifest_parser_version: manifestState?.manifestKind === 'standalone-plugin' ? STANDALONE_PLUGIN_PARSER_VERSION : null,
    stargazers_count: loaded.data.stargazers_count,
    forks_count: loaded.data.forks_count,
    subscribers_count: loaded.data.subscribers_count,
    description: loaded.data.description,
    owner: loaded.owner,
    owner_url: loaded.ownerUrl,
    repo_name: loaded.repo,
    repo_updated: loaded.data.pushed_at,
    ...(license === undefined ? {} : { license }),
    archived: typeof loaded.data.archived === 'boolean' ? Number(loaded.data.archived) : null,
    plugins_count: pluginsCount,
    plugins_json: pluginsJson,
    github_node_id: loaded.githubNodeId,
    marketplace_oid: marketplaceOid,
    repository_etag: loaded.repositoryEtag,
    marketplace_etag: marketplaceEtag,
    marketplace_parser_version: MARKETPLACE_PARSER_VERSION,
  }
}

function persistEnrichmentUpdates(
  db: Database,
  repositoryId: number,
  fields: EnrichmentFields,
  at: string,
  writes?: EnrichmentWriteBatch,
  clearMarketplaceEtag = false,
): void {
  if (writes) writes.updateEnriched(repositoryId, fields, at)
  else updateEnriched(db, repositoryId, fields, at)
  clearRepositoryBlocked(db, repositoryId)
  if (writes) writes.clearMarketplaceFailure.run(repositoryId)
  else
    db.prepare('UPDATE repositories SET marketplace_failed_oid = NULL, marketplace_failed_parser_version = NULL WHERE id = ?').run(
      repositoryId,
    )
  db.prepare(`
    UPDATE repositories SET plugin_manifest_failed_etag = NULL, plugin_manifest_failed_parser_version = NULL,
      plugin_manifest_failed_checked_at = NULL WHERE id = ?
  `).run(repositoryId)
  if (clearMarketplaceEtag) {
    if (writes) writes.clearMarketplaceEtag.run(repositoryId)
    else db.prepare('UPDATE repositories SET marketplace_etag = NULL WHERE id = ?').run(repositoryId)
  }
}

function persistEnrichment(
  db: Database,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  pluginsCount: number,
  marketplaceOid: string | null,
  marketplaceEtag: string | null,
  at: string,
  clearMarketplaceEtag = false,
  pluginsJson: string | null = null,
  writes?: EnrichmentWriteBatch,
  manifestState?: MarketplaceState,
): EnrichmentTarget {
  const persist = (): EnrichmentTarget => {
    const rebound = loaded.moved ? rebindCanonicalUrl(db, row.id, loaded.canonical.htmlUrl, at) : { id: row.id, removedId: null }
    const target = loaded.moved ? getRepositoryById(db, rebound.id) : null
    if (loaded.moved && !target) throw new Error('Canonical repository disappeared during rebind')
    const fields = buildEnrichmentFields(loaded, pluginsCount, marketplaceOid, marketplaceEtag, pluginsJson, manifestState)
    persistEnrichmentUpdates(db, rebound.id, fields, at, writes, clearMarketplaceEtag)
    return { id: rebound.id, removedId: rebound.removedId, ready: loaded.ready }
  }

  if (!writes) return runWhileActive(db, runId, persist)
  const duplicate = loaded.moved
    ? (db
        .prepare('SELECT id FROM repositories WHERE html_url = ? COLLATE NOCASE AND id != ? ORDER BY id LIMIT 1')
        .get(loaded.canonical.htmlUrl, row.id) as { id: number } | null)
    : null
  const result = {
    id: duplicate ? Math.min(row.id, duplicate.id) : row.id,
    removedId: duplicate ? Math.max(row.id, duplicate.id) : null,
    ready: loaded.ready,
  }
  writes.operations.push(persist)
  return result
}

function removeLoadedRepository(
  db: Database,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  counts: EnrichmentCounts,
  removedIds: Set<number>,
  now: () => string,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): void {
  const remove = (): number | null => {
    // Keep this record when deletion succeeds, including in the GraphQL write batch.
    recordRejectedCandidate(db, loaded.canonical.htmlUrl, loaded.githubNodeId ?? row.github_node_id, now())
    if (loaded.moved) return deleteCanonicalRows(db, row.id, loaded.canonical.htmlUrl)
    if (writes) writes.deleteRepository.run(row.id)
    else deleteById(db, row.id)
    return null
  }
  let removedId: number | null
  if (writes) {
    removedId = loaded.moved
      ? ((
          db
            .prepare('SELECT id FROM repositories WHERE html_url = ? COLLATE NOCASE AND id != ? ORDER BY id LIMIT 1')
            .get(loaded.canonical.htmlUrl, row.id) as { id: number } | null
        )?.id ?? null)
      : null
    writes.operations.push(() => {
      remove()
    })
  } else {
    removedId = runWhileActive(db, runId, remove)
  }
  if (removedId !== null) removedIds.add(removedId)
  counts.deleted404++
  counts.conclusive++
  log?.({
    level: 'warn',
    event: 'crawl.repository_removed',
    phase: 'enrichment',
    category: 'plugin_manifest_not_found',
    runId,
    message: `Plugin manifest not found for ${loaded.owner}/${loaded.repo}; removing repository`,
    repository: `${loaded.owner}/${loaded.repo}`,
    repositoryId: row.id,
    repositoryUrl: row.html_url,
    request: `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/plugin.json`,
    status: 404,
    outcome: 'repository_removed',
  })
}

function completeEnrichment(counts: EnrichmentCounts, target: EnrichmentTarget, removedIds: Set<number>): void {
  if (target.removedId !== null) removedIds.add(target.removedId)
  counts.conclusive++
  if (target.ready) counts.updated++
  else counts.newReady++
}

const MARKETPLACE_CONTENT_BATCH_SIZE = 25
const MARKETPLACE_CONTENT_MAX_BYTES = 750_000
const MARKETPLACE_UNKNOWN_BYTES = 32_768

const RETRY_LATER = Symbol('retry-later')
type RetryLater = { kind: typeof RETRY_LATER; reason: GitHubRetryReason; retryAt?: number }
type RestAttemptPolicy = {
  maxAttempts: number
  retryCountOffset: number
  deferTransient: boolean
}
type RetryTask = { row: RepositoryRow; run: () => Promise<void> }
type RetryQueue = { tasks: RetryTask[]; deferredIds: Set<number> }

function queueRetry(queue: RetryQueue | undefined, row: RepositoryRow, run: () => Promise<void>): void {
  if (!queue) return
  queue.deferredIds.add(row.id)
  queue.tasks.push({ row, run })
}

const FIRST_PASS_REST: RestAttemptPolicy = { maxAttempts: 1, retryCountOffset: 0, deferTransient: true }
const RETRY_PASS_REST: RestAttemptPolicy = { maxAttempts: 2, retryCountOffset: 1, deferTransient: false }
const FRESH_REST: RestAttemptPolicy = { maxAttempts: 3, retryCountOffset: 0, deferTransient: false }

function totalRetryCount(result: { retryCount: number }, policy: RestAttemptPolicy): number {
  return result.retryCount + policy.retryCountOffset
}

function retryReason(result: Extract<RepoResult<unknown>, { kind: 'temporary-error' }>): GitHubRetryReason {
  if (result.failureReason) return result.failureReason
  if (result.status === null) return 'network'
  if (result.status >= 500) return 'server_5xx'
  if (result.status === 429) return 'secondary_rate_limit'
  if (result.reason === 'GitHub response body read failed') return 'body_read'
  if (result.reason === 'Marketplace parser failure') return 'parser_internal'
  return 'invalid_response'
}

function deferTransient(result: Extract<RepoResult<unknown>, { kind: 'temporary-error' }>, policy: RestAttemptPolicy): RetryLater | null {
  return policy.deferTransient && result.retryable === true
    ? { kind: RETRY_LATER, reason: retryReason(result), ...(result.retryAt === undefined ? {} : { retryAt: result.retryAt }) }
    : null
}

async function beginDeferredRetry(reader: GitHubReader, retry: RetryLater): Promise<void> {
  const waitMs = retry.retryAt === undefined ? 0 : ((await reader.waitUntil?.(retry.retryAt)) ?? 0)
  reader.noteRetry?.('core', retry.reason, waitMs)
}

function isRetryLater(value: unknown): value is RetryLater {
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === RETRY_LATER
}

function graphQLRetryReason(result: { status: number | null; reason: string; failureReason?: GitHubRetryReason }): GitHubRetryReason {
  if (result.failureReason) return result.failureReason
  if (/timeout/i.test(result.reason)) return 'graphql_timeout'
  if (/invalid graphql response/i.test(result.reason)) return 'graphql_invalid_response'
  if (result.status === null) return 'network'
  if (result.status >= 500) return 'server_5xx'
  return 'invalid_response'
}

type MarketplaceState = {
  manifestKind?: 'marketplace' | 'standalone-plugin'
  pluginEtag?: string | null
  pluginsCount: number
  pluginsJson: string | null
  marketplaceOid: string | null
  marketplaceEtag: string | null
  clearMarketplaceEtag?: boolean
}

function needsMarketplaceContent(row: RepositoryRow, currentMarketplaceOid: string): boolean {
  const invalidCachedSummary = row.plugins_json !== null && parsePluginSummariesJson(row.plugins_json) === null
  if (
    row.marketplace_failed_oid === currentMarketplaceOid &&
    row.marketplace_failed_parser_version === MARKETPLACE_INVALID_CONTENT_CACHE_VERSION &&
    !invalidCachedSummary
  ) {
    return false
  }
  if (row.marketplace_failed_oid === currentMarketplaceOid) return true
  return (
    row.marketplace_parser_version !== MARKETPLACE_PARSER_VERSION ||
    row.marketplace_oid !== currentMarketplaceOid ||
    row.plugins_count === null ||
    row.plugins_json === null ||
    invalidCachedSummary
  )
}

type MarketplaceBlobDecode =
  | { kind: 'found'; pluginsCount: number; pluginsJson: string; marketplaceOid: string }
  | { kind: 'unsupported' }
  | { kind: 'invalid-content'; failure: 'invalid-json' | 'invalid-manifest'; reason: string }

function decodeGraphQLMarketplaceBlob(blob: GitHubGraphQLMarketplaceBlob): MarketplaceBlobDecode {
  if (blob.is_truncated || blob.is_binary !== false || blob.text === null) return { kind: 'unsupported' }
  let value: unknown
  try {
    value = JSON.parse(blob.text) as unknown
  } catch {
    return { kind: 'invalid-content', failure: 'invalid-json', reason: 'Invalid marketplace JSON' }
  }
  try {
    const marketplace = parseMarketplace(value)
    return {
      kind: 'found',
      pluginsCount: marketplace.plugins.length,
      pluginsJson: serializePluginSummaries(marketplace.plugins),
      marketplaceOid: blob.oid,
    }
  } catch (error) {
    if (!(error instanceof MarketplaceFormatError)) throw error
    return {
      kind: 'invalid-content',
      failure: 'invalid-manifest',
      reason: error.message,
    }
  }
}

type InvalidMarketplaceIdentity = {
  cacheOid: string | null
  marketplaceOid: string | null
  contentOid: string | null
}

function marketplaceStateScore(row: RepositoryRow): number {
  let score = 0
  // Accepted snapshots take precedence over any combination of legacy validators.
  if (row.plugins_count !== null) score += 4
  if (row.marketplace_oid !== null) score += 2
  if (row.marketplace_etag !== null) score += 1
  return score
}

function persistRepositoryMetadataOnManifestError(
  db: Database,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  removedIds: Set<number>,
  at: string,
  writes?: EnrichmentWriteBatch,
): EnrichmentTarget {
  const lookupDuplicate = () =>
    loaded.moved
      ? (db
          .prepare('SELECT * FROM repositories WHERE html_url = ? COLLATE NOCASE AND id != ? ORDER BY id LIMIT 1')
          .get(loaded.canonical.htmlUrl, row.id) as RepositoryRow | null)
      : null
  const persist = (): EnrichmentTarget => {
    const duplicate = lookupDuplicate()
    const preserved = duplicate && marketplaceStateScore(duplicate) > marketplaceStateScore(row) ? duplicate : row
    const rebound = loaded.moved ? rebindCanonicalUrl(db, row.id, loaded.canonical.htmlUrl, at) : { id: row.id, removedId: null }
    if (!getRepositoryById(db, rebound.id)) throw new Error('Canonical repository disappeared during metadata update')
    if (!loaded.ready) {
      if (writes) writes.clearRepositoryIdentity.run(loaded.githubNodeId, loaded.repositoryEtag, at, rebound.id)
      else {
        db.prepare(`
          UPDATE repositories SET
            owner = NULL,
            owner_url = NULL,
            repo_name = NULL,
            github_node_id = COALESCE(?, github_node_id),
            repository_etag = COALESCE(?, repository_etag),
            updatedAt = ?
          WHERE id = ?
        `).run(loaded.githubNodeId, loaded.repositoryEtag, at, rebound.id)
      }
    } else {
      const license = licenseFromGitHub(loaded.data)
      const pluginManifestEtag = preserved.plugin_manifest_etag
      const pluginManifestParserVersion = preserved.plugin_manifest_parser_version
      const fields = {
        stargazers_count: loaded.data.stargazers_count,
        forks_count: loaded.data.forks_count,
        subscribers_count: loaded.data.subscribers_count,
        description: loaded.data.description,
        owner: loaded.owner,
        owner_url: loaded.ownerUrl,
        repo_name: loaded.repo,
        repo_updated: loaded.data.pushed_at,
        ...(license === undefined ? {} : { license }),
        archived: typeof loaded.data.archived === 'boolean' ? Number(loaded.data.archived) : null,
        plugins_count: preserved.plugins_count,
        plugins_json: preserved.plugins_json,
        manifest_kind: preserved.manifest_kind ?? 'marketplace',
        ...(pluginManifestEtag === undefined ? {} : { plugin_manifest_etag: pluginManifestEtag }),
        ...(pluginManifestParserVersion === undefined ? {} : { plugin_manifest_parser_version: pluginManifestParserVersion }),
        github_node_id: loaded.githubNodeId,
        marketplace_oid: preserved.marketplace_oid,
        repository_etag: loaded.repositoryEtag,
        marketplace_etag: preserved.marketplace_etag,
        marketplace_parser_version: preserved.marketplace_parser_version,
      }
      if (writes) writes.updateEnriched(rebound.id, fields, at)
      else updateEnriched(db, rebound.id, fields, at)
    }
    return { id: rebound.id, removedId: rebound.removedId, ready: loaded.ready }
  }

  if (!writes) {
    const target = runWhileActive(db, runId, persist)
    if (target.removedId !== null) removedIds.add(target.removedId)
    return target
  }
  const duplicate = lookupDuplicate()
  const planned = {
    id: duplicate ? Math.min(row.id, duplicate.id) : row.id,
    removedId: duplicate ? Math.max(row.id, duplicate.id) : null,
    ready: loaded.ready,
  }
  if (planned.removedId !== null) removedIds.add(planned.removedId)
  writes.operations.push(() => {
    // A preceding operation in this batch may have rebound the canonical URL.
    // Resolve dependent writes against the actual target, not the pre-batch snapshot.
    const actual = persist()
    planned.id = actual.id
    planned.removedId = actual.removedId
    if (actual.removedId !== null) removedIds.add(actual.removedId)
  })
  return planned
}

function recordInvalidMarketplace(
  db: Database,
  runId: string,
  counts: EnrichmentCounts,
  row: RepositoryRow,
  loaded: LoadedRepository,
  removedIds: Set<number>,
  failure: 'invalid-json' | 'invalid-manifest',
  reason: string,
  status: number,
  retryCount: number,
  identity: InvalidMarketplaceIdentity,
  request: string | null,
  now: () => string,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): null {
  const target = persistRepositoryMetadataOnManifestError(db, runId, row, loaded, removedIds, now(), writes)
  if (identity.cacheOid) {
    persistEnrichmentWrite(db, runId, writes, () => {
      if (writes) writes.setMarketplaceFailure.run(identity.cacheOid, MARKETPLACE_INVALID_CONTENT_CACHE_VERSION, target.id)
      else
        db.prepare('UPDATE repositories SET marketplace_failed_oid = ?, marketplace_failed_parser_version = ? WHERE id = ?').run(
          identity.cacheOid,
          MARKETPLACE_INVALID_CONTENT_CACHE_VERSION,
          target.id,
        )
    })
  }
  recordProblem(
    db,
    runId,
    counts,
    row,
    invalidContentCategory(failure),
    loaded.ready,
    true,
    now,
    retryCount,
    log,
    {
      request,
      status,
      reason,
      ...(identity.marketplaceOid ? { marketplaceOid: identity.marketplaceOid } : {}),
      ...(identity.contentOid && identity.contentOid !== identity.marketplaceOid ? { contentOid: identity.contentOid } : {}),
    },
    writes,
  )
  return null
}

function recordKnownInvalidMarketplace(
  db: Database,
  runId: string,
  counts: EnrichmentCounts,
  row: RepositoryRow,
  loaded: LoadedRepository,
  removedIds: Set<number>,
  now: () => string,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): null {
  const failedOid = row.marketplace_failed_oid
  const target = persistRepositoryMetadataOnManifestError(db, runId, row, loaded, removedIds, now(), writes)
  if (failedOid) {
    persistEnrichmentWrite(db, runId, writes, () => {
      if (writes) writes.setMarketplaceFailure.run(failedOid, MARKETPLACE_INVALID_CONTENT_CACHE_VERSION, target.id)
      else
        db.prepare('UPDATE repositories SET marketplace_failed_oid = ?, marketplace_failed_parser_version = ? WHERE id = ?').run(
          failedOid,
          MARKETPLACE_INVALID_CONTENT_CACHE_VERSION,
          target.id,
        )
    })
  }
  counts.knownInvalidSkipped = (counts.knownInvalidSkipped ?? 0) + 1
  recordProblem(
    db,
    runId,
    counts,
    row,
    'marketplace_known_invalid_content',
    loaded.ready,
    true,
    now,
    0,
    log,
    {
      request: null,
      marketplaceOid: row.marketplace_failed_oid,
      reason: `Skipped unchanged marketplace OID previously rejected by content cache version ${MARKETPLACE_INVALID_CONTENT_CACHE_VERSION}`,
      skippedDownload: true,
    },
    writes,
  )
  return null
}

/** Keep the ETag/304 recovery checks separate from the REST request/error handling. */
function finishNotModifiedLegacyMarketplace(
  db: Database,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  counts: EnrichmentCounts,
  etag: string | undefined,
  cachedSummaryValid: boolean,
  now: () => string,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): MarketplaceState | null {
  if (row.marketplace_parser_version !== MARKETPLACE_PARSER_VERSION) {
    recordProblem(
      db,
      runId,
      counts,
      row,
      'marketplace_not_modified_with_stale_parser',
      loaded.ready,
      false,
      now,
      0,
      log,
      {
        request: `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/marketplace.json`,
        parserVersion: row.marketplace_parser_version,
        expectedParserVersion: MARKETPLACE_PARSER_VERSION,
      },
      writes,
    )
    return null
  }
  if (!cachedSummaryValid) {
    recordProblem(
      db,
      runId,
      counts,
      row,
      'marketplace_not_modified_without_valid_summary',
      loaded.ready,
      false,
      now,
      0,
      undefined,
      {},
      writes,
    )
    return null
  }
  if (row.plugins_count === null) {
    recordProblem(db, runId, counts, row, 'marketplace_not_modified_without_data', loaded.ready, false, now, 0, undefined, {}, writes)
    return null
  }
  return {
    pluginsCount: row.plugins_count,
    pluginsJson: row.plugins_json,
    marketplaceOid: row.marketplace_oid,
    marketplaceEtag: etag ?? row.marketplace_etag,
  }
}

function hasUsableStandaloneCache(row: RepositoryRow): boolean {
  return (
    row.manifest_kind === 'standalone-plugin' &&
    row.plugins_count === 1 &&
    parsePluginSummariesJson(row.plugins_json)?.length === 1 &&
    row.plugin_manifest_parser_version === STANDALONE_PLUGIN_PARSER_VERSION
  )
}

function standalonePluginFailureCategory(failure: 'invalid-json' | 'invalid-manifest'): string {
  return failure === 'invalid-json' ? 'plugin_manifest_invalid_json' : 'plugin_manifest_invalid_manifest'
}

async function fetchPluginManifest(
  reader: GitHubReader,
  owner: string,
  repo: string,
  row: RepositoryRow,
  usable: boolean,
  policy: RestAttemptPolicy,
  invalidEtag?: string,
) {
  const cachedEtag = invalidEtag ?? (usable ? (row.plugin_manifest_etag ?? undefined) : undefined)
  let result = await reader.getPluginManifest(owner, repo, cachedEtag, {
    maxAttempts: policy.maxAttempts,
  })
  if (result.kind === 'not-modified' && !usable && !invalidEtag) {
    result = await reader.getPluginManifest(owner, repo, undefined, { maxAttempts: policy.maxAttempts })
  }
  return result
}

function toStandalonePluginState(
  result: Extract<Awaited<ReturnType<GitHubReader['getPluginManifest']>>, { kind: 'found' | 'not-modified' }>,
  row: RepositoryRow,
): MarketplaceState {
  if (result.kind === 'found') {
    return {
      manifestKind: 'standalone-plugin',
      pluginEtag: result.etag ?? null,
      pluginsCount: 1,
      pluginsJson: serializePluginSummaries([result.data]),
      marketplaceOid: null,
      marketplaceEtag: null,
    }
  }
  const pluginEtag = result.etag ?? row.plugin_manifest_etag
  return {
    manifestKind: 'standalone-plugin',
    ...(pluginEtag === undefined ? {} : { pluginEtag }),
    pluginsCount: 1,
    pluginsJson: row.plugins_json,
    marketplaceOid: null,
    marketplaceEtag: null,
  }
}

function recordPluginManifestProblem(
  db: Database,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  result: Exclude<Awaited<ReturnType<GitHubReader['getPluginManifest']>>, { kind: 'found' }>,
  counts: EnrichmentCounts,
  now: () => string,
  log?: Log,
  writes?: EnrichmentWriteBatch,
) {
  const category = result.kind === 'invalid-content' ? standalonePluginFailureCategory(result.failure) : 'plugin_manifest_temporary_error'
  const reason = result.kind === 'not-modified' ? 'Unexpected plugin 304 without usable cache' : (result as { reason?: string }).reason
  recordProblem(
    db,
    runId,
    counts,
    row,
    category,
    loaded.ready,
    true,
    now,
    ('retryCount' in result ? result.retryCount : 0) ?? 0,
    log,
    {
      request: `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/plugin.json`,
      reason,
    },
    writes,
  )
}

function persistInvalidStandalone(
  db: Database,
  runId: string,
  target: Pick<RepositoryRow, 'id'>,
  etag: string | null,
  at: string,
  writes?: EnrichmentWriteBatch,
): void {
  persistEnrichmentWrite(db, runId, writes, () => {
    db.prepare(`
      UPDATE repositories SET plugin_manifest_failed_etag = ?, plugin_manifest_failed_parser_version = ?,
        plugin_manifest_failed_checked_at = ?, marketplace_failed_oid = NULL, marketplace_failed_parser_version = NULL
      WHERE id = ?
    `).run(etag, STANDALONE_PLUGIN_PARSER_VERSION, at, target.id)
  })
}

function invalidStandaloneEtag(row: RepositoryRow, loaded: LoadedRepository): string | undefined {
  if (loaded.moved || row.plugin_manifest_failed_parser_version !== STANDALONE_PLUGIN_PARSER_VERSION) return undefined
  return row.plugin_manifest_failed_etag ?? undefined
}

function recordStandaloneFailure(
  db: Database,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  result: Exclude<Awaited<ReturnType<GitHubReader['getPluginManifest']>>, { kind: 'found' }>,
  invalidEtag: string | undefined,
  removedIds: Set<number>,
  counts: EnrichmentCounts,
  now: () => string,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): void {
  if (result.kind === 'not-modified' && invalidEtag) {
    persistInvalidStandalone(db, runId, row, result.etag ?? invalidEtag, now(), writes)
    counts.knownInvalidSkipped = (counts.knownInvalidSkipped ?? 0) + 1
    recordProblem(
      db,
      runId,
      counts,
      row,
      'plugin_manifest_known_invalid_content',
      loaded.ready,
      true,
      now,
      0,
      log,
      {
        request: `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/plugin.json`,
        reason: 'Unchanged standalone manifest previously rejected by the current parser',
        skippedDownload: true,
      },
      writes,
    )
    return
  }
  let problemRow = row
  if (result.kind === 'invalid-content') {
    const at = now()
    const target = loaded.moved ? persistRepositoryMetadataOnManifestError(db, runId, row, loaded, removedIds, at, writes) : row
    persistInvalidStandalone(db, runId, target, result.etag ?? null, at, writes)
    if (loaded.moved) {
      // A prior rebind in the same GraphQL batch can change the target before the error insert runs.
      problemRow = {
        ...row,
        html_url: loaded.canonical.htmlUrl,
        get id() {
          return target.id
        },
      }
    }
  }
  recordPluginManifestProblem(db, runId, problemRow, loaded, result, counts, now, log, writes)
}

async function loadStandalonePlugin(
  db: Database,
  reader: GitHubReader,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  counts: EnrichmentCounts,
  removedIds: Set<number>,
  now: () => string,
  policy: RestAttemptPolicy,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): Promise<MarketplaceState | null | RetryLater> {
  const usable = hasUsableStandaloneCache(row)
  const invalidEtag = invalidStandaloneEtag(row, loaded)
  const result = await fetchPluginManifest(reader, loaded.owner, loaded.repo, row, usable, policy, invalidEtag)
  if (result.kind === 'not-found') {
    removeLoadedRepository(db, runId, row, loaded, counts, removedIds, now, log, writes)
    return null
  }
  if (result.kind === 'repository-blocked') {
    handleBlockedRepository(db, runId, row, loaded.canonical, result, counts, loaded.ready, now, log, writes)
    return null
  }
  if (result.kind === 'found' || (result.kind === 'not-modified' && usable && !invalidEtag)) {
    return toStandalonePluginState(result, row)
  }
  if (result.kind === 'temporary-error') {
    const deferred = deferTransient(result, policy)
    if (deferred) return deferred
  }
  recordStandaloneFailure(db, runId, row, loaded, result, invalidEtag, removedIds, counts, now, log, writes)
  return null
}

async function loadLegacyMarketplace(
  db: Database,
  reader: GitHubReader,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  counts: EnrichmentCounts,
  removedIds: Set<number>,
  now: () => string,
  policy: RestAttemptPolicy,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): Promise<MarketplaceState | null | RetryLater> {
  const cachedSummaryValid = parsePluginSummariesJson(row.plugins_json) !== null
  const etag =
    row.marketplace_failed_oid === null && cachedSummaryValid && row.marketplace_parser_version === MARKETPLACE_PARSER_VERSION
      ? (row.marketplace_etag ?? undefined)
      : undefined
  let result: RepoResult<{ plugins: unknown[] }>
  try {
    result = await reader.getMarketplace(loaded.owner, loaded.repo, etag, { maxAttempts: policy.maxAttempts })
  } catch (error) {
    if (error instanceof GitHubFatalError) {
      log?.({
        level: 'error',
        event: 'crawl.request_failed',
        phase: 'enrichment',
        category: 'github_fatal_error',
        runId,
        message: `Marketplace request failed for ${loaded.owner}/${loaded.repo}`,
        repository: `${loaded.owner}/${loaded.repo}`,
        repositoryId: row.id,
        repositoryUrl: row.html_url,
        request: `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/marketplace.json`,
        status: error.status,
        reason: error.message,
      })
    }
    throw error
  }
  if (result.kind === 'not-found') {
    return loadStandalonePlugin(db, reader, runId, row, loaded, counts, removedIds, now, policy, log, writes)
  }
  if (result.kind === 'repository-blocked') {
    handleBlockedRepository(db, runId, row, loaded.canonical, result, counts, loaded.ready, now, log, writes)
    return null
  }
  if (result.kind === 'temporary-error') {
    const deferred = deferTransient(result, policy)
    if (deferred) return deferred
    recordProblem(
      db,
      runId,
      counts,
      row,
      temporaryCategory('marketplace', result),
      loaded.ready,
      false,
      now,
      totalRetryCount(result, policy),
      log,
      {
        request: `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/marketplace.json`,
        status: result.status,
        reason: result.reason,
        failureReason: result.failureReason,
        retryable: result.retryable,
      },
      writes,
    )
    return null
  }
  if (result.kind === 'invalid-content') {
    return recordInvalidMarketplace(
      db,
      runId,
      counts,
      row,
      loaded,
      removedIds,
      result.failure,
      result.reason,
      result.status,
      totalRetryCount(result, policy),
      { cacheOid: null, marketplaceOid: null, contentOid: null },
      `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/marketplace.json`,
      now,
      log,
      writes,
    )
  }
  if (result.kind === 'not-modified') {
    return finishNotModifiedLegacyMarketplace(db, runId, row, loaded, counts, result.etag, cachedSummaryValid, now, log, writes)
  }
  return {
    pluginsCount: result.data.plugins.length,
    pluginsJson: serializePluginSummaries(result.data.plugins),
    marketplaceOid: row.marketplace_oid,
    marketplaceEtag: result.etag ?? row.marketplace_etag,
  }
}

function acceptGraphQLNotModified(
  db: Database,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  changedOid: boolean,
  counts: EnrichmentCounts,
  now: () => string,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): row is RepositoryRow & { plugins_count: number } {
  if (changedOid) {
    recordProblem(
      db,
      runId,
      counts,
      row,
      'marketplace_not_modified_after_oid_change',
      loaded.ready,
      true,
      now,
      0,
      log,
      {
        request: `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/marketplace.json`,
        oidChanged: true,
      },
      writes,
    )
    return false
  }
  if (row.marketplace_parser_version !== MARKETPLACE_PARSER_VERSION) {
    recordProblem(
      db,
      runId,
      counts,
      row,
      'marketplace_not_modified_with_stale_parser',
      loaded.ready,
      false,
      now,
      0,
      log,
      {
        request: `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/marketplace.json`,
        parserVersion: row.marketplace_parser_version,
        expectedParserVersion: MARKETPLACE_PARSER_VERSION,
      },
      writes,
    )
    return false
  }
  if (row.plugins_count === null) {
    recordProblem(db, runId, counts, row, 'marketplace_not_modified_without_data', loaded.ready, false, now, 0, undefined, {}, writes)
    return false
  }
  return true
}

function resolveGraphQLMarketplaceBlob(
  db: Database,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  currentMarketplaceOid: string,
  blob: GitHubGraphQLMarketplaceBlob,
  counts: EnrichmentCounts,
  removedIds: Set<number>,
  now: () => string,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): MarketplaceState | null | undefined {
  let decoded: MarketplaceBlobDecode
  try {
    decoded = decodeGraphQLMarketplaceBlob(blob)
  } catch {
    recordProblem(
      db,
      runId,
      counts,
      row,
      'marketplace_parser_error',
      loaded.ready,
      true,
      now,
      0,
      log,
      {
        request: 'POST /graphql',
        status: 200,
        reason: 'Marketplace parser failure',
        contentOid: blob.oid,
      },
      writes,
    )
    return null
  }
  if (decoded.kind === 'found') {
    return {
      pluginsCount: decoded.pluginsCount,
      pluginsJson: decoded.pluginsJson,
      marketplaceOid: decoded.marketplaceOid,
      marketplaceEtag: null,
      clearMarketplaceEtag: true,
    }
  }
  if (decoded.kind === 'unsupported') return undefined
  if (blob.oid !== currentMarketplaceOid) {
    log?.({
      level: 'warn',
      event: 'crawl.marketplace_oid_changed_during_read',
      phase: 'enrichment',
      category: 'marketplace_oid_mismatch',
      runId,
      message: `Marketplace OID changed while reading ${loaded.owner}/${loaded.repo}; falling back to REST`,
      repository: `${loaded.owner}/${loaded.repo}`,
      repositoryId: row.id,
      repositoryUrl: row.html_url,
      request: 'POST /graphql',
      status: 200,
      marketplaceOid: currentMarketplaceOid,
      contentOid: blob.oid,
      fallback: 'REST',
    })
    return undefined
  }
  return recordInvalidMarketplace(
    db,
    runId,
    counts,
    row,
    loaded,
    removedIds,
    decoded.failure,
    decoded.reason,
    200,
    0,
    { cacheOid: blob.oid, marketplaceOid: currentMarketplaceOid, contentOid: blob.oid },
    'POST /graphql',
    now,
    log,
    writes,
  )
}

function marketplaceRequestEtag(row: RepositoryRow, authoritativeMarketplaceOid: string, changedOid: boolean): string | undefined {
  if (
    changedOid ||
    row.marketplace_parser_version !== MARKETPLACE_PARSER_VERSION ||
    row.plugins_count === null ||
    parsePluginSummariesJson(row.plugins_json) === null ||
    row.marketplace_failed_oid === authoritativeMarketplaceOid
  ) {
    return undefined
  }
  return row.marketplace_etag ?? undefined
}

async function loadGraphQLMarketplaceViaRest(
  db: Database,
  reader: GitHubReader,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  currentMarketplaceOid: string,
  blob: GitHubGraphQLMarketplaceBlob | null,
  counts: EnrichmentCounts,
  removedIds: Set<number>,
  now: () => string,
  policy: RestAttemptPolicy,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): Promise<MarketplaceState | null | RetryLater> {
  const authoritativeMarketplaceOid = blob?.oid ?? currentMarketplaceOid
  const changedOid = row.marketplace_oid !== authoritativeMarketplaceOid
  const etag = marketplaceRequestEtag(row, authoritativeMarketplaceOid, changedOid)
  let result: RepoResult<{ plugins: unknown[] }>
  try {
    result = await reader.getMarketplace(loaded.owner, loaded.repo, etag, { maxAttempts: policy.maxAttempts })
  } catch (error) {
    if (error instanceof GitHubFatalError) {
      log?.({
        level: 'error',
        event: 'crawl.request_failed',
        phase: 'enrichment',
        category: 'github_fatal_error',
        runId,
        message: `Marketplace request failed for ${loaded.owner}/${loaded.repo}`,
        repository: `${loaded.owner}/${loaded.repo}`,
        repositoryId: row.id,
        repositoryUrl: row.html_url,
        request: `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/marketplace.json`,
        status: error.status,
        reason: error.message,
        marketplaceOid: authoritativeMarketplaceOid,
      })
    }
    throw error
  }
  if (result.kind === 'not-found') {
    return loadStandalonePlugin(db, reader, runId, row, loaded, counts, removedIds, now, policy, log, writes)
  }
  if (result.kind === 'repository-blocked') {
    handleBlockedRepository(db, runId, row, loaded.canonical, result, counts, loaded.ready, now, log, writes)
    return null
  }
  if (result.kind === 'temporary-error') {
    const deferred = deferTransient(result, policy)
    if (deferred) return deferred
    recordProblem(
      db,
      runId,
      counts,
      row,
      temporaryCategory('marketplace', result),
      loaded.ready,
      false,
      now,
      totalRetryCount(result, policy),
      log,
      {
        request: `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/marketplace.json`,
        status: result.status,
        reason: result.reason,
        failureReason: result.failureReason,
        retryable: result.retryable,
        marketplaceOid: currentMarketplaceOid,
      },
      writes,
    )
    return null
  }
  if (result.kind === 'invalid-content') {
    return recordInvalidMarketplace(
      db,
      runId,
      counts,
      row,
      loaded,
      removedIds,
      result.failure,
      result.reason,
      result.status,
      totalRetryCount(result, policy),
      { cacheOid: null, marketplaceOid: currentMarketplaceOid, contentOid: blob?.oid ?? null },
      `GET /repos/${loaded.owner}/${loaded.repo}/contents/.claude-plugin/marketplace.json`,
      now,
      log,
      writes,
    )
  }

  const marketplaceEtag = result.etag ?? row.marketplace_etag
  if (result.kind === 'not-modified') {
    if (parsePluginSummariesJson(row.plugins_json) === null) {
      recordProblem(
        db,
        runId,
        counts,
        row,
        'marketplace_not_modified_without_valid_summary',
        loaded.ready,
        false,
        now,
        0,
        undefined,
        {},
        writes,
      )
      return null
    }
    if (!acceptGraphQLNotModified(db, runId, row, loaded, changedOid, counts, now, log, writes)) return null
    return {
      pluginsCount: row.plugins_count,
      pluginsJson: row.plugins_json,
      marketplaceOid: authoritativeMarketplaceOid,
      marketplaceEtag,
    }
  }
  return {
    pluginsCount: result.data.plugins.length,
    pluginsJson: serializePluginSummaries(result.data.plugins),
    marketplaceOid: null,
    marketplaceEtag,
  }
}

async function loadGraphQLMarketplace(
  db: Database,
  reader: GitHubReader,
  runId: string,
  row: RepositoryRow,
  loaded: LoadedRepository,
  currentMarketplaceOid: string,
  blob: GitHubGraphQLMarketplaceBlob | null,
  counts: EnrichmentCounts,
  removedIds: Set<number>,
  now: () => string,
  policy: RestAttemptPolicy,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): Promise<MarketplaceState | null | RetryLater> {
  if (
    row.marketplace_failed_oid === currentMarketplaceOid &&
    row.marketplace_failed_parser_version === MARKETPLACE_INVALID_CONTENT_CACHE_VERSION &&
    (row.plugins_json === null || parsePluginSummariesJson(row.plugins_json) !== null)
  ) {
    return recordKnownInvalidMarketplace(db, runId, counts, row, loaded, removedIds, now, log, writes)
  }
  if (!needsMarketplaceContent(row, currentMarketplaceOid)) {
    return {
      pluginsCount: row.plugins_count as number,
      pluginsJson: row.plugins_json,
      marketplaceOid: currentMarketplaceOid,
      marketplaceEtag: row.marketplace_etag,
    }
  }
  if (blob) {
    const resolved = resolveGraphQLMarketplaceBlob(
      db,
      runId,
      row,
      loaded,
      currentMarketplaceOid,
      blob,
      counts,
      removedIds,
      now,
      log,
      writes,
    )
    if (resolved !== undefined) return resolved
  }
  return loadGraphQLMarketplaceViaRest(
    db,
    reader,
    runId,
    row,
    loaded,
    currentMarketplaceOid,
    blob,
    counts,
    removedIds,
    now,
    policy,
    log,
    writes,
  )
}

function loadCachedRepository(
  row: RepositoryRow,
  identity: NonNullable<ReturnType<typeof parseRepositoryUrl>>,
  previouslyReady: boolean,
): LoadedRepository | null {
  if (
    !previouslyReady ||
    row.html_url === null ||
    row.stargazers_count === null ||
    row.forks_count === null ||
    row.subscribers_count === null ||
    row.owner === null ||
    row.owner_url === null ||
    row.repo_name === null ||
    row.repo_updated === null
  ) {
    return null
  }
  const ownerUrl = `https://github.com/${identity.owner}`
  const data: GitHubRepo = {
    html_url: row.html_url,
    name: row.repo_name,
    description: row.description,
    stargazers_count: row.stargazers_count,
    forks_count: row.forks_count,
    subscribers_count: row.subscribers_count,
    pushed_at: row.repo_updated,
    ...(row.license ? { license: { spdx_id: row.license } } : {}),
    ...(row.archived == null ? {} : { archived: row.archived === 1 }),
    private: false,
    owner: { login: row.owner, html_url: row.owner_url },
    ...(row.github_node_id === null ? {} : { node_id: row.github_node_id }),
  }
  return {
    data,
    canonical: { htmlUrl: row.html_url, owner: identity.owner, ownerUrl, repo: identity.repo },
    moved: false,
    ready: true,
    owner: identity.owner,
    repo: identity.repo,
    ownerUrl,
    githubNodeId: row.github_node_id,
    marketplaceOid: row.marketplace_oid,
    repositoryEtag: row.repository_etag,
  }
}

function logRepositoryFatalError(
  error: GitHubFatalError,
  runId: string,
  row: RepositoryRow,
  identity: NonNullable<ReturnType<typeof parseRepositoryUrl>>,
  log?: Log,
): void {
  log?.({
    level: 'error',
    event: 'crawl.request_failed',
    phase: 'enrichment',
    category: 'github_fatal_error',
    runId,
    message: `Repository metadata request failed for ${identity.owner}/${identity.repo}`,
    repository: `${identity.owner}/${identity.repo}`,
    repositoryId: row.id,
    repositoryUrl: row.html_url,
    request: `GET /repos/${identity.owner}/${identity.repo}`,
    status: error.status,
    reason: error.message,
  })
}

function removeMissingRepository(
  db: Database,
  runId: string,
  row: RepositoryRow,
  identity: NonNullable<ReturnType<typeof parseRepositoryUrl>>,
  counts: EnrichmentCounts,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): null {
  log?.({
    level: 'warn',
    event: 'crawl.repository_removed',
    phase: 'enrichment',
    category: 'repository_not_found',
    runId,
    message: `GitHub repository not found: ${identity.owner}/${identity.repo}; removing repository`,
    repository: `${identity.owner}/${identity.repo}`,
    repositoryId: row.id,
    repositoryUrl: row.html_url,
    request: `GET /repos/${identity.owner}/${identity.repo}`,
    status: 404,
    outcome: 'repository_removed',
  })
  persistEnrichmentWrite(db, runId, writes, () => {
    if (writes) writes.deleteRepository.run(row.id)
    else deleteById(db, row.id)
  })
  counts.deleted404++
  counts.conclusive++
  return null
}

function buildLoadedRepository(
  db: Database,
  row: RepositoryRow,
  identity: NonNullable<ReturnType<typeof parseRepositoryUrl>>,
  previouslyReady: boolean,
  result: Extract<RepoResult<GitHubRepo>, { kind: 'found' }>,
): LoadedRepository | null {
  const canonical = canonicalIdentity(result.data)
  if (!canonical) return null
  const moved = canonical.htmlUrl !== row.html_url
  const duplicate = moved
    ? (db
        .prepare('SELECT * FROM repositories WHERE html_url = ? COLLATE NOCASE AND id != ? ORDER BY id LIMIT 1')
        .get(canonical.htmlUrl, row.id) as RepositoryRow | null)
    : null
  return {
    data: result.data,
    canonical,
    moved,
    ready: previouslyReady || (duplicate !== null && wasReady(duplicate)),
    owner: moved ? canonical.owner : identity.owner,
    repo: moved ? canonical.repo : identity.repo,
    ownerUrl: moved ? canonical.ownerUrl : `https://github.com/${identity.owner}`,
    githubNodeId: result.data.node_id ?? row.github_node_id,
    marketplaceOid: row.marketplace_oid,
    repositoryEtag: result.etag ?? row.repository_etag,
  }
}

async function loadRepository(
  db: Database,
  reader: GitHubReader,
  runId: string,
  row: RepositoryRow,
  identity: NonNullable<ReturnType<typeof parseRepositoryUrl>>,
  previouslyReady: boolean,
  counts: EnrichmentCounts,
  now: () => string,
  policy: RestAttemptPolicy,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): Promise<LoadedRepository | null | RetryLater> {
  let result: RepoResult<GitHubRepo>
  try {
    result = await reader.getRepository(
      identity.owner,
      identity.repo,
      row.archived == null ? undefined : (row.repository_etag ?? undefined),
      { maxAttempts: policy.maxAttempts },
    )
  } catch (error) {
    if (error instanceof GitHubFatalError) logRepositoryFatalError(error, runId, row, identity, log)
    throw error
  }
  if (result.kind === 'not-found') return removeMissingRepository(db, runId, row, identity, counts, log, writes)
  if (result.kind === 'repository-blocked') {
    return handleBlockedRepository(db, runId, row, identity, result, counts, previouslyReady, now, log, writes)
  }
  if (result.kind === 'temporary-error') {
    const deferred = deferTransient(result, policy)
    if (deferred) return deferred
    recordProblem(
      db,
      runId,
      counts,
      row,
      temporaryCategory('repository', result),
      previouslyReady,
      false,
      now,
      totalRetryCount(result, policy),
      log,
      {
        request: `GET /repos/${identity.owner}/${identity.repo}`,
        status: result.status,
        reason: result.reason,
        failureReason: result.failureReason,
        retryable: result.retryable,
      },
      writes,
    )
    return null
  }
  if (result.kind === 'invalid-content') {
    recordProblem(
      db,
      runId,
      counts,
      row,
      'repository_invalid_content',
      previouslyReady,
      true,
      now,
      totalRetryCount(result, policy),
      log,
      {
        request: `GET /repos/${identity.owner}/${identity.repo}`,
        status: result.status,
        reason: result.reason,
        failureReason: result.failureReason,
        retryable: result.retryable,
      },
      writes,
    )
    return null
  }
  if (result.kind === 'not-modified') {
    const cached = loadCachedRepository(row, identity, previouslyReady)
    if (cached) return cached
    recordProblem(db, runId, counts, row, 'repository_not_modified_without_data', previouslyReady, false, now, 0, undefined, {}, writes)
    return null
  }
  const loaded = buildLoadedRepository(db, row, identity, previouslyReady, result)
  if (!loaded) recordProblem(db, runId, counts, row, 'repository_identity_mismatch', previouslyReady, true, now, 0, undefined, {}, writes)
  return loaded
}

async function enrichOne(
  db: Database,
  reader: GitHubReader,
  runId: string,
  row: RepositoryRow,
  counts: EnrichmentCounts,
  removedIds: Set<number>,
  now: () => string,
  policy: RestAttemptPolicy,
  retryQueue: RetryQueue | undefined,
  onProgress?: () => void,
  log?: Log,
  marketplacePolicy?: RestAttemptPolicy,
  writes?: EnrichmentWriteBatch,
): Promise<void> {
  if (removedIds.has(row.id)) return
  if (!row.html_url?.trim()) {
    if (row.owner && row.repo_name) {
      log?.({
        level: 'warn',
        event: 'crawl.repository_removed',
        phase: 'enrichment',
        category: 'repository_blank_url',
        runId,
        message: `Removing repository with an empty URL: ${row.owner}/${row.repo_name}`,
        repository: `${row.owner}/${row.repo_name}`,
        repositoryId: row.id,
        outcome: 'repository_removed',
      })
    }
    persistEnrichmentWrite(db, runId, writes, () => {
      if (writes) writes.deleteRepository.run(row.id)
      else deleteById(db, row.id)
    })
    counts.deletedBlankUrl++
    return
  }
  const previouslyReady = wasReady(row)
  const identity = parseRepositoryUrl(row.html_url)
  if (!identity) {
    recordProblem(db, runId, counts, row, 'invalid_repository_url', previouslyReady, true, now, 0, undefined, {}, writes)
    return
  }
  onProgress?.()
  const loaded = await loadRepository(db, reader, runId, row, identity, previouslyReady, counts, now, policy, log, writes)
  if (isRetryLater(loaded)) {
    queueRetry(retryQueue, row, async () => {
      if (removedIds.has(row.id)) return
      await beginDeferredRetry(reader, loaded)
      await enrichOne(db, reader, runId, row, counts, removedIds, now, RETRY_PASS_REST, undefined, onProgress, log, FRESH_REST)
    })
    return
  }
  if (!loaded) return
  onProgress?.()
  const marketplace = await loadLegacyMarketplace(
    db,
    reader,
    runId,
    row,
    loaded,
    counts,
    removedIds,
    now,
    marketplacePolicy ?? policy,
    log,
    writes,
  )
  if (isRetryLater(marketplace)) {
    queueRetry(retryQueue, row, async () => {
      if (removedIds.has(row.id)) return
      await beginDeferredRetry(reader, marketplace)
      const retried = await loadLegacyMarketplace(db, reader, runId, row, loaded, counts, removedIds, now, RETRY_PASS_REST, log)
      if (!retried || isRetryLater(retried)) return
      const target = persistEnrichment(
        db,
        runId,
        row,
        loaded,
        retried.pluginsCount,
        retried.marketplaceOid,
        retried.marketplaceEtag,
        now(),
        false,
        retried.pluginsJson,
        undefined,
        retried,
      )
      completeEnrichment(counts, target, removedIds)
    })
    return
  }
  if (!marketplace) return
  const target = persistEnrichment(
    db,
    runId,
    row,
    loaded,
    marketplace.pluginsCount,
    marketplace.marketplaceOid,
    marketplace.marketplaceEtag,
    now(),
    false,
    marketplace.pluginsJson,
    writes,
    marketplace,
  )
  completeEnrichment(counts, target, removedIds)
}

function loadGraphQLRepository(db: Database, row: RepositoryRow, data: GitHubGraphQLRepo): LoadedRepository | null {
  const canonical = canonicalIdentity(data)
  if (!canonical) return null
  const moved = canonical.htmlUrl !== row.html_url
  const duplicate = moved
    ? (db
        .prepare('SELECT * FROM repositories WHERE html_url = ? COLLATE NOCASE AND id != ? ORDER BY id LIMIT 1')
        .get(canonical.htmlUrl, row.id) as RepositoryRow | null)
    : null
  return {
    data,
    canonical,
    moved,
    ready: wasReady(row) || (duplicate !== null && wasReady(duplicate)),
    owner: canonical.owner,
    repo: canonical.repo,
    ownerUrl: canonical.ownerUrl,
    githubNodeId: row.github_node_id,
    marketplaceOid: data.marketplace_oid,
    repositoryEtag: row.repository_etag,
  }
}

async function enrichGraphQLOne(
  db: Database,
  reader: GitHubReader,
  runId: string,
  row: RepositoryRow,
  data: GitHubGraphQLRepo | null,
  marketplaceBlob: GitHubGraphQLMarketplaceBlob | null,
  counts: EnrichmentCounts,
  removedIds: Set<number>,
  now: () => string,
  policy: RestAttemptPolicy,
  retryQueue: RetryQueue | undefined,
  onProgress?: () => void,
  log?: Log,
  writes?: EnrichmentWriteBatch,
): Promise<void> {
  if (removedIds.has(row.id)) return
  if (data === null) {
    await enrichOne(db, reader, runId, row, counts, removedIds, now, policy, retryQueue, onProgress, log, undefined, writes)
    return
  }
  if (data.private) {
    const identity = parseRepositoryUrl(row.html_url ?? '')
    log?.({
      level: 'warn',
      event: 'crawl.repository_removed',
      phase: 'enrichment',
      category: 'repository_private',
      runId,
      message: `Repository is private: ${identity ? `${identity.owner}/${identity.repo}` : `id ${row.id}`}; removing it`,
      repository: identity ? `${identity.owner}/${identity.repo}` : null,
      repositoryId: row.id,
      repositoryUrl: row.html_url,
      request: 'POST /graphql',
      outcome: 'repository_removed',
    })
    persistEnrichmentWrite(db, runId, writes, () => {
      if (writes) writes.deleteRepository.run(row.id)
      else deleteById(db, row.id)
    })
    counts.deleted404++
    counts.conclusive++
    return
  }
  const loaded = loadGraphQLRepository(db, row, data)
  if (!loaded) {
    recordProblem(
      db,
      runId,
      counts,
      row,
      'repository_identity_mismatch',
      wasReady(row),
      true,
      now,
      0,
      log,
      {
        request: 'POST /graphql',
      },
      writes,
    )
    return
  }
  onProgress?.()
  const marketplace = loaded.marketplaceOid
    ? await loadGraphQLMarketplace(
        db,
        reader,
        runId,
        row,
        loaded,
        loaded.marketplaceOid,
        marketplaceBlob,
        counts,
        removedIds,
        now,
        policy,
        log,
        writes,
      )
    : await loadLegacyMarketplace(db, reader, runId, row, loaded, counts, removedIds, now, policy, log, writes)
  if (isRetryLater(marketplace)) {
    queueRetry(retryQueue, row, async () => {
      if (removedIds.has(row.id)) return
      await beginDeferredRetry(reader, marketplace)
      return enrichGraphQLOne(
        db,
        reader,
        runId,
        row,
        data,
        marketplaceBlob,
        counts,
        removedIds,
        now,
        RETRY_PASS_REST,
        undefined,
        onProgress,
        log,
      )
    })
    return
  }
  if (!marketplace) return
  const target = persistEnrichment(
    db,
    runId,
    row,
    loaded,
    marketplace.pluginsCount,
    marketplace.marketplaceOid,
    marketplace.marketplaceEtag,
    now(),
    marketplace.clearMarketplaceEtag ?? false,
    marketplace.pluginsJson,
    writes,
    marketplace,
  )
  completeEnrichment(counts, target, removedIds)
}

type GraphQLBatchState = { size: number; stableBatches: number }
type RepositoryProcessed = (row: RepositoryRow) => void

async function enrichLegacyBatch(
  db: Database,
  reader: GitHubReader,
  runId: string,
  rows: RepositoryRow[],
  counts: EnrichmentCounts,
  removedIds: Set<number>,
  now: () => string,
  policy: RestAttemptPolicy,
  retryQueue: RetryQueue | undefined,
  onProgress?: () => void,
  log?: Log,
  onRepositoryProcessed?: RepositoryProcessed,
): Promise<void> {
  for (const row of rows) {
    await enrichOne(db, reader, runId, row, counts, removedIds, now, policy, retryQueue, onProgress, log)
    if (!retryQueue?.deferredIds.has(row.id)) onRepositoryProcessed?.(row)
  }
}

async function recoverGraphQLBatch(
  db: Database,
  reader: GitHubReader,
  runId: string,
  rows: RepositoryRow[],
  counts: EnrichmentCounts,
  removedIds: Set<number>,
  state: GraphQLBatchState,
  now: () => string,
  policy: RestAttemptPolicy,
  retryQueue: RetryQueue | undefined,
  onProgress?: () => void,
  log?: Log,
  onRepositoryProcessed?: RepositoryProcessed,
): Promise<void> {
  state.stableBatches = 0
  if (rows.length <= 10) {
    await enrichLegacyBatch(db, reader, runId, rows, counts, removedIds, now, policy, retryQueue, onProgress, log, onRepositoryProcessed)
    return
  }

  const smallerSize = rows.length > 25 ? 25 : 10
  state.size = smallerSize
  for (let offset = 0; offset < rows.length; offset += smallerSize) {
    await enrichGraphQLBatch(
      db,
      reader,
      runId,
      rows.slice(offset, offset + smallerSize),
      counts,
      removedIds,
      state,
      now,
      policy,
      retryQueue,
      onProgress,
      log,
      onRepositoryProcessed,
    )
  }
}

function tuneGraphQLBatch(state: GraphQLBatchState, rowCount: number, latency: number, cost: number): void {
  if (latency >= 8_000 || cost > 50) {
    state.stableBatches = 0
    state.size = rowCount > 25 ? 25 : 10
    return
  }
  state.stableBatches++
  if (state.stableBatches >= 5) state.size = 50
}

function marketplaceEstimatedBytes(repository: GitHubGraphQLRepo): number {
  return repository.marketplace_byte_size ?? MARKETPLACE_UNKNOWN_BYTES
}

function canFetchMarketplaceByGraphQL(repository: GitHubGraphQLRepo): boolean {
  return repository.marketplace_is_binary === false && marketplaceEstimatedBytes(repository) <= MARKETPLACE_CONTENT_MAX_BYTES
}

async function loadGraphQLMarketplaceBlobs(
  runId: string,
  reader: GitHubReader,
  rows: RepositoryRow[],
  repositories: Array<GitHubGraphQLRepo | null>,
  onProgress?: () => void,
  log?: Log,
): Promise<Map<string, GitHubGraphQLMarketplaceBlob>> {
  const getBlobs = reader.getMarketplaceBlobsByNodeId
  const blobs = new Map<string, GitHubGraphQLMarketplaceBlob>()
  if (!getBlobs) return blobs

  const candidates: Array<{ nodeId: string; estimatedBytes: number }> = []
  const seen = new Set<string>()
  for (const [index, row] of rows.entries()) {
    const repository = repositories[index] ?? null
    const nodeId = row.github_node_id
    if (
      !nodeId ||
      seen.has(nodeId) ||
      !repository ||
      repository.private ||
      repository.marketplace_oid === null ||
      canonicalIdentity(repository) === null ||
      !needsMarketplaceContent(row, repository.marketplace_oid) ||
      !canFetchMarketplaceByGraphQL(repository)
    ) {
      continue
    }
    seen.add(nodeId)
    candidates.push({ nodeId, estimatedBytes: marketplaceEstimatedBytes(repository) })
  }

  const fetchBatch = async (batch: Array<{ nodeId: string; estimatedBytes: number }>): Promise<void> => {
    if (batch.length === 0) return
    onProgress?.()
    let result: Awaited<ReturnType<typeof getBlobs>>
    try {
      result = await getBlobs.call(
        reader,
        batch.map(({ nodeId }) => nodeId),
      )
    } catch (error) {
      if (error instanceof GitHubFatalError) {
        log?.({
          level: 'error',
          event: 'crawl.request_failed',
          phase: 'enrichment',
          category: 'github_fatal_error',
          runId,
          message: `GraphQL marketplace content request failed for ${batch.length} repositories`,
          request: 'POST /graphql',
          status: error.status,
          reason: error.message,
          batchSize: batch.length,
          repositoryUrls: rows
            .filter((row) => batch.some((candidate) => candidate.nodeId === row.github_node_id))
            .map((row) => row.html_url)
            .filter((url): url is string => Boolean(url)),
        })
      }
      throw error
    }
    if (result.kind === 'temporary-error') {
      const canSplit = batch.length > 1 && /timeout|invalid graphql response/i.test(result.reason)
      log?.({
        level: 'warn',
        event: 'crawl.graphql_marketplace_batch_fallback',
        phase: 'enrichment',
        category: 'graphql_marketplace_temporary_error',
        runId,
        message: canSplit
          ? `GraphQL marketplace content batch failed; splitting ${batch.length} repositories`
          : `GraphQL marketplace content unavailable; falling back to REST for ${batch.length} repositories`,
        request: 'POST /graphql',
        status: result.status,
        reason: result.reason,
        batchSize: batch.length,
        repositoryUrls: rows
          .filter((row) => batch.some((candidate) => candidate.nodeId === row.github_node_id))
          .map((row) => row.html_url)
          .filter((url): url is string => Boolean(url)),
        fallback: canSplit ? 'split' : 'REST',
      })
      if (canSplit) {
        reader.noteRetry?.('graphql', graphQLRetryReason(result))
        const midpoint = Math.ceil(batch.length / 2)
        await fetchBatch(batch.slice(0, midpoint))
        await fetchBatch(batch.slice(midpoint))
      }
      return
    }

    for (const [index, candidate] of batch.entries()) {
      const blob = result.data[index] ?? null
      // GitHub may return a migrated global node ID when X-Github-Next-Global-ID is enabled.
      // nodes(ids:) preserves positional alignment, so correlate by the requested ID.
      if (blob) blobs.set(candidate.nodeId, blob)
    }
  }

  let offset = 0
  while (offset < candidates.length) {
    const batch: Array<{ nodeId: string; estimatedBytes: number }> = []
    let estimatedBytes = 0
    while (offset < candidates.length && batch.length < MARKETPLACE_CONTENT_BATCH_SIZE) {
      const candidate = candidates[offset]
      if (!candidate) break
      if (batch.length > 0 && estimatedBytes + candidate.estimatedBytes > MARKETPLACE_CONTENT_MAX_BYTES) break
      batch.push(candidate)
      estimatedBytes += candidate.estimatedBytes
      offset++
    }
    if (batch.length === 0) {
      const candidate = candidates[offset]
      if (!candidate) break
      batch.push(candidate)
      offset++
    }
    await fetchBatch(batch)
  }

  return blobs
}

async function enrichGraphQLBatch(
  db: Database,
  reader: GitHubReader,
  runId: string,
  rows: RepositoryRow[],
  counts: EnrichmentCounts,
  removedIds: Set<number>,
  state: GraphQLBatchState,
  now: () => string,
  policy: RestAttemptPolicy,
  retryQueue: RetryQueue | undefined,
  onProgress?: () => void,
  log?: Log,
  onRepositoryProcessed?: RepositoryProcessed,
): Promise<void> {
  const getBatch = reader.getRepositoriesByNodeId
  if (!getBatch) {
    return enrichLegacyBatch(db, reader, runId, rows, counts, removedIds, now, policy, retryQueue, onProgress, log, onRepositoryProcessed)
  }

  const ids = rows.map((row) => row.github_node_id as string)
  onProgress?.()
  const startedAt = Date.now()
  let result: Awaited<ReturnType<typeof getBatch>>
  try {
    result = await getBatch.call(reader, ids)
  } catch (error) {
    if (error instanceof GitHubFatalError) {
      log?.({
        level: 'error',
        event: 'crawl.request_failed',
        phase: 'enrichment',
        category: 'github_fatal_error',
        runId,
        message: `GraphQL batch failed for ${rows.length} repositories`,
        request: 'POST /graphql',
        status: error.status,
        reason: error.message,
        batchSize: rows.length,
        repositoryUrls: rows.map((row) => row.html_url).filter((url): url is string => Boolean(url)),
      })
    }
    throw error
  }
  const latency = Date.now() - startedAt
  if (result.kind === 'temporary-error') {
    if (rows.length > 10) reader.noteRetry?.('graphql', graphQLRetryReason(result))
    log?.({
      level: 'warn',
      event: 'crawl.graphql_batch_fallback',
      phase: 'enrichment',
      category: 'graphql_temporary_error',
      runId,
      message: `GraphQL batch failed; retrying ${rows.length} repositories via REST`,
      request: 'POST /graphql',
      status: result.status,
      reason: result.reason,
      failureReason: result.failureReason,
      retryable: result.retryable,
      batchSize: rows.length,
      repositoryUrls: rows.map((row) => row.html_url).filter((url): url is string => Boolean(url)),
      fallback: 'REST',
    })
    await recoverGraphQLBatch(
      db,
      reader,
      runId,
      rows,
      counts,
      removedIds,
      state,
      now,
      policy,
      retryQueue,
      onProgress,
      log,
      onRepositoryProcessed,
    )
    return
  }

  tuneGraphQLBatch(state, rows.length, latency, result.rateLimit.cost)
  const marketplaceBlobs = await loadGraphQLMarketplaceBlobs(runId, reader, rows, result.data, onProgress, log)
  const writes = createEnrichmentWriteBatch(db)
  for (const [index, row] of rows.entries()) {
    const marketplaceBlob = row.github_node_id ? (marketplaceBlobs.get(row.github_node_id) ?? null) : null
    await enrichGraphQLOne(
      db,
      reader,
      runId,
      row,
      result.data[index] ?? null,
      marketplaceBlob,
      counts,
      removedIds,
      now,
      policy,
      retryQueue,
      onProgress,
      log,
      writes,
    )
  }
  commitEnrichmentWriteBatch(db, runId, writes)
  for (const row of rows) {
    if (!retryQueue?.deferredIds.has(row.id)) onRepositoryProcessed?.(row)
  }
}

function createRepositoryProgressTracker(
  db: Database,
  runId: string,
  removedIds: Set<number>,
  now: () => string,
): (row: RepositoryRow) => void {
  const processedIds = new Set<number>()
  const accountedRemovedIds = new Set<number>()
  return (row: RepositoryRow) => {
    let processed = 0
    if (!processedIds.has(row.id)) {
      processedIds.add(row.id)
      processed++
    }
    if (removedIds.size !== accountedRemovedIds.size) {
      for (const removedId of removedIds) {
        if (accountedRemovedIds.has(removedId)) continue
        accountedRemovedIds.add(removedId)
        if (processedIds.has(removedId)) continue
        processedIds.add(removedId)
        processed++
      }
    }
    if (processed > 0) advanceRunPhase(db, runId, processed, now())
  }
}

/**
 * Persist only the contiguous completed prefix of the rotating selection.
 * A selected ID removed by a canonical merge has no remaining work.
 */
function createReadyRefreshProgressTracker(
  db: Database,
  selectedIds: number[],
  removedIds: Set<number>,
  trackRepositoryProgress: (row: RepositoryRow) => void,
): (row: RepositoryRow) => void {
  const selected = new Set(selectedIds)
  const completed = new Set<number>()
  let next = 0
  return (row) => {
    trackRepositoryProgress(row)
    if (selected.has(row.id)) completed.add(row.id)
    for (const removedId of removedIds) {
      if (selected.has(removedId)) completed.add(removedId)
    }

    // Processing happens in ascending ID order, but selection may wrap. Never
    // checkpoint past an unfinished ID, including during deferred retries.
    let lastCompleted: number | undefined
    while (next < selectedIds.length) {
      const id = selectedIds[next]
      if (id === undefined || !completed.has(id)) break
      completed.delete(id)
      lastCompleted = id
      next++
    }
    if (lastCompleted !== undefined) setSetting(db, READY_REFRESH_CURSOR_SETTING, String(lastCompleted))
  }
}

type EnrichmentPageContext = {
  db: Database
  reader: GitHubReader
  runId: string
  counts: EnrichmentCounts
  removedIds: Set<number>
  pendingCandidateIds: Set<number>
  readyRefreshIds: Set<number>
  retryQueue: RetryQueue
  batchState: { size: number; stableBatches: number }
  now: () => string
  onProgress?: () => void
  log?: Log
  markRepositoryProcessed: (row: RepositoryRow) => void
}

function hasStaleReadyCache(row: RepositoryRow): boolean {
  return (
    row.plugins_count !== null &&
    (row.manifest_kind === null ||
      (row.manifest_kind === 'marketplace' && row.marketplace_parser_version !== MARKETPLACE_PARSER_VERSION) ||
      (row.marketplace_failed_oid !== null && row.marketplace_failed_parser_version !== MARKETPLACE_INVALID_CONTENT_CACHE_VERSION) ||
      (row.manifest_kind === 'standalone-plugin' && !hasUsableStandaloneCache(row)) ||
      parsePluginSummariesJson(row.plugins_json) === null)
  )
}

function isStandaloneInCooldown(row: RepositoryRow, at: string): boolean {
  return (
    row.plugin_manifest_failed_parser_version === STANDALONE_PLUGIN_PARSER_VERSION &&
    Date.parse(row.plugin_manifest_failed_checked_at ?? '') > Date.parse(at) - STANDALONE_INVALID_RECHECK_INTERVAL_MS
  )
}

function selectEligibleEnrichmentRows(
  rows: RepositoryRow[],
  { db, counts, pendingCandidateIds, readyRefreshIds, now, markRepositoryProcessed }: EnrichmentPageContext,
): RepositoryRow[] {
  const eligibleRows: RepositoryRow[] = []
  for (const row of rows) {
    // Valid ready rows outside the rotating cohort retain their cached metadata.
    if (row.plugins_count !== null && wasReady(row) && !hasStaleReadyCache(row) && !readyRefreshIds.has(row.id)) {
      counts.readyRefreshSkipped++
      markRepositoryProcessed(row)
      continue
    }
    if (isBlockedRepositoryCandidate(db, row.html_url ?? '', row.github_node_id, now())) {
      counts.conclusive++
      counts.unchangedOnError++
      markRepositoryProcessed(row)
      continue
    }
    const knownInvalidMarketplace =
      row.marketplace_failed_oid !== null && row.marketplace_failed_parser_version === MARKETPLACE_INVALID_CONTENT_CACHE_VERSION
    if (row.plugins_count !== null || knownInvalidMarketplace || pendingCandidateIds.has(row.id)) {
      eligibleRows.push(row)
    } else if (isStandaloneInCooldown(row, now())) {
      markRepositoryProcessed(row)
    } else {
      counts.deferredCandidates++
    }
  }
  return eligibleRows
}

async function enrichPage(rows: RepositoryRow[], context: EnrichmentPageContext): Promise<void> {
  const { db, reader, runId, counts, removedIds, retryQueue, batchState, now, onProgress, log, markRepositoryProcessed } = context
  const eligibleRows = selectEligibleEnrichmentRows(rows, context)
  const graphQLRows = eligibleRows.filter((row) => row.github_node_id && parseRepositoryUrl(row.html_url ?? ''))
  const legacyRows = eligibleRows.filter((row) => !row.github_node_id || !parseRepositoryUrl(row.html_url ?? ''))
  for (const row of legacyRows) {
    if (!removedIds.has(row.id)) {
      await enrichOne(db, reader, runId, row, counts, removedIds, now, FIRST_PASS_REST, retryQueue, onProgress, log)
    }
    if (!retryQueue.deferredIds.has(row.id)) markRepositoryProcessed(row)
  }
  for (let offset = 0; offset < graphQLRows.length; ) {
    const batch = graphQLRows.slice(offset, offset + batchState.size)
    offset += batch.length
    await enrichGraphQLBatch(
      db,
      reader,
      runId,
      batch,
      counts,
      removedIds,
      batchState,
      now,
      FIRST_PASS_REST,
      retryQueue,
      onProgress,
      log,
      markRepositoryProcessed,
    )
  }
}

function selectPendingCandidatesForRun(db: Database, counts: EnrichmentCounts, limit: number, at: string): Set<number> {
  const storedCursor = Number(getSetting(db, PENDING_CANDIDATE_CURSOR_SETTING) ?? '0')
  const candidateCursor = Number.isSafeInteger(storedCursor) && storedCursor > 0 ? storedCursor : 0
  counts.pendingQueueBefore = snapshotPendingCandidateQueue(db, at).count
  const ids = new Set(selectPendingCandidateIds(db, candidateCursor, limit, at))
  counts.pendingQueueSelected = ids.size
  if (ids.size > 0) setSetting(db, PENDING_CANDIDATE_CURSOR_SETTING, String([...ids].at(-1)))
  return ids
}

function selectReadyCandidatesForRun(db: Database, counts: EnrichmentCounts, limit: number): number[] {
  const storedCursor = Number(getSetting(db, READY_REFRESH_CURSOR_SETTING) ?? '0')
  const readyCursor = Number.isSafeInteger(storedCursor) && storedCursor > 0 ? storedCursor : 0
  const selected = selectReadyRefreshIds(db, readyCursor, limit)
  counts.readyRefreshSelected = selected.length
  return selected
}

async function drainEnrichmentRetries(
  queue: RetryQueue,
  runId: string,
  markRepositoryProcessed: (row: RepositoryRow) => void,
  onProgress?: () => void,
  log?: Log,
): Promise<void> {
  if (queue.tasks.length > 0) {
    log?.({
      level: 'info',
      event: 'crawl.retry_queue_started',
      phase: 'enrichment',
      category: 'retry_queue',
      runId,
      message: `Retrying ${queue.tasks.length} repositories after the first enrichment pass`,
      queued: queue.tasks.length,
    })
  }
  for (const retry of queue.tasks) {
    await retry.run()
    markRepositoryProcessed(retry.row)
    onProgress?.()
  }
  if (queue.tasks.length > 0) {
    log?.({
      level: 'info',
      event: 'crawl.retry_queue_completed',
      phase: 'enrichment',
      category: 'retry_queue',
      runId,
      message: `Completed retry queue for ${queue.tasks.length} repositories`,
      queued: queue.tasks.length,
    })
  }
}

export async function enrichRepositories(
  db: Database,
  reader: GitHubReader,
  runId: string,
  onProgress?: () => void,
  now: () => string = () => new Date().toISOString(),
  log?: Log,
  maxPendingCandidates = MAX_PENDING_CANDIDATES_PER_RUN,
  maxReadyRefreshCandidates = MAX_READY_REFRESH_CANDIDATES_PER_RUN,
): Promise<EnrichmentCounts> {
  if (!Number.isSafeInteger(maxPendingCandidates) || maxPendingCandidates < 0)
    throw new Error('maxPendingCandidates must be a nonnegative safe integer')
  if (!Number.isSafeInteger(maxReadyRefreshCandidates) || maxReadyRefreshCandidates < 0)
    throw new Error('maxReadyRefreshCandidates must be a nonnegative safe integer')
  if (getRun(db, runId)?.phase !== 'enrichment') {
    const total = (db.prepare('SELECT COUNT(*) AS count FROM repositories').get() as { count: number }).count
    startRunPhase(db, runId, 'enrichment', now(), total)
  }
  const counts: EnrichmentCounts = {
    updated: 0,
    unchangedOnError: 0,
    newReady: 0,
    newIncomplete: 0,
    deleted404: 0,
    deletedBlankUrl: 0,
    conclusive: 0,
    warnings: 0,
    deferredCandidates: 0,
    readyRefreshSelected: 0,
    readyRefreshSkipped: 0,
    pendingQueueBefore: 0,
    pendingQueueSelected: 0,
    pendingQueueAfter: 0,
    oldestPendingCreatedAt: null,
    knownInvalidSkipped: 0,
  }
  let lastId = 0
  const pendingCandidateIds = selectPendingCandidatesForRun(db, counts, maxPendingCandidates, now())
  const readyRefreshSelection = selectReadyCandidatesForRun(db, counts, maxReadyRefreshCandidates)
  const readyRefreshIds = new Set(readyRefreshSelection)
  const removedIds = new Set<number>()
  const retryQueue: RetryQueue = { tasks: [], deferredIds: new Set<number>() }
  const trackRepositoryProgress = createRepositoryProgressTracker(db, runId, removedIds, now)
  const markRepositoryProcessed = createReadyRefreshProgressTracker(db, readyRefreshSelection, removedIds, trackRepositoryProgress)
  const batchState = { size: 25, stableBatches: 0 }
  while (true) {
    const rows = listForEnrichment(db, lastId, 50)
    if (rows.length === 0) break
    for (const row of rows) lastId = row.id
    await enrichPage(rows, {
      db,
      reader,
      runId,
      counts,
      removedIds,
      pendingCandidateIds,
      readyRefreshIds,
      retryQueue,
      batchState,
      now,
      ...(onProgress === undefined ? {} : { onProgress }),
      ...(log === undefined ? {} : { log }),
      markRepositoryProcessed,
    })
    onProgress?.()
  }

  await drainEnrichmentRetries(retryQueue, runId, markRepositoryProcessed, onProgress, log)
  const snapshotAt = now()
  const pendingQueueAfter = snapshotPendingCandidateQueue(db, snapshotAt)
  counts.pendingQueueAfter = pendingQueueAfter.count
  counts.oldestPendingCreatedAt = pendingQueueAfter.oldestCreatedAt
  counts.pendingQueueHealth = pendingQueueHealth(db, snapshotAt)
  return counts
}
