import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, readFileSync } from 'node:fs'
import { calculateCatalogFingerprint, type SnapshotManifest } from '@awesome-claude-plugins/catalog-snapshot'
import { type DraftFiles, formatPublicCatalogRecord, renderMarkdownPaths, renderRepos, renderStats } from '../output/catalogSnapshot.js'
import { getHistoricalStats } from '../output/publicCatalog.js'
import { renderReadme } from '../output/readme.js'
import { assertValidStatsDraft, createStatsDraft, type StatsRecord } from '../output/statsDraft.js'
import { SnapshotValidationError, validateSnapshot } from '../output/validate.js'
import { validateReadme } from '../output/validateReadme.js'
import { listPublishable, type PublishableRepository } from '../storage/repositories.js'
import { getRun, type RunDraft, type RunRow, saveRunDraft } from '../storage/runs.js'
import {
  type ArtifactPublicationRow,
  type CatalogReleasePointer,
  ensureReleasePointerFile,
  getArtifactPublication,
  hasArtifactTable,
  matchesPublicationIdentity,
  prepareArtifactPublication,
  recordArtifactFailure,
  resolveArtifactPaths,
  verifyArtifactFile,
  writeReleasePointer,
} from './artifactPublisher.js'
import { databaseResult, PublicationError, snapshotDiagnostic } from './publicationError.js'

export type DraftOptions = {
  artifactOutputPath?: string | null
  releasePointerPath?: string
  allowLegacyJsonPublication?: boolean
}

type ArtifactPaths = NonNullable<ReturnType<typeof resolveArtifactPaths>>

function checkHistory(history: readonly StatsRecord[], draft: StatsRecord): void {
  if (history.some((entry) => entry.id >= draft.id || entry.date === draft.date)) {
    throw new PublicationError('historical_conflict')
  }
}

export function savedDraft(run: RunRow): RunDraft {
  const { draft_id: id, draft_date: date, draft_size: size, draft_hash: hash } = run
  if (id === null || date === null || size === null || hash === null) throw new PublicationError('draft_missing')
  const draft = { id, date, size, hash }
  try {
    assertValidStatsDraft(draft)
  } catch {
    throw new PublicationError('draft_invalid')
  }
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new PublicationError('draft_invalid')
  return draft
}

function calculateStatsFingerprint(history: readonly StatsRecord[]): string {
  return createHash('sha256').update(JSON.stringify(history), 'utf8').digest('hex')
}

function snapshotHash(
  files: DraftFiles,
  includeMarkdownPaths: boolean,
  draft?: { id: number; date: string; size: number },
  catalogFingerprint?: string,
  statsFingerprint?: string,
): string {
  if (!files.reposJson && draft) {
    return createHash('sha256')
      .update(
        JSON.stringify([
          files.readme,
          'sqlite-catalog',
          draft.id,
          draft.date,
          draft.size,
          catalogFingerprint ?? '',
          statsFingerprint ?? '',
        ]),
        'utf8',
      )
      .digest('hex')
  }
  const contents = [files.readme, files.reposJson ?? '', files.statsJson ?? '']
  if (includeMarkdownPaths && files.markdownPathsJson) contents.push(files.markdownPathsJson)
  return createHash('sha256').update(JSON.stringify(contents), 'utf8').digest('hex')
}

function recoverLegacyFiles(db: Database, draft: RunDraft, repositories: readonly PublishableRepository[], readme: string): DraftFiles {
  const statsJson = renderStats(db, { id: draft.id, date: draft.date, size: draft.size })
  const markdownPathsJson = renderMarkdownPaths(repositories)
  // Older drafts may predate the sidecar. Try one wire format at a time instead
  // of retaining four serializations of the entire catalog in memory.
  for (const format of [{ includeNewCatalogMetadata: false }, { includeCatalogUpdatedAt: false }, { legacyUrls: true }, {}]) {
    const files = { readme, reposJson: renderRepos(repositories, format), statsJson, markdownPathsJson }
    if (draft.hash === snapshotHash(files, true) || draft.hash === snapshotHash(files, false)) return files
  }
  throw new PublicationError('snapshot_changed')
}

