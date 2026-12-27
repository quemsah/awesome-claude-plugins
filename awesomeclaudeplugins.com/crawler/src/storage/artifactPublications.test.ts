import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import {
  countArtifactPublicationsByPath,
  getArtifactPublication,
  hasArtifactTable,
  listPublishedUploadedArtifactPublications,
  markArtifactFailed,
  markArtifactUploaded,
  markPublicationPrepared,
  updatePublicationPointer,
  updatePublicationRecovery,
  upsertPreparedPublication,
} from './artifactPublications.js'
import { initializeSchema } from './schema.js'

const databases: Database[] = []

function database(schema = true): Database {
  const db = new Database(':memory:')
  if (schema) initializeSchema(db)
  databases.push(db)
  return db
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close(true)
})

function prepared(runId: string, overrides: Partial<Parameters<typeof upsertPreparedPublication>[1]> = {}) {
  return {
    run_id: runId,
    snapshot_id: `snapshot-${runId}`,
    catalog_fingerprint: `fingerprint-${runId}`,
    artifact_sha256: `sha-${runId}`,
    byte_size: 42,
    artifact_path: `/artifacts/${runId}/catalog.sqlite`,
    prepared_at: '2026-01-01T00:00:00.000Z',
    release_pointer: JSON.stringify({ snapshotId: `snapshot-${runId}` }),
    ...overrides,
  }
}

