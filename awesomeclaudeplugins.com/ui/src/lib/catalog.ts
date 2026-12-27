import { withPluginSummaries } from '@awesome-claude-plugins/catalog-contract'
import { hasSearchableTerms, type PublicCatalogReader } from '@awesome-claude-plugins/catalog-snapshot/read'
import type { Repo } from '../schemas/repo.schema.ts'
import { StatsArraySchema, type StatsItem } from '../schemas/stats.schema.ts'
import { getLatestValidStatsDate } from './catalogDates.ts'
import { CATALOG_PAGE_SIZE } from './catalogPagination.ts'
import { type CatalogQuality, getCatalogQuality } from './catalogQuality.ts'
import type { CatalogSummary } from './llmsText.ts'
import { normalizeSearchQuery } from './searchQuery.ts'
import type { SortOption } from './sortOptions.ts'
import { getSqliteReader } from './sqliteCatalogStore.ts'

export type CatalogRepo = Repo

export type CatalogSearchResult = {
  hasMore: boolean
  pluginsCount: number
  repos: CatalogRepo[]
  total: number
}

type CatalogSearchOptions = { summaries?: 'full' | 'omit' }

const lastModifiedByReader = new WeakMap<PublicCatalogReader, Date>()
const summaryByReader = new WeakMap<PublicCatalogReader, CatalogSummary>()

export function searchCatalogRepos(
  query: string,
  sortOption: SortOption,
  page = 0,
  pageSize = CATALOG_PAGE_SIZE,
  options: CatalogSearchOptions = {}
): CatalogSearchResult {
  const normalizedQuery = normalizeSearchQuery(query)
  if (normalizedQuery && !hasSearchableTerms(normalizedQuery)) {
    return {
      hasMore: false,
      pluginsCount: 0,
      repos: [],
      total: 0,
    }
  }

  const reader = getSqliteReader()
  const view = options?.summaries === 'omit' ? 'cards' : 'full'

  if (normalizedQuery) {
    const result = reader.searchRepos(normalizedQuery, {
      sort: sortOption,
      page,
      pageSize,
      view,
    })
    return {
      hasMore: result.hasMore,
      pluginsCount: result.pluginsCount,
      repos: result.matches.map((match) => match.item),
      total: result.total,
    }
  }

  const result = reader.getBrowsePage({
    sort: sortOption,
    page,
    pageSize,
    view,
  })
  return {
    hasMore: result.hasMore,
    pluginsCount: result.pluginsCount,
    repos: result.matches,
    total: result.total,
  }
}

export function findCatalogRepo(repoPath: string): CatalogRepo | undefined {
  const repo = getSqliteReader().getRepoByPath(repoPath)
  return repo ? withPluginSummaries(repo) : undefined
}

function isCanonicalRepo(repo: CatalogRepo): boolean {
  if (repo.id && repo.owner && repo.repo_name) {
    return getSqliteReader().isCanonicalRepo(repo.id, repo.owner, repo.repo_name)
  }
  return true
}

export function getCatalogQualityForRepo(repo: CatalogRepo, fallbackDescription?: string | null): CatalogQuality {
  return getCatalogQuality(repo, isCanonicalRepo(repo), fallbackDescription)
}

export function getCatalogCanonicalCount(): number {
  return getSqliteReader().getCatalogMetadata().canonical_count
}

export function getBrowsePageCount(): number {
  return Math.ceil(getCatalogCanonicalCount() / CATALOG_PAGE_SIZE)
}

export function getIndexableRepoCount(): number {
  return getSqliteReader().getIndexableCount()
}

export function getSitemapPage(limit: number, offset: number) {
  return getSqliteReader().getSitemapPage(limit, offset)
}

export function getCatalogVersion() {
  const metadata = getSqliteReader().getCatalogMetadata()
  return { sha256: metadata.catalog_fingerprint, snapshotId: metadata.snapshot_id }
}

export function getCatalogLastModified(): Date {
  const reader = getSqliteReader()
  const cached = lastModifiedByReader.get(reader)
  if (cached) return cached

  const lastModified = getLatestValidStatsDate(reader.getStatistics())
  lastModifiedByReader.set(reader, lastModified)
  return lastModified
}

export function getPublishedCatalogSummary(): CatalogSummary {
  const reader = getSqliteReader()
  const cached = summaryByReader.get(reader)
  if (cached) return cached

  const meta = reader.getCatalogMetadata()
  // Unlike sitemap lastmod, the published summary has no synthetic fallback date.
  const stats = reader.getStatistics()
  let latestDate: string | null = null
  let latestDateValue = 0
  for (const s of stats) {
    const parsed = Date.parse(s.date)
    if (!Number.isNaN(parsed) && parsed > latestDateValue) {
      latestDateValue = parsed
      latestDate = s.date
    }
  }

  const pluginRepositoryCount = reader.getIndexableCount()
  const summary = {
    repoCount: meta.canonical_count,
    pluginRepositoryCount,
    pluginCount: meta.plugins_count,
    updatedAt: latestDate,
  }

  summaryByReader.set(reader, summary)
  return summary
}

export function getStatsHistory(): StatsItem[] {
  const reader = getSqliteReader()
  const stats = reader.getStatistics()
  const sorted = [...stats].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
  const parsed = StatsArraySchema.safeParse(sorted)
  return parsed.success ? parsed.data : []
}
