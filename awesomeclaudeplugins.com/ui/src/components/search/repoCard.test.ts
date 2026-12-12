/** biome-ignore-all lint/style/useNamingConvention: the repo fixture mirrors catalog field names. */
import { expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Repo } from '../../schemas/repo.schema.ts'
import fixtureRepos from '../../test/fixtures/repos.json' with { type: 'json' }
import { RepoCard } from './RepoCard.tsx'

function renderRepoCard(overrides: Partial<Repo> = {}): string {
  const repo = {
    ...fixtureRepos[0],
    archived: true,
    catalog_added_at: '2026-09-01T00:00:00.000Z',
    description: '  A catalog of useful plugins.  ',
    forks_count: 1250,
    license: 'MIT',
    manifest_kind: 'marketplace',
    owner: 'example-owner',
    plugins_count: 650,
    pushed_at: '2026-09-10T00:00:00.000Z',
    repo_name: 'example-repo',
    stargazers_count: 2500,
    ...overrides,
  } as unknown as Repo

  return renderToStaticMarkup(createElement(RepoCard, { repo }))
}

it('renders repository identity, archive status, counts, metadata, and marketplace command', () => {
  const html = renderRepoCard()

  expect(html).toContain('<h2>example-repo</h2>')
  expect(html).toContain('Archived')
  expect(html).toContain('A catalog of useful plugins.')
  expect(html).toContain('2.5K')
  expect(html).toContain('1.3K')
  expect(html).toContain('Only the first 500 plugins can be found by catalog search.')
  expect(html).toContain('MIT')
  expect(html).toContain('updated')
  expect(html).toContain('added')
  expect(html).toContain('Copy marketplace command')
  expect(html).toContain('href="/example-owner/example-repo"')
  expect(html).toContain('href="https://github.com/example-owner/example-repo"')
})

it('uses safe fallbacks and omits the marketplace command for standalone plugins', () => {
  const html = renderRepoCard({
    archived: false,
    catalog_added_at: null,
    description: '   ',
    license: null,
    manifest_kind: 'standalone-plugin',
    plugins_count: null,
    pushed_at: null,
  })

  expect(html).toContain('No description available.')
  expect(html).not.toContain('Archived')
  expect(html).not.toContain('Marketplace command')
  expect(html).not.toContain('MIT')
  expect(html).not.toContain('updated ')
  expect(html).not.toContain('added ')
  expect(html).not.toContain('plugins</span>')
})
