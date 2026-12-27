import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { updateEnriched, upsertDiscovery } from '../storage/repositories.js'
import { beginRun, completeRun } from '../storage/runs.js'
import { initializeSchema } from '../storage/schema.js'
import {
  ArtifactPublicationError,
  ensureReleasePointerFile,
  getArtifactPublication,
  markArtifactFailed,
  markArtifactUploaded,
  prepareArtifactPublication,
  resolveArtifactPaths,
  verifyReleasePointer,
  writeReleasePointer,
} from './artifactPublisher.js'

describe('artifactPublisher', () => {
  let tempDir: string
  let db: Database

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'artifact-publisher-test-'))
    db = new Database(':memory:')
    initializeSchema(db)
  })

  afterEach(() => {
    db.close(true)
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('resolves configured catalog artifact paths with per-run isolation', () => {
    const previousOutput = process.env.CATALOG_SQLITE_OUTPUT_PATH
    const previousRelease = process.env.CATALOG_RELEASE_PATH
    try {
      process.env.CATALOG_SQLITE_OUTPUT_PATH = join(tempDir, 'catalog.sqlite')
      delete process.env.CATALOG_RELEASE_PATH
      expect(resolveArtifactPaths(undefined, 'run-1')).toMatchObject({
        outputPath: join(tempDir, 'run-1', 'catalog.sqlite'),
        pointerPath: expect.any(String),
      })

      process.env.CATALOG_SQLITE_OUTPUT_PATH = join(tempDir, 'artifacts', '{runId}', 'catalog.sqlite')
      process.env.CATALOG_RELEASE_PATH = join(tempDir, '{runId}', 'catalog-release.json')
      expect(resolveArtifactPaths(undefined, 'run-2')).toEqual({
        outputPath: join(tempDir, 'artifacts', 'run-2', 'catalog.sqlite'),
        pointerPath: join(tempDir, 'run-2', 'catalog-release.json'),
      })

      delete process.env.CATALOG_SQLITE_OUTPUT_PATH
      process.env.CATALOG_RELEASE_PATH = join(tempDir, 'catalog-release.json')
      expect(resolveArtifactPaths(undefined)).toMatchObject({
        outputPath: expect.any(String),
        pointerPath: join(tempDir, 'catalog-release.json'),
      })
    } finally {
      if (previousOutput === undefined) delete process.env.CATALOG_SQLITE_OUTPUT_PATH
      else process.env.CATALOG_SQLITE_OUTPUT_PATH = previousOutput
      if (previousRelease === undefined) delete process.env.CATALOG_RELEASE_PATH
      else process.env.CATALOG_RELEASE_PATH = previousRelease
    }
  })

  it('throws ArtifactPublicationError when run does not exist', () => {
    const outputPath = join(tempDir, 'catalog.sqlite')
    expect(() =>
      prepareArtifactPublication(db, 'non-existent-run', {
        outputPath,
        snapshotId: 'snap-1',
      }),
    ).toThrow(ArtifactPublicationError)
  })

  it('prepares artifact publication and transitions through upload lifecycle', () => {
    // Setup run
    const runId = 'test-run-1'
    beginRun(db, runId, '2026-03-01T00:00:00.000Z')
    completeRun(db, runId, '2026-03-01T00:01:00.000Z', 0)

    // Setup repository
    const id = upsertDiscovery(db, 'https://github.com/test-owner/test-repo', null)
    updateEnriched(
      db,
      id,
      {
        owner: 'test-owner',
        owner_url: 'https://github.com/test-owner',
        repo_name: 'test-repo',
        description: 'Testing publisher',
        stargazers_count: 42,
        forks_count: 7,
        subscribers_count: 3,
        repo_updated: '2026-03-01T00:00:00Z',
        plugins_count: null,
        license: 'MIT',
        archived: 0,
      },
      '2026-03-01T00:00:00.000Z',
    )

    const outputPath = join(tempDir, 'catalog.sqlite')
    const { manifest, publication } = prepareArtifactPublication(db, runId, {
      outputPath,
      snapshotId: 'test-snapshot-pub',
      provenance: { runId },
    })

    expect(manifest.snapshotId).toBe('test-snapshot-pub')
    expect(manifest.recordCount).toBe(1)
    expect(publication.run_id).toBe(runId)
    expect(publication.state).toBe('prepared')
    expect(publication.snapshot_id).toBe('test-snapshot-pub')
    expect(publication.artifact_sha256).toBe(manifest.artifactSha256)
    expect(publication.byte_size).toBeGreaterThan(0)
    expect(publication.artifact_path ?? null).toBe(outputPath)
    expect(publication.uploaded_at).toBeNull()

    // Test mark uploaded
    const uploaded = markArtifactUploaded(db, runId, '2026-03-01T00:02:00.000Z')
    expect(uploaded).toBe(true)

    const updatedPub = getArtifactPublication(db, runId)
    expect(updatedPub).not.toBeNull()
    expect(updatedPub?.state).toBe('uploaded')
    expect(updatedPub?.uploaded_at).toBe('2026-03-01T00:02:00.000Z')

    // Test release pointer
    const pointerPath = join(tempDir, 'catalog-release.json')
    const pointer = writeReleasePointer(manifest, pointerPath)
    expect(existsSync(pointerPath)).toBe(true)
    expect(pointer.snapshotId).toBe('test-snapshot-pub')
    expect(pointer.artifactSha256).toBe(manifest.artifactSha256)
    expect(pointer.canonicalCount).toBe(1)

    const readBack = JSON.parse(readFileSync(pointerPath, 'utf8'))
    expect(readBack).toEqual(pointer)
  })

  it('rejects a release pointer that disagrees with any immutable manifest field', () => {
    const runId = 'pointer-integrity'
    const now = '2026-03-01T00:00:00.000Z'
    beginRun(db, runId, now)
    completeRun(db, runId, now, 0)
    const { manifest } = prepareArtifactPublication(db, runId, {
      outputPath: join(tempDir, 'catalog.sqlite'),
      snapshotId: 'pointer-integrity',
    })
    const pointer = writeReleasePointer(manifest, join(tempDir, 'catalog-release.json'))
    expect(() => verifyReleasePointer(pointer, manifest)).not.toThrow()

    const mismatches = [
      { snapshotId: 'different' },
      { artifactSha256: 'different' },
      { catalogFingerprint: 'different' },
      { recordCount: pointer.recordCount + 1 },
      { canonicalCount: pointer.canonicalCount + 1 },
      { pluginsCount: pointer.pluginsCount + 1 },
      { statsCount: pointer.statsCount + 1 },
    ]
    for (const mismatch of mismatches) {
      expect(() => verifyReleasePointer({ ...pointer, ...mismatch }, manifest)).toThrow('Release pointer disagrees with manifest metadata')
    }
  })

  it('records failure diagnostic code on artifact publication failure', () => {
    const runId = 'failed-run-1'
    const now = new Date().toISOString()
    beginRun(db, runId, now)
    completeRun(db, runId, now, 0)

    const outputPath = join(tempDir, 'catalog.sqlite')
    prepareArtifactPublication(db, runId, {
      outputPath,
      snapshotId: 'snap-fail',
    })

    const failed = markArtifactFailed(db, runId, 'UPLOAD_TIMEOUT')
    expect(failed).toBe(true)

    const pub = getArtifactPublication(db, runId)
    expect(pub).not.toBeNull()
    expect(pub?.state).toBe('failed')
    expect(pub?.diagnostic_code).toBe('UPLOAD_TIMEOUT')
  })

  it('refuses to transition an uploaded publication to failed', () => {
    const runId = 'test-upload-guard'
    const now = new Date().toISOString()
    beginRun(db, runId, now)
    completeRun(db, runId, now, 0)

    const outputPath = join(tempDir, 'catalog.sqlite')
    prepareArtifactPublication(db, runId, {
      outputPath,
      snapshotId: 'snap-guard',
    })
    markArtifactUploaded(db, runId, now, { artifactUrl: 'https://example.com/asset', releasePointer: '{}' })

    const failed = markArtifactFailed(db, runId, 'LATE_GIT_ERROR')
    expect(failed).toBe(false)

    const pub = getArtifactPublication(db, runId)
    expect(pub?.state).toBe('uploaded')
  })

  it('rejects re-preparing an uploaded publication with conflicting properties', () => {
    const runId = 'test-reprepare-conflict'
    const now = new Date().toISOString()
    beginRun(db, runId, now)
    completeRun(db, runId, now, 0)

    const outputPath = join(tempDir, 'catalog.sqlite')
    prepareArtifactPublication(db, runId, {
      outputPath,
      snapshotId: 'snap-orig',
    })
    markArtifactUploaded(db, runId, now, { artifactUrl: 'https://example.com/asset', releasePointer: '{}' })

    const otherOutputPath = join(tempDir, 'other-catalog.sqlite')
    expect(() =>
      prepareArtifactPublication(db, runId, {
        outputPath: otherOutputPath,
        snapshotId: 'snap-diff',
      }),
    ).toThrow('Cannot re-prepare already uploaded publication')
  })

  it('safely returns existing publication when re-preparing an uploaded publication with identical properties', () => {
    const runId = 'test-reprepare-identical'
    const now = new Date().toISOString()
    beginRun(db, runId, now)
    completeRun(db, runId, now, 0)

    const outputPath = join(tempDir, 'catalog.sqlite')
    prepareArtifactPublication(db, runId, {
      outputPath,
      snapshotId: 'snap-same',
    })
    markArtifactUploaded(db, runId, now, { artifactUrl: 'https://example.com/asset', releasePointer: '{}' })

    const second = prepareArtifactPublication(db, runId, {
      outputPath,
      snapshotId: 'snap-same',
    })
    expect(second.publication.state).toBe('uploaded')
    expect(second.publication.snapshot_id).toBe('snap-same')
  })

  it('recovers a failed publication using preserved artifact on disk without mutating snapshot ID', () => {
    const runId = 'test-recovery-success'
    const now = new Date().toISOString()
    beginRun(db, runId, now)
    completeRun(db, runId, now, 0)

    const outputPath = join(tempDir, 'catalog-recovery.sqlite')
    const first = prepareArtifactPublication(db, runId, {
      outputPath,
      snapshotId: 'snap-recover-1',
    })
    expect(first.publication.state).toBe('prepared')

    // Simulate failure during upload
    markArtifactFailed(db, runId, 'NETWORK_DROP')
    expect(getArtifactPublication(db, runId)?.state).toBe('failed')

    // Re-prepare should recover preserved artifact and revert state to prepared
    const recovered = prepareArtifactPublication(db, runId, { outputPath })
    expect(recovered.publication.state).toBe('prepared')
    expect(recovered.publication.snapshot_id).toBe('snap-recover-1')
    expect(recovered.manifest.snapshotId).toBe('snap-recover-1')
    expect(recovered.manifest.artifactSha256).toBe(first.manifest.artifactSha256)
  })

  it('rejects recovery of a failed publication when preserved artifact is missing or corrupted', () => {
    const runId = 'test-recovery-corrupt'
    const now = new Date().toISOString()
    beginRun(db, runId, now)
    completeRun(db, runId, now, 0)

    const outputPath = join(tempDir, 'catalog-corrupt.sqlite')
    prepareArtifactPublication(db, runId, {
      outputPath,
      snapshotId: 'snap-corrupt-1',
    })
    markArtifactFailed(db, runId, 'CRASH')

    // Corrupt artifact
    writeFileSync(outputPath, 'corrupted content')

    expect(() => prepareArtifactPublication(db, runId, { outputPath })).toThrow('Cannot recover failed publication')
  })
})

