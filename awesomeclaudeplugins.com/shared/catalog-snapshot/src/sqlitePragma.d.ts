import type { Database } from 'bun:sqlite'

export function sqlitePragma(db: Database, source: `${string}=${string}`, options?: { simple?: boolean }): undefined

export function sqlitePragma<Row extends Record<string, unknown> = Record<string, unknown>>(
  db: Database,
  source: string,
  options?: { simple?: false },
): Row[]
export function sqlitePragma(
  db: Database,
  source: string,
  options: { simple: true },
): unknown
