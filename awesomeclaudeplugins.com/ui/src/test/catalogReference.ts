/** biome-ignore-all lint/style/useNamingConvention: Catalog fields mirror external data. */

import { isArchivedRepo } from '../lib/repoMetadata.ts'
import type { SortOption } from '../lib/sortOptions.ts'
import { getSqliteReader } from '../lib/sqliteCatalogStore.ts'
import type { Repo as CatalogRepo } from '../schemas/repo.schema.ts'

function sortDateValue(value: string | null | undefined): number {
  if (!value) return 0
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function stars(repo: CatalogRepo): number {
  return repo.stargazers_count ?? 0
}

function compareStars(left: CatalogRepo, right: CatalogRepo): number {
  const descriptionSignal = (repo: CatalogRepo) => (repo.description?.trim() ? 1 : 0)
  return stars(right) - stars(left) || descriptionSignal(right) - descriptionSignal(left)
}

function comparePlugins(left: CatalogRepo, right: CatalogRepo): number {
  const pluginSignal = (repo: CatalogRepo) => (repo.plugins_count ?? 0) * Math.log10(stars(repo) + 10)
  return pluginSignal(right) - pluginSignal(left) || (right.plugins_count ?? 0) - (left.plugins_count ?? 0)
}

function compareDates(left: CatalogRepo, right: CatalogRepo, field: 'pushed_at' | 'catalog_added_at'): number {
  return sortDateValue(right[field]) - sortDateValue(left[field]) || stars(right) - stars(left)
}

/** Keep archived repositories at the end of every search/browse ordering. */
export function compareCatalogRepos(left: CatalogRepo, right: CatalogRepo, sortOption: SortOption): number {
  const archivedDiff = Number(isArchivedRepo(left)) - Number(isArchivedRepo(right))
  if (archivedDiff !== 0) return archivedDiff
  switch (sortOption) {
    case 'forks-desc':
      return (right.forks_count ?? 0) - (left.forks_count ?? 0)
    case 'plugins-desc':
      return comparePlugins(left, right)
    case 'updated-desc':
      return compareDates(left, right, 'pushed_at')
    case 'created-desc':
      return compareDates(left, right, 'catalog_added_at')
    default:
      return compareStars(left, right)
  }
}

/** Return all canonical repositories. */
export function getCanonicalCatalogRepos(): readonly CatalogRepo[] {
  const seen = new Set<string>()
  const list: CatalogRepo[] = []
  for (const record of getSqliteReader().iteratePublishedRecords()) {
    const key = `${record.owner}/${record.repo_name}`.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    list.push(record)
  }
  return list
}
