import type { Database } from 'bun:sqlite'
import type { DiscoverySummary } from '../crawl/discover.js'
import type { EnrichmentCounts } from '../crawl/enrich.js'
import type { CrawlDiscoverySummary, CrawlSummary } from '../crawl/runCrawl.js'
import { GITHUB_RETRY_REASONS, type GitHubRateBuckets } from '../github/rateBudget.js'
import { type DiscoveryQueryFamily, discoverySearchFamilies } from '../github/searchFamilies.js'
import { nonnegativeInteger, record } from '../guards.js'
import { getSetting, setSetting } from './runs.js'

export type RunReport = Pick<CrawlSummary, 'enrichment' | 'warningCount' | 'errorCategories'> & {
  healthCheck?: CrawlSummary['healthCheck']
  discovery: DiscoverySummary &
    Partial<Pick<CrawlDiscoverySummary, 'coverageScope' | 'sources' | 'uniqueCandidates' | 'uniqueCatalogAdditions'>>
  rateBuckets?: GitHubRateBuckets
  durationMs?: number
}

type LegacyDiscoverySummary = Omit<DiscoverySummary, 'families' | 'warnings'> & {
  warnings: Array<Omit<DiscoverySummary['warnings'][number], 'query_family'>>
}

type StoredDiscoverySummary = DiscoverySummary | LegacyDiscoverySummary

function isEnrichment(value: unknown): value is EnrichmentCounts {
  return (
    record(value) &&
    ['updated', 'unchangedOnError', 'newReady', 'newIncomplete', 'deleted404', 'deletedBlankUrl', 'conclusive', 'warnings'].every((field) =>
      nonnegativeInteger(value[field]),
    ) &&
    optionalNonnegative(value.knownInvalidSkipped)
  )
}

function nullableNonnegative(value: unknown): boolean {
  return value === null || nonnegativeInteger(value)
}

function optionalNonnegative(value: unknown): boolean {
  return value === undefined || nonnegativeInteger(value)
}

const retryReasons: ReadonlySet<string> = new Set(GITHUB_RETRY_REASONS)

function validRetryMetrics(value: Record<string, unknown>): boolean {
  if (!optionalNonnegative(value.retries) || !optionalNonnegative(value.retryWaitMs)) return false
  if (value.retryReasons === undefined) return true
  if (!record(value.retryReasons)) return false
  return Object.entries(value.retryReasons).every(([reason, count]) => retryReasons.has(reason) && nonnegativeInteger(count))
}

function validGraphQLRate(value: unknown): boolean {
  if (!record(value)) return false
  const countersValid = ['requests', 'waitMs', 'totalCost'].every((field) => nonnegativeInteger(value[field]))
  const nullableCountersValid = ['lastRemaining', 'lastCost', 'lastLimit', 'lastUsed'].every((field) => nullableNonnegative(value[field]))
  const latencyValid =
    optionalNonnegative(value.totalLatencyMs) &&
    optionalNonnegative(value.latencySamples) &&
    (value.lastLatencyMs === undefined || nullableNonnegative(value.lastLatencyMs))
  const resetValid = value.resetAt === null || (typeof value.resetAt === 'string' && !Number.isNaN(Date.parse(value.resetAt)))
  return countersValid && nullableCountersValid && latencyValid && resetValid && validRetryMetrics(value)
}

function validRateBucket(value: unknown): boolean {
  return (
    record(value) &&
    nonnegativeInteger(value.requests) &&
    nonnegativeInteger(value.waitMs) &&
    nullableNonnegative(value.lastRemaining) &&
    validRetryMetrics(value)
  )
}

export function validRateBuckets(value: unknown): value is GitHubRateBuckets {
  if (!record(value)) return false
  if (!['code_search', 'core'].every((bucket) => validRateBucket(value[bucket]))) return false
  if (
    !record(value.code_search) ||
    ![
      'lastSpacingMs',
      'successfulPages',
      'incompletePages',
      'secondaryResponses',
      'primaryResponses',
      'http403',
      'http429',
      'blockedWaitMs',
      'pacingWaitMs',
    ].every((field) => optionalNonnegative((value.code_search as Record<string, unknown>)[field]))
  )
    return false
  if (Object.hasOwn(value, 'repo_search') && !validRateBucket(value.repo_search)) return false
  return !Object.hasOwn(value, 'graphql') || validGraphQLRate(value.graphql)
}

