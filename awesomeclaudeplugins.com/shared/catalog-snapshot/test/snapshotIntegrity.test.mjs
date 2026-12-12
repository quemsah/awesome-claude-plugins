import { Database } from 'bun:sqlite'
import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildPublicCatalog } from '../src/build.js'
import { IncompatibleSchemaError } from '../src/errors.js'
import { openPublicCatalog } from '../src/read.js'

it('refuses to open damaged or structurally incomplete catalog snapshots', () => {
  const directory = mkdtempSync(join(tmpdir(), 'catalog-integrity-'))
  try {
    const corrupt = join(directory, 'corrupt.sqlite')
    writeFileSync(corrupt, 'not a SQLite database')
    expect(() => openPublicCatalog(corrupt)).toThrow(/Cannot open database|Missing or corrupt catalog_metadata/)

    const empty = join(directory, 'empty.sqlite')
    const emptyDb = new Database(empty)
    emptyDb.close(true)
    expect(() => openPublicCatalog(empty)).toThrow(IncompatibleSchemaError)

    const incomplete = join(directory, 'incomplete.sqlite')
    buildPublicCatalog({ records: [], stats: [], snapshotId: 'integrity-test' }, incomplete)
    const db = new Database(incomplete)
    try {
      db.exec('DROP TABLE statistics')
    } finally {
      db.close(true)
    }
    expect(() => openPublicCatalog(incomplete)).toThrow(IncompatibleSchemaError)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
