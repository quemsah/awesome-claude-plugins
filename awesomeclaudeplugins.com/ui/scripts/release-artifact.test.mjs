import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  buildCatalogAssetUrl,
  downloadVerifiedReleaseArtifact,
  MAX_CATALOG_ARTIFACT_BYTES,
  validateDownloadUrl,
} from './release-artifact.mjs'

const artifactUrl = 'https://github.com/quemsah/awesome-claude-plugins/releases/download/catalog-snap-1/catalog.sqlite'
const redirectUrl = 'https://objects.githubusercontent.com/github-production-release-asset/123/catalog.sqlite'
const DISALLOWED_REDIRECT_PATTERN = /Disallowed catalog download host: "evil\.example"/
const OVERSIZED_CONTENT_LENGTH_PATTERN = /exceeds limit/
const OVERSIZED_STREAM_PATTERN = /exceeds maximum allowed size of 8 bytes during streaming/
const SHA_MISMATCH_PATTERN = /SHA-256 mismatch: got [a-f0-9]{64}, expected 0{64}/
const INVALID_URL_PATTERN = /Invalid download URL/
const INSECURE_PROTOCOL_PATTERN = /Insecure download protocol/
const DISALLOWED_HOST_PATTERN = /Disallowed catalog download host/
const FILE_URL_DISALLOWED_PATTERN = /file URLs are only allowed in test environments/
const MISSING_LOCATION_PATTERN = /without Location header/
const TOO_MANY_REDIRECTS_PATTERN = /Too many redirects/
const HTTP_FAILURE_PATTERN = /Failed to download catalog artifact .* 404 Not Found/
const DECLARED_HEADER_SIZE_PATTERN = /exceeds declared size 10/

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function responseWithUnreadBody(options, onCancel) {
  return new Response(new ReadableStream({ cancel: onCancel }), options)
}

async function withMockedFetch(fetcher, run) {
  const previousFetch = globalThis.fetch
  globalThis.fetch = fetcher
  try {
    return await run()
  } finally {
    globalThis.fetch = previousFetch
  }
}

test('builds the canonical GitHub release asset URL', () => {
  assert.equal(buildCatalogAssetUrl('quemsah/awesome-claude-plugins', 'snap-1'), artifactUrl)
})