describe('release pointer recovery', () => {
  let tempDir: string
  let db: Database

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'pointer-recovery-test-'))
    db = new Database(':memory:')
    initializeSchema(db)
  })

  afterEach(() => {
    db.close(true)
    rmSync(tempDir, { recursive: true, force: true })
  })

  function fixture() {
    const runId = 'pointer-recovery'
    const now = '2026-03-01T00:00:00.000Z'
    beginRun(db, runId, now)
    completeRun(db, runId, now, 0)
    const outputPath = join(tempDir, 'catalog.sqlite')
    const pointerPath = join(tempDir, 'release.json')
    const { publication, manifest } = prepareArtifactPublication(db, runId, {
      outputPath,
      snapshotId: 'pointer-recovery',
      createdAt: now,
    })
    return { runId, outputPath, pointerPath, publication, manifest }
  }

  function persistPointerState(runId: string, releasePointer: string | null, artifactUrl: string | null, artifactPath: string | null) {
    db.prepare('UPDATE artifact_publications SET release_pointer = ?, artifact_url = ?, artifact_path = ? WHERE run_id = ?').run(
      releasePointer,
      artifactUrl,
      artifactPath,
      runId,
    )
    const stored = getArtifactPublication(db, runId)
    if (!stored) throw new Error('Missing publication fixture')
    return stored
  }

  it('updates a stale stored artifact URL in the pointer file and database', () => {
    const { publication, pointerPath, runId } = fixture()
    const artifactUrl = 'https://example.com/new.sqlite'
    const stored = persistPointerState(runId, publication.release_pointer ?? null, artifactUrl, publication.artifact_path ?? null)
    ensureReleasePointerFile({ pointerPath }, stored, db)
    const pointer = JSON.parse(readFileSync(pointerPath, 'utf8'))
    expect(pointer.artifactUrl).toBe(artifactUrl)
    expect(pointer.snapshotId).toBe(publication.snapshot_id)
    expect(getArtifactPublication(db, runId)?.artifact_url).toBe(artifactUrl)
    expect(JSON.parse(getArtifactPublication(db, runId)?.release_pointer ?? 'null')).toEqual(pointer)
  })

  it('restores a valid on-disk pointer when the database pointer is malformed', () => {
    const { publication, pointerPath, manifest, runId } = fixture()
    const artifactUrl = 'https://example.com/original.sqlite'
    const pointer = writeReleasePointer(manifest, pointerPath, artifactUrl, { releaseId: 7, assetId: 11 })
    const stored = persistPointerState(runId, '{broken', null, publication.artifact_path ?? null)
    ensureReleasePointerFile({ pointerPath }, stored, db)
    expect(JSON.parse(readFileSync(pointerPath, 'utf8'))).toEqual(pointer)
    expect(getArtifactPublication(db, runId)?.artifact_url).toBe(artifactUrl)
    expect(JSON.parse(getArtifactPublication(db, runId)?.release_pointer ?? 'null')).toEqual(pointer)
  })

  it('reconciles an existing pointer URL with the durable publication URL', () => {
    const { publication, pointerPath, manifest, runId } = fixture()
    const previous = writeReleasePointer(manifest, pointerPath, 'https://example.com/old.sqlite')
    const artifactUrl = 'https://example.com/new.sqlite'
    const stored = persistPointerState(runId, null, artifactUrl, publication.artifact_path ?? null)
    ensureReleasePointerFile({ pointerPath }, stored, db)
    const expected = { ...previous, artifactUrl }
    expect(JSON.parse(readFileSync(pointerPath, 'utf8'))).toEqual(expected)
    expect(JSON.parse(getArtifactPublication(db, runId)?.release_pointer ?? 'null')).toEqual(expected)
  })

  it.each(['{broken', 'null', '{"snapshotId":"wrong"}'])('reconstructs invalid pointer %s from the actual artifact', (invalid) => {
    const { pointerPath, manifest, outputPath, runId } = fixture()
    const artifactUrl = 'https://example.com/recovered.sqlite'
    writeFileSync(pointerPath, invalid)
    const stored = persistPointerState(runId, invalid, artifactUrl, null)
    ensureReleasePointerFile({ pointerPath, outputPath }, stored, db)
    const pointer = JSON.parse(readFileSync(pointerPath, 'utf8'))
    verifyReleasePointer(pointer, manifest)
    expect(pointer.artifactUrl).toBe(artifactUrl)
    expect(JSON.parse(getArtifactPublication(db, runId)?.release_pointer ?? 'null')).toEqual(pointer)
  })

  it('does not fabricate a pointer when no valid pointer or artifact remains', () => {
    const { publication, outputPath, pointerPath, runId } = fixture()
    rmSync(outputPath)
    const stored = persistPointerState(runId, null, null, publication.artifact_path ?? null)
    ensureReleasePointerFile({ pointerPath }, stored, db)
    expect(existsSync(pointerPath)).toBe(false)
    expect(getArtifactPublication(db, runId)).toEqual(stored)
  })

  it('still writes the pointer when the optional database update fails', () => {
    const { publication, pointerPath } = fixture()
    const unavailableDb = new Database(':memory:')
    try {
      const artifactUrl = 'https://example.com/new.sqlite'
      ensureReleasePointerFile({ pointerPath }, { ...publication, artifact_url: artifactUrl }, unavailableDb)
      expect(JSON.parse(readFileSync(pointerPath, 'utf8'))).toMatchObject({ artifactUrl, snapshotId: publication.snapshot_id })
    } finally {
      unavailableDb.close(true)
    }
  })
})
