import type { z } from 'zod'

export declare const SkillMetadataSchema: z.ZodType<Record<string, string>>
export declare const SkillFrontmatterSchema: z.ZodType<AgentSkillFrontmatter>

export type AgentSkillFrontmatter = {
  name: string
  description: string
  license?: string
  compatibility?: string
  metadata?: Record<string, string>
  'allowed-tools'?: string
  extensions?: Record<string, unknown>
}

export type SkillFrontmatterIssue = {
  code: 'format_invalid'
  message: string
  path: Array<string | number>
}

export declare function getSkillFrontmatterIssue(value: unknown): SkillFrontmatterIssue | undefined
export declare function parseSkillFrontmatter(value: unknown): AgentSkillFrontmatter | undefined
