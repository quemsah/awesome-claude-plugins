import { Database } from 'bun:sqlite'
import { describe, expect, it, vi } from 'bun:test'
import { populateFixture } from '../../test/helpers/fixtureDb.js'
import { completeRepositoryHistory } from '../../test/repositorySearchFixture.js'
import { GitHubFatalError, type GitHubReader, GitHubTemporaryError } from '../github/client.js'
import type { GitHubGit } from '../publish/githubGit.js'
import { ShutdownError } from '../shutdown.js'
import { beginRun, getRun, getSetting, listRunErrors, setSetting } from '../storage/runs.js'
import { initializeSchema } from '../storage/schema.js'
import { executeCrawl, executePublish } from './execute.js'

const now = () => new Date('2026-09-23T12:00:00.000Z')
const range = [[0, 150]] as const
const reader: GitHubReader = {
  getPluginManifest: async () => ({ kind: 'not-found' }),
  searchRepositories: async () => ({ items: [], total_count: 0, incomplete_results: false }),
  searchCode: vi.fn(async () => ({ items: [], total_count: 0, incomplete_results: false })),
  getRepository: vi.fn(async (owner: string, repo: string) =>
    owner === 'alpha'
      ? {
          kind: 'found' as const,
          data: {
            html_url: `https://github.com/${owner}/${repo}`,
            name: repo,
            owner: { login: owner, html_url: `https://github.com/${owner}` },
            description: 'A repository',
            stargazers_count: 2,
            forks_count: 1,
            subscribers_count: 1,
            pushed_at: '2026-09-01T00:00:00Z',
          },
        }
      : { kind: 'not-found' as const },
  ),
  getMarketplace: vi.fn(async () => ({ kind: 'found' as const, data: { plugins: [] } })),
}

async function dbFixture() {
  const db = new Database(':memory:')
  initializeSchema(db)
  populateFixture(db)
  completeRepositoryHistory(db)
  return db
}

function notifier() {
  return {
    notifyStart: vi.fn(async () => {}),
    notifyDryRun: vi.fn(async () => {}),
    notifyFailure: vi.fn(async () => {}),
    notifySuccess: vi.fn(async () => {}),
  }
}

