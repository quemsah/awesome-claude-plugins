import { buildStatsMarkdown, markdownResponse } from '../../lib/markdown.ts'

export const dynamic = 'force-static'

export function GET() {
  return markdownResponse(buildStatsMarkdown())
}
