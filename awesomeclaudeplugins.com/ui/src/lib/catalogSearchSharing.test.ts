import { describe, expect, it } from 'bun:test'

let freshImportId = 0

async function importFreshCatalog(): Promise<typeof import('./catalog.ts')> {
  return (await import(`./catalog.ts?catalog-search-sharing=${freshImportId++}`)) as typeof import('./catalog.ts')
}

function restoreReaderCache(holder: Record<symbol, unknown>, key: symbol, previous: unknown): void {
  const current = holder[key] as { reader?: { close?: () => void } } | undefined
  try {
    if (current && current !== previous) current.reader?.close?.()
  } finally {
    if (previous === undefined) delete holder[key]
    else holder[key] = previous
  }
}

describe('catalog search index lifetime', () => {
  it('reuses one index when separate server bundles import catalog.ts', async () => {
    const key = Symbol.for('awesome-claude-plugins.sqlite-catalog-reader')
    const holder = globalThis as unknown as Record<symbol, unknown>
    const previous = holder[key]
    try {
      delete holder[key]
      const first = await importFreshCatalog()
      const total = first.searchCatalogRepos('superpowers', 'stars-desc').total
      const entry = holder[key]
      expect(entry).toBeDefined()

      const second = await importFreshCatalog()
      expect(second.searchCatalogRepos('superpowers', 'stars-desc').total).toBe(total)
      expect(holder[key]).toBe(entry)
    } finally {
      restoreReaderCache(holder, key, previous)
    }
  })
  it('keeps non-searchable queries empty without loading SQLite', async () => {
    const key = Symbol.for('awesome-claude-plugins.sqlite-catalog-reader')
    const holder = globalThis as unknown as Record<symbol, unknown>
    const previous = holder[key]
    try {
      delete holder[key]
      const { searchCatalogRepos } = await importFreshCatalog()
      const { hasSearchableTerms } = await import('@awesome-claude-plugins/catalog-snapshot/read')

      for (const query of ['c', 'c?', '?', '!!!', '   !!!   ', '+', '#']) {
        expect(hasSearchableTerms(query.trim().toLowerCase())).toBe(false)
        expect(searchCatalogRepos(query, 'stars-desc')).toMatchObject({
          repos: [],
          total: 0,
          pluginsCount: 0,
          hasMore: false,
        })
        expect(holder[key]).toBeUndefined()
      }

      for (const query of ['c++', 'C#', '#devtools', 'claude c']) {
        expect(hasSearchableTerms(query)).toBe(true)
      }
      searchCatalogRepos('claude c', 'stars-desc')
      expect(holder[key]).toBeDefined()
    } finally {
      restoreReaderCache(holder, key, previous)
    }
  })
})
