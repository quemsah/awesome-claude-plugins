/** biome-ignore-all lint/style/useNamingConvention: Test assertion mirrors catalog field names. */

import { describe, expect, it } from 'bun:test'
import { type CatalogRepo, compareCatalogRepos, formatCatalogRepo, getCanonicalCatalogRepos, searchCatalogRepos } from './catalog.ts'
import { createCatalogSearchIndex } from './fuzzySearch.ts'
import { isArchivedRepo } from './repoMetadata.ts'

function repoKey(repo: CatalogRepo) {
  return `${repo.owner}/${repo.repo_name}`
}

function relevanceScores(query: string) {
  return new Map(
    createCatalogSearchIndex(getCanonicalCatalogRepos())
      .search(query, 'stars-desc', 0, 500)
      .matches.map((result) => [repoKey(result.item), result.score ?? Number.POSITIVE_INFINITY])
  )
}

function pluginSignal(repo: CatalogRepo) {
  return (repo.plugins_count ?? 0) * Math.log10((repo.stargazers_count ?? 0) + 10)
}

describe('searchCatalogRepos', () => {
  it('uses the small catalog fixture in unit tests', () => {
    const repos = getCanonicalCatalogRepos()

    expect(repos.length).toBeLessThan(100)
    expect(repos).toEqual(expect.arrayContaining([expect.objectContaining({ owner: 'ykdojo', repo_name: 'claude-code-tips' })]))
    expect(
      repos.filter((repo) => repo.owner?.toLowerCase() === 'fixture-org' && repo.repo_name?.toLowerCase() === 'claude-plugin-00')
    ).toHaveLength(1)
  })

  it('keeps review-needed canonical records discoverable', () => {
    const results = searchCatalogRepos('lean-playground', 'stars-desc')

    expect(results.repos).toEqual(expect.arrayContaining([expect.objectContaining({ owner: 'todorkolev', repo_name: 'lean-playground' })]))
  })

  it('does not let one sort order leak into the next request for the same query', () => {
    const starsBefore = searchCatalogRepos('claude', 'stars-desc').repos

    searchCatalogRepos('claude', 'forks-desc')
    searchCatalogRepos('claude', 'plugins-desc')

    expect(searchCatalogRepos('claude', 'stars-desc').repos).toEqual(starsBefore)
  })

  it('uses the selected metric before search relevance for searched results', () => {
    const query = 'claude'
    const pageSize = 200

    const stars = searchCatalogRepos(query, 'stars-desc', 0, pageSize).repos
    const forks = searchCatalogRepos(query, 'forks-desc', 0, pageSize).repos
    const plugins = searchCatalogRepos(query, 'plugins-desc', 0, pageSize).repos

    for (let index = 1; index < stars.length; index += 1) {
      const previous = stars.at(index - 1)
      const current = stars.at(index)
      if (!(previous && current)) throw new Error('Expected adjacent repositories in star-sorted results')
      expect(previous.stargazers_count ?? 0).toBeGreaterThanOrEqual(current.stargazers_count ?? 0)
    }
    for (let index = 1; index < forks.length; index += 1) {
      const previous = forks.at(index - 1)
      const current = forks.at(index)
      if (!(previous && current)) throw new Error('Expected adjacent repositories in fork-sorted results')
      expect(previous.forks_count ?? 0).toBeGreaterThanOrEqual(current.forks_count ?? 0)
    }
    for (let index = 1; index < plugins.length; index += 1) {
      const previous = plugins.at(index - 1)
      const current = plugins.at(index)
      if (!(previous && current)) throw new Error('Expected adjacent repositories in plugin-sorted results')
      expect(pluginSignal(previous)).toBeGreaterThanOrEqual(pluginSignal(current))
    }
  })

  it('uses search relevance only after the selected sort keys tie', () => {
    const query = 'claude'
    const scores = relevanceScores(query)
    const pageSize = 500

    const cases = [
      {
        repos: searchCatalogRepos(query, 'stars-desc', 0, pageSize).repos,
        keys: (repo: CatalogRepo) => [repo.stargazers_count ?? 0, repo.description?.trim() ? 1 : 0],
      },
      {
        repos: searchCatalogRepos(query, 'forks-desc', 0, pageSize).repos,
        keys: (repo: CatalogRepo) => [repo.forks_count ?? 0],
      },
      {
        repos: searchCatalogRepos(query, 'plugins-desc', 0, pageSize).repos,
        keys: (repo: CatalogRepo) => [pluginSignal(repo), repo.plugins_count ?? 0],
      },
    ]

    for (const { repos, keys } of cases) {
      let sawTie = false
      for (let index = 1; index < repos.length; index += 1) {
        const left = repos.at(index - 1)
        const right = repos.at(index)
        if (!(left && right)) throw new Error('Expected adjacent repositories in sorted results')
        if (JSON.stringify(keys(left)) !== JSON.stringify(keys(right))) continue

        sawTie = true
        expect(scores.get(repoKey(left)) ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
          scores.get(repoKey(right)) ?? Number.POSITIVE_INFINITY
        )
      }
      expect(sawTie).toBe(true)
    }
  })
})

