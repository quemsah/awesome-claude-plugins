import type { Database } from 'bun:sqlite'
import { mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { readVerifiedDraft } from '../publish/publicationDraft.js'
import { legacyDataFiles } from './catalogSnapshot.js'

export class DraftExportError extends Error {
  constructor(readonly category: 'export_invalid_destination' | 'export_destination_exists' | 'export_write_failed') {
    super(`Draft export failed: ${category}`)
    this.name = 'DraftExportError'
  }
}

function resolveExportTarget(directory: string): string {
  if (!directory || !isAbsolute(directory)) throw new DraftExportError('export_invalid_destination')
  let parent: string
  try {
    parent = realpathSync(dirname(directory))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') throw new DraftExportError('export_invalid_destination')
    throw new DraftExportError('export_write_failed')
  }
  const target = resolve(parent, basename(directory))
  const ui = resolve(import.meta.dirname, '../../../ui')
  const insideUi = relative(ui, target)
  if (insideUi === '' || (insideUi !== '..' && !insideUi.startsWith(`..${sep}`) && !isAbsolute(insideUi))) {
    throw new DraftExportError('export_invalid_destination')
  }
  try {
    mkdirSync(target, { mode: 0o700 })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') throw new DraftExportError('export_destination_exists')
    throw new DraftExportError('export_write_failed')
  }
  return target
}

export function exportDraftSnapshot(db: Database, runId: string, directory: string): void {
  const snapshot = readVerifiedDraft(db, runId)
  const { files } = snapshot
  const target = resolveExportTarget(directory)
  try {
    const data = resolve(target, 'ui/src/data')
    mkdirSync(data, { recursive: true })
    writeFileSync(resolve(target, 'README.md'), files.readme, { flag: 'wx', mode: 0o600 })

    for (const { path, content } of legacyDataFiles(files)) {
      const destination = resolve(data, path)
      mkdirSync(dirname(destination), { recursive: true })
      writeFileSync(destination, content, { flag: 'wx', mode: 0o600 })
    }

    if ('copyArtifactTo' in snapshot && files.catalogReleaseJson) {
      snapshot.copyArtifactTo(resolve(data, 'catalog.sqlite'))
      writeFileSync(resolve(target, 'ui/catalog-release.json'), files.catalogReleaseJson, { flag: 'wx', mode: 0o600 })
    }
  } catch {
    rmSync(target, { recursive: true })
    throw new DraftExportError('export_write_failed')
  }
}
