import { expect, it } from 'bun:test'
import {
  PublishedRepoSchema,
  encodeGitHubPath,
  parseGitHubRepository,
  parseMarketplace,
  parseStandalonePlugin,
  toStandaloneCatalogManifest,
  withPluginSummaries,
} from '../src/index.js'

const publishedRepo = {
  stargazers_count: 0,
  forks_count: 0,
  subscribers_count: 0,
  description: null,
  owner: 'octocat',
  repo_name: 'hello-world',
  plugins_count: null,
  catalog_updated_at: '2026-12-01T00:00:00.000Z',
  id: 1,
}

it('requires published crawler fields and preserves nullable and optional values', () => {
  expect(PublishedRepoSchema.parse(publishedRepo)).toEqual(publishedRepo)
  expect(PublishedRepoSchema.safeParse({ ...publishedRepo, catalog_updated_at: undefined }).success).toBe(false)
  expect(PublishedRepoSchema.safeParse({ ...publishedRepo, description: undefined }).success).toBe(false)

  const withOptionalValues = PublishedRepoSchema.parse({
    ...publishedRepo,
    pushed_at: null,
    catalog_added_at: null,
    archived: null,
    manifest_kind: 'marketplace',
  })
  expect(withOptionalValues).toMatchObject({
    pushed_at: null,
    catalog_added_at: null,
    archived: null,
    manifest_kind: 'marketplace',
  })
  expect(PublishedRepoSchema.safeParse({ ...publishedRepo, html_url: 'https://github.com/octocat/hello-world' }).success).toBe(false)
})

it('projects the first usable Plugin summary source without mutating the Repository', () => {
  const legacy = {
    ...publishedRepo,
    plugins: [{ name: ' ' }],
    plugin_summaries: [null, 42, { name: '  plugin  ', description: '  summary  ' }, { name: ' ' }],
    plugin_name: '  standalone  ',
  }
  expect(withPluginSummaries(legacy).plugins).toEqual([{ name: 'plugin', description: 'summary' }])
  expect(legacy.plugins).toEqual([{ name: ' ' }])

  const current = { ...legacy, plugins: [{ name: ' current ', description: ' ' }] }
  expect(withPluginSummaries(current).plugins).toEqual([{ name: 'current' }])

  const standalone = { ...legacy, plugin_summaries: [{ name: ' ' }], plugin_description: ' useful description ' }
  expect(withPluginSummaries(standalone).plugins).toEqual([{ name: 'standalone', description: 'useful description' }])
  expect(withPluginSummaries({ ...standalone, plugin_name: '' }).plugins).toEqual([{ description: 'useful description' }])
})

it('keeps absent summaries and unmodified Repository metadata intact', () => {
  expect(withPluginSummaries(publishedRepo)).toBe(publishedRepo)
  const repo = { ...publishedRepo, plugin_name: ' plugin ' }
  expect(withPluginSummaries(repo)).not.toHaveProperty('license')
  expect(withPluginSummaries({ ...repo, license: null })).toHaveProperty('license', null)
  expect(withPluginSummaries({ ...repo, license: 'MIT' })).toHaveProperty('license', 'MIT')
})

it('keeps GitHub path segments intact while rejecting traversal and encoding unsafe path characters', () => {
  expect(parseGitHubRepository('Octo-Cat/hello.world')).toEqual(['Octo-Cat', 'hello.world'])
  expect(parseGitHubRepository('octocat/../private')).toBeUndefined()
  expect(encodeGitHubPath('Octo-Cat/plugins/tool with spaces')).toBe('Octo-Cat/plugins/tool%20with%20spaces')
})

it('filters null, undefined, and unsafe marketplace entries before returning candidates', () => {
  const parsed = parseMarketplace({
    name: 'Example marketplace',
    owner: { name: 'octocat' },
    plugins: [{ name: 'valid-plugin', source: './plugins/valid' }, null, undefined, { name: 'unsafe-plugin', source: '../private' }],
  })

  expect(parsed.plugins).toEqual([{ name: 'valid-plugin', source: './plugins/valid' }])
})

it('normalizes standalone manifests to the repository root while preserving unrelated metadata', () => {
  const manifest = parseStandalonePlugin({ name: 'Review Tools', source: null, metadata: { team: 'catalog' } })

  expect(toStandaloneCatalogManifest(manifest)).toEqual({
    manifestKind: 'standalone-plugin',
    plugins: [{ name: 'Review Tools', source: './', metadata: { team: 'catalog' } }],
  })
})
