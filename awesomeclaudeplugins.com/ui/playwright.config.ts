/** biome-ignore-all lint/style/useNamingConvention: Playwright config uses baseURL as an API option. */
import { defineConfig, devices } from '@playwright/test'

const appPort = process.env.PORT ?? '3001'
const mockGithubPort = process.env.MOCK_GITHUB_PORT ?? '3100'
const mockGithubUrl = `http://127.0.0.1:${mockGithubPort}`
const baseUrl = process.env.PLAYWRIGHT_BASE_URL ?? `http://127.0.0.1:${appPort}`
// CI builds Next.js in a separate step; local Playwright runs still need a self-contained build.
const appCommand = process.env.PLAYWRIGHT_PREBUILT === '1' ? 'bun run start' : 'bun run build && bun run start'

export default defineConfig({
  testDir: './tests/e2e',
  testIgnore: 'standalone-plugin.spec.ts',
  timeout: 30_000,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : 2,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  // A search reaches the catalog 250 ms after the last keystroke and the address bar 500 ms after that,
  // on top of a catalog render a busy server runs one at a time, so the url can move seconds later.
  expect: { timeout: 15_000 },
  use: {
    baseURL: baseUrl,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  ...(process.env.PLAYWRIGHT_BASE_URL
    ? {}
    : {
        webServer: [
          {
            command: 'bun tests/e2e/mock-github-server.mjs',
            reuseExistingServer: false,
            timeout: 30_000,
            url: `${mockGithubUrl}/health`,
          },
          {
            command: appCommand,
            env: {
              GITHUB_API_URL: mockGithubUrl,
              GITHUB_RAW_URL: mockGithubUrl,
              PORT: appPort,
            },
            reuseExistingServer: false,
            timeout: 120_000,
            url: baseUrl,
          },
        ],
      }),
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'mobile-chrome',
      use: { ...devices['Pixel 5'] },
    },
  ],
})
