const SHA256_HEX = /^[a-f0-9]{64}$/
const identityFields = ['snapshotId', 'catalogFingerprint', 'artifactSha256']
const countFields = ['recordCount', 'canonicalCount', 'pluginsCount', 'statsCount']

export function createReleasePointer(manifest, location = {}) {
  const { artifactUrl, releaseId, assetId, byteSize, sourceProvenance } = location
  return {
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
    ...(artifactUrl ? { artifactUrl } : {}),
    ...(releaseId !== undefined ? { releaseId } : {}),
    ...(assetId !== undefined ? { assetId } : {}),
    ...(byteSize !== undefined ? { byteSize } : {}),
    ...(sourceProvenance !== undefined ? { sourceProvenance } : {}),
  }
}

/**
 * Compare the Snapshot fields the caller can verify. Publication records may
 * only have identity fields, while the Catalog Snapshot also has counts.
 */
export function findReleasePointerMismatch(pointer, expected) {
  const identityMismatch = identityFields.find((field) => pointer[field] !== expected[field])
  if (identityMismatch || !Object.hasOwn(expected, 'recordCount')) return identityMismatch
  return countFields.find((field) => pointer[field] !== expected[field])
}

export function validateReleasePointer(pointer, schemaVersion) {
  if (!pointer || typeof pointer !== 'object' || Array.isArray(pointer)) {
    throw new Error('Invalid catalog release pointer: expected a JSON object')
  }
  if (typeof pointer.snapshotId !== 'string' || !pointer.snapshotId.trim()) {
    throw new Error('Invalid catalog release pointer: missing or invalid snapshotId')
  }
  if (typeof pointer.catalogFingerprint !== 'string' || !pointer.catalogFingerprint.trim()) {
    throw new Error('Invalid catalog release pointer: missing or invalid catalogFingerprint')
  }
  if (typeof pointer.artifactSha256 !== 'string' || !SHA256_HEX.test(pointer.artifactSha256)) {
    throw new Error(`Invalid catalog release pointer: invalid artifactSha256 (expected 64-char hex, got "${pointer.artifactSha256}")`)
  }
  if (!Number.isInteger(pointer.schemaVersion) || pointer.schemaVersion !== schemaVersion) {
    throw new Error(`Invalid catalog release pointer: unsupported schemaVersion ${pointer.schemaVersion} (expected ${schemaVersion})`)
  }
  for (const field of countFields) {
    if (!Number.isInteger(pointer[field]) || pointer[field] < 0) {
      throw new Error(`Invalid catalog release pointer: missing or invalid ${field}`)
    }
  }
  return pointer
}
