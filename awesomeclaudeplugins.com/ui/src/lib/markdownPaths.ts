import { getSqliteReader, sqliteCloseCatalog } from './sqliteCatalogStore.ts'

/** Whether a path ending in `.md` is a repository page rather than a markdown representation. */
export function isRepoPageEndingInMd(repoPath: string): boolean {
  return getSqliteReader().isLiteralMarkdownRepo(repoPath)
}

export function closeMarkdownPathDatabase(): void {
  sqliteCloseCatalog()
}
