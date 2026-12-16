import { getGitHubRepoPath, type Repo } from '@awesome-claude-plugins/catalog-contract'

export {
  encodeGitHubPath,
  GITHUB_SEGMENT_PATTERN,
  getGitHubBlobUrl,
  getGitHubOwnerUrl,
  getGitHubRepoPath,
  getGitHubRepoUrl,
  isGitHubSegment,
} from '@awesome-claude-plugins/catalog-contract'

export function getRepoCanonicalPath(repo: Partial<Pick<Repo, 'owner' | 'repo_name'>>): string {
  return repo.owner && repo.repo_name ? getGitHubRepoPath(repo.owner, repo.repo_name) : ''
}