function renderDraft(db: Database, draft: RunDraft, repositories: readonly PublishableRepository[], legacyJson: boolean) {
  const history = getHistoricalStats(db)
  checkHistory(history, draft)
  const publicDraft = { id: draft.id, date: draft.date, size: draft.size }
  let files: DraftFiles
  try {
    const readme = renderReadme(repositories, draft)
    validateReadme(readme, repositories, draft)

    files = { readme }
    if (legacyJson) {
      files.reposJson = renderRepos(repositories)
      files.statsJson = renderStats(db, publicDraft)
      files.markdownPathsJson = renderMarkdownPaths(repositories)
      validateSnapshot(files.reposJson, files.statsJson, { expectedSize: draft.size, requireLatestSize: true })
    }
  } catch (error) {
    if (error instanceof SnapshotValidationError) {
      throw new PublicationError('snapshot_invalid', { count: error.count, paths: error.paths }, { stage: 'render', code: 'VALIDATION' })
    }
    throw new PublicationError('snapshot_invalid', undefined, snapshotDiagnostic('render', error))
  }

  const catalogFingerprint = calculateCatalogFingerprint(repositories.map((row) => formatPublicCatalogRecord(row)))
  const hash = snapshotHash(files, true, publicDraft, catalogFingerprint, calculateStatsFingerprint(history))
  if (draft.hash && draft.hash !== hash) {
    files = recoverLegacyFiles(db, draft, repositories, files.readme)
  }
  return { files, hash, catalogFingerprint }
}

/** Pin the first rendering to this run; on re-entry never replace a saved date or hash. */
export function prepareDraft(db: Database, runId: string, now: Date, options?: DraftOptions): RunDraft {
  return databaseResult(() =>
    db.transaction(() => {
      const run = getRun(db, runId)
      if (run?.status !== 'completed' || run.completed_at === null || run.last_error !== null) throw new PublicationError('invalid_run')
      const repositories = listPublishable(db)
      let draft: RunDraft
      if (run.draft_id !== null || run.draft_date !== null || run.draft_size !== null || run.draft_hash !== null) {
        draft = savedDraft(run)
      } else {
        try {
          draft = { ...createStatsDraft(getHistoricalStats(db), repositories.length, now), hash: '' }
        } catch {
          throw new PublicationError('draft_invalid')
        }
      }
      const paths = resolveArtifactPaths(options, runId)
      const snapshot = renderDraft(db, draft, repositories, options?.allowLegacyJsonPublication ?? paths === null)
      if (paths && hasArtifactTable(db)) attachArtifactToDraft(db, runId, now, draft, paths)
      if (!draft.hash) {
        draft.hash = snapshot.hash
        saveRunDraft(db, runId, draft)
      }
      return draft
    })(),
  )
}

function buildDraftArtifact(
  db: Database,
  runId: string,
  draft: RunDraft,
  paths: ArtifactPaths,
  existing: ArtifactPublicationRow | null,
  now: () => Date,
) {
  return prepareArtifactPublication(db, runId, {
    outputPath: paths.outputPath,
    createdAt: existing?.prepared_at ?? getRun(db, runId)?.completed_at ?? now().toISOString(),
    draftStats: { id: draft.id, date: draft.date, size: draft.size },
  })
}

function attachArtifactToDraft(db: Database, runId: string, now: Date, draft: RunDraft, paths: ArtifactPaths): void {
  try {
    const existing = getArtifactPublication(db, runId)
    if (isPublicationReady(existing)) {
      ensureReleasePointerFile(paths, existing, db)
      if (existsSync(paths.pointerPath)) {
        try {
          const pointer = JSON.parse(readFileSync(paths.pointerPath, 'utf8')) as Partial<CatalogReleasePointer>
          if (matchesPublicationIdentity(pointer, existing)) return
        } catch {
          // Recreate a missing or malformed pointer from the preserved artifact.
        }
      }
    }
    const { manifest } = buildDraftArtifact(db, runId, draft, paths, existing, () => now)
    writeReleasePointer(manifest, paths.pointerPath)
  } catch (error) {
    const diagnostic = snapshotDiagnostic('prepare_artifact', error)
    recordArtifactFailure(db, runId, diagnostic.code)
    throw new PublicationError('snapshot_invalid', undefined, diagnostic)
  }
}

function isPublicationReady(publication: ArtifactPublicationRow | null | undefined): publication is ArtifactPublicationRow {
  if (!publication) return false
  return publication.state === 'uploaded' || publication.state === 'prepared'
}

