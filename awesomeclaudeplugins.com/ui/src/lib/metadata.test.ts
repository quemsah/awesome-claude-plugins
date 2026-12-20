import { describe, expect, it } from 'bun:test'
import { BASE_URL, DEFAULT_OG_IMAGE } from './constants.ts'
import { buildPageMetadata, SITE_LOCALE, SITE_NAME, withSiteAlternates } from './metadata.ts'

describe('withSiteAlternates', () => {
  it('keeps the catalog feed without claiming a Markdown rendition for unrelated pages', () => {
    expect(withSiteAlternates({ canonical: `${BASE_URL}/privacy` })).toEqual({
      canonical: `${BASE_URL}/privacy`,
      types: {
        'application/feed+json': `${BASE_URL}/feed.json`,
      },
    })
  })

  it('preserves a page-specific Markdown rendition alongside the catalog feed', () => {
    expect(
      withSiteAlternates({
        canonical: `${BASE_URL}/about`,
        types: { 'text/markdown': `${BASE_URL}/about.md` },
      })
    ).toEqual({
      canonical: `${BASE_URL}/about`,
      types: {
        'application/feed+json': `${BASE_URL}/feed.json`,
        'text/markdown': `${BASE_URL}/about.md`,
      },
    })
  })
})

describe('buildPageMetadata', () => {
  it('builds consistent site, Open Graph, Twitter, and alternate metadata', () => {
    expect(
      buildPageMetadata({
        title: 'About',
        description: 'About description',
        url: `${BASE_URL}/about`,
        markdownUrl: `${BASE_URL}/about.md`,
      })
    ).toEqual({
      title: 'About',
      description: 'About description',
      alternates: {
        canonical: `${BASE_URL}/about`,
        types: {
          'application/feed+json': `${BASE_URL}/feed.json`,
          'text/markdown': `${BASE_URL}/about.md`,
        },
      },
      openGraph: {
        type: 'website',
        locale: SITE_LOCALE,
        url: `${BASE_URL}/about`,
        title: 'About',
        description: 'About description',
        siteName: SITE_NAME,
        images: [{ url: DEFAULT_OG_IMAGE, width: 1200, height: 630, alt: 'About' }],
      },
      twitter: {
        card: 'summary_large_image',
        title: 'About',
        description: 'About description',
        images: [DEFAULT_OG_IMAGE],
      },
    })
  })

  it('supports absolute titles, custom images, robots, and distinct social titles', () => {
    expect(
      buildPageMetadata({
        title: 'Directory',
        description: 'Description',
        url: BASE_URL,
        canonical: `${BASE_URL}/`,
        openGraphTitle: 'Directory | Awesome Claude Plugins',
        image: { url: `${BASE_URL}/og/example`, alt: 'Directory preview' },
        robots: { index: false, follow: true },
        absoluteTitle: true,
      })
    ).toEqual({
      title: { absolute: 'Directory' },
      description: 'Description',
      robots: { index: false, follow: true },
      alternates: {
        canonical: `${BASE_URL}/`,
        types: { 'application/feed+json': `${BASE_URL}/feed.json` },
      },
      openGraph: {
        type: 'website',
        locale: SITE_LOCALE,
        url: BASE_URL,
        title: 'Directory | Awesome Claude Plugins',
        description: 'Description',
        siteName: SITE_NAME,
        images: [{ url: `${BASE_URL}/og/example`, alt: 'Directory preview' }],
      },
      twitter: {
        card: 'summary_large_image',
        title: 'Directory | Awesome Claude Plugins',
        description: 'Description',
        images: [`${BASE_URL}/og/example`],
      },
    })
  })
})
