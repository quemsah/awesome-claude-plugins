import { sleepWithShutdown, throwIfShutdown } from '../shutdown.js'

export const CODE_SEARCH_MIN_SPACING_MS = 6_200
export const CODE_SEARCH_MAX_SPACING_MS = 20_000
export const CODE_SEARCH_ADAPTIVE_START_MS = 10_000
export type CodeSearchPacing = { mode: 'fixed' | 'adaptive'; spacingMs: number }

export type RateResource = 'code_search' | 'repo_search' | 'core' | 'graphql'

export const GITHUB_RETRY_REASONS = [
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
] as const

export type GitHubRetryReason = (typeof GITHUB_RETRY_REASONS)[number]

export type Clock = {
  now: () => number
  sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>
}

export type RateLog = (event: {
  bucket: RateResource
  request?: true
  remaining?: number
  waitMs?: number
  cost?: number
  limit?: number
  used?: number
  resetAt?: string
  latencyMs?: number
  retryReason?: GitHubRetryReason
  retryWaitMs?: number
  codeSearchSpacingMs?: number
  codeSearchPage?: 'complete' | 'incomplete'
  codeSearchSecondary?: true
  codeSearchPrimary?: true
  codeSearchLimitStatus?: 403 | 429
  codeSearchBlockedWaitMs?: number
  codeSearchPacingWaitMs?: number
}) => void
export type RetryReasonCounts = Partial<Record<GitHubRetryReason, number>>
type RateBucketSummary = {
  requests: number
  waitMs: number
  lastRemaining: number | null
  retries?: number
  retryWaitMs?: number
  retryReasons?: RetryReasonCounts
}
export type GitHubRateBuckets = {
  code_search: RateBucketSummary & {
    lastSpacingMs?: number
    successfulPages?: number
    incompletePages?: number
    secondaryResponses?: number
    primaryResponses?: number
    http403?: number
    http429?: number
    blockedWaitMs?: number
    pacingWaitMs?: number
  }
  repo_search?: RateBucketSummary
  core: RateBucketSummary
  graphql?: RateBucketSummary & {
    totalCost: number
    lastCost: number | null
    lastLimit: number | null
    lastUsed: number | null
    resetAt: string | null
    totalLatencyMs?: number
    latencySamples?: number
    lastLatencyMs?: number | null
  }
}
export type GraphQLRateObservation = { cost: number; remaining: number; resetAt: string; limit: number; used: number; latencyMs?: number }

const rules: Record<RateResource, { limit: number; windowMs: number; spacingMs: number }> = {
  repo_search: { limit: 30, windowMs: 60_000, spacingMs: 2_000 },
  code_search: { limit: 10, windowMs: 60_000, spacingMs: CODE_SEARCH_MIN_SPACING_MS },
  core: { limit: 5_000, windowMs: 3_600_000, spacingMs: 750 },
  graphql: { limit: 5_000, windowMs: 3_600_000, spacingMs: 750 },
}

export const systemClock: Clock = {
  now: Date.now,
  sleep: sleepWithShutdown,
}

function integerHeader(headers: Headers | undefined, name: string): number | undefined {
  const value = headers?.get(name)
  return value !== null && value !== undefined && /^\d+$/.test(value) ? Number(value) : undefined
}

function validDateTimestamp(value: number): number | undefined {
  return Number.isFinite(value) && Math.abs(value) <= 8_640_000_000_000_000 ? value : undefined
}

function resetHeaderTimestamp(headers: Headers | undefined): number | undefined {
  const reset = integerHeader(headers, 'x-ratelimit-reset')
  return reset === undefined ? undefined : validDateTimestamp(reset * 1_000)
}

export class RateBudget {
  private readonly sent: Record<RateResource, number[]> = { repo_search: [], code_search: [], core: [], graphql: [] }
  private readonly blockedUntil: Record<RateResource, number> = { repo_search: 0, code_search: 0, core: 0, graphql: 0 }
  private readonly lastSent: Record<RateResource, number | null> = { repo_search: null, code_search: null, core: null, graphql: null }
  private codeSearchPacing?: CodeSearchPacing
  private codeSearchSuccessStreak = 0
  private graphqlQuota: { limit: number; remaining: number; resetAt: number; lastCost: number } | null = null
  private readonly reservations: Record<RateResource, Promise<void>> = {
    repo_search: Promise.resolve(),
    code_search: Promise.resolve(),
    core: Promise.resolve(),
    graphql: Promise.resolve(),
  }

