import { afterAll } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SnapshotInput } from '@awesome-claude-plugins/catalog-snapshot'
import { buildPublicCatalog } from '@awesome-claude-plugins/catalog-snapshot/build'
import fixtureRepos from './fixtures/repos.json' with { type: 'json' }

const fixtureDirectory = mkdtempSync(join(tmpdir(), 'bun-test-catalog-fixture-'))
const fixtureDbPath = join(fixtureDirectory, 'catalog.sqlite')
const fixtureManifestPath = join(fixtureDirectory, 'catalog.manifest.json')
const previousSqlitePath = process.env.CATALOG_SQLITE_PATH
const previousManifestPath = process.env.CATALOG_MANIFEST_PATH

function restoreEnvironment(): void {
  if (previousSqlitePath === undefined) delete process.env.CATALOG_SQLITE_PATH
  else process.env.CATALOG_SQLITE_PATH = previousSqlitePath

  if (previousManifestPath === undefined) delete process.env.CATALOG_MANIFEST_PATH
  else process.env.CATALOG_MANIFEST_PATH = previousManifestPath
}

function cleanupFixtureFiles(): void {
  restoreEnvironment()
  rmSync(fixtureDirectory, { recursive: true, force: true })
}

async function cleanupFixture(): Promise<void> {
  try {
    const { sqliteCloseCatalog } = await import('../lib/sqliteCatalogStore.ts')
    const { closeMarkdownPathDatabase } = await import('../lib/markdownPaths.ts')
    try {
      sqliteCloseCatalog()
    } finally {
      closeMarkdownPathDatabase()
    }
  } finally {
    cleanupFixtureFiles()
  }
}

afterAll(cleanupFixture)

try {
  const manifest = buildPublicCatalog(
    {
      records: fixtureRepos as unknown as SnapshotInput['records'],
      stats: [{ id: 1, date: '2026-03-01', size: fixtureRepos.length }],
      snapshotId: 'bun-test-fixture',
    },
    fixtureDbPath
  )
  writeFileSync(fixtureManifestPath, JSON.stringify(manifest, null, 2), 'utf8')
  process.env.CATALOG_SQLITE_PATH = fixtureDbPath
  process.env.CATALOG_MANIFEST_PATH = fixtureManifestPath
} catch (error) {
  cleanupFixtureFiles()
  throw error
}
