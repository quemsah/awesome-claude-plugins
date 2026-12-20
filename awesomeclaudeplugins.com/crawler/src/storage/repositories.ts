import type { Database } from 'bun:sqlite'
import { isValidGitHubPathSegment } from '../github/identifiers.js'
import { MARKETPLACE_INVALID_CONTENT_CACHE_VERSION } from '../github/marketplace.js'
import { STANDALONE_PLUGIN_PARSER_VERSION } from '../github/standalonePlugin.js'

export interface RepositoryRow {
  id: number
  html_url: string | null
  stargazers_count: number | null
  forks_count: number | null
  subscribers_count: number | null
  description: string | null
  owner: string | null
  owner_url: string | null
  repo_name: string | null
  repo_updated: string | null
  license?: string | null
  archived?: number | null
  plugins_count: number | null
  plugins_json: string | null
  catalog_updated_at: string | null
  github_node_id: string | null
  marketplace_oid: string | null
  repository_etag: string | null
  marketplace_etag: string | null
  marketplace_parser_version: number | null
  marketplace_failed_oid: string | null
  marketplace_failed_parser_version: number | null
  createdAt: string
  updatedAt: string
  last_health_check_at: string | null
  manifest_kind?: 'marketplace' | 'standalone-plugin' | null
  plugin_manifest_etag?: string | null
  plugin_manifest_parser_version?: number | null
  plugin_manifest_failed_etag?: string | null
  plugin_manifest_failed_parser_version?: number | null
  plugin_manifest_failed_checked_at?: string | null
  blocked_at?: string | null
  blocked_reason?: string | null
}

export type EnrichmentFields = Pick<
  RepositoryRow,
  | 'stargazers_count'
  | 'forks_count'
  | 'subscribers_count'
  | 'description'
  | 'owner'
  | 'owner_url'
  | 'repo_name'
  | 'repo_updated'
  | 'plugins_count'
> &
  Partial<
    Pick<
      RepositoryRow,
      | 'github_node_id'
      | 'marketplace_oid'
      | 'repository_etag'
      | 'marketplace_etag'
      | 'marketplace_parser_version'
      | 'plugins_json'
      | 'license'
      | 'archived'
      | 'manifest_kind'
      | 'plugin_manifest_etag'
      | 'plugin_manifest_parser_version'
    >
  >

export type PublishableRepository = Pick<
  RepositoryRow,
  | 'id'
  | 'html_url'
  | 'stargazers_count'
  | 'forks_count'
  | 'subscribers_count'
  | 'description'
  | 'owner'
  | 'owner_url'
  | 'repo_name'
  | 'plugins_count'
  | 'catalog_updated_at'
> & {
  plugins_json?: string | null
  pushed_at?: string | null
  catalog_added_at?: string | null
  license?: string | null
  archived?: boolean | number | null
  manifest_kind?: 'marketplace' | 'standalone-plugin' | null
}

export function findRepositoryIdByUrl(db: Database, htmlUrl: string): number | null {
  const row = db.prepare('SELECT id FROM repositories WHERE html_url = ? COLLATE NOCASE ORDER BY id LIMIT 1').get(htmlUrl) as
    | { id: number }
    | undefined
  return row?.id ?? null
}

export function findDuplicateRepositoryRow(db: Database, htmlUrl: string, excludeId: number): RepositoryRow | null {
  const row = db
    .prepare('SELECT * FROM repositories WHERE html_url = ? COLLATE NOCASE AND id != ? ORDER BY id LIMIT 1')
    .get(htmlUrl, excludeId) as RepositoryRow | undefined
  return row ?? null
}

export function findDuplicateRepositoryId(db: Database, htmlUrl: string, excludeId: number): number | null {
  const row = db
    .prepare('SELECT id FROM repositories WHERE html_url = ? COLLATE NOCASE AND id != ? ORDER BY id LIMIT 1')
    .get(htmlUrl, excludeId) as { id: number } | undefined
  return row?.id ?? null
}

