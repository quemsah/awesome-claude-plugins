import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { openPublicCatalog, type SnapshotManifest } from '@awesome-claude-plugins/catalog-snapshot'
import {
  type CatalogReleasePointer,
  createReleasePointer,
  findReleasePointerMismatch,
} from '@awesome-claude-plugins/catalog-snapshot/releasePointer'
import { resolveCatalogReleasePath, resolveCatalogSqliteOutputPath } from '../config.js'
import { type BuildPublicCatalogOptions, buildPublicCatalogFromCrawler } from '../output/publicCatalog.js'
import {
  type ArtifactPublicationRow,
  getArtifactPublication,
  markArtifactFailed,
  markPublicationPrepared,
  updatePublicationPointer,
  updatePublicationRecovery,
  upsertPreparedPublication,
} from '../storage/artifactPublications.js'
import { getRun } from '../storage/runs.js'

export type { CatalogReleasePointer } from '@awesome-claude-plugins/catalog-snapshot/releasePointer'
export type { ArtifactPublicationRow } from '../storage/artifactPublications.js'
export { getArtifactPublication, hasArtifactTable, markArtifactFailed, markArtifactUploaded } from '../storage/artifactPublications.js'

export class ArtifactPublicationError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
    this.name = 'ArtifactPublicationError'
  }
}

export function verifyReleasePointer(pointer: CatalogReleasePointer, manifest: SnapshotManifest): void {
  if (findReleasePointerMismatch(pointer, manifest)) {
    throw new ArtifactPublicationError('Release pointer disagrees with manifest metadata', 'POINTER_MISMATCH')
  }
}

export function matchesPublicationIdentity(pointer: Partial<CatalogReleasePointer>, publication: ArtifactPublicationRow): boolean {
  return (
    findReleasePointerMismatch(pointer, {
      snapshotId: publication.snapshot_id,
      catalogFingerprint: publication.catalog_fingerprint,
      artifactSha256: publication.artifact_sha256,
    }) === undefined
  )
}

function formatTemplate(template: string, runId?: string): string {
  return runId ? template.replaceAll('{runId}', runId) : template
}

function resolveDefaultPaths(runId?: string): { outputPath: string; pointerPath: string } {
  const pointerPath = resolve(import.meta.dirname, '../../../ui/catalog-release.json')
  if (existsSync('/data')) {
    const outputPath = runId ? `/data/catalog-artifacts/${runId}/catalog.sqlite` : '/data/catalog-artifacts/catalog.sqlite'
    return { outputPath, pointerPath }
  }
  const defaultDir = resolve(import.meta.dirname, '../../../ui/src/data')
  const outputPath = runId ? resolve(defaultDir, `artifacts/${runId}/catalog.sqlite`) : resolve(defaultDir, 'catalog.sqlite')
  return { outputPath, pointerPath }
}

export function resolveArtifactPaths(
  options?: { artifactOutputPath?: string | null; releasePointerPath?: string },
  runId?: string,
): {
  outputPath: string
  pointerPath: string
} | null {
  if (options?.artifactOutputPath && options?.releasePointerPath) {
    return {
      outputPath: formatTemplate(options.artifactOutputPath, runId),
      pointerPath: formatTemplate(options.releasePointerPath, runId),
    }
  }

  // Explicit legacy fixtures must never fall back to the real catalog paths.
  if (options?.artifactOutputPath === null) return null

  const defaultPaths = resolveDefaultPaths(runId)
  const configuredOutputPath = resolveCatalogSqliteOutputPath()
  const configuredReleasePath = resolveCatalogReleasePath()
  if (configuredOutputPath || configuredReleasePath) {
    let outputPath: string
    if (configuredOutputPath) {
      if (runId && !configuredOutputPath.includes('{runId}')) {
        outputPath = join(dirname(configuredOutputPath), runId, basename(configuredOutputPath))
      } else {
        outputPath = formatTemplate(configuredOutputPath, runId)
      }
    } else {
      outputPath = defaultPaths.outputPath
    }
    return {
      outputPath,
      pointerPath: configuredReleasePath ? formatTemplate(configuredReleasePath, runId) : defaultPaths.pointerPath,
    }
  }

  if (process.env.NODE_ENV === 'test') {
    return null
  }

  if (existsSync('/data')) {
    return defaultPaths
  }

  const defaultDir = resolve(import.meta.dirname, '../../../ui/src/data')
  if (existsSync(dirname(defaultPaths.outputPath)) || existsSync(dirname(defaultPaths.pointerPath)) || existsSync(defaultDir)) {
    return defaultPaths
  }
  return null
}

