import { getStatsBreadcrumbs } from '../../lib/breadcrumbs.ts'
import { BASE_URL } from '../../lib/constants.ts'
import { buildBreadcrumbList } from '../../lib/jsonLd.ts'
import { JsonLdScript } from '../common/JsonLdScript.tsx'

interface StatsStructuredDataProps {
  startDate?: string
  endDate?: string
}

export default function StatsStructuredData({ startDate, endDate }: StatsStructuredDataProps) {
  const temporalCoverage =
    startDate && endDate ? `${new Date(startDate).toISOString().split('T')[0]}/${new Date(endDate).toISOString().split('T')[0]}` : '2026'

  const structuredData = {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: 'Repository statistics | Awesome Claude Plugins',
    description: 'View statistics and trends about Claude Code plugin adoption across GitHub repositories',
    url: `${BASE_URL}/stats`,
    about: {
      '@type': 'Dataset',
      name: 'Claude Code Plugin Adoption Statistics',
      description: 'Daily statistics showing the growth of repositories adopting Claude Code plugins over time',
      variableMeasured: 'Repository Count',
      temporalCoverage,
      license: 'https://creativecommons.org/publicdomain/zero/1.0/',
      isAccessibleForFree: true,
      creator: {
        '@type': 'Organization',
        name: 'Awesome Claude Plugins Team',
        url: BASE_URL,
      },
    },
    publisher: {
      '@type': 'Organization',
      name: 'Awesome Claude Plugins Team',
      url: BASE_URL,
    },
  }

  return (
    <>
      <JsonLdScript data={structuredData} />
      <JsonLdScript data={buildBreadcrumbList(getStatsBreadcrumbs())} />
    </>
  )
}