export function createDiscoveryWriter(db: Database) {
  const find = db.prepare('SELECT id FROM repositories WHERE html_url = ? COLLATE NOCASE ORDER BY id LIMIT 1')
  const updateNodeId = db.prepare('UPDATE repositories SET github_node_id = ? WHERE id = ? AND github_node_id IS NOT ?')
  const updateDescription = db.prepare(`
    UPDATE repositories SET description = ?, updatedAt = ?
    WHERE id = ? AND (owner IS NULL OR repo_name IS NULL OR owner_url IS NULL)
  `)
  const insert = db.prepare('INSERT INTO repositories (html_url, description, github_node_id, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)')

  return (htmlUrl: string, description: string | null, at = new Date().toISOString(), githubNodeId?: string) => {
    if (!htmlUrl.trim()) throw new Error('Discovery URL must not be blank')

    const existing = find.get(htmlUrl) as { id: number } | undefined
    if (existing) {
      if (githubNodeId) updateNodeId.run(githubNodeId, existing.id, githubNodeId)
      updateDescription.run(description, at, existing.id)
      return { id: existing.id, existing: true }
    }

    const result = insert.run(htmlUrl, description, githubNodeId ?? null, at, at)
    return { id: Number(result.lastInsertRowid), existing: false }
  }
}

export function upsertDiscovery(
  db: Database,
  htmlUrl: string,
  description: string | null,
  at = new Date().toISOString(),
  githubNodeId?: string,
): number {
  return createDiscoveryWriter(db)(htmlUrl, description, at, githubNodeId).id
}

const enrichedUpdateSql = `
  UPDATE repositories SET
    stargazers_count = @stargazers_count,
    forks_count = @forks_count,
    subscribers_count = @subscribers_count,
    description = @description,
    owner = @owner,
    owner_url = @owner_url,
    repo_name = @repo_name,
    repo_updated = @repo_updated,
    license = CASE WHEN @license_known = 1 THEN @license ELSE license END,
    archived = COALESCE(@archived, archived),
    plugins_count = @plugins_count,
    plugins_json = COALESCE(@plugins_json, plugins_json),
    manifest_kind = COALESCE(@manifest_kind, manifest_kind),
    plugin_manifest_etag = CASE WHEN @manifest_kind = 'marketplace' THEN NULL WHEN @manifest_kind = 'standalone-plugin' THEN @plugin_manifest_etag ELSE plugin_manifest_etag END,
    plugin_manifest_parser_version = CASE WHEN @manifest_kind = 'marketplace' THEN NULL ELSE COALESCE(@plugin_manifest_parser_version, plugin_manifest_parser_version) END,
    marketplace_failed_oid = CASE WHEN @manifest_kind = 'standalone-plugin' THEN NULL ELSE marketplace_failed_oid END,
    marketplace_failed_parser_version = CASE WHEN @manifest_kind = 'standalone-plugin' THEN NULL ELSE marketplace_failed_parser_version END,
    github_node_id = COALESCE(@github_node_id, github_node_id),
    marketplace_oid = CASE WHEN @manifest_kind = 'standalone-plugin' THEN NULL ELSE COALESCE(@marketplace_oid, marketplace_oid) END,
    repository_etag = COALESCE(@repository_etag, repository_etag),
    marketplace_etag = CASE WHEN @manifest_kind = 'standalone-plugin' THEN NULL ELSE COALESCE(@marketplace_etag, marketplace_etag) END,
    marketplace_parser_version = CASE WHEN @manifest_kind = 'standalone-plugin' THEN NULL ELSE COALESCE(@marketplace_parser_version, marketplace_parser_version) END,
    updatedAt = @updatedAt
  WHERE id = @id
`

const deleteRepositorySql = 'DELETE FROM repositories WHERE id = ?'
const clearMarketplaceFailureSql =
  'UPDATE repositories SET marketplace_failed_oid = NULL, marketplace_failed_parser_version = NULL WHERE id = ?'
