import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import type { SnapshotManifest } from '@awesome-claude-plugins/catalog-snapshot'
import { ShutdownError } from '../shutdown.js'
import {
  claimPublicationLease,
  clearPendingCommit,
  getRun,
  getRunStats,
  markPublished,
  PublicationLeaseError,
  type RunDraft,
  type RunRow,
  releasePublicationLease,
  setPendingCommit,
} from '../storage/runs.js'
import {
  ArtifactPublicationError,
  type CatalogReleasePointer,
  ensureReleasePointerFile,
  getArtifactPublication,
  hasArtifactTable,
  markArtifactUploaded,
  matchesPublicationIdentity,
  recordArtifactFailure,
  resolveArtifactPaths,
  verifyArtifactFile,
  writePointerFileAtomically,
  writeReleasePointer,
} from './artifactPublisher.js'
import { type GitHubGit, GitHubGitConflictError, GitHubGitHttpError, type UploadedReleaseAsset } from './githubGit.js'

import { type DraftOptions, prepareDraftUpload, readVerifiedDraft, savedDraft } from './publicationDraft.js'
import { databaseResult, PublicationError, snapshotDiagnostic } from './publicationError.js'

export { hasArtifactTable, resolveArtifactPaths } from './artifactPublisher.js'
export { prepareDraft, readDraftSnapshot } from './publicationDraft.js'
export { type PublicationCategory, PublicationError, type SnapshotDiagnostic, snapshotDiagnostic } from './publicationError.js'

function publishedCommit(db: Database, runId: string): string {
  return databaseResult(() =>
    db.transaction(() => {
      const run = getRun(db, runId)
      if (run?.status !== 'published' || !run.commit_sha || !/^[a-f0-9]{40}$/.test(run.commit_sha) || run.pending_commit_sha !== null) {
        throw new PublicationError('invalid_run')
      }
      if (
        !run.published_at ||
        Number.isNaN(Date.parse(run.published_at)) ||
        new Date(run.published_at).toISOString() !== run.published_at
      ) {
        throw new PublicationError('invalid_run')
      }
      let draft: RunDraft
      try {
        draft = savedDraft(run)
      } catch {
        throw new PublicationError('invalid_run')
      }
      const stat = getRunStats(db, runId)
      if (!stat || stat.id !== draft.id || stat.date !== draft.date || stat.size !== draft.size) {
        throw new PublicationError('invalid_run')
      }
      return run.commit_sha
    })(),
  )
}

function recordPublication(db: Database, runId: string, draft: RunDraft, sha: string, owner: string, publishedAt: string): void {
  try {
    markPublished(
      db,
      runId,
      {
        date: draft.date,
        size: draft.size,
        commitSha: sha,
        publishedAt,
      },
      owner,
    )
    if (hasArtifactTable(db)) {
      const pub = getArtifactPublication(db, runId)
      if (pub && pub.state === 'prepared') {
        markArtifactUploaded(db, runId, publishedAt)
      }
    }
  } catch {
    throw new PublicationError('database_error')
  }
}

function rememberPending(db: Database, runId: string, sha: string, previousSha: string | null): void {
  try {
    if (!setPendingCommit(db, runId, sha, previousSha)) throw new Error('Run is no longer completed')
  } catch {
    throw new PublicationError('database_error')
  }
}

function forgetPending(db: Database, runId: string, sha: string): void {
  try {
    if (!clearPendingCommit(db, runId, sha)) throw new Error('Pending commit changed before Git rejection was recorded')
  } catch {
    throw new PublicationError('database_error')
  }
}

async function reachable(git: GitHubGit, pending: string): Promise<boolean> {
  try {
    return await git.isCommitReachable(pending)
  } catch (error) {
    if (error instanceof PublicationError) throw error
    if (error instanceof ShutdownError) throw new PublicationError('terminated')
    // A failed comparison does not prove the pending commit is absent.
    throw new PublicationError('git_indeterminate')
  }
}

