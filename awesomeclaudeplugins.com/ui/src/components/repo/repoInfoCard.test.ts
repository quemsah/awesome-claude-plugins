/** biome-ignore-all lint/style/useNamingConvention: the component props mirror GitHub API fields. */
import { expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { type GitHubRepository, GitHubRepositorySchema } from '../../schemas/github.schema.ts'
import { RepoInfoCard } from './RepoInfoCard.tsx'

function repository(overrides: Record<string, unknown> = {}): GitHubRepository {
  return GitHubRepositorySchema.parse({
    created_at: '2024-01-02T00:00:00.000Z',
    default_branch: 'main',
    description: 'A repository of Claude plugins.',
    forks_count: 1250,
    html_url: 'https://github.com/example-owner/example-repo',
    homepage: 'https://example.com/plugins',
    language: 'TypeScript',
    license: { name: 'MIT', url: 'https://opensource.org/license/mit' },
    name: 'example-repo',
    open_issues_count: 4,
    owner: {
      avatar_url: 'https://avatars.example.com/example-owner.png',
      html_url: 'https://github.com/example-owner',
      login: 'example-owner',
    },
    pushed_at: '2026-09-10T00:00:00.000Z',
    stargazers_count: 2500,
    subscribers_count: 20,
    topics: ['claude-code', 'plugins'],
    updated_at: '2026-09-11T00:00:00.000Z',
    ...overrides,
  })
}

function renderRepoInfoCard(repo: GitHubRepository): string {
  return renderToStaticMarkup(createElement(RepoInfoCard, { repo }))
}

it('renders safe repository links, owner details, metrics, topics, and dates', () => {
  const html = renderRepoInfoCard(repository())

  expect(html).toContain('<h1')
  expect(html).toContain('example-repo</h1>')
  expect(html).toContain('>EX</span>')
  expect(html).toContain('Visit repository homepage')
  expect(html).toContain('https://example.com/plugins')
  expect(html).toContain('View on GitHub')
  expect(html).toContain('2,500')
  expect(html).toContain('1,250')
  expect(html).toContain('watchers')
  expect(html).toContain('4</span>')
  expect(html).toContain('claude-code')
  expect(html).toContain('TypeScript')
  expect(html).toContain('MIT')
  expect(html).toContain('Last pushed')
  expect(html).toContain('Created')
  expect(html).toContain('Last updated')
})

it('omits absent optional details and rejects an unsafe homepage URL', () => {
  const base = repository({
    created_at: null,
    description: null,
    homepage: null,
    language: null,
    license: null,
    open_issues_count: null,
    owner: {
      avatar_url: null,
      html_url: 'https://github.com/example-owner',
      login: 'example-owner',
    },
    pushed_at: null,
    topics: [],
    updated_at: null,
  })
  const unsafeHomepage = { ...base, homepage: 'javascript:alert(1)' } as unknown as GitHubRepository
  const html = renderRepoInfoCard(unsafeHomepage)

  expect(html).toContain('>EX</span>')
  expect(html).not.toContain('Visit repository homepage')
  expect(html).not.toContain('javascript:')
  expect(html).not.toContain('Last pushed')
  expect(html).not.toContain('issues</span>')
  expect(html).not.toContain('TypeScript')
  expect(html).not.toContain('MIT')
  expect(html).not.toContain('Created')
  expect(html).not.toContain('Last updated')
})
