import type { Metadata } from 'next'
import { notFound, permanentRedirect } from 'next/navigation'
import { RepoPageClient } from '../../components/repo/RepoPageClient.tsx'
import RepoStructuredData from '../../components/repo/RepoStructuredData.tsx'
import { findCatalogRepo, getCatalogQualityForRepo } from '../../lib/catalog.ts'
import { BASE_URL } from '../../lib/constants.ts'
import { GITHUB_API_URL, GITHUB_RAW_URL } from '../../lib/github.ts'
import { buildPageMetadata } from '../../lib/metadata.ts'
import { getRepoPageMetadata } from '../../lib/repoPageMetadata.ts'
import { getRepoCanonicalPath } from '../../lib/repositoryIdentity.ts'
import { createCatalogRepositorySnapshot } from '../../lib/repositorySnapshot.ts'
import type { GitHubRepository } from '../../schemas/github.schema.ts'

type RouteParams = {
  params: Promise<{ repo: string[] }>
}

export const revalidate = 3_600

function repositoryIdentity(repo: string[]): { owner: string; repoName: string; repoPath: string } | null {
  const [owner, repoName] = repo
  if (repo.length !== 2 || !owner || !repoName) return null
  return { owner, repoName, repoPath: `${owner}/${repoName}` }
}

export async function generateMetadata({ params }: RouteParams): Promise<Metadata> {
  const { repo } = await params
  const identity = repositoryIdentity(repo)
  if (!identity) return {}

  const catalogRepo = findCatalogRepo(identity.repoPath)
  if (!(catalogRepo?.owner && catalogRepo.repo_name)) {
    return {}
  }

  const canonicalPath = getRepoCanonicalPath(catalogRepo)
  const catalogQuality = getCatalogQualityForRepo(catalogRepo)
  const { title, description } = getRepoPageMetadata(catalogRepo)

  return buildPageMetadata({
    title,
    description,
    url: `${BASE_URL}/${canonicalPath}`,
    markdownUrl: `${BASE_URL}/${canonicalPath}.md`,
    image: { url: `${BASE_URL}/og/${canonicalPath}`, alt: title, width: 1200, height: 630 },
    robots:
      catalogQuality.publicationState === 'indexable'
        ? { index: true, follow: true }
        : {
            index: false,
            follow: true,
          },
  })
}

export default async function RepoPage({ params }: RouteParams) {
  const { repo } = await params
  const identity = repositoryIdentity(repo)
  if (!identity) notFound()
  const { owner, repoName, repoPath } = identity
  const catalogRepo = findCatalogRepo(repoPath)
  if (!catalogRepo) {
    notFound()
  }

  const canonicalPath = getRepoCanonicalPath(catalogRepo)
  if (repoPath !== canonicalPath) {
    permanentRedirect(`/${canonicalPath}`)
  }

  let repository: GitHubRepository
  try {
    // No GitHub request here: the server renders catalog data and the browser refreshes it live.
    repository = createCatalogRepositorySnapshot(catalogRepo)
  } catch (error) {
    console.error('Failed to build catalog repository snapshot', {
      error: error instanceof Error ? error.message : String(error),
      repoPath,
    })
    notFound()
  }

  return (
    <>
      <RepoStructuredData description={getRepoPageMetadata(catalogRepo).description} repo={repository} />
      <RepoPageClient
        apiBaseUrl={GITHUB_API_URL}
        {...(catalogRepo.plugins === undefined ? {} : { catalogPlugins: catalogRepo.plugins })}
        {...(catalogRepo.manifest_kind === undefined ? {} : { manifestKind: catalogRepo.manifest_kind })}
        owner={owner}
        rawBaseUrl={GITHUB_RAW_URL}
        repo={repository}
        repoName={repoName}
        repoPath={repoPath}
      />
    </>
  )
}
