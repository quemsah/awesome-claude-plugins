import type { Database } from 'bun:sqlite'
import { GitHubFatalError, type GitHubReader, GitHubTemporaryError } from '../github/client.js'
import { parseRepositoryUrl } from '../github/repositoryUrl.js'
import { type DiscoveryQueryFamily, discoverySearchFamilies } from '../github/searchFamilies.js'
import type { SizeRange } from '../github/sizeRanges.js'
import type { Log } from '../logging.js'
import { recordDiscoveryCandidate } from '../storage/discoveryCandidates.js'
import { listCachedDiscoveryRanges, replaceCachedDiscoveryRanges } from '../storage/discoveryRanges.js'
import { recordDiscoverySourceOutcome } from '../storage/discoverySources.js'
import { isUnchangedRejectedCandidate } from '../storage/rejectedCandidates.js'
import { createDiscoveryWriter, isBlockedRepositoryCandidate } from '../storage/repositories.js'
import { recordRunError, runWhileActive } from '../storage/runs.js'

export type { SizeRange } from '../github/sizeRanges.js'

export type DiscoveryWarningCategory = 'saturated' | 'page-limit' | 'incomplete-results' | 'temporary-error' | 'invalid-url' | 'short-page'

export type DiscoveryWarning = { range: SizeRange; category: DiscoveryWarningCategory; query_family: DiscoveryQueryFamily }

export type DiscoveryFamilySummary = { successfulRanges: number; warningCount: number }

export type DiscoverySummary = {
  newUrls: number
  existingUrls: number
  /** A range counts after at least one successful search response, including an empty first page. */
  successfulRanges: number
  warningCount: number
  warnings: DiscoveryWarning[]
  families: Record<DiscoveryQueryFamily, DiscoveryFamilySummary>
}

export type CodeDiscoveryMetrics = {
  pagesFetched: number
  /** Logical search-page attempts, including application retries, per query family. */
  pagesByFamily?: Partial<Record<DiscoveryQueryFamily, number>>
  coverageByFamily?: Partial<Record<DiscoveryQueryFamily, 'complete' | 'incomplete' | 'not_attempted'>>
  totalResults: number
  partitions: number
  incompletePartitions: number
  /** Examined Code Search results from the standalone plugin query family. */
  pluginSearchHits?: number
  pluginNonRootHits?: number
  /** Search pages hitting the GitHub result cap, including ranges later split. */
  pluginSaturatedPages?: number
}

type RangeState = {
  metrics?: CodeDiscoveryMetrics
  runId: string
  queryFamily: DiscoveryQueryFamily
  range: SizeRange
  warned: Set<DiscoveryWarningCategory>
  countedUrls: Set<string>
  summary: DiscoverySummary
  now: () => string
  query: string
  page: number | null
  found: number
  totalCount: number | null
  log?: Log
}

type CoverageState = {
  metrics?: CodeDiscoveryMetrics
  complete: boolean
  leaves: SizeRange[]
  log?: Log
}

type DiscoveryWriter = ReturnType<typeof createDiscoveryWriter>

function warn(
  db: Database,
  state: RangeState,
  category: DiscoveryWarningCategory,
  retryCount = 0,
  details: Record<string, unknown> = {},
): void {
  if (state.warned.has(category)) return
  const [min, max] = state.range
  runWhileActive(db, state.runId, () => {
    recordRunError(db, {
      run_id: state.runId,
      phase: 'search',
      query_family: state.queryFamily,
      range_start: min,
      range_end: max,
      error_type: category,
      retry_count: retryCount,
      occurred_at: state.now(),
    })
  })
  state.warned.add(category)
  state.summary.warnings.push({ range: state.range, category, query_family: state.queryFamily })
  state.summary.warningCount++
  state.summary.families[state.queryFamily].warningCount++
  state.log?.({
    level: 'warn',
    event: 'crawl.warning',
    phase: 'discovery',
    category,
    query_family: state.queryFamily,
    runId: state.runId,
    message: `Code Search ${category} for size:${min}..${max}`,
    request: 'GET /search/code',
    query: state.query,
    page: state.page,
    range: state.range,
    found: state.found,
    totalCount: state.totalCount,
    retryCount,
    ...details,
  })
}

