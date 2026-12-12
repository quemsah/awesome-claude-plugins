/** biome-ignore-all lint/style/useNamingConvention: Server environment uses uppercase keys. */
import { resolve } from 'node:path'
import { defineConfig } from '@playwright/test'
import baseConfig from './playwright.config.ts'

const catalogPath = resolve('tests/e2e/fixtures/standalone-repos.json')
const sqlitePath = resolve('src/data/catalog.standalone-e2e.sqlite')
const manifestPath = resolve('src/data/catalog.standalone-e2e.manifest.json')
const standaloneAppCommand = process.env.PLAYWRIGHT_PREBUILT === '1' ? 'bun run start' : 'bun run build && bun run start'

// Build and serve a real catalog independently of the published production snapshot.
export default defineConfig({
  ...baseConfig,
  testMatch: 'standalone-plugin.spec.ts',
  testIgnore: [],
  ...(baseConfig.webServer === undefined
    ? {}
    : {
        webServer: Array.isArray(baseConfig.webServer)
          ? baseConfig.webServer.map((server) =>
              server.command.includes('bun run start')
                ? {
                    ...server,
                    // The default CI build belongs to the production catalog; build this fixture separately.
                    command: standaloneAppCommand,
                    env: {
                      ...server.env,
                      CATALOG_DATA_PATH: catalogPath,
                      CATALOG_SQLITE_PATH: sqlitePath,
                      CATALOG_MANIFEST_PATH: manifestPath,
                      STANDALONE_E2E: '1',
                    },
                  }
                : server
            )
          : baseConfig.webServer,
      }),
})
