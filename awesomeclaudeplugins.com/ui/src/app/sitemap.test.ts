/** biome-ignore-all lint/style/useNamingConvention: external catalog fields */
import { describe, expect, it } from 'bun:test'
import { getCatalogLastModified } from '../lib/catalog.ts'
import { BASE_URL } from '../lib/constants.ts'
import { getRepoCanonicalPath } from '../lib/repositoryIdentity.ts'
import { getSitemapEntryCount, getSitemapShard, getSitemapShardCount, SITEMAP_SHARD_SIZE } from '../lib/sitemap.ts'
import { getCanonicalCatalogRepos } from '../test/catalogReference.ts'

const shards = Array.from({ length: getSitemapShardCount() }, (_, id) => getSitemapShard(id))
const entries = shards.flat()
const urls = entries.map((entry) => entry.url)
const indexable = getCanonicalCatalogRepos().filter((repo) => repo.plugins_count !== null)
const BROWSE_PREFIX = `${BASE_URL}/browse/`

describe('sitemap', () => {
  it('keeps paginated browse routes out of the sitemap', () => {
    expect(urls.some((url) => url.startsWith(BROWSE_PREFIX))).toBe(false)
  })

  it('orders repository urls by stars descending', () => {
    const expectedRepoUrls = [...indexable]
      .sort(
        (left, right) =>
          (right.stargazers_count ?? 0) - (left.stargazers_count ?? 0) ||
          Number(Boolean(right.description?.trim())) - Number(Boolean(left.description?.trim()))
      )
      .map((repo) => `${BASE_URL}/${getRepoCanonicalPath(repo)}`)
    const repoUrlSet = new Set(expectedRepoUrls)

    expect(urls.filter((url) => repoUrlSet.has(url))).toEqual(expectedRepoUrls)
  })

  it('uses each repository catalog timestamp for lastmod', () => {
    const catalogTimestamp = getCatalogLastModified().getTime()
    const timestampByUrl = new Map(entries.map((entry) => [entry.url, entry.lastModified ? new Date(entry.lastModified).getTime() : null]))
    const datedRepo = indexable.find((repo) => repo.catalog_updated_at)
    const legacyRepo = indexable.find((repo) => !repo.catalog_updated_at)

    if (!(datedRepo?.catalog_updated_at && legacyRepo)) throw new Error('Expected both dated and undated catalog records')
    expect(timestampByUrl.get(`${BASE_URL}/${getRepoCanonicalPath(datedRepo)}`)).toBe(new Date(datedRepo.catalog_updated_at).getTime())
    expect(timestampByUrl.get(`${BASE_URL}/${getRepoCanonicalPath(legacyRepo)}`)).toBe(catalogTimestamp)
  })

  it('splits the full sitemap into bounded shards without dropping urls', () => {
    expect(shards.every((shard) => shard.length <= SITEMAP_SHARD_SIZE)).toBe(true)
    expect(entries).toHaveLength(getSitemapEntryCount())
    expect(new Set(urls).size).toBe(entries.length)
    expect(urls.slice(0, 4)).toEqual([`${BASE_URL}/`, `${BASE_URL}/stats`, `${BASE_URL}/about`, `${BASE_URL}/privacy`])
    for (const id of [-1, 0.5, Number.MAX_SAFE_INTEGER]) {
      expect(getSitemapShard(id)).toEqual([])
    }
  })
})