async function searchPage(
  reader: GitHubReader,
  query: string,
  page: number,
  db: Database,
  state: RangeState,
): Promise<Awaited<ReturnType<GitHubReader['searchCode']>> | null> {
  try {
    if (state.metrics) {
      state.metrics.pagesFetched++
      const pages = state.metrics.pagesByFamily ?? {}
      state.metrics.pagesByFamily = pages
      pages[state.queryFamily] = (pages[state.queryFamily] ?? 0) + 1
    }
    const result = await reader.searchCode(query, page)
    if (state.metrics) state.metrics.totalResults += result.items.length
    return result
  } catch (error) {
    if (error instanceof GitHubFatalError) {
      state.log?.({
        level: 'error',
        event: 'crawl.request_failed',
        phase: 'discovery',
        category: 'github_fatal_error',
        query_family: state.queryFamily,
        runId: state.runId,
        message: `Code Search request failed for size:${state.range[0]}..${state.range[1]}`,
        request: 'GET /search/code',
        query,
        page,
        range: state.range,
        status: error.status,
        reason: error.message,
      })
      throw error
    }
    if (!(error instanceof GitHubTemporaryError) || error.status === 401 || error.status === 422) throw error
    warn(db, state, 'temporary-error', error.retryCount, { status: error.status, reason: error.message })
    return null
  }
}

function processItems(
  db: Database,
  writeDiscovery: DiscoveryWriter,
  result: Awaited<ReturnType<GitHubReader['searchCode']>>,
  state: RangeState,
): void {
  const expectedPath = discoverySearchFamilies.find(({ queryFamily }) => queryFamily === state.queryFamily)?.expectedPath
  if (state.queryFamily === 'plugin_filename_path' && state.metrics) {
    state.metrics.pluginSearchHits = (state.metrics.pluginSearchHits ?? 0) + result.items.length
    state.metrics.pluginNonRootHits =
      (state.metrics.pluginNonRootHits ?? 0) + result.items.filter(({ path }) => path !== expectedPath).length
  }
  runWhileActive(db, state.runId, () => {
    for (const { path, repository } of result.items) {
      if (expectedPath && path !== expectedPath) continue
      if (repository.private === true) continue
      const url = repository.html_url
      if (!parseRepositoryUrl(url)) {
        warn(db, state, 'invalid-url', 0, { repositoryUrl: url })
        continue
      }
      if (isBlockedRepositoryCandidate(db, url, repository.node_id, state.now())) continue
      // Code Search omits pushed_at: retry rejected repositories on an age-based TTL.
      if (isUnchangedRejectedCandidate(db, url, repository.node_id, undefined, state.now())) continue
      const countKey = url.toLowerCase()
      if (state.countedUrls.has(countKey)) {
        const row = db.prepare('SELECT id FROM repositories WHERE html_url = ? COLLATE NOCASE').get(url) as { id: number }
        recordDiscoveryCandidate(db, state.runId, row.id, 'code_search', state.queryFamily)
        continue
      }
      const { id, existing } = writeDiscovery(url, repository.description, state.now(), repository.node_id)
      recordDiscoveryCandidate(db, state.runId, id, 'code_search', state.queryFamily)
      state.countedUrls.add(countKey)
      if (existing) state.summary.existingUrls++
      else state.summary.newUrls++
    }
  })
}

function adjustSuccessfulRanges(summary: DiscoverySummary, queryFamily: DiscoveryQueryFamily, change: 1 | -1): void {
  summary.successfulRanges += change
  summary.families[queryFamily].successfulRanges += change
}

function recordPageWarnings(db: Database, result: Awaited<ReturnType<GitHubReader['searchCode']>>, page: number, state: RangeState): void {
  if (result.total_count >= 1000) warn(db, state, 'saturated')
  if (result.incomplete_results) warn(db, state, 'incomplete-results')
  if (page === 10 && result.items.length === 100) warn(db, state, 'page-limit')
}

async function splitRange(
  db: Database,
  reader: GitHubReader,
  runId: string,
  queryFamily: DiscoveryQueryFamily,
  writeDiscovery: DiscoveryWriter,
  [min, max]: SizeRange,
  summary: DiscoverySummary,
  now: () => string,
  onProgress: (() => void) | undefined,
  countedUrls: Set<string>,
  countedAsSuccessful: boolean,
  coverage: CoverageState,
): Promise<void> {
  if (countedAsSuccessful) adjustSuccessfulRanges(summary, queryFamily, -1)
  onProgress?.()
  const middle = Math.floor((min + max) / 2)
  await searchRange(db, reader, runId, queryFamily, writeDiscovery, [min, middle], summary, now, coverage, onProgress, countedUrls)
  await searchRange(db, reader, runId, queryFamily, writeDiscovery, [middle + 1, max], summary, now, coverage, onProgress, countedUrls)
}

