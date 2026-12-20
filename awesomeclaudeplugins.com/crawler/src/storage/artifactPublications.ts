import type { Database } from 'bun:sqlite'

export interface ArtifactPublicationRow {
  run_id: string
  snapshot_id: string
  catalog_fingerprint: string
  artifact_sha256: string
  state: 'prepared' | 'uploaded' | 'failed'
  byte_size: number
  artifact_path: string | null
  diagnostic_code: string | null
  prepared_at: string
  uploaded_at: string | null
  artifact_url?: string | null
  release_pointer?: string | null
}

export interface PreparedArtifactPublication {
  run_id: string
  snapshot_id: string
  catalog_fingerprint: string
  artifact_sha256: string
  byte_size: number
  artifact_path: string
  prepared_at: string
  release_pointer: string
}

export function getArtifactPublication(db: Database, runId: string): ArtifactPublicationRow | null {
  const row = db.prepare('SELECT * FROM artifact_publications WHERE run_id = ?').get(runId) as ArtifactPublicationRow | undefined
  return row ?? null
}

export function hasArtifactTable(db: Database): boolean {
  try {
    const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='artifact_publications'").get()
    return Boolean(row)
  } catch {
    return false
  }
}

export function markPublicationPrepared(db: Database, runId: string): boolean {
  return db.prepare("UPDATE artifact_publications SET state = 'prepared', diagnostic_code = NULL WHERE run_id = ?").run(runId).changes > 0
}

export function updatePublicationRecovery(db: Database, runId: string, artifactPath: string | null): boolean {
  return (
    db
      .prepare(`
      UPDATE artifact_publications
      SET artifact_path = ?,
          state = CASE WHEN state = 'failed' THEN 'prepared' ELSE state END,
          diagnostic_code = NULL
      WHERE run_id = ?
    `)
      .run(artifactPath, runId).changes > 0
  )
}

export function upsertPreparedPublication(db: Database, publication: PreparedArtifactPublication): void {
  db.prepare(`
    INSERT INTO artifact_publications (
      run_id, snapshot_id, catalog_fingerprint, artifact_sha256,
      state, byte_size, artifact_path, diagnostic_code, prepared_at, uploaded_at,
      artifact_url, release_pointer
    ) VALUES (
      @run_id, @snapshot_id, @catalog_fingerprint, @artifact_sha256,
      'prepared', @byte_size, @artifact_path, NULL, @prepared_at, NULL,
      NULL, @release_pointer
    )
    ON CONFLICT(run_id) DO UPDATE SET
      snapshot_id = excluded.snapshot_id,
      catalog_fingerprint = excluded.catalog_fingerprint,
      artifact_sha256 = excluded.artifact_sha256,
      byte_size = excluded.byte_size,
      artifact_path = excluded.artifact_path,
      prepared_at = excluded.prepared_at,
      release_pointer = excluded.release_pointer
  `).run({
    run_id: publication.run_id,
    snapshot_id: publication.snapshot_id,
    catalog_fingerprint: publication.catalog_fingerprint,
    artifact_sha256: publication.artifact_sha256,
    byte_size: publication.byte_size,
    artifact_path: publication.artifact_path,
    prepared_at: publication.prepared_at,
    release_pointer: publication.release_pointer,
  })
}

export function markArtifactUploaded(
  db: Database,
  runId: string,
  uploadedAt = new Date().toISOString(),
  details?: { releasePointer?: string; artifactUrl?: string },
): boolean {
  const result = db
    .prepare(
      "UPDATE artifact_publications SET state = 'uploaded', uploaded_at = ?, release_pointer = coalesce(?, release_pointer), artifact_url = coalesce(?, artifact_url) WHERE run_id = ? AND state = 'prepared'",
    )
    .run(uploadedAt, details?.releasePointer ?? null, details?.artifactUrl ?? null, runId)
  return result.changes > 0
}

export function markArtifactFailed(db: Database, runId: string, diagnosticCode: string): boolean {
  const result = db
    .prepare("UPDATE artifact_publications SET state = 'failed', diagnostic_code = ? WHERE run_id = ? AND state != 'uploaded'")
    .run(diagnosticCode, runId)
  return result.changes > 0
}

export function updatePublicationPointer(db: Database, runId: string, artifactUrl: string, releasePointer: string): number {
  return db
    .prepare('UPDATE artifact_publications SET artifact_url = ?, release_pointer = ? WHERE run_id = ?')
    .run(artifactUrl, releasePointer, runId).changes
}

export function listPublishedUploadedArtifactPublications(db: Database): ArtifactPublicationRow[] {
  return db
    .prepare(`
      SELECT a.* FROM artifact_publications a
      JOIN runs r ON r.run_id = a.run_id
      WHERE a.state = 'uploaded' AND r.status = 'published'
        AND r.commit_sha IS NOT NULL AND r.pending_commit_sha IS NULL
        AND NOT EXISTS (SELECT 1 FROM publication_lease l WHERE l.run_id = a.run_id)
      ORDER BY r.published_at DESC, a.run_id DESC
    `)
    .all() as ArtifactPublicationRow[]
}

export function countArtifactPublicationsByPath(db: Database, artifactPath: string): number {
  return (db.prepare('SELECT count(*) AS count FROM artifact_publications WHERE artifact_path = ?').get(artifactPath) as { count: number })
    .count
}
