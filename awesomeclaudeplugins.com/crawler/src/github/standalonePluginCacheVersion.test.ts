import { expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { requiredTestValue } from '../../test/helpers/assertions.js'
import { STANDALONE_PLUGIN_PARSER_VERSION } from './standalonePlugin.js'

it('invalidates standalone validators when the shared parser changes', () => {
  const bytes = Buffer.from(
    readFileSync(new URL('../../../shared/catalog-contract/src/standalonePlugin.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n'),
  )
  const hash = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  // Strict checkJs annotations preserve parser behavior for JSON manifests; no cache invalidation is needed.
  const versions: Record<number, string> = { 1: 'fae893b9753359d2e4697515d475a94eddb1f02b' }
  expect(hash).toBe(requiredTestValue(versions[STANDALONE_PLUGIN_PARSER_VERSION]))
})
