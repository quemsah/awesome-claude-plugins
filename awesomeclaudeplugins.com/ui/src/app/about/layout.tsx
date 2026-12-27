import type { Metadata } from 'next'
import { BASE_URL, DEFAULT_OG_IMAGE } from '../../lib/constants.ts'
import { buildPageMetadata, SITE_NAME } from '../../lib/metadata.ts'

export const metadata: Metadata = buildPageMetadata({
  title: 'About',
  description:
    'A directory of Claude Code plugins and tools, inspired by the awesome list movement. Plugin data is collected from GitHub when the crawler runs.',
  openGraphTitle: `About | ${SITE_NAME}`,
  url: `${BASE_URL}/about`,
  markdownUrl: `${BASE_URL}/about.md`,
  image: {
    url: DEFAULT_OG_IMAGE,
    alt: 'Awesome Claude Plugins Directory',
    width: 1200,
    height: 630,
  },
})

export default function AboutLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}
