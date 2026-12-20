import type { Database } from 'bun:sqlite'
import { lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { hasRailwayEnvironmentId } from '../config.js'
import type { Log } from '../logging.js'
import {
  type ArtifactPublicationRow,
  countArtifactPublicationsByPath,
  listPublishedUploadedArtifactPublications,
} from '../storage/artifactPublications.js'
import { getActiveRun, hasPublicationLease, listTerminalRunIds } from '../storage/runs.js'
import { type CatalogReleasePointer, matchesPublicationIdentity } from './artifactPublisher.js'

export const ARTIFACT_ROOT = '/data/catalog-artifacts'
export const RETAIN_PUBLISHED_ARTIFACTS = 3
const STALE_TEMP_MS = 24 * 60 * 60 * 1000

type CleanupResult = { removed: number; bytesFreed: number; skipped: number; errors: number }

function isConfirmed(row: ArtifactPublicationRow): boolean {
  if (!row.artifact_url || !row.release_pointer || !row.uploaded_at) return false
  try {
    const pointer = JSON.parse(row.release_pointer) as CatalogReleasePointer
    return (
      matchesPublicationIdentity(pointer, row) &&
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

function safeFileSize(root: string, path: string, databasePath: string): number | null {
  const stat = lstatSync(path)
  const pathFromRoot = relative(root, path)
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    realpathSync(path) !== path ||
    !pathFromRoot ||
    pathFromRoot.startsWith(`..${sep}`) ||
    pathFromRoot === '..' ||
    isAbsolute(pathFromRoot)
  )
    return null
  if (resolve(databasePath) === path || realpathSync(databasePath) === path) return null
  return stat.size
}

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
}

function processMayBeAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH')
  }
}

function cleanupTempFile(root: string, path: string, databasePath: string, now: number, result: CleanupResult, buildPid?: number): boolean {
  try {
    const size = safeFileSize(root, path, databasePath)
    if (size === null || now - lstatSync(path).mtimeMs < STALE_TEMP_MS || (buildPid !== undefined && processMayBeAlive(buildPid))) {
      result.skipped++
      return false
    }
    unlinkSync(path)
    result.removed++
    result.bytesFreed += size
    return true
  } catch (error) {
    if (isMissing(error)) return true
    result.errors++
    return false
  }
}

function cleanupRunTemps(root: string, runId: string, databasePath: string, now: number, result: CleanupResult): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(runId)) return
  const directory = join(root, runId)
  try {
    if (realpathSync(directory) !== directory || !lstatSync(directory).isDirectory()) return
    const entries = readdirSync(directory)
    const staging = entries.filter((name) => /^catalog\.sqlite\.staging\.\d+\.\d+\.[a-z0-9]+\.sqlite(?:-wal|-shm)?$/.test(name))
    let safeToUnlock = true
    for (const name of staging) {
      const pid = Number(name.split('.')[3])
      if (!cleanupTempFile(root, join(directory, name), databasePath, now, result, pid)) safeToUnlock = false
    }
    // Upload scratch files belong to the database lease, not to an OS PID that may be reused after a restart.
    for (const name of entries.filter((entry) => /^catalog\.sqlite\.upload-staging\.[a-f0-9]{32}\.sqlite$/.test(entry))) {
      cleanupTempFile(root, join(directory, name), databasePath, now, result)
    }
    const lock = join(directory, 'catalog.sqlite.build-lock')
    if (safeToUnlock && entries.includes('catalog.sqlite.build-lock')) {
      const stat = lstatSync(lock)
      if (stat.isDirectory() && realpathSync(lock) === lock && now - stat.mtimeMs >= STALE_TEMP_MS && readdirSync(lock).length === 0) {
        rmdirSync(lock)
      }
    }
  } catch (error) {
    if (!isMissing(error)) result.errors++
  }
}

/** Only unlink a canonical local file after its upload AND Git publication are recorded.
 * Keep the newest three confirmed releases, all unconfirmed artifacts, and the database.
 * Never recursively remove directories or touch remote releases.
 */
export function cleanupPublishedArtifacts(db: Database, root = ARTIFACT_ROOT, now = Date.now()): CleanupResult {
  const result: CleanupResult = { removed: 0, bytesFreed: 0, skipped: 0, errors: 0 }
  if (db.filename === ':memory:' || !db.filename) return result
  try {
    if (realpathSync(root) !== root) return result
  } catch {
    return result
  }
  return db
    .transaction(() => {
      const rows = listPublishedUploadedArtifactPublications(db)
      let retained = 0
      for (const row of rows.filter(isConfirmed)) {
        const path = expectedPath(root, row)
        if (!path || countArtifactPublicationsByPath(db, path) !== 1) {
          result.skipped++
          continue
        }
        try {
          const bytes = safeFileSize(root, path, db.filename)
          if (bytes === null) {
            result.skipped++
            continue
          }
          if (retained < RETAIN_PUBLISHED_ARTIFACTS) {
            retained++
            continue
          }
          unlinkSync(path)
          result.removed++
          result.bytesFreed += bytes
        } catch (error) {
          if (!isMissing(error)) result.errors++
        }
      }
      // Temporary files are eligible only for terminal runs, while no crawl or publication owns the database.
      if (!getActiveRun(db) && !hasPublicationLease(db)) {
        for (const runId of listTerminalRunIds(db)) cleanupRunTemps(root, runId, db.filename, now, result)
      }
      return result
    })
    .immediate()
}

export function maintainPublishedArtifacts(db: Database, log: Log): void {
  // Production uses the canonical per-run artifact directory. Do not touch custom outputs.
  if (!hasRailwayEnvironmentId()) return
  try {
    const result = cleanupPublishedArtifacts(db)
    log({ level: result.errors ? 'warn' : 'info', phase: 'publish', category: 'artifact_cleanup', ...result })
  } catch {
    log({ level: 'warn', phase: 'publish', category: 'artifact_cleanup_failed' })
  }
}