async function splitSaturatedRange(
  db: Database,
  reader: GitHubReader,
  runId: string,
  queryFamily: DiscoveryQueryFamily,
  writeDiscovery: DiscoveryWriter,
  range: SizeRange,
  summary: DiscoverySummary,
  now: () => string,
  onProgress: (() => void) | undefined,
  page: number,
  result: Awaited<ReturnType<GitHubReader['searchCode']>>,
  state: RangeState,
  countedUrls: Set<string>,
  coverage: CoverageState,
): Promise<boolean> {
  const [min, max] = range
  if (min >= max) return false
  const saturatedRange = result.total_count >= 1000
  const fullLastPage = page === 10 && result.items.length === 100
  if (!saturatedRange && !fullLastPage) return false
  if (result.incomplete_results) warn(db, state, 'incomplete-results')
  if (fullLastPage) processItems(db, writeDiscovery, result, state)
  await splitRange(db, reader, runId, queryFamily, writeDiscovery, range, summary, now, onProgress, countedUrls, page > 1, coverage)
  return true
}

async function searchCompletePage(
  reader: GitHubReader,
  query: string,
  page: number,
  db: Database,
  state: RangeState,
  onProgress: (() => void) | undefined,
): Promise<Awaited<ReturnType<GitHubReader['searchCode']>> | null> {
  let result = await searchPage(reader, query, page, db, state)
  for (let retry = 0; result?.incomplete_results && retry < 2; retry++) {
    onProgress?.()
    result = await searchPage(reader, query, page, db, state)
  }
  return result
}

async function retryUnexpectedShortPage(
  reader: GitHubReader,
  query: string,
  page: number,
  db: Database,
  state: RangeState,
  onProgress: (() => void) | undefined,
  result: Awaited<ReturnType<GitHubReader['searchCode']>>,
  found: number,
): Promise<Awaited<ReturnType<GitHubReader['searchCode']>>> {
  const completeEnough =
    result.incomplete_results ||
    result.total_count >= 1000 ||
    result.items.length >= 100 ||
    found + result.items.length >= result.total_count
  if (completeEnough) return result

  onProgress?.()
  const retry = await searchCompletePage(reader, query, page, db, state, onProgress)
  return retry && retry.items.length > result.items.length ? retry : result
}

async function recoverIncompleteRange(
  db: Database,
  reader: GitHubReader,
  runId: string,
  queryFamily: DiscoveryQueryFamily,
  writeDiscovery: DiscoveryWriter,
  range: SizeRange,
  summary: DiscoverySummary,
  now: () => string,
  onProgress: (() => void) | undefined,
  page: number,
  result: Awaited<ReturnType<GitHubReader['searchCode']>>,
  state: RangeState,
  countedUrls: Set<string>,
  coverage: CoverageState,
): Promise<boolean> {
  if (!result.incomplete_results) return false
  warn(db, state, 'incomplete-results')
  const [min, max] = range
  if (min >= max) {
    if (page > 1) adjustSuccessfulRanges(summary, queryFamily, -1)
    coverage.complete = false
    if (coverage.metrics) {
      coverage.metrics.partitions++
      coverage.metrics.incompletePartitions++
    }
    return true
  }
  await splitRange(db, reader, runId, queryFamily, writeDiscovery, range, summary, now, onProgress, countedUrls, page > 1, coverage)
  return true
}

type SearchRangePageResult =
  | { kind: 'temporary-failure' }
  | { kind: 'handled' }
  | { kind: 'result'; result: Awaited<ReturnType<GitHubReader['searchCode']>> }

async function loadSearchRangePage(
  db: Database,
  reader: GitHubReader,
  runId: string,
  queryFamily: DiscoveryQueryFamily,
  writeDiscovery: DiscoveryWriter,
  range: SizeRange,
  summary: DiscoverySummary,
  now: () => string,
  coverage: CoverageState,
  onProgress: (() => void) | undefined,
  page: number,
  found: number,
  state: RangeState,
  countedUrls: Set<string>,
): Promise<SearchRangePageResult> {
  state.page = page
  onProgress?.()
  let result = await searchCompletePage(reader, state.query, page, db, state, onProgress)
  if (!result) return { kind: 'temporary-failure' }

  result = await retryUnexpectedShortPage(reader, state.query, page, db, state, onProgress, result, found)
  if (
    queryFamily === 'plugin_filename_path' &&
    coverage.metrics &&
    (result.total_count >= 1000 || (page === 10 && result.items.length === 100))
  ) {
    coverage.metrics.pluginSaturatedPages = (coverage.metrics.pluginSaturatedPages ?? 0) + 1
  }
  if (
    await recoverIncompleteRange(
      db,
      reader,
      runId,
      queryFamily,
      writeDiscovery,
      range,
      summary,
      now,
      onProgress,
      page,
      result,
      state,
      countedUrls,
      coverage,
    )
  ) {
    return { kind: 'handled' }
  }
  if (
    await splitSaturatedRange(
      db,
      reader,
      runId,
      queryFamily,
      writeDiscovery,
      range,
      summary,
      now,
      onProgress,
      page,
      result,
      state,
      countedUrls,
      coverage,
    )
  ) {
    return { kind: 'handled' }
  }
  return { kind: 'result', result }
}

