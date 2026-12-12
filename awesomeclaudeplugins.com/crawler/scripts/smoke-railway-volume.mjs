import assert from 'node:assert/strict'
import { sqlitePragma } from '../../shared/catalog-snapshot/src/sqlitePragma.js'
import { openDatabase, openReadOnlyDatabase } from '../dist/storage/db.js'

const dbPath = process.env.DB_PATH
assert.equal(dbPath, '/data/catalog.sqlite', 'Run with DB_PATH=/data/catalog.sqlite and a mounted /data volume')
const railwayOptions = { railway: true }
const probeKey = `bun-volume-smoke:${process.pid}`

const writable = openDatabase(dbPath, railwayOptions)
try {
  assert.equal(sqlitePragma(writable, 'user_version', { simple: true }), 25)
  writable
    .query('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(probeKey, 'persisted')
  assert.throws(() => writable.query('SELECT ?').get())
} finally {
  writable.close(true)
}

const reopened = openDatabase(dbPath, railwayOptions)
try {
  assert.deepEqual(reopened.query('SELECT value FROM settings WHERE key = ?').get(probeKey), { value: 'persisted' })
  reopened.query('DELETE FROM settings WHERE key = ?').run(probeKey)
} finally {
  reopened.close(true)
}

const readonly = openReadOnlyDatabase(dbPath, railwayOptions)
try {
  assert.equal(sqlitePragma(readonly, 'user_version', { simple: true }), 25)
  assert.throws(() => readonly.query('INSERT INTO settings (key, value) VALUES (?, ?)').run(probeKey, 'forbidden'))
} finally {
  readonly.close(true)
}

console.log('Railway /data SQLite smoke passed: mounted volume, schema 25, durable write, strict bindings, read-only and close')