const discoveryWarningCategories = ['saturated', 'page-limit', 'incomplete-results', 'temporary-error', 'invalid-url', 'short-page']

function isDiscoveryQueryFamily(value: unknown): value is DiscoveryQueryFamily {
  return discoverySearchFamilies.some(({ queryFamily }) => queryFamily === value)
}

function validDiscoveryTotals(value: Record<string, unknown>): boolean {
  return (
    nonnegativeInteger(value.newUrls) &&
    nonnegativeInteger(value.existingUrls) &&
    nonnegativeInteger(value.successfulRanges) &&
    nonnegativeInteger(value.warningCount) &&
    Array.isArray(value.warnings) &&
    value.warnings.length === value.warningCount
  )
}

function validDiscoveryWarning(warning: unknown): warning is Record<string, unknown> {
  return (
    record(warning) &&
    Array.isArray(warning.range) &&
    warning.range.length === 2 &&
    warning.range.every(nonnegativeInteger) &&
    typeof warning.category === 'string' &&
    discoveryWarningCategories.includes(warning.category)
  )
}

function discoveryWarningCounts(warnings: unknown[], hasFamilies: boolean): Map<DiscoveryQueryFamily, number> | null {
  const counts = new Map(discoverySearchFamilies.map(({ queryFamily }) => [queryFamily, 0]))
  for (const warning of warnings) {
    if (!validDiscoveryWarning(warning)) return null
    if (!hasFamilies) {
      if (Object.hasOwn(warning, 'query_family')) return null
      continue
    }
    if (!isDiscoveryQueryFamily(warning.query_family)) return null
    counts.set(warning.query_family, (counts.get(warning.query_family) ?? 0) + 1)
  }
  return counts
}

function validDiscoveryFamilies(value: Record<string, unknown>, warningCounts: Map<DiscoveryQueryFamily, number>): boolean {
  const families = value.families
  if (!record(families) || Object.keys(families).some((key) => !isDiscoveryQueryFamily(key))) return false

  let successfulRanges = 0
  let warningCount = 0
  for (const { queryFamily } of discoverySearchFamilies) {
    const family = families[queryFamily] ?? (queryFamily === 'plugin_filename_path' ? { successfulRanges: 0, warningCount: 0 } : undefined)
    if (!record(family) || !nonnegativeInteger(family.successfulRanges) || !nonnegativeInteger(family.warningCount)) return false
    if (family.warningCount !== warningCounts.get(queryFamily)) return false
    successfulRanges += family.successfulRanges
    warningCount += family.warningCount
  }
  return successfulRanges === value.successfulRanges && warningCount === value.warningCount
}

function validSourceDiscovery(value: Record<string, unknown>): boolean {
  const fields = ['coverageScope', 'sources', 'uniqueCandidates', 'uniqueCatalogAdditions']
  if (fields.every((field) => !Object.hasOwn(value, field))) return true // Reports created before source summaries.
  if (
    value.coverageScope !== 'configured_query_catalog' ||
    !nonnegativeInteger(value.uniqueCandidates) ||
    !nonnegativeInteger(value.uniqueCatalogAdditions) ||
    !record(value.sources)
  )
    return false
  if (Object.keys(value.sources).length !== 2) return false
  return ['code_search', 'repo_search'].every((source) => {
    const entry = (value.sources as Record<string, unknown>)[source]
    return (
      record(entry) &&
      ['complete', 'incomplete', 'not_due'].includes(entry.state as string) &&
      [
        'pagesFetched',
        'totalResults',
        'queries',
        'partitions',
        'incompletePartitions',
        'uniqueCandidates',
        'newUrls',
        'acceptedMarketplaces',
        'rejectedCandidates',
        'pendingCandidates',
        'saturatedPartitions',
      ].every((field) => nonnegativeInteger(entry[field])) &&
      Array.isArray(entry.warnings) &&
      entry.warnings.every((warning) => typeof warning === 'string' && /^[a-z][a-z_-]{0,63}$/.test(warning)) &&
      nonnegativeInteger(entry.acceptedMarketplaces) &&
      nonnegativeInteger(entry.rejectedCandidates) &&
      nonnegativeInteger(entry.pendingCandidates) &&
      optionalNonnegative(entry.acceptedStandalonePlugins) &&
      optionalNonnegative(entry.pluginSearchHits) &&
      optionalNonnegative(entry.pluginNonRootHits) &&
      optionalNonnegative(entry.pluginSaturatedPages) &&
      (entry.pluginSearchHits === undefined ||
        entry.pluginNonRootHits === undefined ||
        (entry.pluginNonRootHits as number) <= (entry.pluginSearchHits as number)) &&
      entry.acceptedMarketplaces +
        ((entry.acceptedStandalonePlugins as number) ?? 0) +
        entry.rejectedCandidates +
        entry.pendingCandidates ===
        entry.uniqueCandidates
    )
  })
}