type RangeFinish = {
  db: Database
  reader: GitHubReader
  runId: string
  queryFamily: DiscoveryQueryFamily
  writeDiscovery: DiscoveryWriter
  range: SizeRange
  summary: DiscoverySummary
  now: () => string
  coverage: CoverageState
  onProgress?: () => void
  countedUrls: Set<string>
  state: RangeState
  found: number
  lastTotalCount: number
  sawShortPage: boolean
  rangeComplete: boolean
}

async function finishSearchRange({
  db,
  reader,
  runId,
  queryFamily,
  writeDiscovery,
  range,
  summary,
  now,
  coverage,
  onProgress,
  countedUrls,
  state,
  found,
  lastTotalCount,
  sawShortPage,
  rangeComplete,
}: RangeFinish): Promise<void> {
  const [min, max] = range
  if (sawShortPage && found < lastTotalCount) {
    warn(db, state, 'short-page')
    if (min < max) {
      await splitRange(db, reader, runId, queryFamily, writeDiscovery, range, summary, now, onProgress, countedUrls, true, coverage)
      onProgress?.()
      return
    }
    rangeComplete = false
  }
  if (found < lastTotalCount) rangeComplete = false
  if (coverage.metrics) {
    coverage.metrics.partitions++
    coverage.metrics.incompletePartitions += Number(!rangeComplete || state.warned.has('saturated') || state.warned.has('page-limit'))
  }
  if (rangeComplete) coverage.leaves.push(range)
  else coverage.complete = false
  onProgress?.()
}

async function searchRange(
  db: Database,
  reader: GitHubReader,
  runId: string,
  queryFamily: DiscoveryQueryFamily,
  writeDiscovery: DiscoveryWriter,
  range: SizeRange,
  summary: DiscoverySummary,
  now: () => string,
  coverage: CoverageState,
  onProgress?: () => void,
  countedUrls: Set<string> = new Set(),
): Promise<void> {
  const query = discoverySearchFamilies.find((family) => family.queryFamily === queryFamily)?.buildQuery(range)
  if (!query) throw new Error(`Unknown discovery query family: ${queryFamily}`)
  const state: RangeState = {
    runId,
    queryFamily,
    range,
    warned: new Set(),
    countedUrls,
    summary,
    now,
    query,
    page: null,
    found: 0,
    totalCount: null,
    ...(coverage.log === undefined ? {} : { log: coverage.log }),
    ...(coverage.metrics === undefined ? {} : { metrics: coverage.metrics }),
  }
  let found = 0
  let lastTotalCount = 0
  let sawShortPage = false
  let rangeComplete = true
  for (let page = 1; page <= 10; page++) {
    const pageResult = await loadSearchRangePage(
      db,
      reader,
      runId,
      queryFamily,
      writeDiscovery,
      range,
      summary,
      now,
      coverage,
      onProgress,
      page,
      found,
      state,
      countedUrls,
    )
    if (pageResult.kind === 'temporary-failure') {
      rangeComplete = false
      break
    }
    if (pageResult.kind === 'handled') return

    const { result } = pageResult
    if (page === 1) adjustSuccessfulRanges(summary, queryFamily, 1)
    state.totalCount = result.total_count
    state.found = found + result.items.length
    recordPageWarnings(db, result, page, state)
    processItems(db, writeDiscovery, result, state)
    lastTotalCount = result.total_count
    if (result.items.length < 100 && found + result.items.length < result.total_count) sawShortPage = true
    found += result.items.length
    if (result.items.length === 0 || found >= result.total_count) break
  }
  await finishSearchRange({
    db,
    reader,
    runId,
    queryFamily,
    writeDiscovery,
    range,
    summary,
    now,
    coverage,
    ...(onProgress === undefined ? {} : { onProgress }),
    countedUrls,
    state,
    found,
    lastTotalCount,
    sawShortPage,
    rangeComplete,
  })
}

