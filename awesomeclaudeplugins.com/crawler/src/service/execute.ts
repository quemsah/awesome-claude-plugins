import type { Database } from 'bun:sqlite'
import type { DiscoverySummary } from '../crawl/discover.js'
import type { EnrichmentCounts } from '../crawl/enrich.js'
import { type CrawlDiscoverySummary, CrawlError, type CrawlSummary, runCrawl } from '../crawl/runCrawl.js'
import type { GitHubReader } from '../github/client.js'
import type { GitHubRateBuckets } from '../github/rateBudget.js'
import { type DiscoveryQueryFamily, discoverySearchFamilies } from '../github/searchFamilies.js'
import type { SizeRange } from '../github/sizeRanges.js'
import type { LogEvent } from '../logging.js'
import type { TelegramSummary } from '../notify/telegram.js'
import { TelegramNotificationError, type TelegramNotifier } from '../notify/telegram.js'
import { maintainPublishedArtifacts } from '../publish/artifactRetention.js'
import type { GitHubGit } from '../publish/githubGit.js'
import { PublicationError, prepareDraft, publishRun } from '../publish/publishRun.js'
import { ShutdownError } from '../shutdown.js'
import { inspectProgress } from '../storage/progress.js'
import { listPublishable } from '../storage/repositories.js'
import { getActiveRun, getRun, getSetting, listRunErrors, recordRunError, setSetting } from '../storage/runs.js'

export class ActiveRunError extends Error {
  readonly category = 'active_run'

  constructor() {
    super('Publication refused: active_run')
    this.name = 'ActiveRunError'
  }
}

export type Notifier = Pick<TelegramNotifier, 'notifyStart' | 'notifyFailure' | 'notifyDryRun' | 'notifySuccess'>
export type ExecuteOptions = {
  now?: () => Date
  signal?: AbortSignal
  notifier?: Notifier
  log?: (event: LogEvent) => void
}
export type CrawlOptions = ExecuteOptions & {
  ranges?: readonly SizeRange[]
  dryRun: boolean
  repositorySearchEnabled?: boolean
  repositorySearchMaxRequests?: number
  reconcileExpiredGaps?: boolean
  enrichmentMaxPendingCandidates?: number
  readyRefreshMaxCandidates?: number
  started?: boolean
  git?: GitHubGit
  rateBuckets?: () => GitHubRateBuckets
}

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

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isEnrichment(value: unknown): value is EnrichmentCounts {
  return (
    record(value) &&
    ['updated', 'unchangedOnError', 'newReady', 'newIncomplete', 'deleted404', 'deletedBlankUrl', 'conclusive', 'warnings'].every(
      (field) => Number.isSafeInteger(value[field]) && typeof value[field] === 'number' && value[field] >= 0,
    ) &&
    optionalNonnegative(value.knownInvalidSkipped)
  )
}

function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function nullableNonnegative(value: unknown): boolean {
  return value === null || nonnegative(value)
}

function optionalNonnegative(value: unknown): boolean {
  return value === undefined || nonnegative(value)
}

const retryReasons = new Set([
  'network',
  'body_read',
  'server_5xx',
  'primary_rate_limit',
  'secondary_rate_limit',
  'invalid_json',
  'invalid_manifest',
  'parser_internal',
  'invalid_response',
  'http_error',
  'unexpected_304',
  'graphql_timeout',
  'graphql_invalid_response',
])

function validRetryMetrics(value: Record<string, unknown>): boolean {
  if (!optionalNonnegative(value.retries) || !optionalNonnegative(value.retryWaitMs)) return false
  if (value.retryReasons === undefined) return true
  if (!record(value.retryReasons)) return false
  return Object.entries(value.retryReasons).every(([reason, count]) => retryReasons.has(reason) && nonnegative(count))
}

function validGraphQLRate(value: unknown): boolean {
  if (!record(value)) return false
  const countersValid = ['requests', 'waitMs', 'totalCost'].every((field) => nonnegative(value[field]))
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
    nonnegative(value.requests) &&
    nonnegative(value.waitMs) &&
    nullableNonnegative(value.lastRemaining) &&
    validRetryMetrics(value)
  )
}

