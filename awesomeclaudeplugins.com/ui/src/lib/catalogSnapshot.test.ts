import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PublishedReposArraySchema } from '@awesome-claude-plugins/catalog-contract'
import { type SnapshotManifest, SnapshotMismatchError } from '@awesome-claude-plugins/catalog-snapshot'
import { buildPublicCatalog } from '@awesome-claude-plugins/catalog-snapshot/build'
import fixtureRepos from '../../tests/e2e/fixtures/standalone-repos.json' with { type: 'json' }
import { GET as getCatalogVersion } from '../app/api/catalog-version/route.ts'
import { GET as getLlmsText } from '../app/llms.txt/route.ts'
import { setEnvironment } from '../test/environment.ts'
import { findCatalogRepo, getCatalogCanonicalCount } from './catalog.ts'
import { sqliteCloseCatalog } from './sqliteCatalogStore.ts'

const directory = mkdtempSync(join(tmpdir(), 'catalog-read-contract-'))
const databasePath = join(directory, 'catalog.sqlite')
const manifestPath = join(directory, 'catalog.manifest.json')
let manifest: SnapshotManifest
let restoreEnvironment: () => void

beforeAll(() => {
  manifest = buildPublicCatalog(
    { records: PublishedReposArraySchema.parse(fixtureRepos), stats: [], snapshotId: 'catalog-read-contract' },
    databasePath
  )
})

beforeEach(() => {
  restoreEnvironment = setEnvironment([
    ['CATALOG_SQLITE_PATH', databasePath],
    ['CATALOG_MANIFEST_PATH', manifestPath],
    ['NODE_ENV', 'production'],
  ])
})

afterEach(() => {
  sqliteCloseCatalog()
  restoreEnvironment()
  rmSync(manifestPath, { force: true })
})

afterAll(() => rmSync(directory, { recursive: true, force: true }))

it('reads the configured Catalog Snapshot and serves its version', async () => {
  writeFileSync(manifestPath, JSON.stringify(manifest))

  expect(getCatalogCanonicalCount()).toBe(2)
  expect(findCatalogRepo('ACME/CAPSULE')?.manifest_kind).toBe('standalone-plugin')
  expect(findCatalogRepo('unrelated/capsule')).toBeUndefined()
  expect(await getCatalogVersion().json()).toEqual({ sha256: manifest.catalogFingerprint, snapshotId: manifest.snapshotId })
})

it('does not report a catalog update date in llms.txt without statistics', async () => {
  writeFileSync(manifestPath, JSON.stringify(manifest))

  expect(await getLlmsText().text()).toContain('- Last catalog update: unknown')
})

it('requires a manifest in production and accepts a local Catalog Snapshot without one', () => {
  expect(() => getCatalogCanonicalCount()).toThrow('Production SQLite catalog manifest does not exist')

  const restoreNodeEnv = setEnvironment([['NODE_ENV', 'test']])
  try {
    expect(getCatalogCanonicalCount()).toBe(2)
  } finally {
    restoreNodeEnv()
  }
})

it('rejects a malformed manifest', () => {
  writeFileSync(manifestPath, JSON.stringify({ snapshotId: manifest.snapshotId }))

  expect(() => getCatalogVersion()).toThrow('Failed to parse SQLite catalog manifest')
})

it('rejects a manifest belonging to another Catalog Snapshot', () => {
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, snapshotId: 'another-snapshot' }))

  expect(() => getCatalogVersion()).toThrow(SnapshotMismatchError)
})
