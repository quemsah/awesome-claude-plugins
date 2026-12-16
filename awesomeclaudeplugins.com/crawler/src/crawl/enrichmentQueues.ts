import type { Database, SQLQueryBindings } from 'bun:sqlite'
import { MARKETPLACE_INVALID_CONTENT_CACHE_VERSION } from '../github/marketplace.js'
import { STANDALONE_PLUGIN_PARSER_VERSION } from '../github/standalonePlugin.js'
import type { Log } from '../logging.js'
import {
  BLOCKED_REPOSITORY_RECHECK_INTERVAL_MS,
  isBlockedRepositoryCandidate,
  listForEnrichment,
  type RepositoryRow,
} from '../storage/repositories.js'
import { advanceRunPhase, getRun, getSetting, setSetting, startRunPhase } from '../storage/runs.js'

export type EnrichmentQueueCounts = {
  deferredCandidates: number
  readyRefreshSelected: number
  readyRefreshSkipped: number
  pendingQueueBefore: number
  pendingQueueSelected: number
  pendingQueueAfter: number
  /** Discovery timestamp, not time spent waiting for enrichment. */
  oldestPendingCreatedAt: string | null
  pendingQueueHealth?: PendingQueueHealth
}

type QueueRun = {
  db: Database
  runId: string
  now: () => string
  onProgress: (() => void) | undefined
  log: Log | undefined
  counts: EnrichmentQueueCounts & { conclusive: number; unchangedOnError: number }
  removedIds: ReadonlySet<number>
  maxPendingCandidates: number
  maxReadyRefreshCandidates: number
  canReuseReadyCache: (row: RepositoryRow) => boolean
}

export type EnrichmentProgress = {
  defer: (id: number, retry: () => Promise<void>) => void
  /** Call after the row or its entire write batch has committed. */
  committed: (id: number) => void
}

const PENDING_CANDIDATE_CURSOR_SETTING = 'enrichment_pending_candidate_cursor'
const READY_REFRESH_CURSOR_SETTING = 'enrichment_ready_refresh_cursor'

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

function readCursor(db: Database, setting: string): number {
  const value = Number(getSetting(db, setting) ?? '0')
  return Number.isSafeInteger(value) && value > 0 ? value : 0
}

function rotatingIds(db: Database, cursor: number, limit: number, predicate: string, bindings: SQLQueryBindings[] = []): number[] {
  if (limit === 0) return []
  function read(comparison: '>' | '<=', count: number): number[] {
    const rows = db
      .prepare(`SELECT r.id FROM repositories r WHERE ${predicate} AND r.id ${comparison} ? ORDER BY r.id LIMIT ?`)
      .all(...bindings, cursor, count) as Array<{ id: number }>
    return rows.map(({ id }) => id)
  }
  const ids = read('>', limit)
  if (ids.length < limit && cursor > 0) ids.push(...read('<=', limit - ids.length))
  return ids
}