test('downloads and verifies release artifacts through validated redirects within a single deadline', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-artifact-valid-'))
  const outputPath = join(directory, 'nested', 'catalog.sqlite')
  const bytes = Buffer.from('valid artifact bytes')
  const calls = []
  let redirectCancelled = false
  let timeoutSignal
  try {
    const digest = await withMockedFetch(
      async (url, options) => {
        calls.push({ url: String(url), redirect: options.redirect })
        if (String(url) === artifactUrl) {
          assert.ok(options.signal instanceof AbortSignal)
          timeoutSignal = options.signal
          return responseWithUnreadBody({ status: 302, headers: { location: redirectUrl } }, () => {
            redirectCancelled = true
          })
        }
        if (String(url) === redirectUrl) {
          assert.equal(options.signal, timeoutSignal)
          assert.equal(redirectCancelled, true)
          return new Response(bytes)
        }
        throw new Error(`Unexpected request: ${url}`)
      },
      () =>
        downloadVerifiedReleaseArtifact({
          artifactUrl,
          outputPath,
          expectedSha256: sha256(bytes),
          expectedSize: bytes.byteLength,
          logPrefix: '[release-artifact-test]',
        })
    )
    assert.equal(digest, sha256(bytes))
    assert.deepEqual(readFileSync(outputPath), bytes)
    assert.deepEqual(calls, [
      { url: artifactUrl, redirect: 'manual' },
      { url: redirectUrl, redirect: 'manual' },
    ])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('rejects redirects to unauthorized download hosts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-artifact-redirect-'))
  const outputPath = join(directory, 'catalog.sqlite')
  let requests = 0
  try {
    await assert.rejects(
      withMockedFetch(
        async () => {
          requests += 1
          return new Response(null, {
            status: 302,
            headers: { location: 'https://evil.example/catalog.sqlite' },
          })
        },
        () =>
          downloadVerifiedReleaseArtifact({
            artifactUrl,
            outputPath,
            expectedSha256: '0'.repeat(64),
          })
      ),
      DISALLOWED_REDIRECT_PATTERN
    )
    assert.equal(requests, 1)
    assert.equal(existsSync(outputPath), false)
    assert.deepEqual(readdirSync(directory), [])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('rejects oversized artifact content lengths before streaming', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-artifact-length-'))
  const outputPath = join(directory, 'catalog.sqlite')
  let cancelled = false
  try {
    await assert.rejects(
      withMockedFetch(
        async () =>
          responseWithUnreadBody({ headers: { 'content-length': String(MAX_CATALOG_ARTIFACT_BYTES + 1) } }, () => {
            cancelled = true
          }),
        () =>
          downloadVerifiedReleaseArtifact({
            artifactUrl,
            outputPath,
            expectedSha256: '0'.repeat(64),
          })
      ),
      OVERSIZED_CONTENT_LENGTH_PATTERN
    )
    assert.equal(cancelled, true)
    assert.equal(existsSync(outputPath), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('rejects artifacts that exceed the streaming size cap', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-artifact-cap-'))
  const outputPath = join(directory, 'catalog.sqlite')
  const bytes = Buffer.alloc(16, 1)
  try {
    await assert.rejects(
      withMockedFetch(
        async () => new Response(bytes),
        () =>
          downloadVerifiedReleaseArtifact({
            artifactUrl,
            outputPath,
            expectedSha256: sha256(bytes),
            maxBytes: 8,
          })
      ),
      OVERSIZED_STREAM_PATTERN
    )
    assert.equal(existsSync(outputPath), false)
    assert.deepEqual(readdirSync(directory), [])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('rejects downloaded artifacts whose SHA-256 does not match', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-artifact-sha-'))
  const outputPath = join(directory, 'catalog.sqlite')
  const bytes = Buffer.from('tampered artifact')
  try {
    await assert.rejects(
      withMockedFetch(
        async () => new Response(bytes),
        () =>
          downloadVerifiedReleaseArtifact({
            artifactUrl,
            outputPath,
            expectedSha256: '0'.repeat(64),
          })
      ),
      SHA_MISMATCH_PATTERN
    )
    assert.equal(existsSync(outputPath), false)
    assert.deepEqual(readdirSync(directory), [])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('validateDownloadUrl rejects invalid, insecure, and disallowed URLs', () => {
  assert.equal(validateDownloadUrl(artifactUrl).hostname, 'github.com')
  assert.throws(() => validateDownloadUrl('not a url'), INVALID_URL_PATTERN)
  assert.throws(() => validateDownloadUrl('http://github.com/catalog.sqlite'), INSECURE_PROTOCOL_PATTERN)
  assert.throws(() => validateDownloadUrl('https://evil.example/catalog.sqlite'), DISALLOWED_HOST_PATTERN)
})

test('validateDownloadUrl allows file URLs only in test and honors custom hosts', () => {
  const previousAllowed = process.env.CATALOG_ALLOWED_HOSTS
  const previousNodeEnv = process.env.NODE_ENV
  try {
    assert.equal(validateDownloadUrl('file:///tmp/catalog.sqlite').protocol, 'file:')
    process.env.CATALOG_ALLOWED_HOSTS = 'mirror.example.org'
    assert.equal(validateDownloadUrl('https://mirror.example.org/catalog.sqlite').hostname, 'mirror.example.org')
    process.env.NODE_ENV = 'production'
    assert.throws(() => validateDownloadUrl('file:///tmp/catalog.sqlite'), FILE_URL_DISALLOWED_PATTERN)
  } finally {
    if (previousAllowed === undefined) delete process.env.CATALOG_ALLOWED_HOSTS
    else process.env.CATALOG_ALLOWED_HOSTS = previousAllowed
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousNodeEnv
  }
})

test('downloads local file artifacts in the test environment', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-artifact-file-'))
  const sourcePath = join(directory, 'source.sqlite')
  const outputPath = join(directory, 'output.sqlite')
  const bytes = Buffer.from('local file artifact')
  try {
    writeFileSync(sourcePath, bytes)
    const digest = await downloadVerifiedReleaseArtifact({
      artifactUrl: pathToFileURL(sourcePath).href,
      outputPath,
      expectedSha256: sha256(bytes),
      expectedSize: bytes.byteLength,
    })
    assert.equal(digest, sha256(bytes))
    assert.deepEqual(readFileSync(outputPath), bytes)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('rejects redirect responses without a location header', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-artifact-no-location-'))
  const outputPath = join(directory, 'catalog.sqlite')
  try {
    await assert.rejects(
      withMockedFetch(
        async () => new Response(null, { status: 302 }),
        () =>
          downloadVerifiedReleaseArtifact({
            artifactUrl,
            outputPath,
            expectedSha256: '0'.repeat(64),
          })
      ),
      MISSING_LOCATION_PATTERN
    )
    assert.equal(existsSync(outputPath), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('rejects redirect loops beyond the maximum hop count', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-artifact-loop-'))
  const outputPath = join(directory, 'catalog.sqlite')
  let requests = 0
  try {
    await assert.rejects(
      withMockedFetch(
        async () => {
          requests += 1
          return new Response(null, { status: 302, headers: { location: artifactUrl } })
        },
        () =>
          downloadVerifiedReleaseArtifact({
            artifactUrl,
            outputPath,
            expectedSha256: '0'.repeat(64),
          })
      ),
      TOO_MANY_REDIRECTS_PATTERN
    )
    assert.equal(requests, 6)
    assert.equal(existsSync(outputPath), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('rejects failed artifact HTTP responses', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-artifact-http-error-'))
  const outputPath = join(directory, 'catalog.sqlite')
  let cancelled = false
  try {
    await assert.rejects(
      withMockedFetch(
        async () =>
          responseWithUnreadBody({ status: 404, statusText: 'Not Found' }, () => {
            cancelled = true
            throw new Error('Cancellation failed')
          }),
        () =>
          downloadVerifiedReleaseArtifact({
            artifactUrl,
            outputPath,
            expectedSha256: '0'.repeat(64),
          })
      ),
      HTTP_FAILURE_PATTERN
    )
    assert.equal(cancelled, true)
    assert.equal(existsSync(outputPath), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('rejects content lengths larger than the declared artifact size', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'release-artifact-declared-size-'))
  const outputPath = join(directory, 'catalog.sqlite')
  let cancelled = false
  try {
    await assert.rejects(
      withMockedFetch(
        async () =>
          responseWithUnreadBody({ headers: { 'content-length': '100' } }, () => {
            cancelled = true
          }),
        () =>
          downloadVerifiedReleaseArtifact({
            artifactUrl,
            outputPath,
            expectedSha256: '0'.repeat(64),
            expectedSize: 10,
          })
      ),
      DECLARED_HEADER_SIZE_PATTERN
    )
    assert.equal(cancelled, true)
    assert.equal(existsSync(outputPath), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