async function update(git: GitHubGit, sha: string): Promise<'updated' | 'conflict' | 'rejected'> {
  try {
    await git.updateBranch(sha)
    return 'updated'
  } catch (error) {
    if (error instanceof PublicationError) throw error
    if (error instanceof ShutdownError) throw new PublicationError('terminated')
    if (error instanceof GitHubGitConflictError) return 'conflict'
    if (error instanceof GitHubGitHttpError && error.status !== null && error.status >= 400 && error.status < 500) return 'rejected'
    // A timeout, malformed success response, network failure, or server error can be ambiguous.
    throw new PublicationError('git_indeterminate')
  }
}

function validatePublication(run: RunRow | null, options: { writeEnabled?: boolean; recover?: boolean }): { run: RunRow; draft: RunDraft } {
  if (options.writeEnabled !== true) throw new PublicationError('write_disabled')
  if (run?.status !== 'completed' || run.completed_at === null || run.last_error !== null) throw new PublicationError('invalid_run')
  return { run, draft: savedDraft(run) }
}

function claimPublishLease(db: Database, runId: string, owner: string, recover: boolean | undefined): void {
  try {
    claimPublicationLease(db, runId, owner, recover)
  } catch (error) {
    if (error instanceof PublicationLeaseError) throw new PublicationError(error.category)
    throw new PublicationError('database_error')
  }
}

async function resumePendingCommit(
  db: Database,
  git: GitHubGit,
  runId: string,
  run: RunRow,
  draft: RunDraft,
  owner: string,
  now: () => Date,
  options?: DraftOptions,
): Promise<string | { snapshot: ReturnType<typeof readVerifiedDraft> }> {
  if (run.pending_commit_sha && (await reachable(git, run.pending_commit_sha))) {
    recordPublication(db, runId, draft, run.pending_commit_sha, owner, now().toISOString())
    return run.pending_commit_sha
  }
  const snapshot = readVerifiedDraft(db, runId, options)
  if (snapshot.pending) {
    if (snapshot.pending !== run.pending_commit_sha) throw new PublicationError('git_indeterminate')
    const result = await update(git, snapshot.pending)
    if (result === 'updated') {
      recordPublication(db, runId, snapshot.draft, snapshot.pending, owner, now().toISOString())
      return snapshot.pending
    }
    forgetPending(db, runId, snapshot.pending)
    if (result === 'rejected') throw new PublicationError('git_error')
    return { snapshot: { ...snapshot, pending: null } }
  }
  return { snapshot }
}

function datasetCommitMessage(draftDate: string): string {
  return `chore(data): refresh dataset ${draftDate.slice(8, 10)}.${draftDate.slice(5, 7)}.${draftDate.slice(0, 4)}`
}

async function createAndPublishSnapshot(
  db: Database,
  git: GitHubGit,
  runId: string,
  owner: string,
  snapshot: ReturnType<typeof readVerifiedDraft>,
  now: () => Date,
): Promise<string> {
  let expectedPending = snapshot.pending
  for (let attempt = 0; attempt < 3; attempt++) {
    let commit: string
    try {
      const head = await git.getBranchHead()
      const tree = await git.createTree(head.treeSha, snapshot.files)
      commit = await git.createCommit(tree, head.sha, datasetCommitMessage(snapshot.draft.date))
    } catch (error) {
      if (error instanceof PublicationError) throw error
      if (error instanceof ShutdownError) throw new PublicationError('terminated')
      throw new PublicationError('git_error')
    }
    rememberPending(db, runId, commit, expectedPending)
    const result = await update(git, commit)
    if (result === 'updated') {
      recordPublication(db, runId, snapshot.draft, commit, owner, now().toISOString())
      return commit
    }
    forgetPending(db, runId, commit)
    expectedPending = null
    if (result === 'rejected') {
      throw new PublicationError('git_error')
    }
  }
  throw new PublicationError('git_conflict')
}