const clearMarketplaceEtagSql = 'UPDATE repositories SET marketplace_etag = NULL WHERE id = ?'
const setMarketplaceFailureSql = 'UPDATE repositories SET marketplace_failed_oid = ?, marketplace_failed_parser_version = ? WHERE id = ?'
const clearRepositoryIdentitySql = `
  UPDATE repositories SET
    owner = NULL,
    owner_url = NULL,
    repo_name = NULL,
    github_node_id = COALESCE(?, github_node_id),
    repository_etag = COALESCE(?, repository_etag),
    updatedAt = ?
  WHERE id = ?
`
const clearPluginManifestFailureSql = `
  UPDATE repositories SET plugin_manifest_failed_etag = NULL, plugin_manifest_failed_parser_version = NULL,
    plugin_manifest_failed_checked_at = NULL WHERE id = ?
`
const persistInvalidStandaloneManifestSql = `
  UPDATE repositories SET plugin_manifest_failed_etag = ?, plugin_manifest_failed_parser_version = ?,
    plugin_manifest_failed_checked_at = ?, marketplace_failed_oid = NULL, marketplace_failed_parser_version = NULL
  WHERE id = ?
`
const markRepositoryBlockedSql = `
  UPDATE repositories SET
    blocked_at = ?,
    blocked_reason = ?,
    repository_etag = NULL,
    marketplace_etag = NULL,
    plugin_manifest_etag = NULL,
    last_health_check_at = COALESCE(last_health_check_at, ?),
    updatedAt = ?
  WHERE id = ? OR (html_url = ? COLLATE NOCASE OR (github_node_id IS NOT NULL AND github_node_id = ?))
`

export interface EnrichmentPersistence {
  updateEnriched(id: number, fields: EnrichmentFields, at: string): boolean
  deleteRepository(id: number): void
  clearMarketplaceFailure(id: number): void
  clearMarketplaceEtag(id: number): void
  setMarketplaceFailure(id: number, marketplaceFailedOid: string, parserVersion: number): void
  clearRepositoryIdentity(id: number, githubNodeId: string | null, repositoryEtag: string | null, updatedAt: string): void
  clearPluginManifestFailure(id: number): void
  persistInvalidStandaloneManifest(id: number, etag: string | null, parserVersion: number, checkedAt: string): void
  markBlocked(id: number, htmlUrl: string | null, githubNodeId: string | null, reason: string, blockedAt: string, updatedAt: string): void
}

const enrichmentPersistenceByDatabase = new WeakMap<Database, EnrichmentPersistence>()

export function createEnrichmentPersistence(db: Database): EnrichmentPersistence {
  const cached = enrichmentPersistenceByDatabase.get(db)
  if (cached) return cached

  const updateEnrichedStatement = prepareEnrichedUpdate(db)
  const deleteRepository = db.prepare(deleteRepositorySql)
  const clearMarketplaceFailure = db.prepare(clearMarketplaceFailureSql)
  const clearMarketplaceEtag = db.prepare(clearMarketplaceEtagSql)
  const setMarketplaceFailure = db.prepare(setMarketplaceFailureSql)
  const clearRepositoryIdentity = db.prepare(clearRepositoryIdentitySql)
  const clearPluginManifestFailure = db.prepare(clearPluginManifestFailureSql)
  const persistInvalidStandaloneManifest = db.prepare(persistInvalidStandaloneManifestSql)
  const markBlocked = db.prepare(markRepositoryBlockedSql)

  const persistence: EnrichmentPersistence = {
    updateEnriched: updateEnrichedStatement,
    deleteRepository(id) {
      deleteRepository.run(id)
    },
    clearMarketplaceFailure(id) {
      clearMarketplaceFailure.run(id)
    },
    clearMarketplaceEtag(id) {
      clearMarketplaceEtag.run(id)
    },
    setMarketplaceFailure(id, marketplaceFailedOid, parserVersion) {
      setMarketplaceFailure.run(marketplaceFailedOid, parserVersion, id)
    },
    clearRepositoryIdentity(id, githubNodeId, repositoryEtag, updatedAt) {
      clearRepositoryIdentity.run(githubNodeId, repositoryEtag, updatedAt, id)
    },
    clearPluginManifestFailure(id) {
      clearPluginManifestFailure.run(id)
    },
    persistInvalidStandaloneManifest(id, etag, parserVersion, checkedAt) {
      persistInvalidStandaloneManifest.run(etag, parserVersion, checkedAt, id)
    },
    markBlocked(id, htmlUrl, githubNodeId, reason, blockedAt, updatedAt) {
      markBlocked.run(blockedAt, reason, blockedAt, updatedAt, id, htmlUrl ?? '', githubNodeId)
    },
  }
  enrichmentPersistenceByDatabase.set(db, persistence)
  return persistence
}

