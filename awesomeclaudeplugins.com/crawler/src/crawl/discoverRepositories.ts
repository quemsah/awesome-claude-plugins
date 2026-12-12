import type { Database } from 'bun:sqlite'
import { type GitHubReader, GitHubTemporaryError, type RepositorySearchPage } from '../github/client.js'
import {
  buildRepositorySearchQuery,
  type DateWindow,
  historicalWindows,
  type RepositorySearchQuery,
  repositorySearchQueries,
  repositorySearchQueryVersion,
  rollingPushedWindow,
  splitDateWindow,
} from '../github/repositorySearchQueries.js'
import { parseRepositoryUrl } from '../github/repositoryUrl.js'
import type { Log } from '../logging.js'
import { recordDiscoveryCandidate } from '../storage/discoveryCandidates.js'
import { recordDiscoverySourceOutcome } from '../storage/discoverySources.js'
import { isUnchangedRejectedCandidate } from '../storage/rejectedCandidates.js'
import { createDiscoveryWriter, isBlockedRepositoryCandidate } from '../storage/repositories.js'
import {
  clearVerifiedExpiredGap,
  ensureRepositorySearchPartition,
  expiredPushedGapCount,
  expiredPushedGaps,
  pendingPushedPartitions,
  pruneExpiredPushedPartitions,
  type RepositorySearchPartition,
  saveRepositorySearchPartition,
  splitExpiredGap,
} from '../storage/repositorySearch.js'
import { getSetting, runWhileActive, setSetting } from '../storage/runs.js'

export const MAX_REPOSITORY_SEARCH_REQUESTS = 20
export const HISTORICAL_REQUEST_RESERVE = 5
const historicalCursor = `repo_search_historical_first_v${repositorySearchQueryVersion}`

export type RepositoryDiscoverySummary = {
  /** Completion of this invocation's configured due work, never GitHub-wide coverage. */
  state: 'complete' | 'incomplete' | 'not_due'
  totalResults: number
  partitions: number
  saturatedPartitions: number
  incompleteRollingPartitions: number
  warnings: string[]
  pagesFetched: number
  uniqueCandidates: number
  newUrls: number
  existingUrls: number
  completedPartitions: number
  incompletePartitions: number
}

type Work = {
  query: RepositorySearchQuery
  window: DateWindow
  partition: RepositorySearchPartition
  resumedRolling: boolean
  gapRecovery?: boolean
}

function requireWork(work: readonly Work[], index: number): Work {
  const entry = work[index]
  if (!entry) throw new RangeError(`Repository search work item ${index} is missing`)
  return entry
}

function compareLastAttempt(left: Work, right: Work): number {
  const leftAttempt = left.partition.last_attempt_at
  const rightAttempt = right.partition.last_attempt_at
  if (leftAttempt === null && rightAttempt !== null) return 1
  if (leftAttempt !== null && rightAttempt === null) return -1
  return (leftAttempt ?? '').localeCompare(rightAttempt ?? '')
}

