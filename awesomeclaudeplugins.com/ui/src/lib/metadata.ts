import type { Metadata } from 'next'
import { BASE_URL, DEFAULT_OG_IMAGE } from './constants.ts'

export const SITE_NAME = 'Awesome Claude Plugins'
export const SITE_LOCALE = 'en_US'

type Alternates = NonNullable<Metadata['alternates']>

export function withSiteAlternates(alternates: Alternates): Alternates {
  return {
    ...alternates,
    types: {
      'application/feed+json': `${BASE_URL}/feed.json`,
      // Markdown alternates must point to an actual rendition of this route.
      ...alternates.types,
    },
  }
}

export interface PageMetadataImage {
  url: string
  alt: string
  width?: number
  height?: number
}

export interface PageMetadataOptions {
  title: string
  description: string
  url: string
  canonical?: string
  markdownUrl?: string
  openGraphTitle?: string
  image?: PageMetadataImage
  robots?: Metadata['robots']
  /** Keep the page title out of the layout's title template. */
  absoluteTitle?: boolean
}

const DEFAULT_IMAGE: Omit<PageMetadataImage, 'alt'> = {
  url: DEFAULT_OG_IMAGE,
  width: 1200,
  height: 630,
}

/** Build consistent page, Open Graph, Twitter, and alternate-link metadata for a route. */
export function buildPageMetadata({
  title,
  description,
  url,
  canonical = url,
  markdownUrl,
  openGraphTitle = title,
  image,
  robots,
  absoluteTitle = false,
}: PageMetadataOptions): Metadata {
  const imageMetadata = image ?? { ...DEFAULT_IMAGE, alt: title }

  return {
    title: absoluteTitle ? { absolute: title } : title,
    description,
    ...(robots === undefined ? {} : { robots }),
    alternates: withSiteAlternates({
      canonical,
      ...(markdownUrl === undefined ? {} : { types: { 'text/markdown': markdownUrl } }),
    }),
    openGraph: {
      type: 'website',
      locale: SITE_LOCALE,
      url,
      title: openGraphTitle,
      description,
      siteName: SITE_NAME,
      images: [imageMetadata],
    },
    twitter: {
      card: 'summary_large_image',
      title: openGraphTitle,
      description,
      images: [imageMetadata.url],
    },
  }
}