describe('artifactPublications storage', () => {
  it('detects the publication table only after the schema exists', () => {
    expect(hasArtifactTable(database(false))).toBe(false)
    expect(hasArtifactTable(database())).toBe(true)
    const closed = database()
    closed.close(true)
    expect(hasArtifactTable(closed)).toBe(false)
  })

  it('inserts and updates prepared publications without losing identity fields', () => {
    const db = database()
    expect(getArtifactPublication(db, 'run-1')).toBeNull()

    upsertPreparedPublication(db, prepared('run-1'))
    expect(getArtifactPublication(db, 'run-1')).toMatchObject({
      run_id: 'run-1',
      snapshot_id: 'snapshot-run-1',
      catalog_fingerprint: 'fingerprint-run-1',
      artifact_sha256: 'sha-run-1',
      state: 'prepared',
      byte_size: 42,
      artifact_path: '/artifacts/run-1/catalog.sqlite',
      diagnostic_code: null,
      uploaded_at: null,
      artifact_url: null,
      release_pointer: JSON.stringify({ snapshotId: 'snapshot-run-1' }),
    })

    upsertPreparedPublication(db, prepared('run-1', { snapshot_id: 'snapshot-updated', byte_size: 64 }))
    expect(getArtifactPublication(db, 'run-1')).toMatchObject({
      snapshot_id: 'snapshot-updated',
      byte_size: 64,
    })
  })

  it('transitions prepared, failed, and uploaded publication states', () => {
    const db = database()
    expect(markArtifactUploaded(db, 'missing')).toBe(false)
    expect(markArtifactFailed(db, 'missing', 'MISSING')).toBe(false)
    expect(markPublicationPrepared(db, 'missing')).toBe(false)
    expect(updatePublicationRecovery(db, 'missing', '/tmp/missing.sqlite')).toBe(false)

    upsertPreparedPublication(db, prepared('run-1'))
    expect(markArtifactFailed(db, 'run-1', 'UPLOAD_TIMEOUT')).toBe(true)
    expect(getArtifactPublication(db, 'run-1')).toMatchObject({ state: 'failed', diagnostic_code: 'UPLOAD_TIMEOUT' })

    expect(markPublicationPrepared(db, 'run-1')).toBe(true)
    expect(getArtifactPublication(db, 'run-1')).toMatchObject({ state: 'prepared', diagnostic_code: null })

    expect(markArtifactUploaded(db, 'run-1', '2026-01-02T00:00:00.000Z')).toBe(true)
    expect(getArtifactPublication(db, 'run-1')).toMatchObject({
      state: 'uploaded',
      uploaded_at: '2026-01-02T00:00:00.000Z',
    })
    expect(markArtifactFailed(db, 'run-1', 'LATE_FAILURE')).toBe(false)
    expect(getArtifactPublication(db, 'run-1')).toMatchObject({ state: 'uploaded', diagnostic_code: null })
    expect(markArtifactUploaded(db, 'run-1')).toBe(false)
  })

  it('coalesces release pointer and artifact URL details when uploading', () => {
    const db = database()
    upsertPreparedPublication(db, prepared('run-1'))
    expect(
      markArtifactUploaded(db, 'run-1', '2026-01-02T00:00:00.000Z', {
        releasePointer: '{"artifactUrl":"https://example.com/one"}',
        artifactUrl: 'https://example.com/one',
      }),
    ).toBe(true)
    expect(markArtifactUploaded(db, 'run-1', 'later')).toBe(false)

    upsertPreparedPublication(db, prepared('run-2'))
    expect(markArtifactUploaded(db, 'run-2', '2026-01-03T00:00:00.000Z')).toBe(true)
    expect(getArtifactPublication(db, 'run-2')).toMatchObject({
      state: 'uploaded',
      artifact_url: null,
      release_pointer: JSON.stringify({ snapshotId: 'snapshot-run-2' }),
    })
  })

  it('recovers failed and prepared publications while preserving uploaded state', () => {
    const db = database()
    upsertPreparedPublication(db, prepared('failed'))
    markArtifactFailed(db, 'failed', 'CRASH')
    expect(updatePublicationRecovery(db, 'failed', '/tmp/recovered.sqlite')).toBe(true)
    expect(getArtifactPublication(db, 'failed')).toMatchObject({
      state: 'prepared',
      artifact_path: '/tmp/recovered.sqlite',
      diagnostic_code: null,
    })

    upsertPreparedPublication(db, prepared('prepared'))
    db.prepare("UPDATE artifact_publications SET diagnostic_code = 'OLD' WHERE run_id = 'prepared'").run()
    expect(updatePublicationRecovery(db, 'prepared', '/tmp/prepared.sqlite')).toBe(true)
    expect(getArtifactPublication(db, 'prepared')).toMatchObject({
      state: 'prepared',
      artifact_path: '/tmp/prepared.sqlite',
      diagnostic_code: null,
    })

    upsertPreparedPublication(db, prepared('uploaded'))
    markArtifactUploaded(db, 'uploaded', '2026-01-02T00:00:00.000Z')
    expect(updatePublicationRecovery(db, 'uploaded', '/tmp/uploaded.sqlite')).toBe(true)
    expect(getArtifactPublication(db, 'uploaded')).toMatchObject({
      state: 'uploaded',
      artifact_path: '/tmp/uploaded.sqlite',
      diagnostic_code: null,
    })
  })

  it('updates the stored artifact pointer and URL', () => {
    const db = database()
    upsertPreparedPublication(db, prepared('run-1'))
    expect(updatePublicationPointer(db, 'run-1', 'https://example.com/catalog.sqlite', '{"artifactUrl":"url"}')).toBe(1)
    expect(getArtifactPublication(db, 'run-1')).toMatchObject({
      artifact_url: 'https://example.com/catalog.sqlite',
      release_pointer: '{"artifactUrl":"url"}',
    })
    expect(updatePublicationPointer(db, 'missing', 'https://example.com/missing.sqlite', '{}')).toBe(0)
  })

  it('lists confirmed published uploads without leases and counts artifact path references', () => {
    const db = database()
    const insertRun = db.prepare(`
      INSERT INTO runs (run_id, status, started_at, heartbeat_at, published_at, commit_sha, pending_commit_sha)
      VALUES (?, ?, 'started', 'heartbeat', ?, ?, ?)
    `)
    const sha = 'a'.repeat(40)
    insertRun.run('old', 'published', '2026-01-01T00:00:00.000Z', sha, null)
    insertRun.run('new', 'published', '2026-01-03T00:00:00.000Z', sha, null)
    insertRun.run('pending', 'completed', '2026-01-04T00:00:00.000Z', sha, null)
    insertRun.run('pending-commit', 'published', '2026-01-05T00:00:00.000Z', sha, sha)
    insertRun.run('leased', 'published', '2026-01-06T00:00:00.000Z', sha, null)
    insertRun.run('missing-commit', 'published', '2026-01-07T00:00:00.000Z', null, null)
    db.prepare("INSERT INTO publication_lease (slot, run_id, owner) VALUES (1, 'leased', 'publisher')").run()

    for (const runId of ['old', 'new', 'pending', 'pending-commit', 'leased', 'missing-commit']) {
      upsertPreparedPublication(db, prepared(runId))
      markArtifactUploaded(db, runId, '2026-01-08T00:00:00.000Z')
    }
    db.prepare("UPDATE artifact_publications SET artifact_path = '/shared/catalog.sqlite' WHERE run_id IN ('old', 'new')").run()

    expect(listPublishedUploadedArtifactPublications(db).map((row) => row.run_id)).toEqual(['new', 'old'])
    expect(countArtifactPublicationsByPath(db, '/shared/catalog.sqlite')).toBe(2)
    expect(countArtifactPublicationsByPath(db, '/artifacts/pending/catalog.sqlite')).toBe(1)
    expect(countArtifactPublicationsByPath(db, '/missing/catalog.sqlite')).toBe(0)
  })
})
