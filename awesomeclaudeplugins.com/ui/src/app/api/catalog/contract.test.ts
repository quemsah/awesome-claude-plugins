import { afterAll, describe, expect, it } from 'bun:test'
import { searchCatalogRepos } from '../../../lib/catalog.ts'
import { catalogApiContract } from '../../../lib/discovery.ts'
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

/**
 * The published contract in `lib/discovery.ts` is documentation, so it is asserted against the
 * handler rather than against the handler's own constants.
 */
describe('/api/catalog published contract', () => {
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
    expect(Object.keys(body ?? {}).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))).toEqual(
      [...catalogApiContract.responseFields].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    )
    expect(body?.repos).toHaveLength(catalogApiContract.defaultPageSize)
  })

  it('accepts the largest documented page and rejects one above it', async () => {
    const largest = await get(`?pageSize=${catalogApiContract.maxPageSize}`)
    const oversized = await get(`?pageSize=${catalogApiContract.maxPageSize + 1}`)

    expect(largest.response.status).toBe(200)
    expect(oversized.response.status).toBe(400)
    expect(oversized.body).toEqual({ message: 'Invalid pagination parameters' })
  })

  it('rejects a negative page', async () => {
    const { response } = await get('?page=-1')

    expect(response.status).toBe(400)
  })

  it('falls back to the default order for an undocumented sort value', async () => {
    const documented = catalogApiContract.sortOptions.join(', ')

    expect(documented).toContain('stars-desc')
    expect((await get('?sort=alphabetical')).body?.repos).toEqual((await get('')).body?.repos)
  })

  it('truncates rather than rejects a query longer than the documented cap', async () => {
    const longQuery = `?q=${'z'.repeat(catalogApiContract.maxQueryLength + 1)}`
    const { response } = await get(longQuery)

    expect(response.status).toBe(200)
  }, 15_000)
})