describe('orchestration', () => {
  it('persists health-check outcomes and includes deletions in draft and replayed publication summaries', async () => {
    const db = await dbFixture()
    try {
      const notify = notifier()
      const result = await executeCrawl(
        db,
        {
          ...reader,
          checkRepository: async (owner, repo) =>
            owner === 'alpha' ? { kind: 'found', data: { html_url: `https://github.com/${owner}/${repo}` } } : { kind: 'not-found' },
        },
        'health-report',
        { now, ranges: range, dryRun: true, notifier: notify },
      )
      expect(result.report.healthCheck).toEqual({ checked: 3, deleted: 2, renamed: 0, warnings: 0 })
      expect(JSON.parse(getSetting(db, 'run_report_health-report') ?? 'null').healthCheck).toEqual(result.report.healthCheck)
      expect(notify.notifyDryRun).toHaveBeenCalledWith(expect.objectContaining({ deletedCount: 4, healthCheck: result.report.healthCheck }))
      const git = {
        getBranchHead: async () => ({ sha: 'a'.repeat(40), treeSha: 'b'.repeat(40) }),
        createTree: async () => 'c'.repeat(40),
        createCommit: async () => 'd'.repeat(40),
        updateBranch: async () => {},
        isCommitReachable: async () => false,
      }
      const published = await executePublish(db, git, 'health-report', { now, notifier: notify, writeEnabled: true })
      expect(published.report?.healthCheck).toEqual(result.report.healthCheck)
      expect(notify.notifySuccess).toHaveBeenCalledWith(
        expect.objectContaining({ deletedCount: 4, healthCheck: result.report.healthCheck }),
      )
    } finally {
      db.close(true)
    }
  })

  it('persists and round-trips bounded source status without treating incomplete repo search as crawl failure', async () => {
    const db = await dbFixture()
    try {
      const log = vi.fn()
      const result = await executeCrawl(
        db,
        { ...reader, searchRepositories: async () => ({ items: [], total_count: 0, incomplete_results: true }) },
        'source-report',
        { now, ranges: range, dryRun: true, repositorySearchEnabled: true, log },
      )
      expect(result.report.discovery).toMatchObject({
        coverageScope: 'configured_query_catalog',
        sources: { code_search: { state: 'complete' }, repo_search: { state: 'incomplete', warnings: ['incomplete-results'] } },
      })
      const report = JSON.parse(getSetting(db, 'run_report_source-report') ?? 'null')
      expect(report.discovery).toEqual(result.report.discovery)
      report.discovery.sources.repo_search.pagesFetched = -1
      setSetting(db, 'run_report_source-report', JSON.stringify(report))
      await expect(executePublish(db, {} as GitHubGit, 'source-report', { now, writeEnabled: true, log })).rejects.toThrow(
        'Invalid stored crawl report',
      )
    } finally {
      db.close(true)
    }
  })

  it.each([
    null,
    { requests: -1, waitMs: 0, lastRemaining: null },
    { requests: 1, waitMs: 0, lastRemaining: null, retries: -1 },
    { requests: 1, waitMs: 0, lastRemaining: null, retryReasons: { unknown: 1 } },
  ])('rejects malformed stored repository search counters %j before publishing', async (bucket) => {
    const db = await dbFixture()
    try {
      await executeCrawl(db, reader, 'repo-metrics', { now, ranges: range, dryRun: true })
      const report = JSON.parse(getSetting(db, 'run_report_repo-metrics') ?? 'null')
      report.rateBuckets = {
        code_search: { requests: 0, waitMs: 0, lastRemaining: null },
        core: { requests: 0, waitMs: 0, lastRemaining: null },
        repo_search: bucket,
      }
      setSetting(db, 'run_report_repo-metrics', JSON.stringify(report))
      await expect(executePublish(db, {} as GitHubGit, 'repo-metrics', { now, writeEnabled: true })).rejects.toThrow(
        'Invalid stored GitHub rate report',
      )
    } finally {
      db.close(true)
    }
  })

  it('dry-run reads GitHub, persists a draft and never calls Git or announces publication', async () => {
    const db = await dbFixture()
    const notify = notifier()
    const git = { updateBranch: vi.fn() } as unknown as GitHubGit
    const result = await executeCrawl(db, reader, 'dry', { now, ranges: range, dryRun: true, git, notifier: notify })
    expect(result).toMatchObject({ status: 'draft', runId: 'dry' })
    expect(getRun(db, 'dry')).toMatchObject({ status: 'completed', draft_id: 8, draft_size: 1 })
    expect(notify.notifyStart).toHaveBeenCalledOnce()
    expect(notify.notifyDryRun).toHaveBeenCalledOnce()
    expect(notify.notifyDryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        progress: expect.objectContaining({
          repositories: expect.objectContaining({ total: 1, publishable: 1, pendingThisRun: null }),
          publication: { lastPublishedSize: 3, currentPublishableSize: 1, delta: -2 },
        }),
      }),
    )
    expect(notify.notifySuccess).not.toHaveBeenCalled()
    expect(git.updateBranch).not.toHaveBeenCalled()
    expect(db.prepare('SELECT COUNT(*) AS n FROM stats').get()).toEqual({ n: 2 })
    db.close(true)
  })

  it('exposes and persists all crawl outcomes, failure categories and GitHub bucket usage', async () => {
    const db = await dbFixture()
    const notify = notifier()
    const rateBuckets = {
      code_search: { requests: 2, waitMs: 700, lastRemaining: 8 },
      core: { requests: 9, waitMs: 3000, lastRemaining: 4900 },
    }
    try {
      const result = await executeCrawl(db, reader, 'report', {
        now,
        ranges: range,
        dryRun: true,
        notifier: notify,
        rateBuckets: () => rateBuckets,
      })
      expect(result).toMatchObject({
        report: {
          discovery: { successfulRanges: 3 },
          enrichment: { updated: 1, deleted404: 2, deletedBlankUrl: 2 },
          errorCategories: {},
          rateBuckets,
        },
      })
      expect(result.report.durationMs).toEqual(expect.any(Number))
      const report = JSON.parse(getSetting(db, 'run_report_report') ?? 'null')
      expect(report).toMatchObject(result.report)
      expect(notify.notifyDryRun).toHaveBeenCalledWith(
        expect.objectContaining({
          enrichment: result.report.enrichment,
          errorCategories: {},
          rateBuckets,
          durationMs: result.report.durationMs,
        }),
      )
    } finally {
      db.close(true)
    }
  })

  it('reports failures with a safe category and records them without a Git write', async () => {
    const db = await dbFixture()
    const notify = notifier()
    const failing: GitHubReader = {
      ...reader,
      searchCode: async () => {
        throw new GitHubTemporaryError('read-secret inside body', 503)
      },
      getPluginManifest: async () => ({ kind: 'not-found' }),
      searchRepositories: async () => {
        throw new GitHubTemporaryError('read-secret inside body', 503)
      },
    }
    await expect(executeCrawl(db, failing, 'failed', { now, ranges: range, dryRun: true, notifier: notify })).rejects.toThrow()
    expect(getRun(db, 'failed')?.status).toBe('failed')
    expect(notify.notifyFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'no_successful_ranges',
        problematicRanges: [
          'marketplace_filename_path size:0..150',
          'marketplace_path_literal size:0..150',
          'plugin_filename_path size:0..150',
        ],
      }),
    )
    expect(JSON.stringify(listRunErrors(db, 'failed'))).not.toContain('read-secret')
    db.close(true)
  })

  it('preserves a completed draft after publish notification failure and never repeats a Git write', async () => {
    const db = await dbFixture()
    const rateBuckets = {
      code_search: { requests: 3, waitMs: 500, lastRemaining: 7 },
      repo_search: { requests: 2, waitMs: 2_000, lastRemaining: 28, retries: 1, retryWaitMs: 4_000, retryReasons: { network: 1 } },
      core: { requests: 11, waitMs: 1000, lastRemaining: 4800 },
    }
    await executeCrawl(db, reader, 'prepared', { now, ranges: range, dryRun: true, rateBuckets: () => rateBuckets })
    const git = {
      getBranchHead: vi.fn(async () => ({ sha: 'a'.repeat(40), treeSha: 'b'.repeat(40) })),
      createTree: vi.fn(async () => 'c'.repeat(40)),
      createCommit: vi.fn(async () => 'd'.repeat(40)),
      updateBranch: vi.fn(async () => {}),
      isCommitReachable: vi.fn(async () => false),
    }
    const notify = notifier()
    notify.notifySuccess.mockRejectedValueOnce(new Error('bot-secret'))
    const log = vi.fn()
    const result = await executePublish(db, git, 'prepared', { now, notifier: notify, log, writeEnabled: true })
    expect(result).toMatchObject({ status: 'published', sha: 'd'.repeat(40) })
    expect(result.report).toMatchObject({
      discovery: { successfulRanges: 3 },
      enrichment: { updated: 1 },
      warningCount: 0,
      errorCategories: {},
      rateBuckets,
    })
    expect(getRun(db, 'prepared')?.status).toBe('published')
    expect(listRunErrors(db, 'prepared')).toContainEqual(expect.objectContaining({ phase: 'notify', error_type: 'delivery_failed' }))
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ phase: 'notify', category: 'delivery_failed' }))
    expect(git.updateBranch).toHaveBeenCalledOnce()
    expect(notify.notifySuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        deletedCount: 4,
        rateBuckets,
        confirmedGitSha: 'd'.repeat(40),
        progress: expect.objectContaining({
          repositories: expect.objectContaining({ total: 1, publishable: 1 }),
          publication: { lastPublishedSize: 3, currentPublishableSize: 1, delta: -2 },
        }),
      }),
    )
    db.close(true)
  })

  it('replays a two-family report and normalizes missing standalone source counters', async () => {
    const db = await dbFixture()
    try {
      await executeCrawl(db, reader, 'two-family', { now, ranges: range, dryRun: true })
      const report = JSON.parse(getSetting(db, 'run_report_two-family') ?? 'null')
      report.discovery.successfulRanges -= report.discovery.families.plugin_filename_path.successfulRanges
      delete report.discovery.families.plugin_filename_path
      for (const source of ['code_search', 'repo_search']) delete report.discovery.sources[source].acceptedStandalonePlugins
      setSetting(db, 'run_report_two-family', JSON.stringify(report))
      const git: GitHubGit = {
        getBranchHead: vi.fn(async () => ({ sha: 'a'.repeat(40), treeSha: 'b'.repeat(40) })),
        createTree: vi.fn(async () => 'c'.repeat(40)),
        createCommit: vi.fn(async () => 'd'.repeat(40)),
        updateBranch: vi.fn(async () => {}),
        isCommitReachable: vi.fn(async () => false),
      }
      const result = await executePublish(db, git, 'two-family', { now, writeEnabled: true })
      expect(result.report?.discovery?.families.plugin_filename_path).toEqual({ successfulRanges: 0, warningCount: 0 })
      expect(result.report?.discovery?.sources?.code_search.acceptedStandalonePlugins).toBe(0)
      expect(result.report?.discovery?.sources?.repo_search.acceptedStandalonePlugins).toBe(0)
      expect(result.report?.discovery?.successfulRanges).toBe(report.discovery.successfulRanges)
    } finally {
      db.close(true)
    }
  })

  it('reads legacy stored reports and maps their discovery counts to the original family', async () => {
    const db = await dbFixture()
    await executeCrawl(db, reader, 'legacy-report', { now, ranges: range, dryRun: true })
    const report = JSON.parse(getSetting(db, 'run_report_legacy-report') ?? 'null')
    report.discovery = {
      newUrls: 2,
      existingUrls: 3,
      successfulRanges: 4,
      warningCount: 1,
      warnings: [{ range: [10, 20], category: 'temporary-error' }],
    }
    report.warningCount = 1
    report.errorCategories = { 'temporary-error': 1 }
    setSetting(db, 'run_report_legacy-report', JSON.stringify(report))

    const git: GitHubGit = {
      getBranchHead: vi.fn(async () => ({ sha: 'a'.repeat(40), treeSha: 'b'.repeat(40) })),
      createTree: vi.fn(async () => 'c'.repeat(40)),
      createCommit: vi.fn(async () => 'd'.repeat(40)),
      updateBranch: vi.fn(async () => {}),
      isCommitReachable: vi.fn(async () => false),
    }
    const result = await executePublish(db, git, 'legacy-report', { now, writeEnabled: true })

    expect(result.report?.discovery).toEqual({
      newUrls: 2,
      existingUrls: 3,
      successfulRanges: 4,
      warningCount: 1,
      warnings: [{ range: [10, 20], category: 'temporary-error', query_family: 'marketplace_filename_path' }],
      families: {
        marketplace_filename_path: { successfulRanges: 4, warningCount: 1 },
        marketplace_path_literal: { successfulRanges: 0, warningCount: 0 },
        plugin_filename_path: { successfulRanges: 0, warningCount: 0 },
      },
    })
    db.close(true)
  })

  it('rejects a stored family report whose warning references an unknown query family', async () => {
    const db = await dbFixture()
    await executeCrawl(db, reader, 'invalid-family-warning', { now, ranges: range, dryRun: true })
    const report = JSON.parse(getSetting(db, 'run_report_invalid-family-warning') ?? 'null')
    report.discovery.warningCount = 1
    report.discovery.warnings = [{ range: [0, 10], category: 'temporary-error', query_family: 'unknown' }]
    report.discovery.families.marketplace_filename_path.warningCount = 1
    report.warningCount = 1
    report.errorCategories = { 'temporary-error': 1 }
    setSetting(db, 'run_report_invalid-family-warning', JSON.stringify(report))
    const git: GitHubGit = {
      getBranchHead: vi.fn(async () => ({ sha: 'a'.repeat(40), treeSha: 'b'.repeat(40) })),
      createTree: vi.fn(async () => 'c'.repeat(40)),
      createCommit: vi.fn(async () => 'd'.repeat(40)),
      updateBranch: vi.fn(async () => {}),
      isCommitReachable: vi.fn(async () => false),
    }

    await expect(executePublish(db, git, 'invalid-family-warning', { now, writeEnabled: true })).rejects.toThrow(
      'Invalid stored crawl report',
    )
    db.close(true)
  })

  it('rejects a stored discovery report whose family totals do not match its aggregates', async () => {
    const db = await dbFixture()
    await executeCrawl(db, reader, 'invalid-family-counts', { now, ranges: range, dryRun: true })
    const report = JSON.parse(getSetting(db, 'run_report_invalid-family-counts') ?? 'null')
    report.discovery.successfulRanges++
    setSetting(db, 'run_report_invalid-family-counts', JSON.stringify(report))
    const git: GitHubGit = {
      getBranchHead: vi.fn(async () => ({ sha: 'a'.repeat(40), treeSha: 'b'.repeat(40) })),
      createTree: vi.fn(async () => 'c'.repeat(40)),
      createCommit: vi.fn(async () => 'd'.repeat(40)),
      updateBranch: vi.fn(async () => {}),
      isCommitReachable: vi.fn(async () => false),
    }

    await expect(executePublish(db, git, 'invalid-family-counts', { now, writeEnabled: true })).rejects.toThrow(
      'Invalid stored crawl report',
    )
    db.close(true)
  })

  it('rejects a stored discovery report with unknown family keys', async () => {
    const db = await dbFixture()
    await executeCrawl(db, reader, 'invalid-family-key', { now, ranges: range, dryRun: true })
    const report = JSON.parse(getSetting(db, 'run_report_invalid-family-key') ?? 'null')
    report.discovery.families.unexpected = { successfulRanges: 0, warningCount: 0 }
    setSetting(db, 'run_report_invalid-family-key', JSON.stringify(report))
    const git: GitHubGit = {
      getBranchHead: vi.fn(async () => ({ sha: 'a'.repeat(40), treeSha: 'b'.repeat(40) })),
      createTree: vi.fn(async () => 'c'.repeat(40)),
      createCommit: vi.fn(async () => 'd'.repeat(40)),
      updateBranch: vi.fn(async () => {}),
      isCommitReachable: vi.fn(async () => false),
    }

    await expect(executePublish(db, git, 'invalid-family-key', { now, writeEnabled: true })).rejects.toThrow('Invalid stored crawl report')
    db.close(true)
  })

  it('publishes even when the optional Telegram progress snapshot cannot be collected', async () => {
    const db = await dbFixture()
    await executeCrawl(db, reader, 'prepared-progress-failure', { now, ranges: range, dryRun: true })
    const git: GitHubGit = {
      getBranchHead: vi.fn(async () => ({ sha: 'a'.repeat(40), treeSha: 'b'.repeat(40) })),
      createTree: vi.fn(async () => 'c'.repeat(40)),
      createCommit: vi.fn(async () => 'd'.repeat(40)),
      updateBranch: vi.fn(async () => {}),
      isCommitReachable: vi.fn(async () => false),
    }
    const notify = notifier()
    const log = vi.fn()
    const originalPrepare = db.prepare.bind(db)
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql.includes('SELECT COUNT(*) AS total, MAX(updatedAt) AS latestUpdatedAt FROM repositories')) {
        throw new Error('progress snapshot unavailable')
      }
      return originalPrepare(sql)
    })

    await expect(
      executePublish(db, git, 'prepared-progress-failure', { now, notifier: notify, log, writeEnabled: true }),
    ).resolves.toMatchObject({ status: 'published', sha: 'd'.repeat(40) })

    expect(git.updateBranch).toHaveBeenCalledOnce()
    expect(getRun(db, 'prepared-progress-failure')?.status).toBe('published')
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'notify', category: 'progress_snapshot_failed', runId: 'prepared-progress-failure' }),
    )
    expect(notify.notifySuccess).toHaveBeenCalledWith(expect.objectContaining({ confirmedGitSha: 'd'.repeat(40) }))
    const successSummary = (notify.notifySuccess.mock.calls as unknown as [[Record<string, unknown>]])[0][0]
    expect(successSummary).not.toHaveProperty('progress')
    db.close(true)
  })

  it('sends a dry-run notification without progress when progress inspection fails', async () => {
    const db = await dbFixture()
    const notify = notifier()
    const log = vi.fn()
    const originalPrepare = db.prepare.bind(db)
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql.includes('SELECT COUNT(*) AS total, MAX(updatedAt) AS latestUpdatedAt FROM repositories')) {
        throw new Error('progress snapshot unavailable')
      }
      return originalPrepare(sql)
    })

    await expect(
      executeCrawl(db, reader, 'dry-progress-failure', { now, ranges: range, dryRun: true, notifier: notify, log }),
    ).resolves.toMatchObject({ status: 'draft' })

    expect(notify.notifyDryRun).toHaveBeenCalledOnce()
    const dryRunSummary = (notify.notifyDryRun.mock.calls as unknown as [[Record<string, unknown>]])[0][0]
    expect(dryRunSummary).not.toHaveProperty('progress')
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'notify', category: 'progress_snapshot_failed', runId: 'dry-progress-failure' }),
    )
    db.close(true)
  })

  it('sends a failure notification without progress when progress inspection fails', async () => {
    const db = await dbFixture()
    const notify = notifier()
    const log = vi.fn()
    const originalPrepare = db.prepare.bind(db)
    vi.spyOn(db, 'prepare').mockImplementation((sql) => {
      if (sql.includes('SELECT COUNT(*) AS total, MAX(updatedAt) AS latestUpdatedAt FROM repositories')) {
        throw new Error('progress snapshot unavailable')
      }
      return originalPrepare(sql)
    })
    const failing: GitHubReader = {
      ...reader,
      searchCode: async () => {
        throw new GitHubTemporaryError('read-secret', 503)
      },
      getPluginManifest: async () => ({ kind: 'not-found' }),
      searchRepositories: async () => {
        throw new GitHubTemporaryError('read-secret', 503)
      },
    }

    await expect(
      executeCrawl(db, failing, 'failed-progress-failure', { now, ranges: range, dryRun: true, notifier: notify, log }),
    ).rejects.toThrow()

    expect(notify.notifyFailure).toHaveBeenCalledOnce()
    const failureSummary = (notify.notifyFailure.mock.calls as unknown as [[Record<string, unknown>]])[0][0]
    expect(failureSummary).not.toHaveProperty('progress')
    expect(failureSummary).toMatchObject({ reason: 'no_successful_ranges' })
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ phase: 'notify', category: 'progress_snapshot_failed', runId: 'failed-progress-failure' }),
    )
    db.close(true)
  })

  it('records start and failure notification errors as categories without masking the crawl failure', async () => {
    const db = await dbFixture()
    const notify = notifier()
    notify.notifyStart.mockRejectedValueOnce(new Error('start contains bot-token'))
    notify.notifyFailure.mockRejectedValueOnce(new Error('failure contains bot-token'))
    const log = vi.fn()
    const failing: GitHubReader = {
      ...reader,
      searchCode: async () => {
        throw new GitHubTemporaryError('read-secret', 503)
      },
      getPluginManifest: async () => ({ kind: 'not-found' }),
      searchRepositories: async () => {
        throw new GitHubTemporaryError('read-secret', 503)
      },
    }
    await expect(
      executeCrawl(db, failing, 'failed-notify', { now, ranges: range, dryRun: true, notifier: notify, log }),
    ).rejects.toMatchObject({
      category: 'no_successful_ranges',
    })
    expect(getRun(db, 'failed-notify')?.status).toBe('failed')
    expect(listRunErrors(db, 'failed-notify').filter((row) => row.phase === 'notify')).toHaveLength(2)
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ phase: 'notify', category: 'delivery_failed' }))
    expect(JSON.stringify(listRunErrors(db, 'failed-notify'))).not.toMatch(/bot-token|read-secret/)
    db.close(true)
  })

  it('refuses changed drafts without invoking Git and notifies failure', async () => {
    const db = await dbFixture()
    await executeCrawl(db, reader, 'prepared', { now, ranges: range, dryRun: true })
    db.prepare('UPDATE stats SET size = size + 1 WHERE id = 2').run()
    const git = { getBranchHead: vi.fn() } as unknown as GitHubGit
    const notify = notifier()
    await expect(executePublish(db, git, 'prepared', { now, notifier: notify, writeEnabled: true })).rejects.toMatchObject({
      category: 'snapshot_changed',
    })
    expect(git.getBranchHead).not.toHaveBeenCalled()
    expect(notify.notifyFailure).toHaveBeenCalledOnce()
    db.close(true)
  })

  it('rejects a corrupt stored report before performing any Git write', async () => {
    const db = await dbFixture()
    try {
      await executeCrawl(db, reader, 'prepared', { now, ranges: range, dryRun: true })
      setSetting(db, 'run_report_prepared', 'not JSON')
      const git = { getBranchHead: vi.fn() } as unknown as GitHubGit
      await expect(executePublish(db, git, 'prepared', { now, writeEnabled: true })).rejects.toThrow()
      expect(git.getBranchHead).not.toHaveBeenCalled()
      expect(getRun(db, 'prepared')?.status).toBe('completed')
    } finally {
      db.close(true)
    }
  })

  it('refuses publication while another crawl is active, without even reading Git', async () => {
    const db = await dbFixture()
    await executeCrawl(db, reader, 'prepared', { now, ranges: range, dryRun: true })
    beginRun(db, 'ongoing', '2026-09-23T12:01:00.000Z')
    const git = {
      getBranchHead: vi.fn(),
      isCommitReachable: vi.fn(),
      createTree: vi.fn(),
      createCommit: vi.fn(),
      updateBranch: vi.fn(),
    } as unknown as GitHubGit
    const notify = notifier()
    const log = vi.fn()

    await expect(executePublish(db, git, 'prepared', { now, notifier: notify, log, writeEnabled: true })).rejects.toMatchObject({
      category: 'active_run',
    })
    expect(git.getBranchHead).not.toHaveBeenCalled()
    expect(git.isCommitReachable).not.toHaveBeenCalled()
    expect(git.createTree).not.toHaveBeenCalled()
    expect(git.createCommit).not.toHaveBeenCalled()
    expect(git.updateBranch).not.toHaveBeenCalled()
    expect(notify.notifyFailure).toHaveBeenCalledWith(expect.objectContaining({ reason: 'active_run', runId: 'prepared' }))
    expect(listRunErrors(db, 'prepared')).toContainEqual(expect.objectContaining({ phase: 'publish', error_type: 'active_run' }))
    expect(getRun(db, 'ongoing')?.status).toBe('running')
    db.close(true)
  })

  it('blocks a crawl that tries to begin while publication reads Git', async () => {
    const db = await dbFixture()
    await executeCrawl(db, reader, 'prepared', { now, ranges: range, dryRun: true })
    const git: GitHubGit = {
      getBranchHead: vi.fn(async () => {
        expect(() => beginRun(db, 'late-run', '2026-09-23T12:01:00.000Z')).toThrow()
        return { sha: 'a'.repeat(40), treeSha: 'b'.repeat(40) }
      }),
      createTree: vi.fn(async () => 'c'.repeat(40)),
      createCommit: vi.fn(async () => 'd'.repeat(40)),
      updateBranch: vi.fn(async () => {}),
      isCommitReachable: vi.fn(async () => false),
    }
    const notify = notifier()
    await expect(executePublish(db, git, 'prepared', { now, notifier: notify, log: vi.fn(), writeEnabled: true })).resolves.toMatchObject({
      status: 'published',
    })
    expect(git.updateBranch).toHaveBeenCalledOnce()
    expect(notify.notifySuccess).toHaveBeenCalledOnce()
    expect(getRun(db, 'late-run')).toBeNull()
    db.close(true)
  })
})

