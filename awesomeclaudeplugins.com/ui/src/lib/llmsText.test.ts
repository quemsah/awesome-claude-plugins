/** biome-ignore-all lint/style/useNamingConvention: Test assertion mirrors catalog field names. */

import { describe, expect, it } from 'bun:test'
import { GET as feedJson } from '../app/feed.json/route.ts'
import { GET as llmsTxt } from '../app/llms.txt/route.ts'
import { getCanonicalCatalogRepos, searchCatalogRepos } from './catalog.ts'
import { getCatalogSummary } from './llmsText.ts'

describe('catalog totals the machine surfaces publish', () => {
  it('deduplicates repository paths case-insensitively even when given raw-style records', () => {
    const repo = getCanonicalCatalogRepos()[0]
    if (!(repo?.owner && repo.repo_name)) {
      throw new Error('Expected the canonical catalog to contain a repository')
    }

    const duplicate = {
      ...repo,
      owner: repo.owner.toUpperCase(),
      repo_name: repo.repo_name.toUpperCase(),
    }

    expect(getCatalogSummary([repo, duplicate], []).repoCount).toBe(1)
  })

  it('matches the repository and plugin totals the home page shows', async () => {
    const home = searchCatalogRepos('', 'stars-desc')
    const llms = await (await llmsTxt()).text()
    const feed = (await (await feedJson()).json()) as { items: { content_text: string }[] }

    expect(llms).toContain(`- Repositories indexed: ${home.total}`)
    expect(llms).toContain(`- Plugin entries reported by catalog data: ${home.pluginsCount}`)
    const firstFeedItem = feed.items.at(0)
    if (!firstFeedItem) throw new Error('Expected the feed to contain its catalog summary item')
    expect(firstFeedItem.content_text).toContain(`The catalog contains ${home.total} repositories`)
    expect(firstFeedItem.content_text).toContain(`and ${home.pluginsCount} reported plugin entries`)
  })

  it('omits web framework implementation details and links to Next.js', async () => {
    const llms = await (await llmsTxt()).text()

    expect(llms).not.toContain('## Technical Implementation')
    expect(llms).not.toContain('Next.js')
    expect(llms).not.toContain('Tailwind CSS')
    expect(llms).not.toContain('nextjs.org')
    expect(llms).toContain('## Usage Guidelines')
    expect(llms).toContain('standalone plugins instead provide session-local loading instructions')
    expect(llms).toContain('standalone entries provide session-local loading instructions')
  })
})

it('selects the most recent valid snapshot independent of input order', () => {
  expect(
    getCatalogSummary(
      [],
      [
        { id: 1, date: '2026-01-01', size: 1 },
        { id: 2, date: 'invalid', size: 2 },
        { id: 3, date: '2026-03-01', size: 3 },
        { id: 4, date: '2026-02-01', size: 4 },
      ]
    )
  ).toEqual({ repoCount: 0, pluginRepositoryCount: 0, pluginCount: 0, updatedAt: '2026-03-01' })
})
