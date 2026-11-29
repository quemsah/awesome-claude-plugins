import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, it } from 'vitest'
import { cleanupPublishedArtifacts } from './artifactRetention.js'
import { snapshotDiagnostic } from './publishRun.js'

it('retains the newest three confirmed artifacts and never deletes unconfirmed or unsafe files', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'artifact-retention-')))
  const root = join(directory, 'catalog-artifacts')
  const db = new Database(join(directory, 'crawler.sqlite'))
  try {
    db.exec(`
      CREATE TABLE runs (run_id TEXT, status TEXT, commit_sha TEXT, pending_commit_sha TEXT, published_at TEXT);
      CREATE TABLE publication_lease (run_id TEXT);
      CREATE TABLE artifact_publications (
        run_id TEXT, state TEXT, artifact_path TEXT, artifact_url TEXT, release_pointer TEXT,
        snapshot_id TEXT, catalog_fingerprint TEXT, artifact_sha256 TEXT, uploaded_at TEXT
      );
    `)
    const insert = (id: string, date: string, status = 'published', state = 'uploaded', pathOverride?: string) => {
      const path = pathOverride ?? join(root, id, 'catalog.sqlite')
      if (!pathOverride) {
        mkdirSync(join(root, id), { recursive: true })
        writeFileSync(path, 'snapshot')
      }
      const url = `https://github.com/example/catalog/releases/download/${id}/catalog.sqlite`
      const pointer = { snapshotId: id, catalogFingerprint: 'fingerprint', artifactSha256: 'sha', artifactUrl: url }
      db.prepare('INSERT INTO runs VALUES (?, ?, ?, NULL, ?)').run(id, status, 'a'.repeat(40), date)
      db.prepare('INSERT INTO artifact_publications VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        id,
        state,
        path,
        url,
        JSON.stringify(pointer),
        id,
        'fingerprint',
        'sha',
        date,
      )
      return path
    }
    const oldest = insert('old', '2026-11-01')
    const recent = ['02', '03', '04'].map((day) => insert(`recent-${day}`, `2026-11-${day}`))
    const pending = insert('pending', '2026-10-01', 'completed', 'prepared')
    const uploadedOnly = insert('uploaded-only', '2026-10-01', 'completed')
    const failed = insert('failed', '2026-10-01', 'failed', 'failed')
    const leased = insert('leased', '2026-10-01')
    db.prepare('INSERT INTO publication_lease VALUES (?)').run('leased')
    const noProof = insert('no-proof', '2026-10-01')
    db.prepare("UPDATE artifact_publications SET artifact_url = NULL WHERE run_id = 'no-proof'").run()
    const outside = join(directory, 'outside.sqlite')
    writeFileSync(outside, 'outside')
    insert('outside', '2026-10-01', 'published', 'uploaded', outside)
    const linked = insert('linked', '2026-10-01')
    rmSync(linked)
    symlinkSync(outside, linked)

    expect(cleanupPublishedArtifacts(db, root)).toMatchObject({ removed: 1, bytesFreed: 8, errors: 0 })
    expect(existsSync(oldest)).toBe(false)
    for (const path of [...recent, pending, uploadedOnly, failed, leased, noProof, outside, linked, db.name]) {
      expect(existsSync(path)).toBe(true)
    }
    expect(cleanupPublishedArtifacts(db, root).removed).toBe(0)
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

it('preserves safe disk failure diagnostics without exposing arbitrary error messages or codes', () => {
  const diskError = Object.assign(new Error('private-path'), { code: 'SQLITE_FULL' })
  expect(snapshotDiagnostic('prepare_artifact', new Error('wrapper', { cause: diskError }))).toEqual({
    stage: 'prepare_artifact',
    code: 'SQLITE_FULL',
  })
  expect(snapshotDiagnostic('upload_asset', Object.assign(new Error('private-token'), { code: 'private-token' }))).toEqual({
    stage: 'upload_asset',
    code: 'UNKNOWN',
  })
})