it('does not record a notification delivery failure when shutdown cancels the failure notification', async () => {
  const db = await dbFixture()
  const shutdown = new AbortController()
  const notify = notifier()
  notify.notifyFailure.mockRejectedValueOnce(new ShutdownError())
  const terminatingReader: GitHubReader = {
    ...reader,
    searchCode: async () => {
      shutdown.abort()
      return { items: [], total_count: 0, incomplete_results: false }
    },
  }

  await expect(
    executeCrawl(db, terminatingReader, 'shutdown-notify', {
      now,
      ranges: range,
      dryRun: true,
      notifier: notify,
      signal: shutdown.signal,
    }),
  ).rejects.toMatchObject({ category: 'terminated' })

  expect(getRun(db, 'shutdown-notify')).toMatchObject({ status: 'failed', last_error: 'terminated' })
  expect(listRunErrors(db, 'shutdown-notify').filter((row) => row.phase === 'notify')).toHaveLength(0)
  db.close(true)
})

it('keeps the publication lease when shutdown arrives after a candidate commit but before the Git ref update', async () => {
  const db = await dbFixture()
  await executeCrawl(db, reader, 'shutdown-publish', { now, ranges: range, dryRun: true })
  const shutdown = new AbortController()
  const pending = 'd'.repeat(40)
  const git: GitHubGit = {
    getBranchHead: vi.fn(async () => ({ sha: 'a'.repeat(40), treeSha: 'b'.repeat(40) })),
    createTree: vi.fn(async () => 'c'.repeat(40)),
    createCommit: vi.fn(async () => {
      shutdown.abort()
      return pending
    }),
    updateBranch: vi.fn(async () => {}),
    isCommitReachable: vi.fn(async () => false),
  }

  await expect(
    executePublish(db, git, 'shutdown-publish', {
      now,
      signal: shutdown.signal,
      writeEnabled: true,
      log: vi.fn(),
    }),
  ).rejects.toMatchObject({ category: 'terminated' })

  expect(git.updateBranch).not.toHaveBeenCalled()
  expect(getRun(db, 'shutdown-publish')).toMatchObject({
    status: 'completed',
    pending_commit_sha: pending,
  })
  expect(db.prepare('SELECT run_id FROM publication_lease').get()).toEqual({ run_id: 'shutdown-publish' })
  expect(db.prepare("SELECT COUNT(*) AS n FROM stats WHERE run_id = 'shutdown-publish'").get()).toEqual({ n: 0 })
  db.close(true)
})

