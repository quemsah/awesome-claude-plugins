import type { Database } from 'bun:sqlite'
import { discoverySearchFamilies } from '../github/searchFamilies.js'
import { listReadyRepositoryIdentities, type ReadyRepositoryIdentity } from './repositories.js'

export type DiscoverySource = 'code_search' | 'repo_search'

export function recordDiscoveryCandidate(
  db: Database,
  runId: string,
  repositoryId: number,
  source: DiscoverySource,
  queryId: string,
): void {
  db.prepare(`
    INSERT OR IGNORE INTO discovery_candidates (run_id, repository_id, source, query_id)
    VALUES (?, ?, ?, ?)
  `).run(runId, repositoryId, source, queryId)
}

export function discoveryYield(db: Database, runId: string, source?: DiscoverySource) {
  return db
    .prepare(`
    SELECT COUNT(*) AS uniqueCandidates,
      COALESCE(SUM(CASE WHEN r.plugins_count > 0 AND COALESCE(r.manifest_kind, 'marketplace') != 'standalone-plugin' THEN 1 ELSE 0 END), 0) AS acceptedMarketplaces,
      COALESCE(SUM(CASE WHEN r.plugins_count > 0 AND r.manifest_kind = 'standalone-plugin' THEN 1 ELSE 0 END), 0) AS acceptedStandalonePlugins,
      COALESCE(SUM(CASE WHEN r.id IS NULL OR r.plugins_count = 0 THEN 1 ELSE 0 END), 0) AS rejectedCandidates,
      COALESCE(SUM(CASE WHEN r.id IS NOT NULL AND r.plugins_count IS NULL THEN 1 ELSE 0 END), 0) AS pendingCandidates
    FROM (SELECT DISTINCT repository_id FROM discovery_candidates WHERE run_id = ? AND (? IS NULL OR source = ?)) c
    LEFT JOIN repositories r ON r.id = c.repository_id
  `)
    .get(runId, source ?? null, source ?? null) as {
    uniqueCandidates: number
    acceptedMarketplaces: number
    acceptedStandalonePlugins: number
    rejectedCandidates: number
    pendingCandidates: number
  }
}

function newlyReadyRepositories(ready: readonly ReadyRepositoryIdentity[], previousReady: readonly ReadyRepositoryIdentity[]) {
  const previousIds = new Set(previousReady.map(({ id }) => id))
  const previousUrls = new Set(previousReady.map(({ html_url }) => html_url?.toLowerCase()))
  const previousNodes = new Set(previousReady.flatMap(({ github_node_id }) => (github_node_id ? [github_node_id] : [])))
  return ready.filter(
    ({ id, html_url, github_node_id }) =>
      !previousIds.has(id) && !previousUrls.has(html_url?.toLowerCase()) && (!github_node_id || !previousNodes.has(github_node_id)),
  )
}

/**
 * Observed Code Search overlap after filtering and enrichment. Each candidate
 * contributes to exactly one combination, independent of discovery order.
 * This intentionally does not query GitHub or change which candidates qualify.
 */
export function codeSearchFamilyOverlap(db: Database, runId: string, previousReady: readonly ReadyRepositoryIdentity[]) {
  const ready = listReadyRepositoryIdentities(db)
  const newReady = newlyReadyRepositories(ready, previousReady)
  const readyIds = JSON.stringify(ready.map(({ id }) => id))
  const families = discoverySearchFamilies.map(({ queryFamily }) => queryFamily)
  const placeholders = families.map(() => '?').join(', ')
  const familyMask = families.map((_, index) => `MAX(CASE WHEN query_id = ? THEN ${2 ** index} ELSE 0 END)`).join(' + ')
  const rows = db
    .prepare(`
      WITH matches AS (
        SELECT repository_id, ${familyMask} AS mask
        FROM discovery_candidates
        WHERE run_id = ? AND source = 'code_search' AND query_id IN (${placeholders})
        GROUP BY repository_id
      )
      SELECT matches.mask,
        COUNT(*) AS candidates,
        SUM(CASE WHEN r.id IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END) AS ready,
        SUM(CASE WHEN r.id IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END) AS newReady,
        SUM(CASE WHEN r.id IN (SELECT value FROM json_each(?)) THEN r.plugins_count ELSE 0 END) AS pluginsCount,
        SUM(CASE WHEN r.id IS NOT NULL AND r.plugins_count IS NULL THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN r.id IS NULL OR r.plugins_count = 0 THEN 1 ELSE 0 END) AS rejectedOrRemoved,
        SUM(CASE WHEN r.plugins_count > 0 AND r.id NOT IN (SELECT value FROM json_each(?)) THEN 1 ELSE 0 END) AS notPublishable,
        MIN(CASE WHEN r.id IN (SELECT value FROM json_each(?)) THEN r.html_url END) AS exampleReadyRepository
      FROM matches
      LEFT JOIN repositories r ON r.id = matches.repository_id
      GROUP BY matches.mask
      ORDER BY matches.mask
    `)
    .all(...families, runId, ...families, readyIds, JSON.stringify(newReady.map(({ id }) => id)), readyIds, readyIds, readyIds) as Array<{
    mask: number
    candidates: number
    ready: number
    newReady: number
    pluginsCount: number
    pending: number
    rejectedOrRemoved: number
    notPublishable: number
    exampleReadyRepository: string | null
  }>
  const combinations = rows.map(({ mask, ...counts }) => ({
    families: families.filter((_, index) => (mask & (2 ** index)) !== 0),
    ...counts,
  }))
  const byFamily = families.map((family) => {
    const found = combinations.filter(({ families: matching }) => matching.includes(family))
    const exclusive = combinations.find(({ families: matching }) => matching.length === 1 && matching[0] === family)
    return {
      family,
      candidates: found.reduce((sum, item) => sum + item.candidates, 0),
      ready: found.reduce((sum, item) => sum + item.ready, 0),
      exclusiveCandidates: exclusive?.candidates ?? 0,
      exclusiveReady: exclusive?.ready ?? 0,
      exclusiveNewReady: exclusive?.newReady ?? 0,
      exclusivePluginsCount: exclusive?.pluginsCount ?? 0,
      exampleExclusiveReadyRepository: exclusive?.exampleReadyRepository ?? null,
    }
  })
  return {
    distinctCandidates: rows.reduce((sum, item) => sum + item.candidates, 0),
    distinctReady: rows.reduce((sum, item) => sum + item.ready, 0),
    distinctNewReady: rows.reduce((sum, item) => sum + item.newReady, 0),
    byFamily,
    combinations,
  }
}
