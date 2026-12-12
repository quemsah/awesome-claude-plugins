import { expect, it } from 'bun:test'
import { AppRouterContext, type AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Repo } from '../../schemas/repo.schema.ts'
import fixtureRepos from '../../test/fixtures/repos.json' with { type: 'json' }
import { RepoList } from './RepoList.tsx'

const onAction = () => {}
const router = {
  back: onAction,
  forward: onAction,
  hmrRefresh: onAction,
  prefetch: onAction,
  push: onAction,
  refresh: onAction,
  replace: onAction,
} as AppRouterInstance

function renderRepoList(overrides: Partial<Parameters<typeof RepoList>[0]> = {}): string {
  return renderToStaticMarkup(
    createElement(
      AppRouterContext.Provider,
      { value: router },
      createElement(RepoList, {
        failedLoad: null,
        hasMore: false,
        onLoadMore: onAction,
        onRetry: onAction,
        pendingLoad: null,
        replaceCompletion: 0,
        sortedRepos: [],
        ...overrides,
      })
    )
  )
}

it('explains empty, loading, and failed search states and offers a retry after failure', () => {
  expect(renderRepoList()).toContain('No repositories match your search')
  expect(renderRepoList({ pendingLoad: 'replace' })).toContain('Searching repositories...')

  const failed = renderRepoList({ failedLoad: 'replace' })
  expect(failed).toContain('Failed to load repositories. Please try again later')
  expect(failed).toContain('>Retry</button>')
})

it('keeps existing results visible with pagination and distinguishes replacement from append errors', () => {
  const repo = { ...fixtureRepos[0] } as unknown as Repo

  const replacing = renderRepoList({
    failedLoad: 'replace',
    hasMore: true,
    sortedRepos: [repo],
  })
  expect(replacing).toContain('Failed to load repositories. Please try again later')
  expect(replacing).toContain('ocpp.md')
  expect(replacing).not.toContain('Load more')

  const retrying = renderRepoList({
    hasMore: true,
    pendingLoad: 'replace',
    sortedRepos: [repo],
  })
  expect(retrying).toContain('ocpp.md')
  expect(retrying).toContain('Searching repositories...')
  expect(retrying).not.toContain('Failed to load repositories')
  expect(retrying).not.toContain('>Retry</button>')

  const appending = renderRepoList({
    failedLoad: 'append',
    hasMore: true,
    sortedRepos: [repo],
  })
  expect(appending).toContain('Load more')
  expect(appending).toContain('Browse catalog pages')
  expect(appending).toContain('Failed to load repositories. Please try again later')
})
