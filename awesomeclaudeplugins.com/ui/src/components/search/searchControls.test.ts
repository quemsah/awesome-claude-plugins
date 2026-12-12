import { expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SearchControls } from './SearchControls.tsx'

function renderSearchControls(filteredPluginCount: number, filteredRepoCount: number): string {
  return renderToStaticMarkup(
    createElement(SearchControls, {
      filteredPluginCount,
      filteredRepoCount,
      navigationVersion: 0,
      onSearchChange: () => {},
      onSortChange: () => {},
      searchTerm: 'agent',
      sortOption: 'stars-desc',
    })
  )
}

it('renders the current query, selected sort, and correctly singular result counts', () => {
  const html = renderSearchControls(1, 1)

  expect(html).toContain('aria-label="Search repositories"')
  expect(html).toContain('value="agent"')
  expect(html).toContain('Stars')
  expect(html).toContain('1 plugin available across 1 repository')
})

it('pluralizes zero and multiple result counts', () => {
  const html = renderSearchControls(0, 12)

  expect(html).toContain('0 plugins available across 12 repositories')
})
