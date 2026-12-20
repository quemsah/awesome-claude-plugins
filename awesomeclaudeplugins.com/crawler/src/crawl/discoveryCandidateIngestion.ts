import type { Database } from 'bun:sqlite'
import { parseRepositoryUrl } from '../github/repositoryUrl.js'
import { type DiscoverySource, recordDiscoveryCandidate } from '../storage/discoveryCandidates.js'
import { isUnchangedRejectedCandidate } from '../storage/rejectedCandidates.js'
import { type createDiscoveryWriter, isBlockedRepositoryCandidate } from '../storage/repositories.js'

export type DiscoveryCandidate = {
  url: string
  description: string | null
  private?: boolean | undefined
  githubNodeId?: string | null | undefined
  pushedAt?: string | null | undefined
}

export type DiscoveryCandidateIngestionResult =
  | { status: 'skipped' }
  | { status: 'invalid-url' }
  | { status: 'recorded'; id: number; counted: boolean; existing: boolean }

export type DiscoveryCandidateIngestionContext = {
  db: Database
  runId: string
  source: DiscoverySource
  queryId: string
  now: () => string
  writeDiscovery: ReturnType<typeof createDiscoveryWriter>
  countedUrls: Map<string, number>
}

/** Shared candidate eligibility, rejection cooldown, deduplication, and provenance seam. */
export function createDiscoveryCandidateIngestor(context: DiscoveryCandidateIngestionContext) {
  const { db, runId, source, queryId, now, writeDiscovery, countedUrls } = context
  return (candidate: DiscoveryCandidate): DiscoveryCandidateIngestionResult => {
    if (candidate.private === true) return { status: 'skipped' }
    if (!parseRepositoryUrl(candidate.url)) return { status: 'invalid-url' }
    const at = now()
    if (isBlockedRepositoryCandidate(db, candidate.url, candidate.githubNodeId ?? undefined, at)) {
      return { status: 'skipped' }
    }
    // Code Search omits pushed_at: retry rejected repositories on an age-based TTL.
    if (isUnchangedRejectedCandidate(db, candidate.url, candidate.githubNodeId, candidate.pushedAt, at)) {
      return { status: 'skipped' }
    }

    const key = candidate.url.toLowerCase()
    let id = countedUrls.get(key)
    const counted = id === undefined
    let existing = false
    if (id === undefined) {
      const written = writeDiscovery(candidate.url, candidate.description, at, candidate.githubNodeId ?? undefined)
      id = written.id
      existing = written.existing
      countedUrls.set(key, id)
    }
    recordDiscoveryCandidate(db, runId, id, source, queryId)
    return { status: 'recorded', id, counted, existing }
  }
}
