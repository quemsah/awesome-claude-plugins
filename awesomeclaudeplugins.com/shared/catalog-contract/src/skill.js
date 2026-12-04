import { z } from 'zod'

const SafeText = z.string().refine((value) => value.isWellFormed(), 'must contain well-formed Unicode')

export const SkillMetadataSchema = z.record(SafeText.max(128), SafeText.max(2048)).refine(
  (value) => Object.keys(value).length <= 128,
  'must contain at most 128 entries',
)

export const SkillFrontmatterSchema = z
  .object({
    name: SafeText.min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
    description: SafeText.min(1).max(1024).refine((value) => value.trim().length > 0, 'must not be blank'),
    license: SafeText.max(1024).optional(),
    compatibility: SafeText.max(500).optional(),
    metadata: SkillMetadataSchema.optional(),
    'allowed-tools': SafeText.max(2048).optional(),
    extensions: z.record(SafeText.max(128), z.unknown()).optional(),
  })
  .strict()

export function getSkillFrontmatterIssue(value) {
  const result = SkillFrontmatterSchema.safeParse(value)
  if (result.success) return undefined
  const issue = result.error.issues[0]
  return { code: 'format_invalid', message: issue.message, path: issue.path }
}

export function parseSkillFrontmatter(value) {
  const result = SkillFrontmatterSchema.safeParse(value)
  return result.success ? result.data : undefined
}
