import type { PublishableRepository } from '../storage/repositories.js'
import { assertValidStatsDraft, type StatsRecord } from './statsDraft.js'

const README_TITLE = '# Awesome Claude Code Plugins: Top 100 Repositories'
const README_TABLE_HEADER = [
  '| # | Repo Name | Description | Stars | Watchers | Plugins |',
  '|---|-----------|-------------|-------|-------------|---------|',
] as const

export function tableCell(value: string | null): string {
  return (value ?? '')
    .replace(/\\/g, '&#92;')
    .replace(/\|/g, '&#124;')
    .replace(/\r\n?|\n/g, ' ')
}

export function readmeHeaderLines(date: string, size: number): string[] {
  const parsed = new Date(date)
  const day = String(parsed.getUTCDate()).padStart(2, '0')
  const month = String(parsed.getUTCMonth() + 1).padStart(2, '0')
  return [
    README_TITLE,
    '',
    `> Last updated: ${day}.${month}.${parsed.getUTCFullYear()} with ${size} total repositories indexed.`,
    '',
    ...README_TABLE_HEADER,
  ]
}

export function rankReadmeRepositories(repositories: readonly PublishableRepository[]): PublishableRepository[] {
  return [...repositories]
    .sort(
      (a, b) =>
        (b.stargazers_count ?? 0) - (a.stargazers_count ?? 0) || (b.subscribers_count ?? 0) - (a.subscribers_count ?? 0) || a.id - b.id,
    )
    .slice(0, 100)
}

export function renderReadmeRow(repo: PublishableRepository, rank: number): string {
  return `| ${rank} | [${repo.repo_name}](${repo.html_url}) | ${tableCell(repo.description)} | ${repo.stargazers_count} | ${repo.subscribers_count ?? 0} | ${repo.plugins_count ?? 0} |`
}

export function renderReadme(repositories: readonly PublishableRepository[], draft: StatsRecord): string {
  assertValidStatsDraft(draft)
  if (draft.size !== repositories.length) throw new Error('Draft catalog size must match public repositories')
  const lines = readmeHeaderLines(draft.date, draft.size)
  rankReadmeRepositories(repositories).forEach((repo, index) => {
    lines.push(renderReadmeRow(repo, index + 1))
  })
  return `${lines.join('\n')}\n`
}