function assertValidEnrichmentCounts(fields: EnrichmentFields): void {
  for (const field of ['stargazers_count', 'forks_count', 'subscribers_count', 'plugins_count'] as const) {
    const count = fields[field]
    if (count !== null && (!Number.isSafeInteger(count) || count < 0)) {
      throw new Error(`${field} must be a nonnegative integer or null`)
    }
  }
}

/** Bind every optional SQL parameter, including explicit nulls used to clear stale validators. */
function enrichmentUpdateBindings(id: number, fields: EnrichmentFields, updatedAt: string) {
  return {
    ...fields,
    manifest_kind: fields.manifest_kind ?? null,
    plugin_manifest_etag: fields.plugin_manifest_etag ?? null,
    plugin_manifest_parser_version: fields.plugin_manifest_parser_version ?? null,
    github_node_id: fields.github_node_id ?? null,
    marketplace_oid: fields.marketplace_oid ?? null,
    repository_etag: fields.repository_etag ?? null,
    marketplace_etag: fields.marketplace_etag ?? null,
    marketplace_parser_version: fields.marketplace_parser_version ?? null,
    plugins_json: fields.plugins_json ?? null,
    license: fields.license ?? null,
    license_known: fields.license !== undefined ? 1 : 0,
    archived: fields.archived ?? null,
    id,
    updatedAt,
  }
}

export function prepareEnrichedUpdate(db: Database) {
  const update = db.prepare(enrichedUpdateSql)
  return (id: number, fields: EnrichmentFields, at = new Date().toISOString()): boolean => {
    assertValidEnrichmentCounts(fields)
    const success = update.run(enrichmentUpdateBindings(id, fields, at)).changes !== 0
    if (success) {
      clearRepositoryBlocked(db, id)
    }
    return success
  }
}

export function updateEnriched(db: Database, id: number, fields: EnrichmentFields, at = new Date().toISOString()): boolean {
  return prepareEnrichedUpdate(db)(id, fields, at)
}

export function deleteById(db: Database, id: number): boolean {
  return db.prepare(deleteRepositorySql).run(id).changes !== 0
}

export type CanonicalRebindResult = {
  id: number
  removedId: number | null
}

export function rebindCanonicalUrl(db: Database, id: number, htmlUrl: string, at = new Date().toISOString()): CanonicalRebindResult {
  if (!htmlUrl.trim()) throw new Error('Canonical URL must not be blank')

  return db.transaction(() => {
    const current = db.prepare('SELECT id FROM repositories WHERE id = ?').get(id) as { id: number } | undefined
    if (!current) throw new Error('Repository to rebind does not exist')

    const duplicate = db
      .prepare('SELECT id FROM repositories WHERE html_url = ? COLLATE NOCASE AND id != ? ORDER BY id LIMIT 1')
      .get(htmlUrl, id) as { id: number } | undefined
    const keepId = duplicate ? Math.min(id, duplicate.id) : id
    const removedId = duplicate ? Math.max(id, duplicate.id) : null

    if (removedId !== null) {
      // A lightweight health check does not reload metadata after a merge. Keep a coherent
      // enriched snapshot (including its matching cache validators) over a pending row.
      db.prepare(`
        UPDATE repositories SET (
          stargazers_count, forks_count, subscribers_count, description, repo_updated,
          license, archived, plugins_count, plugins_json, github_node_id,
          repository_etag, marketplace_etag, marketplace_oid, marketplace_parser_version,
          marketplace_failed_oid, marketplace_failed_parser_version, manifest_kind, plugin_manifest_etag, plugin_manifest_parser_version,
          plugin_manifest_failed_etag, plugin_manifest_failed_parser_version, plugin_manifest_failed_checked_at
        ) = (
          SELECT stargazers_count, forks_count, subscribers_count, description, repo_updated,
                 license, archived, plugins_count, plugins_json, github_node_id,
                 repository_etag, marketplace_etag, marketplace_oid, marketplace_parser_version,
                 marketplace_failed_oid, marketplace_failed_parser_version, manifest_kind, plugin_manifest_etag, plugin_manifest_parser_version,
                 plugin_manifest_failed_etag, plugin_manifest_failed_parser_version, plugin_manifest_failed_checked_at
          FROM repositories WHERE id = @removedId
        )
        WHERE id = @keepId
          AND (stargazers_count IS NULL OR forks_count IS NULL OR subscribers_count IS NULL OR plugins_count IS NULL)
          AND EXISTS (
            SELECT 1 FROM repositories AS incoming WHERE id = @removedId
              AND incoming.stargazers_count IS NOT NULL AND incoming.forks_count IS NOT NULL
              AND incoming.subscribers_count IS NOT NULL
              AND (repositories.plugins_count IS NULL OR incoming.plugins_count IS NOT NULL)
              AND (repositories.plugins_json IS NULL OR incoming.plugins_json IS NOT NULL)
          )
      `).run({ keepId, removedId })
      db.prepare(`
        INSERT OR IGNORE INTO discovery_candidates (run_id, repository_id, source, query_id)
        SELECT run_id, ?, source, query_id FROM discovery_candidates WHERE repository_id = ?
      `).run(keepId, removedId)
      db.prepare('DELETE FROM discovery_candidates WHERE repository_id = ?').run(removedId)
      db.prepare('DELETE FROM repositories WHERE id = ?').run(removedId)
    }
    db.prepare('UPDATE repositories SET html_url = ?, updatedAt = ? WHERE id = ?').run(htmlUrl, at, keepId)
    return { id: keepId, removedId }
  })()
}

