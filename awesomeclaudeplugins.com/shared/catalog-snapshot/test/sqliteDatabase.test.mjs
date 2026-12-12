import assert from 'node:assert/strict'
import { describe, it } from 'bun:test'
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
})
