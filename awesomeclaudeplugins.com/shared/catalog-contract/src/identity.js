const ownerPattern = /^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const githubPathSegmentPattern = /^[A-Za-z0-9._-]+$/
const repositoryNamePattern = /^[A-Za-z0-9._-]{1,100}$/
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i

export const GITHUB_SEGMENT_PATTERN = githubPathSegmentPattern

/** @type {typeof import('./identity.d.ts').isGitHubSegment} */
export function isGitHubSegment(value) {
  return isValidGitHubPathSegment(value)
}

/** @type {typeof import('./identity.d.ts').isValidGitHubOwner} */
export function isValidGitHubOwner(value) {
  return ownerPattern.test(value)
}

/** @type {typeof import('./identity.d.ts').isValidGitHubPathSegment} */
export function isValidGitHubPathSegment(value) {
  return value !== '.' && value !== '..' && githubPathSegmentPattern.test(value)
}

/** @type {typeof import('./identity.d.ts').isValidGitHubRepositoryName} */
export function isValidGitHubRepositoryName(value) {
  return value !== '.' && value !== '..' && repositoryNamePattern.test(value)
}

/** @type {typeof import('./identity.d.ts').parseGitHubRepository} */
export function parseGitHubRepository(value) {
  const parts = value?.split('/')
  if (parts?.length !== 2 || parts[0] === undefined || parts[1] === undefined || !isValidGitHubOwner(parts[0]) || !isValidGitHubRepositoryName(parts[1])) {
    return undefined
  }
  return [parts[0], parts[1]]
}

/** @type {typeof import('./identity.d.ts').parseGitHubOwnerUrl} */
export function parseGitHubOwnerUrl(value) {
  const prefix = 'https://github.com/'
  if (!value.startsWith(prefix)) return undefined
  const owner = value.slice(prefix.length)
  return isValidGitHubPathSegment(owner) ? owner : undefined
}

/** @type {typeof import('./identity.d.ts').parseGitHubRepositoryUrl} */
export function parseGitHubRepositoryUrl(value) {
  const prefix = 'https://github.com/'
  if (!value.startsWith(prefix)) return undefined
  const parts = value.slice(prefix.length).split('/')
  if (parts.length !== 2 || parts[0] === undefined || parts[1] === undefined || !isValidGitHubPathSegment(parts[0]) || !isValidGitHubPathSegment(parts[1])) {
    return undefined
  }
  return { owner: parts[0], repo: parts[1] }
}

/** @type {typeof import('./identity.d.ts').isValidGitBranch} */
export function isValidGitBranch(branch) {
  if (branch === '@' || branch.includes('@{')) return false
  return !branch
    .split('/')
    .some(
      (part) =>
        !part ||
        part.startsWith('.') ||
        part.endsWith('.') ||
        part.endsWith('.lock') ||
        part.includes('..') ||
        /[\\~^:?*[\]\s]/u.test(part),
    )
}

/** @type {typeof import('./identity.d.ts').isValidGitSha} */
export function isValidGitSha(value) {
  return typeof value === 'string' && shaPattern.test(value)
}

/** @type {typeof import('./identity.d.ts').getGitHubOwnerUrl} */
export function getGitHubOwnerUrl(owner) {
  return `https://github.com/${encodeURIComponent(owner)}`
}

/** @type {typeof import('./identity.d.ts').getGitHubRepoUrl} */
export function getGitHubRepoUrl(owner, repoName) {
  return `${getGitHubOwnerUrl(owner)}/${encodeURIComponent(repoName)}`
}

/** @type {typeof import('./identity.d.ts').getGitHubRepoPath} */
export function getGitHubRepoPath(owner, repoName) {
  return `${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`
}

/** @param {string} value */
function replaceUnpairedSurrogates(value) {
  let result = ''
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value.charAt(index) + value.charAt(index + 1)
        index += 1
      } else {
        result += '\uFFFD'
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += '\uFFFD'
    } else {
      result += value.charAt(index)
    }
  }
  return result
}

/** Encodes each path segment while preserving GitHub's meaningful slash separators.
 * @type {typeof import('./identity.d.ts').encodeGitHubPath}
 */
export function encodeGitHubPath(value) {
  return value
    .split('/')
    .map((segment) => encodeURIComponent(replaceUnpairedSurrogates(segment)))
    .join('/')
}

/** @type {typeof import('./identity.d.ts').getGitHubBlobUrl} */
export function getGitHubBlobUrl(repoPath, ref, path) {
  return `https://github.com/${encodeGitHubPath(repoPath)}/blob/${encodeGitHubPath(ref)}/${encodeGitHubPath(path)}`
}
