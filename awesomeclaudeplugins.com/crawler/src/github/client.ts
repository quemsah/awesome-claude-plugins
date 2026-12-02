import type { components, operations } from '@octokit/openapi-types'
import { throwIfShutdown } from '../shutdown.js'
import { type Marketplace, MarketplaceFormatError, parseMarketplace } from './marketplace.js'
import { type Clock, type GitHubRetryReason, RateBudget, type RateLog, type RateResource, systemClock } from './rateBudget.js'
import { parseRepositoryUrl } from './repositoryUrl.js'
import { hasExpectedSkillManifestPath, skillSearchFamilies } from './skillSearchFamilies.js'
import { parseStandalonePlugin, StandalonePluginFormatError, type StandalonePluginManifest } from './standalonePlugin.js'

export type { Marketplace } from './marketplace.js'

type SearchCodeResponse = operations['search/code']['responses'][200]['content']['application/json']
type SearchCodeRepository = SearchCodeResponse['items'][number]['repository']

export type SearchPage = Pick<SearchCodeResponse, 'total_count' | 'incomplete_results'> & {
  items: Array<{
    path: SearchCodeResponse['items'][number]['path']
    repository: Pick<SearchCodeRepository, 'html_url' | 'description'> & {
      node_id?: SearchCodeRepository['node_id']
      private?: SearchCodeRepository['private']
    }
  }>
}

type RepositoryResponse = components['schemas']['full-repository']

export type GitHubRepo = Pick<
  RepositoryResponse,
  'html_url' | 'name' | 'description' | 'stargazers_count' | 'forks_count' | 'subscribers_count' | 'pushed_at'
> & {
  node_id?: string
  owner: Pick<RepositoryResponse['owner'], 'login' | 'html_url'>
  pushed_at: Extract<RepositoryResponse['pushed_at'], string>
  private?: RepositoryResponse['private']
  archived?: boolean
  license?: { spdx_id: string | null } | null
}

export type GitHubGraphQLRepo = GitHubRepo & {
  node_id: string
  marketplace_oid: string | null
  marketplace_byte_size?: number | null
  marketplace_is_binary?: boolean | null
}
export type RepositorySearchPage = {
  total_count: number
  incomplete_results: boolean
  items: Array<Pick<GitHubRepo, 'html_url' | 'description' | 'node_id' | 'private'> & { pushed_at?: string | null }>
}
export type GraphQLRateLimit = { cost: number; remaining: number; resetAt: string; limit: number; used: number }
type GraphQLResult<T> =
  | { kind: 'found'; data: Array<T | null>; rateLimit: GraphQLRateLimit }
  | {
      kind: 'temporary-error'
      status: number | null
      reason: string
      failureReason?: GitHubRetryReason
      retryable?: boolean
    }

export type GraphQLBatchResult = GraphQLResult<GitHubGraphQLRepo>

export type GitHubGraphQLMarketplaceBlob = {
  repository_node_id: string
  oid: string
  text: string | null
  byte_size: number
  is_binary: boolean | null
  is_truncated: boolean
}

export type GitHubGraphQLSkillManifest = {
  repository_node_id: string
  is_private: boolean
  repository_url: string
  commit_oid: string | null
  blob: {
    oid: string
    byte_size: number
    is_binary: boolean | null
  } | null
}

export type GitHubGraphQLSkillManifestText = {
  repository_node_id: string
  is_private: boolean
  blob: {
    oid: string
    text: string | null
    byte_size: number
    is_binary: boolean | null
    is_truncated: boolean
  } | null
}

export type GraphQLMarketplaceBlobBatchResult = GraphQLResult<GitHubGraphQLMarketplaceBlob>
export type GraphQLSkillManifestResult = GraphQLResult<GitHubGraphQLSkillManifest>
export type GraphQLSkillManifestTextResult = GraphQLResult<GitHubGraphQLSkillManifestText>

export type RepoResult<T> =
  | { kind: 'found'; data: T; etag?: string }
  | { kind: 'not-found'; retryCount?: number }
  | { kind: 'not-modified'; etag?: string; retryCount?: number }
  | {
      kind: 'repository-blocked'
      status: number
      reason: string
      blockReason?: string
      blockedAt?: string
      retryCount: number
    }
  | {
      kind: 'invalid-content'
      failure: 'invalid-json' | 'invalid-manifest'
      status: number
      reason: string
      retryCount: number
      failureReason?: GitHubRetryReason
      retryable?: boolean
    }
  | {
      kind: 'temporary-error'
      status: number | null
      reason: string
      retryCount: number
      failureReason?: GitHubRetryReason
      retryable?: boolean
      retryAt?: number
    }

export type ConditionalRepoResult<T> = RepoResult<T> | { kind: 'not-modified'; retryCount: number }

type ResponseAction<T> = { kind: 'retry'; secondaryCount: number } | { kind: 'result'; result: RepoResult<T> }
type GraphQLAction<T> = { kind: 'retry'; secondaryCount: number } | { kind: 'result'; result: GraphQLResult<T> }
type GraphQLRequestAction<T> =
  | { kind: 'response'; response: Response; requestStartedAt: number }
  | { kind: 'retry' }
  | { kind: 'result'; result: GraphQLResult<T> }

export type GitHubRequestOptions = { maxAttempts?: number; sort?: 'updated' }

export interface GitHubReader {
  getPluginManifest(
    owner: string,
    repo: string,
    etag?: string,
    options?: GitHubRequestOptions,
  ): Promise<RepoResult<StandalonePluginManifest>>
  checkRepository?(owner: string, repo: string, options?: { signal?: AbortSignal }): Promise<RepoResult<{ html_url: string }>>
  searchRepositories(query: string, page: number, options?: GitHubRequestOptions): Promise<RepositorySearchPage>
  searchCode(query: string, page: number, options?: GitHubRequestOptions): Promise<SearchPage>
  isCodeSearchCircuitOpen?(): boolean
  resetCodeSearchCircuit?(): void
  getRepository(owner: string, repo: string, etag?: string, options?: GitHubRequestOptions): Promise<RepoResult<GitHubRepo>>
  getMarketplace(owner: string, repo: string, etag?: string, options?: GitHubRequestOptions): Promise<RepoResult<Marketplace>>
  noteRetry?(bucket: RateResource, reason: GitHubRetryReason, waitMs?: number): void
  waitUntil?(timestampMs: number): Promise<number>
  getRepositoriesByNodeId?(ids: readonly string[]): Promise<GraphQLBatchResult>
  getMarketplaceBlobsByNodeId?(ids: readonly string[]): Promise<GraphQLMarketplaceBlobBatchResult>
  forSkillDiscovery?(signal: AbortSignal): GitHubReader
  getSkillManifestByNodeId?(id: string, path: string): Promise<GraphQLSkillManifestResult>
  getSkillManifestTextByNodeId?(id: string, commitOid: string, path: string): Promise<GraphQLSkillManifestTextResult>
}

export class GitHubFatalError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message)
    this.name = 'GitHubFatalError'
  }
}

export class GitHubTemporaryError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryCount = 0,
  ) {
    super(message)
    this.name = 'GitHubTemporaryError'
  }
}

