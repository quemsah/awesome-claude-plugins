import type { Database } from 'bun:sqlite'

/** Executes a PRAGMA statement; its result depends on the PRAGMA and options. */
export function sqlitePragma(db: Database, source: string, options?: { simple?: boolean }): unknown
