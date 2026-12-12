import { expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { getAboutBreadcrumbs } from '../../lib/breadcrumbs.ts'
import { Breadcrumbs } from './Breadcrumbs.tsx'
import { CopiedIcon } from './CopiedIcon.tsx'

it('renders navigation links and marks only the current breadcrumb as the current page', () => {
  const markup = renderToStaticMarkup(createElement(Breadcrumbs, { items: getAboutBreadcrumbs() }))
  expect(markup).toContain('aria-label="Breadcrumb"')
  expect(markup).toContain('href="/"')
  expect(markup).toContain('aria-current="page">About')
  expect(markup).not.toContain('href="/about"')
})

it('renders the copied confirmation icon with caller-provided sizing', () => {
  const markup = renderToStaticMarkup(createElement(CopiedIcon, { width: 24 }))
  expect(markup).toContain('width="24"')
  expect(markup).toContain('aria-hidden="true"')
  expect(markup).toContain('20,6 9,17 4,12')
})