it('preserves shutdown as terminated when Git branch-head retrieval aborts', async () => {
  const db = await dbFixture()
  await executeCrawl(db, reader, 'shutdown-head', { now, ranges: range, dryRun: true })
  const git: GitHubGit = {
    getBranchHead: vi.fn(async () => {
      throw new ShutdownError()
    }),
    createTree: vi.fn(async () => 'c'.repeat(40)),
    createCommit: vi.fn(async () => 'd'.repeat(40)),
    updateBranch: vi.fn(async () => {}),
    isCommitReachable: vi.fn(async () => false),
  }

  await expect(executePublish(db, git, 'shutdown-head', { now, writeEnabled: true, log: vi.fn() })).rejects.toMatchObject({
    category: 'terminated',
  })

  expect(git.createTree).not.toHaveBeenCalled()
  expect(git.createCommit).not.toHaveBeenCalled()
  expect(git.updateBranch).not.toHaveBeenCalled()
  expect(listRunErrors(db, 'shutdown-head')).toContainEqual(expect.objectContaining({ phase: 'publish', error_type: 'terminated' }))
  db.close(true)
})

it('retains the completed draft when no publication writer is configured', async () => {
  const db = await dbFixture()
  const notify = notifier()
  try {
    await expect(executeCrawl(db, reader, 'no-writer', { now, ranges: range, dryRun: false, notifier: notify })).rejects.toThrow()
    expect(getRun(db, 'no-writer')).toMatchObject({ status: 'completed' })
    expect(notify.notifyFailure).toHaveBeenCalledTimes(1)
    expect(notify.notifySuccess).not.toHaveBeenCalled()
  } finally {
    db.close(true)
  }
})

