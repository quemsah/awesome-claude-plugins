import type Database from 'better-sqlite3'
import { GitHubFatalError, type GitHubReader, GitHubTemporaryError } from '../github/client.js'
import type { SizeRange } from '../github/sizeRanges.js'
import { hasExpectedSkillManifestPath, type SkillSearchFamily, skillSearchFamilies } from '../github/skillSearchFamilies.js'
import { throwIfShutdown } from '../shutdown.js'
import { getSetting, runWhileActive, setSetting } from '../storage/runs.js'
import { recordSkillManifestObservation } from '../storage/skillManifestObservations.js'
import { parseSkillMarkdown, SKILL_MANIFEST_MAX_BYTES, SKILL_PARSER_VERSION } from './skillManifest.js'

import { SKILL_DISCOVERY_DEFAULTS, type SkillDiscoveryLimits } from './limits.js'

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

type SkillSearchTask = { range: SizeRange; page: number }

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

function interleaveByFamily(candidates: Map<string, SkillCandidate[]>, families: readonly SkillSearchFamily[]): SkillCandidate[] {
  const ordered: SkillCandidate[] = []
  let index = 0
  let added = true
  while (added) {
    added = false
    for (const family of families) {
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
  options: Partial<SkillDiscoveryLimits> & {
    enabled?: boolean
    now?: () => string
    onProgress?: () => void
    signal?: AbortSignal
  } = {},
): Promise<SkillDiscoverySummary> {
  if (!options.enabled) return emptySummary('not_due')
  const timeoutMs = options.timeoutMs ?? SKILL_DISCOVERY_DEFAULTS.timeoutMs
  const deadline = AbortSignal.timeout(timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
  const searchDeadline = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs / 2)))
  const searchReader = reader.forSkillDiscovery?.(AbortSignal.any([signal, searchDeadline])) ?? reader
  reader = reader.forSkillDiscovery?.(signal) ?? reader
  const getManifest = reader.getSkillManifestByNodeId
  const getManifestText = reader.getSkillManifestTextByNodeId
  if (!getManifest || !getManifestText) {
    const summary = emptySummary('incomplete')
    summary.warnings.push('manifest-reader-unavailable')
    return summary
  }

  const summary = emptySummary('complete')
  const now = options.now ?? (() => new Date().toISOString())
  const maxSearchRequests = options.maxSearchRequests ?? SKILL_DISCOVERY_DEFAULTS.maxSearchRequests
  const maxManifests = options.maxManifests ?? SKILL_DISCOVERY_DEFAULTS.maxManifests
  const maxTextBytes = options.maxTextBytes ?? SKILL_DISCOVERY_DEFAULTS.maxTextBytes
  const cursors = new Map<string, SkillSearchTask[]>()
  const readCursor = db.prepare('SELECT tasks_json FROM skill_discovery_cursors WHERE discovery_family = ?')
  const writeCursor = db.prepare(
    'INSERT INTO skill_discovery_cursors(discovery_family, tasks_json) VALUES (?, ?) ON CONFLICT(discovery_family) DO UPDATE SET tasks_json = excluded.tasks_json',
  )
  const addCandidate = db.prepare(`
    INSERT INTO skill_discovery_candidates(repository_node_id, repository_url, manifest_path, discovery_family)
    VALUES (?, ?, ?, ?) ON CONFLICT(repository_node_id, manifest_path) DO UPDATE SET repository_url = excluded.repository_url
  `)
  const attempted = db.prepare(
    'UPDATE skill_discovery_candidates SET last_attempt_at = ? WHERE repository_node_id = ? AND manifest_path = ?',
  )
  const privateRepositories = new Set<string>()
  const purgePrivate = (id: string) => {
    privateRepositories.add(id)
    db.prepare('DELETE FROM skill_manifest_observations WHERE repository_node_id = ?').run(id)
    db.prepare('DELETE FROM skill_discovery_candidates WHERE repository_node_id = ?').run(id)
  }
  const expired = () => {
    throwIfShutdown(options.signal)
    if (!deadline.aborted) return false
    summary.state = 'incomplete'
    summary.warnings.push('time-budget-exhausted')
    return true
  }
  const searchExpired = () => {
    if (expired()) return true
    if (!searchDeadline.aborted) return false
    summary.state = 'incomplete'
    summary.warnings.push('search-time-budget-exhausted')
    return true
  }
  const lastFamily = getSetting(db, 'skill_discovery_last_search_family')
  const firstFamily = (skillSearchFamilies.findIndex((family) => family.queryFamily === lastFamily) + 1) % skillSearchFamilies.length
  const families = [...skillSearchFamilies.slice(firstFamily), ...skillSearchFamilies.slice(0, firstFamily)]
  for (const family of families) {
    const saved = readCursor.get(family.queryFamily) as { tasks_json: string } | undefined
    const tasks = saved ? (JSON.parse(saved.tasks_json) as SkillSearchTask[]) : []
    cursors.set(family.queryFamily, tasks.length ? tasks : [{ range: [0, SKILL_MANIFEST_MAX_BYTES], page: 1 }])
  }

  // Fetch one page per family per round. Persist both candidates and the next page
  // atomically; a failed page remains queued for the next run.
  const failedFamilies = new Set<string>()
  while (summary.pagesFetched < maxSearchRequests && !searchExpired()) {
    let worked = false
    for (const family of families) {
      if (summary.pagesFetched >= maxSearchRequests || searchExpired()) break
      const tasks = cursors.get(family.queryFamily)
      const task = tasks?.[0]
      if (!tasks || !task || failedFamilies.has(family.queryFamily)) continue
      worked = true
      summary.pagesFetched++
      runWhileActive(db, runId, () => setSetting(db, 'skill_discovery_last_search_family', family.queryFamily))
      let result: Awaited<ReturnType<GitHubReader['searchCode']>>
      try {
        result = await searchReader.searchCode(family.buildQuery(task.range), task.page, { maxAttempts: 1 })
      } catch (error) {
        if (searchExpired()) break
        if (!(error instanceof GitHubFatalError || error instanceof GitHubTemporaryError)) throw error
        summary.state = 'incomplete'
        summary.warnings.push(`code-search-error:${family.queryFamily}`)
        failedFamilies.add(family.queryFamily)
        continue
      }
      options.onProgress?.()
      summary.searchHits += result.items.length
      const [min, max] = task.range
      const next = tasks.slice(1)
      if (result.incomplete_results) {
        summary.state = 'incomplete'
        summary.warnings.push(`incomplete-results:${family.queryFamily}`)
        // Retry this page on a subsequent run rather than silently skipping it.
        next.unshift(task)
        failedFamilies.add(family.queryFamily)
      } else if (result.total_count >= 1000 && min < max) {
        summary.state = 'incomplete'
        summary.warnings.push(`saturated-results:${family.queryFamily}`)
        const middle = Math.floor((min + max) / 2)
        next.push({ range: [min, middle], page: 1 }, { range: [middle + 1, max], page: 1 })
      } else if (task.page * 100 < result.total_count && task.page < 10) {
        if (result.items.length < 100) {
          summary.state = 'incomplete'
          summary.warnings.push(`short-page:${family.queryFamily}`)
          next.unshift(task)
          failedFamilies.add(family.queryFamily)
        } else {
          next.push({ range: task.range, page: task.page + 1 })
        }
      } else if (result.total_count >= 1000) {
        summary.state = 'incomplete'
        summary.warnings.push(`unsplittable-saturated-range:${family.queryFamily}`)
      }
      runWhileActive(db, runId, () => {
        for (const item of result.items) {
          if (!item.repository.node_id) continue
          if (item.repository.private === true) {
            purgePrivate(item.repository.node_id)
            continue
          }
          if (privateRepositories.has(item.repository.node_id) || !hasExpectedSkillManifestPath(item.path, family)) continue
          summary.expectedPathHits++
          addCandidate.run(item.repository.node_id, item.repository.html_url, item.path, family.queryFamily)
        }
        writeCursor.run(family.queryFamily, JSON.stringify(next))
      })
      cursors.set(family.queryFamily, next)
    }
    if (!worked) break
  }
  if ([...cursors.values()].some((tasks) => tasks.length > 0)) {
    summary.state = 'incomplete'
    if (summary.pagesFetched >= maxSearchRequests) summary.warnings.push('search-request-budget-exhausted')
  }

  const candidates = new Map<string, SkillCandidate[]>()
  const select = db.prepare(`
    SELECT repository_node_id AS repositoryNodeId, repository_url AS repositoryUrl, manifest_path AS path
    FROM skill_discovery_candidates WHERE discovery_family = ?
    ORDER BY last_attempt_at IS NOT NULL, last_attempt_at, rowid LIMIT ?
  `)
  for (const family of skillSearchFamilies) {
    const rows = select.all(family.queryFamily, maxManifests) as Omit<SkillCandidate, 'family'>[]
    candidates.set(
      family.queryFamily,
      rows.map((row) => ({ ...row, family })),
    )
  }
  const lastManifestFamily = getSetting(db, 'skill_discovery_last_manifest_family')
  const firstManifestFamily =
    (skillSearchFamilies.findIndex((family) => family.queryFamily === lastManifestFamily) + 1) % skillSearchFamilies.length
  const manifestFamilies = [...skillSearchFamilies.slice(firstManifestFamily), ...skillSearchFamilies.slice(0, firstManifestFamily)]
  const orderedCandidates = interleaveByFamily(candidates, manifestFamilies)
  summary.uniqueCandidates = (db.prepare('SELECT COUNT(*) AS count FROM skill_discovery_candidates').get() as { count: number }).count
  const manifests = orderedCandidates.slice(0, maxManifests)
  summary.deferredManifests = summary.uniqueCandidates - manifests.length
  if (summary.deferredManifests > 0) {
    summary.state = 'incomplete'
    summary.warnings.push('manifest-budget-exhausted')
  }

  for (const [index, candidate] of manifests.entries()) {
    if (expired()) {
      summary.deferredManifests += manifests.length - index
      break
    }
    if (privateRepositories.has(candidate.repositoryNodeId)) continue
    // Rotate unsuccessful candidates as well; they remain eligible for retry.
    runWhileActive(db, runId, () => {
      attempted.run(now(), candidate.repositoryNodeId, candidate.path)
      setSetting(db, 'skill_discovery_last_manifest_family', candidate.family.queryFamily)
    })
    let result: Awaited<ReturnType<NonNullable<GitHubReader['getSkillManifestByNodeId']>>>
    try {
      result = await getManifest.call(reader, candidate.repositoryNodeId, candidate.path)
    } catch (error) {
      if (expired()) {
        summary.deferredManifests += manifests.length - index
        break
      }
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
    if (manifest?.is_private === true) {
      runWhileActive(db, runId, () => purgePrivate(candidate.repositoryNodeId))
      continue
    }
    if (!manifest?.commit_oid || manifest.is_private !== false || manifest.repository_node_id !== candidate.repositoryNodeId) {
      summary.deferredManifests++
      summary.state = 'incomplete'
      summary.warnings.push(`manifest-revision-unavailable:${candidate.family.queryFamily}`)
      continue
    }

    const cached =
      manifest.blob &&
      (db
        .prepare(`
      SELECT format_status FROM skill_manifest_observations
      WHERE repository_node_id = ? AND manifest_path = ? AND commit_oid = ? AND manifest_oid = ?
        AND parser_version = ? AND format_status IN ('valid', 'invalid', 'binary')
    `)
        .get(candidate.repositoryNodeId, candidate.path, manifest.commit_oid, manifest.blob.oid, SKILL_PARSER_VERSION) as
        | { format_status: 'valid' | 'invalid' | 'binary' }
        | undefined)
    if (cached) {
      runWhileActive(db, runId, () =>
        db
          .prepare(`
        UPDATE skill_manifest_observations SET repository_url = ?, last_seen_at = ?, last_seen_run_id = ?
        WHERE repository_node_id = ? AND manifest_path = ? AND commit_oid = ?
      `)
          .run(manifest.repository_url, now(), runId, candidate.repositoryNodeId, candidate.path, manifest.commit_oid),
      )
      summary.manifestsChecked++
      if (cached.format_status === 'valid') summary.validManifests++
      if (cached.format_status === 'invalid') summary.invalidManifests++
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
          if (expired()) {
            summary.deferredManifests += manifests.length - index
            break
          }
          if (!(error instanceof GitHubFatalError || error instanceof GitHubTemporaryError)) throw error
          summary.deferredManifests++
          summary.state = 'incomplete'
          summary.warnings.push(`manifest-text-error:${candidate.family.queryFamily}`)
          continue
        }
        options.onProgress?.()
        const textManifest = textResult.kind === 'found' ? textResult.data[0] : null
        if (textManifest?.is_private === true) {
          runWhileActive(db, runId, () => purgePrivate(candidate.repositoryNodeId))
          continue
        }
        const textBlob =
          textManifest?.is_private === false && textManifest.repository_node_id === candidate.repositoryNodeId ? textManifest.blob : null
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

  summary.warnings = [...new Set(summary.warnings)]
  return summary
}
