import type { CatalogRecord, Repo } from '@awesome-claude-plugins/catalog-contract'
import type { CatalogMetadata } from './index.d.ts'

// SQLite snapshots also retain legacy display fields in record_json.
export type StoredCatalogRecord = CatalogRecord & Pick<Repo, 'plugin_name' | 'plugin_description' | 'plugin_summaries'>

export type MetadataRow = Omit<CatalogMetadata, 'artifact_sha256' | 'provenance'> & {
  artifact_sha256: string | null
  provenance_json: string | null
}
