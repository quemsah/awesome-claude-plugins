import { expect, it } from 'bun:test'
import {
  encodeGitHubPath,
  getGitHubBlobUrl,
  getMarketplacePluginIssue,
  isSafeSourceUrl,
  isValidGitBranch,
  isValidSource,
  parseGitHubOwnerUrl,
  parseGitHubRepositoryUrl,
  parseStandalonePlugin,
  StandalonePluginFormatError,
} from '@awesome-claude-plugins/catalog-contract'

it('validates owner and repository URLs without accepting extra paths or other hosts', () => {
  expect(parseGitHubOwnerUrl('https://github.com/Octocat')).toBe('Octocat')
  expect(parseGitHubOwnerUrl('https://example.com/Octocat')).toBeUndefined()
  expect(parseGitHubOwnerUrl('https://github.com/Octocat/repo')).toBeUndefined()
  expect(parseGitHubRepositoryUrl('https://github.com/Octocat/tool.md')).toEqual({ owner: 'Octocat', repo: 'tool.md' })
  expect(parseGitHubRepositoryUrl('https://example.com/Octocat/tool.md')).toBeUndefined()
  expect(parseGitHubRepositoryUrl('https://github.com/Octocat/tool/issues')).toBeUndefined()
  expect(parseGitHubRepositoryUrl('https://github.com/Octocat/..')).toBeUndefined()
})

it('rejects invalid Git references while accepting nested branch names', () => {
  expect(isValidGitBranch('feature/review-tools')).toBe(true)
  for (const branch of ['@', 'a@{b', '/main', '.hidden', 'main.', 'main.lock', 'a..b', 'a b', 'a:b', 'a\\b']) {
    expect(isValidGitBranch(branch)).toBe(false)
  }
})

it('encodes repository blob paths without throwing on malformed Unicode', () => {
  expect(encodeGitHubPath('folder/\uD800')).toBe('folder/%EF%BF%BD')
  expect(encodeGitHubPath('folder/\uDC00')).toBe('folder/%EF%BF%BD')
  expect(encodeGitHubPath('folder/\uD83D\uDE00')).toBe('folder/%F0%9F%98%80')
  expect(getGitHubBlobUrl('owner/repo', 'feature/test', 'a b.md')).toBe('https://github.com/owner/repo/blob/feature/test/a%20b.md')
})

it('rejects malformed and credential-bearing external plugin source URLs', () => {
  expect(isSafeSourceUrl('owner/repo')).toBe(true)
  expect(isSafeSourceUrl('https://example.com/plugin')).toBe(true)
  for (const url of ['not a URL', 'https://', 'https://user:secret@example.com/plugin', 'ftp://example.com/plugin']) {
    expect(isSafeSourceUrl(url)).toBe(false)
  }
})

it('identifies the exact invalid marketplace source field', () => {
  const cases = [
    [{ source: 'github' }, 'repo'],
    [{ source: 'url' }, 'url'],
    [{ source: 'github', repo: 'owner/repo', path: '../secret' }, 'path'],
    [{ source: 'github', repo: 'owner/repo', branch: 'a..b' }, 'branch'],
    [{ source: 'github', repo: 'owner/repo', ref: '' }, 'ref'],
    [{ source: 'github', repo: 'owner/repo', commit: 'abc' }, 'commit'],
    [{ source: 'github', repo: 'owner/repo', sha: 'not-hex' }, 'sha'],
  ] as const
  for (const [source, field] of cases) {
    expect(isValidSource(source)).toBe(false)
    expect(getMarketplacePluginIssue({ name: 'valid-plugin', source })?.path).toEqual(['source', field])
  }
  expect(isValidSource({ source: 'github', repo: 'owner/repo', commit: 'abcdef1' })).toBe(true)
})

it('rejects standalone manifests without a safe nonempty plugin name', () => {
  for (const name of ['', ' ', 'a'.repeat(161), 'bad\nname', '\uD800']) {
    expect(() => parseStandalonePlugin({ name })).toThrow(StandalonePluginFormatError)
  }
  expect(() => parseStandalonePlugin(null)).toThrow(StandalonePluginFormatError)
  expect(parseStandalonePlugin({ name: 'Review tools' })).toEqual({ name: 'Review tools' })
})
