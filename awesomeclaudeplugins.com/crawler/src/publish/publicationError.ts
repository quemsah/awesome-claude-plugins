export type PublicationCategory =
  | 'invalid_run'
  | 'draft_missing'
  | 'draft_invalid'
  | 'snapshot_invalid'
  | 'snapshot_changed'
  | 'historical_conflict'
  | 'write_disabled'
  | 'git_error'
  | 'git_indeterminate'
  | 'git_conflict'
  | 'database_error'
  | 'active_run'
  | 'publication_locked'
  | 'terminated'

export type SnapshotDiagnostic = { stage: string; code: string }

const SAFE_SNAPSHOT_CODES = new Set([
  'ENOSPC',
  'EDQUOT',
  'EACCES',
  'EPERM',
  'ENOENT',
  'EIO',
  'EROFS',
  'EISDIR',
  'ENOTDIR',
  'EEXIST',
  'SQLITE_FULL',
  'SQLITE_IOERR',
  'SQLITE_CANTOPEN',
  'SQLITE_CORRUPT',
  'SQLITE_BUSY',
  'POINTER_MISMATCH',
  'ASSET_SHA_MISMATCH',
  'POINTER_MISSING',
  'PUBLICATION_MISSING',
  'STATS_MISMATCH',
  'ALREADY_UPLOADED_CONFLICT',
  'RECOVERY_FAILED',
  'RUN_NOT_FOUND',
])

export function snapshotDiagnostic(stage: string, error: unknown): SnapshotDiagnostic {
  let current = error
  for (let depth = 0; depth < 5; depth++) {
    if (!current || typeof current !== 'object') break
    const code = 'code' in current ? current.code : undefined
    if (typeof code === 'string' && SAFE_SNAPSHOT_CODES.has(code)) return { stage, code }
    if (current instanceof Error && /database or disk is full|no space left on device/i.test(current.message)) {
      return { stage, code: 'DISK_FULL' }
    }
    current = 'cause' in current ? current.cause : undefined
  }
  return { stage, code: 'UNKNOWN' }
}

export class PublicationError extends Error {
  constructor(
    readonly category: PublicationCategory,
    readonly validation?: { count: number; paths: readonly string[] },
    readonly diagnostic?: SnapshotDiagnostic,
  ) {
    super(`Publication refused: ${category}`)
    this.name = 'PublicationError'
  }
}

export function databaseResult<T>(operation: () => T): T {
  try {
    return operation()
  } catch (error) {
    if (error instanceof PublicationError) throw error
    throw new PublicationError('database_error')
  }
}