  constructor(
    private readonly clock: Clock = systemClock,
    private readonly log?: RateLog,
    private readonly pacingMs: Partial<Record<RateResource, number>> = {},
    codeSearchPacing?: CodeSearchPacing,
  ) {
    if (codeSearchPacing) this.setCodeSearchPacing(codeSearchPacing)
  }

  /** Change only the strategy, retaining reservations, primary quotas, and outstanding cooldowns. */
  setCodeSearchPacing(pacing: CodeSearchPacing): void {
    if (
      !['fixed', 'adaptive'].includes(pacing.mode) ||
      !Number.isInteger(pacing.spacingMs) ||
      pacing.spacingMs < CODE_SEARCH_MIN_SPACING_MS ||
      pacing.spacingMs > CODE_SEARCH_MAX_SPACING_MS
    )
      throw new RangeError('Invalid Code Search pacing')
    this.codeSearchPacing = { ...pacing }
    this.codeSearchSuccessStreak = 0
    this.log?.({ bucket: 'code_search', codeSearchSpacingMs: pacing.spacingMs })
  }

  codeSearchPage(incomplete: boolean): void {
    const pacing = this.codeSearchPacing
    if (pacing?.mode === 'adaptive') {
      if (incomplete) this.codeSearchSuccessStreak = 0
      else if (++this.codeSearchSuccessStreak >= 20) {
        pacing.spacingMs = Math.max(CODE_SEARCH_MIN_SPACING_MS, pacing.spacingMs - 500)
        this.codeSearchSuccessStreak = 0
      }
    }
    this.log?.({
      bucket: 'code_search',
      codeSearchPage: incomplete ? 'incomplete' : 'complete',
      codeSearchSpacingMs: pacing?.spacingMs ?? this.pacingMs.code_search ?? CODE_SEARCH_MIN_SPACING_MS,
    })
  }

  /** Secondary limits may be global to the credential. Never switch buckets to avoid them. */
  codeSearchLimited(secondary: boolean, delayMs: number, consecutive: number, status?: 403 | 429): void {
    this.codeSearchSuccessStreak = 0
    const pacing = this.codeSearchPacing
    if (secondary && pacing?.mode === 'adaptive') {
      pacing.spacingMs = Math.min(CODE_SEARCH_MAX_SPACING_MS, pacing.spacingMs + 1_500)
      delayMs = Math.max(delayMs, 60_000 * 2 ** (consecutive - 1))
    }
    if (secondary) {
      for (const resource of Object.keys(rules) as RateResource[]) this.defer(resource, delayMs)
    } else this.defer('code_search', delayMs)
    this.log?.({
      bucket: 'code_search',
      ...(secondary ? { codeSearchSecondary: true } : { codeSearchPrimary: true }),
      ...(status === undefined ? {} : { codeSearchLimitStatus: status }),
      codeSearchSpacingMs: pacing?.spacingMs ?? this.pacingMs.code_search ?? CODE_SEARCH_MIN_SPACING_MS,
    })
  }

  private spacing(bucket: RateResource): number {
    return (bucket === 'code_search' ? this.codeSearchPacing?.spacingMs : undefined) ?? this.pacingMs[bucket] ?? rules[bucket].spacingMs
  }

  private graphQLQuotaDeadline(bucket: RateResource, now: number): number {
    if (bucket !== 'graphql' || this.graphqlQuota === null) return now
    const reserve = Math.ceil(this.graphqlQuota.limit * 0.1)
    if (this.graphqlQuota.remaining - this.graphqlQuota.lastCost >= reserve) return now
    return this.graphqlQuota.resetAt + 1_000
  }