function readCheckedPointerRaw(paths: ArtifactPaths | null, publication: ArtifactPublicationRow): string | null {
  try {
    if (paths) {
      ensureReleasePointerFile(paths, publication)
      if (existsSync(paths.pointerPath)) return readFileSync(paths.pointerPath, 'utf8')
    }
    return publication.release_pointer ?? null
  } catch (error) {
    throw new PublicationError('snapshot_invalid', undefined, snapshotDiagnostic('verify_pointer', error))
  }
}

function validatePointerMatchesPublication(pointerRaw: string, publication: ArtifactPublicationRow): void {
  try {
    const pointer = JSON.parse(pointerRaw) as Partial<CatalogReleasePointer>
    if (!matchesPublicationIdentity(pointer, publication)) throw new Error('Pointer mismatch')
  } catch {
    throw new PublicationError('snapshot_invalid', undefined, { stage: 'verify_pointer', code: 'POINTER_INVALID' })
  }
}

// Both checks use a fresh SQLite transaction. Never reuse the pre-upload view for
// Git or export: the catalog, statistics and release pointer can change while awaiting I/O.
function inspectDraft(db: Database, runId: string, paths: ArtifactPaths | null, options?: DraftOptions) {
  return databaseResult(() =>
    db.transaction(() => {
      const run = getRun(db, runId)
      if (run?.status !== 'completed' || run.completed_at === null || run.last_error !== null) throw new PublicationError('invalid_run')
      const draft = savedDraft(run)
      const { files, catalogFingerprint } = renderDraft(
        db,
        draft,
        listPublishable(db),
        options?.allowLegacyJsonPublication ?? paths === null,
      )
      const publication = hasArtifactTable(db) ? getArtifactPublication(db, runId) : undefined
      if (isPublicationReady(publication) && publication.catalog_fingerprint !== catalogFingerprint) {
        throw new PublicationError('snapshot_changed')
      }
      return { draft, files, pending: run.pending_commit_sha, publication }
    })(),
  )
}

export function prepareDraftUpload(
  db: Database,
  runId: string,
  paths: ArtifactPaths,
  prepared: RunDraft,
  options: DraftOptions,
  now: () => Date,
): { publication: ArtifactPublicationRow; manifest?: SnapshotManifest } {
  const existing = getArtifactPublication(db, runId)
  let result: { publication: ArtifactPublicationRow; manifest?: SnapshotManifest }
  try {
    result =
      isPublicationReady(existing) && existing.artifact_path && existsSync(existing.artifact_path)
        ? { publication: existing }
        : buildDraftArtifact(db, runId, prepared, paths, existing, now)
  } catch (error) {
    const diagnostic = snapshotDiagnostic('recover_artifact', error)
    recordArtifactFailure(db, runId, diagnostic.code)
    throw new PublicationError('snapshot_invalid', undefined, diagnostic)
  }

  // An uploaded release may already have a reachable pending commit. Reconcile
  // that SHA before insisting on a fresh snapshot for another Git write.
  if (result.publication.state !== 'uploaded') {
    const { draft } = inspectDraft(db, runId, paths, options)
    if (draft.hash !== prepared.hash) throw new PublicationError('snapshot_changed')
  }
  return result
}

export function readVerifiedDraft(db: Database, runId: string, options?: DraftOptions) {
  const paths = resolveArtifactPaths(options, runId)
  const { draft, files, pending, publication } = inspectDraft(db, runId, paths, options)
  const snapshot = { draft, files, pending }
  if (!isPublicationReady(publication)) {
    if (paths && publication !== undefined)
      throw new PublicationError('snapshot_invalid', undefined, { stage: 'verify_pointer', code: 'PUBLICATION_NOT_READY' })
    return snapshot
  }
  const pointer = readCheckedPointerRaw(paths, publication)
  if (!pointer) {
    if (paths) throw new PublicationError('snapshot_invalid', undefined, { stage: 'verify_pointer', code: 'POINTER_MISSING' })
    return snapshot
  }
  validatePointerMatchesPublication(pointer, publication)
  files.catalogReleaseJson = pointer

  const source = publication.artifact_path ?? paths?.outputPath
  return {
    ...snapshot,
    copyArtifactTo(destination: string) {
      if (!source) throw new Error('Artifact path missing')
      copyFileSync(source, destination, constants.COPYFILE_EXCL)
      // Verify the exact bytes exported, not a file reopened later by its original path.
      verifyArtifactFile(destination, publication.artifact_sha256)
    },
  }
}

export function readDraftSnapshot(db: Database, runId: string, options?: DraftOptions): DraftFiles {
  return readVerifiedDraft(db, runId, options).files
}
