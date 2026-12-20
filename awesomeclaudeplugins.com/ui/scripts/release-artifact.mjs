import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { hashFileSha256Sync } from '@awesome-claude-plugins/catalog-snapshot/hash'

export const MAX_CATALOG_ARTIFACT_BYTES = 500 * 1024 * 1024 // 500 MB
const DOWNLOAD_TIMEOUT_MS = 300_000 // 300 seconds

const DEFAULT_ALLOWED_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'raw.githubusercontent.com',
])

export function buildCatalogAssetUrl(repository, snapshotId) {
  return `https://github.com/${repository}/releases/download/catalog-${snapshotId}/catalog.sqlite`
}

export function validateDownloadUrl(urlStr) {
  let parsed
  try {
    parsed = new URL(urlStr)
  } catch (err) {
    throw new Error(`Invalid download URL: "${urlStr}"`, { cause: err })
  }

  const isTest = process.env.NODE_ENV === 'test'
  if (parsed.protocol === 'file:') {
    if (!isTest) {
      throw new Error(`Insecure download protocol "${parsed.protocol}": file URLs are only allowed in test environments`)
    }
    return parsed
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Insecure download protocol "${parsed.protocol}": expected HTTPS`)
  }

  const customAllowed = process.env.CATALOG_ALLOWED_HOSTS
    ? process.env.CATALOG_ALLOWED_HOSTS.split(',').map((host) => host.trim().toLowerCase())
    : []
  const allowed = new Set([...DEFAULT_ALLOWED_HOSTS, ...customAllowed])
  if (isTest) {
    allowed.add('localhost')
    allowed.add('127.0.0.1')
  }

  const hostname = parsed.hostname.toLowerCase()
  const isAllowed = allowed.has(hostname) || hostname.endsWith('.githubusercontent.com') || hostname.endsWith('.github.com')

  if (!isAllowed) {
    throw new Error(`Disallowed catalog download host: "${parsed.hostname}". Allowed hosts: ${[...allowed].join(', ')}`)
  }

  return parsed
}

async function cancelUnusedBody(response) {
  // Cleanup must not hide a download error or stop an otherwise valid redirect.
  await response.body?.cancel().catch(() => {})
}

async function fetchWithSafeRedirects(initialUrl, maxRedirects = 5) {
  let currentUrl = initialUrl
  let redirects = 0

  while (true) {
    const currentParsed = validateDownloadUrl(currentUrl)
    if (currentParsed.protocol === 'file:') {
      const filePath = fileURLToPath(currentUrl)
      return {
        body: Readable.toWeb(createReadStream(filePath)),
        status: 200,
        ok: true,
        headers: new Headers({ 'content-length': String(statSync(filePath).size) }),
      }
    }

    const timeoutSignal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
    const response = await fetch(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: timeoutSignal,
    })

    if (response.status >= 300 && response.status < 400) {
      await cancelUnusedBody(response)
      const location = response.headers.get('location')
      if (!location) {
        throw new Error(`Redirect from ${currentUrl} returned status ${response.status} without Location header`)
      }
      redirects++
      if (redirects > maxRedirects) {
        throw new Error(`Too many redirects downloading artifact from ${initialUrl} (max ${maxRedirects})`)
      }
      const nextUrl = new URL(location, currentUrl).toString()
      validateDownloadUrl(nextUrl)
      currentUrl = nextUrl
      continue
    }

    if (!response.ok) {
      await cancelUnusedBody(response)
      throw new Error(`Failed to download catalog artifact from ${currentUrl}: ${response.status} ${response.statusText}`)
    }

    return response
  }
}

/**
 * Downloads a release artifact over validated HTTPS redirects, enforces size limits, verifies
 * its SHA-256, and atomically moves it into place.
 */
export async function downloadVerifiedReleaseArtifact({
  artifactUrl,
  outputPath,
  expectedSha256,
  expectedSize,
  maxBytes = MAX_CATALOG_ARTIFACT_BYTES,
  logPrefix,
}) {
  validateDownloadUrl(artifactUrl)
  if (logPrefix) {
    console.log(`${logPrefix} Downloading SQLite snapshot artifact from ${artifactUrl}...`)
  }

  mkdirSync(dirname(outputPath), { recursive: true })
  const tmpPath = `${outputPath}.download.${process.pid}.${randomUUID()}.tmp`
  try {
    const response = await fetchWithSafeRedirects(artifactUrl)
    if (!response.body) {
      throw new Error(`Downloaded catalog artifact from ${artifactUrl} has no readable body`)
    }

    const contentLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await cancelUnusedBody(response)
      throw new Error(`Artifact size ${contentLength} bytes exceeds limit of ${maxBytes} bytes`)
    }
    if (expectedSize !== undefined && Number.isFinite(contentLength) && contentLength > expectedSize) {
      await cancelUnusedBody(response)
      throw new Error(`Catalog release artifact size ${contentLength} exceeds declared size ${expectedSize}`)
    }

    let streamedBytes = 0
    const sizeLimitTransform = new Transform({
      transform(chunk, _encoding, callback) {
        streamedBytes += chunk.length
        if (streamedBytes > maxBytes) {
          callback(new Error(`Downloaded artifact exceeds maximum allowed size of ${maxBytes} bytes during streaming`))
          return
        }
        if (expectedSize !== undefined && streamedBytes > expectedSize) {
          callback(new Error(`Downloaded catalog artifact exceeds declared size of ${expectedSize} bytes during streaming`))
          return
        }
        callback(null, chunk)
      },
    })

    await pipeline(Readable.fromWeb(response.body), sizeLimitTransform, createWriteStream(tmpPath))

    const { size } = statSync(tmpPath)
    if (size > maxBytes) {
      throw new Error(`Downloaded artifact exceeds maximum allowed size of ${maxBytes} bytes`)
    }
    if (expectedSize !== undefined && size !== expectedSize) {
      throw new Error(`Downloaded catalog artifact size mismatch: expected ${expectedSize}, got ${size}`)
    }

    const downloadedSha = hashFileSha256Sync(tmpPath)
    if (downloadedSha !== expectedSha256) {
      throw new Error(`Downloaded artifact SHA-256 mismatch: got ${downloadedSha}, expected ${expectedSha256}`)
    }

    renameSync(tmpPath, outputPath)
    return downloadedSha
  } finally {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath)
      } catch {}
    }
  }
}
