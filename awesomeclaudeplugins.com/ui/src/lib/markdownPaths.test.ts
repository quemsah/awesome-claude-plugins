import { afterAll, describe, expect, it } from 'bun:test'
import { closeMarkdownPathDatabase, isRepoPageEndingInMd, REPO_PAGES_ENDING_IN_MD } from './markdownPaths.ts'
import { getSqliteReader, sqliteCloseCatalog } from './sqliteCatalogStore.ts'

const MARKDOWN_EXTENSION = /\.md$/i

afterAll(() => {
  try {
    sqliteCloseCatalog()
  } finally {
    closeMarkdownPathDatabase()
  }
})

function catalogPaths(): string[] {
  return Array.from(getSqliteReader().iteratePublishedRecords(), (repo) => `${repo.owner}/${repo.repo_name}`)
}

function selectRepoPagesEndingInMd(repoPaths: readonly string[]): string[] {
  const listed = new Set<string>()

  return repoPaths.filter((repoPath) => {
    const path = repoPath.toLowerCase()
    if (!MARKDOWN_EXTENSION.test(repoPath) || listed.has(path)) {
      return false
    }
    listed.add(path)
    return true
  })
}

function findMarkdownPathCollisions(repoPaths: readonly string[]): string[] {
  const catalogued = new Set(repoPaths.map((repoPath) => repoPath.toLowerCase()))
  const collisions = new Set<string>()

  for (const repoPath of repoPaths) {
    const path = repoPath.toLowerCase()
    if (MARKDOWN_EXTENSION.test(repoPath) && catalogued.has(path.slice(0, -3))) {
      collisions.add(path)
    }
  }

  return [...collisions].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

function byPath(repoPaths: readonly string[]): string[] {
  return [...repoPaths].sort((left, right) => left.localeCompare(right, 'en', { sensitivity: 'base' }))
}

describe('REPO_PAGES_ENDING_IN_MD', () => {
  it('is exactly what the catalog says it should be', () => {
    // Snapshot publication regenerates the sidecar from this catalog. A mismatch means publication
    // stopped updating both atomically, or generated data was edited independently.
    expect(byPath(REPO_PAGES_ENDING_IN_MD)).toEqual(byPath(selectRepoPagesEndingInMd(catalogPaths())))
  })

  it('rejects catalog entries whose html path collides with another repository markdown path', () => {
    expect(findMarkdownPathCollisions(catalogPaths())).toEqual([])
  })

  it('is not empty, so the comparison above cannot pass by accident', () => {
    expect(REPO_PAGES_ENDING_IN_MD.length).toBeGreaterThan(0)
  })
})

describe('selectRepoPagesEndingInMd', () => {
  it('recognises the extension whatever case it is spelled in', () => {
    expect(selectRepoPagesEndingInMd(['a/b.MD'])).toEqual(['a/b.MD'])
  })

  it('lists a path once even when the catalog holds case-only duplicates', () => {
    expect(selectRepoPagesEndingInMd(['a/b.md', 'A/B.md'])).toEqual(['a/b.md'])
  })
})

describe('findMarkdownPathCollisions', () => {
  it('detects a suffix collision without regard to case', () => {
    expect(findMarkdownPathCollisions(['A/B', 'a/b.MD', 'c/d.md'])).toEqual(['a/b.md'])
  })
})

describe('isRepoPageEndingInMd', () => {
  it('accepts a listed repository path in any case', () => {
    expect(isRepoPageEndingInMd('sstklen/yes.md')).toBe(true)
    expect(isRepoPageEndingInMd('Sstklen/Yes.md')).toBe(true)
  })

  it('rejects a path that is not a repository named after the suffix', () => {
    expect(isRepoPageEndingInMd('ykdojo/claude-code-tips')).toBe(false)
    expect(isRepoPageEndingInMd('sstklen/yes')).toBe(false)
    expect(isRepoPageEndingInMd('no-such-owner/no-such-repo.md')).toBe(false)
  })
})
