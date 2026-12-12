import assert from 'node:assert/strict'
import { describe, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqliteDatabase } from '../src/sqliteDatabase.js'

describe('openSqliteDatabase', () => {
  it('rejects missing positional bindings and preserves explicit NULL values', () => {
    const db = openSqliteDatabase(':memory:')
    try {
      assert.throws(() => db.query('SELECT ? AS value').get(), /expected 1 positional bindings, received 0/i)
      assert.deepEqual(db.query('SELECT ? AS value').get(null), { value: null })
      const reusable = db.prepare('SELECT ? AS value')
      assert.deepEqual(reusable.get('remembered'), { value: 'remembered' })
      assert.deepEqual(reusable.get(), { value: 'remembered' })
    } finally {
      db.close(true)
    }
  })

  it('rejects missing named bindings through Bun strict mode', () => {
    const db = openSqliteDatabase(':memory:')
    try {
      assert.throws(() => db.query('SELECT $value').get({ typo: 'missing' }), /Missing parameter "value"/)
      assert.deepEqual(db.query('SELECT $value AS value').get({ value: 'bound' }), { value: 'bound' })
    } finally {
      db.close(true)
    }
  })

  it('preserves positional and named undefined-to-NULL bindings on a file database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sqlite-bindings-'))
    const path = join(directory, 'bindings.sqlite')
    try {
      const db = openSqliteDatabase(path)
      try {
        db.exec('CREATE TABLE bindings (source TEXT NOT NULL, value TEXT)')
        db.prepare('INSERT INTO bindings (source, value) VALUES (?, ?)').run('positional', undefined)
        db.prepare('INSERT INTO bindings (source, value) VALUES ($source, $value)').run({ source: 'named', value: undefined })
        db.prepare('INSERT INTO bindings (source, value) VALUES (?, ?)').run('explicit-null', null)
      } finally {
        db.close(true)
      }

      assert.equal(existsSync(path), true)
      const reopened = openSqliteDatabase(path)
      try {
        assert.deepEqual(
          reopened.prepare('SELECT source, value, typeof(value) AS storage_type FROM bindings ORDER BY source').all(),
          [
            { source: 'explicit-null', value: null, storage_type: 'null' },
            { source: 'named', value: null, storage_type: 'null' },
            { source: 'positional', value: null, storage_type: 'null' },
          ],
        )
      } finally {
        reopened.close(true)
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
