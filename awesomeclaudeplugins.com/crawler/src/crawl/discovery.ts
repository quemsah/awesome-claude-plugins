import type { Database } from 'bun:sqlite'
import { GitHubFatalError, type GitHubReader, GitHubTemporaryError } from '../github/client.js'
import { repositorySearchQueries } from '../github/repositorySearchQueries.js'
import { discoverySearchFamilies } from '../github/searchFamilies.js'
import type { SizeRange } from '../github/sizeRanges.js'
import type { Log } from '../logging.js'
import { ShutdownError } from '../shutdown.js'
import { codeSearchFamilyOverlap, discoveryYield } from '../storage/discoveryCandidates.js'
import { listReadyRepositoryIdentities } from '../storage/repositories.js'
import { RunNotActiveError } from '../storage/runs.js'
import { type CodeDiscoveryMetrics, type DiscoverySummary, discover } from './discover.js'
import { discoverRepositories, type RepositoryDiscoverySummary } from './discoverRepositories.js'

export type DiscoveryOptions = {
  ranges?: readonly SizeRange[]
  signal?: AbortSignal
  repositorySearchEnabled?: boolean
  repositorySearchMaxRequests?: number
  reconcileExpiredGaps?: boolean
  log?: Log
}

export type DiscoverySourceSummary = {
  state: 'complete' | 'incomplete' | 'not_due'
  pagesFetched: number
  pagesByFamily?: CodeDiscoveryMetrics['pagesByFamily']
  coverageByFamily?: CodeDiscoveryMetrics['coverageByFamily']
  totalResults: number
  queries: number
  partitions: number
  incompletePartitions: number
  uniqueCandidates: number
  newUrls: number
  acceptedMarketplaces: number
  acceptedStandalonePlugins: number
  rejectedCandidates: number
  pendingCandidates: number
  saturatedPartitions: number
  warnings: string[]
}

export type CrawlDiscoverySummary = DiscoverySummary & {
  /** Post-enrichment overlap of the actual Code Search candidates, not an index-wide guarantee. */
  codeSearchOverlap?: ReturnType<typeof codeSearchFamilyOverlap>
  coverageScope: 'configured_query_catalog'
  sources: Record<'code_search' | 'repo_search', DiscoverySourceSummary>
  uniqueCandidates: number
  uniqueCatalogAdditions: number
}

async function discoverOptionalRepositories(
  db: Database,
  reader: GitHubReader,
  runId: string,
  options: DiscoveryOptions,
  heartbeat: () => void,
  now: () => string,
): Promise<RepositoryDiscoverySummary> {
  const emptyRepo = {
    state: 'not_due' as const,
    totalResults: 0,
    partitions: 0,
    saturatedPartitions: 0,
    incompleteRollingPartitions: 0,
    warnings: [] as string[],
    pagesFetched: 0,
    uniqueCandidates: 0,
    newUrls: 0,
    existingUrls: 0,
    completedPartitions: 0,
    incompletePartitions: 0,
  }
  if (options.reconcileExpiredGaps && !options.repositorySearchEnabled) throw new Error('Gap replay requires Repository Search')
  if (!options.repositorySearchEnabled) return emptyRepo
  const partial: { current: RepositoryDiscoverySummary | null } = { current: null }
  try {
    return await discoverRepositories(
      db,
      reader,
      runId,
      heartbeat,
      now,
      options.log,
      options.reconcileExpiredGaps,
      (summary) => {
        partial.current = summary
      },
      options.repositorySearchMaxRequests,
    )
  } catch (error) {
    if (error instanceof ShutdownError || error instanceof RunNotActiveError || options.signal?.aborted) throw error
    if (!(error instanceof GitHubFatalError || error instanceof GitHubTemporaryError)) throw error
    options.log?.({
      level: 'warn',
      event: 'crawl.repository_search.optional_failure',
      phase: 'discovery',
      category: 'optional_source_failed',
      runId,
      message: 'Repository Search failed; continuing with Code Search results',
      reason: error.message,
    })
    return partial.current
      ? { ...partial.current, state: 'incomplete', warnings: [...new Set([...partial.current.warnings, 'optional-source-error'])] }
      : { ...emptyRepo, state: 'incomplete', incompletePartitions: 1, warnings: ['optional-source-error'] }
  }
}

function acceptedRepositories(db: Database): { id: number; html_url: string | null }[] {
  return db.prepare('SELECT id, html_url FROM repositories WHERE plugins_count > 0').all() as { id: number; html_url: string | null }[]
}

