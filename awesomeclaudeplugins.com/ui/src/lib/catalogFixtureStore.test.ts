import { expect, it } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { PublishedReposArraySchema } from '@awesome-claude-plugins/catalog-contract'
import { setEnvironment } from '../test/environment.ts'
import { getCatalog } from './catalogStore.ts'

it('loads an isolated catalog file without replacing the checked-in snapshot', async () => {
  const key = Symbol.for('awesome-claude-plugins.catalog')
  const holder = globalThis as unknown as Record<symbol, unknown>
  const previous = holder[key]
  const restoreEnvironment = setEnvironment([
    ['CATALOG_DATA_PATH', fileURLToPath(new URL('../../tests/e2e/fixtures/standalone-repos.json', import.meta.url))],
  ])
  try {
    delete holder[key]
    const repos = PublishedReposArraySchema.parse(getCatalog())
    expect(repos).toHaveLength(2)
    expect(repos.map((repo) => repo.repo_name)).toEqual(['capsule', 'market-hub'])
    const firstRepo = repos.at(0)
    if (!firstRepo) throw new Error('Expected the standalone fixture repository')
    expect(firstRepo.manifest_kind).toBe('standalone-plugin')
    expect(getCatalog()).toBe(getCatalog())
  } finally {
    if (previous === undefined) delete holder[key]
    else holder[key] = previous
    restoreEnvironment()
  }
})
