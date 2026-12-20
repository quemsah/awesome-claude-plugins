/** biome-ignore-all lint/style/useNamingConvention: Catalog fixtures use the public snake_case field names. */

import { afterEach, describe, expect, it, mock, vi } from 'bun:test'
import * as originalCatalog from '../../lib/catalog.ts'
import RepoPage, { generateMetadata } from './page.tsx'

const originalFindCatalogRepo = originalCatalog.findCatalogRepo
const originalGetCatalogQualityForRepo = originalCatalog.getCatalogQualityForRepo

// Keep metadata tests independent of churn in the checked-in daily catalog snapshot.
mock.module('../../lib/catalog.ts', () => {
  const original = originalCatalog
  return {
    ...original,
    findCatalogRepo: (path: string) =>
      path === 'chrisliu298/nanoresearch'
        ? {
            id: 123456789,
            owner: 'chrisliu298',
            repo_name: 'nanoresearch',
            html_url: 'https://github.com/chrisliu298/nanoresearch',
            owner_url: 'https://github.com/chrisliu298',
            description: null,
            stargazers_count: 2,
            forks_count: 0,
            subscribers_count: 0,
            plugins_count: 1,
            manifest_kind: 'standalone-plugin',
            plugins: [
              {
                name: 'nanoresearch',
                description: 'A high-performance research automation plugin for Claude Code workflows.',
              },
            ],
          }
        : path === 'sparse/repo'
          ? {
              id: 123456790,
              owner: 'sparse',
              repo_name: 'repo',
              html_url: 'https://github.com/sparse/repo',
              owner_url: 'https://github.com/sparse',
              description: null,
              stargazers_count: 0,
              forks_count: 0,
              subscribers_count: 0,
              plugins_count: null,
              plugins: [{ name: 'Only a name; no description.' }],
            }
          : path === 'YkDoJo/CLAUDE-CODE-TIPS'
            ? {
                id: 123456791,
                owner: 'ykdojo',
                repo_name: 'claude-code-tips',
                html_url: 'https://github.com/ykdojo/claude-code-tips',
                owner_url: 'https://github.com/ykdojo',
                description: 'Tips and practical advice for using Claude Code.',
                stargazers_count: 100,
                forks_count: 10,
                subscribers_count: 1,
                plugins_count: 1,
                manifest_kind: 'marketplace',
                plugins: [{ name: 'claude-code-tips', description: 'Tips and practical advice for using Claude Code.' }],
              }
            : path === 'bad!owner/repo'
              ? {
                  id: 123456792,
                  owner: 'bad!owner',
                  repo_name: 'repo',
                  html_url: 'https://github.com/bad!owner/repo',
                  owner_url: 'https://github.com/bad!owner',
                  description: null,
                  stargazers_count: 0,
                  forks_count: 0,
                  subscribers_count: 0,
                  plugins_count: null,
                }
              : originalFindCatalogRepo(path),
    getCatalogQualityForRepo: (repo: Parameters<typeof original.getCatalogQualityForRepo>[0]) =>
      repo.owner === 'chrisliu298'
        ? { descriptionQuality: 'strong' as const, publicationState: 'indexable' as const, qualityReason: 'Validated plugins.' }
        : repo.owner === 'sparse'
          ? {
              descriptionQuality: 'missing' as const,
              publicationState: 'needs-review' as const,
              qualityReason: 'Validated plugin count is unavailable.',
            }
          : repo.owner === 'ykdojo'
            ? { descriptionQuality: 'strong' as const, publicationState: 'indexable' as const, qualityReason: 'Validated marketplace.' }
            : originalGetCatalogQualityForRepo(repo),
  }
})
const detailImagePattern = /\/og\/ykdojo\/claude-code-tips$/

describe('generateMetadata', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('uses the catalog verified plugin summary for standalone metadata without fetching GitHub', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const metadata = await generateMetadata({ params: Promise.resolve({ repo: ['chrisliu298', 'nanoresearch'] }) })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(metadata.title).toBe('chrisliu298/nanoresearch — Standalone plugin')
    expect(metadata.description).toBe('A high-performance research automation plugin for Claude Code workflows.')
    expect(metadata.openGraph).toMatchObject({
      title: metadata.title,
      description: metadata.description,
    })
    expect(metadata.twitter).toMatchObject({
      title: metadata.title,
      description: metadata.description,
    })
    expect(metadata.robots).toEqual({ index: true, follow: true })
  })

  it('uses the repository description and canonical case for a legacy marketplace', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const metadata = await generateMetadata({ params: Promise.resolve({ repo: ['YkDoJo', 'CLAUDE-CODE-TIPS'] }) })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(metadata.title).toBe('ykdojo/claude-code-tips — Marketplace')
    expect(metadata.description).toBe('Tips and practical advice for using Claude Code.')
    expect(metadata.alternates).toMatchObject({ canonical: 'https://awesomeclaudeplugins.com/ykdojo/claude-code-tips' })
    expect(metadata.openGraph).toMatchObject({
      url: 'https://awesomeclaudeplugins.com/ykdojo/claude-code-tips',
      title: metadata.title,
      description: metadata.description,
      images: [{ url: expect.stringMatching(detailImagePattern) }],
    })
    expect(metadata.twitter).toMatchObject({ title: metadata.title, description: metadata.description })
    expect(metadata.robots).toEqual({ index: true, follow: true })
  })

  it('uses a generic description and keeps review-needed records noindex when snapshot metadata is sparse', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const metadata = await generateMetadata({ params: Promise.resolve({ repo: ['sparse', 'repo'] }) })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(metadata.title).toBe('sparse/repo')
    expect(metadata.description).toBe('Explore sparse/repo in the Awesome Claude Plugins directory.')
    expect(metadata.robots).toEqual({ index: false, follow: true })
  })

  it('returns not found instead of rendering an invalid catalog repository snapshot', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(RepoPage({ params: Promise.resolve({ repo: ['bad!owner', 'repo'] }) })).rejects.toMatchObject({
      digest: 'NEXT_HTTP_ERROR_FALLBACK;404',
    })
    expect(errorSpy).toHaveBeenCalledWith(
      'Failed to build catalog repository snapshot',
      expect.objectContaining({ repoPath: 'bad!owner/repo' })
    )
  })
})
