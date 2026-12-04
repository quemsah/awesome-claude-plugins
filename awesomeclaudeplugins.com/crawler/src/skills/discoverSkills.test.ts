import Database from 'better-sqlite3'
import { afterEach, expect, it } from 'vitest'
import type { GitHubReader, GraphQLSkillManifestResult, GraphQLSkillManifestTextResult, SearchPage } from '../github/client.js'
import { beginRun } from '../storage/runs.js'
import { initializeSchema } from '../storage/schema.js'
import { discoverSkills } from './discoverSkills.js'

const databases: Database.Database[] = []

function database(): Database.Database {
  const db = new Database(':memory:')
  initializeSchema(db)
  beginRun(db, 'run-skills', '2026-12-02T00:00:00.000Z')
  databases.push(db)
  return db
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

function page(items: SearchPage['items'] = []): SearchPage {
  return { total_count: items.length, incomplete_results: false, items }
}

function manifestResult(_path: string, text: string, byteSize = Buffer.byteLength(text)): GraphQLSkillManifestResult {
  return {
    kind: 'found',
    rateLimit: { cost: 1, remaining: 4999, resetAt: '2026-12-02T01:00:00.000Z', limit: 5000, used: 1 },
    data: [
      {
        repository_node_id: 'repo-node-1',
        is_private: false,
        repository_url: 'https://github.com/acme/skills',
        commit_oid: 'a'.repeat(40),
        blob: {
          oid: 'b'.repeat(40),
          byte_size: byteSize,
          is_binary: false,
        },
      },
    ],
  }
}

function manifestTextResult(text: string): GraphQLSkillManifestTextResult {
  return {
    kind: 'found',
    rateLimit: { cost: 1, remaining: 4999, resetAt: '2026-12-02T01:00:00.000Z', limit: 5000, used: 1 },
    data: [
      {
        repository_node_id: 'repo-node-1',
        is_private: false,
        blob: {
          oid: 'b'.repeat(40),
          text,
          byte_size: Buffer.byteLength(text),
          is_binary: false,
          is_truncated: false,
        },
      },
    ],
  }
}

function reader(
  options: {
    searchCode?: GitHubReader['searchCode']
    getSkillManifestByNodeId?: NonNullable<GitHubReader['getSkillManifestByNodeId']>
    getSkillManifestTextByNodeId?: NonNullable<GitHubReader['getSkillManifestTextByNodeId']>
  } = {},
): GitHubReader {
  return {
    getPluginManifest: async () => ({ kind: 'not-found' }),
    searchRepositories: async () => ({ total_count: 0, incomplete_results: false, items: [] }),
    searchCode: options.searchCode ?? (async () => page()),
    getSkillManifestByNodeId: options.getSkillManifestByNodeId,
    getSkillManifestTextByNodeId: options.getSkillManifestTextByNodeId,
    getRepository: async () => ({ kind: 'not-found' }),
    getMarketplace: async () => ({ kind: 'not-found' }),
  }
}

it('does no work unless shadow discovery is explicitly enabled', async () => {
  const db = database()
  const result = await discoverSkills(db, reader(), 'run-skills')
  expect(result).toMatchObject({ state: 'not_due', pagesFetched: 0 })
  expect(db.prepare('SELECT * FROM skill_manifest_observations').all()).toEqual([])
})

it('queries supported roots, parses the manifest at HEAD and stores a separate shadow observation', async () => {
  const db = database()
  const validText = '---\nname: example\ndescription: A sample skill.\n---\nUntrusted body stays out of storage.\n'
  const queries: string[] = []
  const result = await discoverSkills(
    db,
    reader({
      searchCode: async (query) => {
        queries.push(query)
        return query.includes('.agents/skills')
          ? page([
              {
                path: '.agents/skills/example/SKILL.md',
                repository: {
                  html_url: 'https://github.com/acme/skills',
                  description: 'Example collection',
                  node_id: 'repo-node-1',
                },
              },
              {
                path: '.agents/skills/nested/child/SKILL.md',
                repository: {
                  html_url: 'https://github.com/acme/skills',
                  description: null,
                  node_id: 'repo-node-1',
                },
              },
            ])
          : page()
      },
      getSkillManifestByNodeId: async (_id, path) => manifestResult(path, validText),
      getSkillManifestTextByNodeId: async () => manifestTextResult(validText),
    }),
    'run-skills',
    { enabled: true, now: () => '2026-12-02T01:00:00.000Z' },
  )

  expect(queries).toHaveLength(3)
  expect(result).toMatchObject({
    state: 'complete',
    pagesFetched: 3,
    searchHits: 2,
    expectedPathHits: 1,
    uniqueCandidates: 1,
    manifestsChecked: 1,
    validManifests: 1,
    invalidManifests: 0,
  })
  expect(
    db.prepare('SELECT repository_node_id, manifest_path, commit_oid, format_status, manifest_json FROM skill_manifest_observations').get(),
  ).toEqual({
    repository_node_id: 'repo-node-1',
    manifest_path: '.agents/skills/example/SKILL.md',
    commit_oid: 'a'.repeat(40),
    format_status: 'valid',
    manifest_json: '{"name":"example","description":"A sample skill."}',
  })
  expect(db.prepare('SELECT COUNT(*) AS count FROM repositories').get()).toEqual({ count: 0 })
})

it('records a name-to-directory mismatch as invalid without retaining metadata', async () => {
  const db = database()
  const result = await discoverSkills(
    db,
    reader({
      searchCode: async (query) =>
        query.includes('.claude/skills')
          ? page([
              {
                path: '.claude/skills/directory-name/SKILL.md',
                repository: { html_url: 'https://github.com/acme/skills', description: null, node_id: 'repo-node-1' },
              },
            ])
          : page(),
      getSkillManifestByNodeId: async (_id, path) => manifestResult(path, '---\nname: other-name\ndescription: A skill.\n---\n'),
      getSkillManifestTextByNodeId: async () => manifestTextResult('---\nname: other-name\ndescription: A skill.\n---\n'),
    }),
    'run-skills',
    { enabled: true },
  )

  expect(result.invalidManifests).toBe(1)
  expect(
    db.prepare('SELECT format_status, manifest_json, diagnostic_code, diagnostic_message FROM skill_manifest_observations').get(),
  ).toMatchObject({
    format_status: 'invalid',
    manifest_json: null,
    diagnostic_code: 'format_invalid',
    diagnostic_message: 'Skill name must match its parent directory',
  })
})

it('rejects an oversized blob before fetching its text', async () => {
  const db = database()
  let textFetches = 0
  const result = await discoverSkills(
    db,
    reader({
      searchCode: async (query) =>
        query.includes('.agents/skills')
          ? page([
              {
                path: '.agents/skills/example/SKILL.md',
                repository: { html_url: 'https://github.com/acme/skills', description: null, node_id: 'repo-node-1' },
              },
            ])
          : page(),
      getSkillManifestByNodeId: async (_id, path) => manifestResult(path, '', 256 * 1024 + 1),
      getSkillManifestTextByNodeId: async () => {
        textFetches++
        return manifestTextResult('')
      },
    }),
    'run-skills',
    { enabled: true },
  )

  expect(result.invalidManifests).toBe(1)
  expect(textFetches).toBe(0)
  expect(db.prepare('SELECT format_status, diagnostic_code FROM skill_manifest_observations').get()).toEqual({
    format_status: 'invalid',
    diagnostic_code: 'policy_limit',
  })
})

it('splits a saturated size range and keeps its coverage incomplete', async () => {
  const db = database()
  const queries: string[] = []
  const result = await discoverSkills(
    db,
    reader({
      searchCode: async (query) => {
        queries.push(query)
        return query.includes('.agents/skills') && query.includes('size:0..262144') ? { ...page(), total_count: 1000 } : page()
      },
      getSkillManifestByNodeId: async (_id, path) => manifestResult(path, ''),
      getSkillManifestTextByNodeId: async () => manifestTextResult(''),
    }),
    'run-skills',
    { enabled: true },
  )

  expect(result.state).toBe('incomplete')
  expect(result.warnings).toContain('saturated-results:agents_skill_manifest')
  expect(queries).toContain('filename:SKILL.md path:.agents/skills size:0..131072')
  expect(queries).toContain('filename:SKILL.md path:.agents/skills size:131073..262144')
})

it('does not exceed the explicit Code Search request budget', async () => {
  const db = database()
  const queries: string[] = []
  const result = await discoverSkills(
    db,
    reader({
      searchCode: async (query) => {
        queries.push(query)
        return page()
      },
      getSkillManifestByNodeId: async (_id, path) => manifestResult(path, ''),
      getSkillManifestTextByNodeId: async () => manifestTextResult(''),
    }),
    'run-skills',
    { enabled: true, maxSearchRequests: 2 },
  )

  expect(queries).toHaveLength(2)
  expect(result.state).toBe('incomplete')
  expect(result.warnings).toContain('search-request-budget-exhausted')
})

it('continues across runs and does not download the same immutable manifest again', async () => {
  const db = database()
  const paths = ['first', 'second'].map((name) => ({
    path: `.agents/skills/${name}/SKILL.md`,
    repository: { html_url: 'https://github.com/acme/skills', description: null, node_id: 'repo-node-1' },
  }))
  const seen: string[] = []
  const content = (path: string) => `---\nname: ${path.split('/')[2]}\ndescription: A skill.\n---\n`
  const source = reader({
    searchCode: async (query) => (query.includes('.agents/skills') ? page(paths) : page()),
    getSkillManifestByNodeId: async (_id, path) => manifestResult(path, content(path)),
    getSkillManifestTextByNodeId: async (_id, _commit, path) => {
      seen.push(path)
      return manifestTextResult(content(path))
    },
  })
  for (let n = 0; n < 3; n++) {
    await discoverSkills(db, source, 'run-skills', { enabled: true, maxManifests: 1, now: () => `2026-12-02T0${n}:00:00.000Z` })
  }
  expect(seen).toEqual(paths.map(({ path }) => path))
  expect(db.prepare('SELECT COUNT(*) AS count FROM skill_manifest_observations').get()).toEqual({ count: 2 })
})

it('rejects a repository that becomes private before the text read', async () => {
  const db = database()
  const content = '---\nname: example\ndescription: A skill.\n---\n'
  const source = reader({
    searchCode: async (query) =>
      query.includes('.agents/skills')
        ? page([
            {
              path: '.agents/skills/example/SKILL.md',
              repository: { html_url: 'https://github.com/acme/skills', description: null, node_id: 'repo-node-1' },
            },
          ])
        : page(),
    getSkillManifestByNodeId: async (_id, path) => manifestResult(path, content),
    getSkillManifestTextByNodeId: async () => {
      const result = manifestTextResult(content)
      if (result.kind === 'found' && result.data[0]) result.data[0].is_private = true
      return result
    },
  })
  await discoverSkills(db, source, 'run-skills', { enabled: true })
  expect(db.prepare('SELECT * FROM skill_manifest_observations').all()).toEqual([])
})

it('rotates search families and resumes split ranges across runs with one request', async () => {
  const db = database()
  const queries: string[] = []
  const source = reader({
    searchCode: async (query) => {
      queries.push(query)
      return queries.length === 1 ? { ...page(), total_count: 1000 } : page()
    },
    getSkillManifestByNodeId: async (_id, path) => manifestResult(path, ''),
    getSkillManifestTextByNodeId: async () => manifestTextResult(''),
  })
  for (let n = 0; n < 4; n++) {
    await discoverSkills(db, source, 'run-skills', { enabled: true, maxSearchRequests: 1 })
  }
  expect(queries).toEqual([
    'filename:SKILL.md path:.agents/skills size:0..262144',
    'filename:SKILL.md path:.claude/skills size:0..262144',
    'filename:SKILL.md path:skills size:0..262144',
    'filename:SKILL.md path:.agents/skills size:0..131072',
  ])
})
