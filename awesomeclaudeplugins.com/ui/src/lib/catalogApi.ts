import { CATALOG_PAGE_SIZE } from './catalogPagination.ts'
import { MAX_QUERY_LENGTH } from './searchQuery.ts'
import { parseSortOption } from './searchState.ts'
import { type SortOption, sortOptionValues } from './sortOptions.ts'

/** HTTP contract shared by the route, its clients and discovery. Keep this module browser-safe. */
export const catalogApiContract = {
  path: '/api/catalog',
  defaultPageSize: CATALOG_PAGE_SIZE,
  maxPageSize: 100,
  maxQueryLength: MAX_QUERY_LENGTH,
  requestsPerMinute: 100,
  invalidPagination: 'Invalid pagination parameters',
  responseFields: ['repos', 'total', 'hasMore', 'pluginsCount'],
  sortOptions: sortOptionValues,
} as const

type CatalogRequest = {
  query: string
  sort: SortOption
  page: number
  pageSize: number
  view: 'cards' | 'full'
}

const DECIMAL_INTEGER_PATTERN = /^\d+$/

function readPageInteger(value: string | null, fallback: number): number | null {
  if (value === null) return fallback
  const parsed = Number(value)
  return DECIMAL_INTEGER_PATTERN.test(value) && Number.isSafeInteger(parsed) ? parsed : null
}

export function parseCatalogRequest(params: URLSearchParams): CatalogRequest | null {
  const page = readPageInteger(params.get('page'), 0)
  const pageSize = readPageInteger(params.get('pageSize'), catalogApiContract.defaultPageSize)
  if (page === null || pageSize === null || pageSize < 1 || pageSize > catalogApiContract.maxPageSize) return null

  return {
    // Catalog reads normalize the raw query once, identically for HTTP and the server render.
    query: params.get('q') ?? '',
    sort: parseSortOption(params.get('sort')),
    page,
    pageSize,
    view: params.get('view') === 'cards' ? 'cards' : 'full',
  }
}

export function catalogApiUrl({ query, sort, page, pageSize, view }: CatalogRequest): string {
  const filters = { q: query, sort }
  const pagination = { page: String(page), pageSize: String(pageSize) }
  // Preserve the existing URL order and cache keys for both clients.
  const params = new URLSearchParams(view === 'cards' ? { ...pagination, ...filters, view } : { ...filters, ...pagination })
  return `${catalogApiContract.path}?${params}`
}
