import { getRepoStructuredData } from '../../lib/repoStructuredData.ts'
import type { GitHubRepository } from '../../schemas/github.schema.ts'
import { JsonLdScript } from '../common/JsonLdScript.tsx'

interface RepoStructuredDataProps {
  description?: string
  repo: GitHubRepository
}

export default function RepoStructuredData({ description, repo }: RepoStructuredDataProps) {
  return (
    <>
      {getRepoStructuredData(repo, description).map((node) => (
        <JsonLdScript data={node} key={String(node['@type'])} />
      ))}
    </>
  )
}
