/** biome-ignore-all lint/style/useNamingConvention: catalog fixtures mirror snake_case fields */

import { describe, expect, it, mock } from 'bun:test'

const searchCatalogRepos = mock(() => ({
  repos: [{ id: 1, owner: 'demo', repo_name: 'plugin' }],
  total: 1,
  hasMore: false,
  pluginsCount: 1,
}))

mock.module('../../../lib/catalog.ts', () => ({
  getBrowsePageCount: () => 2,
  searchCatalogRepos,
}))

import BrowsePage from './page.tsx'

describe('browse page catalog access', () => {
  it('requests card-only data and avoids detail shards', async () => {
    await BrowsePage({ params: Promise.resolve({ page: '2' }) })
    expect(searchCatalogRepos).toHaveBeenCalledWith('', 'stars-desc', 1, 24, { summaries: 'omit' })
  })
})

it('canonicalizes the first browse page and rejects invalid page numbers', async () => {
  const { generateMetadata } = await import('./page.tsx')
  expect(await generateMetadata({ params: Promise.resolve({ page: '0' }) })).toEqual({})
  expect(await generateMetadata({ params: Promise.resolve({ page: '01' }) })).toEqual({})
  expect(await generateMetadata({ params: Promise.resolve({ page: '1' }) })).toMatchObject({
    alternates: { canonical: 'https://awesomeclaudeplugins.com/' },
  })
  expect(await generateMetadata({ params: Promise.resolve({ page: '2' }) })).toMatchObject({
    alternates: { canonical: 'https://awesomeclaudeplugins.com/browse/2' },
  })
  await expect(BrowsePage({ params: Promise.resolve({ page: '0' }) })).rejects.toMatchObject({ digest: 'NEXT_HTTP_ERROR_FALLBACK;404' })
  await expect(BrowsePage({ params: Promise.resolve({ page: '1' }) })).rejects.toMatchObject({ digest: 'NEXT_REDIRECT;replace;/;308;' })
})
