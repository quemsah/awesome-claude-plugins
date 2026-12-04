import { expect, it } from 'vitest'
import { hasExpectedSkillManifestPath, skillSearchFamilies } from './skillSearchFamilies.js'

it('builds one bounded Code Search query for each supported Skills root', () => {
  expect(skillSearchFamilies.map(({ queryFamily }) => queryFamily)).toEqual([
    'agents_skill_manifest',
    'claude_skill_manifest',
    'root_skill_manifest',
  ])
  expect(skillSearchFamilies.map(({ buildQuery }) => buildQuery([12, 34]))).toEqual([
    'filename:SKILL.md path:.agents/skills size:12..34',
    'filename:SKILL.md path:.claude/skills size:12..34',
    'filename:SKILL.md path:skills size:12..34',
  ])
})

it.each(skillSearchFamilies)('accepts only a direct Skill manifest under $skillRoot', (family) => {
  expect(hasExpectedSkillManifestPath(`${family.skillRoot}/example/SKILL.md`, family)).toBe(true)
  expect(hasExpectedSkillManifestPath(`${family.skillRoot}/SKILL.md`, family)).toBe(false)
  expect(hasExpectedSkillManifestPath(`${family.skillRoot}/example/nested/SKILL.md`, family)).toBe(false)
  expect(hasExpectedSkillManifestPath(`${family.skillRoot}/example/skill.md`, family)).toBe(false)
  expect(hasExpectedSkillManifestPath(`${family.skillRoot}/../example/SKILL.md`, family)).toBe(false)
  expect(hasExpectedSkillManifestPath(`${family.skillRoot}/..\\example/SKILL.md`, family)).toBe(false)
  expect(hasExpectedSkillManifestPath(`other-root/example/SKILL.md`, family)).toBe(false)
})
