import { expect, type Page, test } from '@playwright/test'
import { copiedText, mockClipboard } from './helpers.ts'

const noPluginsText = 'No Claude Code plugins found in this repository.'
const marketplaceErrorText = 'Failed to load marketplace manifest.'
const marketplaceMissingText = 'No marketplace or standalone plugin manifest was found in this repository.'
const staleRepositoryText = 'Live GitHub data is temporarily unavailable.'
const unavailableRepositoryText = 'no longer available on GitHub'
const mdserveCanonicalPattern = /\/jfernandez\/mdserve$/
const repoCanonicalPattern = /\/ykdojo\/claude-code-tips$/
const repoMarkdownAlternatePattern = /\/ykdojo\/claude-code-tips\.md$/
const repoOpenGraphImagePattern = /\/og\/ykdojo\/claude-code-tips$/
const mockGithubApiUrl = `http://127.0.0.1:${process.env.MOCK_GITHUB_PORT ?? '3100'}`
const standaloneManifestPattern = /\/HEAD\/\.claude-plugin\/plugin\.json$/

async function mockInstallAnalytics(page: Page) {
  await page.evaluate(() => {
    // Opt into a local spy only; no real analytics script or request is needed.
    document.documentElement.setAttribute('data-ahrefs-enabled', '')
    const marker = document.createElement('meta')
    marker.id = 'ahrefs-analytics'
    document.head.append(marker)
    window.AhrefsAnalytics = {
      sendEvent(event) {
        if (event === 'copy_plugin_install') window.sessionStorage.setItem('lastPluginInstallEvent', event)
      },
    }
  })
}

// Next.js may serialize the public GitHub API origin into the server-rendered page.
// Keep browser-side repository requests deterministic regardless of that runtime prop.
test.beforeEach(async ({ page }) => {
  await page.route('https://api.github.com/repos/**', async (route) => {
    const requestedUrl = new URL(route.request().url())
    const response = await route.fetch({ url: `${mockGithubApiUrl}${requestedUrl.pathname}${requestedUrl.search}` })
    await route.fulfill({ response })
  })
})

/**
 * Repository pages can embed a browser API origin during Next.js prerendering.
 * Redirect those client requests to the mock GitHub server regardless of the
 * origin embedded in the page, without bypassing the real UI fetch behavior.
 */
test.beforeEach(async ({ page }) => {
  await page.route('**/repos/*/*', async (route) => {
    const requestedUrl = new URL(route.request().url())
    const mockOrigin = `http://127.0.0.1:${process.env.MOCK_GITHUB_PORT ?? '3100'}`
    const response = await route.fetch({ url: `${mockOrigin}${requestedUrl.pathname}${requestedUrl.search}` })
    await route.fulfill({ response })
  })
})

test('repo detail page serves catalog repository data in its HTML without contacting GitHub', async ({ page }) => {
  const html = await (await page.request.get('/ykdojo/claude-code-tips')).text()

  expect(html).toContain('45+ tips for getting the most out of Claude Code')
  expect(html).not.toContain('A mocked Claude Code plugin repository')
  expect(html).not.toContain('>Unknown<')
  expect(html).not.toContain(staleRepositoryText)
  expect(html).not.toContain(unavailableRepositoryText)
})

