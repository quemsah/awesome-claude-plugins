import { afterAll, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { searchCatalogRepos } from '../../../lib/catalog.ts'
import { CATALOG_PAGE_SIZE } from '../../../lib/catalogPagination.ts'
import { MAX_QUERY_LENGTH } from '../../../lib/searchQuery.ts'
import { sqliteCloseCatalog } from '../../../lib/sqliteCatalogStore.ts'
import { GET } from './route.ts'

afterAll(sqliteCloseCatalog)

type CatalogPayload = {
  hasMore: boolean
  pluginsCount: number
  repos: { id: number }[]
  total: number
}

/** What the browser receives when it pages through results. */
async function apiCatalog(query: string, page: number): Promise<CatalogPayload> {
  const url = new URL('http://localhost/api/catalog')
  url.searchParams.set('q', query)
  url.searchParams.set('sort', 'stars-desc')
  url.searchParams.set('page', `${page}`)
  url.searchParams.set('pageSize', `${CATALOG_PAGE_SIZE}`)

  const response = await GET(new Request(url, { headers: { 'x-real-ip': `catalog-parity-${page}` } }))

  if (!response.ok) {
    throw new Error(`/api/catalog responded ${response.status} for ${JSON.stringify(query)}`)
  }

  return (await response.json()) as CatalogPayload
}

/** What the server puts into the first render of `/`. */
function serverRender(query: string, page: number): CatalogPayload {
  const result = searchCatalogRepos(query, 'stars-desc', page, CATALOG_PAGE_SIZE)
  return { hasMore: result.hasMore, pluginsCount: result.pluginsCount, repos: [...result.repos], total: result.total }
}

// Building the Fuse index and sorting the catalog costs seconds per query, so these stay well
// above the default 5s test timeout.
setDefaultTimeout(120_000)

describe('/api/catalog parity with the server initial render', () => {
  it.each([
    ['hyphenated', 'claude-plugin'],
    ['hyphenated multi-word', 'claude-code review-plugin'],
    ['special characters', 'code-review'],
    ['at the pattern limit', 'x'.repeat(MAX_QUERY_LENGTH)],
    ['beyond the pattern limit', 'anthropic claude code plugin marketplace'],
    ['padded beyond the pattern limit', `   ${'claude-plugins-for-production-deployments'}`],
  ])('returns the same count and order for %s query %j', async (_label, query) => {
    const server = serverRender(query, 0)
    const api = await apiCatalog(query, 0)

    expect(api).toMatchObject({ pluginsCount: server.pluginsCount, total: server.total })
    expect(api.repos.map((repo) => repo.id)).toEqual(server.repos.map((repo) => repo.id))
  })

  it('serves a later page of the same query identically from both paths', async () => {
    const query = 'claude-plugin'
    const expected = serverRender(query, 1)
    const paged = await apiCatalog(query, 1)

    expect(paged.repos).toHaveLength(CATALOG_PAGE_SIZE)
    expect(paged.hasMore).toBe(expected.hasMore)
    expect(paged).toMatchObject({ pluginsCount: expected.pluginsCount, total: expected.total })
    expect(paged.repos.map((repo) => repo.id)).toEqual(expected.repos.map((repo) => repo.id))
  })
})