export function deleteCanonicalRows(db: Database, id: number, htmlUrl: string): number | null {
  return db.transaction(() => {
    const duplicate = db
      .prepare('SELECT id FROM repositories WHERE html_url = ? COLLATE NOCASE AND id != ? ORDER BY id LIMIT 1')
      .get(htmlUrl, id) as { id: number } | undefined
    deleteById(db, id)
    if (duplicate) deleteById(db, duplicate.id)
    return duplicate?.id ?? null
  })()
}

export function getRepositoryById(db: Database, id: number): RepositoryRow | null {
  return (db.prepare('SELECT * FROM repositories WHERE id = ?').get(id) as RepositoryRow | undefined) ?? null
}

export function listForEnrichment(db: Database, cursor: number, limit: number): RepositoryRow[] {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('cursor must be a nonnegative integer')
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('limit must be a positive integer')
  return db.prepare('SELECT * FROM repositories WHERE id > ? ORDER BY id LIMIT ?').all(cursor, limit) as RepositoryRow[]
}

export function listForHealthCheck(db: Database, at = new Date().toISOString()): RepositoryRow[] {
  const cutoff = blockedRepositoryCutoff(at)
  return db
    .prepare(`
    SELECT r.* FROM repositories r WHERE r.html_url IS NOT NULL
      AND (r.blocked_at IS NULL OR r.blocked_at <= ?)
      AND NOT EXISTS (
        SELECT 1 FROM repositories b
        WHERE (b.html_url = r.html_url COLLATE NOCASE OR (r.github_node_id IS NOT NULL AND b.github_node_id = r.github_node_id))
          AND b.blocked_at > ?
      )
    ORDER BY r.last_health_check_at, r.id LIMIT 200
  `)
    .all(cutoff, cutoff) as RepositoryRow[]
}

export function recordHealthCheck(db: Database, id: number, at: string, canonicalUrl?: string): number {
  return db.transaction(() => {
    let keepId = id
    if (canonicalUrl) {
      const identity = new URL(canonicalUrl).pathname.split('/')
      const owner = identity.at(1)
      const repo = identity.at(2)
      if (!owner || !repo) throw new Error(`Canonical repository URL is missing owner or repository: ${canonicalUrl}`)
      keepId = rebindCanonicalUrl(db, id, canonicalUrl, at).id
      db.prepare('UPDATE repositories SET owner = ?, owner_url = ?, repo_name = ? WHERE id = ?').run(
        owner,
        `https://github.com/${owner}`,
        repo,
        keepId,
      )
    }
    db.prepare('UPDATE repositories SET last_health_check_at = ? WHERE id = ?').run(at, keepId)
    return keepId
  })()
}

type RepositoryReadiness = Pick<
  PublishableRepository,
  'html_url' | 'owner' | 'owner_url' | 'repo_name' | 'stargazers_count' | 'forks_count' | 'subscribers_count' | 'plugins_count'
