import { expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PluginCard } from './PluginCard.tsx'

it('renders verified marketplace installation and manifest metadata together', () => {
  const html = renderToStaticMarkup(
    createElement(PluginCard, {
      marketplaceName: 'tools',
      repoPath: 'owner/catalog',
      plugin: {
        name: 'Review tools',
        id: 'review',
        description: 'Review changes before merging',
        author: { name: 'Maintainer' },
        source: './',
        version: '1.2.0',
        category: 'development',
        keywords: ['review', 'quality'],
        commands: { review: { description: 'Review a patch' } },
      },
    })
  )
  expect(html).toContain('/plugin install review --marketplace owner/catalog')
  expect(html).toContain('Copy installation command')
  expect(html).not.toContain('disabled=""')
  expect(html).toContain('Review changes before merging')
  expect(html).toContain('Maintainer')
  expect(html).toContain('Plugin ID')
  expect(html).toContain('@1.2.0')
  expect(html).toContain('Commands (1)')
  expect(html).toContain('href="https://github.com/owner/catalog"')
})

it('does not advertise a standalone plugin as a marketplace install', () => {
  const html = renderToStaticMarkup(
    createElement(PluginCard, {
      repoPath: 'owner/review',
      manifestKind: 'standalone-plugin',
      plugin: { name: 'Review', source: './' },
    })
  )
  expect(html).toContain('git clone https://github.com/owner/review.git ./review')
  expect(html).toContain('claude --plugin-dir ./review')
  expect(html).not.toContain('/plugin install')
  expect(html).not.toContain('>Author<')
  expect(html).not.toContain('>Plugin ID<')
})

it('renders an unverified command but prevents copying it as a verified installation', () => {
  const html = renderToStaticMarkup(
    createElement(PluginCard, { repoPath: 'owner/catalog', plugin: { name: 'Review' } })
  )
  expect(html).toContain('/plugin install review')
  expect(html).toContain('unverified')
  expect(html).toContain('aria-label="Copy install command unavailable"')
  expect(html).toContain('disabled=""')
})
