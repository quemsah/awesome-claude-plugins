import { buildSkillMarkdown, markdownResponse } from '../../lib/markdown.ts'

export const dynamic = 'force-static'

export function GET() {
  return markdownResponse(buildSkillMarkdown())
}
