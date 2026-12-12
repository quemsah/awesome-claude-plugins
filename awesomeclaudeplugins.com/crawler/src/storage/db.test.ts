import { expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, openReadOnlyDatabase } from './db.js'

it('rejects unsafe Railway database paths before opening either connection', () => {
  for (const open of [openDatabase, openReadOnlyDatabase]) {
    for (const path of ['relative.sqlite', '/data', '/data/../outside.sqlite']) {
      expect(() => open(path, { railway: true, mountInfo: '' })).toThrow('absolute database file inside /data')
    }
    expect(() => open('/data/catalog.sqlite', { railway: true, mountInfo: '' })).toThrow('separate mounted volume')
  }
})

it('requires a database path for local connections', () => {
  expect(() => openDatabase('')).toThrow('DB_PATH is required')
  expect(() => openReadOnlyDatabase('')).toThrow('DB_PATH is required')
})

it('never creates a missing database in read-only mode and refuses writes to existing files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'crawler-readonly-'))
  const path = join(directory, 'catalog.sqlite')
  try {
    expect(() => openReadOnlyDatabase(path)).toThrow()
    expect(existsSync(path)).toBe(false)
    const writable = openDatabase(path)
    try {
      writable.exec('CREATE TABLE coverage_probe (value TEXT NOT NULL)')
      writable.prepare('INSERT INTO coverage_probe VALUES (?)').run('preserved')
    } finally {
      writable.close(true)
    }
    const readonly = openReadOnlyDatabase(path)
    try {
      expect(readonly.prepare('SELECT value FROM coverage_probe').get()).toEqual({ value: 'preserved' })
      expect(() => readonly.exec("INSERT INTO coverage_probe VALUES ('forbidden')")).toThrow()
    } finally {
      readonly.close(true)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