function schedulePushedWork(entries: Work[], afterQueryId?: string): Work[] {
  const queryIds = repositorySearchQueries.map(({ queryId }) => queryId)
  for (const { query } of entries) if (!queryIds.includes(query.queryId)) queryIds.push(query.queryId)
  const mostRecentlyAttempted = entries
    .filter(({ window, partition }) => window.field === 'pushed' && partition.last_attempt_at !== null)
    .sort((left, right) => Date.parse(right.partition.last_attempt_at ?? '') - Date.parse(left.partition.last_attempt_at ?? ''))[0]
    ?.query.queryId
  const rotateAfter = afterQueryId ?? mostRecentlyAttempted
  if (rotateAfter) {
    const current = queryIds.indexOf(rotateAfter)
    if (current >= 0) queryIds.push(...queryIds.splice(0, current + 1))
  }

  const byQuery = new Map<string, { resumed: Work[]; current: Work[] }>()
  for (const entry of entries) {
    if (entry.window.field !== 'pushed') continue
    const group = byQuery.get(entry.query.queryId) ?? { resumed: [], current: [] }
    group[entry.resumedRolling ? 'resumed' : 'current'].push(entry)
    byQuery.set(entry.query.queryId, group)
  }

  for (const group of byQuery.values()) {
    group.resumed.sort(
      (left, right) =>
        compareLastAttempt(left, right) ||
        left.window.start.localeCompare(right.window.start) ||
        left.window.end.localeCompare(right.window.end),
    )
    group.current.sort((left, right) => {
      if ((left.partition.last_attempt_at === null) !== (right.partition.last_attempt_at === null))
        return left.partition.last_attempt_at === null ? -1 : 1
      const attemptAge =
        (left.partition.last_attempt_at === null ? 0 : Date.parse(left.partition.last_attempt_at)) -
        (right.partition.last_attempt_at === null ? 0 : Date.parse(right.partition.last_attempt_at))
      if (attemptAge) return attemptAge
      return right.window.end.localeCompare(left.window.end) || right.window.start.localeCompare(left.window.start)
    })
  }

  const scheduled: Work[] = []
  let remaining = [...byQuery.values()].reduce((count, group) => count + group.resumed.length + group.current.length, 0)
  while (remaining > 0) {
    for (const queryId of queryIds) {
      const group = byQuery.get(queryId)
      if (!group) continue
      const resumed = group.resumed.shift()
      if (resumed) {
        scheduled.push(resumed)
        remaining--
      }
      const current = group.current.shift()
      if (current) {
        scheduled.push(current)
        remaining--
      }
    }
  }
  return scheduled
}

function scheduleCreatedWork(entries: Work[]): Work[] {
  const queryPosition = new Map(repositorySearchQueries.map(({ queryId }, index) => [queryId, index]))
  const intervalLength = (entry: Work) => Date.parse(entry.window.end) - Date.parse(entry.window.start)
  const queryPositionOf = (entry: Work) => queryPosition.get(entry.query.queryId) ?? Number.MAX_SAFE_INTEGER
  const incomplete = entries.filter(({ partition }) => partition.status !== 'complete')
  const complete = entries.filter(({ partition }) => partition.status === 'complete')

  incomplete.sort(
    (left, right) =>
      compareLastAttempt(left, right) ||
      left.window.start.localeCompare(right.window.start) ||
      intervalLength(right) - intervalLength(left) ||
      queryPositionOf(left) - queryPositionOf(right) ||
      left.window.end.localeCompare(right.window.end),
  )
  complete.sort(
    (left, right) =>
      Date.parse(left.partition.last_completed_at ?? '') - Date.parse(right.partition.last_completed_at ?? '') ||
      left.window.start.localeCompare(right.window.start) ||
      queryPositionOf(left) - queryPositionOf(right),
  )
  return [...incomplete, ...complete]
}

type SearchContext = {
  db: Database
  reader: GitHubReader
  runId: string
  onProgress?: () => void
  now: () => string
  log?: Log
  summary: RepositoryDiscoverySummary
  work: Work[]
  countedUrls: Map<string, number>
  completed: Set<RepositorySearchPartition>
  attempted: Set<RepositorySearchPartition>
  activePushedStart: string
  writeDiscovery: ReturnType<typeof createDiscoveryWriter>
  maxRequests: number
  rollingBudget: number
  historicalPages: Map<string, number>
  historicalFirst: Work | undefined
  verificationPages: number
}

