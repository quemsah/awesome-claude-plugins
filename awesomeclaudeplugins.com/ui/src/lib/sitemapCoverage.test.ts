/** biome-ignore-all lint/style/useNamingConvention: Catalog fields mirror external data. */
import { expect, it } from 'bun:test'
import { getCatalogLastModified } from './catalog.ts'
import { buildSitemapEntries, getRepoSitemapLastModified, getSitemapEntryCount, getSitemapShard } from './sitemap.ts'

it('uses the catalog timestamp for repositories without an update timestamp', () => {
  expect(getRepoSitemapLastModified({})).toEqual(getCatalogLastModified())
  expect(getRepoSitemapLastModified({})).toEqual(getCatalogLastModified())
  expect(getRepoSitemapLastModified({ catalog_updated_at: '2026-01-02T00:00:00Z' })).toEqual(new Date('2026-01-02T00:00:00Z'))
})

it('assembles all sitemap shards and rejects invalid shard IDs', () => {
  expect(buildSitemapEntries()).toHaveLength(getSitemapEntryCount())
  for (const shardId of [-1, 0.5, Number.MAX_SAFE_INTEGER]) {
    expect(getSitemapShard(shardId)).toEqual([])
  }
})
