import { expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Plugin } from '../../app/types/plugin.type.ts'
import { PluginCard } from './PluginCard.tsx'

it('renders marketplace details, component lists, and an install action', () => {
  const html = renderToStaticMarkup(
    createElement(PluginCard, {
      marketplaceName: 'example-marketplace',
      plugin: {
        name: 'Example plugin',
        version: '2.0.0',
        category: 'Tools',
        description: 'A useful plugin.',
        id: 'example-plugin',
        author: { name: 'Ada Lovelace' },
        keywords: ['search'],
        source: './plugins/example',
        commands: ['./commands/search.md'],
        agents: ['./agents/reviewer.md'],
        mcpServers: ['./.mcp/server.json'],
      } satisfies Plugin,
      repoPath: 'owner/repo',
    })
  )

  expect(html).toContain('Example plugin')
  expect(html).toContain('@2.0.0')
  expect(html).toContain('A useful plugin.')
  expect(html).toContain('Ada Lovelace')
  expect(html).toContain('Commands (1)')
  expect(html).toContain('Agents (1)')
  expect(html).toContain('MCP Servers (1)')
  expect(html).toContain('/plugin install example-plugin --marketplace owner/repo')
})

it('shows standalone load instructions without an install command', () => {
  const html = renderToStaticMarkup(
    createElement(PluginCard, {
      plugin: { name: 'Standalone plugin' } satisfies Plugin,
      repoPath: 'owner/repo',
      manifestKind: 'standalone-plugin',
    })
  )

  expect(html).toContain('Load locally')
  expect(html).toContain('git clone https://github.com/owner/repo.git ./repo')
  expect(html).toContain('claude --plugin-dir ./repo')
  expect(html).not.toContain('/plugin install')
  expect(html).not.toContain('Copy installation command')
  expect(html).not.toContain('Copy install command unavailable')
  expect(html).toContain('Copy local loading instructions')
})

it('keeps the verified marketplace fallback when repository identity is missing', () => {
  const html = renderToStaticMarkup(
    createElement(PluginCard, {
      marketplaceName: 'example-marketplace',
      plugin: { name: 'Example plugin', id: 'example-plugin' } satisfies Plugin,
      repoPath: 'owner',
    })
  )

  expect(html).toContain('/plugin install example-plugin@example-marketplace')
  expect(html).toContain('aria-label="Copy installation command"')
  expect(html).not.toContain('--marketplace owner/')
  expect(html).not.toContain('unverified')
})

it('omits actions for incomplete standalone identity or missing marketplace plugin name', () => {
  const incompleteRepository = renderToStaticMarkup(
    createElement(PluginCard, {
      plugin: { name: 'Standalone plugin' } satisfies Plugin,
      repoPath: 'owner',
      manifestKind: 'standalone-plugin',
    })
  )
  const missingName = renderToStaticMarkup(
    createElement(PluginCard, {
      plugin: {} satisfies Plugin,
      repoPath: 'owner/repo',
    })
  )

  expect(incompleteRepository).not.toContain('Load locally')
  expect(incompleteRepository).not.toContain('Copy local loading instructions')
  expect(incompleteRepository).not.toContain('/plugin install')
  expect(missingName).toContain('Unnamed Plugin')
  expect(missingName).not.toContain('/plugin install')
  expect(missingName).not.toContain('Copy installation command')
  expect(missingName).not.toContain('Copy install command unavailable')
})
