import { expect, it } from 'bun:test'
import { buildSearchUrl, defaultSortOption, parseSortOption, validSortOptions } from './searchState.ts'

it('accepts supported sorts and falls back for missing or unknown sorts', () => {
  for (const sort of validSortOptions) {
    expect(parseSortOption(sort)).toBe(sort)
  }
  for (const sort of [null, undefined, '', 'not-a-sort']) {
    expect(parseSortOption(sort)).toBe(defaultSortOption)
  }
})

it('preserves unrelated parameters while replacing search and sort', () => {
  const result = buildSearchUrl('/browse/2', 'q=old&sort=stars-desc&from=home', {
    searchTerm: '  code & tools  ',
    sortOption: 'forks-desc',
  })
  expect(result).toBe('/browse/2?q=code+%26+tools&sort=forks-desc&from=home')
})

it('omits empty queries and default sorts without leaving an empty query string', () => {
  expect(buildSearchUrl('/', 'q=old&sort=forks-desc', { searchTerm: '  ', sortOption: defaultSortOption })).toBe('/')
  expect(buildSearchUrl('/', 'q=old&from=home', { searchTerm: '', sortOption: defaultSortOption })).toBe('/?from=home')
})
