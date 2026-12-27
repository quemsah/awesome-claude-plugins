import type { Metadata } from 'next'
import { BASE_URL, DEFAULT_OG_IMAGE } from '../../lib/constants.ts'
import { buildPageMetadata, SITE_NAME } from '../../lib/metadata.ts'

export const metadata: Metadata = buildPageMetadata({
  title: 'Repository statistics',
  description: 'Explore Claude Code plugin adoption statistics, repository growth trends and usage patterns across GitHub',
  openGraphTitle: `Repository statistics | ${SITE_NAME}`,
  url: `${BASE_URL}/stats`,
  markdownUrl: `${BASE_URL}/stats.md`,
  image: {
    url: DEFAULT_OG_IMAGE,
    alt: 'Awesome Claude Plugin Statistics',
    width: 1200,
    height: 630,
  },
})

export default function StatsLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}
