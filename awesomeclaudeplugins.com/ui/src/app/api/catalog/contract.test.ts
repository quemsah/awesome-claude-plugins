import { afterAll, describe, expect, it } from 'bun:test'
import { searchCatalogRepos } from '../../../lib/catalog.ts'
import { catalogApiUrl, parseCatalogRequest } from '../../../lib/catalogApi.ts'
import { renderCatalogApiContract } from '../../../lib/discovery.ts'
import { sqliteCloseCatalog } from '../../../lib/sqliteCatalogStore.ts'
import { GET } from './route.ts'

afterAll(sqliteCloseCatalog)

async function get(search: string) {
  const response = await GET(new Request(`http://localhost/api/catalog${search}`))

  return {
    body: (await response.json().catch(() => null)) as Record<string, unknown> | null,
    response,
  }
}

// Pin the public values independently of the contract shared by discovery and the handler.
describe('/api/catalog published contract', () => {
  it('publishes the search limits and response fields in the agent documentation', () => {
    const docs = renderCatalogApiContract()
    expect(docs).toContain('truncated to 32 characters')
    expect(docs).toContain('`pageSize` (1-100, default 24)')
    expect(docs).toContain('100 requests per minute')
    expect(docs).toContain('`repos`, `total`, `hasMore`, `pluginsCount`')
    expect(docs).toContain('stars-desc | forks-desc | plugins-desc | updated-desc | created-desc')
  })

  it('answers an uncached query in less than 50 ms after catalog initialization', () => {
    // Prime search machinery without executing the query whose request work is measured.
    searchCatalogRepos('superpowers', 'stars-desc')
    const start = performance.now()
    const result = searchCatalogRepos('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzy', 'stars-desc')
    const elapsed = performance.now() - start

    expect(result.total).toBe(0)
    expect(elapsed).toBeLessThan(50)
  }, 20_000)

  it('answers with exactly the documented envelope and media type', async () => {
    const { body, response } = await get('')

    expect(response.headers.get('content-type')?.split(';', 1)[0]).toBe('application/json')
    expect(response.headers.get('cache-control')).toBe('public, max-age=60, s-maxage=3600, stale-while-revalidate=86400')
    expect(new Set(Object.keys(body ?? {}))).toEqual(new Set(['repos', 'total', 'hasMore', 'pluginsCount']))
    expect(body?.repos).toHaveLength(24)
  })

  it('accepts the largest documented page and rejects one above it', async () => {
    const largest = await get('?page=00&pageSize=0100')
    const oversized = await get('?pageSize=101')

    expect(largest.response.status).toBe(200)
    expect(oversized.response.status).toBe(400)
    expect(oversized.body).toEqual({ message: 'Invalid pagination parameters' })
  })

  it('round-trips the card request without changing its cache key or query text', () => {
    const request = { query: 'C++ & #dev', sort: 'forks-desc', page: 2, pageSize: 24, view: 'cards' } as const
    const url = catalogApiUrl(request)
    expect(url).toBe('/api/catalog?page=2&pageSize=24&q=C%2B%2B+%26+%23dev&sort=forks-desc&view=cards')
    expect(parseCatalogRequest(new URL(url, 'http://localhost').searchParams)).toEqual(request)
  })

  it('rejects malformed or unsafe pagination instead of coercing or defaulting it', async () => {
    for (const param of ['page=-1', 'page=', 'page=1e2', 'page=9007199254740992', 'pageSize=0', 'pageSize=1.5', 'pageSize=+2']) {
      const { response, body } = await get(`?${param}`)
      expect(response.status).toBe(400)
      expect(body).toEqual({ message: 'Invalid pagination parameters' })
    }
  })

  it('falls back to the default order for an undocumented sort value', async () => {
    expect((await get('?sort=alphabetical')).body?.repos).toEqual((await get('?sort=stars-desc')).body?.repos)
  })

  it('truncates rather than rejects a query longer than the documented cap', async () => {
    const query = `  ${'claude-plugin'.padEnd(32)}zzzzzz`
    const expected = await get('?q=claude-plugin')
    const { body, response } = await get(`?q=${encodeURIComponent(query)}`)

    expect(response.status).toBe(200)
    expect(expected.body?.total).toBeGreaterThan(0)
    expect(body).toEqual(expected.body)
  }, 15_000)

  it('applies the 100-request quota before pagination validation', async () => {
    const request = new Request('http://localhost/api/catalog?page=-1', { headers: { 'x-real-ip': '192.0.2.146' } })
    for (let i = 0; i < 100; i++) expect(GET(request).status).toBe(400)
    const limited = GET(request)
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
    expect(await limited.json()).toEqual({ message: 'Too many requests' })
  })
})
