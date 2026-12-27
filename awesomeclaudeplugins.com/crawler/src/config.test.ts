import { describe, expect, it } from 'bun:test'
import {
  hasRailwayEnvironmentId,
  isRailwayEnvironment,
  parseConfig,
  resolveCatalogReleasePath,
  resolveCatalogSqliteOutputPath,
  resolveDbPath,
} from './config.js'

const base = { DB_PATH: 'catalog.sqlite', GITHUB_READ_TOKEN: 'read-secret' }

describe('parseConfig', () => {
  it('defaults to a disabled pilot', () => {
    expect(parseConfig('crawl', base)).toMatchObject({ publishEnabled: false, repositorySearchEnabled: false, readToken: 'read-secret' })
  })

  it.each(['TRUE', '1', 'maybe', ''])('refuses invalid PUBLISH_ENABLED=%j', (value) => {
    expect(() => parseConfig('crawl', { ...base, PUBLISH_ENABLED: value })).toThrow(/configuration/)
  })

  it('requires an explicit repository-search opt-in', () => {
    expect(parseConfig('crawl', { ...base, REPOSITORY_SEARCH_ENABLED: 'true' }).repositorySearchEnabled).toBe(true)
    for (const value of ['TRUE', '1', 'yes', '']) {
      expect(() => parseConfig('crawl', { ...base, REPOSITORY_SEARCH_ENABLED: value })).toThrow(/configuration/)
    }
  })

  it.each(['PUBLISH_ENABLED', 'REPOSITORY_SEARCH_ENABLED'])('does not accept whitespace around %s even with valid credentials', (key) => {
    const env = {
      ...base,
      TELEGRAM_BOT_TOKEN: 'bot',
      TELEGRAM_CHAT_ID: 'chat',
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_BRANCH: 'main',
      GITHUB_PUBLISH_TOKEN: 'write',
    }
    for (const value of [' true ', ' false ', ' ']) {
      expect(() => parseConfig('crawl', { ...env, [key]: value })).toThrow(/configuration/)
    }
  })

  it('requires both Telegram credentials for production and refuses partial credentials in pilot', () => {
    expect(() => parseConfig('crawl', { ...base, PUBLISH_ENABLED: 'true' })).toThrow(/configuration/)
    expect(() => parseConfig('crawl', { ...base, TELEGRAM_CHAT_ID: 'chat' })).toThrow(/configuration/)
  })

  it('requires explicit repository, branch and separate write token before publication', () => {
    const env = { ...base, PUBLISH_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'bot', TELEGRAM_CHAT_ID: 'chat' }
    expect(() => parseConfig('publish', env)).toThrow(/configuration/)
    expect(
      parseConfig('publish', { ...env, GITHUB_REPOSITORY: 'owner/repo', GITHUB_BRANCH: 'main', GITHUB_PUBLISH_TOKEN: 'write' }),
    ).toMatchObject({
      owner: 'owner',
      repo: 'repo',
      branch: 'main',
      publishToken: 'write',
    })
    expect(() =>
      parseConfig('publish', { ...env, GITHUB_REPOSITORY: 'owner/repo', GITHUB_BRANCH: 'main', GITHUB_PUBLISH_TOKEN: 'read-secret' }),
    ).toThrow(/configuration/)
    expect(() => parseConfig('publish', { ...env, GITHUB_REPOSITORY: 'owner/repo', GITHUB_BRANCH: 'main' })).toThrow(/configuration/)
  })

  it('keeps fixed pacing by default and supports bounded adaptive and fixed profiles', () => {
    expect(parseConfig('crawl', base).codeSearchPacing).toEqual({ mode: 'fixed', spacingMs: 6200 })
    expect(parseConfig('crawl', { ...base, CODE_SEARCH_PACING: 'adaptive' }).codeSearchPacing).toEqual({
      mode: 'adaptive',
      spacingMs: 10000,
    })
    expect(parseConfig('crawl', { ...base, CODE_SEARCH_INTERVAL_MS: '8000' }).codeSearchPacing).toEqual({ mode: 'fixed', spacingMs: 8000 })
    for (const overrides of [
      { CODE_SEARCH_PACING: 'unknown' },
      { CODE_SEARCH_INTERVAL_MS: '6199' },
      { CODE_SEARCH_INTERVAL_MS: '20001' },
      { CODE_SEARCH_INTERVAL_MS: '8000.5' },
    ])
      expect(() => parseConfig('crawl', { ...base, ...overrides })).toThrow(/configuration/)
  })

  it('configures repository search request budget with default 120 and accepts valid positive integers', () => {
    expect(parseConfig('crawl', base).repositorySearchMaxRequests).toBe(120)
    expect(parseConfig('crawl', { ...base, REPOSITORY_SEARCH_MAX_REQUESTS: '50' }).repositorySearchMaxRequests).toBe(50)
    for (const invalid of ['0', '-10', 'abc', '12.5']) {
      expect(() => parseConfig('crawl', { ...base, REPOSITORY_SEARCH_MAX_REQUESTS: invalid })).toThrow(/configuration/)
    }
  })

  it('configures enrichment pending candidates cap with default 3000 and accepts valid positive integers', () => {
    expect(parseConfig('crawl', base).enrichmentMaxPendingCandidates).toBe(3000)
    expect(parseConfig('crawl', { ...base, ENRICHMENT_MAX_PENDING_CANDIDATES: '500' }).enrichmentMaxPendingCandidates).toBe(500)
    for (const invalid of ['0', '-5', 'foo', '1.5']) {
      expect(() => parseConfig('crawl', { ...base, ENRICHMENT_MAX_PENDING_CANDIDATES: invalid })).toThrow(/configuration/)
    }
  })

  it('caps the number of already-ready repositories refreshed per run and validates overrides', () => {
    expect(parseConfig('crawl', base).readyRefreshMaxCandidates).toBe(10000)
    expect(parseConfig('crawl', { ...base, READY_REFRESH_MAX_CANDIDATES: '2500' }).readyRefreshMaxCandidates).toBe(2500)
    for (const invalid of ['0', '-1', 'abc', '1.5']) {
      expect(() => parseConfig('crawl', { ...base, READY_REFRESH_MAX_CANDIDATES: invalid })).toThrow(/configuration/)
    }
  })

  it('allows blank RECONCILE_EXPIRED_GAPS to fall back to false', () => {
    expect(parseConfig('crawl', { ...base, RECONCILE_EXPIRED_GAPS: '' }).reconcileExpiredGaps).toBe(false)
  })

  it('resolves database, Railway, and catalog environment overrides through shared helpers', () => {
    expect(resolveDbPath({ DB_PATH: '/data/catalog.sqlite' })).toBe('/data/catalog.sqlite')
    expect(resolveDbPath({})).toBe('')
    expect(resolveDbPath()).toBe(process.env.DB_PATH ?? '')

    expect(isRailwayEnvironment({ RAILWAY_PROJECT_ID: 'project' })).toBe(true)
    expect(isRailwayEnvironment({ RAILWAY_ENVIRONMENT_ID: 'environment' })).toBe(true)
    expect(isRailwayEnvironment({ RAILWAY_SERVICE_ID: 'service' })).toBe(true)
    expect(isRailwayEnvironment({})).toBe(false)
    expect(isRailwayEnvironment()).toBe(
      Boolean(process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_SERVICE_ID),
    )

    expect(hasRailwayEnvironmentId({ RAILWAY_ENVIRONMENT_ID: 'environment' })).toBe(true)
    expect(hasRailwayEnvironmentId({ RAILWAY_PROJECT_ID: 'project' })).toBe(false)
    expect(hasRailwayEnvironmentId({})).toBe(false)
    expect(hasRailwayEnvironmentId()).toBe(Boolean(process.env.RAILWAY_ENVIRONMENT_ID))

    expect(resolveCatalogSqliteOutputPath({ CATALOG_SQLITE_OUTPUT_PATH: '/data/catalog.sqlite' })).toBe('/data/catalog.sqlite')
    expect(resolveCatalogSqliteOutputPath({})).toBeUndefined()
    expect(resolveCatalogSqliteOutputPath()).toBe(process.env.CATALOG_SQLITE_OUTPUT_PATH)
    expect(resolveCatalogReleasePath({ CATALOG_RELEASE_PATH: '/data/catalog-release.json' })).toBe('/data/catalog-release.json')
    expect(resolveCatalogReleasePath({})).toBeUndefined()
    expect(resolveCatalogReleasePath()).toBe(process.env.CATALOG_RELEASE_PATH)
  })

  it('configures gap reconciliation flag with default false and accepts boolean values', () => {
    expect(parseConfig('crawl', base).reconcileExpiredGaps).toBe(false)
    expect(parseConfig('crawl', { ...base, RECONCILE_EXPIRED_GAPS: 'true' }).reconcileExpiredGaps).toBe(true)
    expect(parseConfig('crawl', { ...base, RECONCILE_EXPIRED_GAPS: 'false' }).reconcileExpiredGaps).toBe(false)
    for (const invalid of ['1', 'yes', 'TRUE']) {
      expect(() => parseConfig('crawl', { ...base, RECONCILE_EXPIRED_GAPS: invalid })).toThrow(/configuration/)
    }
  })
})
