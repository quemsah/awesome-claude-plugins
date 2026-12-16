import { getCatalogVersion } from '../../../lib/catalog.ts'

export const dynamic = 'force-static'

export function GET() {
  return new Response(JSON.stringify(getCatalogVersion()), {
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}