function prepareRepositoryWork(db: Database, runId: string, at: string, reconcileExpiredGaps: boolean): Work[] {
  const work: Work[] = []
  const refreshBefore = Date.parse(at) - 90 * 86_400_000
  const activePushedStart = rollingPushedWindow(at).start
  function collect(query: RepositorySearchQuery, window: DateWindow): void {
    if (window.field === 'pushed' && window.end < activePushedStart) return
    const partition = ensureRepositorySearchPartition(db, query.queryId, window)
    const children = partition.status === 'split' ? splitDateWindow(window) : null
    if (children) {
      for (const child of children) collect(query, child)
      return
    }
    if (
      window.field === 'created' &&
      partition.status === 'complete' &&
      partition.last_completed_at !== null &&
      Date.parse(partition.last_completed_at) > refreshBefore
    )
      return
    work.push({ query, window, partition, resumedRolling: false })
  }
  runWhileActive(db, runId, () => {
    pruneExpiredPushedPartitions(db, activePushedStart)
    for (const window of [rollingPushedWindow(at), ...historicalWindows(at)]) {
      for (const query of repositorySearchQueries) collect(query, window)
    }
    const currentWork = new Set(work.map(({ query, partition }) => `${query.queryId}/${partition.partition_key}`))
    const queriesById = new Map(repositorySearchQueries.map((query) => [query.queryId, query]))
    for (const partition of pendingPushedPartitions(db)) {
      const identity = `${partition.query_id}/${partition.partition_key}`
      const query = queriesById.get(partition.query_id)
      if (currentWork.has(identity) || !query) continue
      work.push({
        query,
        window: { field: 'pushed', start: partition.date_start, end: partition.date_end },
        partition,
        resumedRolling: true,
      })
      currentWork.add(identity)
    }
    if (reconcileExpiredGaps) {
      for (const gap of Object.values(expiredPushedGaps(db))) {
        const query = queriesById.get(gap.queryId)
        if (!query) continue
        const window: DateWindow = { field: 'pushed', start: gap.dateStart, end: gap.dateEnd }
        const partition = ensureRepositorySearchPartition(db, query.queryId, window)
        const identity = `${query.queryId}/${partition.partition_key}`
        if (currentWork.has(identity)) continue
        Object.assign(partition, {
          status: 'incomplete',
          next_page: gap.nextPage,
          total_count: gap.totalCount,
          last_attempt_at: gap.lastAttempt,
        })
        saveRepositorySearchPartition(db, partition)
        work.push({ query, window, partition, resumedRolling: true, gapRecovery: true })
        currentWork.add(identity)
      }
    }
  })
  const initialPushed = schedulePushedWork(work)
  const initialCreated = scheduleCreatedWork(work.filter(({ window }) => window.field === 'created'))
  work.splice(0, work.length, ...initialPushed, ...initialCreated)

  return work
}

function createSearchReporter(context: SearchContext) {
  const { db, runId, summary, work, completed, attempted, now, log } = context
  const warnings = new Set<string>()
  const emitPartition = (entry: Work, reason: string) =>
    log?.({
      level:
        reason === 'request-budget' || entry.partition.status === 'incomplete' || entry.partition.status === 'pending' ? 'warn' : 'info',
      event: 'crawl.repository_search.partition',
      phase: 'discovery',
      category: 'partition_outcome',
      runId,
      source: 'repo_search',
      queryId: entry.query.queryId,
      queryVersion: repositorySearchQueryVersion,
      partitionKey: entry.partition.partition_key,
      state: !attempted.has(entry.partition) ? 'incomplete' : entry.partition.status,
      reason,
      pagesFetched: attempted.has(entry.partition) ? entry.partition.pages_fetched : 0,
      nextPage: entry.partition.next_page,
      totalCount: entry.partition.total_count,
      uniqueCandidates: entry.partition.candidate_count,
    })
  const finish = (failure = false) => {
    const unattempted = work.filter(
      ({ partition }) => partition.status !== 'split' && !completed.has(partition) && !attempted.has(partition),
    )
    if (
      summary.pagesFetched >= context.maxRequests &&
      work.some(({ partition }) => partition.status !== 'split' && !completed.has(partition))
    )
      warnings.add('request-budget')
    // Emit an outcome for budget-skipped leaves too; old completion timestamps do not mean this run covered them.
    for (const entry of unattempted) emitPartition(entry, failure ? 'source-interrupted' : 'request-budget')
    summary.partitions = work.filter(({ partition }) => partition.status !== 'split').length
    summary.incompleteRollingPartitions = work.filter(
      ({ window, partition }) => window.field === 'pushed' && partition.status !== 'split' && !completed.has(partition),
    ).length
    if (failure) warnings.add('fatal-error')
    summary.warnings = [...warnings]
    summary.completedPartitions = completed.size
    summary.incompletePartitions = work.filter(({ partition }) => partition.status !== 'split' && !completed.has(partition)).length
    // An expired unfinished window is a durable coverage gap, not a completed scan.
    const expiredGaps = expiredPushedGapCount(db)
    if (expiredGaps) {
      summary.incompletePartitions += expiredGaps
      warnings.add('expired-rolling-gaps-require-reconciliation')
      summary.warnings = [...warnings]
    }
    if (failure || expiredGaps) summary.state = 'incomplete'
    else if (work.length === 0) summary.state = 'not_due'
    else summary.state = summary.incompletePartitions === 0 ? 'complete' : 'incomplete'
    recordDiscoverySourceOutcome(
      db,
      runId,
      'repo_search',
      {
        ...summary,
        incompletePartitionIdentities: work
          .filter(({ partition }) => partition.status !== 'split' && !completed.has(partition))
          .map(({ query, partition }) => ({ queryId: query.queryId, partitionKey: partition.partition_key })),
      },
      now(),
      log,
    )
    log?.({
      level: summary.state === 'incomplete' ? 'warn' : 'info',
      event: failure ? 'crawl.repository_search.failed' : 'crawl.repository_search.completed',
      phase: 'discovery',
      category: failure ? 'source_failed' : 'source_completed',
      runId,
      source: 'repo_search',
      queryVersion: repositorySearchQueryVersion,
      queryId: 'catalog',
      partitionKey: 'catalog',
      ...summary,
    })
  }
  return { warnings, emitPartition, finish }
}

