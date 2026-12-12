/** biome-ignore-all lint/style/useNamingConvention: GitHub API fixture fields */
import { expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { GitHubRepositorySchema } from '../../schemas/github.schema.ts'
import { BackToRepositoriesLink } from './BackToRepositoriesLink.tsx'
import { RepoPageClient } from './RepoPageClient.tsx'
import RepoStructuredData from './RepoStructuredData.tsx'

const JSON_LD_SCRIPT_PATTERN = /<script type="application\/ld\+json">([^<]*)<\/script>/g
const SCRIPT_OPEN_PATTERN = /<script\b/g

const repo = GitHubRepositorySchema.parse({
  default_branch: 'main',
  html_url: 'https://github.com/example/review-tools',
  name: 'review-tools',
  owner: { html_url: 'https://github.com/example', login: 'example' },
})

it.each(['marketplace', 'standalone-plugin'] as const)('renders repository snapshot while the %s manifest loads', (manifestKind) => {
  const markup = renderToStaticMarkup(
    createElement(RepoPageClient, {
      apiBaseUrl: 'https://api.github.com',
      manifestKind,
      owner: 'example',
      rawBaseUrl: 'https://raw.githubusercontent.com',
      repo,
      repoName: 'review-tools',
      repoPath: 'example/review-tools',
    })
  )
  expect(markup).toContain('review-tools')
  expect(markup).toContain('Available plugins')
  expect(markup).toContain('Loading plugins...')
  expect(markup).toContain('Evaluate before installing')
  expect(markup).toContain(manifestKind === 'standalone-plugin' ? 'Read the plugin manifest' : 'Read the marketplace manifest')
})

it('renders a safe back link without requiring browser storage', () => {
  const markup = renderToStaticMarkup(createElement(BackToRepositoriesLink))
  expect(markup).toContain('href="/"')
  expect(markup).toContain('Back to all repositories')
})

it('renders repository structured data as JSON-LD without raw markup injection', () => {
  const description = 'Review <tools> </script><script>alert("injected")</script>'
  const markup = renderToStaticMarkup(createElement(RepoStructuredData, { description, repo }))
  const scripts = [...markup.matchAll(JSON_LD_SCRIPT_PATTERN)]
  expect(scripts).toHaveLength(2)
  expect(markup.match(SCRIPT_OPEN_PATTERN)).toHaveLength(2)
  expect(markup).not.toContain(description)
  const nodes: unknown[] = scripts.map((match) => JSON.parse(match[1] ?? ''))
  expect(nodes).toContainEqual(expect.objectContaining({ '@type': 'SoftwareSourceCode', name: 'review-tools', description }))
})
