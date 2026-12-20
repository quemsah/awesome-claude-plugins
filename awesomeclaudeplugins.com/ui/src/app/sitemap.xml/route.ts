import { getCatalogLastModified } from '../../lib/catalog.ts'
import { BASE_URL } from '../../lib/constants.ts'
import { getSitemapShardCount } from '../../lib/sitemap.ts'
import { escapeXml, xmlResponse } from '../../lib/xml.ts'

export const dynamic = 'force-static'

export function GET() {
  const lastModified = getCatalogLastModified().toISOString()
  const entries = Array.from({ length: getSitemapShardCount() }, (_, id) => {
    const location = `${BASE_URL}/sitemap-${id}.xml`
    return `  <sitemap><loc>${escapeXml(location)}</loc><lastmod>${lastModified}</lastmod></sitemap>`
  }).join('\n')
  const content = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</sitemapindex>\n`

  return xmlResponse(content)
}