function releaseUnpublishedLease(db: Database, runId: string, owner: string): void {
  const current = databaseResult(() => getRun(db, runId))
  if (current?.status === 'completed' && current.pending_commit_sha === null) {
    databaseResult(() => releasePublicationLease(db, runId, owner))
  }
}

function verifyFinalPublication(
  paths: { outputPath: string; pointerPath: string },
  finalPublication: NonNullable<ReturnType<typeof getArtifactPublication>>,
  db: Database,
): void {
  if (finalPublication.state !== 'uploaded') {
    throw new PublicationError('snapshot_invalid', undefined, { stage: 'verify_release', code: 'NOT_UPLOADED' })
  }
  try {
    ensureReleasePointerFile(paths, finalPublication, db)
    if (!existsSync(paths.pointerPath)) {
      throw new ArtifactPublicationError('Release pointer missing', 'POINTER_MISSING')
    }
    const pointer = JSON.parse(readFileSync(paths.pointerPath, 'utf8')) as Partial<CatalogReleasePointer>
    if (
      !matchesPublicationIdentity(pointer, finalPublication) ||
      (finalPublication.artifact_url && pointer.artifactUrl !== finalPublication.artifact_url)
    ) {
      throw new ArtifactPublicationError('Pointer mismatch', 'POINTER_MISMATCH')
    }
  } catch (error) {
    const diagnostic = snapshotDiagnostic('verify_release', error)
    throw new PublicationError('snapshot_invalid', undefined, diagnostic)
  }
}

