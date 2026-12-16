/** biome-ignore-all lint/style/useNamingConvention: Fixture mirrors catalog field names. */

import { afterAll, describe, expect, it } from 'bun:test'

const fixtureRepos = [
  {
    id: 999_001,
    html_url: 'https://github.com/catalog-fixture/generic-toolkit',
    owner: 'catalog-fixture',
    owner_url: 'https://github.com/catalog-fixture',
    repo_name: 'generic-toolkit',
    description: 'A collection of developer tools',
    stargazers_count: 9,
    forks_count: 2,
    subscribers_count: 1,
    plugins_count: 1,
    plugins: [{ name: 'zerogravityplugin', description: 'aurora system diagnostics' }],
  },
  {
    id: 999_002,
    html_url: 'https://github.com/catalog-fixture/large-marketplace',
    owner: 'catalog-fixture',
    owner_url: 'https://github.com/catalog-fixture',
    repo_name: 'large-marketplace',
    description: 'A large marketplace with many plugins',
    stargazers_count: 5,
    forks_count: 1,
    subscribers_count: 1,
    plugins_count: 50,
    plugins: Array.from({ length: 50 }, (_, i) => ({
      name: i === 30 ? 'thirtyfirstplugin' : i === 49 ? 'fiftiethplugin' : `plugin-${i + 1}`,
      description:
        i === 30
          ? 'unique thirty-first plugin capability'
          : i === 49
            ? 'unique fiftieth plugin capability'
            : `description for plugin ${i + 1}`,
    })),
  },
  {
    id: 999_003,
    owner: 'catalog-fixture',
    repo_name: 'legacy-plugin-toolkit',
    description: 'Repository with legacy metadata',
    stargazers_count: 7,
    forks_count: 1,
    subscribers_count: 1,
    plugins_count: 1,
    plugin_summaries: [{ name: '  legacy-projection-tool  ', description: '  A legacy plugin  ' }],
    plugin_name: '  ignored-fallback  ',
  },
  ...Array.from({ length: 24 }, (_, i) => ({
    id: 999_100 + i,
    html_url: `https://github.com/cache-fixture/cache-entry-${i}`,
    owner: 'cache-fixture',
    owner_url: 'https://github.com/cache-fixture',
    repo_name: `cache-entry-${i}`,
    description: 'repeated-cache-fixture',
    stargazers_count: 100 - i,
    forks_count: 1,
    subscribers_count: 1,
    plugins_count: 1,
    plugins: [{ name: 'cached-plugin' }],
  })),
]

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SnapshotInput } from '@awesome-claude-plugins/catalog-snapshot'
import { buildPublicCatalog } from '@awesome-claude-plugins/catalog-snapshot/build'

const fixtureDirectory = mkdtempSync(join(tmpdir(), 'bun-test-plugin-search-fixture-'))
const fixtureDbPath = join(fixtureDirectory, 'catalog.sqlite')
const fixtureManifestPath = join(fixtureDirectory, 'catalog.manifest.json')
const previousSqlitePath = process.env.CATALOG_SQLITE_PATH
const previousManifestPath = process.env.CATALOG_MANIFEST_PATH

try {
  const manifest = buildPublicCatalog(
    {
      records: fixtureRepos as unknown as SnapshotInput['records'],
      stats: [{ id: 1, date: '2026-03-01', size: fixtureRepos.length }],
      snapshotId: 'plugin-search-fixture',
    },
    fixtureDbPath
  )
  writeFileSync(fixtureManifestPath, JSON.stringify(manifest, null, 2), 'utf8')
} catch (error) {
  rmSync(fixtureDirectory, { recursive: true, force: true })
  throw error
}

process.env.CATALOG_SQLITE_PATH = fixtureDbPath
process.env.CATALOG_MANIFEST_PATH = fixtureManifestPath

import { getSqliteReader, sqliteCloseCatalog } from '../../../lib/sqliteCatalogStore.ts'

afterAll(() => {
  try {
    sqliteCloseCatalog()
  } finally {
    if (previousSqlitePath === undefined) delete process.env.CATALOG_SQLITE_PATH
    else process.env.CATALOG_SQLITE_PATH = previousSqlitePath
    if (previousManifestPath === undefined) delete process.env.CATALOG_MANIFEST_PATH
    else process.env.CATALOG_MANIFEST_PATH = previousManifestPath
    rmSync(fixtureDirectory, { recursive: true, force: true })
  }
})

import { findCatalogRepo, searchCatalogRepos } from '../../../lib/catalog.ts'
import { GET } from './route.ts'