export function recordArtifactFailure(db: Database, runId: string, code: string): void {
  try {
    markArtifactFailed(db, runId, code)
  } catch {
    // A full or unavailable database must not mask the original publication diagnostic.
  }
}

function computeFileSha256(filePath: string): string {
  const hash = createHash('sha256')
  const fd = openSync(filePath, 'r')
  const buffer = Buffer.alloc(64 * 1024)
  try {
    while (true) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, null)
      if (bytesRead <= 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

export function verifyArtifactFile(filePath: string, expectedSha: string): void {
  if (computeFileSha256(filePath) !== expectedSha) {
    throw new ArtifactPublicationError('SQLite artifact SHA-256 mismatch', 'ASSET_SHA_MISMATCH')
  }
}

function tryReusePreservedArtifact(
  db: Database,
  runId: string,
  existingPub: ArtifactPublicationRow,
): { manifest: SnapshotManifest; publication: ArtifactPublicationRow } | null {
  if (!existingPub.artifact_path || !existsSync(existingPub.artifact_path)) return null
  const artifactPath = existingPub.artifact_path
  const diskSha = computeFileSha256(artifactPath)
  if (diskSha !== existingPub.artifact_sha256) return null

  const reader = openPublicCatalog(artifactPath)
  try {
    const meta = reader.getCatalogMetadata()
    if (meta.snapshot_id !== existingPub.snapshot_id || meta.catalog_fingerprint !== existingPub.catalog_fingerprint) {
      return null
    }
    const manifest: SnapshotManifest = {
      schemaVersion: meta.schema_version,
      generatorVersion: meta.generator_version,
      snapshotId: meta.snapshot_id,
      catalogFingerprint: meta.catalog_fingerprint,
      artifactSha256: existingPub.artifact_sha256,
      recordCount: meta.record_count,
      canonicalCount: meta.canonical_count,
      pluginsCount: meta.plugins_count,
      statsCount: meta.stats_count,
      outputPath: artifactPath,
      createdAt: meta.created_at,
    }
    if (existingPub.state === 'failed') {
      markPublicationPrepared(db, runId)
      const updated = getArtifactPublication(db, runId)
      if (!updated) {
        throw new ArtifactPublicationError(`Artifact publication disappeared for run ${runId}`, 'PUBLICATION_MISSING')
      }
      return { manifest, publication: updated }
    }
    return { manifest, publication: existingPub }
  } finally {
    reader.close()
  }
}

function verifyDraftStatsMatch(outputPath: string, draftStats: NonNullable<BuildPublicCatalogOptions['draftStats']>): void {
  const reader = openPublicCatalog(outputPath)
  try {
    const history = reader.getStatistics()
    const latest = history.at(-1)
    if (!latest || latest.id !== draftStats.id || latest.date !== draftStats.date || latest.size !== draftStats.size) {
      throw new ArtifactPublicationError('Generated SQLite artifact statistics row does not match draft stats', 'STATS_MISMATCH')
    }
  } finally {
    reader.close()
  }
}

function assertUploadedPublicationCompatible(runId: string, existingPub: ArtifactPublicationRow, options: BuildPublicCatalogOptions): void {
  if (
    existingPub.state === 'uploaded' &&
    ((options.snapshotId && options.snapshotId !== existingPub.snapshot_id) ||
      (options.outputPath &&
        existingPub.artifact_path &&
        options.outputPath !== existingPub.artifact_path &&
        existsSync(existingPub.artifact_path)))
  ) {
    throw new ArtifactPublicationError(
      `Cannot re-prepare already uploaded publication with conflicting properties for run ${runId}`,
      'ALREADY_UPLOADED_CONFLICT',
    )
  }
}

function recoverExistingPublication(
  db: Database,
  runId: string,
  existingPub: ArtifactPublicationRow,
  options: BuildPublicCatalogOptions,
): { manifest: SnapshotManifest; publication: ArtifactPublicationRow } {
  assertUploadedPublicationCompatible(runId, existingPub, options)

  try {
    const effectiveSnapshotId = options.snapshotId ?? existingPub.snapshot_id
    const effectiveCreatedAt = options.createdAt ?? existingPub.prepared_at
    const manifest = buildPublicCatalogFromCrawler(db, {
      ...options,
      snapshotId: effectiveSnapshotId,
      createdAt: effectiveCreatedAt,
    })

    if (manifest.artifactSha256 !== existingPub.artifact_sha256) {
      const code = existingPub.state === 'failed' ? 'RECOVERY_FAILED' : 'ALREADY_UPLOADED_CONFLICT'
      throw new ArtifactPublicationError(
        `Cannot recover publication for run ${runId}: regenerated artifact SHA-256 does not match recorded SHA`,
        code,
      )
    }

    updatePublicationRecovery(db, runId, options.outputPath)

    const updated = getArtifactPublication(db, runId)
    if (!updated) {
      throw new ArtifactPublicationError(`Artifact publication disappeared for run ${runId}`, 'PUBLICATION_MISSING')
    }
    return { manifest, publication: updated }
  } catch (error) {
    if (existingPub.state === 'failed' && !(error instanceof ArtifactPublicationError && error.code === 'RECOVERY_FAILED')) {
      throw new ArtifactPublicationError(
        `Cannot recover failed publication for run ${runId}: ${error instanceof Error ? error.message : String(error)}`,
        'RECOVERY_FAILED',
      )
    }
    throw error
  }
}

function registerNewPublication(
  db: Database,
  runId: string,
  manifest: SnapshotManifest,
  options: BuildPublicCatalogOptions,
): ArtifactPublicationRow {
  const byteSize = statSync(options.outputPath).size
  const preparedAt = options.createdAt ?? new Date().toISOString()

  if (options.draftStats) {
    verifyDraftStatsMatch(options.outputPath, options.draftStats)
  }

  const initialPointerJson = JSON.stringify(createReleasePointer(manifest), null, 2)

  upsertPreparedPublication(db, {
    run_id: runId,
    snapshot_id: manifest.snapshotId,
    catalog_fingerprint: manifest.catalogFingerprint,
    artifact_sha256: manifest.artifactSha256,
    byte_size: byteSize,
    artifact_path: options.outputPath,
    prepared_at: preparedAt,
    release_pointer: initialPointerJson,
  })

  const publication = getArtifactPublication(db, runId)
  if (!publication) {
    throw new ArtifactPublicationError(`Publication record not found after creation: ${runId}`, 'PUBLICATION_MISSING')
  }
  return publication
}

export function prepareArtifactPublication(
  db: Database,
  runId: string,
  options: BuildPublicCatalogOptions,
): { manifest: SnapshotManifest; publication: ArtifactPublicationRow } {
  const run = getRun(db, runId)
  if (!run) {
    throw new ArtifactPublicationError(`Run not found: ${runId}`, 'RUN_NOT_FOUND')
  }

  const existingPub = getArtifactPublication(db, runId)
  if (existingPub) {
    assertUploadedPublicationCompatible(runId, existingPub, options)

    const reused = tryReusePreservedArtifact(db, runId, existingPub)
    if (reused) return reused
    return recoverExistingPublication(db, runId, existingPub, options)
  }

  const manifest = buildPublicCatalogFromCrawler(db, options)
  const publication = registerNewPublication(db, runId, manifest, options)
  return { manifest, publication }
}

export function writePointerFileAtomically(pointerPath: string, pointerObj: unknown): void {
  mkdirSync(dirname(pointerPath), { recursive: true })
  const tmpPath = `${pointerPath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmpPath, `${JSON.stringify(pointerObj, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, pointerPath)
}

function tryWriteStoredPointer(
  paths: { pointerPath: string; outputPath?: string },
  publication: ArtifactPublicationRow,
  syncDb: (url: string, pointerObj: unknown) => void,
): boolean {
  if (!publication.release_pointer) return false
  let stored: CatalogReleasePointer
  try {
    stored = JSON.parse(publication.release_pointer) as CatalogReleasePointer
  } catch {
    return false
  }
  if (!stored || typeof stored !== 'object') return false
  if (matchesPublicationIdentity(stored, publication)) {
    if (publication.artifact_url && stored.artifactUrl !== publication.artifact_url) {
      stored.artifactUrl = publication.artifact_url
      syncDb(publication.artifact_url, stored)
    }
    writePointerFileAtomically(paths.pointerPath, stored)
    return true
  }
  return false
}

function tryWriteExistingPointer(
  paths: { pointerPath: string; outputPath?: string },
  publication: ArtifactPublicationRow,
  syncDb: (url: string, pointerObj: unknown) => void,
): boolean {
  if (!existsSync(paths.pointerPath)) return false
  const raw = readFileSync(paths.pointerPath, 'utf8')
  let existing: CatalogReleasePointer
  try {
    existing = JSON.parse(raw) as CatalogReleasePointer
  } catch {
    return false
  }
  if (!existing || typeof existing !== 'object') return false
  const urlMatches = !publication.artifact_url || existing.artifactUrl === publication.artifact_url
  if (matchesPublicationIdentity(existing, publication)) {
    if (urlMatches) {
      if (existing.artifactUrl && !publication.artifact_url) syncDb(existing.artifactUrl, existing)
      return true
    }
    if (publication.artifact_url) {
      existing.artifactUrl = publication.artifact_url
      writePointerFileAtomically(paths.pointerPath, existing)
      syncDb(publication.artifact_url, existing)
      return true
    }
  }
  return false
}

function reconstructPointerFromArtifact(
  paths: { pointerPath: string; outputPath?: string },
  publication: ArtifactPublicationRow,
  syncDb: (url: string, pointerObj: unknown) => void,
): void {
  const artifactPath = publication.artifact_path ?? paths.outputPath
  if (!artifactPath || !existsSync(artifactPath)) return
  const reader = openPublicCatalog(artifactPath)
  try {
    const meta = reader.getCatalogMetadata()
    const reconstructed: CatalogReleasePointer = {
      snapshotId: meta.snapshot_id,
      catalogFingerprint: meta.catalog_fingerprint,
      artifactSha256: publication.artifact_sha256,
      recordCount: meta.record_count,
      canonicalCount: meta.canonical_count,
      pluginsCount: meta.plugins_count,
      statsCount: meta.stats_count,
      schemaVersion: meta.schema_version,
      generatorVersion: meta.generator_version,
      createdAt: meta.created_at,
      ...(publication.artifact_url ? { artifactUrl: publication.artifact_url } : {}),
    }
    writePointerFileAtomically(paths.pointerPath, reconstructed)
    if (publication.artifact_url) syncDb(publication.artifact_url, reconstructed)
  } finally {
    reader.close()
  }
}

export function ensureReleasePointerFile(
  paths: { pointerPath: string; outputPath?: string },
  publication: ArtifactPublicationRow,
  db?: Database,
): void {
  const syncDb = (url: string, pointerObj: unknown) => {
    if (db) {
      try {
        updatePublicationPointer(db, publication.run_id, url, JSON.stringify(pointerObj, null, 2))
      } catch (_err) {
        /* ignore db update failure */
      }
    }
  }

  if (tryWriteStoredPointer(paths, publication, syncDb)) return
  if (tryWriteExistingPointer(paths, publication, syncDb)) return
  reconstructPointerFromArtifact(paths, publication, syncDb)
}

export function writeReleasePointer(
  manifest: SnapshotManifest,
  pointerPath: string,
  artifactUrl?: string,
  extra?: { releaseId?: number; assetId?: number; byteSize?: number; sourceProvenance?: string },
): CatalogReleasePointer {
  const pointer = createReleasePointer(manifest, { ...extra, ...(artifactUrl ? { artifactUrl } : {}) })
  verifyReleasePointer(pointer, manifest)
  writePointerFileAtomically(pointerPath, pointer)
  return pointer
}
