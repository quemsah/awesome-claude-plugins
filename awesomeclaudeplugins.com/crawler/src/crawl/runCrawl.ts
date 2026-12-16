import type { Database } from 'bun:sqlite'
import { GitHubFatalError, type GitHubReader, GitHubTemporaryError } from '../github/client.js'
import { ShutdownError, throwIfShutdown } from '../shutdown.js'
import {
  beginRun,
  completeRun,
  failRun,
  getActiveRun,
  heartbeatRun,
  listRunErrors,
  PublicationLeaseError,
  RunNotActiveError,
  recordRunError,
  startRunPhase,
  terminateRun,
} from '../storage/runs.js'
import { type CrawlDiscoverySummary, type DiscoveryOptions, prepareDiscovery } from './discovery.js'
import {
  type EnrichmentCounts,
  enrichRepositories,
  MAX_PENDING_CANDIDATES_PER_RUN,
  MAX_READY_REFRESH_CANDIDATES_PER_RUN,
} from './enrich.js'
import { type HealthCheckSummary, healthCheck } from './healthCheck.js'

export type { CrawlDiscoverySummary, DiscoverySourceSummary } from './discovery.js'

export type RunCrawlOptions = DiscoveryOptions & {
  now?: () => Date
  started?: boolean
  enrichmentMaxPendingCandidates?: number
  readyRefreshMaxCandidates?: number
  onPhase?: (phase: 'discovery' | 'enrichment') => void
}

export type CrawlSummary = {
  runId: string
  status: 'completed'
  discovery: CrawlDiscoverySummary
  enrichment: EnrichmentCounts
  healthCheck: HealthCheckSummary
  warningCount: number
  errorCategories: Record<string, number>
}

export type CrawlFailureCategory =
  | 'no_successful_ranges'
  | 'no_conclusive_enrichment'
  | 'github_fatal_error'
  | 'database_error'
  | 'crawl_error'
  | 'run_not_active'
  | 'run_already_active'
  | 'publication_locked'
  | 'terminated'

export class CrawlError extends Error {
  constructor(
    readonly category: CrawlFailureCategory,
    options?: ErrorOptions,
  ) {
    super(`Crawl failed: ${category}`, options)
    this.name = 'CrawlError'
  }
}

function failureCategory(error: unknown): CrawlFailureCategory {
  if (error instanceof CrawlError) return error.category
  if (error instanceof RunNotActiveError) return 'run_not_active'
  if (error instanceof ShutdownError) return 'terminated'
  if (error instanceof GitHubFatalError) return 'github_fatal_error'
  if (error instanceof GitHubTemporaryError && (error.status === 401 || error.status === 422)) return 'github_fatal_error'
  if (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    error.code.startsWith('SQLITE_')
  ) {
    return 'database_error'
  }
  return 'crawl_error'
}

function beginCrawl(db: Database, runId: string, now: () => string): void {
  try {
    beginRun(db, runId, now())
  } catch (error) {
    if (error instanceof PublicationLeaseError) throw new CrawlError('publication_locked', { cause: error })
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'SQLITE_CONSTRAINT_UNIQUE' && getActiveRun(db)) {
      throw new CrawlError('run_already_active', { cause: error })
    }
    throw new CrawlError('database_error', { cause: error })
  }
}

