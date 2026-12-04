import { describe, expect, it } from 'vitest'
import { parseSkillMarkdown, SKILL_FRONTMATTER_MAX_BYTES, SKILL_MANIFEST_MAX_BYTES } from './skillManifest.js'

const valid = `---
name: postgres-migrations
description: Review PostgreSQL migrations for data loss and locking risks.
compatibility: PostgreSQL 14+
metadata:
  author: Example
  version: "1.0"
allowed-tools: Read Grep
---
Use the checked out repository only. Do not fetch referenced URLs.
`

describe('parseSkillMarkdown', () => {
  it('parses a strict standard manifest and returns the body as inert text', () => {
    expect(parseSkillMarkdown(valid)).toEqual({
      ok: true,
      parserVersion: 1,
      manifest: {
        name: 'postgres-migrations',
        description: 'Review PostgreSQL migrations for data loss and locking risks.',
        compatibility: 'PostgreSQL 14+',
        metadata: { author: 'Example', version: '1.0' },
        'allowed-tools': 'Read Grep',
      },
      body: 'Use the checked out repository only. Do not fetch referenced URLs.\n',
    })
  })

  it('supports CRLF without changing parsed values', () => {
    const source = valid.replace(/\n/gu, '\r\n')
    const result = parseSkillMarkdown(source)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.manifest.name).toBe('postgres-migrations')
      expect(result.body).toBe(source.split('---\r\n')[2])
    }
  })

  it.each([
    ['missing opening delimiter', 'name: test\ndescription: test'],
    ['missing closing delimiter', '---\nname: test\ndescription: test'],
  ])('returns a diagnostic for %s', (_label, source) => {
    const result = parseSkillMarkdown(source)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.diagnostic.code).toBe('missing_frontmatter')
  })

  it('rejects a BOM with a format diagnostic', () => {
    const result = parseSkillMarkdown('\uFEFF---\nname: valid-name\ndescription: ok\n---\n')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.diagnostic.code).toBe('format_invalid')
  })

  it('uses typed parse errors for malformed YAML and duplicate keys', () => {
    for (const source of ['---\nname: [unterminated\ndescription: nope\n---\n', '---\nname: one\nname: two\ndescription: nope\n---\n']) {
      const result = parseSkillMarkdown(source)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.diagnostic.code).toBe('parse_error')
    }
  })

  it('rejects aliases, anchors, explicit tags, merge keys, and non-mapping frontmatter', () => {
    for (const yaml of [
      'name: &n valid-name\ndescription: ok\nother: *n',
      'name: !custom valid-name\ndescription: ok',
      'name: valid-name\ndescription: ok\n<<: { extra: field }',
      '- item',
    ]) {
      const result = parseSkillMarkdown(`---\n${yaml}\n---\n`)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(['format_invalid', 'parse_error']).toContain(result.diagnostic.code)
    }
  })

  it('rejects non-string standard fields rather than coercing YAML values', () => {
    const result = parseSkillMarkdown('---\nname: valid-name\ndescription: 123\n---\n')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.diagnostic.code).toBe('format_invalid')
  })

  it('preserves bounded unknown fields as uninterpreted extensions', () => {
    const result = parseSkillMarkdown('---\nname: valid-name\ndescription: ok\nx-review: { enabled: true }\n---\n')
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.manifest.extensions).toEqual({ 'x-review': { enabled: true } })
  })

  it('reports format-invalid separately from malformed YAML', () => {
    const result = parseSkillMarkdown('---\nname: Bad_Name\ndescription: ok\n---\n')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.diagnostic.code).toBe('format_invalid')
  })

  it('enforces total document and frontmatter byte caps', () => {
    const oversizedDocument = `---\nname: valid-name\ndescription: ok\n---\n${'x'.repeat(SKILL_MANIFEST_MAX_BYTES)}`
    const oversizedFrontmatter = `---\nname: valid-name\ndescription: ${'x'.repeat(SKILL_FRONTMATTER_MAX_BYTES)}\n---\n`
    for (const source of [oversizedDocument, oversizedFrontmatter]) {
      const result = parseSkillMarkdown(source)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.diagnostic.code).toBe('policy_limit')
    }
  })

  it('enforces YAML nesting depth and total key count', () => {
    const tooDeep = `---\nname: valid-name\ndescription: ok\nx: {a: {b: {c: {d: {e: {f: {g: {h: {i: value}}}}}}}}}\n---\n`
    const tooManyKeys = `---\nname: valid-name\ndescription: ok\n${Array.from({ length: 127 }, (_, index) => `x-${index}: value`).join('\n')}\n---\n`
    for (const source of [tooDeep, tooManyKeys]) {
      const result = parseSkillMarkdown(source)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.diagnostic.code).toBe('policy_limit')
    }
  })

  it('does not interpret body instructions or expand template-like text', () => {
    const body = `Run: $${'{'}process.env.SECRET}; this is literal, untrusted text.`
    const result = parseSkillMarkdown(`---\nname: valid-name\ndescription: ok\n---\n${body}`)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.body).toBe(body)
  })
})

it('rejects malformed or conflicting explicit extensions even with unknown fields', () => {
  expect(parseSkillMarkdown('---\nname: example\ndescription: A skill.\nextensions: 123\nx-custom: true\n---\n').ok).toBe(false)
  expect(parseSkillMarkdown('---\nname: example\ndescription: A skill.\nextensions: { x-custom: false }\nx-custom: true\n---\n').ok).toBe(
    false,
  )
})
