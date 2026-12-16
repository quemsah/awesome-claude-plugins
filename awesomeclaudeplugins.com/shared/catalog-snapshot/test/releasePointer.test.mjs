import { it } from 'bun:test'
import assert from 'node:assert/strict'
import { createReleasePointer, findReleasePointerMismatch, validateReleasePointer } from '../src/releasePointer.js'

const manifest = {
  snapshotId: 'snapshot-test',
  catalogFingerprint: 'fingerprint-test',
  artifactSha256: 'a'.repeat(64),
  recordCount: 5,
  canonicalCount: 4,
  pluginsCount: 8,
  statsCount: 1,
  schemaVersion: 1,
  generatorVersion: '1.1.0',
  createdAt: '2026-11-01T00:00:00.000Z',
  outputPath: '/private/catalog.sqlite',
  provenance: { runId: 'crawl-test' },
}

it('round trips a published Release Pointer with stable keys and no local artifact details', () => {
  const location = {
    artifactUrl: 'https://github.com/example/catalog/releases/download/catalog-snapshot-test/catalog.sqlite',
    releaseId: 7,
    assetId: 11,
    byteSize: 1024,
    sourceProvenance: 'github-release:catalog-snapshot-test/catalog.sqlite',
  }
  const pointer = createReleasePointer(manifest, location)
  const serialized = JSON.stringify(pointer)
  assert.equal(
    serialized,
    JSON.stringify({
      snapshotId: manifest.snapshotId,
      catalogFingerprint: manifest.catalogFingerprint,
      artifactSha256: manifest.artifactSha256,
      canonicalCount: manifest.canonicalCount,
      pluginsCount: manifest.pluginsCount,
      statsCount: manifest.statsCount,
      recordCount: manifest.recordCount,
      schemaVersion: manifest.schemaVersion,
      generatorVersion: manifest.generatorVersion,
      createdAt: manifest.createdAt,
      ...location,
    }),
  )
  const parsed = validateReleasePointer(JSON.parse(serialized), manifest.schemaVersion)
  assert.equal(findReleasePointerMismatch(parsed, manifest), undefined)
})

it('allows recovery to compare only the fields recorded on a durable publication', () => {
  const { snapshotId, catalogFingerprint, artifactSha256 } = manifest
  const storedIdentity = { snapshotId, catalogFingerprint, artifactSha256 }
  assert.equal(findReleasePointerMismatch(storedIdentity, storedIdentity), undefined)
  assert.equal(findReleasePointerMismatch({ ...storedIdentity, snapshotId: 'different' }, storedIdentity), 'snapshotId')
  assert.equal(findReleasePointerMismatch(storedIdentity, manifest), 'recordCount')
  assert.throws(() => validateReleasePointer(storedIdentity, manifest.schemaVersion), /unsupported schemaVersion/)
})