>

export function hasCanonicalIdentity(row: RepositoryReadiness): boolean {
  const { html_url, owner, owner_url, repo_name } = row
  if (!owner || !repo_name || !owner_url || !html_url) return false
  if (!isValidGitHubPathSegment(owner) || !isValidGitHubPathSegment(repo_name)) return false
  return owner_url === `https://github.com/${owner}` && html_url === `${owner_url}/${repo_name}`
}

const coreCompletePredicate = `
    WHERE r.html_url IS NOT NULL AND r.owner IS NOT NULL AND r.repo_name IS NOT NULL AND r.owner_url IS NOT NULL
      AND r.stargazers_count IS NOT NULL AND r.forks_count IS NOT NULL
      AND r.subscribers_count IS NOT NULL
      AND r.blocked_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM repositories b
        WHERE (b.html_url = r.html_url COLLATE NOCASE OR (r.github_node_id IS NOT NULL AND b.github_node_id = r.github_node_id))
          AND b.blocked_at IS NOT NULL
      )
`

/** Stream only the fields needed to classify rows for progress reporting. */
export function iterateCoreCompleteReadiness(db: Database) {
  return db
    .prepare<RepositoryReadiness, []>(`
      SELECT r.html_url, r.owner, r.owner_url, r.repo_name, r.stargazers_count, r.forks_count, r.subscribers_count, r.plugins_count
      FROM repositories r ${coreCompletePredicate}
    `)
    .iterate()
}

export function listCoreComplete(db: Database): PublishableRepository[] {
  return db
    .prepare(`
    SELECT r.id, r.html_url, r.stargazers_count, r.forks_count, r.subscribers_count,
           r.description, r.owner, r.owner_url, r.repo_name, r.plugins_count, r.plugins_json, r.catalog_updated_at,
           r.repo_updated AS pushed_at, r.createdAt AS catalog_added_at, r.license, r.archived, r.manifest_kind
    FROM repositories r
    ${coreCompletePredicate}
    ORDER BY r.id
    `)
    .all() as PublishableRepository[]
}

export function isPublishableRepository(row: RepositoryReadiness): boolean {
  return (
    hasCanonicalIdentity(row) &&
    [row.stargazers_count, row.forks_count, row.subscribers_count].every(
      (count) => Number.isSafeInteger(count) && (count as number) >= 0,
    ) &&
    (row.plugins_count === null || (Number.isSafeInteger(row.plugins_count) && row.plugins_count >= 0))
  )
}

export function listPublishable(db: Database): PublishableRepository[] {
  return listCoreComplete(db).filter(isPublishableRepository)
}

export type ReadyRepositoryIdentity = Pick<PublishableRepository, 'id' | 'html_url'> & { github_node_id: string | null }

/** Same readiness checks as publication, without loading plugin payloads. */
export function listReadyRepositoryIdentities(db: Database): ReadyRepositoryIdentity[] {
  const rows = db
    .prepare(`
      SELECT r.id, r.html_url, r.github_node_id, r.stargazers_count, r.forks_count, r.subscribers_count,
             r.description, r.owner, r.owner_url, r.repo_name, r.plugins_count, r.catalog_updated_at
      FROM repositories r
      ${coreCompletePredicate} AND r.plugins_count > 0
    `)
    .all() as Array<PublishableRepository & ReadyRepositoryIdentity>
  return rows.filter(isPublishableRepository).map(({ id, html_url, github_node_id }) => ({ id, html_url, github_node_id }))
}

export const BLOCKED_REPOSITORY_RECHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000
export const STANDALONE_INVALID_RECHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000

