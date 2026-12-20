import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync } from 'node:fs'

const HASH_CHUNK_SIZE = 64 * 1024

/**
 * Computes a file's SHA-256 hex digest in fixed-size chunks without loading it whole into memory.
 * @param {string} filePath
 * @returns {string}
 */
export function hashFileSha256Sync(filePath) {
  const fd = openSync(filePath, 'r')
  try {
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_SIZE)
    let bytesRead = readSync(fd, buffer, 0, buffer.length, null)
    while (bytesRead > 0) {
      hash.update(buffer.subarray(0, bytesRead))
      bytesRead = readSync(fd, buffer, 0, buffer.length, null)
    }
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}
