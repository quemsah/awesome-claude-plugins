import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSqliteDatabase } from '@awesome-claude-plugins/catalog-snapshot/sqliteDatabase'
import {
  deserializeBaseline,
  hasSqliteHeader,
  loadBaseline,
  saveBaseline,
  sendIndexNowBatch,
  serializeBaseline,
} from './indexnow-state.mjs'

const url = 'https://awesomeclaudeplugins.com/org/repo'
const INVALID_BASELINE_PATTERN = /Invalid IndexNow baseline/
const INVALID_RECORD_PATTERN = /Invalid IndexNow baseline record/
const API_FAILURE_PATTERN = /IndexNow rejected the request: 503 Service Unavailable - retry later/
const INJECTED_FAILURE_PATTERN = /injected baseline failure/

test('baseline roundtrips and filters to URLs confirmed in live sitemap', () => {
  const records = new Map([
    ['org/repo', { fingerprint: 'a1', url }],
    ['org/other', { fingerprint: 'a2', url: 'https://awesomeclaudeplugins.com/org/other' }],
  ])
  const json = serializeBaseline(records, new Set([url]))
  assert.deepEqual([...deserializeBaseline(json)], [['org/repo', { fingerprint: 'a1', url }]])
  assert.deepEqual([...deserializeBaseline(serializeBaseline(records))], [...records])
})

test('sqlite baseline roundtrips and filters accurately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'indexnow-state-test-'))
  const dbPath = join(dir, 'indexnow-state.sqlite')
  try {
    const records = new Map([
      ['org/repo', { fingerprint: 'a1', url }],
      ['org/other', { fingerprint: 'a2', url: 'https://awesomeclaudeplugins.com/org/other' }],
    ])
    saveBaseline(dbPath, records, new Set([url]))
    const loaded = loadBaseline(dbPath)
    assert.deepEqual([...loaded], [['org/repo', { fingerprint: 'a1', url }]])

    saveBaseline(dbPath, records)
    const reloaded = loadBaseline(dbPath)
    assert.deepEqual([...reloaded], [...records])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite baseline replacement rolls back its delete and metadata update when a later insert fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'indexnow-rollback-test-'))
  const dbPath = join(dir, 'indexnow-state.sqlite')
  const previous = new Map([
    ['org/repo', { fingerprint: 'old-fingerprint', url }],
    ['org/other', { fingerprint: 'other-fingerprint', url: 'https://awesomeclaudeplugins.com/org/other' }],
  ])

  try {
    saveBaseline(dbPath, previous)
    const db = openSqliteDatabase(dbPath)
    try {
      const historicalUpdatedAt = '2000-01-01T00:00:00.000Z'
      db.prepare("UPDATE metadata SET value = ? WHERE key = 'updated_at'").run(historicalUpdatedAt)
      db.exec(`
        CREATE TRIGGER reject_baseline_record
        BEFORE INSERT ON records
        WHEN NEW.key = 'org/rejected'
        BEGIN
          SELECT RAISE(ABORT, 'injected baseline failure');
        END;
      `)
      const previousUpdatedAt = db.prepare("SELECT value FROM metadata WHERE key = 'updated_at'").get()
      assert.equal(previousUpdatedAt.value, historicalUpdatedAt)

      assert.throws(
        () =>
          saveBaseline(
            db,
            new Map([
              ['org/repo', { fingerprint: 'new-fingerprint', url }],
              ['org/rejected', { fingerprint: 'rejected-fingerprint', url: 'https://awesomeclaudeplugins.com/org/rejected' }],
            ])
          ),
        INJECTED_FAILURE_PATTERN
      )

      assert.deepEqual([...loadBaseline(db)], [...previous])
      assert.deepEqual(db.prepare("SELECT value FROM metadata WHERE key = 'updated_at'").get(), previousUpdatedAt)
    } finally {
      db.close(true)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadBaseline transparently migrates/reads legacy JSON baseline files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'indexnow-legacy-test-'))
  const jsonPath = join(dir, 'repos.json')
  try {
    const records = new Map([['org/repo', { fingerprint: 'f1', url }]])
    writeFileSync(jsonPath, serializeBaseline(records))
    const loaded = loadBaseline(jsonPath)
    assert.deepEqual([...loaded], [...records])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('detects SQLite baselines from the fixed magic header while still reading legacy JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'indexnow-header-test-'))
  const dbPath = join(dir, 'indexnow-state.sqlite')
  const jsonPath = join(dir, 'repos.json')
  const truncatedPath = join(dir, 'truncated.sqlite')
  try {
    const records = new Map([['org/repo', { fingerprint: 'f1', url }]])
    saveBaseline(dbPath, records)
    writeFileSync(jsonPath, `  \n${serializeBaseline(records)}`)
    writeFileSync(truncatedPath, 'SQLite format')

    assert.equal(hasSqliteHeader(dbPath), true)
    assert.equal(hasSqliteHeader(jsonPath), false)
    assert.equal(hasSqliteHeader(truncatedPath), false)
    assert.deepEqual([...loadBaseline(dbPath)], [...records])
    assert.deepEqual([...loadBaseline(jsonPath)], [...records])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadBaseline reads SQLite rows without running DDL on readonly handles', () => {
  const row = { key: 'org/repo', url, fingerprint: 'f1' }
  const preparedSql = []
  const db = {
    exec(sql) {
      throw new Error(`loadBaseline must not execute DDL: ${sql}`)
    },
    prepare(sql) {
      preparedSql.push(sql)
      return {
        all: () => [row],
      }
    },
  }

  assert.deepEqual([...loadBaseline(db)], [[row.key, { url, fingerprint: row.fingerprint }]])
  assert.equal(preparedSql.length, 1)
  assert.ok(preparedSql[0].startsWith('SELECT'))
})

test('rejects invalid or truncated baseline and cannot silently advance it', () => {
  assert.throws(() => deserializeBaseline('not json'), SyntaxError)
  assert.throws(() => deserializeBaseline('{"version":2,"records":{}}'), INVALID_BASELINE_PATTERN)
  assert.throws(() => deserializeBaseline('{"version":1,"records":{"x":{}}}'), INVALID_RECORD_PATTERN)
})

test('submits an IndexNow batch with the correct site and verification key', async () => {
  const requests = []
  const fetcher = async (endpoint, options) => {
    requests.push({ endpoint, options })
    return { ok: true }
  }
  await sendIndexNowBatch(
    [url],
    {
      siteUrl: 'https://awesomeclaudeplugins.com',
      key: 'test-key',
      keyLocation: 'https://awesomeclaudeplugins.com/key.txt',
    },
    fetcher
  )
  assert.equal(requests.length, 1)
  assert.equal(requests[0].endpoint, 'https://api.indexnow.org/indexnow')
  assert.equal(requests[0].options.method, 'POST')
  assert.ok(requests[0].options.signal instanceof AbortSignal, 'HTTP submissions must be time-bounded')
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    host: 'awesomeclaudeplugins.com',
    key: 'test-key',
    keyLocation: 'https://awesomeclaudeplugins.com/key.txt',
    urlList: [url],
  })
})

test('failed API submissions reject, preventing the caller from persisting a new baseline', async () => {
  await assert.rejects(
    sendIndexNowBatch([url], { siteUrl: 'https://awesomeclaudeplugins.com', key: 'k', keyLocation: url }, async () => ({
      ok: false,
      status: 503,
      statusText: 'Service Unavailable',
      text: async () => 'retry later',
    })),
    API_FAILURE_PATTERN
  )
})
