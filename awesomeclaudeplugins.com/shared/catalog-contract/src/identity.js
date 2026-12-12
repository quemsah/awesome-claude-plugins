const ownerPattern = /^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const githubPathSegmentPattern = /^[A-Za-z0-9._-]+$/
const repositoryNamePattern = /^[A-Za-z0-9._-]{1,100}$/
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i

export const GITHUB_SEGMENT_PATTERN = githubPathSegmentPattern

/** @param {string} value */
export function isGitHubSegment(value) {
  return isValidGitHubPathSegment(value)
}

/** @param {string} value */
export function isValidGitHubOwner(value) {
  return ownerPattern.test(value)
}

/** @param {string} value */
export function isValidGitHubPathSegment(value) {
  return value !== '.' && value !== '..' && githubPathSegmentPattern.test(value)
}

/** @param {string} value */
export function isValidGitHubRepositoryName(value) {
  return value !== '.' && value !== '..' && repositoryNamePattern.test(value)
}

/** @param {string | undefined} value @returns {[string, string] | undefined} */
export function parseGitHubRepository(value) {
  const parts = value?.split('/')
  if (parts?.length !== 2 || !isValidGitHubOwner(parts[0]) || !isValidGitHubRepositoryName(parts[1])) {
    return undefined
  }
  return [parts[0], parts[1]]
}

/** @param {string} value */
export function parseGitHubOwnerUrl(value) {
  const prefix = 'https://github.com/'
  if (!value.startsWith(prefix)) return undefined
  const owner = value.slice(prefix.length)
  return isValidGitHubPathSegment(owner) ? owner : undefined
}

/** @param {string} value */
export function parseGitHubRepositoryUrl(value) {
  const prefix = 'https://github.com/'
  if (!value.startsWith(prefix)) return undefined
  const parts = value.slice(prefix.length).split('/')
  if (parts.length !== 2 || !isValidGitHubPathSegment(parts[0]) || !isValidGitHubPathSegment(parts[1])) {
    return undefined
  }
  return { owner: parts[0], repo: parts[1] }
}

/** @param {string} branch */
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

/** @param {unknown} value @returns {value is string} */
export function isValidGitSha(value) {
  return typeof value === 'string' && shaPattern.test(value)
}

/** @param {string} owner */
export function getGitHubOwnerUrl(owner) {
  return `https://github.com/${encodeURIComponent(owner)}`
}

/** @param {string} owner @param {string} repoName */
export function getGitHubRepoUrl(owner, repoName) {
  return `${getGitHubOwnerUrl(owner)}/${encodeURIComponent(repoName)}`
}

/** @param {string} owner @param {string} repoName */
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
        result += value[index] + value[index + 1]
        index += 1
      } else {
        result += '\uFFFD'
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      result += '\uFFFD'
    } else {
      result += value[index]
    }
  }
  return result
}

/** Encodes each path segment while preserving GitHub's meaningful slash separators. */
/** @param {string} value */
export function encodeGitHubPath(value) {
  return value
    .split('/')
    .map((segment) => encodeURIComponent(replaceUnpairedSurrogates(segment)))
    .join('/')
}

/** @param {string} repoPath @param {string} ref @param {string} path */
export function getGitHubBlobUrl(repoPath, ref, path) {
  return `https://github.com/${encodeGitHubPath(repoPath)}/blob/${encodeGitHubPath(ref)}/${encodeGitHubPath(path)}`
}
