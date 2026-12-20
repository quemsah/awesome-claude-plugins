import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildPublicCatalog, GENERATOR_VERSION, SCHEMA_VERSION } from '@awesome-claude-plugins/catalog-snapshot/build'
import { calculateCatalogFingerprint } from '@awesome-claude-plugins/catalog-snapshot/fingerprint'
import { hashFileSha256Sync } from '@awesome-claude-plugins/catalog-snapshot/hash'
import {
  findReleasePointerMismatch,
  validateReleasePointer as validateReleasePointerForSchema,
} from '@awesome-claude-plugins/catalog-snapshot/releasePointer'
import { openSqliteDatabase } from '@awesome-claude-plugins/catalog-snapshot/sqliteDatabase'
import { sqlitePragma } from '@awesome-claude-plugins/catalog-snapshot/sqlitePragma'
import { buildCatalogAssetUrl, downloadVerifiedReleaseArtifact } from './release-artifact.mjs'

export { validateDownloadUrl } from './release-artifact.mjs'

const SHA256_HEX = /^[a-f0-9]{64}$/

export function validateReleasePointer(pointer) {
  return validateReleasePointerForSchema(pointer, SCHEMA_VERSION)
}

function verifyExistingManifest(outputPath, manifestPath, snapshotId) {
  if (!(existsSync(outputPath) && existsSync(manifestPath))) return
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`Existing catalog manifest is unreadable: ${manifestPath}`, { cause: error })
  }
  if (manifest.snapshotId !== snapshotId) return
  if (!SHA256_HEX.test(manifest.artifactSha256 ?? '')) {
    throw new Error(`Existing catalog manifest lacks a valid SHA-256: ${manifestPath}`)
  }
  if (hashFileSha256Sync(outputPath) !== manifest.artifactSha256) {
    throw new Error(`Existing catalog artifact differs from its published SHA-256: ${outputPath}`)
  }
}

function calculateSnapshotIdentity(repos, stats, schemaVersion, generatorVersion) {
  const reposFingerprint = calculateCatalogFingerprint(repos)
  const hasher = createHash('sha256')
  hasher.update(`schema_version:${schemaVersion};generator_version:${generatorVersion};fingerprint:${reposFingerprint};`)
  if (Array.isArray(stats)) {
    for (const stat of stats) {
      hasher.update(JSON.stringify(stat))
      hasher.update('\n')
    }
  }
  return hasher.digest('hex').slice(0, 16)
}

async function downloadSqliteArtifact(pointer, outputPath) {
  const repo = process.env.GITHUB_REPOSITORY || 'quemsah/awesome-claude-plugins'
  const downloadUrl = pointer.artifactUrl || process.env.CATALOG_SQLITE_URL || buildCatalogAssetUrl(repo, pointer.snapshotId)
  const downloadedSha = await downloadVerifiedReleaseArtifact({
    artifactUrl: downloadUrl,
    outputPath,
    expectedSha256: pointer.artifactSha256,
    logPrefix: '[prepare-catalog]',
  })
  console.log(`[prepare-catalog] Successfully downloaded and verified artifact (SHA: ${downloadedSha})`)
}

function readMetadataFromSqlite(outputPath) {
  const db = openSqliteDatabase(outputPath, { readonly: true, create: false })
  try {
    const check = sqlitePragma(db, 'quick_check')
    if (check[0]?.quick_check !== 'ok') {
      throw new Error(`SQLite quick_check failed: ${JSON.stringify(check)}`)
    }
    const metadataRow = db.prepare('SELECT * FROM catalog_metadata WHERE id = 1').get()
    if (!metadataRow) {
      throw new Error('Missing catalog_metadata row in catalog.sqlite')
    }
    return metadataRow
  } finally {
    db.close(true)
  }
}

function verifyPointerMatchesMetadata(pointer, metadataRow, sha256) {
  if (!pointer) return
  const expected = {
    snapshotId: metadataRow.snapshot_id,
    catalogFingerprint: metadataRow.catalog_fingerprint,
    artifactSha256: sha256,
    recordCount: metadataRow.record_count,
    canonicalCount: metadataRow.canonical_count,
    pluginsCount: metadataRow.plugins_count,
    statsCount: metadataRow.stats_count,
  }
  const mismatch = findReleasePointerMismatch(pointer, expected)
  if (mismatch) {
    throw new Error(`Artifact ${mismatch} mismatch with pointer: expected ${pointer[mismatch]}, got ${expected[mismatch]}`)
  }
}

