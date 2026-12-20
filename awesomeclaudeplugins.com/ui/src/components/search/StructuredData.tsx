import { BASE_URL } from '../../lib/constants.ts'
import { HOME_PAGE_DESCRIPTION } from '../../lib/homePageMetadata.ts'
import { getRepoCanonicalPath } from '../../lib/repositoryIdentity.ts'
import type { Repo } from '../../schemas/repo.schema.ts'
import { JsonLdScript } from '../common/JsonLdScript.tsx'

interface StructuredDataProps {
  repos: readonly Repo[]
}

export default function StructuredData({ repos }: StructuredDataProps) {
  const structuredData = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: 'Awesome Claude Plugins',
    description: HOME_PAGE_DESCRIPTION,
    url: BASE_URL,
  }

  const itemList = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    itemListElement: repos.slice(0, 16).map((repo, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: repo.repo_name,
      ...(repo.description && { description: repo.description }),
      url: `${BASE_URL}/${getRepoCanonicalPath(repo)}`,
    })),
  }

  return (
    <>
      <JsonLdScript data={structuredData} />
      <JsonLdScript data={itemList} />
    </>
  )
}