async function uploadVerifiedSnapshot(
  artifactPath: string,
  expectedSha: string,
  upload: (snapshotPath: string) => Promise<UploadedReleaseAsset>,
): Promise<UploadedReleaseAsset> {
  // Use a distinct name so stale upload copies are owned by the publication lease, not an OS PID.
  const uploadPath = `${artifactPath}.upload-staging.${randomUUID().replaceAll('-', '')}.sqlite`
  copyFileSync(artifactPath, uploadPath, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
  try {
    verifyArtifactFile(uploadPath, expectedSha)
    return await upload(uploadPath)
  } finally {
    try {
      rmSync(uploadPath, { force: true })
    } catch {
      // Best effort: retention can remove this copy without hiding the outcome.
    }
  }
}

async function uploadPublicationAsset(
  db: Database,
  git: GitHubGit,
  runId: string,
  paths: { outputPath: string; pointerPath: string },
  publication: NonNullable<ReturnType<typeof getArtifactPublication>>,
  manifest: SnapshotManifest | undefined,
  now: () => Date,
): Promise<void> {
  const upload = git.uploadReleaseAsset
  if (!upload) {
    recordArtifactFailure(db, runId, 'release_asset_uploader_missing')
    throw new PublicationError('snapshot_invalid', undefined, { stage: 'upload_asset', code: 'UPLOADER_MISSING' })
  }
  const tagName = `catalog-${publication.snapshot_id}`
  const assetName = 'catalog.sqlite'
  const artifactPath = publication.artifact_path ?? paths.outputPath
  try {
    const uploaded = await uploadVerifiedSnapshot(artifactPath, publication.artifact_sha256, (snapshotPath) =>
      upload.call(git, tagName, assetName, snapshotPath),
    )
    if (uploaded.sha256 !== publication.artifact_sha256) {
      throw new ArtifactPublicationError('Uploaded asset SHA-256 mismatch', 'ASSET_SHA_MISMATCH')
    }
    const extraMetadata = {
      ...(uploaded.releaseId === undefined ? {} : { releaseId: uploaded.releaseId }),
      ...(uploaded.assetId === undefined ? {} : { assetId: uploaded.assetId }),
      byteSize: uploaded.size ?? publication.byte_size,
      sourceProvenance: `github-release:${tagName}/${assetName}`,
    }
    let pointer: CatalogReleasePointer
    if (manifest) {
      pointer = writeReleasePointer(manifest, paths.pointerPath, uploaded.downloadUrl, extraMetadata)
    } else {
      ensureReleasePointerFile(paths, publication, db)
      if (!existsSync(paths.pointerPath)) {
        throw new ArtifactPublicationError('Release pointer could not be reconstructed from durable publication', 'POINTER_MISSING')
      }
      pointer = JSON.parse(readFileSync(paths.pointerPath, 'utf8')) as CatalogReleasePointer
      pointer.artifactUrl = uploaded.downloadUrl
      if (uploaded.releaseId) pointer.releaseId = uploaded.releaseId
      if (uploaded.assetId) pointer.assetId = uploaded.assetId
      if (uploaded.size) pointer.byteSize = uploaded.size
      pointer.sourceProvenance = `github-release:${tagName}/${assetName}`
      writePointerFileAtomically(paths.pointerPath, pointer)
    }
    if (!matchesPublicationIdentity(pointer, publication)) {
      throw new ArtifactPublicationError('Release pointer mismatch', 'POINTER_MISMATCH')
    }
    markArtifactUploaded(db, runId, now().toISOString(), {
      releasePointer: JSON.stringify(pointer, null, 2),
      artifactUrl: uploaded.downloadUrl,
    })
  } catch (error) {
    const diagnostic = snapshotDiagnostic('upload_asset', error)
    recordArtifactFailure(db, runId, diagnostic.code)
    throw new PublicationError('snapshot_invalid', undefined, diagnostic)
  }
}

function validateArtifactRequirement(
  paths: { outputPath: string; pointerPath: string } | null,
  options: { allowLegacyJsonPublication?: boolean; requireArtifactPublication?: boolean },
): void {
  const isTestEnv = process.env.NODE_ENV === 'test'
  const requireArtifact = options.requireArtifactPublication ?? (!isTestEnv && !options.allowLegacyJsonPublication)
  if (!paths && requireArtifact) {
    throw new PublicationError('snapshot_invalid', undefined, { stage: 'resolve_paths', code: 'PATHS_MISSING' })
  }
}

async function publishArtifactRelease(
  db: Database,
  git: GitHubGit,
  runId: string,
  prepared: RunDraft,
  options: DraftOptions & { requireArtifactPublication?: boolean },
  now: () => Date,
): Promise<void> {
  if (!hasArtifactTable(db)) return
  const paths = resolveArtifactPaths(options, runId)
  validateArtifactRequirement(paths, options)
  if (!paths) return

  const { publication, manifest } = prepareDraftUpload(db, runId, paths, prepared, options, now)
  if (publication.state !== 'uploaded') {
    await uploadPublicationAsset(db, git, runId, paths, publication, manifest, now)
  }

  const finalPublication = getArtifactPublication(db, runId)
  if (!finalPublication) throw new PublicationError('snapshot_invalid', undefined, { stage: 'verify_release', code: 'PUBLICATION_MISSING' })
  verifyFinalPublication(paths, finalPublication, db)
}

export async function publishRun(
  db: Database,
  git: GitHubGit,
  runId: string,
  options: DraftOptions & {
    writeEnabled?: boolean
    recover?: boolean
    now?: () => Date
    requireArtifactPublication?: boolean
  } = {},
): Promise<string> {
  const now = options.now ?? (() => new Date())
  const run = databaseResult(() => getRun(db, runId))
  if (run?.status === 'published') {
    return publishedCommit(db, runId)
  }
  const { run: completedRun, draft: prepared } = validatePublication(run, options)
  const owner = randomUUID()
  claimPublishLease(db, runId, owner, options.recover)
  try {
    await publishArtifactRelease(db, git, runId, prepared, options, now)
    const pending = await resumePendingCommit(db, git, runId, completedRun, prepared, owner, now, options)
    if (typeof pending === 'string') return pending
    return await createAndPublishSnapshot(db, git, runId, owner, pending.snapshot, now)
  } finally {
    // Once a candidate SHA exists, retain the lease until its Git visibility is reconciled.
    releaseUnpublishedLease(db, runId, owner)
  }
}