it('handles failed progress samples and notification delivery without interrupting the crawl', async () => {
  const db = await dbFixture()
  vi.useFakeTimers()
  try {
    let elapsed = 0
    const clock = () => new Date(now().getTime() + elapsed)
    const advance = (minutes: number) => {
      elapsed += minutes * 60_000
      vi.advanceTimersByTime(minutes * 60_000)
    }
    const log = vi.fn<NonNullable<Parameters<typeof executeCrawl>[3]['log']>>((event) => {
      if (event.event === 'crawl.phase_started') advance(event.phase === 'enrichment' ? 25 : 5)
      if (event.event === 'crawl.completed') advance(5)
    })
    const rateBuckets = {
      code_search: { requests: 2, waitMs: 700, lastRemaining: 8 },
      repo_search: { requests: 3, waitMs: 100, lastRemaining: 27 },
      core: { requests: 9, waitMs: 3000, lastRemaining: 4900 },
    }
    let failedSample = false
    const notify = notifier()
    notify.notifyDryRun.mockRejectedValueOnce(new Error('delivery failed'))
    notify.notifyStart.mockImplementation(async () => {
      advance(5)
    })
    const result = await executeCrawl(db, reader, 'periodic-progress', {
      now: clock,
      ranges: range,
      dryRun: true,
      notifier: notify,
      log,
      rateBuckets: () => {
        if (!failedSample && elapsed >= 10 * 60_000) {
          failedSample = true
          throw new Error('rate sample unavailable')
        }
        return rateBuckets
      },
    })
    expect(result.status).toBe('draft')
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'crawl.progress_unavailable', category: 'progress_snapshot_mismatch', phase: 'startup' }),
    )
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'crawl.progress_unavailable', category: 'progress_snapshot_failed' }))
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'crawl.progress', phase: 'enrichment', rateBuckets }))
    expect(listRunErrors(db, 'periodic-progress')).toContainEqual(
      expect.objectContaining({ phase: 'notify', error_type: 'delivery_failed' }),
    )
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'crawl.progress', phase: 'enrichment' }))
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'crawl.progress', phase: 'finalize' }))
    const calls = log.mock.calls.length
    advance(10)
    expect(log.mock.calls).toHaveLength(calls)
  } finally {
    vi.useRealTimers()
    db.close(true)
  }
})

