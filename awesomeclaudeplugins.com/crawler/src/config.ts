import { isValidGitBranch, parseGitHubRepository } from './github/identifiers.js'
import {
  CODE_SEARCH_ADAPTIVE_START_MS,
  CODE_SEARCH_MAX_SPACING_MS,
  CODE_SEARCH_MIN_SPACING_MS,
  type CodeSearchPacing,
} from './github/rateBudget.js'

export const DEFAULT_REPOSITORY_SEARCH_MAX_REQUESTS = 120
export const DEFAULT_ENRICHMENT_MAX_PENDING_CANDIDATES = 3000
export const DEFAULT_READY_REFRESH_MAX_CANDIDATES = 10000

export type RuntimeConfig = {
  dbPath: string
  codeSearchPacing: CodeSearchPacing
  publishEnabled: boolean
  repositorySearchEnabled: boolean
  repositorySearchMaxRequests: number
  reconcileExpiredGaps: boolean
  enrichmentMaxPendingCandidates: number
  readyRefreshMaxCandidates: number
  readToken?: string
  publishToken?: string
  owner?: string
  repo?: string
  branch?: string
  botToken?: string
  chatId?: string
}

export class ConfigurationError extends Error {
  constructor() {
    super('Invalid or missing crawler configuration')
    this.name = 'ConfigurationError'
  }
}

function telegramCredentials(env: NodeJS.ProcessEnv, publishEnabled: boolean): Pick<RuntimeConfig, 'botToken' | 'chatId'> {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim()
  const chatId = env.TELEGRAM_CHAT_ID?.trim()
  if (Boolean(botToken) !== Boolean(chatId) || (publishEnabled && (!botToken || !chatId))) throw new ConfigurationError()
  return {
    ...(botToken === undefined ? {} : { botToken }),
    ...(chatId === undefined ? {} : { chatId }),
  }
}

function publicationConfig(env: NodeJS.ProcessEnv, readToken?: string) {
  const publishToken = env.GITHUB_PUBLISH_TOKEN?.trim()
  const parts = parseGitHubRepository(env.GITHUB_REPOSITORY)
  const branch = env.GITHUB_BRANCH
  if (!publishToken || (readToken && publishToken === readToken) || !parts || !branch || !isValidGitBranch(branch)) {
    throw new ConfigurationError()
  }
  return { publishToken, owner: parts[0], repo: parts[1], branch }
}

export function resolveDbPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.DB_PATH ?? ''
}

export function isRailwayEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.RAILWAY_PROJECT_ID || env.RAILWAY_ENVIRONMENT_ID || env.RAILWAY_SERVICE_ID)
}

export function hasRailwayEnvironmentId(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.RAILWAY_ENVIRONMENT_ID)
}

export function resolveCatalogSqliteOutputPath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.CATALOG_SQLITE_OUTPUT_PATH
}

export function resolveCatalogReleasePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.CATALOG_RELEASE_PATH
}

function parsePositiveInteger(value: string | undefined, defaultValue: number): number {
  if (value === undefined || value.trim() === '') return defaultValue
  const parsed = Number(value.trim())
  if (!Number.isInteger(parsed) || parsed <= 0) throw new ConfigurationError()
  return parsed
}

function parseBooleanFlag(value: string | undefined, allowWhitespace = false): boolean {
  if (value === undefined) return false
  const flag = allowWhitespace ? value.trim() : value
  if (allowWhitespace && flag === '') return false
  if (flag !== 'true' && flag !== 'false') throw new ConfigurationError()
  return flag === 'true'
}

function parseCodeSearchPacing(env: NodeJS.ProcessEnv): CodeSearchPacing {
  const mode = env.CODE_SEARCH_PACING ?? 'fixed'
  if (mode !== 'fixed' && mode !== 'adaptive') throw new ConfigurationError()
  const spacingMs = parsePositiveInteger(
    env.CODE_SEARCH_INTERVAL_MS,
    mode === 'adaptive' ? CODE_SEARCH_ADAPTIVE_START_MS : CODE_SEARCH_MIN_SPACING_MS,
  )
  if (spacingMs < CODE_SEARCH_MIN_SPACING_MS || spacingMs > CODE_SEARCH_MAX_SPACING_MS) throw new ConfigurationError()
  return { mode, spacingMs }
}

export function parseConfig(command: 'crawl' | 'publish', env: NodeJS.ProcessEnv): RuntimeConfig {
  if (!env.DB_PATH?.trim()) throw new ConfigurationError()
  const publishEnabled = parseBooleanFlag(env.PUBLISH_ENABLED)
  const repositorySearchEnabled = parseBooleanFlag(env.REPOSITORY_SEARCH_ENABLED)
  const repositorySearchMaxRequests = parsePositiveInteger(env.REPOSITORY_SEARCH_MAX_REQUESTS, DEFAULT_REPOSITORY_SEARCH_MAX_REQUESTS)
  const enrichmentMaxPendingCandidates = parsePositiveInteger(
    env.ENRICHMENT_MAX_PENDING_CANDIDATES,
    DEFAULT_ENRICHMENT_MAX_PENDING_CANDIDATES,
  )
  const readyRefreshMaxCandidates = parsePositiveInteger(env.READY_REFRESH_MAX_CANDIDATES, DEFAULT_READY_REFRESH_MAX_CANDIDATES)
  const reconcileExpiredGaps = parseBooleanFlag(env.RECONCILE_EXPIRED_GAPS, true)
  const credentials = telegramCredentials(env, publishEnabled)
  if (command === 'publish' && !publishEnabled) throw new ConfigurationError()
  const readToken = env.GITHUB_READ_TOKEN?.trim()
  if (command === 'crawl' && !readToken) throw new ConfigurationError()
  const publisher = publishEnabled ? publicationConfig(env, readToken) : {}
  return {
    dbPath: env.DB_PATH,
    codeSearchPacing: parseCodeSearchPacing(env),
    publishEnabled,
    repositorySearchEnabled,
    repositorySearchMaxRequests,
    reconcileExpiredGaps,
    enrichmentMaxPendingCandidates,
    readyRefreshMaxCandidates,
    ...(readToken === undefined ? {} : { readToken }),
    ...publisher,
    ...credentials,
  }
}
