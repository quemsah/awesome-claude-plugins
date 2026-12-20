import { parseGitHubRepositoryUrl } from '../github/identifiers.js'
import type { PublishableRepository } from '../storage/repositories.js'
import { rankReadmeRepositories, readmeHeaderLines, renderReadmeRow } from './readme.js'
import { assertValidStatsDraft, type StatsRecord } from './statsDraft.js'

export function validateReadme(text: string, repositories: readonly PublishableRepository[], draft: StatsRecord): void {
  assertValidStatsDraft(draft)
  const lines = text.split('\n')
  const header = readmeHeaderLines(draft.date, draft.size)
  if (draft.size !== repositories.length || header.some((line, index) => lines[index] !== line) || !text.endsWith('\n')) {
    throw new Error('README snapshot has invalid header, date, or catalog size')
  }
  const ranked = rankReadmeRepositories(repositories)
  const links = [...text.matchAll(/^\| (\d+) \| \[([^\]]+)\]\(([^)]+)\) \| /gm)]
  if (
    links.length !== ranked.length ||
    links.some((match, index) => {
      const repo = ranked[index]
      const url = match[3]
      return (
        repo === undefined ||
        url === undefined ||
        parseGitHubRepositoryUrl(url) === undefined ||
        match[1] !== String(index + 1) ||
        match[2] !== repo.repo_name ||
        url !== repo.html_url
      )
    })
  ) {
    throw new Error('README snapshot has incorrect top-100 links')
  }
  const rows = lines.slice(6, 6 + ranked.length)
  if (
    rows.some((line, index) => {
      const repo = ranked[index]
      return repo === undefined || line !== renderReadmeRow(repo, index + 1)
    })
  ) {
    throw new Error('README snapshot has incorrect top-100 rows')
  }
}
