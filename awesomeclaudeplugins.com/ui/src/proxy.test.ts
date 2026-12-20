import { afterAll, describe, expect, it } from 'bun:test'
import { NextRequest } from 'next/server'

import { closeMarkdownPathDatabase } from './lib/markdownPaths.ts'
import { getSqliteReader } from './lib/sqliteCatalogStore.ts'
import { proxy } from './proxy.ts'

const ORIGIN = 'https://awesomeclaudeplugins.com'

function firstRepoPageEndingInMd(): string {
  for (const record of getSqliteReader().iteratePublishedRecords()) {
    if (record.owner && record.repo_name?.toLowerCase().endsWith('.md')) {
      return `${record.owner}/${record.repo_name}`
    }
  }
  throw new Error('Expected at least one repository page ending in .md')
}

afterAll(closeMarkdownPathDatabase)

function responseFor(pathname: string, accept?: string) {
  const init = accept ? { headers: { accept } } : undefined

  return proxy(new NextRequest(`${ORIGIN}${pathname}`, init))
}

function rewrittenTo(pathname: string, accept?: string) {
  return responseFor(pathname, accept).headers.get('x-middleware-rewrite')
}

function passesThrough(pathname: string, accept?: string) {
  const response = responseFor(pathname, accept)

  return response.headers.get('x-middleware-next') === '1' && response.headers.get('x-middleware-rewrite') === null
}

describe('proxy', () => {
  it('returns 404 for malformed traversal requests rather than an internal server error', () => {
    for (const path of [
      '/..∕..∕..∕etc/passwd',
      '/..�..�..�etc/passwd',
      '/owner%2F..%2F..%2Fetc%2Fpasswd',
      '/owner%5C..%5Cetc%5Cpasswd',
      '/owner%EF%BF%BDrepo',
    ]) {
      const response = responseFor(path)
      expect(response.status, path).toBe(404)
      expect(response.headers.get('x-middleware-rewrite')).toBeNull()
    }
  })

  it('continues to serve legitimate repository names and markdown paths', () => {
    expect(passesThrough('/valid-owner/repo.name')).toBe(true)
    expect(rewrittenTo('/valid-owner/repo.name.md')).toBe(`${ORIGIN}/api/markdown/valid-owner/repo.name`)
  })

  it('serves a repository markdown path from the markdown api', () => {
    expect(rewrittenTo('/ykdojo/claude-code-tips.md')).toBe(`${ORIGIN}/api/markdown/ykdojo/claude-code-tips`)
  })

  it('serves the html page of a repository whose name itself ends in .md', () => {
    expect(passesThrough(`/${firstRepoPageEndingInMd()}`)).toBe(true)
  })

  it('serves the markdown of a .md-named repository from the doubled suffix', () => {
    expect(rewrittenTo('/sstklen/yes.md.md')).toBe(`${ORIGIN}/api/markdown/sstklen/yes.md`)
  })

  it('resolves the markdown suffix without regard to case', () => {
    expect(rewrittenTo('/YKDOJO/CLAUDE-CODE-TIPS.MD')).toBe(`${ORIGIN}/api/markdown/YKDOJO/CLAUDE-CODE-TIPS`)
    expect(passesThrough(`/${firstRepoPageEndingInMd().toUpperCase()}`)).toBe(true)
  })

  it('routes unknown markdown paths to the api so they are reported as missing there', () => {
    expect(rewrittenTo('/no-such-owner/no-such-repo.md')).toBe(`${ORIGIN}/api/markdown/no-such-owner/no-such-repo`)
  })

  it('leaves single-segment markdown documents to their own routes', () => {
    expect(passesThrough('/about.md')).toBe(true)
    expect(passesThrough('/SKILL.md')).toBe(true)
  })

  it('leaves paths without the markdown suffix alone', () => {
    expect(passesThrough('/sstklen/yes')).toBe(true)
    expect(passesThrough('/api/markdown/sstklen/yes.md')).toBe(true)
  })

  it('keeps the query string of a markdown request', () => {
    const response = responseFor('/ykdojo/claude-code-tips.md?section=plugins')

    expect(response.headers.get('x-middleware-rewrite')).toBe(`${ORIGIN}/api/markdown/ykdojo/claude-code-tips?section=plugins`)
  })

  it('negotiates the home page to its markdown representation', () => {
    const response = responseFor('/', 'text/markdown')

    expect(response.headers.get('x-middleware-rewrite')).toBe(`${ORIGIN}/index.md`)
    expect(response.headers.get('vary')).toBe('Accept')
  })

  it('negotiates static pages that already publish markdown alternates', () => {
    expect(rewrittenTo('/about', 'text/markdown')).toBe(`${ORIGIN}/about.md`)
    expect(rewrittenTo('/stats', 'text/markdown')).toBe(`${ORIGIN}/stats.md`)
  })

  it('negotiates repository detail pages through the markdown api', () => {
    expect(rewrittenTo('/ykdojo/claude-code-tips', 'text/markdown')).toBe(`${ORIGIN}/api/markdown/ykdojo/claude-code-tips`)
  })

  it('negotiates the canonical html path of a repository whose name ends in .md', () => {
    const repoPath = firstRepoPageEndingInMd()
    expect(rewrittenTo(`/${repoPath}`, 'text/markdown')).toBe(`${ORIGIN}/api/markdown/${repoPath}`)
  })

  it('uses markdown for text wildcards but keeps html for an all-types wildcard', () => {
    expect(rewrittenTo('/', 'text/*')).toBe(`${ORIGIN}/index.md`)
    expect(passesThrough('/ykdojo/claude-code-tips', '*/*')).toBe(true)
  })

  it('keeps html as the default representation', () => {
    expect(passesThrough('/', 'text/html,application/xhtml+xml')).toBe(true)
  })

  it('honors relative media type quality when html and markdown are both acceptable', () => {
    expect(passesThrough('/', 'text/markdown, text/html')).toBe(true)
    expect(passesThrough('/', 'text/html;q=1, text/markdown;q=0.5')).toBe(true)
    expect(rewrittenTo('/', 'text/html;q=0.5, text/markdown;q=1')).toBe(`${ORIGIN}/index.md`)
  })

  it('does not negotiate markdown when it is explicitly unacceptable', () => {
    expect(passesThrough('/', 'text/markdown;q=0, text/html;q=1')).toBe(true)
  })

  it('keeps searched and sorted home pages in html', () => {
    expect(passesThrough('/?q=mcp', 'text/markdown')).toBe(true)
    expect(passesThrough('/?sort=stars', 'text/markdown')).toBe(true)
  })

  it('does not misclassify browse pagination as a repository detail page', () => {
    expect(passesThrough('/browse/2', 'text/markdown')).toBe(true)
  })

  it('does not rewrite requests ending in .md under reserved roots to repository markdown', () => {
    expect(passesThrough('/api/catalog.md')).toBe(true)
    expect(passesThrough('/sitemap/0.md')).toBe(true)
    expect(passesThrough('/browse/2.md')).toBe(true)
  })
})