type SearchReporter = ReturnType<typeof createSearchReporter>

function recordFetchedCandidates(
  { db, runId, summary, countedUrls, writeDiscovery, now }: SearchContext,
  query: RepositorySearchQuery,
  result: RepositorySearchPage,
  candidates: Set<number>,
): void {
  for (const item of result.items) {
    if (item.private || !parseRepositoryUrl(item.html_url)) continue
    if (isBlockedRepositoryCandidate(db, item.html_url, item.node_id, now())) continue
    if (isUnchangedRejectedCandidate(db, item.html_url, item.node_id, item.pushed_at)) continue
    const key = item.html_url.toLowerCase()
    let id = countedUrls.get(key)
    if (id === undefined) {
      const written = writeDiscovery(item.html_url, item.description, now(), item.node_id)
      id = written.id
      countedUrls.set(key, id)
      summary.uniqueCandidates++
      if (written.existing) summary.existingUrls++
      else summary.newUrls++
    }
    candidates.add(id)
    recordDiscoveryCandidate(db, runId, id, 'repo_search', query.queryId)
  }
}

function updateFetchedPartitionState(
  partition: RepositorySearchPartition,
  page: number,
  result: RepositorySearchPage,
  candidates: Set<number>,
  now: () => string,
  resultCountChanged: boolean,
  shortPageBeforeExpectedEnd: boolean,
): void {
  partition.candidate_count = candidates.size
  partition.next_page = page + 1
  if (partition.incomplete_results || resultCountChanged || shortPageBeforeExpectedEnd) partition.next_page = 1
  if (
    !partition.incomplete_results &&
    !partition.saturated &&
    !resultCountChanged &&
    !shortPageBeforeExpectedEnd &&
    (result.items.length < 100 || page * 100 >= result.total_count)
  ) {
    partition.status = 'complete'
    partition.last_completed_at = now()
  }
}

function persistSearchPage(
  context: SearchContext,
  query: RepositorySearchQuery,
  partition: RepositorySearchPartition,
  page: number,
  result: RepositorySearchPage,
  candidates: Set<number>,
): { resultCountChanged: boolean; shortPageBeforeExpectedEnd: boolean } {
  const { db, runId, now } = context
  const resultCountChanged = page > 1 && partition.total_count > 0 && partition.total_count !== result.total_count
  partition.total_count = result.total_count
  partition.incomplete_results ||= Number(result.incomplete_results)
  partition.saturated ||= Number(result.total_count >= 1000)
  const shortPageBeforeExpectedEnd = result.items.length < 100 && page * 100 < result.total_count
  runWhileActive(db, runId, () => {
    recordFetchedCandidates(context, query, result, candidates)
    updateFetchedPartitionState(partition, page, result, candidates, now, resultCountChanged, shortPageBeforeExpectedEnd)
    saveRepositorySearchPartition(db, partition)
  })
  return { resultCountChanged, shortPageBeforeExpectedEnd }
}

