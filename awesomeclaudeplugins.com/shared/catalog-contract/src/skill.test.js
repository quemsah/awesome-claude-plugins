import assert from 'node:assert/strict'
import test from 'node:test'
import { getSkillFrontmatterIssue, parseSkillFrontmatter } from './skill.js'

test('accepts a strict standard Skill frontmatter record and preserves declared optional metadata', () => {
  const parsed = parseSkillFrontmatter({
    name: 'postgres-migrations',
    description: 'Review PostgreSQL migration safety.',
    compatibility: 'Works with PostgreSQL 14 and later.',
    metadata: { author: 'Example', version: '1.0' },
    license: 'MIT',
    'allowed-tools': 'Read Grep',
    extensions: { 'x-example': { enabled: true } },
  })

  assert.deepEqual(parsed, {
    name: 'postgres-migrations',
    description: 'Review PostgreSQL migration safety.',
    compatibility: 'Works with PostgreSQL 14 and later.',
    metadata: { author: 'Example', version: '1.0' },
    license: 'MIT',
    'allowed-tools': 'Read Grep',
    extensions: { 'x-example': { enabled: true } },
  })
})

test('requires a valid name and non-empty description within Agent Skills limits', () => {
  for (const frontmatter of [
    { description: 'A skill' },
    { name: 'Bad_Name', description: 'A skill' },
    { name: '-bad', description: 'A skill' },
    { name: 'bad-', description: 'A skill' },
    { name: 'a--b', description: 'A skill' },
    { name: 'valid-name', description: '' },
    { name: 'valid-name', description: '   ' },
    { name: 'n'.repeat(65), description: 'A skill' },
    { name: 'valid-name', description: 'd'.repeat(1025) },
  ]) {
    assert.equal(parseSkillFrontmatter(frontmatter), undefined)
    assert.equal(getSkillFrontmatterIssue(frontmatter)?.code, 'format_invalid')
  }
})

test('rejects non-string standard fields and non-string metadata values', () => {
  assert.equal(parseSkillFrontmatter({ name: 'valid-name', description: 123 }), undefined)
  assert.equal(parseSkillFrontmatter({ name: 'valid-name', description: 'ok', metadata: { version: 1 } }), undefined)
})

test('does not silently accept standard fields outside their declared bounds', () => {
  assert.equal(parseSkillFrontmatter({ name: 'valid-name', description: 'ok', compatibility: 'c'.repeat(501) }), undefined)
  assert.equal(parseSkillFrontmatter({ name: 'valid-name', description: 'ok', 'allowed-tools': ['Read'] }), undefined)
})
