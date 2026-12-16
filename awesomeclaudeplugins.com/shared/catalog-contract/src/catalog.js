import { z } from 'zod'
import { isGitHubSegment } from './identity.js'

function isWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (index + 1 < value.length && value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) index += 1
      else return false
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false
    }
  }
  return true
}

const SafeTextSchema = z.string().refine(isWellFormedUnicode, 'invalid UTF-8 (unpaired surrogate)')
const SafeCountSchema = z.number().int().refine(Number.isSafeInteger).nonnegative()
const GitHubSegmentSchema = SafeTextSchema.refine(isGitHubSegment, 'must be a GitHub path segment')
const UtcTimestampSchema = z.string().refine(
  (value) =>
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString() === value,
  'must be a valid ISO UTC timestamp',
)

// Display records can include partial GitHub metadata. This is intentionally
// separate from the strict shape the crawler is allowed to publish.
export const PluginSummarySchema = z.object({
  description: z.string().optional(),
  name: z.string().optional(),
})

export const RepoSchema = z.object({
  stargazers_count: z.number().nullable(),
  forks_count: z.number().nullable(),
  subscribers_count: z.number().nullable(),
  description: z.string().nullable(),
  owner: GitHubSegmentSchema.nullable(),
  repo_name: GitHubSegmentSchema.nullable(),
  plugins_count: z.number().nullable(),
  manifest_kind: z.enum(['marketplace', 'standalone-plugin']).optional(),
  plugins: z.array(PluginSummarySchema).optional(),
  plugin_name: z.string().optional(),
  plugin_description: z.string().optional(),
  plugin_summaries: z.array(PluginSummarySchema).optional(),
  catalog_updated_at: z.string().datetime().optional(),
  pushed_at: z.string().datetime().nullable().optional(),
  catalog_added_at: z.string().datetime().nullable().optional(),
  license: z.string().nullable().optional(),
  archived: z.boolean().nullable().optional(),
  id: z.number(),
})

export const ReposArraySchema = z.array(RepoSchema)

// Published snapshot contract after #367 (derived URLs removed), #370
// (per-record lastmod required), and #352 (bounded optional summaries).
const PublishedPluginSummarySchema = z
  .object({
    name: SafeTextSchema.min(1).max(160).optional(),
    description: SafeTextSchema.min(1).max(300).optional(),
  })
  .strict()
  .refine((item) => item.name !== undefined || item.description !== undefined, 'invalid public plugin summary')

export const PublishedRepoSchema = z
  .object({
    stargazers_count: SafeCountSchema,
    forks_count: SafeCountSchema,
    subscribers_count: SafeCountSchema,
    description: SafeTextSchema.nullable(),
    owner: GitHubSegmentSchema,
    repo_name: GitHubSegmentSchema,
    plugins_count: SafeCountSchema.nullable(),
    manifest_kind: z.enum(['marketplace', 'standalone-plugin']).optional(),
    plugins: z.array(PublishedPluginSummarySchema).max(500).optional(),
    catalog_updated_at: UtcTimestampSchema,
    pushed_at: UtcTimestampSchema.nullable().optional(),
    catalog_added_at: UtcTimestampSchema.nullable().optional(),
    license: SafeTextSchema.max(80).nullable().optional(),
    archived: z.boolean().nullable().optional(),
    id: z.number().int().refine(Number.isSafeInteger).positive(),
  })
  .strict()

export const PublishedReposArraySchema = z.array(PublishedRepoSchema)

function cleanPluginSummary(candidate) {
  if (typeof candidate !== 'object' || candidate === null) return undefined

  const name = typeof candidate.name === 'string' ? candidate.name.trim() : ''
  const description = typeof candidate.description === 'string' ? candidate.description.trim() : ''
  if (!name && !description) return undefined

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  }
}

function cleanPluginList(list) {
  if (!Array.isArray(list)) return undefined
  const summaries = list.map(cleanPluginSummary).filter(Boolean)
  return summaries.length ? summaries : undefined
}

/** Use the first source with usable summaries, including the two legacy record shapes. */
export function extractPluginSummaries(repo) {
  const summaries = cleanPluginList(repo.plugins) ?? cleanPluginList(repo.plugin_summaries)
  if (summaries) return summaries

  const standalone = cleanPluginSummary({ name: repo.plugin_name, description: repo.plugin_description })
  return standalone ? [standalone] : undefined
}

/** Project a full Repository read without altering its published record. */
export function withPluginSummaries(repo) {
  const plugins = extractPluginSummaries(repo)
  return plugins ? { ...repo, plugins } : repo
}