function splitSaturatedPartition(context: SearchContext, index: number): void {
  const { db, runId, work, activePushedStart } = context
  const entry = requireWork(work, index)
  const { query, window, partition, gapRecovery } = entry
  const children = splitDateWindow(window)
  if (!children) return
  runWhileActive(db, runId, () => {
    partition.status = 'split'
    saveRepositorySearchPartition(db, partition)
    if (gapRecovery) splitExpiredGap(db, query.queryId, window, children)
    const remaining = work.slice(index + 1)
    remaining.push(
      ...children
        .filter((child) => gapRecovery || child.field !== 'pushed' || child.end >= activePushedStart)
        .map((child) => ({
          query,
          window: child,
          partition: ensureRepositorySearchPartition(db, query.queryId, child),
          resumedRolling: entry.resumedRolling,
          ...(gapRecovery === undefined ? {} : { gapRecovery }),
        })),
    )
    const scheduled = [
      ...schedulePushedWork(
        remaining.filter(({ window: pendingWindow }) => pendingWindow.field === 'pushed'),
        query.queryId,
      ),
      ...scheduleCreatedWork(remaining.filter(({ window: pendingWindow }) => pendingWindow.field === 'created')),
    ]
    work.splice(index + 1, work.length - index - 1, ...scheduled)
  })
}

function repositoryPageStopReason(
  partition: RepositorySearchPartition,
  result: RepositorySearchPage,
  resultCountChanged: boolean,
  shortPageBeforeExpectedEnd: boolean,
): string | null {
  if (partition.incomplete_results) return 'incomplete-results'
  if (resultCountChanged) return 'result-count-changed'
  if (shortPageBeforeExpectedEnd) return 'short-page-before-end'
  if (partition.status === 'complete') return 'complete'
  if (result.items.length < 100) return 'short-page'
  return null
}

function repositoryPartitionLimits(context: SearchContext, index: number) {
  const { work, maxRequests, rollingBudget, historicalPages, historicalFirst, verificationPages, summary } = context
  const { window, partition } = requireWork(work, index)
  const firstPage = partition.status === 'complete' || partition.next_page < 1 || partition.next_page > 10 ? 1 : partition.next_page
  if (window.field === 'pushed') {
    const pendingHistory = work.some((entry, i) => i > index && entry.window.field === 'created' && entry.partition.status !== 'split')
    return { requestLimit: pendingHistory ? rollingBudget : maxRequests, firstPage }
  }
  if (partition.status === 'complete') return { requestLimit: maxRequests, firstPage }

  // Leave one request per untouched query, while letting the rotating first
  // query verify a known multi-page result in one uninterrupted pass.
  const untouched = new Set<string>()
  for (const entry of work.slice(index + 1)) {
    if (entry.window.field !== 'created' || entry.partition.status === 'complete' || entry.partition.status === 'split') continue
    const id = entry.query.queryId
    if (id !== partition.query_id && !historicalPages.has(id)) untouched.add(id)
  }
  const verify = partition === historicalFirst?.partition ? verificationPages : 0
  const remaining = maxRequests - summary.pagesFetched
  const reserved = Math.min(untouched.size, remaining - Math.max(1, verify))
  return {
    requestLimit: maxRequests - reserved,
    firstPage: verify ? 1 : firstPage,
  }
}