  acquire(bucket: RateResource, signal?: AbortSignal): Promise<void> {
    const reservation = this.reservations[bucket].then(async () => {
      throwIfShutdown(signal)
      const rule = rules[bucket]
      while (true) {
        throwIfShutdown(signal)
        const now = this.clock.now()
        const recent = this.sent[bucket]
        while (true) {
          const oldestSentAt = recent.at(0)
          if (oldestSentAt === undefined || oldestSentAt > now - rule.windowMs) break
          recent.shift()
        }
        const oldestSentAt = recent.at(0)

        const deadline = Math.max(
          this.blockedUntil[bucket],
          this.lastSent[bucket] === null ? now : this.lastSent[bucket] + this.spacing(bucket),
          recent.length >= rule.limit && oldestSentAt !== undefined ? oldestSentAt + rule.windowMs : now,
          this.graphQLQuotaDeadline(bucket, now),
        )
        if (deadline <= now) {
          recent.push(now)
          this.lastSent[bucket] = now
          throwIfShutdown(signal)
          this.log?.({ bucket, request: true })
          return
        }
        const waitMs = deadline - now
        if (bucket === 'code_search') {
          const blockedWait = Math.max(0, Math.min(waitMs, this.blockedUntil[bucket] - now))
          try {
            await this.clock.sleep(waitMs, signal)
          } finally {
            const elapsed = Math.max(0, Math.min(waitMs, this.clock.now() - now))
            const blocked = Math.min(elapsed, blockedWait)
            this.log?.({ bucket, waitMs: elapsed, codeSearchBlockedWaitMs: blocked, codeSearchPacingWaitMs: elapsed - blocked })
          }
        } else {
          this.log?.({ bucket, waitMs })
          await this.clock.sleep(waitMs, signal)
        }
      }
    })
    this.reservations[bucket] = reservation.catch(() => {})
    return reservation
  }

  private updateGraphQLQuota(headers: Headers, remaining: number): void {
    const resetAt = resetHeaderTimestamp(headers)
    this.graphqlQuota = {
      limit: integerHeader(headers, 'x-ratelimit-limit') ?? this.graphqlQuota?.limit ?? 5_000,
      remaining,
      resetAt: resetAt ?? this.graphqlQuota?.resetAt ?? this.clock.now() + rules.graphql.windowMs,
      lastCost: this.graphqlQuota?.lastCost ?? 1,
    }
  }

  observe(expected: RateResource, headers: Headers): void {
    const resource = headers.get('x-ratelimit-resource')
    const bucket: RateResource =
      expected === 'repo_search'
        ? expected
        : resource === 'core' || resource === 'code_search' || resource === 'graphql'
          ? resource
          : expected
    const remaining = integerHeader(headers, 'x-ratelimit-remaining')
    this.log?.({ bucket, ...(remaining === undefined ? {} : { remaining }) })

    if (bucket === 'graphql' && remaining !== undefined) this.updateGraphQLQuota(headers, remaining)
    if (remaining !== 0) return

    const resetAt = resetHeaderTimestamp(headers)
    const deadline = resetAt === undefined ? this.clock.now() + rules[bucket].windowMs : resetAt + 1_000
    this.blockedUntil[bucket] = Math.max(this.blockedUntil[bucket], deadline)
  }

  observeGraphQL(rateLimit: GraphQLRateObservation, headers?: Headers): void {
    const limit = integerHeader(headers, 'x-ratelimit-limit') ?? rateLimit.limit
    const remaining = integerHeader(headers, 'x-ratelimit-remaining') ?? rateLimit.remaining
    const used = integerHeader(headers, 'x-ratelimit-used') ?? rateLimit.used
    const headerResetAt = resetHeaderTimestamp(headers)
    const payloadResetAt = validDateTimestamp(Date.parse(rateLimit.resetAt))
    const resetAt = headerResetAt ?? payloadResetAt ?? this.graphqlQuota?.resetAt ?? this.clock.now() + rules.graphql.windowMs
    this.graphqlQuota = { limit, remaining, resetAt, lastCost: rateLimit.cost }
    this.log?.({
      bucket: 'graphql',
      cost: rateLimit.cost,
      limit,
      remaining,
      used,
      resetAt: new Date(this.graphqlQuota.resetAt).toISOString(),
      ...(rateLimit.latencyMs === undefined ? {} : { latencyMs: rateLimit.latencyMs }),
    })
    if (remaining === 0) {
      this.blockedUntil.graphql = Math.max(this.blockedUntil.graphql, this.graphqlQuota.resetAt + 1_000)
    }
  }

  defer(bucket: RateResource, durationMs: number): void {
    this.blockedUntil[bucket] = Math.max(this.blockedUntil[bucket], this.clock.now() + durationMs)
  }

  pendingGlobalWaitMs(bucket: RateResource): number {
    return Math.max(0, this.blockedUntil[bucket] - this.clock.now())
  }

  recordRetry(bucket: RateResource, retryReason: GitHubRetryReason, retryWaitMs: number): void {
    this.log?.({ bucket, retryReason, retryWaitMs })
  }
}
