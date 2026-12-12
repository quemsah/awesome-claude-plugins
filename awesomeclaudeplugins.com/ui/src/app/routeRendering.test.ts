import { expect, it } from 'bun:test'
import { AppRouterContext, type AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { PathnameContext, SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { searchCatalogRepos } from '../lib/catalog.ts'
import RepoPage, { generateMetadata } from './[...repo]/page.tsx'
import Home from './page.tsx'

const router = { refresh: () => {} } as AppRouterInstance

function renderRoute(node: ReactNode, search = '') {
  return renderToStaticMarkup(
    createElement(
      AppRouterContext.Provider,
      { value: router },
      createElement(
        PathnameContext.Provider,
        { value: '/' },
        createElement(SearchParamsContext.Provider, { value: new URLSearchParams(search) }, node)
      )
    )
  )
}

it('renders initial search results using the first value of repeated parameters', async () => {
  const result = searchCatalogRepos('claude', 'stars-desc')
  const page = await Home({ searchParams: Promise.resolve({ q: ['claude', 'ignored'], sort: ['stars-desc'] }) })
  const markup = renderRoute(page, 'q=claude')
  expect(markup).toContain('value="claude"')
  expect(markup).toContain(result.total.toLocaleString('en-US'))
  expect(markup).toContain('Repository search and filtering')
})

it('renders an empty search using default parameters', async () => {
  const markup = renderRoute(await Home({ searchParams: Promise.resolve({ q: [] }) }))
  expect(markup).toContain('value=""')
  expect(markup).toContain('Repository search and filtering')
})

it('renders canonical repository snapshots from the catalog', async () => {
  const params = Promise.resolve({ repo: ['ykdojo', 'claude-code-tips'] })
  const markup = renderRoute(await RepoPage({ params }))
  expect(markup).toContain('claude-code-tips')
  expect(markup).toContain('Available plugins')
  expect(markup).toContain('application/ld+json')
})

it('rejects missing repository routes and redirects noncanonical casing', async () => {
  const params = Promise.resolve({ repo: ['unknown-owner', 'unknown-repo'] })
  expect(await generateMetadata({ params })).toEqual({})
  await expect(RepoPage({ params })).rejects.toMatchObject({ digest: 'NEXT_HTTP_ERROR_FALLBACK;404' })
  const invalid = Promise.resolve({ repo: ['only-owner'] })
  expect(await generateMetadata({ params: invalid })).toEqual({})
  await expect(RepoPage({ params: invalid })).rejects.toMatchObject({ digest: 'NEXT_HTTP_ERROR_FALLBACK;404' })
  await expect(RepoPage({ params: Promise.resolve({ repo: ['YKDOJO', 'CLAUDE-CODE-TIPS'] }) })).rejects.toMatchObject({
    digest: 'NEXT_REDIRECT;replace;/ykdojo/claude-code-tips;308;',
  })
})
