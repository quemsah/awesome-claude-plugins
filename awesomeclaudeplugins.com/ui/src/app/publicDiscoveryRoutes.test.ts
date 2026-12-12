import { expect, it } from 'bun:test'
import { BASE_URL } from '../lib/constants.ts'
import { GET as getAboutMarkdown } from './about.md/route.ts'
import { GET as getHomeMarkdown } from './index.md/route.ts'
import { GET as getRobots } from './robots.txt/route.ts'
import { GET as getStatsMarkdown } from './stats.md/route.ts'

it('serves public markdown mirrors with the correct media type and cache policy', async () => {
  const cases = [
    { get: getHomeMarkdown, heading: '# Awesome Claude Plugins', link: '/about' },
    { get: getAboutMarkdown, heading: '# About Awesome Claude Plugins', link: '/stats' },
    { get: getStatsMarkdown, heading: '# Repository Statistics', link: '/about' },
  ]
  for (const { get, heading, link } of cases) {
    const response = get()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600')
    const body = await response.text()
    expect(body.startsWith(heading)).toBe(true)
    expect(body).toContain(`](${BASE_URL}${link})`)
  }
})

it('keeps catalog discovery crawlable while excluding write-only endpoints', async () => {
  const response = getRobots()
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type')).toContain('text/plain')
  const body = await response.text()
  const rules = body.split('\n\n').filter((block) => block.startsWith('User-agent:'))
  expect(rules.length).toBeGreaterThan(1)
  for (const rule of rules) {
    expect(rule).toContain('Allow: /')
    expect(rule).toContain('Disallow: /api/reports')
    expect(rule).toContain('Disallow: /api/vitals')
    expect(rule).not.toContain('Disallow: /api/catalog')
    expect(rule.split('\n')).not.toContain('Disallow: /api/')
  }
  expect(body).toContain(`Sitemap: ${BASE_URL}/sitemap.xml`)
})
