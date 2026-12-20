import { GITHUB_REPO_PATH_PATTERN } from '@awesome-claude-plugins/catalog-contract'
import type { PluginSource } from '../app/types/plugin.type.ts'
import { encodeGitHubPath, getGitHubBlobUrl } from './repositoryIdentity.ts'

const GIT_SUFFIX_PATTERN = /\.git$/i
const PARENT_DIR_PATTERN = /(?:^|\/)\.\.(?:\/|$)/
const NEWLINE_PATTERN = /[\r\n]/
const LEADING_RELATIVE_PATTERN = /^(?:\.\/)+/
const TRAILING_SLASHES_PATTERN = /\/+$/
const EXACT_DOT_PATTERN = /^\.$/
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:/i
const GITHUB_SHORTHAND_PREFIX = 'github:'
const DOT_SEGMENT_PATTERN = /(?:^|\/)\.{1,2}(?:\/|$|[?#])/
const GITHUB_HOSTNAMES = new Set(['github.com', 'www.github.com'])
const RESERVED_SOURCE_TYPES = new Set(['github', 'url', 'git-subdir', 'npm'])

/** Avoid empty and dot-only GitHub path segments. */
function isValidPathSegment(segment?: string): boolean {
  return Boolean(segment && segment !== '.' && segment !== '..')
}

/** Parse an owner/repository identity without accepting GitHub URL path escapes. */
function normalizeGitHubRepository(value: string): string | null {
  if (!GITHUB_REPO_PATH_PATTERN.test(value)) return null
  const [owner, repo] = value.split('/')
  if (!(owner && repo)) return null
  const repoName = repo.replace(GIT_SUFFIX_PATTERN, '')
  if (!(isValidPathSegment(owner) && isValidPathSegment(repoName))) {
    return null
  }
  return `${owner}/${repoName}`
}

function parseGitHubRepositoryUrl(value: string): string | null {
  if (DOT_SEGMENT_PATTERN.test(value)) return null

  try {
    const url = new URL(value)
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      !GITHUB_HOSTNAMES.has(url.hostname.toLowerCase()) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return null
    }

    const [owner, repo, ...rest] = url.pathname.split('/').filter(Boolean)
    if (!(owner && repo) || rest.length > 0) return null
    return normalizeGitHubRepository(`${owner}/${repo}`)
  } catch {
    return null
  }
}

/** Normalize `github:owner/repo` shorthand while leaving other strings unclaimed. */
function parseGitHubShorthand(source: string): string | null | undefined {
  if (!source.startsWith(GITHUB_SHORTHAND_PREFIX)) return undefined
  return getGitHubRepository(source.slice(GITHUB_SHORTHAND_PREFIX.length))
}

/** Accept a GitHub repository identity or canonical GitHub HTTP(S) URL. */
export function getGitHubRepository(value?: string): string | null {
  if (!value) return null
  const repository = normalizeGitHubRepository(value.replace(TRAILING_SLASHES_PATTERN, ''))
  if (repository) return repository
  return parseGitHubRepositoryUrl(value)
}

/** Normalize a relative repository path while rejecting traversal and ambiguous segments. */
function normalizeRelativePath(path: string): string | null {
  if (path.startsWith('/') || path.includes('\\') || PARENT_DIR_PATTERN.test(path) || NEWLINE_PATTERN.test(path)) {
    return null
  }
  const normalized = path.replace(LEADING_RELATIVE_PATTERN, '').replace(TRAILING_SLASHES_PATTERN, '').replace(EXACT_DOT_PATTERN, '')
  // Empty segments and interior dots produce ambiguous GitHub file paths.
  // biome-ignore lint/complexity/useOptionalChain: empty string must not be split into ['']
  if (normalized && normalized.split('/').some((segment) => !isValidPathSegment(segment))) return null
  return normalized
}

/** Resolve a component path beneath its declared plugin root. */
function joinPluginPath(root: string, file: string): string | null {
  const normalizedRoot = normalizeRelativePath(root)
  const normalizedFile = normalizeRelativePath(file)
  if (normalizedRoot === null || !normalizedFile) return null
  return normalizedRoot ? `${normalizedRoot}/${normalizedFile}` : normalizedFile
}

interface PluginSourceTarget {
  repo: string | null
  ref?: string
  pluginRoot: string
}

function getPluginSourceRef(source: Pick<PluginSource, 'sha' | 'ref' | 'branch' | 'commit'>): string | undefined {
  return source.sha ?? source.commit ?? source.ref ?? source.branch
}

/** URL parsers normalize dot segments; they must not be used as GitHub refs. */
function hasDotRefSegment(ref: string): boolean {
  return ref.split('/').some((segment) => segment === '.' || segment === '..')
}

/** Prefer immutable source commits over moving branches and refs. */
function resolvePluginRef(source: Pick<PluginSource, 'sha' | 'ref' | 'branch' | 'commit'>): string {
  return getPluginSourceRef(source) ?? 'HEAD'
}

/** Interpret marketplace-local roots and shorthand GitHub sources. */
function resolveStringSource(source: string, marketplaceRepo: string, marketplaceDefaultBranch?: string): PluginSourceTarget | null {
  const shorthandRepository = parseGitHubShorthand(source)
  if (shorthandRepository !== undefined) {
    return {
      repo: shorthandRepository,
      ref: 'HEAD',
      pluginRoot: '',
    }
  }

  if (source === '.' || source.startsWith('./') || (source.length > 0 && !SCHEME_PATTERN.test(source))) {
    return {
      repo: marketplaceRepo,
      ...(marketplaceDefaultBranch === undefined ? {} : { ref: marketplaceDefaultBranch }),
      pluginRoot: source,
    }
  }

  return null
}

/** Resolve supported structured plugin source declarations. */
function resolveObjectSource(source: PluginSource): PluginSourceTarget | null {
  if (source.source === 'github') {
    return {
      repo: getGitHubRepository(source.repo ?? source.url),
      ref: resolvePluginRef(source),
      pluginRoot: source.path ?? '',
    }
  }

  if (source.source === 'git-subdir') {
    if (!source.path) return null
    return {
      repo: getGitHubRepository(source.url ?? source.repo),
      ref: resolvePluginRef(source),
      pluginRoot: source.path,
    }
  }

  return null
}

/** Select a trusted GitHub repository, ref, and plugin root for a component. */
function resolvePluginSourceTarget(
  source: string | PluginSource | undefined,
  marketplaceRepo: string,
  marketplaceDefaultBranch?: string
): PluginSourceTarget | null {
  if (typeof source === 'string') {
    return resolveStringSource(source, marketplaceRepo, marketplaceDefaultBranch)
  }

  if (source && typeof source === 'object') {
    return resolveObjectSource(source)
  }

  return null
}

/** Build a GitHub file link only when the source, ref and component path are trustworthy. */
export function getPluginComponentFileUrl(
  source: string | PluginSource | undefined,
  marketplaceRepo: string,
  marketplaceDefaultBranch: string | undefined,
  file: string
): string | null {
  const target = resolvePluginSourceTarget(source, marketplaceRepo, marketplaceDefaultBranch)
  if (!(target?.repo && target.ref) || hasDotRefSegment(target.ref)) return null

  const path = joinPluginPath(target.pluginRoot, file)
  if (!path) return null

  return getGitHubBlobUrl(target.repo, target.ref, path)
}

type RepositoryPathKind = 'blob' | 'tree'

function getGitHubRepositoryUrl(repository: string): string {
  return `https://github.com/${encodeGitHubPath(repository)}`
}

function resolveSourceUrl(value: string): string | null {
  const repository = getGitHubRepository(value)
  if (repository) return getGitHubRepositoryUrl(repository)
  if (DOT_SEGMENT_PATTERN.test(value)) return null

  try {
    const url = new URL(value)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null
    return value
  } catch {
    return null
  }
}

function getRepositoryPathUrl(sourceUrl: string, ref: string, path: string, kind: RepositoryPathKind): string | null {
  const filePath = normalizeRelativePath(path)
  if (filePath === null || (!filePath && kind === 'blob')) return null

  const repository = getGitHubRepository(sourceUrl)
  if (repository) {
    if (hasDotRefSegment(ref)) return null
    const suffix = filePath ? `/${encodeGitHubPath(filePath)}` : ''
    return `${getGitHubRepositoryUrl(repository)}/${kind}/${encodeGitHubPath(ref)}${suffix}`
  }

  if (DOT_SEGMENT_PATTERN.test(sourceUrl)) return null
  try {
    const url = new URL(sourceUrl)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || GITHUB_HOSTNAMES.has(url.hostname.toLowerCase())) {
      return null
    }
    return `${url.origin}${url.pathname.replace(TRAILING_SLASHES_PATTERN, '').replace(GIT_SUFFIX_PATTERN, '')}`
  } catch {
    return null
  }
}

