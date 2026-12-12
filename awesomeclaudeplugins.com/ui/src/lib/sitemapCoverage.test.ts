/** biome-ignore-all lint/style/useNamingConvention: Catalog fields mirror external data. */
import { expect, it } from 'bun:test'
import { getCatalogLastModified } from './catalog.ts'
import { BASE_URL } from './constants.ts'
import { buildSitemapEntries, getRepoSitemapLastModified, getSitemapEntryCount, getSitemapShard } from './sitemap.ts'

it('uses the catalog timestamp for repositories without an update timestamp', () => {
  const fallback = getRepoSitemapLastModified({})
  expect(fallback).toEqual(getCatalogLastModified())
  expect(getRepoSitemapLastModified({})).toBe(fallback)
  expect(getRepoSitemapLastModified({ catalog_updated_at: '2026-01-02T00:00:00Z' })).toEqual(new Date('2026-01-02T00:00:00Z'))
})

it('assembles all sitemap shards and rejects invalid shard IDs', () => {
  const entries = buildSitemapEntries()
  const urls = entries.map((entry) => entry.url)
  expect(entries).toHaveLength(getSitemapEntryCount())
  expect(new Set(urls).size).toBe(entries.length)
  expect(urls).toEqual(expect.arrayContaining([`${BASE_URL}/`, `${BASE_URL}/stats`, `${BASE_URL}/about`, `${BASE_URL}/privacy`]))
  for (const shardId of [-1, 0.5, Number.MAX_SAFE_INTEGER]) {
    expect(getSitemapShard(shardId)).toEqual([])
  }
})
