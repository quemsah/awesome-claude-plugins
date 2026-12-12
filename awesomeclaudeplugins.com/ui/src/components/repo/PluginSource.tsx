import type { PluginSource as PluginSourceType } from '../../app/types/plugin.type.ts'
import { encodeGitHubPath, getGitHubBlobUrl } from '../../lib/repositoryIdentity.ts'

const GIT_SUFFIX_PATTERN = /\.git$/i
const TRAILING_SLASH_PATTERN = /\/+$/
const GITHUB_REPO_PATH_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/
const SAFE_SOURCE_PATH_PATTERN = /^(?!.*\.\.)(?!.*[\r\n]).+$/
const RESERVED_SOURCE_TYPES = new Set(['github', 'url', 'git-subdir', 'npm'])

type RepositoryPathKind = 'blob' | 'tree'

/**
 * Convert a git clone URL to a browser URL. For other Git hosts, link to the
 * repository rather than guessing a GitHub-specific route that may return 404.
 */
function getRepositoryPathUrl(sourceUrl: string, ref: string, path: string, kind: RepositoryPathKind): string | null {
  const fullUrl = GITHUB_REPO_PATH_PATTERN.test(sourceUrl) ? `https://github.com/${sourceUrl}` : sourceUrl
  try {
    const url = new URL(fullUrl)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null

    const baseUrl = `${url.origin}${url.pathname.replace(TRAILING_SLASH_PATTERN, '').replace(GIT_SUFFIX_PATTERN, '')}`
    const segments = `${encodeGitHubPath(ref)}/${encodeGitHubPath(path)}`
    const hostname = url.hostname.toLowerCase()

    if (hostname === 'github.com' || hostname === 'www.github.com') {
      return `${baseUrl}/${kind}/${segments}`
    }
    return baseUrl
  } catch {
    return null
  }
}

interface PluginSourceProps {
  source?: string | PluginSourceType
  repoPath: string
  defaultBranch?: string
}

type SourceLink = { sourceUrl: string | null; ariaLabel: string }

function resolveStringSource(source: string, repoPath: string, defaultBranch: string | undefined): SourceLink {
  const ariaLabel = `Open source file ${source} in a new tab`
  if (source === '.' || source === './') {
    // A root plugin points to the repository, not a fictitious /blob/{branch}/./ file.
    return { sourceUrl: `https://github.com/${encodeGitHubPath(repoPath)}`, ariaLabel: `Open source repository ${repoPath} in a new tab` }
  }
  if (source.startsWith('github:')) {
    const sourceRepo = source.slice('github:'.length)
    return { sourceUrl: GITHUB_REPO_PATH_PATTERN.test(sourceRepo) ? `https://github.com/${sourceRepo}` : null, ariaLabel }
  }
  const sourceUrl = SAFE_SOURCE_PATH_PATTERN.test(source) && defaultBranch ? getGitHubBlobUrl(repoPath, defaultBranch, source) : null
  return { sourceUrl, ariaLabel }
}

function normalizeSourceUrl(url: string): string {
  return GITHUB_REPO_PATH_PATTERN.test(url) ? `https://github.com/${url}` : url
}

function resolveLegacySource(source: PluginSourceType, branch: string): string | null {
  const sourceType = source.source
  // Legacy marketplace manifests used a file path as the "source" discriminator.
  // Continue rendering those links without treating supported type names as paths.
  if (!sourceType || RESERVED_SOURCE_TYPES.has(sourceType) || !SAFE_SOURCE_PATH_PATTERN.test(sourceType)) return null
  if (source.url && source.path) return getRepositoryPathUrl(source.url, branch, source.path, 'blob')
  if (source.url) return normalizeSourceUrl(source.url)
  if (source.repo && GITHUB_REPO_PATH_PATTERN.test(source.repo)) return getGitHubBlobUrl(source.repo, branch, source.path ?? sourceType)
  return null
}

function resolveObjectSource(source: PluginSourceType, sourcePath: string): SourceLink {
  // A pinned SHA is what gets installed, even when the manifest also names a moving branch/ref.
  const sourceRef = source.sha ?? source.commit ?? source.ref ?? source.branch
  const branch = sourceRef ?? 'HEAD'
  if (source.source === 'github' && source.repo && GITHUB_REPO_PATH_PATTERN.test(source.repo)) {
    return {
      sourceUrl: `https://github.com/${source.repo}${sourceRef ? `/tree/${encodeGitHubPath(sourceRef)}` : ''}`,
      ariaLabel: `Open source repository ${source.repo} in a new tab`,
    }
  }
  if (source.source === 'url' && source.url) {
    const sourceUrl = normalizeSourceUrl(source.url)
    return { sourceUrl, ariaLabel: `Open source URL ${sourceUrl} in a new tab` }
  }
  if (source.source === 'git-subdir' && source.url && source.path) {
    return {
      sourceUrl: getRepositoryPathUrl(source.url, branch, source.path, 'tree'),
      ariaLabel: `Open source directory ${source.path} in a new tab`,
    }
  }
  return { sourceUrl: resolveLegacySource(source, branch), ariaLabel: `Open source file ${sourcePath} in a new tab` }
}

export function PluginSource({ source, repoPath, defaultBranch }: PluginSourceProps) {
  if (!source) return null

  const sourcePath =
    typeof source === 'string'
      ? source
      : (source.path ?? (source.source === 'github' ? source.repo : undefined) ?? source.url ?? source.source)
  const { sourceUrl, ariaLabel } =
    typeof source === 'string' ? resolveStringSource(source, repoPath, defaultBranch) : resolveObjectSource(source, sourcePath)

  if (!sourceUrl) return null

  return (
    <div>
      <dt className="mb-0.5 text-sm font-medium">Source</dt>
      <dd className="text-muted-foreground text-sm break-all">
        <a
          aria-label={ariaLabel}
          className="hover:text-primary group-hover:text-primary underline-offset-4 transition-colors hover:underline"
          href={sourceUrl}
          rel="noopener noreferrer"
          target="_blank"
        >
          {sourcePath}
        </a>
      </dd>
    </div>
  )
}