export function verifySqliteArtifact(outputPath, manifestPath, pointer, { writeManifest = true } = {}) {
  const startTime = Date.now()
  console.log(`[prepare-catalog] Validating existing SQLite catalog snapshot at ${outputPath}...`)

  const sha256 = hashFileSha256Sync(outputPath)
  if (pointer && sha256 !== pointer.artifactSha256) {
    throw new Error(`Artifact SHA-256 mismatch with pointer: expected ${pointer.artifactSha256}, got ${sha256}`)
  }

  const metadataRow = readMetadataFromSqlite(outputPath)
  verifyPointerMatchesMetadata(pointer, metadataRow, sha256)

  const manifest = {
    schemaVersion: metadataRow.schema_version,
    generatorVersion: metadataRow.generator_version,
    snapshotId: metadataRow.snapshot_id,
    catalogFingerprint: metadataRow.catalog_fingerprint,
    artifactSha256: sha256,
    recordCount: metadataRow.record_count,
    canonicalCount: metadataRow.canonical_count,
    pluginsCount: metadataRow.plugins_count,
    statsCount: metadataRow.stats_count,
    outputPath,
    createdAt: metadataRow.created_at,
  }

  if (!pointer && existsSync(manifestPath)) {
    try {
      const existing = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (existing.artifactSha256 && existing.artifactSha256 !== sha256) {
        throw new Error(`Manifest artifactSha256 mismatch: expected ${existing.artifactSha256}, got ${sha256}`)
      }
    } catch (e) {
      if (e.message.includes('mismatch')) throw e
    }
  }

  if (writeManifest) {
    const tmpManifest = `${manifestPath}.${randomUUID()}.tmp`
    writeFileSync(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`)
    renameSync(tmpManifest, manifestPath)
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(2)
  console.log(`[prepare-catalog] Validated in ${elapsed}s: ${manifest.recordCount} total, ${manifest.canonicalCount} canonical records`)
  return manifest
}

async function downloadAndVerifyAtomic(pointer, outputPath, manifestPath) {
  mkdirSync(dirname(outputPath), { recursive: true })
  const tmpPath = `${outputPath}.${randomUUID()}.tmp`
  try {
    await downloadSqliteArtifact(pointer, tmpPath)
    const verifiedManifest = verifySqliteArtifact(tmpPath, manifestPath, pointer, { writeManifest: false })
    renameSync(tmpPath, outputPath)
    verifiedManifest.outputPath = outputPath
    const tmpManifest = `${manifestPath}.${randomUUID()}.tmp`
    writeFileSync(tmpManifest, `${JSON.stringify(verifiedManifest, null, 2)}\n`)
    renameSync(tmpManifest, manifestPath)
    return verifiedManifest
  } finally {
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath)
      } catch {}
    }
  }
}

function resolveCatalogPaths(options) {
  const dataDir = options.dataDir ?? join(process.cwd(), 'src/data')
  const fixturePath = process.env.STANDALONE_E2E === '1' ? process.env.CATALOG_DATA_PATH : undefined
  if (process.env.STANDALONE_E2E === '1' && !fixturePath) {
    throw new Error('STANDALONE_E2E requires CATALOG_DATA_PATH')
  }
  const reposPath = fixturePath ?? join(dataDir, 'repos.json')
  const statsPath = join(dataDir, 'stats.json')
  const outputPath = options.outputPath ?? process.env.CATALOG_SQLITE_PATH ?? join(dataDir, 'catalog.sqlite')
  const manifestPath = options.manifestPath ?? process.env.CATALOG_MANIFEST_PATH ?? join(dirname(outputPath), 'catalog.manifest.json')

  const pointerPath = fixturePath
    ? undefined
    : (options.pointerPath ??
      [
        join(dataDir, 'catalog-release.json'),
        join(dataDir, '../catalog-release.json'),
        join(dataDir, '../../catalog-release.json'),
        join(process.cwd(), 'catalog-release.json'),
        join(process.cwd(), 'ui/catalog-release.json'),
      ].find((p) => existsSync(p)))

  return { dataDir, fixturePath, reposPath, statsPath, outputPath, manifestPath, pointerPath }
}

function resolveReleasePointer(options, pointerPath) {
  if (options.pointer) return validateReleasePointer(options.pointer)
  if (process.env.CATALOG_RELEASE_POINTER) {
    try {
      const raw = process.env.CATALOG_RELEASE_POINTER.trim().startsWith('{')
        ? JSON.parse(process.env.CATALOG_RELEASE_POINTER)
        : JSON.parse(readFileSync(process.env.CATALOG_RELEASE_POINTER, 'utf8'))
      return validateReleasePointer(raw)
    } catch (err) {
      throw new Error(`Invalid CATALOG_RELEASE_POINTER environment variable: ${err.message}`, { cause: err })
    }
  }
  if (pointerPath) {
    const rawPointer = JSON.parse(readFileSync(pointerPath, 'utf8'))
    return validateReleasePointer(rawPointer)
  }
  return null
}

function buildSnapshotFromSource(paths, options) {
  const { reposPath, statsPath, fixturePath, dataDir, outputPath, manifestPath } = paths
  if (!existsSync(reposPath)) throw new Error(`Catalog source dataset not found: ${reposPath}`)
  if (!(fixturePath || existsSync(statsPath))) throw new Error(`Catalog statistics dataset not found: ${statsPath}`)

  const startTime = Date.now()
  console.log(`[prepare-catalog] Reading source dataset from ${dataDir}...`)
  const repos = JSON.parse(readFileSync(reposPath, 'utf8'))
  const stats = fixturePath
    ? [{ id: 1, date: '2026-11-01T00:00:00.000Z', size: repos.length }]
    : JSON.parse(readFileSync(statsPath, 'utf8'))

  const identity = calculateSnapshotIdentity(repos, stats, SCHEMA_VERSION, GENERATOR_VERSION)
  const snapshotId = options.snapshotId ?? process.env.CATALOG_SNAPSHOT_ID ?? `snapshot-${identity}`

  verifyExistingManifest(outputPath, manifestPath, snapshotId)

  const provenance =
    options.provenance ??
    (process.env.GITHUB_SHA
      ? {
          commit: process.env.GITHUB_SHA,
          runId: process.env.GITHUB_RUN_ID,
          source: process.env.GITHUB_REPOSITORY ?? 'crawler',
        }
      : undefined)

  console.log(`[prepare-catalog] Building SQLite snapshot for ${repos.length} records and ${stats.length} stats entries...`)

  const manifest = buildPublicCatalog(
    {
      records: repos,
      stats,
      snapshotId,
      createdAt: new Date().toISOString(),
      provenance,
    },
    outputPath
  )

  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(2)
  console.log(`[prepare-catalog] Completed in ${elapsed}s: ${manifest.recordCount} total records`)
  return manifest
}

export async function prepareCatalog(options = {}) {
  const paths = resolveCatalogPaths(options)
  const pointer = resolveReleasePointer(options, paths.pointerPath)

  if (existsSync(paths.outputPath) && !existsSync(paths.reposPath)) {
    try {
      return verifySqliteArtifact(paths.outputPath, paths.manifestPath, pointer)
    } catch (err) {
      if (pointer) {
        console.warn('[prepare-catalog] Existing SQLite artifact is invalid or stale for pointer; re-downloading...')
        return await downloadAndVerifyAtomic(pointer, paths.outputPath, paths.manifestPath)
      }
      throw err
    }
  }

  if (!(existsSync(paths.outputPath) || existsSync(paths.reposPath))) {
    if (pointer) {
      return await downloadAndVerifyAtomic(pointer, paths.outputPath, paths.manifestPath)
    }
    throw new Error(`Catalog source dataset not found: ${paths.reposPath}`)
  }

  return buildSnapshotFromSource(paths, options)
}

function parseCliArgs(argv) {
  const options = {}
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--source' && argv[i + 1]) {
      options.dataDir = resolve(argv[++i])
    } else if (arg.startsWith('--source=')) {
      options.dataDir = resolve(arg.slice('--source='.length))
    } else if (arg === '--output' && argv[i + 1]) {
      options.outputPath = resolve(argv[++i])
    } else if (arg.startsWith('--output=')) {
      options.outputPath = resolve(arg.slice('--output='.length))
    } else if (arg === '--pointer' && argv[i + 1]) {
      options.pointerPath = resolve(argv[++i])
    } else if (arg.startsWith('--pointer=')) {
      options.pointerPath = resolve(arg.slice('--pointer='.length))
    }
  }
  return options
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseCliArgs(process.argv)
  prepareCatalog(options).catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