describe('formatCatalogRepo', () => {
  it('formats plugin names and descriptions when plugins array is provided', () => {
    const rawRepo: CatalogRepo = {
      id: 999,
      owner: 'example',
      repo_name: 'repo',
      description: 'Test repository',
      stargazers_count: 10,
      forks_count: 2,
      subscribers_count: 1,
      plugins_count: 1,
      plugins: [{ name: 'my-plugin', description: 'Plugin description' }],
    }

    const formatted = formatCatalogRepo(rawRepo)
    expect(formatted.plugins).toEqual([{ name: 'my-plugin', description: 'Plugin description' }])
  })

  it('normalizes single plugin metadata fields into plugins array', () => {
    const rawRepo: CatalogRepo = {
      id: 999,
      owner: 'example',
      repo_name: 'repo',
      description: 'Test repository',
      stargazers_count: 10,
      forks_count: 2,
      subscribers_count: 1,
      plugins_count: 1,
      plugin_name: 'single-plugin',
      plugin_description: 'Single description',
    }

    const formatted = formatCatalogRepo(rawRepo)
    expect(formatted.plugins).toEqual([{ name: 'single-plugin', description: 'Single description' }])
  })

  it('leaves repos without plugin metadata unchanged without adding empty plugins', () => {
    const rawRepo: CatalogRepo = {
      id: 999,
      owner: 'example',
      repo_name: 'repo',
      description: 'Test repository',
      stargazers_count: 10,
      forks_count: 2,
      subscribers_count: 1,
      plugins_count: null,
    }

    const formatted = formatCatalogRepo(rawRepo)
    expect(formatted.plugins).toBeUndefined()
  })

  it('never guesses a missing license, but preserves an explicitly provided license state', () => {
    const repo: CatalogRepo = {
      id: 999,
      owner: 'example',
      repo_name: 'repo',
      description: 'No license information collected yet',
      stargazers_count: 1,
      forks_count: 0,
      subscribers_count: 0,
      plugins_count: null,
    }
    expect(formatCatalogRepo(repo)).not.toHaveProperty('license')
    expect(formatCatalogRepo({ ...repo, license: null })).toHaveProperty('license', null)
    expect(formatCatalogRepo({ ...repo, license: 'MIT' })).toHaveProperty('license', 'MIT')
  })
})

describe('archived-aware sorting', () => {
  it('recognizes archived repositories from either source', () => {
    const repo = { description: '[Archived] retired', archived: null } as CatalogRepo
    expect(isArchivedRepo(repo)).toBe(true)
    expect(isArchivedRepo({ ...repo, description: 'active', archived: true })).toBe(true)
    expect(isArchivedRepo({ ...repo, description: 'active', archived: false })).toBe(false)
  })
  it('accepts both freshness sort modes with missing metadata', () => {
    expect(searchCatalogRepos('claude', 'updated-desc').repos.length).toBeGreaterThan(0)
    expect(searchCatalogRepos('claude', 'created-desc').repos.length).toBeGreaterThan(0)
  })
})