type Options = {
  token: string
  fetch?: typeof fetch
  clock?: Clock
  random?: () => number
  log?: RateLog
  signal?: AbortSignal
}

const MAX_REQUEST_ATTEMPTS = 3
const MAX_CONSECUTIVE_CODE_SEARCH_LIMITED_PAGES = 2

function requestAttempts(value: number | undefined): number {
  if (value === undefined) return MAX_REQUEST_ATTEMPTS
  if (!Number.isInteger(value) || value < 1 || value > MAX_REQUEST_ATTEMPTS) {
    throw new GitHubFatalError(`GitHub maxAttempts must be 1..${MAX_REQUEST_ATTEMPTS}`, null)
  }
  return value
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function description(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function parseBlockedRepositoryResponse(body: string): { reason?: string; createdAt?: string } | null {
  try {
    const data: unknown = JSON.parse(body)
    if (record(data)) {
      const message = typeof data.message === 'string' ? data.message : ''
      const hasBlockedMessage = /repository access blocked/i.test(message)
      const hasBlock = record(data.block)
      if (hasBlockedMessage || hasBlock) {
        const block = hasBlock ? (data.block as Record<string, unknown>) : undefined
        const reason = block && typeof block.reason === 'string' ? block.reason : message || 'Repository access blocked'
        const createdAt = block && typeof block.created_at === 'string' ? block.created_at : undefined
        return { reason, createdAt }
      }
    }
  } catch {
    if (/repository access blocked/i.test(body)) {
      return { reason: 'Repository access blocked' }
    }
  }
  return null
}

function parseSearch(value: unknown): SearchPage {
  if (
    !record(value) ||
    !count(value.total_count) ||
    typeof value.incomplete_results !== 'boolean' ||
    !Array.isArray(value.items) ||
    !value.items.every(
      (item: unknown) =>
        record(item) &&
        nonempty(item.path) &&
        record(item.repository) &&
        nonempty(item.repository.html_url) &&
        description(item.repository.description) &&
        (item.repository.node_id === undefined || nonempty(item.repository.node_id)) &&
        (item.repository.private === undefined || typeof item.repository.private === 'boolean'),
    )
  ) {
    throw new Error('Invalid code search response')
  }
  return value as SearchPage
}

function parseRepositorySearch(value: unknown): RepositorySearchPage {
  if (
    !record(value) ||
    !count(value.total_count) ||
    typeof value.incomplete_results !== 'boolean' ||
    !Array.isArray(value.items) ||
    !value.items.every(
      (item: unknown) =>
        record(item) &&
        nonempty(item.html_url) &&
        description(item.description) &&
        (item.node_id === undefined || nonempty(item.node_id)) &&
        (item.private === undefined || typeof item.private === 'boolean') &&
        (item.pushed_at === undefined || item.pushed_at === null || typeof item.pushed_at === 'string'),
    )
  ) {
    throw new Error('Invalid repository search response')
  }
  return value as RepositorySearchPage
}

function parseRepository(value: unknown): GitHubRepo {
  if (
    !record(value) ||
    !nonempty(value.html_url) ||
    !nonempty(value.name) ||
    !description(value.description) ||
    !count(value.stargazers_count) ||
    !count(value.forks_count) ||
    !count(value.subscribers_count) ||
    !nonempty(value.pushed_at) ||
    (value.archived !== undefined && typeof value.archived !== 'boolean') ||
    (value.license !== undefined &&
      value.license !== null &&
      (!record(value.license) || (value.license.spdx_id !== null && typeof value.license.spdx_id !== 'string'))) ||
    (value.node_id !== undefined && !nonempty(value.node_id)) ||
    typeof value.private !== 'boolean' ||
    !record(value.owner) ||
    !nonempty(value.owner.login) ||
    !nonempty(value.owner.html_url)
  ) {
    throw new Error('Invalid repository response')
  }
  return value as GitHubRepo
}

type GraphQLRepoPayload = {
  id: string
  url: string
  name: string
  description: string | null
  stargazerCount: number
  forkCount: number
  pushedAt: string
  isPrivate: boolean
  isArchived?: boolean
  licenseInfo?: { spdxId: string | null } | null
  owner: { login: string; url: string }
  watchers: { totalCount: number }
  object: { oid: string; byteSize?: number; isBinary?: boolean | null } | null
}

function isGraphQLRepoPayload(value: unknown): value is GraphQLRepoPayload {
  if (!record(value) || !record(value.owner) || !record(value.watchers)) return false
  const validObject =
    value.object === null ||
    (record(value.object) &&
      nonempty(value.object.oid) &&
      (value.object.byteSize === undefined || count(value.object.byteSize)) &&
      (value.object.isBinary === undefined || value.object.isBinary === null || typeof value.object.isBinary === 'boolean'))
  return [
    nonempty(value.id),
    nonempty(value.url),
    nonempty(value.name),
    description(value.description),
    count(value.stargazerCount),
    count(value.forkCount),
    nonempty(value.pushedAt),
    typeof value.isPrivate === 'boolean',
    value.isArchived === undefined || typeof value.isArchived === 'boolean',
    value.licenseInfo === undefined ||
      value.licenseInfo === null ||
      (record(value.licenseInfo) && (value.licenseInfo.spdxId === null || typeof value.licenseInfo.spdxId === 'string')),
    nonempty(value.owner.login),
    nonempty(value.owner.url),
    count(value.watchers.totalCount),
    validObject,
  ].every(Boolean)
}

function parseGraphQLRepo(value: unknown): GitHubGraphQLRepo | null {
  if (value === null) return null
  if (!isGraphQLRepoPayload(value)) throw new Error('Invalid GraphQL repository response')
  return {
    node_id: value.id,
    html_url: value.url,
    name: value.name,
    description: value.description,
    stargazers_count: value.stargazerCount,
    forks_count: value.forkCount,
    subscribers_count: value.watchers.totalCount,
    pushed_at: value.pushedAt,
    ...(value.isArchived === undefined ? {} : { archived: value.isArchived }),
    ...(value.licenseInfo === undefined ? {} : { license: value.licenseInfo === null ? null : { spdx_id: value.licenseInfo.spdxId } }),
    private: value.isPrivate,
    owner: { login: value.owner.login, html_url: value.owner.url },
    marketplace_oid: value.object?.oid ?? null,
    marketplace_byte_size: value.object?.byteSize ?? null,
    marketplace_is_binary: value.object?.isBinary ?? null,
  }
}

function parseGraphQLMarketplaceBlob(value: unknown): GitHubGraphQLMarketplaceBlob | null {
  if (value === null) return null
  if (!record(value) || !nonempty(value.id)) throw new Error('Invalid GraphQL marketplace blob response')
  if (value.object === null) return null
  if (!record(value.object)) throw new Error('Invalid GraphQL marketplace blob response')
  const blob = value.object
  if (
    !nonempty(blob.oid) ||
    (blob.text !== null && typeof blob.text !== 'string') ||
    !count(blob.byteSize) ||
    (blob.isBinary !== null && typeof blob.isBinary !== 'boolean') ||
    typeof blob.isTruncated !== 'boolean'
  ) {
    throw new Error('Invalid GraphQL marketplace blob response')
  }
  return {
    repository_node_id: value.id,
    oid: blob.oid,
    text: blob.text,
    byte_size: blob.byteSize,
    is_binary: blob.isBinary,
    is_truncated: blob.isTruncated,
  }
}

function parseGraphQLSkillManifest(value: unknown): GitHubGraphQLSkillManifest | null {
  if (value === null) return null
  if (!record(value) || !nonempty(value.id) || !nonempty(value.url) || typeof value.isPrivate !== 'boolean')
    throw new Error('Invalid GraphQL Skill response')

  const target = record(value.defaultBranchRef) && record(value.defaultBranchRef.target) ? value.defaultBranchRef.target : null
  const commitOid = target && nonempty(target.oid) ? target.oid : null
  if (value.object === null) {
    return { repository_node_id: value.id, is_private: value.isPrivate, repository_url: value.url, commit_oid: commitOid, blob: null }
  }
  if (!record(value.object)) throw new Error('Invalid GraphQL Skill response')
  const object = value.object
  if (!nonempty(object.oid) || !count(object.byteSize) || (object.isBinary !== null && typeof object.isBinary !== 'boolean')) {
    throw new Error('Invalid GraphQL Skill blob response')
  }

  return {
    repository_node_id: value.id,
    is_private: value.isPrivate,
    repository_url: value.url,
    commit_oid: commitOid,
    blob: {
      oid: object.oid,
      byte_size: object.byteSize,
      is_binary: object.isBinary,
    },
  }
}

function parseGraphQLSkillManifestText(value: unknown): GitHubGraphQLSkillManifestText | null {
  if (value === null) return null
  if (!record(value) || !nonempty(value.id) || typeof value.isPrivate !== 'boolean') throw new Error('Invalid GraphQL Skill text response')
  if (value.object === null) return { repository_node_id: value.id, is_private: value.isPrivate, blob: null }
  if (!record(value.object)) throw new Error('Invalid GraphQL Skill text response')
  const object = value.object
  if (
    !nonempty(object.oid) ||
    (object.text !== null && typeof object.text !== 'string') ||
    !count(object.byteSize) ||
    (object.isBinary !== null && typeof object.isBinary !== 'boolean') ||
    typeof object.isTruncated !== 'boolean'
  ) {
    throw new Error('Invalid GraphQL Skill text blob response')
  }
  return {
    repository_node_id: value.id,
    is_private: value.isPrivate,
    blob: {
      oid: object.oid,
      text: object.text,
      byte_size: object.byteSize,
      is_binary: object.isBinary,
      is_truncated: object.isTruncated,
    },
  }
}

function parseGraphQLRateLimit(value: unknown): GraphQLRateLimit {
  if (
    !record(value) ||
    !count(value.cost) ||
    !count(value.remaining) ||
    !count(value.limit) ||
    !count(value.used) ||
    !nonempty(value.resetAt) ||
    Number.isNaN(Date.parse(value.resetAt))
  ) {
    throw new Error('Invalid GraphQL rate limit response')
  }
  return value as GraphQLRateLimit
}

function safeEntityTag(value: string | null): string | null {
  if (value === null) return null
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 512 && !trimmed.includes('\r') && !trimmed.includes('\n') ? trimmed : null
}

function retryAfter(headers: Headers, now: number): number | null {
  const raw = headers.get('retry-after')
  if (raw === null) return null
  const seconds = Number(raw)
  if (raw.trim() !== '' && Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000)
  const date = Date.parse(raw)
  return Number.isNaN(date) ? null : Math.max(0, date - now)
}

const REPOSITORY_METADATA_QUERY = `query RepositoryMetadata($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Repository {
      id url name description stargazerCount forkCount pushedAt isPrivate isArchived
      licenseInfo { spdxId }
      owner { login url }
      watchers(first: 1) { totalCount }
      object(expression: "HEAD:.claude-plugin/marketplace.json") { ... on Blob { oid byteSize isBinary } }
    }
  }
  rateLimit { cost remaining resetAt limit used }
}`

const MARKETPLACE_BLOBS_QUERY = `query MarketplaceBlobs($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Repository {
      id
      object(expression: "HEAD:.claude-plugin/marketplace.json") {
        ... on Blob { oid text isTruncated isBinary byteSize }
      }
    }
  }
  rateLimit { cost remaining resetAt limit used }
}`

function skillManifestQuery(path: string, commitOid?: string): string {
  const expression = JSON.stringify(`${commitOid ?? 'HEAD'}:${path}`)
  return commitOid
    ? `query SkillManifestText($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Repository {
      id
      isPrivate
      object(expression: ${expression}) { ... on Blob { oid byteSize text isBinary isTruncated } }
    }
  }
  rateLimit { cost remaining resetAt limit used }
}`
    : `query SkillManifest($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Repository {
      id
      url
      isPrivate
      defaultBranchRef { target { ... on Commit { oid } } }
      object(expression: ${expression}) { ... on Blob { oid byteSize isBinary } }
    }
  }
  rateLimit { cost remaining resetAt limit used }
}`
}

export class GitHubClient implements GitHubReader {
  private readonly budget: RateBudget
  private readonly publicHeadBudget: RateBudget
  private readonly clock: Clock
  private readonly transport: typeof fetch
  private readonly random: () => number
  private readonly token: string
  private readonly signal?: AbortSignal
  private consecutiveCodeSearchLimitedPages = 0
  private codeSearchCircuitOpen = false

  constructor(
    options: Options,
    sharedBudget?: RateBudget,
    private readonly skillShadow = false,
  ) {
    if (!options.token.trim()) throw new GitHubFatalError('GitHub token is required', null)
    this.token = options.token
    this.clock = options.clock ?? systemClock
    this.transport = options.fetch ?? globalThis.fetch
    this.random = options.random ?? Math.random
    this.signal = options.signal
    this.budget = sharedBudget ?? new RateBudget(this.clock, options.log)
    // Public website requests have independent pacing and never consume the API's core budget.
    this.publicHeadBudget = new RateBudget(this.clock, undefined, { core: 100 })
  }

  forSkillDiscovery(signal: AbortSignal): GitHubReader {
    return new GitHubClient(
      {
        token: this.token,
        clock: this.clock,
        fetch: this.transport,
        random: this.random,
        signal: this.signal ? AbortSignal.any([this.signal, signal]) : signal,
      },
      this.budget,
      true,
    )
  }

  noteRetry(bucket: RateResource, reason: GitHubRetryReason, waitMs = 0): void {
    this.budget.recordRetry(bucket, reason, waitMs)
  }

  async waitUntil(timestampMs: number): Promise<number> {
    const waitMs = Math.max(0, timestampMs - this.clock.now())
    if (waitMs > 0) await this.clock.sleep(waitMs, this.signal)
    return waitMs
  }

  isCodeSearchCircuitOpen(): boolean {
    return this.codeSearchCircuitOpen
  }

  resetCodeSearchCircuit(): void {
    this.codeSearchCircuitOpen = false
    this.consecutiveCodeSearchLimitedPages = 0
  }

  async searchCode(query: string, page: number, options?: GitHubRequestOptions): Promise<SearchPage> {
    if (!Number.isInteger(page) || page < 1 || page > 10) throw new GitHubFatalError('Code search page must be 1..10', null)
    if (this.codeSearchCircuitOpen) {
      throw new GitHubTemporaryError('Code Search suspended after repeated secondary rate limits', 403)
    }
    // Only a page that exhausts its secondary-limit retry contributes to the
    // consecutive-failure circuit. Other outcomes, including thrown errors,
    // break the streak without altering the original error.
    const limitedPagesBefore = this.consecutiveCodeSearchLimitedPages
    try {
      const params = new URLSearchParams({ q: query, per_page: '100', page: String(page) })
      const result = await this.request(
        'code_search',
        `/search/code?${params}`,
        parseSearch,
        'application/vnd.github+json',
        undefined,
        false,
        requestAttempts(options?.maxAttempts),
      )
      if (result.kind === 'not-found') throw new GitHubTemporaryError('Code search not found', 404, result.retryCount ?? 0)
      if (result.kind === 'temporary-error') throw new GitHubTemporaryError(result.reason, result.status, result.retryCount)
      if (result.kind === 'invalid-content') throw new GitHubTemporaryError(result.reason, result.status, result.retryCount)
      if (result.kind === 'not-modified') throw new GitHubTemporaryError('Unexpected code search 304', 304)
      if (result.kind === 'repository-blocked') throw new GitHubFatalError('Unexpected code search repository-blocked', result.status)
      return result.data
    } finally {
      if (this.consecutiveCodeSearchLimitedPages === limitedPagesBefore) {
        this.consecutiveCodeSearchLimitedPages = 0
      }
    }
  }

  async searchRepositories(query: string, page: number, options?: GitHubRequestOptions): Promise<RepositorySearchPage> {
    if (!Number.isInteger(page) || page < 1 || page > 10) throw new GitHubFatalError('Repository search page must be 1..10', null)
    const params = new URLSearchParams({ q: query, per_page: '100', page: String(page) })
    if (options?.sort === 'updated') {
      params.set('sort', 'updated')
      params.set('order', 'desc')
    }
    const result = await this.request(
      'repo_search',
      `/search/repositories?${params}`,
      parseRepositorySearch,
      'application/vnd.github+json',
      undefined,
      false,
      requestAttempts(options?.maxAttempts),
    )
    if (result.kind === 'not-found') throw new GitHubTemporaryError('Repository search not found', 404, result.retryCount ?? 0)
    if (result.kind === 'temporary-error') throw new GitHubTemporaryError(result.reason, result.status, result.retryCount)
    if (result.kind === 'invalid-content') throw new GitHubTemporaryError(result.reason, result.status, result.retryCount)
    if (result.kind === 'not-modified') throw new GitHubTemporaryError('Unexpected repository search 304', 304)
    if (result.kind === 'repository-blocked') throw new GitHubFatalError('Unexpected repository search repository-blocked', result.status)
    return result.data
  }

  async getRepository(owner: string, repo: string, etag?: string, options?: GitHubRequestOptions): Promise<RepoResult<GitHubRepo>> {
    const result = await this.request(
      'core',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      parseRepository,
      'application/vnd.github+json',
      etag,
      false,
      requestAttempts(options?.maxAttempts),
    )
    if (result.kind === 'found' && result.data.private) return { kind: 'not-found' }
    return result
  }

  /** Public HEAD requests avoid downloading metadata or treating token scope as repository health. */
  async checkRepository(owner: string, repo: string, options?: { signal?: AbortSignal }): Promise<RepoResult<{ html_url: string }>> {
    let url = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
    const temporary = (status: number | null, reason: string): RepoResult<{ html_url: string }> => ({
      kind: 'temporary-error',
      status,
      reason,
      retryCount: 0,
    })
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), 10_000)
    const signal = AbortSignal.any([deadline.signal, ...[this.signal, options?.signal].filter((value): value is AbortSignal => !!value)])
    try {
      for (let redirect = 0; redirect <= 5; redirect++) {
        await this.publicHeadBudget.acquire('core', signal)
        signal.throwIfAborted()
        const response = await this.transport(url, {
          method: 'HEAD',
          redirect: 'manual',
          signal,
        })
        signal.throwIfAborted()
        const delay = retryAfter(response.headers, this.clock.now())
        if (delay !== null) this.publicHeadBudget.defer('core', delay)
        if (response.status === 404 || response.status === 410) {
          // A second, authenticated source must agree before the catalog can delete a link.
          return await this.confirmRepositoryRemoval(owner, repo, signal)
        }
        if (response.status === 451) {
          // Legally restricted repository: confirm via API for structured block details,
          // falling back to repository-blocked if API confirmation is unavailable or non-blocked.
          try {
            const confirmed = await this.confirmRepositoryRemoval(owner, repo, signal)
            if (confirmed.kind === 'repository-blocked') {
              return confirmed
            }
          } catch {
            throwIfShutdown(this.signal)
          }
          return {
            kind: 'repository-blocked',
            status: 451,
            reason: 'Repository access blocked',
            blockReason: 'Unavailable for legal reasons',
            retryCount: 0,
          }
        }
        if (response.status === 200) return { kind: 'found', data: { html_url: url } }
        if (response.status !== 301 && response.status !== 302) return temporary(response.status, 'GitHub health check HTTP error')
        const location = response.headers.get('location')
        let destination: URL
        try {
          destination = new URL(location ?? '', url)
        } catch {
          return temporary(response.status, 'Invalid GitHub health check redirect')
        }
        const identity = parseRepositoryUrl(destination.href)
        if (!location || destination.origin !== 'https://github.com' || destination.search || destination.hash || !identity) {
          return temporary(response.status, 'Invalid GitHub health check redirect')
        }
        url = `https://github.com/${identity.owner}/${identity.repo}`
      }
      return temporary(302, 'GitHub health check redirect limit exceeded')
    } catch {
      throwIfShutdown(this.signal)
      return temporary(null, 'GitHub health check network error or deadline exceeded')
    } finally {
      clearTimeout(timer)
    }
  }

  private async confirmRepositoryRemoval(owner: string, repo: string, signal: AbortSignal): Promise<RepoResult<{ html_url: string }>> {
    await this.budget.acquire('core', signal)
    signal.throwIfAborted()
    const confirmation = await this.transport(`https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
      signal,
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    })
    signal.throwIfAborted()
    this.budget.observe('core', confirmation.headers)
    const delay = retryAfter(confirmation.headers, this.clock.now())
    if (delay !== null) this.budget.defer('core', delay)
    if (confirmation.status === 404 || confirmation.status === 410) {
      await confirmation.body?.cancel()
      return { kind: 'not-found' }
    }
    if (confirmation.status === 451) {
      const body = await confirmation.text().catch(() => '')
      signal.throwIfAborted()
      const blocked = parseBlockedRepositoryResponse(body)
      return {
        kind: 'repository-blocked',
        status: confirmation.status,
        reason: 'Repository access blocked',
        blockReason: blocked?.reason ?? 'Unavailable for legal reasons',
        blockedAt: blocked?.createdAt,
        retryCount: 0,
      }
    }
    if (confirmation.status === 403) {
      const body = await confirmation.text().catch(() => '')
      signal.throwIfAborted()
      const blocked = parseBlockedRepositoryResponse(body)
      if (blocked) {
        return {
          kind: 'repository-blocked',
          status: confirmation.status,
          reason: 'Repository access blocked',
          blockReason: blocked.reason,
          blockedAt: blocked.createdAt,
          retryCount: 0,
        }
      }
    }
    if (confirmation.status === 200) {
      const data: unknown = await confirmation.json()
      signal.throwIfAborted()
      if (record(data) && data.private === false && typeof data.html_url === 'string' && parseRepositoryUrl(data.html_url)) {
        return { kind: 'found', data: { html_url: data.html_url } }
      }
    }
    if (!confirmation.bodyUsed) await confirmation.body?.cancel()
    return {
      kind: 'temporary-error',
      status: confirmation.status,
      reason: 'Repository removal was not confirmed by GitHub API',
      retryCount: 0,
    }
  }

  getMarketplace(owner: string, repo: string, etag?: string, options?: GitHubRequestOptions): Promise<RepoResult<Marketplace>> {
    return this.request(
      'core',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/.claude-plugin/marketplace.json`,
      parseMarketplace,
      'application/vnd.github.raw+json',
      etag,
      true,
      requestAttempts(options?.maxAttempts),
    )
  }

  getPluginManifest(
    owner: string,
    repo: string,
    etag?: string,
    options?: GitHubRequestOptions,
  ): Promise<RepoResult<StandalonePluginManifest>> {
    return this.request(
      'core',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/.claude-plugin/plugin.json`,
      parseStandalonePlugin,
      'application/vnd.github.raw+json',
      etag,
      true,
      requestAttempts(options?.maxAttempts),
    )
  }

  private request<T>(
    bucket: RateResource,
    path: string,
    parse: (value: unknown) => T,
    accept = 'application/vnd.github+json',
    etag?: string,
    permanentContentErrors = false,
    attempts = MAX_REQUEST_ATTEMPTS,
  ): Promise<RepoResult<T>> {
    etag = safeEntityTag(etag ?? null) ?? undefined
    throwIfShutdown(this.signal)
    return this.perform(bucket, path, parse, accept, etag, permanentContentErrors, attempts)
  }

  getRepositoriesByNodeId(ids: readonly string[]): Promise<GraphQLBatchResult> {
    return this.enqueueGraphQL(ids, REPOSITORY_METADATA_QUERY, parseGraphQLRepo)
  }

  getMarketplaceBlobsByNodeId(ids: readonly string[]): Promise<GraphQLMarketplaceBlobBatchResult> {
    return this.enqueueGraphQL(ids, MARKETPLACE_BLOBS_QUERY, parseGraphQLMarketplaceBlob, true, false)
  }

  getSkillManifestByNodeId(id: string, path: string): Promise<GraphQLSkillManifestResult> {
    const family = skillSearchFamilies.find((candidate) => hasExpectedSkillManifestPath(path, candidate))
    if (!family) throw new GitHubFatalError('Skill manifest path is outside supported roots', null)
    return this.enqueueGraphQL([id], skillManifestQuery(path), parseGraphQLSkillManifest, true, false)
  }

  getSkillManifestTextByNodeId(id: string, commitOid: string, path: string): Promise<GraphQLSkillManifestTextResult> {
    const family = skillSearchFamilies.find((candidate) => hasExpectedSkillManifestPath(path, candidate))
    if (!family) throw new GitHubFatalError('Skill manifest path is outside supported roots', null)
    if (!/^[\da-f]{40,64}$/iu.test(commitOid)) throw new GitHubFatalError('Skill manifest commit must be a Git object ID', null)
    return this.enqueueGraphQL([id], skillManifestQuery(path, commitOid), parseGraphQLSkillManifestText, true, false)
  }

  private enqueueGraphQL<T>(
    ids: readonly string[],
    query: string,
    parseNode: (value: unknown) => T | null,
    isolateNodeErrors = false,
    retryTimeouts = true,
  ): Promise<GraphQLResult<T>> {
    throwIfShutdown(this.signal)
    return this.performGraphQL(ids, query, parseNode, isolateNodeErrors, retryTimeouts)
  }

  private async handleGraphQLRateLimit<T>(
    response: Response,
    attempt: number,
    delay: number | null,
    secondaryCount: number,
  ): Promise<GraphQLAction<T>> {
    const remaining = response.headers.get('x-ratelimit-remaining')
    if (remaining === '0') {
      if (attempt === 3) {
        return {
          kind: 'result',
          result: {
            kind: 'temporary-error',
            status: response.status,
            reason: 'GitHub GraphQL rate limited',
            failureReason: 'primary_rate_limit',
            retryable: true,
          },
        }
      }
      this.budget.recordRetry('graphql', 'primary_rate_limit', this.budget.pendingGlobalWaitMs('graphql'))
      return { kind: 'retry', secondaryCount }
    }
    if (response.status === 403 && delay === null) {
      const body = await response.text().catch(() => {
        throwIfShutdown(this.signal)
        return ''
      })
      throwIfShutdown(this.signal)
      if (!/secondary rate limit|abuse detection/i.test(body)) {
        throw new GitHubFatalError('GitHub GraphQL access forbidden (403)', 403)
      }
    }
    const nextSecondaryCount = secondaryCount + 1
    const pause = delay ?? 60_000 * 2 ** (nextSecondaryCount - 1) + Math.floor(this.random() * 1_000)
    this.budget.defer('graphql', pause)
    if (attempt === 3) {
      return {
        kind: 'result',
        result: {
          kind: 'temporary-error',
          status: response.status,
          reason: 'GitHub GraphQL secondary rate limit',
          failureReason: 'secondary_rate_limit',
          retryable: true,
        },
      }
    }
    this.budget.recordRetry('graphql', 'secondary_rate_limit', this.budget.pendingGlobalWaitMs('graphql'))
    return { kind: 'retry', secondaryCount: nextSecondaryCount }
  }

  private async handleGraphQLStatus<T>(
    response: Response,
    attempt: number,
    delay: number | null,
    secondaryCount: number,
  ): Promise<GraphQLAction<T> | null> {
    if (response.status === 401 || response.status === 422) {
      throw new GitHubFatalError(`GitHub GraphQL request rejected (${response.status})`, response.status)
    }
    if (response.status === 403 || response.status === 429) {
      return this.handleGraphQLRateLimit<T>(response, attempt, delay, secondaryCount)
    }
    if (response.status >= 500 && response.status <= 599) {
      if (attempt === 3) {
        return {
          kind: 'result',
          result: {
            kind: 'temporary-error',
            status: response.status,
            reason: 'GitHub GraphQL server error',
            failureReason: 'server_5xx',
            retryable: true,
          },
        }
      }
      const waitMs = Math.max(delay ?? 0, this.transientDelay(attempt))
      this.budget.recordRetry('graphql', 'server_5xx', waitMs)
      await this.clock.sleep(waitMs, this.signal)
      return { kind: 'retry', secondaryCount }
    }
    if (!response.ok) {
      return {
        kind: 'result',
        result: {
          kind: 'temporary-error',
          status: response.status,
          reason: 'GitHub GraphQL HTTP error',
          failureReason: 'http_error',
          retryable: false,
        },
      }
    }
    return null
  }

  private handleGraphQLErrorMessage<T>(
    message: string,
    response: Response,
    attempt: number,
    delay: number | null,
    secondaryCount: number,
  ): GraphQLAction<T> | null {
    if (/secondary rate limit|abuse detection/i.test(message)) {
      const nextSecondaryCount = secondaryCount + 1
      this.budget.defer('graphql', delay ?? 60_000 * 2 ** (nextSecondaryCount - 1) + Math.floor(this.random() * 1_000))
      if (attempt < 3) {
        this.budget.recordRetry('graphql', 'secondary_rate_limit', this.budget.pendingGlobalWaitMs('graphql'))
        return { kind: 'retry', secondaryCount: nextSecondaryCount }
      }
      return {
        kind: 'result',
        result: {
          kind: 'temporary-error',
          status: response.status,
          reason: 'GitHub GraphQL secondary rate limit',
          failureReason: 'secondary_rate_limit',
          retryable: true,
        },
      }
    }
    if (/rate limit exceeded|primary rate limit/i.test(message)) {
      if (attempt < 3) {
        this.budget.recordRetry('graphql', 'primary_rate_limit', this.budget.pendingGlobalWaitMs('graphql'))
        return { kind: 'retry', secondaryCount }
      }
      return {
        kind: 'result',
        result: {
          kind: 'temporary-error',
          status: response.status,
          reason: 'GitHub GraphQL rate limited',
          failureReason: 'primary_rate_limit',
          retryable: true,
        },
      }
    }
    return null
  }

  private isExpectedNodeNotFoundErrors(payload: Record<string, unknown>, idsLength: number): boolean {
    const data = payload.data
    if (!record(data)) return false
    const nodes = data.nodes
    if (!Array.isArray(nodes) || nodes.length !== idsLength) return false
    if (!Array.isArray(payload.errors) || payload.errors.length === 0) return false
    return payload.errors.every((error: unknown) => {
      if (!record(error) || !Array.isArray(error.path) || error.path.length !== 2) return false
      const isExpectedType =
        error.type === 'NOT_FOUND' ||
        (error.type === 'FORBIDDEN' && typeof error.message === 'string' && /access blocked|blocked/i.test(error.message))
      if (!isExpectedType) return false
      const [root, index] = error.path
      return (
        root === 'nodes' &&
        typeof index === 'number' &&
        Number.isInteger(index) &&
        index >= 0 &&
        index < nodes.length &&
        nodes[index] === null
      )
    })
  }

  private graphQLNodeErrorIndexes(payload: Record<string, unknown>, idsLength: number): Set<number> | null {
    const data = payload.data
    if (!record(data) || !Array.isArray(data.nodes) || data.nodes.length !== idsLength) return null
    if (!Array.isArray(payload.errors) || payload.errors.length === 0) return new Set<number>()

    const indexes = new Set<number>()
    for (const error of payload.errors) {
      if (!record(error) || !Array.isArray(error.path) || error.path.length < 2) return null
      const [root, index] = error.path
      if (root !== 'nodes' || typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= data.nodes.length) {
        return null
      }
      const remainder = error.path.slice(2)
      if (remainder.length === 2 && remainder[0] === 'object' && remainder[1] === 'text') continue
      indexes.add(index)
    }
    return indexes
  }

  private async parseGraphQLPayload<T>(
    response: Response,
    ids: readonly string[],
    requestStartedAt: number,
    delay: number | null,
    attempt: number,
    secondaryCount: number,
    parseNode: (value: unknown) => T | null,
    isolateNodeErrors: boolean,
  ): Promise<GraphQLAction<T>> {
    try {
      const payload: unknown = await response.json()
      throwIfShutdown(this.signal)
      let isolatedErrorIndexes = new Set<number>()
      if (record(payload) && Array.isArray(payload.errors) && payload.errors.length > 0) {
        const message = payload.errors
          .map((error: unknown) => (record(error) && typeof error.message === 'string' ? error.message : ''))
          .join(' ')
        const errorAction = this.handleGraphQLErrorMessage<T>(message, response, attempt, delay, secondaryCount)
        if (errorAction) return errorAction

        if (isolateNodeErrors) {
          const indexes = this.graphQLNodeErrorIndexes(payload, ids.length)
          if (indexes === null) throw new Error('GraphQL returned non-node errors')
          isolatedErrorIndexes = indexes
        } else if (!this.isExpectedNodeNotFoundErrors(payload, ids.length)) {
          throw new Error('GraphQL returned errors')
        }
      }
      if (!record(payload) || !record(payload.data) || !Array.isArray(payload.data.nodes) || payload.data.nodes.length !== ids.length) {
        throw new Error('Invalid GraphQL response')
      }
      const rateLimit = parseGraphQLRateLimit(payload.data.rateLimit)
      this.budget.observeGraphQL({ ...rateLimit, latencyMs: Math.max(0, this.clock.now() - requestStartedAt) }, response.headers)
      const data = payload.data.nodes.map((node, index) => {
        if (isolatedErrorIndexes.has(index)) return null
        if (!isolateNodeErrors) return parseNode(node)
        try {
          return parseNode(node)
        } catch {
          return null
        }
      })
      return { kind: 'result', result: { kind: 'found', data, rateLimit } }
    } catch {
      throwIfShutdown(this.signal)
      return {
        kind: 'result',
        result: {
          kind: 'temporary-error',
          status: response.status,
          reason: 'Invalid GraphQL response',
          failureReason: 'graphql_invalid_response',
          retryable: true,
        },
      }
    }
  }

  private async sendGraphQLRequest<T>(
    ids: readonly string[],
    query: string,
    attempt: number,
    retryTimeouts: boolean,
  ): Promise<GraphQLRequestAction<T>> {
    await this.budget.acquire('graphql', this.signal)
    throwIfShutdown(this.signal)
    const requestStartedAt = this.clock.now()
    const timeoutSignal = AbortSignal.timeout(10_000)
    try {
      const signal = this.signal ? AbortSignal.any([this.signal, timeoutSignal]) : timeoutSignal
      const response = await this.transport('https://api.github.com/graphql', {
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-Github-Next-Global-ID': '1',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({
          query,
          variables: { ids },
        }),
      })
      throwIfShutdown(this.signal)
      return { kind: 'response', response, requestStartedAt }
    } catch {
      throwIfShutdown(this.signal)
      const timedOut = timeoutSignal.aborted
      const failureReason: GitHubRetryReason = timedOut ? 'graphql_timeout' : 'network'
      if ((timedOut && !retryTimeouts) || attempt === 3) {
        return {
          kind: 'result',
          result: {
            kind: 'temporary-error',
            status: null,
            reason: timedOut ? 'GitHub GraphQL timeout' : 'GitHub network error',
            failureReason,
            retryable: true,
          },
        }
      }
      const waitMs = this.transientDelay(attempt)
      this.budget.recordRetry('graphql', failureReason, waitMs)
      await this.clock.sleep(waitMs, this.signal)
      return { kind: 'retry' }
    }
  }

  private async processGraphQLResponse<T>(
    response: Response,
    ids: readonly string[],
    requestStartedAt: number,
    attempt: number,
    secondaryCount: number,
    parseNode: (value: unknown) => T | null,
    isolateNodeErrors: boolean,
  ): Promise<GraphQLAction<T>> {
    this.budget.observe('graphql', response.headers)
    const delay = retryAfter(response.headers, this.clock.now())
    if (delay !== null && (response.status === 403 || response.status === 429 || response.ok)) this.budget.defer('graphql', delay)
    const statusAction = await this.handleGraphQLStatus<T>(response, attempt, delay, secondaryCount)
    if (statusAction) return statusAction
    return this.parseGraphQLPayload(response, ids, requestStartedAt, delay, attempt, secondaryCount, parseNode, isolateNodeErrors)
  }

  private async performGraphQL<T>(
    ids: readonly string[],
    query: string,
    parseNode: (value: unknown) => T | null,
    isolateNodeErrors: boolean,
    retryTimeouts: boolean,
  ): Promise<GraphQLResult<T>> {
    if (ids.length < 1 || ids.length > 50 || ids.some((id) => !nonempty(id))) {
      throw new GitHubFatalError('GraphQL batch must contain 1..50 node IDs', null)
    }
    let secondaryCount = 0
    for (let attempt = 0; attempt < (this.skillShadow ? 1 : 4); attempt++) {
      const request = await this.sendGraphQLRequest<T>(ids, query, attempt, retryTimeouts)
      if (request.kind === 'result') return request.result
      if (request.kind === 'retry') continue

      const action = await this.processGraphQLResponse<T>(
        request.response,
        ids,
        request.requestStartedAt,
        attempt,
        secondaryCount,
        parseNode,
        isolateNodeErrors,
      )
      throwIfShutdown(this.signal)
      if (action.kind === 'result') return action.result
      secondaryCount = action.secondaryCount
    }
    return {
      kind: 'temporary-error',
      status: null,
      reason: 'GitHub GraphQL retry limit exceeded',
      failureReason: 'network',
      retryable: true,
    }
  }

  private async perform<T>(
    bucket: RateResource,
    path: string,
    parse: (value: unknown) => T,
    accept: string,
    etag?: string,
    permanentContentErrors = false,
    attempts = MAX_REQUEST_ATTEMPTS,
  ): Promise<RepoResult<T>> {
    let secondaryCount = 0
    for (let attempt = 0; attempt < attempts; attempt++) {
      await this.budget.acquire(bucket, this.signal)
      throwIfShutdown(this.signal)
      let response: Response
      const timeoutSignal = AbortSignal.timeout(30_000)
      try {
        response = await this.transport(`https://api.github.com${path}`, {
          signal: this.signal ? AbortSignal.any([this.signal, timeoutSignal]) : timeoutSignal,
          headers: {
            Authorization: `Bearer ${this.token}`,
            Accept: accept,
            'X-GitHub-Api-Version': '2022-11-28',
            ...(etag ? { 'If-None-Match': etag } : {}),
          },
        })
      } catch {
        throwIfShutdown(this.signal)
        if (attempt === attempts - 1) {
          return {
            kind: 'temporary-error',
            status: null,
            reason: 'GitHub network error',
            retryCount: attempt,
            failureReason: 'network',
            retryable: true,
          }
        }
        await this.waitForTransientRetry(bucket, 'network', this.transientDelay(attempt))
        continue
      }
      throwIfShutdown(this.signal)
      const action = await this.handleResponse(
        bucket,
        response,
        parse,
        attempt,
        secondaryCount,
        etag !== undefined,
        permanentContentErrors,
        attempt === attempts - 1,
      )
      throwIfShutdown(this.signal)
      if (action.kind === 'result') return action.result
      secondaryCount = action.secondaryCount
    }
    return {
      kind: 'temporary-error',
      status: null,
      reason: 'GitHub retry limit exceeded',
      retryCount: attempts - 1,
      failureReason: 'network',
      retryable: true,
    }
  }

  private handleNotModified<T>(headers: Headers, attempt: number, conditional: boolean): ResponseAction<T> {
    if (!conditional) {
      return {
        kind: 'result',
        result: {
          kind: 'temporary-error',
          status: 304,
          reason: 'Unexpected GitHub 304 response',
          retryCount: attempt,
          failureReason: 'unexpected_304',
          retryable: false,
        },
      }
    }
    const etag = safeEntityTag(headers.get('etag'))
    return { kind: 'result', result: { kind: 'not-modified', ...(etag ? { etag } : {}), retryCount: attempt } }
  }

  private async handleBlocked451<T>(response: Response, attempt: number): Promise<ResponseAction<T>> {
    const body = await response.text().catch(() => {
      throwIfShutdown(this.signal)
      return ''
    })
    throwIfShutdown(this.signal)
    const blocked = parseBlockedRepositoryResponse(body)
    return {
      kind: 'result',
      result: {
        kind: 'repository-blocked',
        status: 451,
        reason: 'Repository access blocked',
        blockReason: blocked?.reason ?? 'Unavailable for legal reasons',
        blockedAt: blocked?.createdAt,
        retryCount: attempt,
      },
    }
  }

  private async handleResponse<T>(
    bucket: RateResource,
    response: Response,
    parse: (value: unknown) => T,
    attempt: number,
    secondaryCount: number,
    conditional: boolean,
    permanentContentErrors: boolean,
    finalAttempt: boolean,
  ): Promise<ResponseAction<T>> {
    this.budget.observe(bucket, response.headers)
    const delay = retryAfter(response.headers, this.clock.now())
    const { status } = response
    if (delay !== null && (status === 429 || response.ok)) this.budget.defer(bucket, delay)
    if (status === 401 || status === 422) throw new GitHubFatalError(`GitHub request rejected (${status})`, status)
    if (status === 304) return this.handleNotModified(response.headers, attempt, conditional)
    if (status === 404) return { kind: 'result', result: { kind: 'not-found', retryCount: attempt } }
    if (status === 451) return await this.handleBlocked451(response, attempt)
    if (status === 403 || status === 429) return this.handleRateLimit(bucket, response, attempt, delay, secondaryCount, finalAttempt)
    if (status >= 500 && status <= 599) return this.handleServerError(bucket, status, attempt, delay, secondaryCount, finalAttempt)
    if (!response.ok) {
      return {
        kind: 'result',
        result: {
          kind: 'temporary-error',
          status,
          reason: 'GitHub HTTP error',
          retryCount: attempt,
          failureReason: 'http_error',
          retryable: false,
        },
      }
    }
    return this.parseResponse(bucket, response, parse, attempt, secondaryCount, permanentContentErrors, finalAttempt)
  }

  private async handleForbidden403<T>(
    response: Response,
    attempt: number,
    delay: number | null,
    remaining: string | null,
  ): Promise<ResponseAction<T> | { secondary: boolean }> {
    const body = await response.text().catch(() => {
      throwIfShutdown(this.signal)
      return ''
    })
    throwIfShutdown(this.signal)
    const blocked = parseBlockedRepositoryResponse(body)
    if (blocked) {
      return {
        kind: 'result',
        result: {
          kind: 'repository-blocked',
          status: 403,
          reason: 'Repository access blocked',
          blockReason: blocked.reason,
          blockedAt: blocked.createdAt,
          retryCount: attempt,
        },
      }
    }
    if (/secondary rate limit|abuse detection/i.test(body) || (remaining !== '0' && delay !== null)) {
      return { secondary: true }
    }
    if (remaining !== '0' && delay === null) {
      throw new GitHubFatalError('GitHub access forbidden (403)', 403)
    }
    return { secondary: false }
  }

  private async handleRateLimit<T>(
    bucket: RateResource,
    response: Response,
    attempt: number,
    delay: number | null,
    secondaryCount: number,
    finalAttempt: boolean,
  ): Promise<ResponseAction<T>> {
    const { status } = response
    let secondary = status === 429
    if (status === 403) {
      const remaining = response.headers.get('x-ratelimit-remaining')
      const action = await this.handleForbidden403<T>(response, attempt, delay, remaining)
      if ('kind' in action) return action
      secondary = action.secondary
    }
    if (secondary) secondaryCount++
    // One Code Search retry after the shared cooldown recovers brief secondary
    // limits without the exponential wait of the generic retry policy.
    // A second secondary limit marks the page incomplete for a future crawl.
    const codeSearchSecondary = bucket === 'code_search' && secondary
    const secondaryDelay = codeSearchSecondary ? 60_000 : 60_000 * 2 ** (secondaryCount - 1)
    this.budget.defer(bucket, Math.max(delay ?? 0, secondary ? secondaryDelay + Math.floor(this.random() * 1_000) : 0))
    const failureReason: GitHubRetryReason = secondary ? 'secondary_rate_limit' : 'primary_rate_limit'
    if (finalAttempt || (codeSearchSecondary && secondaryCount >= 2)) {
      if (codeSearchSecondary && secondaryCount >= 2) {
        this.consecutiveCodeSearchLimitedPages++
        if (this.consecutiveCodeSearchLimitedPages >= MAX_CONSECUTIVE_CODE_SEARCH_LIMITED_PAGES) {
          this.codeSearchCircuitOpen = true
        }
      }
      return {
        kind: 'result',
        result: {
          kind: 'temporary-error',
          status,
          reason: 'GitHub rate limited',
          retryCount: attempt,
          failureReason,
          retryable: true,
        },
      }
    }
    this.budget.recordRetry(bucket, failureReason, this.budget.pendingGlobalWaitMs(bucket))
    return { kind: 'retry', secondaryCount }
  }

  private async handleServerError<T>(
    bucket: RateResource,
    status: number,
    attempt: number,
    delay: number | null,
    secondaryCount: number,
    finalAttempt: boolean,
  ): Promise<ResponseAction<T>> {
    if (finalAttempt) {
      return {
        kind: 'result',
        result: {
          kind: 'temporary-error',
          status,
          reason: 'GitHub server error',
          retryCount: attempt,
          failureReason: 'server_5xx',
          retryable: true,
          ...(delay === null ? {} : { retryAt: this.clock.now() + delay }),
        },
      }
    }
    await this.waitForTransientRetry(bucket, 'server_5xx', Math.max(delay ?? 0, this.transientDelay(attempt)))
    return { kind: 'retry', secondaryCount }
  }

  private async parseResponse<T>(
    bucket: RateResource,
    response: Response,
    parse: (value: unknown) => T,
    attempt: number,
    secondaryCount: number,
    permanentContentErrors: boolean,
    finalAttempt: boolean,
  ): Promise<ResponseAction<T>> {
    const manifestType = parse === parseStandalonePlugin ? 'plugin' : 'marketplace'
    let text: string
    try {
      text = await response.text()
    } catch {
      return this.retryInvalidResponse(
        bucket,
        response,
        attempt,
        secondaryCount,
        'GitHub response body read failed',
        'body_read',
        finalAttempt,
      )
    }

    let value: unknown
    try {
      value = JSON.parse(text) as unknown
    } catch {
      if (permanentContentErrors) {
        return {
          kind: 'result',
          result: {
            kind: 'invalid-content',
            failure: 'invalid-json',
            status: response.status,
            reason: `Invalid ${manifestType} JSON`,
            retryCount: attempt,
            failureReason: 'invalid_json',
            retryable: false,
          },
        }
      }
      return this.retryInvalidResponse(
        bucket,
        response,
        attempt,
        secondaryCount,
        'Invalid GitHub response',
        'invalid_response',
        finalAttempt,
      )
    }

    let data: T
    try {
      data = parse(value)
    } catch (error) {
      if (permanentContentErrors && (error instanceof MarketplaceFormatError || error instanceof StandalonePluginFormatError)) {
        return {
          kind: 'result',
          result: {
            kind: 'invalid-content',
            failure: 'invalid-manifest',
            status: response.status,
            reason: error.message,
            retryCount: attempt,
            failureReason: 'invalid_manifest',
            retryable: false,
          },
        }
      }
      if (permanentContentErrors) {
        return {
          kind: 'result',
          result: {
            kind: 'temporary-error',
            status: response.status,
            reason: `${manifestType === 'plugin' ? 'Plugin' : 'Marketplace'} parser failure`,
            retryCount: attempt,
            failureReason: 'parser_internal',
            retryable: false,
          },
        }
      }
      return this.retryInvalidResponse(
        bucket,
        response,
        attempt,
        secondaryCount,
        'Invalid GitHub response',
        'invalid_response',
        finalAttempt,
      )
    }

    const etag = safeEntityTag(response.headers.get('etag'))
    return { kind: 'result', result: { kind: 'found', data, ...(etag ? { etag } : {}) } }
  }

  private async retryInvalidResponse<T>(
    bucket: RateResource,
    response: Response,
    attempt: number,
    secondaryCount: number,
    reason: string,
    failureReason: GitHubRetryReason,
    finalAttempt: boolean,
  ): Promise<ResponseAction<T>> {
    if (finalAttempt) {
      return {
        kind: 'result',
        result: {
          kind: 'temporary-error',
          status: response.status,
          reason,
          retryCount: attempt,
          failureReason,
          retryable: true,
        },
      }
    }
    await this.waitForTransientRetry(bucket, failureReason, this.transientDelay(attempt))
    return { kind: 'retry', secondaryCount }
  }

  private async waitForTransientRetry(bucket: RateResource, reason: GitHubRetryReason, waitMs: number): Promise<void> {
    this.budget.recordRetry(bucket, reason, waitMs)
    await this.clock.sleep(waitMs, this.signal)
  }

  private transientDelay(attempt: number): number {
    return 1_000 * 2 ** attempt + Math.floor(this.random() * 250)
  }
}
