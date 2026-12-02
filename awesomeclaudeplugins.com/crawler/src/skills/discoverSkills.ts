import type Database from 'better-sqlite3'
import { GitHubFatalError, type GitHubReader, GitHubTemporaryError } from '../github/client.js'
import type { SizeRange } from '../github/sizeRanges.js'
import { hasExpectedSkillManifestPath, type SkillSearchFamily, skillSearchFamilies } from '../github/skillSearchFamilies.js'
import { throwIfShutdown } from '../shutdown.js'
import { runWhileActive } from '../storage/runs.js'
import { recordSkillManifestObservation } from '../storage/skillManifestObservations.js'
import { parseSkillMarkdown, SKILL_MANIFEST_MAX_BYTES, SKILL_PARSER_VERSION } from './skillManifest.js'

export const DEFAULT_SKILL_CODE_SEARCH_REQUESTS = 40
export const DEFAULT_SKILL_MANIFESTS_PER_RUN = 100
export const DEFAULT_SKILL_MANIFEST_TEXT_BYTES = 50 * 1024 * 1024

export type SkillDiscoverySummary = {
  state: 'complete' | 'incomplete' | 'not_due'
  pagesFetched: number
  searchHits: number
  expectedPathHits: number
  uniqueCandidates: number
  manifestsChecked: number
  manifestBytesFetched: number
  validManifests: number
  invalidManifests: number
  deferredManifests: number
  warnings: string[]
}

type SkillCandidate = {
  repositoryNodeId: string
  repositoryUrl: string
  path: string
  family: SkillSearchFamily
}

type SkillSearchTask = { family: SkillSearchFamily; range: SizeRange }

function emptySummary(state: SkillDiscoverySummary['state']): SkillDiscoverySummary {
  return {
    state,
    pagesFetched: 0,
    searchHits: 0,
    expectedPathHits: 0,
    uniqueCandidates: 0,
    manifestsChecked: 0,
    manifestBytesFetched: 0,
    validManifests: 0,
    invalidManifests: 0,
    deferredManifests: 0,
    warnings: [],
  }
}

function skillDirectoryName(path: string, family: SkillSearchFamily): string {
  return path.slice(family.skillRoot.length + 1, -'/SKILL.md'.length)
}

function interleaveByFamily(candidates: Map<string, SkillCandidate[]>): SkillCandidate[] {
  const ordered: SkillCandidate[] = []
  let index = 0
  let added = true
  while (added) {
    added = false
    for (const family of skillSearchFamilies) {
      const candidate = candidates.get(family.queryFamily)?.[index]
      if (candidate) {
        ordered.push(candidate)
        added = true
      }
    }
    index++
  }
  return ordered
}

/**
 * Bounded, opt-in shadow discovery. It records parsed metadata by immutable repository commit
 * and manifest path; it does not add rows to the legacy repository catalog or publish Skills.
 */