async function crawlAndComplete(
  db: Database,
  reader: GitHubReader,
  runId: string,
  options: RunCrawlOptions,
  now: () => string,
): Promise<CrawlSummary> {
  const heartbeat = () => {
    throwIfShutdown(options.signal)
    if (!heartbeatRun(db, runId, now())) throw new CrawlError('run_not_active')
  }
  throwIfShutdown(options.signal)
  const runDiscovery = prepareDiscovery(db, reader, runId, options, heartbeat, now)
  const health = await healthCheck(db, reader, runId, heartbeat, now, options.log, options)
  startRunPhase(db, runId, 'discovery', now())
  options.onPhase?.('discovery')
  const discovery = await runDiscovery()
  heartbeat()
  const enrichmentTotal = (db.prepare('SELECT COUNT(*) AS count FROM repositories').get() as { count: number }).count
  startRunPhase(db, runId, 'enrichment', now(), enrichmentTotal)
  options.onPhase?.('enrichment')
  const maxPendingCandidates = options.enrichmentMaxPendingCandidates ?? MAX_PENDING_CANDIDATES_PER_RUN
  const maxReadyRefreshCandidates = options.readyRefreshMaxCandidates ?? MAX_READY_REFRESH_CANDIDATES_PER_RUN
  const enrichment = await enrichRepositories(
    db,
    reader,
    runId,
    heartbeat,
    now,
    options.log,
    maxPendingCandidates,
    maxReadyRefreshCandidates,
  )
  options.log?.({
    level: 'info',
    event: 'crawl.phase_completed',
    phase: 'enrichment',
    category: 'phase_completed',
    runId,
    message: `Enrichment completed: ${enrichment.conclusive} conclusive, ${enrichment.unchangedOnError} kept unchanged after errors, ${enrichment.newIncomplete} incomplete, ${enrichment.deferredCandidates} deferred; pending queue ${enrichment.pendingQueueBefore} -> ${enrichment.pendingQueueAfter} (${enrichment.pendingQueueSelected} selected); ready refresh ${enrichment.readyRefreshSelected} selected, ${enrichment.readyRefreshSkipped} skipped`,
    ...enrichment,
  })
  heartbeat()
  if (!discovery.searchSucceeded) throw new CrawlError('no_successful_ranges')
  // An empty completed search has nothing to enrich; fail only when enrichment ran but no repository was conclusive.
  if (enrichment.conclusive === 0 && (enrichment.newIncomplete > 0 || enrichment.unchangedOnError > 0))
    throw new CrawlError('no_conclusive_enrichment')

  const discoveryReport = discovery.completeReport()
  const errors = listRunErrors(db, runId)
  const errorCategories: Record<string, number> = {}
  for (const error of errors) {
    const previousCount = Object.hasOwn(errorCategories, error.error_type) ? errorCategories[error.error_type] : undefined
    errorCategories[error.error_type] = (previousCount ?? 0) + 1
  }
  const warningCount = errors.length + Number(discovery.repositorySearchIncomplete)
  if (!completeRun(db, runId, now(), warningCount)) throw new CrawlError('run_not_active')
  return { runId, status: 'completed', discovery: discoveryReport, enrichment, healthCheck: health, warningCount, errorCategories }
}

function failCrawl(db: Database, runId: string, error: unknown, category: CrawlFailureCategory, now: () => string): CrawlError {
  const failure = error instanceof CrawlError ? error : new CrawlError(category, { cause: error })
  if (category === 'run_not_active') return failure
  let persistenceError: unknown
  try {
    recordRunError(db, {
      run_id: runId,
      phase: 'crawl',
      error_type: category,
      retry_count: 0,
      occurred_at: now(),
    })
  } catch (error) {
    persistenceError = error
  }
  let failed = false
  try {
    failed = category === 'terminated' ? terminateRun(db, runId, now()) : failRun(db, runId, now(), category)
  } catch (error) {
    persistenceError ??= error
  }
  if (!failed && persistenceError === undefined) return new CrawlError('run_not_active')
  return persistenceError ? new CrawlError('database_error', { cause: persistenceError }) : failure
}

export async function runCrawl(db: Database, reader: GitHubReader, runId: string, options: RunCrawlOptions = {}): Promise<CrawlSummary> {
  const now = () => (options.now ?? (() => new Date()))().toISOString()
  // The caller's stale-run threshold must allow for a single rate-limited request (or a full 50-row batch).
  if (options.started) {
    if (getActiveRun(db)?.run_id !== runId) throw new CrawlError('run_not_active')
  } else {
    beginCrawl(db, runId, now)
  }
  try {
    return await crawlAndComplete(db, reader, runId, options, now)
  } catch (error) {
    const category = failureCategory(error)
    throw failCrawl(db, runId, error, category, now)
  }
}