describe('metadata sorting on representative records', () => {
  const base = {
    id: 1,
    owner: 'demo',
    repo_name: 'a',
    description: 'Active',
    stargazers_count: 1,
    forks_count: 0,
    subscribers_count: 0,
    plugins_count: 1,
  } satisfies CatalogRepo
  it('sorts missing timestamps last', () => {
    const recent = { ...base, pushed_at: '2026-10-30T00:00:00.000Z' }
    const unknown = { ...base, id: 2, pushed_at: null }
    expect(compareCatalogRepos(recent, unknown, 'updated-desc')).toBeLessThan(0)
    expect(compareCatalogRepos(unknown, recent, 'updated-desc')).toBeGreaterThan(0)
  })
  it('uses first catalog discovery date rather than GitHub creation date', () => {
    const recent = { ...base, catalog_added_at: '2026-10-30T00:00:00.000Z' }
    const older = { ...base, catalog_added_at: '2025-01-01T00:00:00.000Z' }
    expect(compareCatalogRepos(recent, older, 'created-desc')).toBeLessThan(0)
  })
  it('prefers active repositories even when an archived repository has more stars', () => {
    const archived = { ...base, archived: true, stargazers_count: 1000 }
    expect(compareCatalogRepos(base, archived, 'stars-desc')).toBeLessThan(0)
    expect(compareCatalogRepos(base, archived, 'updated-desc')).toBeLessThan(0)
    expect(isArchivedRepo({ ...base, description: '[Archived] stale text', archived: false })).toBe(false)
  })
})

describe('legacy plugin metadata and ordering fallbacks', () => {
  const base: CatalogRepo = {
    id: 1000,
    owner: 'demo',
    repo_name: 'legacy',
    description: 'Active',
    stargazers_count: 10,
    forks_count: 2,
    subscribers_count: 0,
    plugins_count: 1,
  }

  it('normalizes legacy summaries when current plugin metadata is empty', () => {
    const legacy = {
      ...base,
      plugins: [{ name: ' ' }],
      plugin_summaries: [null, 42, { name: '  plugin  ', description: '  summary  ' }, { name: ' ' }],
    }
    expect(formatCatalogRepo(legacy as unknown as CatalogRepo).plugins).toEqual([{ name: 'plugin', description: 'summary' }])
  })

  it('prefers useful current plugin metadata over legacy summaries', () => {
    const current = { ...base, plugins: [{ name: ' current ', description: ' ' }], plugin_summaries: [{ name: 'legacy' }] }
    expect(formatCatalogRepo(current).plugins).toEqual([{ name: 'current' }])
  })

  it('falls back to a single legacy plugin after discarding empty summaries', () => {
    const legacy = { ...base, plugin_summaries: [{ name: ' ' }], plugin_description: ' useful description ' }
    expect(formatCatalogRepo(legacy).plugins).toEqual([{ description: 'useful description' }])
  })

  it('orders by forks, weighted plugin count, and description when stars tie', () => {
    expect(compareCatalogRepos(base, { ...base, forks_count: 3 }, 'forks-desc')).toBeGreaterThan(0)
    expect(compareCatalogRepos(base, { ...base, plugins_count: 2 }, 'plugins-desc')).toBeGreaterThan(0)
    expect(compareCatalogRepos(base, { ...base, description: ' ' }, 'stars-desc')).toBeLessThan(0)
  })

  it('falls back to stars for invalid or equal timestamps', () => {
    const invalid = { ...base, pushed_at: 'invalid' }
    expect(compareCatalogRepos(invalid, { ...base, pushed_at: null, stargazers_count: 20 }, 'updated-desc')).toBeGreaterThan(0)
    const recent = { ...base, pushed_at: '2026-10-30T00:00:00.000Z' }
    expect(compareCatalogRepos(recent, { ...recent, stargazers_count: 20 }, 'updated-desc')).toBeGreaterThan(0)
  })
})
