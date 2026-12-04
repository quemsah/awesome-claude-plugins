import type { SizeRange } from './sizeRanges.js'

/** Code Search families for Skill manifests one directory below a supported root. */
export const skillSearchFamilies = [
  {
    queryFamily: 'agents_skill_manifest',
    skillRoot: '.agents/skills',
    buildQuery: ([min, max]: SizeRange) => `filename:SKILL.md path:.agents/skills size:${min}..${max}`,
  },
  {
    queryFamily: 'claude_skill_manifest',
    skillRoot: '.claude/skills',
    buildQuery: ([min, max]: SizeRange) => `filename:SKILL.md path:.claude/skills size:${min}..${max}`,
  },
  {
    queryFamily: 'root_skill_manifest',
    skillRoot: 'skills',
    buildQuery: ([min, max]: SizeRange) => `filename:SKILL.md path:skills size:${min}..${max}`,
  },
] as const

export type SkillSearchQueryFamily = (typeof skillSearchFamilies)[number]['queryFamily']
export type SkillSearchFamily = (typeof skillSearchFamilies)[number]

function hasUnsafePathCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    if (character === '\\' || codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return true
  }
  return false
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next < 0xdc00 || next > 0xdfff) return false
      index++
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false
    }
  }
  return true
}

/**
 * Code Search's `path:` qualifier can include deeper descendants, so validate
 * returned paths locally and accept only `<root>/<skill-name>/SKILL.md`.
 */
export function hasExpectedSkillManifestPath(path: string, family: SkillSearchFamily): boolean {
  if (!isWellFormedUnicode(path) || Buffer.byteLength(path, 'utf8') > 1024) return false
  const prefix = `${family.skillRoot}/`
  if (!path.startsWith(prefix) || !path.endsWith('/SKILL.md')) return false

  const skillName = path.slice(prefix.length, -'/SKILL.md'.length)
  return skillName.length > 0 && !skillName.includes('/') && !hasUnsafePathCharacter(skillName) && skillName !== '.' && skillName !== '..'
}