function validRateBuckets(value: unknown): boolean {
  if (!record(value)) return false
  if (!['code_search', 'core'].every((bucket) => validRateBucket(value[bucket]))) return false
  if (Object.hasOwn(value, 'repo_search') && !validRateBucket(value.repo_search)) return false
  return !Object.hasOwn(value, 'graphql') || validGraphQLRate(value.graphql)
}

const discoveryWarningCategories = ['saturated', 'page-limit', 'incomplete-results', 'temporary-error', 'invalid-url', 'short-page']

function isDiscoveryQueryFamily(value: unknown): value is DiscoveryQueryFamily {
  return discoverySearchFamilies.some(({ queryFamily }) => queryFamily === value)
}

function validDiscoveryTotals(value: Record<string, unknown>): boolean {
  return (
    nonnegative(value.newUrls) &&
    nonnegative(value.existingUrls) &&
    nonnegative(value.successfulRanges) &&
    nonnegative(value.warningCount) &&
    Array.isArray(value.warnings) &&
    value.warnings.length === value.warningCount
  )
}

function validDiscoveryWarning(warning: unknown): warning is Record<string, unknown> {
  return (
    record(warning) &&
    Array.isArray(warning.range) &&
    warning.range.length === 2 &&
    warning.range.every(nonnegative) &&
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
    if (!record(family) || !nonnegative(family.successfulRanges) || !nonnegative(family.warningCount)) return false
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
    !nonnegative(value.uniqueCandidates) ||
    !nonnegative(value.uniqueCatalogAdditions) ||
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
      ].every((field) => nonnegative(entry[field])) &&
      Array.isArray(entry.warnings) &&
      entry.warnings.every((warning) => typeof warning === 'string' && /^[a-z][a-z_-]{0,63}$/.test(warning)) &&
      nonnegative(entry.acceptedMarketplaces) &&
      nonnegative(entry.rejectedCandidates) &&
      nonnegative(entry.pendingCandidates) &&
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

function storedReport(db: Database, runId: string): Partial<RunReport> | null {
  const raw = getSetting(db, `run_report_${runId}`)
  if (raw === null) return null
  const value: unknown = JSON.parse(raw)
  if (isEnrichment(value)) return { enrichment: value }
  if (
    !record(value) ||
    !isEnrichment(value.enrichment) ||
    !record(value.errorCategories) ||
    !isDiscovery(value.discovery) ||
    !nonnegative(value.warningCount)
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
  if (value.durationMs !== undefined && !nonnegative(value.durationMs)) throw new Error('Invalid stored crawl duration')
  if (
    value.healthCheck !== undefined &&
    (!record(value.healthCheck) ||
      !['checked', 'deleted', 'renamed', 'warnings'].every((key) => nonnegative((value.healthCheck as Record<string, unknown>)[key])))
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

function category(error: unknown): string {
  if (error instanceof CrawlError || error instanceof PublicationError || error instanceof ActiveRunError) return error.category
  return 'execution_error'
}

function errorCategories(
  errors: ReturnType<typeof listRunErrors>,
  counts: CrawlSummary | undefined,
  saved: Partial<RunReport> | null,
): Record<string, number> {
  const categories = counts?.errorCategories ?? saved?.errorCategories ?? {}
  if (counts || saved?.errorCategories) return categories
  for (const error of errors) categories[error.error_type] = (categories[error.error_type] ?? 0) + 1
  return categories
}

function problematicRanges(errors: ReturnType<typeof listRunErrors>): string[] {
  return [
    ...new Set(
      errors
        .filter((error) => error.phase === 'search' && error.range_start !== null && error.range_end !== null)
        .map((error) => `${error.query_family ? `${error.query_family} ` : ''}size:${error.range_start}..${error.range_end}`),
    ),
  ]
}

function telegramProgress(db: Database, runId: string, includeProgress: boolean): TelegramSummary['progress'] {
  if (!includeProgress) return undefined
  const progress = inspectProgress(db)
  if (progress.run?.runId !== runId) return undefined
  return {
    repositories: {
      total: progress.repositories.total,
      publishable: progress.repositories.publishable,
      incomplete: progress.repositories.incomplete,
      invalidIdentity: progress.repositories.invalidIdentity,
      invalidMetrics: progress.repositories.invalidMetrics,
      missingMarketplace: progress.repositories.missingMarketplace,
      updatedThisRun: progress.repositories.updatedThisRun,
      pendingThisRun: progress.repositories.pendingThisRun,
    },
    publication: progress.publication,
  }
}

function progressSnapshot(db: Database, runId: string, log: (event: LogEvent) => void): TelegramSummary['progress'] {
  try {
    return telegramProgress(db, runId, true)
  } catch {
    log({ level: 'error', phase: 'notify', category: 'progress_snapshot_failed', runId })
    return undefined
  }
}

function deletedCount(enrichment: EnrichmentCounts | undefined, health: CrawlSummary['healthCheck'] | undefined): number {
  return (enrichment?.deleted404 ?? 0) + (enrichment?.deletedBlankUrl ?? 0) + (health?.deleted ?? 0)
}

function summary(
  db: Database,
  runId: string,
  counts?: CrawlSummary,
  buckets?: GitHubRateBuckets,
  progress?: TelegramSummary['progress'],
): TelegramSummary {
  const errors = listRunErrors(db, runId)
  const run = getRun(db, runId)
  const saved = storedReport(db, runId)
  const report = counts?.enrichment ?? saved?.enrichment
  const health = counts?.healthCheck ?? saved?.healthCheck
  const categories = errorCategories(errors, counts, saved)
  const rateBuckets = buckets ?? saved?.rateBuckets
  return {
    runId,
    catalogSize: run?.draft_size ?? listPublishable(db).length,
    newCount: report?.newReady ?? 0,
    deletedCount: deletedCount(report, health),
    skippedCount: (report?.unchangedOnError ?? 0) + (report?.newIncomplete ?? 0),
    ...(report ? { enrichment: report } : {}),
    ...(health ? { healthCheck: health } : {}),
    ...(counts || saved || Object.keys(categories).length ? { errorCategories: categories } : {}),
    ...(rateBuckets === undefined ? {} : { rateBuckets }),
    ...(saved?.durationMs === undefined ? {} : { durationMs: saved.durationMs }),
    ...(progress ? { progress } : {}),
    problematicRanges: problematicRanges(errors),
  }
}

function logDelivery(db: Database, runId: string, now: () => Date, log: (event: LogEvent) => void, error: unknown): void {
  if (error instanceof ShutdownError) return
  const failure = error instanceof TelegramNotificationError ? error.category : 'delivery_failed'
  log({ level: 'error', phase: 'notify', category: failure, runId })
  if (!getRun(db, runId)) return
  try {
    recordRunError(db, { run_id: runId, phase: 'notify', error_type: failure, retry_count: 0, occurred_at: now().toISOString() })
  } catch {
    log({ level: 'error', phase: 'notify', category: 'record_error_failed', runId })
  }
}

async function notifyFailure(
  db: Database,
  runId: string,
  reason: string,
  notifier: Notifier | undefined,
  now: () => Date,
  log: (event: LogEvent) => void,
  counts?: CrawlSummary,
  buckets?: GitHubRateBuckets,
): Promise<void> {
  log({ level: 'error', phase: 'execute', category: reason, runId })
  if (!notifier) return
  try {
    const progress = progressSnapshot(db, runId, log)
    await notifier.notifyFailure({ ...summary(db, runId, counts, buckets, progress), reason })
  } catch (error) {
    logDelivery(db, runId, now, log, error)
  }
}

function guardGit(db: Database, git: GitHubGit, onBlocked: () => void, signal?: AbortSignal): GitHubGit {
  const uploadReleaseAsset = git.uploadReleaseAsset
  const check = () => {
    if (signal?.aborted) throw new PublicationError('terminated')
    if (getActiveRun(db)) {
      onBlocked()
      throw new ActiveRunError()
    }
  }
  return {
    getBranchHead: () => {
      check()
      return git.getBranchHead()
    },
    createTree: (baseTreeSha, files) => {
      check()
      return git.createTree(baseTreeSha, files)
    },
    createCommit: (treeSha, parentSha, message) => {
      check()
      return git.createCommit(treeSha, parentSha, message)
    },
    updateBranch: (sha) => {
      check()
      return git.updateBranch(sha)
    },
    isCommitReachable: (sha) => {
      check()
      return git.isCommitReachable(sha)
    },
    ...(uploadReleaseAsset === undefined
      ? {}
      : {
          uploadReleaseAsset: (tagName: string, assetName: string, filePath: string) => {
            check()
            return uploadReleaseAsset.call(git, tagName, assetName, filePath)
          },
        }),
  }
}

function recordPublishFailure(db: Database, runId: string, reason: string, now: () => Date, log: (event: LogEvent) => void): void {
  if (!getRun(db, runId)) return
  try {
    recordRunError(db, { run_id: runId, phase: 'publish', error_type: reason, retry_count: 0, occurred_at: now().toISOString() })
  } catch {
    log({ level: 'error', phase: 'publish', category: 'record_error_failed', runId })
  }
}

async function notifyPublishSuccess(
  db: Database,
  runId: string,
  sha: string,
  progress: TelegramSummary['progress'],
  notifier: Notifier | undefined,
  now: () => Date,
  log: (event: LogEvent) => void,
): Promise<void> {
  if (!notifier) return
  try {
    await notifier.notifySuccess({
      ...summary(db, runId),
      ...(progress ? { progress } : {}),
      confirmedGitSha: sha,
    })
  } catch (error) {
    logDelivery(db, runId, now, log, error)
  }
}

export async function executePublish(
  db: Database,
  git: GitHubGit,
  runId: string,
  options: ExecuteOptions & { writeEnabled: true; recover?: boolean },
): Promise<{ status: 'published'; runId: string; sha: string; report?: Partial<RunReport> }> {
  const now = options.now ?? (() => new Date())
  const log = options.log ?? ((event: LogEvent) => console.error(JSON.stringify(event)))
  let sha: string
  let blocked = false
  const report = storedReport(db, runId)
  const notificationProgress = options.notifier ? progressSnapshot(db, runId, log) : undefined
  try {
    if (getActiveRun(db)) throw new ActiveRunError()
    sha = await publishRun(
      db,
      guardGit(
        db,
        git,
        () => {
          blocked = true
        },
        options.signal,
      ),
      runId,
      {
        writeEnabled: options.writeEnabled,
        ...(options.recover === undefined ? {} : { recover: options.recover }),
        now,
      },
    )
  } catch (error) {
    const failure = blocked ? new ActiveRunError() : error
    const reason = category(failure)
    if (failure instanceof PublicationError && failure.diagnostic) {
      log({ level: 'error', phase: 'publish', category: reason, runId, diagnostic: failure.diagnostic })
    }
    recordPublishFailure(db, runId, reason, now, log)
    await notifyFailure(db, runId, reason, options.notifier, now, log)
    throw failure
  }
  maintainPublishedArtifacts(db, log)
  await notifyPublishSuccess(db, runId, sha, notificationProgress, options.notifier, now, log)
  return { status: 'published', runId, sha, ...(report ? { report } : {}) }
}

async function notifyCrawlStart(db: Database, runId: string, notifier: Notifier | undefined): Promise<unknown> {
  if (!notifier) return undefined
  try {
    await notifier.notifyStart(summary(db, runId))
    return undefined
  } catch (error) {
    return error
  }
}

async function crawlAndPrepare(
  db: Database,
  reader: GitHubReader,
  runId: string,
  options: CrawlOptions,
  now: () => Date,
  onCrawlComplete: (counts: CrawlSummary) => void,
  onPhase: (phase: 'discovery' | 'enrichment') => void,
): Promise<{ counts: CrawlSummary; size: number; report: RunReport }> {
  const crawlStartedAt = performance.now()
  const counts = await runCrawl(db, reader, runId, {
    ...(options.ranges === undefined ? {} : { ranges: options.ranges }),
    now,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.started === undefined ? {} : { started: options.started }),
    ...(options.repositorySearchEnabled === undefined ? {} : { repositorySearchEnabled: options.repositorySearchEnabled }),
    ...(options.repositorySearchMaxRequests === undefined ? {} : { repositorySearchMaxRequests: options.repositorySearchMaxRequests }),
    ...(options.reconcileExpiredGaps === undefined ? {} : { reconcileExpiredGaps: options.reconcileExpiredGaps }),
    ...(options.enrichmentMaxPendingCandidates === undefined
      ? {}
      : { enrichmentMaxPendingCandidates: options.enrichmentMaxPendingCandidates }),
    ...(options.readyRefreshMaxCandidates === undefined ? {} : { readyRefreshMaxCandidates: options.readyRefreshMaxCandidates }),
    ...(options.log === undefined ? {} : { log: options.log }),
    onPhase,
  })
  onCrawlComplete(counts)
  if (!options.dryRun && options.git && options.log) maintainPublishedArtifacts(db, options.log)
  const size = prepareDraft(db, runId, now()).size
  const report: RunReport = {
    discovery: counts.discovery,
    enrichment: counts.enrichment,
    healthCheck: counts.healthCheck,
    warningCount: counts.warningCount,
    errorCategories: counts.errorCategories,
    ...(options.rateBuckets ? { rateBuckets: options.rateBuckets() } : {}),
    durationMs: Math.round(performance.now() - crawlStartedAt),
  }
  setSetting(db, `run_report_${runId}`, JSON.stringify(report))
  return { counts, size, report }
}

async function handleCrawlFailure(
  db: Database,
  runId: string,
  error: unknown,
  counts: CrawlSummary | undefined,
  options: CrawlOptions,
  now: () => Date,
  log: (event: LogEvent) => void,
): Promise<void> {
  if (counts && getRun(db, runId)) {
    try {
      recordRunError(db, {
        run_id: runId,
        phase: 'publish',
        error_type: category(error),
        retry_count: 0,
        occurred_at: now().toISOString(),
      })
    } catch {
      log({ level: 'error', phase: 'publish', category: 'record_error_failed', runId })
    }
  }
  await notifyFailure(db, runId, category(error), options.notifier, now, log, counts, options.rateBuckets?.())
}

async function notifyDryRun(
  db: Database,
  runId: string,
  counts: CrawlSummary,
  options: CrawlOptions,
  now: () => Date,
  log: (event: LogEvent) => void,
): Promise<void> {
  if (!options.notifier) return
  try {
    const progress = progressSnapshot(db, runId, log)
    await options.notifier.notifyDryRun(summary(db, runId, counts, options.rateBuckets?.(), progress))
  } catch (error) {
    logDelivery(db, runId, now, log, error)
  }
}

type CrawlExecutionPhase = 'startup' | 'discovery' | 'enrichment' | 'finalize'
type ProgressSample = { at: number; processed: number }

function logDiscoveryProgress(
  log: (event: LogEvent) => void,
  snapshot: ReturnType<typeof inspectProgress>,
  buckets: GitHubRateBuckets | undefined,
  runId: string,
  elapsedMs: number,
  discoveryStartTotal: number | null,
): void {
  const newRepositories = discoveryStartTotal === null ? null : Math.max(0, snapshot.repositories.total - discoveryStartTotal)
  const codeSearchRequests = buckets?.code_search.requests ?? null
  const repositorySearchRequests = buckets?.repo_search?.requests ?? null
  log({
    level: 'info',
    event: 'crawl.progress',
    phase: 'discovery',
    category: 'progress_snapshot',
    runId,
    message: `Discovery progress: ${codeSearchRequests ?? 'unknown'} Code Search requests, ${newRepositories ?? 'unknown'} new repositories`,
    elapsedMs,
    totalRepositories: snapshot.repositories.total,
    newRepositories,
    publishableRepositories: snapshot.repositories.publishable,
    incompleteRepositories: snapshot.repositories.incomplete,
    missingMarketplace: snapshot.repositories.missingMarketplace,
    errorCount: snapshot.errors?.count ?? 0,
    ...(codeSearchRequests === null ? {} : { codeSearchRequests }),
    ...(repositorySearchRequests === null ? {} : { repositorySearchRequests }),
    ...(buckets ? { rateBuckets: buckets } : {}),
  })
}

function logEnrichmentProgress(
  log: (event: LogEvent) => void,
  snapshot: ReturnType<typeof inspectProgress>,
  buckets: GitHubRateBuckets | undefined,
  runId: string,
  elapsedMs: number,
  samples: ProgressSample[],
  sampledAt: number,
): void {
  const processed = snapshot.run?.phaseProcessed ?? 0
  const total = snapshot.run?.phaseTotal ?? snapshot.repositories.total
  const pending = Math.max(0, total - processed)
  samples.push({ at: sampledAt, processed })
  while (samples.length > 4) samples.shift()
  const first = samples[0]
  const last = samples[samples.length - 1]
  const elapsedMinutes = first && last ? (last.at - first.at) / 60_000 : 0
  const processedRate = elapsedMinutes > 0 && first && last ? (last.processed - first.processed) / elapsedMinutes : 0
  const progressPercent = snapshot.run?.phasePercent ?? null
  log({
    level: 'info',
    event: 'crawl.progress',
    phase: 'enrichment',
    category: 'progress_snapshot',
    runId,
    message: `Enrichment progress: ${processed}/${total} processed, ${pending} pending`,
    elapsedMs,
    totalRepositories: total,
    processedRepositories: processed,
    updatedRepositories: snapshot.repositories.updatedThisRun,
    pendingRepositories: pending,
    progressPercent,
    publishableRepositories: snapshot.repositories.publishable,
    incompleteRepositories: snapshot.repositories.incomplete,
    missingMarketplace: snapshot.repositories.missingMarketplace,
    errorCount: snapshot.errors?.count ?? 0,
    ...(buckets ? { rateBuckets: buckets } : {}),
    ...(processedRate > 0 ? { etaMinutes: Math.ceil(pending / processedRate) } : {}),
  })
}

function logGenericProgress(
  log: (event: LogEvent) => void,
  snapshot: ReturnType<typeof inspectProgress>,
  buckets: GitHubRateBuckets | undefined,
  phase: CrawlExecutionPhase,
  runId: string,
  elapsedMs: number,
): void {
  log({
    level: 'info',
    event: 'crawl.progress',
    phase,
    category: 'progress_snapshot',
    runId,
    message: `Crawl progress: ${phase}`,
    elapsedMs,
    totalRepositories: snapshot.repositories.total,
    publishableRepositories: snapshot.repositories.publishable,
    incompleteRepositories: snapshot.repositories.incomplete,
    errorCount: snapshot.errors?.count ?? 0,
    ...(buckets ? { rateBuckets: buckets } : {}),
  })
}

function emitProgressSnapshot(
  db: Database,
  runId: string,
  phase: CrawlExecutionPhase,
  startedAt: Date,
  now: () => Date,
  log: (event: LogEvent) => void,
  rateBuckets: (() => GitHubRateBuckets) | undefined,
  discoveryStartTotal: number | null,
  samples: ProgressSample[],
): void {
  try {
    const snapshot = inspectProgress(db)
    if (snapshot.run?.runId !== runId) {
      log({
        level: 'warn',
        event: 'crawl.progress_unavailable',
        phase,
        category: 'progress_snapshot_mismatch',
        runId,
        message: 'Progress snapshot belongs to a different crawl run',
      })
      return
    }
    const buckets = rateBuckets?.()
    const sampledAt = now().getTime()
    const elapsedMs = Math.max(0, sampledAt - startedAt.getTime())
    if (phase === 'discovery') {
      logDiscoveryProgress(log, snapshot, buckets, runId, elapsedMs, discoveryStartTotal)
      return
    }
    if (phase === 'enrichment') {
      logEnrichmentProgress(log, snapshot, buckets, runId, elapsedMs, samples, sampledAt)
      return
    }
    logGenericProgress(log, snapshot, buckets, phase, runId, elapsedMs)
  } catch {
    log({
      level: 'warn',
      event: 'crawl.progress_unavailable',
      phase,
      category: 'progress_snapshot_failed',
      runId,
      message: 'Could not read crawl progress snapshot',
    })
  }
}

export async function executeCrawl(
  db: Database,
  reader: GitHubReader,
  runId: string,
  options: CrawlOptions,
): Promise<
  | { status: 'draft'; runId: string; size: number; report: RunReport }
  | { status: 'published'; runId: string; sha: string; report: RunReport }
> {
  const now = options.now ?? (() => new Date())
  const log = options.log ?? ((event: LogEvent) => console.log(JSON.stringify(event)))
  const startedAt = now()
  let phase: CrawlExecutionPhase = 'startup'
  let discoveryStartTotal: number | null = null
  const samples: ProgressSample[] = []
  const emitProgress = () => emitProgressSnapshot(db, runId, phase, startedAt, now, log, options.rateBuckets, discoveryStartTotal, samples)
  log({ level: 'info', event: 'crawl.started', phase, category: 'started', runId, message: 'Crawl started' })
  const progressTimer = setInterval(emitProgress, 5 * 60_000)
  progressTimer.unref()
  try {
    const startError = await notifyCrawlStart(db, runId, options.notifier)
    let counts: CrawlSummary | undefined
    let startRecorded = false
    let prepared: { counts: CrawlSummary; size: number; report: RunReport }
    try {
      prepared = await crawlAndPrepare(
        db,
        reader,
        runId,
        { ...options, log },
        now,
        (completedCounts) => {
          counts = completedCounts
          if (startError) {
            logDelivery(db, runId, now, log, startError)
            startRecorded = true
          }
        },
        (nextPhase) => {
          phase = nextPhase
          samples.length = 0
          if (nextPhase === 'discovery') {
            try {
              discoveryStartTotal = inspectProgress(db).repositories.total
            } catch {
              discoveryStartTotal = null
            }
          }
          log({
            level: 'info',
            event: 'crawl.phase_started',
            phase,
            category: 'phase_started',
            runId,
            message: `Started ${phase} phase`,
          })
        },
      )
      counts = prepared.counts
    } catch (error) {
      if (startError && !startRecorded) logDelivery(db, runId, now, log, startError)
      const failureCategory = category(error)
      log({
        level: 'error',
        event: 'crawl.failed',
        phase,
        category: failureCategory,
        runId,
        message: `Crawl failed during ${phase}: ${failureCategory}`,
        ...(error instanceof PublicationError && error.diagnostic ? { diagnostic: error.diagnostic } : {}),
        ...(error instanceof PublicationError && error.validation ? { validation: error.validation } : {}),
      })
      await handleCrawlFailure(db, runId, error, counts, options, now, log)
      throw error
    }
    phase = 'finalize'
    log({
      level: 'info',
      event: 'crawl.completed',
      phase,
      category: 'completed',
      runId,
      message: `Crawl completed with ${prepared.size} repositories and ${prepared.report.warningCount} warnings`,
      size: prepared.size,
      report: prepared.report,
    })
    if (options.signal?.aborted) throw new PublicationError('terminated')
    if (options.dryRun) {
      await notifyDryRun(db, runId, prepared.counts, options, now, log)
      return { status: 'draft', runId, size: prepared.size, report: prepared.report }
    }
    if (!options.git) {
      await notifyFailure(db, runId, 'write_disabled', options.notifier, now, log, prepared.counts)
      throw new PublicationError('write_disabled')
    }
    const published = await executePublish(db, options.git, runId, {
      now,
      ...(options.notifier === undefined ? {} : { notifier: options.notifier }),
      log,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      writeEnabled: true,
    })
    return { status: 'published', runId, sha: published.sha, report: prepared.report }
  } finally {
    clearInterval(progressTimer)
  }
}
