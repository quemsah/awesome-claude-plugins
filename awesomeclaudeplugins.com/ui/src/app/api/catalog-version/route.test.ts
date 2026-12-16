import { expect, it } from 'bun:test'
import { getSqliteReader } from '../../../lib/sqliteCatalogStore.ts'
import { GET } from './route.ts'

it('returns the active snapshot identity without allowing a stale cached version', async () => {
  const metadata = getSqliteReader().getCatalogMetadata()
  const response = GET()
  expect(response.status).toBe(200)
  expect(response.headers.get('cache-control')).toBe('no-store')
  expect(response.headers.get('content-type')).toContain('application/json')
  expect(await response.json()).toEqual({
    sha256: metadata.catalog_fingerprint,
    snapshotId: metadata.snapshot_id,
  })
})
