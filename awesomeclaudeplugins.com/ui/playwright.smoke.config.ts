import { defineConfig, devices } from '@playwright/test'
import baseConfig from './playwright.config.ts'

export default defineConfig({
  ...baseConfig,
  grep: /@cross-browser-smoke/,
  outputDir: 'test-results-smoke',
  reporter: process.env.CI ? [['list'], ['html', { outputFolder: 'playwright-report-smoke', open: 'never' }]] : 'list',
  projects: [
    {
      name: 'firefox',
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      use: { ...devices['Desktop Safari'] },
    },
  ],
})
