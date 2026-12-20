import type { GitHubRateBuckets, RateLog } from '../github/rateBudget.js'

export type RateTracker = {
  buckets: GitHubRateBuckets
  log: RateLog
  observed: () => boolean
  checkpoint: () => void
}

type GraphQLRateBucket = NonNullable<GitHubRateBuckets['graphql']>
type RateBuckets = GitHubRateBuckets & { graphql: GraphQLRateBucket }

const CHECKPOINT_INTERVAL = 100

function updateGraphQLRateBucket(bucket: GraphQLRateBucket, event: Parameters<RateLog>[0]): void {
  if (event.cost !== undefined) {
    bucket.totalCost += event.cost
    bucket.lastCost = event.cost
  }
  if (event.limit !== undefined) bucket.lastLimit = event.limit
  if (event.used !== undefined) bucket.lastUsed = event.used
  if (event.resetAt !== undefined) bucket.resetAt = event.resetAt
  if (event.latencyMs !== undefined) {
    bucket.totalLatencyMs = (bucket.totalLatencyMs ?? 0) + event.latencyMs
    bucket.latencySamples = (bucket.latencySamples ?? 0) + 1
    bucket.lastLatencyMs = event.latencyMs
  }
}

export function rateTracker(checkpoint?: (buckets: GitHubRateBuckets) => void): RateTracker {
  const buckets: RateBuckets = {
    code_search: { requests: 0, waitMs: 0, lastRemaining: null },
    core: { requests: 0, waitMs: 0, lastRemaining: null },
    graphql: {
      requests: 0,
      waitMs: 0,
      lastRemaining: null,
      totalCost: 0,
      lastCost: null,
      lastLimit: null,
      lastUsed: null,
      resetAt: null,
      totalLatencyMs: 0,
      latencySamples: 0,
      lastLatencyMs: null,
    },
  }
  let hasObserved = false
  let requestsSinceCheckpoint = 0
  const persist = (force = false) => {
    if (!checkpoint || (!force && requestsSinceCheckpoint < CHECKPOINT_INTERVAL)) return
    checkpoint(buckets)
    requestsSinceCheckpoint = 0
  }
  const rateLog: RateLog = (event) => {
    hasObserved = true
    let bucket: NonNullable<GitHubRateBuckets['repo_search']>
    if (event.bucket === 'graphql') {
      bucket = buckets.graphql
    } else if (event.bucket === 'repo_search') {
      const repoSearch = buckets.repo_search ?? { requests: 0, waitMs: 0, lastRemaining: null }
      buckets.repo_search = repoSearch
      bucket = repoSearch
    } else {
      bucket = buckets[event.bucket]
    }
    if (event.request) {
      bucket.requests++
      requestsSinceCheckpoint++
    }
    if (event.waitMs !== undefined) bucket.waitMs += event.waitMs
    if (event.remaining !== undefined) bucket.lastRemaining = event.remaining
    if (event.retryReason) {
      bucket.retries = (bucket.retries ?? 0) + 1
      bucket.retryWaitMs = (bucket.retryWaitMs ?? 0) + (event.retryWaitMs ?? 0)
      let reasons = bucket.retryReasons
      if (!reasons) {
        reasons = {}
        bucket.retryReasons = reasons
      }
      reasons[event.retryReason] = (reasons[event.retryReason] ?? 0) + 1
    }
    if (event.bucket === 'graphql') updateGraphQLRateBucket(buckets.graphql, event)
    persist(event.retryReason !== undefined)
  }
  return { buckets, log: rateLog, observed: () => hasObserved, checkpoint: () => checkpoint?.(buckets) }
}
