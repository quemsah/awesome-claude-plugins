import { getAboutBreadcrumbs } from '../../lib/breadcrumbs.ts'
import { BASE_URL } from '../../lib/constants.ts'
import { buildBreadcrumbList } from '../../lib/jsonLd.ts'
import { JsonLdScript } from '../common/JsonLdScript.tsx'

export function AboutStructuredData() {
  const aboutPage = {
    '@context': 'https://schema.org',
    '@type': 'AboutPage',
    name: 'About Awesome Claude Plugins',
    description: 'Learn about the automated discovery workflow behind the Awesome Claude Plugins catalog.',
    url: `${BASE_URL}/about`,
    about: {
      '@type': 'Organization',
      name: 'Awesome Claude Plugins Team',
      url: BASE_URL,
    },
    isPartOf: {
      '@type': 'WebSite',
      name: 'Awesome Claude Plugins',
      url: BASE_URL,
    },
  }

  return (
    <>
      <JsonLdScript data={aboutPage} />
      <JsonLdScript data={buildBreadcrumbList(getAboutBreadcrumbs())} />
    </>
  )
}