/** Prepare before Health Check, start Discovery after it, and complete the report after Enrichment. */
export function prepareDiscovery(
  db: Database,
  reader: GitHubReader,
  runId: string,
  options: DiscoveryOptions,
  heartbeat: () => void,
  now: () => string,
) {
  // Readiness is snapshotted before Health Check so a deleted-then-rediscovered
  // repository retains its prior Code Search readiness; catalog additions compare
  // against accepted rows still present when Discovery starts. The snapshots
  // intentionally differ for that rediscovery contract.
  const previousReady = listReadyRepositoryIdentities(db)
  return async function runDiscovery() {
    // Measure additions against accepted manifests still present when Discovery starts.
    const previousAccepted = acceptedRepositories(db)
    const previousAcceptedIds = new Set(previousAccepted.map(({ id }) => id))
    const previousAcceptedUrls = new Set(previousAccepted.map(({ html_url }) => html_url?.toLowerCase()))
    const codeMetrics = {
      pagesFetched: 0,
      totalResults: 0,
      partitions: 0,
      incompletePartitions: 0,
      pluginSearchHits: 0,
      pluginNonRootHits: 0,
      pluginSaturatedPages: 0,
    }
    const code = await discover(db, reader, runId, options.ranges ?? [[0, 400_000]], heartbeat, now, options.log, codeMetrics)
    const repo = await discoverOptionalRepositories(db, reader, runId, options, heartbeat, now)
    options.log?.({
      level: 'info',
      event: 'crawl.standalone_discovery_coverage',
      phase: 'discovery',
      category: 'standalone_discovery_coverage',
      runId,
      message: `Standalone discovery examined ${codeMetrics.pluginSearchHits} hits, excluded ${codeMetrics.pluginNonRootHits} non-root paths, and encountered ${codeMetrics.pluginSaturatedPages} capped pages`,
      pluginSearchHits: codeMetrics.pluginSearchHits,
      pluginNonRootHits: codeMetrics.pluginNonRootHits,
      pluginSaturatedPages: codeMetrics.pluginSaturatedPages,
    })
    const emptyYield = {
      uniqueCandidates: 0,
      acceptedMarketplaces: 0,
      acceptedStandalonePlugins: 0,
      rejectedCandidates: 0,
      pendingCandidates: 0,
    }
    const discovery: CrawlDiscoverySummary = {
      ...code,
      coverageScope: 'configured_query_catalog',
      uniqueCandidates: 0,
      uniqueCatalogAdditions: 0,
      sources: {
        code_search: {
          ...codeMetrics,
          ...emptyYield,
          state: codeMetrics.incompletePartitions ? 'incomplete' : codeMetrics.partitions ? 'complete' : 'not_due',
          queries: discoverySearchFamilies.length,
          newUrls: code.newUrls,
          saturatedPartitions: code.warnings.filter(({ category }) => category === 'saturated').length,
          warnings: [...new Set(code.warnings.map(({ category }) => category))],
        },
        repo_search: { ...repo, ...emptyYield, uniqueCandidates: repo.uniqueCandidates, queries: repositorySearchQueries.length },
      },
    }
    options.log?.({
      level: 'info',
      event: 'crawl.phase_completed',
      phase: 'discovery',
      category: 'phase_completed',
      runId,
      message: `Code Search completed: ${discovery.newUrls} new, ${discovery.existingUrls} existing, ${discovery.warningCount} warnings`,
      newRepositories: discovery.newUrls,
      existingRepositories: discovery.existingUrls,
      successfulRanges: discovery.successfulRanges,
      warningCount: discovery.warningCount,
      families: discovery.families,
    })

    return {
      // Either source can sustain the run. Repository Search may hit its budget after finding candidates.
      searchSucceeded: discovery.successfulRanges !== 0 || repo.completedPartitions !== 0 || repo.uniqueCandidates !== 0,
      repositorySearchIncomplete: repo.state === 'incomplete',
      completeReport(): CrawlDiscoverySummary {
        for (const source of ['code_search', 'repo_search'] as const)
          Object.assign(discovery.sources[source], discoveryYield(db, runId, source))
        discovery.uniqueCandidates = discoveryYield(db, runId).uniqueCandidates
        discovery.codeSearchOverlap = codeSearchFamilyOverlap(db, runId, previousReady)
        options.log?.({
          level: 'info',
          event: 'crawl.code_search_overlap',
          phase: 'discovery',
          category: 'query_family_overlap',
          runId,
          message:
            'Observed Code Search family overlap after filtering and enrichment; exclusive results are evidence of complementary coverage',
          codeSearchState: discovery.sources.code_search.state,
          codeSearchWarnings: discovery.sources.code_search.warnings,
          pagesByFamily: discovery.sources.code_search.pagesByFamily,
          coverageByFamily: discovery.sources.code_search.coverageByFamily,
          families: discovery.families,
          ...discovery.codeSearchOverlap,
        })
        // A canonical merge can replace the row ID; a rename without a merge retains it.
        discovery.uniqueCatalogAdditions = acceptedRepositories(db).filter(
          ({ id, html_url }) => !previousAcceptedIds.has(id) && !previousAcceptedUrls.has(html_url?.toLowerCase()),
        ).length
        options.log?.({
          level: 'info',
          event: 'crawl.discovery_yield',
          phase: 'discovery',
          category: 'accepted_marketplaces',
          runId,
          coverageScope: discovery.coverageScope,
          sources: discovery.sources,
          uniqueCandidates: discovery.uniqueCandidates,
          uniqueCatalogAdditions: discovery.uniqueCatalogAdditions,
        })
        return discovery
      },
    }
  }
}