export async function discoverSkills(
  db: Database.Database,
  reader: GitHubReader,
  runId: string,
  options: {
    enabled?: boolean
    maxSearchRequests?: number
    maxManifests?: number
    maxTextBytes?: number
    now?: () => string
    onProgress?: () => void
    signal?: AbortSignal
  } = {},
): Promise<SkillDiscoverySummary> {
  if (!options.enabled) return emptySummary('not_due')
  const getManifest = reader.getSkillManifestByNodeId
  const getManifestText = reader.getSkillManifestTextByNodeId
  if (!getManifest || !getManifestText) {
    const summary = emptySummary('incomplete')
    summary.warnings.push('manifest-reader-unavailable')
    return summary
  }

  const summary = emptySummary('complete')
  const now = options.now ?? (() => new Date().toISOString())
  const maxSearchRequests = options.maxSearchRequests ?? DEFAULT_SKILL_CODE_SEARCH_REQUESTS
  const maxManifests = options.maxManifests ?? DEFAULT_SKILL_MANIFESTS_PER_RUN
  const maxTextBytes = options.maxTextBytes ?? DEFAULT_SKILL_MANIFEST_TEXT_BYTES
  const candidates = new Map<string, SkillCandidate[]>()
  const unique = new Set<string>()
  let requestsExhausted = false
  const searchTasks: SkillSearchTask[] = skillSearchFamilies.map((family) => ({
    family,
    range: [0, SKILL_MANIFEST_MAX_BYTES],
  }))

  while (searchTasks.length > 0) {
    const task = searchTasks.shift()
    if (!task) break
    const { family, range } = task
    const query = family.buildQuery(range)
    let found = 0
    let lastTotalCount = 0
    let taskFailed = false
    for (let page = 1; page <= 10; page++) {
      throwIfShutdown(options.signal)
      if (summary.pagesFetched >= maxSearchRequests) {
        requestsExhausted = true
        summary.state = 'incomplete'
        summary.warnings.push('search-request-budget-exhausted')
        break
      }

      summary.pagesFetched++
      let result: Awaited<ReturnType<GitHubReader['searchCode']>>
      try {
        result = await reader.searchCode(query, page, { maxAttempts: 1 })
      } catch (error) {
        throwIfShutdown(options.signal)
        if (!(error instanceof GitHubFatalError || error instanceof GitHubTemporaryError)) throw error
        summary.state = 'incomplete'
        summary.warnings.push(`code-search-error:${family.queryFamily}`)
        taskFailed = true
        break
      }
      options.onProgress?.()
      summary.searchHits += result.items.length
      lastTotalCount = result.total_count
      if (result.incomplete_results) {
        summary.state = 'incomplete'
        summary.warnings.push(`incomplete-results:${family.queryFamily}`)
      }
      if (result.total_count >= 1000) {
        summary.state = 'incomplete'
        summary.warnings.push(`saturated-results:${family.queryFamily}`)
      }

      for (const item of result.items) {
        if (item.repository.private === true || !item.repository.node_id) continue
        if (!hasExpectedSkillManifestPath(item.path, family)) continue
        summary.expectedPathHits++
        const key = `${item.repository.node_id}\n${item.path}`
        if (unique.has(key)) continue
        unique.add(key)
        const group = candidates.get(family.queryFamily) ?? []
        group.push({
          repositoryNodeId: item.repository.node_id,
          repositoryUrl: item.repository.html_url,
          path: item.path,
          family,
        })
        candidates.set(family.queryFamily, group)
      }

      found += result.items.length
      if (result.items.length === 0 || found >= result.total_count) break
      if (page === 10) {
        summary.state = 'incomplete'
        summary.warnings.push(`page-limit:${family.queryFamily}`)
      }
    }
    if (requestsExhausted) break

    if (!taskFailed && lastTotalCount >= 1000) {
      const [min, max] = range
      if (min < max) {
        const middle = Math.floor((min + max) / 2)
        searchTasks.unshift({ family, range: [middle + 1, max] }, { family, range: [min, middle] })
      } else {
        summary.warnings.push(`unsplittable-saturated-range:${family.queryFamily}`)
      }
    }
    if (found < lastTotalCount && !summary.warnings.includes(`page-limit:${family.queryFamily}`)) {
      summary.state = 'incomplete'
      if (summary.pagesFetched >= maxSearchRequests) requestsExhausted = true
    }
  }

  const orderedCandidates = interleaveByFamily(candidates)
  summary.uniqueCandidates = orderedCandidates.length
  const manifests = orderedCandidates.slice(0, maxManifests)
  summary.deferredManifests += orderedCandidates.length - manifests.length
  if (summary.deferredManifests > 0) {
    summary.state = 'incomplete'
    summary.warnings.push('manifest-budget-exhausted')
  }

  for (const candidate of manifests) {
    throwIfShutdown(options.signal)
    let result: Awaited<ReturnType<NonNullable<GitHubReader['getSkillManifestByNodeId']>>>
    try {
      result = await getManifest.call(reader, candidate.repositoryNodeId, candidate.path)
    } catch (error) {
      throwIfShutdown(options.signal)
      if (!(error instanceof GitHubFatalError || error instanceof GitHubTemporaryError)) throw error
      summary.deferredManifests++
      summary.state = 'incomplete'
      summary.warnings.push(`manifest-fetch-error:${candidate.family.queryFamily}`)
      continue
    }
    options.onProgress?.()
    if (result.kind !== 'found') {
      summary.deferredManifests++
      summary.state = 'incomplete'
      summary.warnings.push(`manifest-fetch-deferred:${candidate.family.queryFamily}`)
      continue
    }

    const manifest = result.data[0]
    if (!manifest?.commit_oid) {
      summary.deferredManifests++
      summary.state = 'incomplete'
      summary.warnings.push(`manifest-revision-unavailable:${candidate.family.queryFamily}`)
      continue
    }

    let formatStatus: 'valid' | 'invalid' | 'missing' | 'binary' | 'truncated'
    let manifestOid: string | null = null
    let parsedManifest: ReturnType<typeof parseSkillMarkdown> | undefined
    let diagnostic:
      | { code: 'missing_frontmatter' | 'policy_limit' | 'parse_error' | 'format_invalid'; message: string; path?: Array<string | number> }
      | undefined
    if (!manifest.blob) {
      formatStatus = 'missing'
    } else {
      manifestOid = manifest.blob.oid
      if (manifest.blob.is_binary === true) {
        formatStatus = 'binary'
      } else if (manifest.blob.byte_size > SKILL_MANIFEST_MAX_BYTES) {
        formatStatus = 'invalid'
        diagnostic = { code: 'policy_limit', message: 'SKILL.md exceeds the 256 KiB policy limit' }
      } else {
        if (summary.manifestBytesFetched + manifest.blob.byte_size > maxTextBytes) {
          summary.deferredManifests++
          summary.state = 'incomplete'
          summary.warnings.push('manifest-byte-budget-exhausted')
          continue
        }

        let textResult: Awaited<ReturnType<NonNullable<GitHubReader['getSkillManifestTextByNodeId']>>>
        try {
          textResult = await getManifestText.call(reader, candidate.repositoryNodeId, manifest.commit_oid, candidate.path)
        } catch (error) {
          throwIfShutdown(options.signal)
          if (!(error instanceof GitHubFatalError || error instanceof GitHubTemporaryError)) throw error
          summary.deferredManifests++
          summary.state = 'incomplete'
          summary.warnings.push(`manifest-text-error:${candidate.family.queryFamily}`)
          continue
        }
        options.onProgress?.()
        const textBlob = textResult.kind === 'found' ? textResult.data[0]?.blob : null
        if (!textBlob || textBlob.oid !== manifest.blob.oid || textBlob.byte_size !== manifest.blob.byte_size) {
          summary.deferredManifests++
          summary.state = 'incomplete'
          summary.warnings.push(`manifest-text-mismatch:${candidate.family.queryFamily}`)
          continue
        }
        if (textBlob.text !== null) summary.manifestBytesFetched += Buffer.byteLength(textBlob.text, 'utf8')
        if (textBlob.is_binary === true) {
          formatStatus = 'binary'
        } else if (textBlob.is_truncated || textBlob.text === null) {
          formatStatus = 'truncated'
        } else {
          parsedManifest = parseSkillMarkdown(textBlob.text)
          formatStatus = parsedManifest.ok ? 'valid' : 'invalid'
          if (parsedManifest.ok && parsedManifest.manifest.name !== skillDirectoryName(candidate.path, candidate.family)) {
            parsedManifest = {
              ok: false,
              parserVersion: parsedManifest.parserVersion,
              diagnostic: {
                code: 'format_invalid',
                message: 'Skill name must match its parent directory',
                path: ['name'],
              },
            }
            formatStatus = 'invalid'
          }
        }
      }
    }

    const observationAt = now()
    runWhileActive(db, runId, () =>
      recordSkillManifestObservation(db, {
        repositoryNodeId: manifest.repository_node_id,
        repositoryUrl: manifest.repository_url || candidate.repositoryUrl,
        manifestPath: candidate.path,
        discoveryFamily: candidate.family.queryFamily,
        commitOid: manifest.commit_oid as string,
        manifestOid,
        parserVersion: SKILL_PARSER_VERSION,
        formatStatus,
        ...(parsedManifest?.ok ? { manifest: parsedManifest.manifest } : {}),
        ...(parsedManifest && !parsedManifest.ok ? { diagnostic: parsedManifest.diagnostic } : diagnostic ? { diagnostic } : {}),
        observedAt: observationAt,
        runId,
      }),
    )
    summary.manifestsChecked++
    if (formatStatus === 'valid') summary.validManifests++
    else if (formatStatus === 'invalid') summary.invalidManifests++
  }

  if (requestsExhausted && summary.state === 'complete') summary.state = 'incomplete'
  summary.warnings = [...new Set(summary.warnings)]
  return summary
}
