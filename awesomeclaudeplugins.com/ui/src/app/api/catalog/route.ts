import { NextResponse } from 'next/server'
import { searchCatalogRepos } from '../../../lib/catalog.ts'
import { catalogApiContract, parseCatalogRequest } from '../../../lib/catalogApi.ts'
import { getRateLimitKey, RateLimiter } from '../../../lib/rateLimit.ts'

const rateLimiter = new RateLimiter(10_000, catalogApiContract.requestsPerMinute, 60_000)

export function GET(request: Request) {
  if (rateLimiter.isRateLimited(getRateLimitKey(request.headers))) {
    return NextResponse.json({ message: 'Too many requests' }, { status: 429, headers: { 'Retry-After': '60' } })
  }

  const parsed = parseCatalogRequest(new URL(request.url).searchParams)
  if (!parsed) {
    return NextResponse.json({ message: catalogApiContract.invalidPagination }, { status: 400 })
  }

  const { query, sort, page, pageSize, view } = parsed
  const searchResult = searchCatalogRepos(query, sort, page, pageSize, view === 'cards' ? { summaries: 'omit' } : undefined)

  return NextResponse.json(searchResult, {
    headers: {
      'Cache-Control': 'public, max-age=60, s-maxage=3600, stale-while-revalidate=86400',
    },
  })
}