type RootSearchContext = {
  db: Database
  reader: GitHubReader
  runId: string
  writeDiscovery: DiscoveryWriter
  summary: DiscoverySummary
  now: () => string
  onProgress: (() => void) | undefined
  log: Log | undefined
  metrics: CodeDiscoveryMetrics
  countedUrls: Set<string>
}

async function searchCachedRootRange(
  context: RootSearchContext,
  queryFamily: DiscoveryQueryFamily,
  rootRange: SizeRange,
): Promise<boolean> {
  const { db, reader, runId, writeDiscovery, summary, now, onProgress, log, metrics, countedUrls } = context
  const cachedRanges = listCachedDiscoveryRanges(db, queryFamily, rootRange) ?? [rootRange]
  const coverage: CoverageState = {
    complete: true,
    leaves: [],
    ...(log === undefined ? {} : { log }),
    metrics,
  }
  for (const range of cachedRanges) {
    await searchRange(db, reader, runId, queryFamily, writeDiscovery, range, summary, now, coverage, onProgress, countedUrls)
    if (reader.isCodeSearchCircuitOpen?.()) {
      // Preserve cached coverage and defer every unvisited range to a later run.
      coverage.complete = false
      break
    }
  }
  if (coverage.complete) {
    runWhileActive(db, runId, () => replaceCachedDiscoveryRanges(db, queryFamily, rootRange, coverage.leaves))
  }
  onProgress?.()
  return coverage.complete
}

export async function discover(
  db: Database,
  reader: GitHubReader,
  runId: string,
  ranges: readonly SizeRange[] = [[0, 400_000]],
  onProgress?: () => void,
  now: () => string = () => new Date().toISOString(),
  log?: Log,
  metrics: CodeDiscoveryMetrics = { pagesFetched: 0, totalResults: 0, partitions: 0, incompletePartitions: 0 },
): Promise<DiscoverySummary> {
  // A GitHubReader may be reused for independent crawls. Keep the circuit
  // bounded to the current discovery pass, not the lifetime of the client.
  reader.resetCodeSearchCircuit?.()
  const summary: DiscoverySummary = {
    newUrls: 0,
    existingUrls: 0,
    successfulRanges: 0,
    warningCount: 0,
    warnings: [],
    families: {
      marketplace_filename_path: { successfulRanges: 0, warningCount: 0 },
      marketplace_path_literal: { successfulRanges: 0, warningCount: 0 },
      plugin_filename_path: { successfulRanges: 0, warningCount: 0 },
    },
  }
  const writeDiscovery = createDiscoveryWriter(db)
  const countedUrls = new Set<string>()
  const coverageByFamily: NonNullable<CodeDiscoveryMetrics['coverageByFamily']> = {}
  for (const { queryFamily } of discoverySearchFamilies) coverageByFamily[queryFamily] = 'not_attempted'
  metrics.coverageByFamily = coverageByFamily
  const context = { db, reader, runId, writeDiscovery, summary, now, onProgress, log, metrics, countedUrls }

  try {
    discovery: for (const family of discoverySearchFamilies) {
      if (ranges.length === 0) continue
      coverageByFamily[family.queryFamily] = 'incomplete'
      let familyComplete = true
      const incompleteBefore = metrics.incompletePartitions
      for (const rootRange of ranges) {
        if (!(await searchCachedRootRange(context, family.queryFamily, rootRange))) familyComplete = false
        if (reader.isCodeSearchCircuitOpen?.()) break discovery
      }
      if (familyComplete && metrics.incompletePartitions === incompleteBefore) coverageByFamily[family.queryFamily] = 'complete'
    }
  } catch (error) {
    recordDiscoverySourceOutcome(
      db,
      runId,
      'code_search',
      {
        state: 'incomplete',
        incompletePartitions: metrics.incompletePartitions + 1,
        warnings: [...new Set([...summary.warnings.map(({ category }) => category), 'fatal-error'])],
      },
      now(),
      log,
    )
    throw error
  }
  recordDiscoverySourceOutcome(
    db,
    runId,
    'code_search',
    {
      state: metrics.incompletePartitions ? 'incomplete' : metrics.partitions ? 'complete' : 'not_due',
      incompletePartitions: metrics.incompletePartitions,
      warnings: [...new Set(summary.warnings.map(({ category }) => category))],
    },
    now(),
    log,
  )

  return summary
}
