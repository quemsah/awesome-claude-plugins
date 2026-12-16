import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openPublicCatalog, type PublicCatalogReader } from '@awesome-claude-plugins/catalog-snapshot/read'

const SQLITE_READER_KEY = Symbol.for('awesome-claude-plugins.sqlite-catalog-reader')

type GlobalWithSqliteReader = typeof globalThis & {
  [SQLITE_READER_KEY]?: {
    dbPath: string
    reader: PublicCatalogReader
  }
}

function getSqliteDbPath(): string {
  return process.env.CATALOG_SQLITE_PATH || join(process.cwd(), 'src/data/catalog.sqlite')
}

function getSqliteManifestPath(): string {
  return process.env.CATALOG_MANIFEST_PATH || join(process.cwd(), 'src/data/catalog.manifest.json')
}

export function getSqliteReader(): PublicCatalogReader {
  const root = globalThis as GlobalWithSqliteReader
  const dbPath = getSqliteDbPath()

  const cached = root[SQLITE_READER_KEY]
  if (cached?.dbPath === dbPath) {
    if (typeof cached.reader.isOpen === 'function' ? cached.reader.isOpen() : true) {
      return cached.reader
    }
  }

  if (root[SQLITE_READER_KEY]) {
    try {
      root[SQLITE_READER_KEY].reader.close()
    } catch {}
    delete root[SQLITE_READER_KEY]
  }

  if (!existsSync(dbPath)) {
    throw new Error(`Database file does not exist: ${dbPath}`)
  }

  let expected: { schemaVersion?: number; snapshotId?: string; catalogFingerprint?: string } = { schemaVersion: 1 }
  const manifestPath = getSqliteManifestPath()
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (
        !manifest ||
        typeof manifest !== 'object' ||
        Array.isArray(manifest) ||
        typeof manifest.snapshotId !== 'string' ||
        typeof manifest.catalogFingerprint !== 'string'
      ) {
        throw new Error(`Invalid manifest structure at ${manifestPath}`)
      }
      expected = {
        schemaVersion: 1,
        snapshotId: manifest.snapshotId,
        catalogFingerprint: manifest.catalogFingerprint,
      }
    } catch (error) {
      throw new Error(`Failed to parse SQLite catalog manifest: ${manifestPath}`, { cause: error })
    }
  } else if (process.env.NODE_ENV === 'production') {
    throw new Error(`Production SQLite catalog manifest does not exist: ${manifestPath}`)
  }

  const reader = openPublicCatalog(dbPath, expected)
  root[SQLITE_READER_KEY] = {
    dbPath,
    reader,
  }
  return reader
}

export function sqliteCloseCatalog(): void {
  const root = globalThis as GlobalWithSqliteReader
  if (root[SQLITE_READER_KEY]) {
    try {
      root[SQLITE_READER_KEY].reader.close()
    } catch {}
    delete root[SQLITE_READER_KEY]
  }
}
