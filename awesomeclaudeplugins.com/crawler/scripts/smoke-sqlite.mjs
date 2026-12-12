import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqliteDatabase } from '../../shared/catalog-snapshot/src/sqliteDatabase.js'

const directory = mkdtempSync(join(tmpdir(), 'bun-sqlite-smoke-'))
const dbPath = join(directory, 'smoke.sqlite')
try {
  const writable = openSqliteDatabase(dbPath)
  try {
    writable.exec('CREATE TABLE smoke (value TEXT NOT NULL)')
    writable.query('INSERT INTO smoke (value) VALUES (?)').run('persisted')
    let missingBindingRejected = false
    try {
      writable.query('SELECT ?').get()
    } catch {
      missingBindingRejected = true
    }
    if (!missingBindingRejected) throw new Error('SQLite smoke test accepted a missing SQL parameter')
  } finally {
    writable.close(true)
  }

  const readonly = openSqliteDatabase(dbPath, { readonly: true, create: false })
  try {
    const row = readonly.query('SELECT value FROM smoke').get()
    if (row?.value !== 'persisted') throw new Error('SQLite smoke test did not preserve the written value')
    let writeRejected = false
    try {
      readonly.query('INSERT INTO smoke (value) VALUES (?)').run('forbidden')
    } catch {
      writeRejected = true
    }
    if (!writeRejected) throw new Error('SQLite smoke test allowed a write in read-only mode')
  } finally {
    readonly.close(true)
  }

  console.log('Bun SQLite create, write, strict bindings, reopen, read-only, and close checks passed')
} finally {
  rmSync(directory, { recursive: true, force: true })
}
