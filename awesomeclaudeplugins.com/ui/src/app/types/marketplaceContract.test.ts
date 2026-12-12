import { expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { getPluginInstallCommand } from '../../lib/installCommand.ts'
import { getMarketplaceName, MarketplacePluginsSchema } from './plugin.type.ts'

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
    pluginDisplayNames?: string[]
    plugin?: Record<string, unknown>
    installCommand?: string
    rejections?: Array<{ name: string; reason: string }>
    reason?: string
  }
  input: unknown
}

it.each(fixtures)('matches marketplace contract v$version for $name: $expected.reason', (fixture) => {
  const result = MarketplacePluginsSchema.safeParse(fixture.input)
  expect(result.success).toBe(fixture.expected.valid)
  if (result.success) {
    if (fixture.expected.pluginsCount === null) throw new Error(`Valid fixture ${fixture.name} requires a plugin count`)
    expect(result.data.plugins.length).toBe(fixture.expected.pluginsCount)
    if (fixture.expected.pluginNames) expect(result.data.plugins.map((plugin) => plugin.id)).toEqual(fixture.expected.pluginNames)
    if (fixture.expected.pluginDisplayNames)
      expect(result.data.plugins.map((plugin) => plugin.name)).toEqual(fixture.expected.pluginDisplayNames)
    if (fixture.expected.plugin) {
      const expected = { ...fixture.expected.plugin }
      if (typeof expected.commands === 'string') expected.commands = [expected.commands]
      expect(result.data.plugins[0]).toMatchObject(expected)
    }
    if (fixture.expected.installCommand) {
      const marketplaceName = getMarketplaceName(fixture.input)
      if (!marketplaceName) throw new Error(`Fixture ${fixture.name} requires a marketplace name`)
      expect(
        getPluginInstallCommand({
          ...(result.data.plugins[0]?.name === undefined ? {} : { pluginName: result.data.plugins[0].name }),
          ...(result.data.plugins[0]?.id === undefined ? {} : { pluginId: result.data.plugins[0].id }),
          marketplaceName,
        })
      ).toBe(fixture.expected.installCommand)
    }
    if (fixture.expected.rejections) {
      expect(result.data.invalidPluginCount).toBe(fixture.expected.rejections.length)
      const input = fixture.input as { plugins?: unknown[] }
      for (const expectedRejection of fixture.expected.rejections) {
        const matchingIndex = (input.plugins ?? []).findIndex(
          (entry) => entry !== null && typeof entry === 'object' && (entry as { name?: string }).name === expectedRejection.name
        )
        expect(matchingIndex).toBeGreaterThanOrEqual(0)
        const issue = result.data.issues.find(
          (i) => i.path[0] === 'plugins' && i.path[1] === matchingIndex && i.message === expectedRejection.reason
        )
        expect(issue).toBeDefined()
      }
    }
  }
})