it('records a publication failure after the crawl draft is complete', async () => {
  const db = await dbFixture()
  const notify = notifier()
  const git: GitHubGit = {
    getBranchHead: vi.fn(async () => {
      throw new GitHubFatalError('bad credentials', 401)
    }),
    createTree: vi.fn(async () => 'c'.repeat(40)),
    createCommit: vi.fn(async () => 'd'.repeat(40)),
    updateBranch: vi.fn(async () => {}),
    isCommitReachable: vi.fn(async () => false),
  }
  try {
    await expect(
      executeCrawl(db, reader, 'publish-failure', { now, ranges: range, dryRun: false, git, notifier: notify }),
    ).rejects.toThrow()
    expect(getRun(db, 'publish-failure')).toMatchObject({ status: 'completed' })
    expect(listRunErrors(db, 'publish-failure')).toContainEqual(expect.objectContaining({ phase: 'publish' }))
    expect(git.updateBranch).not.toHaveBeenCalled()
    expect(notify.notifyFailure).toHaveBeenCalled()
  } finally {
    db.close(true)
  }
})

it('persists a post-crawl reporting failure without discarding the prepared draft', async () => {
  const db = await dbFixture()
  const notify = notifier()
  const rateBuckets = vi.fn(() => ({
    code_search: { requests: 2, waitMs: 0, lastRemaining: 8 },
    core: { requests: 9, waitMs: 0, lastRemaining: 4900 },
  }))
  rateBuckets.mockImplementationOnce(() => {
    throw new Error('report unavailable')
  })
  try {
    await expect(
      executeCrawl(db, reader, 'report-failure', { now, ranges: range, dryRun: true, notifier: notify, rateBuckets }),
    ).rejects.toThrow('report unavailable')
    expect(getRun(db, 'report-failure')).toMatchObject({ status: 'completed' })
    expect(listRunErrors(db, 'report-failure')).toContainEqual(expect.objectContaining({ phase: 'publish' }))
    expect(notify.notifyFailure).toHaveBeenCalledTimes(1)
    expect(notify.notifyDryRun).not.toHaveBeenCalled()
  } finally {
    db.close(true)
  }
})