function selectCohorts({ db, counts, now, maxPendingCandidates, maxReadyRefreshCandidates }: QueueRun) {
  const at = now()
  const pendingCursor = readCursor(db, PENDING_CANDIDATE_CURSOR_SETTING)
  counts.pendingQueueBefore = snapshotPendingCandidateQueue(db, at).count
  const pending = rotatingIds(db, pendingCursor, maxPendingCandidates, ACTIVE_PENDING, pendingQueueBindings(at))
  counts.pendingQueueSelected = pending.length
  // Reserve pending slots immediately so a failing low ID cannot starve the next run.
  const lastPending = pending.at(-1)
  if (lastPending !== undefined) setSetting(db, PENDING_CANDIDATE_CURSOR_SETTING, String(lastPending))

  const ready = rotatingIds(db, readCursor(db, READY_REFRESH_CURSOR_SETTING), maxReadyRefreshCandidates, 'r.plugins_count IS NOT NULL')
  counts.readyRefreshSelected = ready.length
  return { pending: new Set(pending), ready: new Set(ready), readyOrder: ready }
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

function isStandaloneInCooldown(row: RepositoryRow, at: string): boolean {
  return (
    row.plugin_manifest_failed_parser_version === STANDALONE_PLUGIN_PARSER_VERSION &&
    Date.parse(row.plugin_manifest_failed_checked_at ?? '') > Date.parse(at) - STANDALONE_INVALID_RECHECK_INTERVAL_MS
  )
}

function selectEligibleRows(
  rows: RepositoryRow[],
  { db, now, counts, canReuseReadyCache }: QueueRun,
  { ready, pending }: ReturnType<typeof selectCohorts>,
  markProcessed: (id: number) => void,
): RepositoryRow[] {
  const eligibleRows: RepositoryRow[] = []
  for (const row of rows) {
    // Valid ready rows outside the rotating cohort retain their cached metadata.
    if (row.plugins_count !== null && canReuseReadyCache(row) && !ready.has(row.id)) {
      counts.readyRefreshSkipped++
      markProcessed(row.id)
      continue
    }
    if (isBlockedRepositoryCandidate(db, row.html_url ?? '', row.github_node_id, now())) {
      counts.conclusive++
      counts.unchangedOnError++
      markProcessed(row.id)
      continue
    }
    const knownInvalidMarketplace =
      row.marketplace_failed_oid !== null && row.marketplace_failed_parser_version === MARKETPLACE_INVALID_CONTENT_CACHE_VERSION
    if (row.plugins_count !== null || knownInvalidMarketplace || pending.has(row.id)) {
      eligibleRows.push(row)
    } else if (isStandaloneInCooldown(row, now())) {
      markProcessed(row.id)
    } else {
      counts.deferredCandidates++
    }
  }
  return eligibleRows
}

function trackProgress({ db, runId, removedIds, now }: QueueRun, readyOrder: number[]) {
  const processed = new Set<number>()
  let accountedRemovals = 0
  let next = 0
  return (id: number) => {
    const before = processed.size
    processed.add(id)
    // Merged IDs can be on later pages, already processed, or waiting for retry.
    if (removedIds.size !== accountedRemovals) {
      for (const removed of removedIds) processed.add(removed)
      accountedRemovals = removedIds.size
    }
    const delta = processed.size - before
    if (delta > 0) advanceRunPhase(db, runId, delta, now())

    // Ready progress follows selection order, not page order. Never checkpoint
    // past an unfinished row, even across a wrap or a deferred retry.
    let lastCompleted: number | undefined
    while (next < readyOrder.length) {
      const current = readyOrder[next]
      if (current === undefined || !processed.has(current)) break
      lastCompleted = current
      next++
    }
    if (lastCompleted !== undefined) setSetting(db, READY_REFRESH_CURSOR_SETTING, String(lastCompleted))
  }
}

type RetryTask = { id: number; run: () => Promise<void> }

async function drainRetries(
  { runId, removedIds, log, onProgress }: QueueRun,
  tasks: RetryTask[],
  markProcessed: (id: number) => void,
): Promise<void> {
  if (tasks.length === 0) return
  log?.({
    level: 'info',
    event: 'crawl.retry_queue_started',
    phase: 'enrichment',
    category: 'retry_queue',
    runId,
    message: `Retrying ${tasks.length} repositories after the first enrichment pass`,
    queued: tasks.length,
  })
  for (const task of tasks) {
    if (!removedIds.has(task.id)) await task.run()
    markProcessed(task.id)
    onProgress?.()
  }
  log?.({
    level: 'info',
    event: 'crawl.retry_queue_completed',
    phase: 'enrichment',
    category: 'retry_queue',
    runId,
    message: `Completed retry queue for ${tasks.length} repositories`,
    queued: tasks.length,
  })
}

/** Owns both rotating selections, per-page progress and the deferred retry pass. */
export async function runEnrichmentQueues(
  run: QueueRun,
  processPage: (rows: RepositoryRow[], progress: EnrichmentProgress) => Promise<void>,
): Promise<void> {
  const { db, runId, counts, now, maxPendingCandidates, maxReadyRefreshCandidates } = run
  if (!Number.isSafeInteger(maxPendingCandidates) || maxPendingCandidates < 0)
    throw new Error('maxPendingCandidates must be a nonnegative safe integer')
  if (!Number.isSafeInteger(maxReadyRefreshCandidates) || maxReadyRefreshCandidates < 0)
    throw new Error('maxReadyRefreshCandidates must be a nonnegative safe integer')
  if (getRun(db, runId)?.phase !== 'enrichment') {
    const total = (db.prepare('SELECT COUNT(*) AS count FROM repositories').get() as { count: number }).count
    startRunPhase(db, runId, 'enrichment', now(), total)
  }

  const cohorts = selectCohorts(run)
  const markProcessed = trackProgress(run, cohorts.readyOrder)
  const tasks: RetryTask[] = []
  const deferred = new Set<number>()
  const progress: EnrichmentProgress = {
    defer(id, retry) {
      deferred.add(id)
      tasks.push({ id, run: retry })
    },
    committed(id) {
      if (!deferred.has(id)) markProcessed(id)
    },
  }

  let lastId = 0
  while (true) {
    const rows = listForEnrichment(db, lastId, 50)
    if (rows.length === 0) break
    for (const row of rows) lastId = row.id
    await processPage(selectEligibleRows(rows, run, cohorts, markProcessed), progress)
    run.onProgress?.()
  }
  await drainRetries(run, tasks, markProcessed)
  const snapshotAt = now()
  const pendingQueueAfter = snapshotPendingCandidateQueue(db, snapshotAt)
  counts.pendingQueueAfter = pendingQueueAfter.count
  counts.oldestPendingCreatedAt = pendingQueueAfter.oldestCreatedAt
  counts.pendingQueueHealth = pendingQueueHealth(db, snapshotAt)
}