test('loads a standalone root plugin without suggesting marketplace installation', async ({ page }, testInfo) => {
  await mockClipboard(page)
  await page.route('**/mksglu/context-mode/HEAD/.claude-plugin/marketplace.json', (route) => route.fulfill({ status: 404, body: '{}' }))
  await page.route('**/mksglu/context-mode/HEAD/.claude-plugin/plugin.json', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        name: 'Review Tools',
        description: 'A standalone plugin loaded from the repository root.',
        commands: './commands/review.md',
      }),
    })
  )
  await page.goto('/mksglu/context-mode')
  await expect(page.getByRole('heading', { name: 'Review Tools' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Load locally' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open source repository mksglu/context-mode in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/mksglu/context-mode'
  )
  await expect(page.locator('article')).toHaveCount(1)
  await expect(page.getByText('Loads the plugin for this Claude Code session.')).toBeVisible()
  await expect(page.getByRole('link', { name: 'View plugin.json' })).toHaveAttribute('href', standaloneManifestPattern)
  await expect(page.getByRole('link', { name: 'Open ./commands/review.md in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/mksglu/context-mode/blob/main/commands/review.md'
  )
  await expect(page.getByText('/plugin marketplace add', { exact: false })).toHaveCount(0)
  await expect(page.getByText('/plugin install', { exact: false })).toHaveCount(0)
  await page.getByRole('button', { name: 'Copy local loading instructions' }).click()
  await expect
    .poll(() => copiedText(page))
    .toBe('git clone https://github.com/mksglu/context-mode.git ./context-mode\nclaude --plugin-dir ./context-mode')
  await page.screenshot({ path: testInfo.outputPath('standalone-plugin.png'), fullPage: true })
  await page
    .locator('[data-slot="card"]')
    .filter({ has: page.getByRole('heading', { name: 'Available plugins', exact: true }) })
    .screenshot({ path: testInfo.outputPath('standalone-plugin-card.png') })
})

test('repo detail page refreshes repository and marketplace data in the browser', { tag: '@cross-browser-smoke' }, async ({ page }) => {
  await mockClipboard(page)
  await page.goto('/ykdojo/claude-code-tips')
  await mockInstallAnalytics(page)

  await expect(page.getByRole('heading', { name: 'claude-code-tips' })).toBeVisible()
  await expect(page.getByText('A mocked Claude Code plugin repository')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Visit repository homepage' })).toBeVisible()
  await expect(page.getByText('Last pushed')).toBeVisible()
  await expect(page.getByText('Last commit')).toHaveCount(0)
  await expect(page.locator('[data-slot="badge"]').filter({ hasText: 'issues' })).toHaveCount(1)
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', repoCanonicalPattern)
  await expect(page.locator('link[rel="alternate"][type="text/markdown"]')).toHaveAttribute('href', repoMarkdownAlternatePattern)
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', repoOpenGraphImagePattern)
  const jsonLd = await page
    .locator('script[type="application/ld+json"]')
    .evaluateAll((scripts) => scripts.map((script) => JSON.parse(script.textContent ?? '')))
  expect(jsonLd).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        '@type': 'SoftwareSourceCode',
        url: expect.stringMatching(repoCanonicalPattern),
      }),
    ])
  )
  expect(JSON.stringify(jsonLd)).not.toContain('"Unknown"')
  const plugin = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Example Plugin@1.2.3' }) })
  await expect(plugin.getByText('/plugin install example-plugin --marketplace ykdojo/claude-code-tips')).toBeVisible()
  await expect(plugin.getByRole('link', { name: 'Open ./commands/example.md in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/ykdojo/claude-code-tips/blob/main/plugins/example-plugin/commands/example.md'
  )
  await expect(plugin.getByRole('link', { name: 'Open ./agents/reviewer.md in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/ykdojo/claude-code-tips/blob/main/plugins/example-plugin/agents/reviewer.md'
  )
  await plugin.getByRole('button', { name: 'Copy installation command' }).click()
  await expect.poll(() => copiedText(page)).toBe('/plugin install example-plugin --marketplace ykdojo/claude-code-tips')
  await expect.poll(() => page.evaluate(() => window.sessionStorage.getItem('lastPluginInstallEvent'))).toBe('copy_plugin_install')
})

test('repo detail page uses the official plugin and marketplace names for install commands', async ({ page }) => {
  await mockClipboard(page)
  await page.goto('/ykdojo/claude-code-tips')

  const plugin = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Fallback Install Target' }) })
  await expect(plugin.getByText('/plugin install fallback-install-target --marketplace ykdojo/claude-code-tips')).toBeVisible()
  await plugin.getByRole('button', { name: 'Copy installation command' }).click()
  await expect.poll(() => copiedText(page)).toBe('/plugin install fallback-install-target --marketplace ykdojo/claude-code-tips')
  await expect(plugin.getByRole('link', { name: 'Open source repository elsewhere/shared-plugins in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/elsewhere/shared-plugins/tree/0123456789abcdef0123456789abcdef01234567'
  )
  await expect(plugin.getByRole('link', { name: 'Open ./commands/external.md in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/elsewhere/shared-plugins/blob/0123456789abcdef0123456789abcdef01234567/commands/external.md'
  )
  await expect(plugin.getByRole('link', { name: 'Open ./agents/external.md in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/elsewhere/shared-plugins/blob/0123456789abcdef0123456789abcdef01234567/agents/external.md'
  )
  await expect(plugin.getByRole('link', { name: 'Open ./mcp.json in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/elsewhere/shared-plugins/blob/0123456789abcdef0123456789abcdef01234567/mcp.json'
  )
  await expect(plugin.getByText('MCP Servers (3)')).toBeVisible()
  await expect(plugin.getByText('reviewer', { exact: true })).toBeVisible()
  await expect(plugin.getByRole('link', { name: 'Open reviewer in a new tab' })).toHaveCount(0)
  await expect(plugin.getByRole('link', { name: 'Open https://example.com/reviewer.mcpb in a new tab' })).toHaveAttribute(
    'href',
    'https://example.com/reviewer.mcpb'
  )
})

test('repo detail page skips invalid marketplace entries and keeps valid plugins', async ({ page }) => {
  await page.goto('/ykdojo/claude-code-tips')

  await expect(page.getByRole('heading', { name: 'Example Plugin@1.2.3' })).toBeVisible()
  await expect(page.getByText('A plugin without a name or identifier')).toHaveCount(0)
})

test('repo detail page installs a marketplace entry under the marketplace name', async ({ page }) => {
  await page.goto('/mksglu/context-mode')

  await expect(page.getByRole('heading', { name: 'Example Plugin@1.2.3' })).toBeVisible()
  await expect(page.getByText('/plugin install example-plugin --marketplace mksglu/context-mode')).toBeVisible()
})

test('repo detail page resolves a git-subdir source and its components', async ({ page }) => {
  await page.goto('/ykdojo/claude-code-tips')

  const plugin = page.locator('article').filter({ has: page.getByRole('heading', { name: 'GitHub Source Plugin' }) })
  await expect(plugin.getByRole('link', { name: 'Open source directory plugins/review in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/elsewhere/shared-plugins/tree/main/plugins/review'
  )
  await expect(plugin.getByRole('link', { name: 'Open ./commands/review.md in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/elsewhere/shared-plugins/blob/main/plugins/review/commands/review.md'
  )
})

test('repo detail page rejects marketplace manifests served as a plugin array', async ({ page }) => {
  await page.route('**/mksglu/context-mode/HEAD/.claude-plugin/marketplace.json', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([{ name: 'example-plugin', source: './plugins/example-plugin' }]),
    })
  )
  await page.goto('/mksglu/context-mode')

  await expect(page.getByText('Marketplace manifest contains invalid data.')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Example Plugin@1.2.3' })).toHaveCount(0)
})

test('repo detail page keeps valid plugins and string component paths from a partly invalid manifest', async ({ page }) => {
  await page.route('**/ykdojo/claude-code-tips/HEAD/.claude-plugin/marketplace.json', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        name: 'ykdojo',
        owner: { name: 'ykdojo' },
        plugins: [
          {
            name: 'string-component-plugin',
            source: './plugins/string-component-plugin',
            commands: './commands/run.md',
            agents: './agents/reviewer.md',
            mcpServers: './mcp.json',
          },
          { name: 'Invalid Plugin', source: '../outside' },
        ],
      }),
    })
  )

  await page.goto('/ykdojo/claude-code-tips')

  const plugin = page.locator('article').filter({ has: page.getByRole('heading', { name: 'string-component-plugin' }) })
  await expect(plugin).toBeVisible()
  await expect(plugin.getByRole('link', { name: 'Open ./commands/run.md in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/ykdojo/claude-code-tips/blob/main/plugins/string-component-plugin/commands/run.md'
  )
  await expect(plugin.getByRole('link', { name: 'Open ./agents/reviewer.md in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/ykdojo/claude-code-tips/blob/main/plugins/string-component-plugin/agents/reviewer.md'
  )
  await expect(plugin.getByRole('link', { name: 'Open ./mcp.json in a new tab' })).toHaveAttribute(
    'href',
    'https://github.com/ykdojo/claude-code-tips/blob/main/plugins/string-component-plugin/mcp.json'
  )
  await expect(page.getByText('1 invalid plugin entry was skipped.', { exact: true })).toBeVisible()
  await expect(page.getByText('Marketplace manifest contains invalid data.')).toBeHidden()
})

test('repo detail page renders component names from object maps without treating values as file links', async ({ page }) => {
  await page.route('**/ykdojo/claude-code-tips/HEAD/.claude-plugin/marketplace.json', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        name: 'ykdojo',
        owner: { name: 'ykdojo' },
        plugins: [
          {
            name: 'mapped-components-plugin',
            source: './plugins/mapped-components',
            commands: { deploy: './commands/deploy.md' },
            agents: { reviewer: { description: 'Reviews code' } },
            mcpServers: { firebase: { command: 'npx', args: ['-y', 'firebase-tools'] } },
          },
        ],
      }),
    })
  )

  await page.goto('/ykdojo/claude-code-tips')

  const plugin = page.locator('article').filter({ has: page.getByRole('heading', { name: 'mapped-components-plugin' }) })
  await expect(plugin).toBeVisible()
  await expect(plugin.getByText('Commands (1)')).toBeVisible()
  await expect(plugin.getByText('Agents (1)')).toBeVisible()
  await expect(plugin.getByText('MCP Servers (1)')).toBeVisible()
  await expect(plugin.getByText('deploy', { exact: true })).toBeVisible()
  await expect(plugin.getByText('reviewer', { exact: true })).toBeVisible()
  await expect(plugin.getByText('firebase', { exact: true })).toBeVisible()
  for (const component of ['deploy', 'reviewer', 'firebase']) {
    await expect(plugin.getByRole('link', { name: `Open ${component} in a new tab` })).toHaveCount(0)
  }
})

test('repo detail page renders an empty plugin state when the manifest is missing', async ({ page }) => {
  await page.goto('/ZeframLou/call-me')

  await expect(page.getByRole('heading', { name: 'call-me' })).toBeVisible()
  await expect(page.getByText(marketplaceMissingText)).toBeVisible()
  await expect(page.getByText(noPluginsText)).toBeHidden()
})

test('repo detail page surfaces a recoverable error when the manifest fails to load', async ({ page }) => {
  await page.goto('/kaito-project/kaito')

  await expect(page.getByRole('heading', { name: 'kaito' })).toBeVisible()
  await expect(page.getByText(marketplaceErrorText)).toBeVisible()
  await expect(page.getByText('request limit')).toHaveCount(0)
  await expect(page.getByText(noPluginsText)).toBeHidden()
  await expect(page.getByRole('link', { name: 'View marketplace.json' })).toBeVisible()
})

test('manifest error identifies an HTTP 429 rate limit', async ({ page }) => {
  await page.route('**/kaito-project/kaito/HEAD/.claude-plugin/marketplace.json', (route) =>
    route.fulfill({ status: 429, headers: { 'access-control-allow-origin': '*' }, body: 'Rate limited' })
  )
  await page.goto('/kaito-project/kaito')

  await expect(page.getByText('Failed to load marketplace manifest due to a request limit.')).toBeVisible()
  await expect(page.getByRole('link', { name: 'View marketplace.json' })).toBeVisible()
})

test('repo detail page renders a catalog snapshot when GitHub reports the repository missing', async ({ page }) => {
  await page.goto('/jfernandez/mdserve')

  await expect(page.getByRole('heading', { name: 'mdserve' })).toBeVisible()
  await expect(page.getByText('[Archived] Markdown preview server for AI coding agents.')).toBeVisible()
  await expect(page.getByText(unavailableRepositoryText)).toBeVisible()
  await expect(page.getByText(staleRepositoryText)).toBeHidden()
  await expect(page.locator('[data-slot="badge"]').filter({ hasText: 'issues' })).toHaveCount(0)
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', mdserveCanonicalPattern)
  await expect(page.getByText(marketplaceMissingText)).toBeVisible()
})

test('repo detail page renders a catalog snapshot when GitHub fails', async ({ page }) => {
  await page.goto('/todorkolev/lean-playground')

  await expect(page.getByRole('heading', { name: 'lean-playground' })).toBeVisible()
  await expect(page.getByText(staleRepositoryText)).toBeVisible()
  await page.getByRole('link', { name: 'Back to all repositories' }).click()
  await expect(page).toHaveURL('/')
})

test('repo detail page rejects paths outside the catalog', async ({ page }) => {
  await page.goto('/missing/repo')

  await expect(page.getByRole('heading', { name: '404' })).toBeVisible()
  await expect(page.getByText('Repository not found')).toBeVisible()
  await expect(
    page.getByText("We couldn't find this repository in our catalog. It may have been removed, renamed, or not indexed yet.")
  ).toBeVisible()
  await expect(page.getByRole('link', { name: 'Search for "repo"' })).toHaveAttribute('href', '/?q=repo')
  await expect(page.getByRole('link', { name: 'Check on GitHub' })).toHaveAttribute('href', 'https://github.com/missing/repo')
})

test('unrecognized multi-segment paths render a generic 404', async ({ page }) => {
  await page.goto('/missing/repo/extra')

  await expect(page.getByRole('heading', { name: '404' })).toBeVisible()
  await expect(page.getByText('Page not found')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Check on GitHub' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Go home' })).toBeVisible()
})

test('repo detail page provides one-step plugin installation for external marketplaces', async ({ page }) => {
  await mockClipboard(page)
  await page.goto('/ykdojo/claude-code-tips')
  await mockInstallAnalytics(page)

  const plugin = page.locator('article').filter({ has: page.getByRole('heading', { name: 'Example Plugin@1.2.3' }) })
  const command = '/plugin install example-plugin --marketplace ykdojo/claude-code-tips'

  await expect(plugin.getByText(command, { exact: true })).toBeVisible()
  await expect(plugin.getByText('Requires Claude Code 2.1.275 or later. Adds the marketplace if needed.')).toBeVisible()
  await expect(plugin.getByText('Step 1: Add marketplace')).toHaveCount(0)
  await expect(plugin.getByRole('button', { name: 'Copy both commands' })).toHaveCount(0)

  await plugin.getByRole('button', { name: 'Copy installation command' }).click()
  await expect.poll(() => copiedText(page)).toBe(command)
  await expect.poll(() => page.evaluate(() => window.sessionStorage.getItem('lastPluginInstallEvent'))).toBe('copy_plugin_install')
})

test('repo detail disables installation for plugin IDs unsupported by Claude Code', async ({ page }) => {
  await page.route('**/ykdojo/claude-code-tips/HEAD/.claude-plugin/marketplace.json', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        name: 'valid-marketplace',
        owner: { name: 'ykdojo' },
        plugins: [{ name: '_review', source: './plugins/review' }],
      }),
    })
  )
  await page.goto('/ykdojo/claude-code-tips')

  const plugin = page.locator('article').filter({ has: page.getByRole('heading', { name: '_review' }) })
  await expect(plugin.getByText('Install command unavailable')).toBeVisible()
  await expect(plugin.getByRole('button', { name: 'Copy install command unavailable' })).toBeDisabled()
})

test('repo detail disables installation for marketplace names unsupported by Claude Code', async ({ page }) => {
  await page.route('**/ykdojo/claude-code-tips/HEAD/.claude-plugin/marketplace.json', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        name: 'invalid..marketplace',
        owner: { name: 'ykdojo' },
        plugins: [{ name: 'review', source: './plugins/review' }],
      }),
    })
  )
  await page.goto('/ykdojo/claude-code-tips')

  const plugin = page.locator('article').filter({ has: page.getByRole('heading', { name: 'review' }) })
  await expect(plugin.getByText('Install command unavailable')).toBeVisible()
  await expect(plugin.getByRole('button', { name: 'Copy install command unavailable' })).toBeDisabled()
})