it('reports periodic progress in each crawl phase and clears the interval after completion', async () => {
  const db = await dbFixture()
  vi.useFakeTimers()
  try {
    let elapsed = 0
    const clock = () => new Date(now().getTime() + elapsed)
    const advance = (minutes: number) => {
      elapsed += minutes * 60_000
      vi.advanceTimersByTime(minutes * 60_000)
    }
    const log = vi.fn<NonNullable<Parameters<typeof executeCrawl>[3]['log']>>((event) => {
      if (event.event === 'crawl.phase_started') advance(event.phase === 'enrichment' ? 25 : 5)
      if (event.event === 'crawl.completed') advance(5)
    })
    const notify = notifier()
    notify.notifyStart.mockImplementation(async () => {
      advance(5)
    })
    const result = await executeCrawl(db, reader, 'periodic-progress', {
      now: clock,
      ranges: range,
      dryRun: true,
      notifier: notify,
      log,
    })
    expect(result.status).toBe('draft')
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'crawl.progress_unavailable', category: 'progress_snapshot_mismatch', phase: 'startup' }),
    )
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'crawl.progress', phase: 'discovery', newRepositories: 0 }))
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'crawl.progress', phase: 'enrichment' }))
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: 'crawl.progress', phase: 'finalize' }))
    const calls = log.mock.calls.length
    advance(10)
    expect(log.mock.calls).toHaveLength(calls)
  } finally {
    vi.useRealTimers()
    db.close(true)
  }
})