async function scanRepositoryPartition(context: SearchContext, index: number, reporter: SearchReporter): Promise<void> {
  const { db, reader, runId, onProgress, now, log, summary, work, completed, attempted, maxRequests } = context
  const { warnings, emitPartition } = reporter
  const entry = requireWork(work, index)
  const { query, window, partition } = entry
  if (summary.pagesFetched >= maxRequests) return
  const { requestLimit, firstPage } = repositoryPartitionLimits(context, index)
  log?.({
    level: 'info',
    event: 'crawl.repository_search.started',
    phase: 'discovery',
    category: 'partition_started',
    runId,
    source: 'repo_search',
    queryId: query.queryId,
    queryVersion: repositorySearchQueryVersion,
    partitionKey: partition.partition_key,
    nextPage: firstPage,
  })
  attempted.add(partition)
  let reason = 'request-budget'
  Object.assign(partition, {
    status: 'incomplete',
    last_attempt_at: now(),
    pages_fetched: 0,
    next_page: firstPage,
    candidate_count: 0,
    incomplete_results: 0,
    saturated: 0,
  })
  runWhileActive(db, runId, () => {
    saveRepositorySearchPartition(db, partition)
    if (entry === context.historicalFirst) setSetting(db, historicalCursor, query.queryId)
  })
  const candidates = new Set<number>()
  for (let page = firstPage; page <= 10 && summary.pagesFetched < requestLimit; page++) {
    onProgress?.()
    summary.pagesFetched++
    partition.pages_fetched++
    runWhileActive(db, runId, () => saveRepositorySearchPartition(db, partition))
    let result: RepositorySearchPage
    try {
      const options = window.field === 'pushed' ? { maxAttempts: 1, sort: 'updated' as const } : { maxAttempts: 1 }
      result = await reader.searchRepositories(buildRepositorySearchQuery(query, window), page, options)
    } catch (error) {
      if (!(error instanceof GitHubTemporaryError) || error.status === 401 || error.status === 422) {
        emitPartition(entry, 'fatal-error')
        throw error
      }
      reason = 'temporary-error'
      break
    }
    summary.totalResults += result.items.length
    const { resultCountChanged, shortPageBeforeExpectedEnd } = persistSearchPage(context, query, partition, page, result, candidates)
    if (partition.saturated) {
      summary.saturatedPartitions++
      reason = 'saturated'
      splitSaturatedPartition(context, index)
      break
    }
    const stopReason = repositoryPageStopReason(partition, result, resultCountChanged, shortPageBeforeExpectedEnd)
    if (stopReason) {
      reason = stopReason
      break
    }
  }
  // GitHub result ordering can change between runs even when total_count is identical.
  // A resumed page sequence therefore cannot certify full coverage: only a scan that
  // started at page 1 can mark a partition complete. Preserve progress as provisional.
  if (partition.status === 'complete' && firstPage > 1) {
    partition.status = 'incomplete'
    partition.last_completed_at = null
    partition.next_page = 1
    reason = 'verification-required'
    runWhileActive(db, runId, () => saveRepositorySearchPartition(db, partition))
  }
  if (partition.status === 'complete') {
    if (entry.gapRecovery) runWhileActive(db, runId, () => clearVerifiedExpiredGap(db, query.queryId, window))
    completed.add(partition)
  } else if (partition.status !== 'split') warnings.add(reason)
  emitPartition(entry, reason)
  onProgress?.()
}

// Rotate the first uninterrupted turn across runs, even if a failed page
// resets a checkpoint and every query was attempted on the same date.
function firstHistoricalWork(db: Database, work: readonly Work[]): Work | undefined {
  const unfinished = work.filter(({ window, partition }) => window.field === 'created' && partition.status !== 'complete')
  const previous = getSetting(db, historicalCursor)
  if (!previous || !unfinished.some(({ partition }) => partition.status === 'incomplete')) return unfinished[0]
  const start = repositorySearchQueries.findIndex(({ queryId }) => queryId === previous) + 1
  for (const query of [...repositorySearchQueries.slice(start), ...repositorySearchQueries.slice(0, start)]) {
    const next = unfinished.find((entry) => entry.query.queryId === query.queryId)
    if (next) return next
  }
  return unfinished[0]
}

