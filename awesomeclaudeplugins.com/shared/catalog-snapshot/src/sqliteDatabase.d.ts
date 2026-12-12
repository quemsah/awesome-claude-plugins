import type { Database } from 'bun:sqlite'

export interface SqliteDatabaseOptions {
  readonly?: boolean
  create?: boolean
  readwrite?: boolean
  safeIntegers?: boolean
}

export function openSqliteDatabase(filename: string, options?: SqliteDatabaseOptions): Database
