import { Database } from 'bun:sqlite'
import { expect, it } from 'bun:test'
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    try {
      symlinkSync(outside, linked)
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EPERM')) throw error
      linkSync(outside, linked)
    }

    const missing = insert('missing', '2026-11-05')
    rmSync(missing)
    expect(cleanupPublishedArtifacts(db, root)).toMatchObject({ removed: 1, bytesFreed: 8, errors: 0 })
    expect(existsSync(oldest)).toBe(false)
    for (const path of [...recent, pending, uploadedOnly, failed, leased, noProof, outside, linked, db.filename]) {
      expect(existsSync(path)).toBe(true)
    }
    expect(cleanupPublishedArtifacts(db, root).removed).toBe(0)
  } finally {
    db.close(true)
    rmSync(directory, { recursive: true, force: true })
  }
})

it('cleans stale build and upload scratch files only for terminal runs without active owners', () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'artifact-staging-')))
  const root = join(directory, 'catalog-artifacts')
  const db = new Database(join(directory, 'crawler.sqlite'))
  const now = new Date('2026-11-29T12:00:00Z')
  const old = new Date('2026-11-26T12:00:00Z')
  try {
    db.exec(`
      CREATE TABLE runs (run_id TEXT, status TEXT, commit_sha TEXT, pending_commit_sha TEXT, published_at TEXT);
      CREATE TABLE publication_lease (run_id TEXT);
      CREATE TABLE artifact_publications (
        run_id TEXT, state TEXT, artifact_path TEXT, artifact_url TEXT, release_pointer TEXT,
        snapshot_id TEXT, catalog_fingerprint TEXT, artifact_sha256 TEXT, uploaded_at TEXT
      );
    `)
    const insert = db.prepare('INSERT INTO runs VALUES (?, ?, NULL, NULL, NULL)')
    insert.run('terminal', 'failed')
    insert.run('pending', 'completed')
    insert.run('live', 'running')
    const stage = (id: string, pid: number, at: Date) => {
      const dir = join(root, id)
      mkdirSync(dir, { recursive: true })
      const path = join(dir, `catalog.sqlite.staging.${pid}.${at.getTime()}.abc.sqlite`)
      writeFileSync(path, 'staging')
      utimesSync(path, at, at)
      return path
    }
    const stale = stage('terminal', 2147483647, old)
    const fresh = stage('terminal', 2147483647, now)
    const livePid = stage('terminal', process.pid, old)
    const pending = stage('pending', 2147483647, old)
    const stageUpload = (id: string, nonce: string, at: Date) => {
      const path = join(root, id, `catalog.sqlite.upload-staging.${nonce.repeat(32)}.sqlite`)
      writeFileSync(path, 'upload')
      utimesSync(path, at, at)
      return path
    }
    const abandonedUpload = stageUpload('terminal', 'a', old)
    const freshUpload = stageUpload('terminal', 'b', now)
    const pendingUpload = stageUpload('pending', 'c', old)
    const lock = join(root, 'terminal', 'catalog.sqlite.build-lock')
    mkdirSync(lock)
    utimesSync(lock, old, old)
    expect(cleanupPublishedArtifacts(db, root, now.getTime()).removed).toBe(0)
    db.prepare("DELETE FROM runs WHERE run_id = 'live'").run()
    db.prepare("INSERT INTO publication_lease VALUES ('pending')").run()
    expect(cleanupPublishedArtifacts(db, root, now.getTime()).removed).toBe(0)
    db.prepare('DELETE FROM publication_lease').run()
    expect(cleanupPublishedArtifacts(db, root, now.getTime())).toMatchObject({ removed: 2, bytesFreed: 13 })
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(abandonedUpload)).toBe(false)
    for (const path of [fresh, livePid, pending, freshUpload, pendingUpload, lock]) expect(existsSync(path)).toBe(true)
    rmSync(fresh)
    rmSync(livePid)
    cleanupPublishedArtifacts(db, root, now.getTime())
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(pending)).toBe(true)
  } finally {
    db.close(true)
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
