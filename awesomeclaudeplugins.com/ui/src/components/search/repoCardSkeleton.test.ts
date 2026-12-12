import { expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { RepoCardSkeleton } from './RepoCardSkeleton.tsx'

it('keeps the loading placeholder hidden from assistive technology and shaped like a repository card', () => {
  const html = renderToStaticMarkup(createElement(RepoCardSkeleton))

  expect(html).toContain('aria-hidden="true"')
  expect(html).toContain('animate-pulse')
  expect(html).toContain('rounded-full')
  expect(html).toContain('w-full')
  expect(html).toContain('flex h-full flex-col')
})
