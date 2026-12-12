import type { Database } from 'bun:sqlite'
import { sqlitePragma } from '@awesome-claude-plugins/catalog-snapshot/sqlitePragma'
import { readDiscoverySource } from './discoverySources.js'
import { repositorySearchCoverage } from './repositorySearch.js'

type SourceState = ReturnType<typeof readDiscoverySource>
type RepositoryCoverage = ReturnType<typeof repositorySearchCoverage>

function codeSourceStatus(code: SourceState, now: Date) {
  const stale = !code.lastCompleteScan || Date.parse(code.lastCompleteScan) <= now.getTime() - 86_400_000
  const freshness = !code.lastAttempt ? 'never_run' : code.state === 'incomplete' ? 'incomplete' : stale ? 'stale' : 'fresh'
  return {
    lastCompleteScan: code.lastCompleteScan ?? null,
    lastAttempt: code.lastAttempt ?? null,
    freshness,
    due: freshness !== 'fresh',
    stale,
    incompletePartitions: code.incompletePartitions ?? (code.state === 'incomplete' ? 1 : 0),
    warnings: code.state === 'incomplete' ? ['incomplete_scan'] : [],
  }
}

function repositorySourceStatus(repo: SourceState, coverage: RepositoryCoverage) {
  return {
    ...coverage,
    freshness:
      repo.state === 'incomplete' ? 'incomplete' : coverage.freshness === 'never_run' && repo.lastAttempt ? 'stale' : coverage.freshness,
    due: repo.state === 'incomplete' || coverage.due,
    incompletePartitions: Math.max(coverage.incompletePartitions, repo.incompletePartitions ?? 0),
    warnings: [...new Set([...coverage.warnings, ...(repo.warnings ?? [])])],
    lastCompleteScan: repo.lastCompleteScan ?? coverage.lastCompleteScan,
    lastAttempt: repo.lastAttempt ?? null,
    rollingIncompleteStreak: repo.rollingIncompleteStreak ?? 0,
    repeatedIncompletePartitions: repo.repeatedIncompletePartitions ?? [],
    alerts: [
      ...((repo.rollingIncompleteStreak ?? 0) >= 2 ? ['rolling_partition_repeatedly_incomplete'] : []),
      ...((repo.repeatedIncompletePartitions?.length ?? 0) > 0 ? ['partition_repeatedly_incomplete'] : []),
    ],
  }
}

export function inspect(db: Database, now = new Date()) {
  const code = readDiscoverySource(db, 'code_search')
  const repo = readDiscoverySource(db, 'repo_search')
  const coverage = repositorySearchCoverage(db, now.toISOString())
  const counts = db
    .prepare(`
    SELECT (SELECT COUNT(*) FROM repositories) AS repositories,
           (SELECT COUNT(*) FROM repositories WHERE html_url IS NOT NULL AND TRIM(html_url, char(9) || char(10) || char(11) || char(12) || char(13) || ' ') <> '') AS nonemptyUrls,
           (SELECT COUNT(*) FROM repositories WHERE html_url IS NULL OR TRIM(html_url, char(9) || char(10) || char(11) || char(12) || char(13) || ' ') = '') AS missingUrls,
           (SELECT COUNT(*) FROM stats) AS stats,
           (SELECT MIN(id) FROM repositories) AS minRepositoryId,
           (SELECT MAX(id) FROM repositories) AS maxRepositoryId,
           (SELECT MIN(id) FROM stats) AS minStatsId,
           (SELECT MAX(id) FROM stats) AS maxStatsId
  `)
    .get() as Record<string, number | null>
  return {
    ...counts,
    coverageScope: 'configured_query_catalog' as const,
    coverageNote: 'Coverage is bounded to the configured queries and API limits; it does not establish GitHub-wide completeness.',
    sources: {
      code_search: codeSourceStatus(code, now),
      repo_search: repositorySourceStatus(repo, coverage),
    },
    integrity: sqlitePragma(db, 'integrity_check', { simple: true }) as string,
    foreignKeyViolations: sqlitePragma(db, 'foreign_key_check') as { table: string; rowid: number | null; parent: string; fkid: number }[],
  }
}
