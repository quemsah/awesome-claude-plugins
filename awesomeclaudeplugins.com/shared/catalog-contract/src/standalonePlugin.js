import { isRecord } from './marketplace.js'

/** Catalog identity validation; this does not execute or validate plugin components. */
export class StandalonePluginFormatError extends Error {
  constructor() {
    super('Plugin manifest must have a non-empty name of at most 160 characters without control characters')
    this.name = 'StandalonePluginFormatError'
  }
}

/** @param {string} value */
function isWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (index + 1 < value.length && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) index += 1
      else return false
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false
    }
  }
  return true
}

/** @param {unknown} value @returns {value is import('./standalonePlugin.d.ts').StandalonePluginManifest} */
function isStandalonePluginManifest(value) {
  if (!isRecord(value) || typeof value.name !== 'string') return false
  const name = value.name
  return (
    Boolean(name.trim()) &&
    name.length <= 160 &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(name) &&
    isWellFormedUnicode(name)
  )
}

/** @param {unknown} value @returns {import('./standalonePlugin.d.ts').StandalonePluginManifest} */
export function parseStandalonePlugin(value) {
  if (!isStandalonePluginManifest(value)) throw new StandalonePluginFormatError()
  return { ...value }
}

/**
 * @param {import('./standalonePlugin.d.ts').StandalonePluginManifest} manifest
 * @returns {{ manifestKind: 'standalone-plugin'; plugins: Array<import('./standalonePlugin.d.ts').StandalonePluginManifest & { source: './' }> }}
 */
export function toStandaloneCatalogManifest(manifest) {
  return { manifestKind: 'standalone-plugin', plugins: [{ ...manifest, source: './' }] }
}