// Use the same identity and strict TTL boundary as isBlockedRepositoryCandidate.
// Materialize blocked identities once per query instead of scanning them for every pending row.
export const BLOCKED_REPOSITORY_PENDING_SQL = `
  (COALESCE(r.html_url COLLATE NOCASE IN (
    SELECT b.html_url FROM repositories b
    WHERE b.blocked_at IS NOT NULL AND julianday(b.blocked_at) > julianday(?) AND b.html_url IS NOT NULL
  ), 0) OR COALESCE(r.github_node_id IN (
    SELECT b.github_node_id FROM repositories b
    WHERE b.blocked_at IS NOT NULL AND julianday(b.blocked_at) > julianday(?) AND b.github_node_id IS NOT NULL
  ), 0))
`
export const KNOWN_INVALID_MARKETPLACE_SQL = `
  r.marketplace_failed_oid IS NOT NULL AND r.marketplace_failed_parser_version IS NOT NULL
    AND r.marketplace_failed_parser_version = ?
`
// A known-invalid standalone manifest has a bounded cooldown, not permanent exclusion.
// Its parser version and conditional validator are checked again after the cooldown.
export const KNOWN_INVALID_STANDALONE_SQL = `
  r.plugin_manifest_failed_parser_version IS NOT NULL AND r.plugin_manifest_failed_parser_version = ?
    AND COALESCE(julianday(r.plugin_manifest_failed_checked_at) > julianday(?), 0)
`

export function repositoryCooldownCutoff(at: string, intervalMs: number): string {
  return new Date(Date.parse(at) - intervalMs).toISOString()
}

export function blockedRepositoryCutoff(at: string): string {
  return repositoryCooldownCutoff(at, BLOCKED_REPOSITORY_RECHECK_INTERVAL_MS)
}

export function standaloneInvalidCutoff(at: string): string {
  return repositoryCooldownCutoff(at, STANDALONE_INVALID_RECHECK_INTERVAL_MS)
}

export function isKnownInvalidMarketplace(
  row: Pick<RepositoryRow, 'marketplace_failed_oid' | 'marketplace_failed_parser_version'>,
): boolean {
  return row.marketplace_failed_oid !== null && row.marketplace_failed_parser_version === MARKETPLACE_INVALID_CONTENT_CACHE_VERSION
}

export function isStandaloneManifestInCooldown(
  row: Pick<RepositoryRow, 'plugin_manifest_failed_parser_version' | 'plugin_manifest_failed_checked_at'>,
  at: string,
): boolean {
  return (
    row.plugin_manifest_failed_parser_version === STANDALONE_PLUGIN_PARSER_VERSION &&
    Date.parse(row.plugin_manifest_failed_checked_at ?? '') > Date.parse(at) - STANDALONE_INVALID_RECHECK_INTERVAL_MS
  )
}

export function markRepositoryBlocked(
  db: Database,
  id: number,
  reason: string,
  blockedAt = new Date().toISOString(),
  updatedAt = blockedAt,
): boolean {
  const row = getRepositoryById(db, id)
  if (!row) return false
  return (
    db.prepare(markRepositoryBlockedSql).run(blockedAt, reason, blockedAt, updatedAt, id, row.html_url ?? '', row.github_node_id ?? null)
      .changes !== 0
  )
}

export function clearRepositoryBlocked(db: Database, id: number): void {
  const row = getRepositoryById(db, id)
  if (!row) return
  db.prepare(`
    UPDATE repositories
    SET blocked_at = NULL, blocked_reason = NULL
    WHERE id = ? OR (html_url = ? COLLATE NOCASE OR (github_node_id IS NOT NULL AND github_node_id = ?))
  `).run(id, row.html_url ?? '', row.github_node_id ?? null)
}

export function isRepositoryBlockedWithinTTL(row: Pick<RepositoryRow, 'blocked_at'>, at = new Date().toISOString()): boolean {
  if (!row.blocked_at) return false
  const blockedTime = Date.parse(row.blocked_at)
  if (!Number.isFinite(blockedTime)) return false
  const currentTime = Date.parse(at)
  if (!Number.isFinite(currentTime)) return false
  return currentTime - blockedTime < BLOCKED_REPOSITORY_RECHECK_INTERVAL_MS
}

export function isBlockedRepositoryCandidate(
  db: Database,
  htmlUrl: string,
  githubNodeId?: string | null,
  at = new Date().toISOString(),
): boolean {
  const rows = db
    .prepare(`
      SELECT blocked_at FROM repositories
      WHERE (html_url = ? COLLATE NOCASE OR (github_node_id IS NOT NULL AND github_node_id = ?))
        AND blocked_at IS NOT NULL
    `)
    .all(htmlUrl, githubNodeId ?? null) as Array<{ blocked_at: string }>

  return rows.some((row) => isRepositoryBlockedWithinTTL(row, at))
}