// Keep the existing date/retry order for ties. A large README backlog must not
// monopolize the historical budget while topic searches are still untouched.
function nextHistoricalIndex(work: readonly Work[], start: number, pagesByQuery: ReadonlyMap<string, number>): number {
  let selected = -1
  let fewestPages = Infinity
  for (let index = start; index < work.length; index++) {
    const { window, partition, query } = requireWork(work, index)
    if (window.field !== 'created' || partition.status === 'split') continue
    // Overdue refreshes follow all unfinished work, even for less expensive queries.
    if (partition.status === 'complete') return selected < 0 ? index : selected
    const pages = pagesByQuery.get(query.queryId) ?? 0
    if (pages === 0) return index
    if (pages < fewestPages) {
      selected = index
      fewestPages = pages
    }
  }
  return selected
}

export async function discoverRepositories(
  db: Database,
  reader: GitHubReader,
  runId: string,
  onProgress?: () => void,
  now: () => string = () => new Date().toISOString(),
  log?: Log,
  reconcileExpiredGaps = false,
  onPartial?: (summary: RepositoryDiscoverySummary) => void,
  maxRequests = MAX_REPOSITORY_SEARCH_REQUESTS,
): Promise<RepositoryDiscoverySummary> {
  const at = now()
  const summary: RepositoryDiscoverySummary = {
    state: 'incomplete',
    totalResults: 0,
    partitions: 0,
    saturatedPartitions: 0,
    incompleteRollingPartitions: 0,
    warnings: [],
    pagesFetched: 0,
    uniqueCandidates: 0,
    newUrls: 0,
    existingUrls: 0,
    completedPartitions: 0,
    incompletePartitions: 0,
  }
  const writeDiscovery = createDiscoveryWriter(db)
  const countedUrls = new Map<string, number>()
  const completed = new Set<RepositorySearchPartition>()
  const attempted = new Set<RepositorySearchPartition>()
  const work = prepareRepositoryWork(db, runId, at, reconcileExpiredGaps)
  const activePushedStart = rollingPushedWindow(at).start
  const historicalReserve = Math.min(Math.max(Math.floor(maxRequests * 0.25), HISTORICAL_REQUEST_RESERVE), 30)
  const historicalFirst = firstHistoricalWork(db, work)
  // A resumed scan cannot prove completeness. Make room for a fresh pass
  // on the first query's turn, retaining at least one rolling request.
  const knownCount = historicalFirst?.partition.total_count ?? 0
  const knownPages = Math.ceil(knownCount / 100)
  const verificationPages = knownCount > 100 && knownCount < 1000 && knownPages < maxRequests ? knownPages : 0
  const rollingBudget = Math.max(maxRequests - Math.max(historicalReserve, verificationPages), 1)
  const historicalPages = new Map<string, number>()
  const context: SearchContext = {
    db,
    reader,
    runId,
    ...(onProgress === undefined ? {} : { onProgress }),
    now,
    ...(log === undefined ? {} : { log }),
    summary,
    work,
    countedUrls,
    completed,
    attempted,
    activePushedStart,
    writeDiscovery,
    maxRequests,
    rollingBudget,
    historicalPages,
    historicalFirst,
    verificationPages,
  }
  const reporter = createSearchReporter(context)
  try {
    for (let index = 0; index < work.length; index++) {
      if (summary.pagesFetched >= maxRequests) break
      if (summary.pagesFetched >= rollingBudget || requireWork(work, index).window.field === 'created') {
        const createdIndex =
          historicalFirst && historicalPages.size === 0
            ? work.indexOf(historicalFirst, index)
            : nextHistoricalIndex(work, index, historicalPages)
        if (createdIndex >= 0 && createdIndex !== index) {
          const [createdWork] = work.splice(createdIndex, 1)
          if (createdWork) work.splice(index, 0, createdWork)
        }
      }
      await scanRepositoryPartition(context, index, reporter)
      const { window, query, partition } = requireWork(work, index)
      if (window.field === 'created') {
        historicalPages.set(query.queryId, (historicalPages.get(query.queryId) ?? 0) + partition.pages_fetched)
      }
    }
  } catch (error) {
    reporter.finish(true)
    onPartial?.({ ...summary, warnings: [...summary.warnings] })
    throw error
  }
  reporter.finish()

  return summary
}
