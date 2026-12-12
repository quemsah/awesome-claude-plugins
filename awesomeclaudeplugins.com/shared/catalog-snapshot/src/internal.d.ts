import type { CatalogRecord, PluginSummary, Repo } from '@awesome-claude-plugins/catalog-contract'
import type { SQLQueryBindings, Statement } from 'bun:sqlite'

export type SnapshotStatement<Row> = Statement<Row, SQLQueryBindings[]>

export type StatisticsRow = {
  id: number
  date: string
  size: number
  source_order: number
}

export type StatRecordRow = Pick<StatisticsRow, 'id' | 'date' | 'size'>
export type SnapshotRecord = CatalogRecord & Pick<Repo, 'plugin_name' | 'plugin_description' | 'plugin_summaries'> & {
  plugins?: PluginSummary[]
}

export type SnapshotMetadataRow = {
  id: 1
  schema_version: number
  generator_version: string
  snapshot_id: string
  catalog_fingerprint: string
  artifact_sha256: string | null
  created_at: string
  record_count: number
  canonical_count: number
  plugins_count: number
  stats_count: number
  provenance_json: string | null
}

export type CanonicalFtsRow = {
  record_json: string
  owner: string
  repo_name: string
  indexed_text: string | null
}

export type FtsCountRow = { count: number }
export type RecordJsonRow = { record_json: string }
export type SourceOrderRecordRow = { record_json: string; source_order: number }
export type SearchCountsRow = { total: number; pluginsCount: number }
export type SearchResultRow = { record_json: string; score: number }

export type IndexableRepoRow = {
  owner: string
  repo_name: string
  canonical_key: string
  pushed_at: string | null
  catalog_added_at: string | null
  catalog_updated_at: string | null
  stargazers_count: number
  source_order: number
}

export type SitemapRepoRow = {
  owner: string
  repo_name: string
  catalog_updated_at: string | null
}

export type CatalogRecordJson = CatalogRecord