export interface PluginSourceLink {
  ariaLabel: string
  displayText: string
  href: string
}

function getStringPluginSourceLink(source: string, repoPath: string, defaultBranch: string | undefined): PluginSourceLink | null {
  const shorthandRepository = parseGitHubShorthand(source)
  if (shorthandRepository !== undefined) {
    if (!shorthandRepository) return null
    return {
      href: getGitHubRepositoryUrl(shorthandRepository),
      displayText: source,
      ariaLabel: `Open source file ${source} in a new tab`,
    }
  }

  if (SCHEME_PATTERN.test(source)) return null

  const normalizedPath = normalizeRelativePath(source)
  if (normalizedPath === null) return null

  if (!normalizedPath) {
    return {
      href: `https://github.com/${encodeGitHubPath(repoPath)}`,
      displayText: source,
      ariaLabel: `Open source repository ${repoPath} in a new tab`,
    }
  }

  if (!defaultBranch || hasDotRefSegment(defaultBranch)) return null
  return {
    href: getGitHubBlobUrl(repoPath, defaultBranch, normalizedPath),
    displayText: source,
    ariaLabel: `Open source file ${source} in a new tab`,
  }
}

function getObjectPluginSourceLink(source: PluginSource): PluginSourceLink | null {
  const sourceType = source.source
  const displayText = source.path ?? (source.source === 'github' ? source.repo : undefined) ?? source.url ?? source.source
  const ref = getPluginSourceRef(source)
  const branch = ref ?? 'HEAD'

  if (sourceType === 'github') {
    const repository = getGitHubRepository(source.repo ?? source.url)
    if (!repository) return null
    return {
      href: `${getGitHubRepositoryUrl(repository)}${ref && !hasDotRefSegment(ref) ? `/tree/${encodeGitHubPath(ref)}` : ''}`,
      displayText,
      ariaLabel: `Open source repository ${repository} in a new tab`,
    }
  }

  if (sourceType === 'url' && source.url) {
    const href = resolveSourceUrl(source.url)
    if (!href) return null
    return { href, displayText, ariaLabel: `Open source URL ${href} in a new tab` }
  }

  if (sourceType === 'git-subdir' && source.url && source.path) {
    const href = getRepositoryPathUrl(source.url, branch, source.path, 'tree')
    if (!href) return null
    return { href, displayText, ariaLabel: `Open source directory ${source.path} in a new tab` }
  }

  if (sourceType && !RESERVED_SOURCE_TYPES.has(sourceType) && normalizeRelativePath(sourceType) !== null) {
    if (source.url && source.path) {
      const href = getRepositoryPathUrl(source.url, branch, source.path, 'blob')
      return href ? { href, displayText, ariaLabel: `Open source file ${source.path} in a new tab` } : null
    }
    if (source.url) {
      const href = resolveSourceUrl(source.url)
      return href ? { href, displayText, ariaLabel: `Open source file ${displayText} in a new tab` } : null
    }
    if (source.repo) {
      const repository = getGitHubRepository(source.repo)
      const filePath = normalizeRelativePath(source.path ?? sourceType)
      if (!(repository && filePath) || hasDotRefSegment(branch)) return null
      return {
        href: getGitHubBlobUrl(repository, branch, filePath),
        displayText,
        ariaLabel: `Open source file ${displayText} in a new tab`,
      }
    }
  }

  return null
}

/** Resolve the link, visible label, and accessible name for a plugin source reference. */
export function getPluginSourceLink(
  source: string | PluginSource | undefined,
  repoPath: string,
  defaultBranch: string | undefined
): PluginSourceLink | null {
  if (!source) return null
  if (typeof source === 'string') {
    return getStringPluginSourceLink(source, repoPath, defaultBranch)
  }
  return getObjectPluginSourceLink(source)
}
