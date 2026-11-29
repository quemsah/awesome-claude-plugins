import { lstatSync, realpathSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type Database from 'better-sqlite3'
import type { Log } from '../logging.js'
import type { ArtifactPublicationRow, CatalogReleasePointer } from './artifactPublisher.js'

export const ARTIFACT_ROOT = '/data/catalog-artifacts'
export const RETAIN_PUBLISHED_ARTIFACTS = 3

type CleanupResult = { removed: number; bytesFreed: number; skipped: number; errors: number }

function isConfirmed(row: ArtifactPublicationRow): boolean {
  if (!row.artifact_url || !row.release_pointer || !row.uploaded_at) return false
  try {
    const pointer = JSON.parse(row.release_pointer) as CatalogReleasePointer
    return (
      pointer.snapshotId === row.snapshot_id &&
      pointer.catalogFingerprint === row.catalog_fingerprint &&
      pointer.artifactSha256 === row.artifact_sha256 &&
      pointer.artifactUrl === row.artifact_url &&
      /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/[^/]+\/catalog\.sqlite$/.test(row.artifact_url)
    )
  } catch {
    return false
  }
}

function expectedPath(root: string, row: ArtifactPublicationRow): string | null {
  if (!/^[a-zA-Z0-9_-]+$/.test(row.run_id)) return null
  const path = join(root, row.run_id, 'catalog.sqlite')
  return row.artifact_path === path ? path : null
}

function removeArtifact(root: string, path: string, databasePath: string): number | null {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== path || !path.startsWith(`${root}/`)) return null
  if (resolve(databasePath) === path || realpathSync(databasePath) === path) return null
  unlinkSync(path)
  return stat.size
}

/** Only unlink a canonical local file after its upload AND Git publication are recorded.
 * Keep the newest three confirmed releases, all unconfirmed artifacts, and the database.
 * Never recursively remove directories or touch remote releases.
 */
export function cleanupPublishedArtifacts(db: Database.Database, root = ARTIFACT_ROOT): CleanupResult {
  const result: CleanupResult = { removed: 0, bytesFreed: 0, skipped: 0, errors: 0 }
  if (db.memory || !db.name) return result
  try {
    if (realpathSync(root) !== root) return result
  } catch {
    return result
  }
  return db
    .transaction(() => {
      const rows = db
        .prepare(`
      SELECT a.* FROM artifact_publications a
      JOIN runs r ON r.run_id = a.run_id
      WHERE a.state = 'uploaded' AND r.status = 'published'
        AND r.commit_sha IS NOT NULL AND r.pending_commit_sha IS NULL
        AND NOT EXISTS (SELECT 1 FROM publication_lease l WHERE l.run_id = a.run_id)
      ORDER BY r.published_at DESC, a.run_id DESC
    `)
        .all() as ArtifactPublicationRow[]
      const references = db.prepare('SELECT count(*) AS count FROM artifact_publications WHERE artifact_path = ?')
      for (const row of rows.filter(isConfirmed).slice(RETAIN_PUBLISHED_ARTIFACTS)) {
        const path = expectedPath(root, row)
        if (!path || (references.get(path) as { count: number }).count !== 1) {
          result.skipped++
          continue
        }
        try {
          const bytes = removeArtifact(root, path, db.name)
          if (bytes === null) {
            result.skipped++
            continue
          }
          result.removed++
          result.bytesFreed += bytes
        } catch (error) {
          if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) result.errors++
        }
      }
      return result
    })
    .immediate()
}

export function maintainPublishedArtifacts(db: Database.Database, log: Log): void {
  // Production uses the canonical per-run artifact directory. Do not touch custom outputs.
  if (!process.env.RAILWAY_ENVIRONMENT_ID) return
  try {
    const result = cleanupPublishedArtifacts(db)
    log({ level: result.errors ? 'warn' : 'info', phase: 'publish', category: 'artifact_cleanup', ...result })
  } catch {
    log({ level: 'warn', phase: 'publish', category: 'artifact_cleanup_failed' })
  }
}
