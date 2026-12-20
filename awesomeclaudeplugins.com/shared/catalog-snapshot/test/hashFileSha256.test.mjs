import { it } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildPublicCatalog } from '../src/build.js'
import { hashFileSha256Sync } from '../src/hash.js'

it('hashes files and built snapshots with SHA-256 in chunks', () => {
  const directory = mkdtempSync(join(tmpdir(), 'catalog-hash-'))
  try {
    const payload = Buffer.alloc(200 * 1024)
    for (let index = 0; index < payload.length; index += 1) {
      payload[index] = index % 251
    }
    const filePath = join(directory, 'payload.bin')
    writeFileSync(filePath, payload)
    assert.equal(hashFileSha256Sync(filePath), createHash('sha256').update(payload).digest('hex'))

    const emptyPath = join(directory, 'empty.bin')
    writeFileSync(emptyPath, '')
    assert.equal(hashFileSha256Sync(emptyPath), createHash('sha256').update('').digest('hex'))

    const snapshotPath = join(directory, 'catalog.sqlite')
    const manifest = buildPublicCatalog({ records: [], stats: [], snapshotId: 'hash-test-snapshot' }, snapshotPath)
    assert.equal(hashFileSha256Sync(snapshotPath), manifest.artifactSha256)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
