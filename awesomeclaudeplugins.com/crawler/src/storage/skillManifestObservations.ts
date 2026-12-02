import type { AgentSkillFrontmatter } from '@awesome-claude-plugins/catalog-contract'
import type Database from 'better-sqlite3'
import type { SkillSearchQueryFamily } from '../github/skillSearchFamilies.js'
import type { SkillManifestDiagnostic, SkillManifestDiagnosticCode } from '../skills/skillManifest.js'

export type SkillManifestObservationStatus = 'valid' | 'invalid' | 'missing' | 'binary' | 'truncated'

export type SkillManifestObservation = {
  repositoryNodeId: string
  repositoryUrl: string
  manifestPath: string
  discoveryFamily: SkillSearchQueryFamily
  commitOid: string
  manifestOid: string | null
  parserVersion: number
  formatStatus: SkillManifestObservationStatus
  manifest?: AgentSkillFrontmatter
  diagnostic?: SkillManifestDiagnostic
  observedAt: string
  runId: string
}

const upsertObservation = `
  INSERT INTO skill_manifest_observations (
    repository_node_id, repository_url, manifest_path, discovery_family, commit_oid, manifest_oid,
    parser_version, format_status, manifest_json, diagnostic_code, diagnostic_message, diagnostic_path_json,
    first_seen_at, last_seen_at, first_seen_run_id, last_seen_run_id
  ) VALUES (
    @repositoryNodeId, @repositoryUrl, @manifestPath, @discoveryFamily, @commitOid, @manifestOid,
    @parserVersion, @formatStatus, @manifestJson, @diagnosticCode, @diagnosticMessage, @diagnosticPathJson,
    @observedAt, @observedAt, @runId, @runId
  )
  ON CONFLICT(repository_node_id, manifest_path, commit_oid) DO UPDATE SET
    repository_url = excluded.repository_url,
    discovery_family = excluded.discovery_family,
    manifest_oid = excluded.manifest_oid,
    parser_version = excluded.parser_version,
    format_status = excluded.format_status,
    manifest_json = excluded.manifest_json,
    diagnostic_code = excluded.diagnostic_code,
    diagnostic_message = excluded.diagnostic_message,
    diagnostic_path_json = excluded.diagnostic_path_json,
    last_seen_at = excluded.last_seen_at,
    last_seen_run_id = excluded.last_seen_run_id
`

export function recordSkillManifestObservation(db: Database.Database, observation: SkillManifestObservation): void {
  const manifestJson = observation.manifest ? JSON.stringify(observation.manifest) : null
  const diagnosticCode: SkillManifestDiagnosticCode | null = observation.diagnostic?.code ?? null
  db.prepare(upsertObservation).run({
    repositoryNodeId: observation.repositoryNodeId,
    repositoryUrl: observation.repositoryUrl,
    manifestPath: observation.manifestPath,
    discoveryFamily: observation.discoveryFamily,
    commitOid: observation.commitOid,
    manifestOid: observation.manifestOid,
    parserVersion: observation.parserVersion,
    formatStatus: observation.formatStatus,
    manifestJson,
    diagnosticCode,
    diagnosticMessage: observation.diagnostic?.message ?? null,
    diagnosticPathJson: observation.diagnostic?.path ? JSON.stringify(observation.diagnostic.path) : null,
    observedAt: observation.observedAt,
    runId: observation.runId,
  })
}
