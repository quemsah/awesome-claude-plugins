import { expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { getMarketplacePluginRejection, isMarketplacePlugin, parseMarketplace } from './marketplace.js'

const fixturesDirectory = resolve(process.cwd(), '../shared/fixtures/marketplace/v1')
const fixtures = readdirSync(fixturesDirectory)
  .filter((file) => file.endsWith('.json'))
  .map((file) => JSON.parse(readFileSync(resolve(fixturesDirectory, file), 'utf8')) as MarketplaceContractFixture)

type MarketplaceContractFixture = {
  name: string
  version: number
  expected: {
    valid: boolean
    pluginsCount: number | null
    pluginNames?: string[]
    rejections?: Array<{ name: string; reason: string }>
    reason?: string
  }
  input: unknown
}

it.each(fixtures)('matches marketplace contract v$version for $name: $expected.reason', (fixture) => {
  let result: ReturnType<typeof parseMarketplace> | undefined
  try {
    result = parseMarketplace(fixture.input)
  } catch {
    result = undefined
  }

  expect(result !== undefined).toBe(fixture.expected.valid)
  if (result) {
    if (fixture.expected.pluginsCount === null) throw new Error(`Valid fixture ${fixture.name} requires a plugin count`)
    expect(result.plugins.length).toBe(fixture.expected.pluginsCount)
    if (fixture.expected.pluginNames) {
      expect(result.plugins.map((plugin) => (plugin as { name: string }).name)).toEqual(fixture.expected.pluginNames)
    }
    if (fixture.expected.rejections) {
      const input = fixture.input as { plugins?: unknown[] }
      const rejected = (input.plugins ?? []).filter((p) => !isMarketplacePlugin(p))
      expect(rejected.length).toBe(fixture.expected.rejections.length)
      for (const expectedRejection of fixture.expected.rejections) {
        const found = rejected.find(
          (entry) => entry !== null && typeof entry === 'object' && (entry as { name?: string }).name === expectedRejection.name,
        )
        expect(found).toBeDefined()
        expect(getMarketplacePluginRejection(found)).toBe(expectedRejection.reason)
      }
    }
  }
})
