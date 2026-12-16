import type { MetadataRoute } from 'next'
import { getCatalogLastModified } from './catalog.ts'
import { BASE_URL } from './constants.ts'
import { getRepoCanonicalPath } from './repositoryIdentity.ts'
import { getSqliteReader } from './sqliteCatalogStore.ts'

export const SITEMAP_SHARD_SIZE = 25_000

const prefixEntries = [
  { url: `${BASE_URL}/`, useCatalogDate: true },
  { url: `${BASE_URL}/stats`, useCatalogDate: true },
  { url: `${BASE_URL}/about`, useCatalogDate: false },
  { url: `${BASE_URL}/privacy`, useCatalogDate: false },
]

export function getSitemapShardCount(): number {
  return Math.max(1, Math.ceil(getSitemapEntryCount() / SITEMAP_SHARD_SIZE))
}

export function getSitemapEntryCount(): number {
  return prefixEntries.length + getSqliteReader().getIndexableCount()
}

export function getSitemapShard(shardId: number): MetadataRoute.Sitemap {
  if (!Number.isSafeInteger(shardId) || shardId < 0 || shardId >= getSitemapShardCount()) return []

  const catalogLastModified = getCatalogLastModified()
  const start = shardId * SITEMAP_SHARD_SIZE
  const end = Math.min(start + SITEMAP_SHARD_SIZE, getSitemapEntryCount())
  const entries: MetadataRoute.Sitemap = prefixEntries.slice(start, end).map(({ url, useCatalogDate }) => ({
    url,
    lastModified: useCatalogDate ? catalogLastModified : undefined,
  }))

  const repoStart = Math.max(0, start - prefixEntries.length)
  const repoEnd = Math.max(0, end - prefixEntries.length)
  if (repoEnd > repoStart) {
    const rows = getSqliteReader().getSitemapPage(repoEnd - repoStart, repoStart)
    for (const row of rows) {
      entries.push({
        url: `${BASE_URL}/${getRepoCanonicalPath(row)}`,
        lastModified: row.catalog_updated_at ? new Date(row.catalog_updated_at) : catalogLastModified,
      })
    }
  }

  return entries
}
