/** biome-ignore-all lint/style/useNamingConvention: Test assertion mirrors JSON Feed field names. */
import { describe, expect, it } from 'bun:test'
import { GET as feedJson } from '../app/feed.json/route.ts'
import { GET as llmsTxt } from '../app/llms.txt/route.ts'
import { searchCatalogRepos } from './catalog.ts'

describe('catalog totals the machine surfaces publish', () => {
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
