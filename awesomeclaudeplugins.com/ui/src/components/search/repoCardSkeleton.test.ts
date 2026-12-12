import { expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RepoCardSkeleton } from './RepoCardSkeleton.tsx'

it('keeps the decorative loading placeholder hidden from assistive technology', () => {
  const html = renderToStaticMarkup(createElement(RepoCardSkeleton))

  expect(html).toContain('aria-hidden="true"')
})