type Plugin = { description?: string; name?: string }
type CatalogRepo = { id: number; owner: string | null; plugins?: Plugin[]; repo_name: string | null }
type CatalogPayload = { hasMore: boolean; pluginsCount: number; repos: CatalogRepo[]; total: number }

const expectedRepo: Required<CatalogRepo> = {
  id: 999_001,
  owner: 'catalog-fixture',
  repo_name: 'generic-toolkit',
  plugins: [{ name: 'zerogravityplugin', description: 'aurora system diagnostics' }],
}

async function apiSearch(query: string, view?: 'cards'): Promise<CatalogPayload> {
  const url = new URL('http://localhost/api/catalog')
  url.searchParams.set('q', query)
  url.searchParams.set('pageSize', '10')
  if (view) url.searchParams.set('view', view)
  const response = await GET(new Request(url, { headers: { 'x-real-ip': `plugin-search-${query}` } }))

  if (!response.ok) throw new Error(`/api/catalog returned ${response.status}`)
  return (await response.json()) as CatalogPayload
}

function serverSearch(query: string): CatalogPayload {
  const result = searchCatalogRepos(query, 'stars-desc', 0, 10)
  return { hasMore: result.hasMore, pluginsCount: result.pluginsCount, repos: result.repos, total: result.total }
}

describe('/api/catalog plugin metadata search', () => {
  it('projects the same legacy summaries for paged and point reads', async () => {
    const path = 'catalog-fixture/legacy-plugin-toolkit'
    const raw = getSqliteReader().getRepoByPath(path)
    expect(raw).toBeDefined()
    expect(raw?.plugins).toBeUndefined()

    const full = await apiSearch('legacy projection tool')
    const detail = findCatalogRepo(path)
    if (!detail) throw new Error('Expected the matching Repository in the Catalog Snapshot')
    expect(full.repos).toEqual([detail])
    expect(full.repos[0]?.plugins).toEqual([{ name: 'legacy-projection-tool', description: 'A legacy plugin' }])

    const cards = await apiSearch('legacy projection tool', 'cards')
    expect(cards.repos[0]?.id).toBe(999_003)
    for (const field of ['plugins', 'plugin_summaries', 'plugin_name', 'plugin_description']) {
      expect(cards.repos[0]).not.toHaveProperty(field)
    }
  })

  it('does not load plugin details for card-only API responses', async () => {
    const cards = await apiSearch('zerogravityplugin', 'cards')
    expect(cards.total).toBe(1)
    const firstRepo = cards.repos.at(0)
    if (!firstRepo) throw new Error('Expected the matching repository in the card response')
    expect(firstRepo.plugins).toBeUndefined()
  })

  it.each([
    ['zerogravityplugin', 'plugin name'],
    ['aurora system diagnostics', 'plugin description'],
  ])('finds the exact repository by %s appearing only in its %s', async (query) => {
    const server = serverSearch(query)
    const api = await apiSearch(query)

    expect(server.total).toBe(1)
    expect(server.repos).toHaveLength(1)
    expect(server.repos.map(({ id, owner, repo_name, plugins }) => ({ id, owner, repo_name, plugins }))).toEqual([expectedRepo])
    expect(api).toEqual(server)
    expect(api.repos.map(({ id, owner, repo_name, plugins }) => ({ id, owner, repo_name, plugins }))).toEqual([expectedRepo])
  })

  it('returns compact card payloads while still matching descriptions beyond 30 plugins', async () => {
    const query = 'unique fiftieth plugin capability'
    const full = await apiSearch(query)
    const cards = await apiSearch(query, 'cards')
    const serverCards = searchCatalogRepos(query, 'stars-desc', 0, 10, { summaries: 'omit' })

    expect(cards).toEqual(serverCards)
    expect(cards.total).toBe(1)
    expect(cards.repos[0]?.id).toBe(999_002)
    expect(cards.repos[0]?.plugins).toBeUndefined()
    expect(full.repos[0]?.plugins).toHaveLength(50)
    expect(JSON.stringify(cards).length).toBeLessThan(JSON.stringify(full).length)
  })

  it.each([
    ['thirtyfirstplugin', '31st plugin name'],
    ['unique thirty-first plugin capability', '31st plugin description'],
    ['fiftiethplugin', '50th plugin name'],
    ['unique fiftieth plugin capability', '50th plugin description'],
  ])('finds parent repository by %s (%s) beyond initial 30 plugins', async (query) => {
    const server = serverSearch(query)
    const api = await apiSearch(query)

    expect(server.total).toBe(1)
    expect(server.repos).toHaveLength(1)
    expect(server.repos[0]?.id).toBe(999_002)
    expect(server.repos[0]?.repo_name).toBe('large-marketplace')
    expect(api).toEqual(server)
  })
})