function isDiscovery(value: unknown): value is StoredDiscoverySummary {
  if (!record(value) || !validDiscoveryTotals(value) || !validSourceDiscovery(value)) return false
  const hasFamilies = Object.hasOwn(value, 'families')
  const warningCounts = discoveryWarningCounts(value.warnings as unknown[], hasFamilies)
  if (!warningCounts) return false
  return !hasFamilies || validDiscoveryFamilies(value, warningCounts)
}

function normalizeDiscovery(value: StoredDiscoverySummary): DiscoverySummary {
  if ('families' in value)
    return {
      ...value,
      families: {
        ...value.families,
        plugin_filename_path: value.families.plugin_filename_path ?? { successfulRanges: 0, warningCount: 0 },
      },
    }
  return {
    ...value,
    warnings: value.warnings.map((warning) => ({ ...warning, query_family: 'marketplace_filename_path' })),
    families: {
      marketplace_filename_path: { successfulRanges: value.successfulRanges, warningCount: value.warningCount },
      marketplace_path_literal: { successfulRanges: 0, warningCount: 0 },
      plugin_filename_path: { successfulRanges: 0, warningCount: 0 },
    },
  }
}

function normalizeStoredDiscovery(value: StoredDiscoverySummary): RunReport['discovery'] {
  const discovery: RunReport['discovery'] = normalizeDiscovery(value)
  if (discovery.sources) {
    for (const source of Object.values(discovery.sources)) source.acceptedStandalonePlugins ??= 0
  }
  return discovery
}

function reportKey(runId: string): string {
  return `run_report_${runId}`
}

export function readRunReport(db: Database, runId: string): Partial<RunReport> | null {
  const raw = getSetting(db, reportKey(runId))
  if (raw === null) return null
  const value: unknown = JSON.parse(raw)
  if (isEnrichment(value)) return { enrichment: value }
  if (
    !record(value) ||
    !isEnrichment(value.enrichment) ||
    !record(value.errorCategories) ||
    !isDiscovery(value.discovery) ||
    !nonnegativeInteger(value.warningCount)
  ) {
    throw new Error('Invalid stored crawl report')
  }
  if (
    !Object.entries(value.errorCategories).every(
      ([name, count]) => /^[a-z][a-z0-9_-]{0,63}$/.test(name) && typeof count === 'number' && Number.isSafeInteger(count) && count >= 0,
    )
  ) {
    throw new Error('Invalid stored crawl error categories')
  }
  const rate = value.rateBuckets
  if (rate !== undefined && !validRateBuckets(rate)) throw new Error('Invalid stored GitHub rate report')
  if (value.durationMs !== undefined && !nonnegativeInteger(value.durationMs)) throw new Error('Invalid stored crawl duration')
  if (
    value.healthCheck !== undefined &&
    (!record(value.healthCheck) ||
      !['checked', 'deleted', 'renamed', 'warnings'].every((key) =>
        nonnegativeInteger((value.healthCheck as Record<string, unknown>)[key]),
      ))
  ) {
    throw new Error('Invalid stored health-check report')
  }
  return {
    discovery: normalizeStoredDiscovery(value.discovery as StoredDiscoverySummary),
    enrichment: value.enrichment,
    ...(value.healthCheck === undefined ? {} : { healthCheck: value.healthCheck as CrawlSummary['healthCheck'] }),
    warningCount: value.warningCount,
    errorCategories: value.errorCategories as Record<string, number>,
    ...(rate === undefined ? {} : { rateBuckets: rate as GitHubRateBuckets }),
    ...(value.durationMs === undefined ? {} : { durationMs: value.durationMs }),
  }
}

export function saveRunReport(db: Database, runId: string, report: RunReport): void {
  setSetting(db, reportKey(runId), JSON.stringify(report))
}

export function deleteRunReport(db: Database, runId: string): number {
  return db.query('DELETE FROM settings WHERE key = ?').run(reportKey(runId)).changes
}
