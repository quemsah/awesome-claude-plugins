import { describe, expect, it } from 'bun:test'
import type { GitHubRateBuckets } from '../github/rateBudget.js'
import { rateTracker } from './rateTracker.js'

describe('rateTracker', () => {
  it('aggregates requests, waits, remaining quotas, retries and GraphQL metrics', () => {
    const tracker = rateTracker()
    expect(tracker.observed()).toBe(false)
    tracker.log({ bucket: 'code_search', request: true })
    tracker.log({ bucket: 'code_search', remaining: 9 })
    tracker.log({ bucket: 'repo_search', request: true })
    tracker.log({ bucket: 'repo_search', waitMs: 2_000, remaining: 29 })
    tracker.log({ bucket: 'repo_search', retryReason: 'primary_rate_limit', retryWaitMs: 5_000 })
    tracker.log({ bucket: 'core', request: true, waitMs: 750 })
    tracker.log({ bucket: 'core', retryReason: 'network', retryWaitMs: 1_000 })
    tracker.log({ bucket: 'core', retryReason: 'network', retryWaitMs: 500 })
    tracker.log({ bucket: 'graphql', request: true })
    tracker.log({
      bucket: 'graphql',
      cost: 3,
      limit: 5_000,
      used: 12,
      remaining: 4_988,
      resetAt: '2026-09-23T13:00:00Z',
      latencyMs: 87,
    })
    tracker.log({ bucket: 'graphql', cost: 1, latencyMs: 13 })

    expect(tracker.observed()).toBe(true)
    expect(tracker.buckets).toEqual({
      code_search: { requests: 1, waitMs: 0, lastRemaining: 9 },
      repo_search: {
        requests: 1,
        waitMs: 2_000,
        lastRemaining: 29,
        retries: 1,
        retryWaitMs: 5_000,
        retryReasons: { primary_rate_limit: 1 },
      },
      core: {
        requests: 1,
        waitMs: 750,
        lastRemaining: null,
        retries: 2,
        retryWaitMs: 1_500,
        retryReasons: { network: 2 },
      },
      graphql: {
        requests: 1,
        waitMs: 0,
        lastRemaining: 4_988,
        totalCost: 4,
        lastCost: 1,
        lastLimit: 5_000,
        lastUsed: 12,
        resetAt: '2026-09-23T13:00:00Z',
        totalLatencyMs: 100,
        latencySamples: 2,
        lastLatencyMs: 13,
      },
    })
  })

  it('records actual Code Search outcomes and disjoint wait components', () => {
    const tracker = rateTracker()
    tracker.log({ bucket: 'code_search', waitMs: 65_000, codeSearchBlockedWaitMs: 60_000, codeSearchPacingWaitMs: 5_000 })
    tracker.log({ bucket: 'code_search', retryReason: 'secondary_rate_limit', retryWaitMs: 60_000 })
    tracker.log({ bucket: 'code_search', codeSearchSecondary: true, codeSearchSpacingMs: 11_500 })
    tracker.log({ bucket: 'code_search', codeSearchPage: 'complete' })
    tracker.log({ bucket: 'code_search', codeSearchPage: 'incomplete' })
    expect(tracker.buckets.code_search).toMatchObject({
      waitMs: 65_000,
      retryWaitMs: 60_000,
      blockedWaitMs: 60_000,
      pacingWaitMs: 5_000,
      secondaryResponses: 1,
      lastSpacingMs: 11_500,
      successfulPages: 2,
      incompletePages: 1,
    })
  })

  it('checkpoints every 100 requests and immediately on retries', () => {
    const checkpoints: GitHubRateBuckets[] = []
    const tracker = rateTracker((buckets) => checkpoints.push(structuredClone(buckets)))

    for (let index = 0; index < 99; index++) tracker.log({ bucket: 'core', request: true })
    expect(checkpoints).toHaveLength(0)
    tracker.log({ bucket: 'core', request: true })
    expect(checkpoints).toHaveLength(1)
    expect(checkpoints[0]?.core.requests).toBe(100)

    tracker.log({ bucket: 'core', retryReason: 'server_5xx', retryWaitMs: 250 })
    expect(checkpoints).toHaveLength(2)
    expect(checkpoints[1]?.core).toMatchObject({
      requests: 100,
      retries: 1,
      retryWaitMs: 250,
      retryReasons: { server_5xx: 1 },
    })

    tracker.checkpoint()
    expect(checkpoints).toHaveLength(3)
  })

  it('supports running without a checkpoint callback', () => {
    const tracker = rateTracker()
    tracker.log({ bucket: 'core', request: true })
    expect(() => tracker.checkpoint()).not.toThrow()
    expect(tracker.buckets.core.requests).toBe(1)
  })
})
