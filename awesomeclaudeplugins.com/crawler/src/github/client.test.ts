import { describe, expect, it, vi } from 'bun:test'
import { requiredTestValue } from '../../test/helpers/assertions.js'
import { GitHubClient, GitHubFatalError, GitHubTemporaryError, parseManifestContent } from './client.js'
import { parseStandalonePlugin } from './standalonePlugin.js'

const repo = {
  html_url: 'https://github.com/acme/catalog',
  name: 'catalog',
  description: null,
  stargazers_count: 12,
  forks_count: 2,
  subscribers_count: 3,
  pushed_at: '2026-09-20T00:00:00Z',
  private: false,
  owner: { login: 'acme', html_url: 'https://github.com/acme' },
}

async function flushMicrotasks() {
  for (let index = 0; index < 8; index++) await Promise.resolve()
}

it('reads and validates a root plugin manifest without marketplace fields', async () => {
  const { client, requests } = harness([Response.json({ name: 'reviewer' })])
  expect(await client.getPluginManifest('acme', 'reviewer', '"plugin"')).toEqual({ kind: 'found', data: { name: 'reviewer' } })
  expect(requiredTestValue(requests[0]).url).toContain('/repos/acme/reviewer/contents/.claude-plugin/plugin.json')
  expect(new Headers(requiredTestValue(requests[0]).init?.headers).get('if-none-match')).toBe('"plugin"')
})

it('rejects wildcard validators for invalid plugins and accepts a single weak ETag', async () => {
  const { client, requests } = harness([
    new Response('{bad', { headers: { etag: '*' } }),
    Response.json({ description: 'missing name' }, { headers: { etag: 'W/"bad"' } }),
  ])
  const first = await client.getPluginManifest('acme', 'reviewer')
  expect(first).not.toHaveProperty('etag')
  expect(await client.getPluginManifest('acme', 'reviewer', '*')).toMatchObject({ kind: 'invalid-content', etag: 'W/"bad"' })
  expect(new Headers(requiredTestValue(requests[1]).init?.headers).has('if-none-match')).toBe(false)
})

it('names the standalone manifest in the malformed JSON error', async () => {
  const { client } = harness([new Response('{broken', { status: 200 })])
  expect(await client.getPluginManifest('acme', 'reviewer')).toMatchObject({
    kind: 'invalid-content',
    failure: 'invalid-json',
    reason: 'Invalid plugin JSON',
  })
})

it('classifies an invalid standalone manifest as permanent content error', async () => {
  const { client } = harness([Response.json({ description: 'missing name' })])
  expect(await client.getPluginManifest('acme', 'reviewer')).toMatchObject({
    kind: 'invalid-content',
    failure: 'invalid-manifest',
    retryable: false,
  })
})

it('keeps plugin classification and invalid ETags when parseStandalonePlugin is wrapped', () => {
  const wrapped = (value: unknown) => parseStandalonePlugin(value)
  expect(parseManifestContent('plugin', wrapped, '{bad', 'W/"bad"')).toEqual({
    kind: 'invalid-content',
    etag: 'W/"bad"',
    failure: 'invalid-json',
    reason: 'Invalid plugin JSON',
  })
  expect(parseManifestContent('plugin', wrapped, JSON.stringify({ description: 'missing name' }), 'W/"bad"')).toMatchObject({
    kind: 'invalid-content',
    etag: 'W/"bad"',
    failure: 'invalid-manifest',
  })
  expect(
    parseManifestContent(
      'plugin',
      () => {
        throw new Error('unexpected parser failure')
      },
      '{}',
      null,
    ),
  ).toEqual({ kind: 'parser-failure', reason: 'Plugin parser failure' })
  expect(
    parseManifestContent(
      'marketplace',
      () => {
        throw new Error('unexpected parser failure')
      },
      '{}',
      'W/"marketplace"',
    ),
  ).toEqual({ kind: 'parser-failure', reason: 'Marketplace parser failure' })
})
const page = {
  total_count: 1,
  incomplete_results: false,
  items: [{ path: '.claude-plugin/marketplace.json', repository: { html_url: repo.html_url, description: null } }],
}

function harness(responses: Array<Response | Error>, random: () => number = () => 0) {
  let time = 0
  const requests: Array<{ url: string; init: RequestInit | undefined; time: number }> = []
  const logs: unknown[] = []
  const client = new GitHubClient({
    token: 'test-secret',
    clock: {
      now: () => time,
      sleep: async (ms) => {
        time += ms
      },
    },
    random,
    log: (event) => logs.push(event),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), init, time })
      const next = responses.shift()
      if (!next) throw new Error('Unexpected fetch')
      if (next instanceof Error) throw next
      return next
    }) as unknown as typeof fetch,
  })
  return {
    client,
    requests,
    logs,
    get time() {
      return time
    },
  }
}

function manifest(value: unknown) {
  return Response.json(value)
}

describe('GitHubClient', () => {
  it('keeps public HEAD pacing and Retry-After separate from the authenticated API budget', async () => {
    const test = harness([new Response(null, { status: 429, headers: { 'retry-after': '20' } }), Response.json(repo)])
    await test.client.checkRepository('acme', 'catalog')
    expect((await test.client.getRepository('acme', 'catalog')).kind).toBe('found')
    expect(test.time).toBe(0)
  })

  it.each(['redirect', 'API confirmation'])('applies one ten-second deadline to an entire %s chain', async (chain) => {
    vi.useFakeTimers()
    try {
      let requests = 0
      let active = 0
      const client = new GitHubClient({
        token: 'test-secret',
        clock: { now: () => Date.now(), sleep: async () => {} },
        fetch: (async (_url: RequestInfo | URL, init?: RequestInit) => {
          requests++
          active++
          return new Promise<Response>((resolve, reject) => {
            const signal = init?.signal
            const abort = () => {
              clearTimeout(timer)
              active--
              reject(new Error('deadline'))
            }
            const timer = setTimeout(() => {
              signal?.removeEventListener('abort', abort)
              active--
              resolve(
                new Response(
                  null,
                  chain === 'redirect' ? { status: 302, headers: { location: `/next/project-${requests}` } } : { status: 404 },
                ),
              )
            }, 6_000)
            signal?.addEventListener('abort', abort, { once: true })
          })
        }) as unknown as typeof fetch,
      })
      let result: Awaited<ReturnType<GitHubClient['checkRepository']>> | undefined
      const pending = client.checkRepository('acme', 'catalog').then((value) => {
        result = value
      })
      await flushMicrotasks()
      vi.advanceTimersByTime(6_000)
      await flushMicrotasks()
      vi.advanceTimersByTime(4_000)
      await flushMicrotasks()
      expect(result?.kind).toBe('temporary-error')
      expect(requests).toBe(2)
      expect(active).toBe(0)
      await pending
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['network failure', () => new Error('offline')],
    ['HTTP 503', () => new Response('', { status: 503 })],
    ['rate limit', () => new Response('', { status: 429, headers: { 'retry-after': '2' } })],
    ['malformed payload', () => Response.json({ total_count: -1, incomplete_results: false, items: [] })],
  ])('limits Repository Search to one HTTP attempt after %s when requested', async (_name, failure) => {
    const test = harness([failure(), Response.json({ total_count: 0, incomplete_results: false, items: [] })])
    await expect(test.client.searchRepositories('claude', 1, { maxAttempts: 1 })).rejects.toMatchObject({
      name: 'GitHubTemporaryError',
      retryCount: 0,
    })
    expect(test.requests).toHaveLength(1)
  })

  it.each([0, 4, 1.5, NaN])('rejects Repository Search maxAttempts=%s before sending an HTTP request', async (maxAttempts) => {
    const test = harness([])
    await expect(test.client.searchRepositories('claude', 1, { maxAttempts })).rejects.toBeInstanceOf(GitHubFatalError)
    expect(test.requests).toHaveLength(0)
  })

  it('honors repository search Retry-After without delaying code search', async () => {
    const result = { total_count: 0, incomplete_results: false, items: [] }
    const test = harness([
      Response.json(result, { headers: { 'x-ratelimit-resource': 'search', 'retry-after': '7' } }),
      Response.json(page),
      Response.json(result),
    ])
    await test.client.searchRepositories('claude', 1)
    await test.client.searchCode('marketplace.json', 1)
    await test.client.searchRepositories('claude', 2)
    expect(test.requests.map(({ time }) => time)).toEqual([0, 0, 7_000])
  })

  it('retries the same Code Search page once after a secondary-limit cooldown', async () => {
    const limited = Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403 })
    const test = harness([limited, Response.json(page)])

    await expect(test.client.searchCode('marketplace.json', 3)).resolves.toEqual(page)
    expect(test.requests).toHaveLength(2)
    expect(requiredTestValue(test.requests[0]).url).toBe(requiredTestValue(test.requests[1]).url)
    expect(test.requests.map(({ time }) => time)).toEqual([0, 60_000])
    expect(test.logs).toContainEqual({ bucket: 'code_search', retryReason: 'secondary_rate_limit', retryWaitMs: 60_000 })
  })

  it('honors repeated adaptive secondary limits and counts final throttled responses', async () => {
    const limited = () => Response.json({ message: 'secondary rate limit' }, { status: 429, headers: { 'retry-after': '75' } })
    const test = harness([limited(), limited(), Response.json(page)])
    test.client.setCodeSearchPacing({ mode: 'adaptive', spacingMs: 10_000 })
    await expect(test.client.searchCode('marketplace.json', 1)).rejects.toBeInstanceOf(GitHubTemporaryError)
    await test.client.searchCode('marketplace.json', 2)
    expect(test.requests.map(({ time }) => time)).toEqual([0, 75_000, 195_000])
    expect(test.logs.filter((event) => typeof event === 'object' && event !== null && 'codeSearchSecondary' in event)).toHaveLength(2)
    expect(test.logs).toContainEqual({ bucket: 'code_search', codeSearchPage: 'complete', codeSearchSpacingMs: 13_000 })
  })

  it('classifies a Code Search 429 with an exhausted primary quota and waits for reset', async () => {
    const limited = new Response('', { status: 429, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '120' } })
    const test = harness([limited, Response.json(page)])
    await test.client.searchCode('marketplace.json', 1)
    expect(test.requests.map(({ time }) => time)).toEqual([0, 121_000])
    expect(test.logs).toContainEqual({
      bucket: 'code_search',
      codeSearchPrimary: true,
      codeSearchLimitStatus: 429,
      codeSearchSpacingMs: 6_200,
    })
  })

  it('marks a page temporary after the second secondary limit, preserving the cooldown for the next page', async () => {
    const limited = () => Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403 })
    const test = harness([limited(), limited(), Response.json(page)])

    await expect(test.client.searchCode('marketplace.json', 1)).rejects.toMatchObject({
      name: 'GitHubTemporaryError',
      status: 403,
      retryCount: 1,
    })
    expect(test.requests).toHaveLength(2)
    expect(requiredTestValue(test.requests[0]).url).toBe(requiredTestValue(test.requests[1]).url)
    await expect(test.client.searchCode('marketplace.json', 2)).resolves.toEqual(page)
    expect(test.requests.map(({ time }) => time)).toEqual([0, 60_000, 120_000])
  })

  it('opens a shared Code Search circuit after two rate-limited pages, without a third delay', async () => {
    const limited = () => Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403 })
    const test = harness(Array.from({ length: 4 }, limited))

    for (let pageNumber = 1; pageNumber <= 2; pageNumber++) {
      await expect(test.client.searchCode('marketplace.json', pageNumber)).rejects.toMatchObject({
        name: 'GitHubTemporaryError',
        status: 403,
        retryCount: 1,
      })
      expect(test.requests).toHaveLength(pageNumber * 2)
    }

    expect(test.client.isCodeSearchCircuitOpen()).toBe(true)
    await expect(test.client.searchCode('marketplace.json', 3)).rejects.toMatchObject({
      name: 'GitHubTemporaryError',
      status: 403,
    })
    expect(test.requests).toHaveLength(4)
    expect(test.requests.map(({ time }) => time)).toEqual([0, 60_000, 120_000, 180_000])
  })

  it('resets the consecutive limited-page count after successful Code Search recovery', async () => {
    const limited = () => Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403 })
    const test = harness([limited(), limited(), Response.json(page), limited(), limited()])
    await expect(test.client.searchCode('marketplace.json', 1)).rejects.toBeInstanceOf(GitHubTemporaryError)
    await expect(test.client.searchCode('marketplace.json', 2)).resolves.toEqual(page)
    await expect(test.client.searchCode('marketplace.json', 3)).rejects.toBeInstanceOf(GitHubTemporaryError)
    expect(test.client.isCodeSearchCircuitOpen()).toBe(false)
    expect(test.requests).toHaveLength(5)
  })

  it.each([
    ['HTTP 404', [new Response(null, { status: 404 })], 404],
    ['HTTP 503', Array.from({ length: 3 }, () => new Response(null, { status: 503 })), 503],
    ['network failure', Array.from({ length: 3 }, () => new Error('network unavailable')), null],
  ])('breaks the consecutive limited-page streak after %s', async (_name, interruption, status) => {
    const limited = () => Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403 })
    const test = harness([limited(), limited(), ...interruption, limited(), limited(), limited(), limited()])

    await expect(test.client.searchCode('marketplace.json', 1)).rejects.toMatchObject({
      name: 'GitHubTemporaryError',
      status: 403,
    })
    await expect(test.client.searchCode('marketplace.json', 2)).rejects.toMatchObject({
      name: 'GitHubTemporaryError',
      status,
    })
    await expect(test.client.searchCode('marketplace.json', 3)).rejects.toBeInstanceOf(GitHubTemporaryError)
    expect(test.client.isCodeSearchCircuitOpen()).toBe(false)
    await expect(test.client.searchCode('marketplace.json', 4)).rejects.toBeInstanceOf(GitHubTemporaryError)
    expect(test.client.isCodeSearchCircuitOpen()).toBe(true)
    expect(test.requests).toHaveLength(2 + interruption.length + 4)
  })

  it('allows a reused client to start a fresh crawl after its circuit opens', async () => {
    const limited = () => Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403 })
    const test = harness([limited(), limited(), limited(), limited(), Response.json(page)])
    await expect(test.client.searchCode('marketplace.json', 1)).rejects.toBeInstanceOf(GitHubTemporaryError)
    await expect(test.client.searchCode('marketplace.json', 2)).rejects.toBeInstanceOf(GitHubTemporaryError)
    expect(test.client.isCodeSearchCircuitOpen()).toBe(true)

    test.client.resetCodeSearchCircuit()
    expect(test.client.isCodeSearchCircuitOpen()).toBe(false)
    await expect(test.client.searchCode('marketplace.json', 3)).resolves.toEqual(page)
    expect(test.requests).toHaveLength(5)
  })

  it('honors GitHub Retry-After when longer than the Code Search recovery cooldown', async () => {
    const limited = Response.json(
      { message: 'You have exceeded a secondary rate limit' },
      { status: 403, headers: { 'retry-after': '180' } },
    )
    const test = harness([limited, Response.json(page)])
    await expect(test.client.searchCode('marketplace.json', 1)).resolves.toEqual(page)
    expect(test.requests.map(({ time }) => time)).toEqual([0, 180_000])
  })

  it('retries repository search primary limits at the server reset', async () => {
    const result = { total_count: 0, incomplete_results: false, items: [] }
    const test = harness([
      new Response('', {
        status: 403,
        headers: {
          'x-ratelimit-resource': 'search',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': '12',
        },
      }),
      Response.json(result),
    ])
    await expect(test.client.searchRepositories('claude', 1)).resolves.toEqual(result)
    expect(test.requests.map(({ time }) => time)).toEqual([0, 13_000])
    expect(test.logs).toContainEqual({ bucket: 'repo_search', retryReason: 'primary_rate_limit', retryWaitMs: 13_000 })
  })

  it.each([401, 422])('rejects repository search HTTP %s without retrying', async (status) => {
    const test = harness([new Response('', { status })])
    await expect(test.client.searchRepositories('claude', 1)).rejects.toMatchObject({ name: 'GitHubFatalError', status })
    expect(test.requests).toHaveLength(1)
  })

  it.each([304, 404])('reports unexpected repository search HTTP %s as temporary', async (status) => {
    const test = harness([new Response(null, { status })])
    await expect(test.client.searchRepositories('claude', 1)).rejects.toMatchObject({ name: 'GitHubTemporaryError', status })
    expect(test.requests).toHaveLength(1)
  })

  it.each([0, 11, 1.5, NaN])('rejects repository search page %s before sending a request', async (pageNumber) => {
    const test = harness([])
    await expect(test.client.searchRepositories('claude', pageNumber)).rejects.toBeInstanceOf(GitHubFatalError)
    expect(test.requests).toHaveLength(0)
  })

  it.each([
    { total_count: -1, incomplete_results: false, items: [] },
    { total_count: 1, items: [] },
    { total_count: 1, incomplete_results: false, items: [{ html_url: '', description: null }] },
    { total_count: 1, incomplete_results: false, items: [{ html_url: repo.html_url, description: 3 }] },
    { total_count: 1, incomplete_results: false, items: [{ html_url: repo.html_url, description: null, node_id: '' }] },
    { total_count: 1, incomplete_results: false, items: [{ html_url: repo.html_url, description: null, private: 'false' }] },
  ])('retries malformed repository search payload %j before reporting a temporary error', async (payload) => {
    const test = harness(Array.from({ length: 3 }, () => Response.json(payload)))
    await expect(test.client.searchRepositories('claude', 1)).rejects.toMatchObject({
      name: 'GitHubTemporaryError',
      retryCount: 2,
    })
    expect(test.requests).toHaveLength(3)
  })

  it.each([false, true])('fetches repository search results preserving incomplete_results=%s', async (incomplete) => {
    const result = {
      total_count: 1,
      incomplete_results: incomplete,
      items: [{ html_url: repo.html_url, description: null, node_id: 'R_catalog', private: false }],
    }
    const test = harness([Response.json(result)])

    expect(await test.client.searchRepositories('claude plugin in:readme', 10)).toEqual(result)
    const url = new URL(requiredTestValue(test.requests[0]).url)
    expect(url.origin + url.pathname).toBe('https://api.github.com/search/repositories')
    expect(url.searchParams.getAll('q')).toEqual(['claude plugin in:readme'])
    expect(url.searchParams.get('per_page')).toBe('100')
    expect(url.searchParams.get('page')).toBe('10')
    expect(url.searchParams.get('sort')).toBeNull()
    expect(url.searchParams.get('order')).toBeNull()
    expect(test.logs).toContainEqual({ bucket: 'repo_search', request: true })
  })

  it('sorts repository searches by most recently updated only when requested', async () => {
    const test = harness([Response.json({ total_count: 0, incomplete_results: false, items: [] })])
    await test.client.searchRepositories('topic:claude-plugin', 1, { sort: 'updated' })
    const url = new URL(requiredTestValue(test.requests[0]).url)
    expect(url.searchParams.get('sort')).toBe('updated')
    expect(url.searchParams.get('order')).toBe('desc')
  })

  it('sends encoded code search with one q, a page and a bearer token', async () => {
    const test = harness([Response.json(page)])
    expect(await test.client.searchCode('filename:marketplace.json path:.claude-plugin size:0..150', 2)).toEqual(page)

    const request = requiredTestValue(test.requests[0])
    const url = new URL(request.url)
    expect(url.origin + url.pathname).toBe('https://api.github.com/search/code')
    expect(url.searchParams.getAll('q')).toEqual(['filename:marketplace.json path:.claude-plugin size:0..150'])
    expect(url.searchParams.get('per_page')).toBe('100')
    expect(url.searchParams.get('page')).toBe('2')
    expect(request.init?.headers).toMatchObject({
      Authorization: 'Bearer test-secret',
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    })
  })

  it('rejects code search results without a file path', async () => {
    const invalidPage = {
      ...page,
      items: [{ repository: { html_url: repo.html_url, description: null } }],
    }
    const test = harness(Array.from({ length: 10 }, () => Response.json(invalidPage)))

    await expect(test.client.searchCode('marketplace.json', 1)).rejects.toThrow('Invalid GitHub response')
  })

  it('returns typed repository data and encodes owner and repo as path segments', async () => {
    const test = harness([Response.json(repo)])
    expect(await test.client.getRepository('acme team', 'cool/repo')).toEqual({ kind: 'found', data: repo })
    expect(requiredTestValue(test.requests[0]).url).toBe('https://api.github.com/repos/acme%20team/cool%2Frepo')
  })

  it('does not serialize unrelated GitHub requests behind an in-flight request', async () => {
    let resolveCore: ((response: Response) => void) | undefined
    const coreResponse = new Promise<Response>((resolve) => {
      resolveCore = resolve
    })
    let markCoreStarted: (() => void) | undefined
    const coreStarted = new Promise<void>((resolve) => {
      markCoreStarted = resolve
    })
    let markSearchStarted: (() => void) | undefined
    const searchStarted = new Promise<void>((resolve) => {
      markSearchStarted = resolve
    })
    let time = 0
    const client = new GitHubClient({
      token: 'test-secret',
      clock: {
        now: () => time,
        sleep: async (milliseconds) => {
          time += milliseconds
        },
      },
      fetch: (async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/repos/')) {
          markCoreStarted?.()
          return coreResponse
        }
        markSearchStarted?.()
        return Response.json(page)
      }) as unknown as typeof fetch,
    })

    const core = client.getRepository('acme', 'catalog')
    await coreStarted
    const search = client.searchCode('filename:marketplace.json', 1)
    await searchStarted
    await expect(search).resolves.toEqual(page)

    resolveCore?.(Response.json(repo))
    await expect(core).resolves.toEqual({ kind: 'found', data: repo })
  })

  it('sends If-None-Match and reports cached REST responses without parsing a 304 body', async () => {
    const test = harness([
      Response.json(repo, { headers: { etag: '"repo-v1"' } }),
      new Response(null, { status: 304, headers: { etag: '"repo-v1"' } }),
    ])

    expect(await test.client.getRepository('acme', 'catalog', '"repo-v0"')).toEqual({
      kind: 'found',
      data: repo,
      etag: '"repo-v1"',
    })
    expect(await test.client.getRepository('acme', 'catalog', '"repo-v1"')).toEqual({
      kind: 'not-modified',
      etag: '"repo-v1"',
      retryCount: 0,
    })
    expect(new Headers(requiredTestValue(test.requests[0]).init?.headers).get('if-none-match')).toBe('"repo-v0"')
  })

  it('parses license and archive data from REST repository metadata', async () => {
    const test = harness([Response.json({ ...repo, archived: true, license: { spdx_id: 'MIT' } })])
    const response = await test.client.getRepository('acme', 'catalog')
    expect(response.kind).toBe('found')
    if (response.kind !== 'found') throw new Error('Expected repository metadata')
    expect(response.data).toMatchObject({ archived: true, license: { spdx_id: 'MIT' } })
  })

  it('loads repository metadata and marketplace blob OIDs by GraphQL node ID', async () => {
    const nodeId = 'MDEwOlJlcG9zaXRvcnkxMjk2MjY5'
    const resetAt = '2026-09-23T22:00:00Z'
    const test = harness([
      Response.json(
        {
          data: {
            nodes: [
              {
                id: nodeId,
                url: repo.html_url,
                name: repo.name,
                description: repo.description,
                stargazerCount: repo.stargazers_count,
                forkCount: repo.forks_count,
                pushedAt: repo.pushed_at,
                isPrivate: false,
                isArchived: true,
                licenseInfo: { spdxId: 'Apache-2.0' },
                owner: { login: repo.owner.login, url: repo.owner.html_url },
                watchers: { totalCount: repo.subscribers_count },
                object: { oid: 'a'.repeat(40), byteSize: 123, isBinary: false },
              },
            ],
            rateLimit: { cost: 2, remaining: 4_500, resetAt, limit: 5_000, used: 500 },
          },
        },
        {
          headers: {
            'x-ratelimit-limit': '5000',
            'x-ratelimit-remaining': '4500',
            'x-ratelimit-used': '500',
            'x-ratelimit-reset': '1790200800',
          },
        },
      ),
    ])

    const result = await test.client.getRepositoriesByNodeId([nodeId])

    expect(result).toEqual({
      kind: 'found',
      data: [
        {
          node_id: nodeId,
          html_url: repo.html_url,
          name: repo.name,
          description: repo.description,
          stargazers_count: repo.stargazers_count,
          forks_count: repo.forks_count,
          subscribers_count: repo.subscribers_count,
          pushed_at: repo.pushed_at,
          archived: true,
          license: { spdx_id: 'Apache-2.0' },
          owner: repo.owner,
          marketplace_oid: 'a'.repeat(40),
          marketplace_byte_size: 123,
          marketplace_is_binary: false,
          private: false,
        },
      ],
      rateLimit: { cost: 2, remaining: 4_500, resetAt, limit: 5_000, used: 500 },
    })
    expect(test.logs).toContainEqual(expect.objectContaining({ bucket: 'graphql', latencyMs: 0, cost: 2 }))
    expect(requiredTestValue(test.requests[0]).url).toBe('https://api.github.com/graphql')
    expect(requiredTestValue(test.requests[0]).init?.method).toBe('POST')
    expect(new Headers(requiredTestValue(test.requests[0]).init?.headers).get('x-github-next-global-id')).toBe('1')
    const body = JSON.parse(String(requiredTestValue(test.requests[0]).init?.body))
    expect(body).toMatchObject({ variables: { ids: [nodeId] } })
    expect(body.query).toContain('oid byteSize isBinary')
    expect(body.query).toContain('isArchived')
    expect(body.query).toContain('licenseInfo { spdxId }')
  })

  it('loads marketplace blob text in a separate GraphQL batch and preserves per-node alignment', async () => {
    const firstId = 'MDEwOlJlcG9zaXRvcnkxMjk2MjY5'
    const secondId = 'MDEwOlJlcG9zaXRvcnkxMjk2Mjcw'
    const text = JSON.stringify({ plugins: [] })
    const test = harness([
      Response.json({
        data: {
          nodes: [
            {
              id: firstId,
              object: {
                oid: 'b'.repeat(40),
                text,
                isTruncated: false,
                isBinary: false,
                byteSize: text.length,
              },
            },
            { id: secondId, object: null },
          ],
          rateLimit: { cost: 3, remaining: 4_497, resetAt: '2026-09-23T22:00:00Z', limit: 5_000, used: 503 },
        },
      }),
    ])

    const result = await test.client.getMarketplaceBlobsByNodeId([firstId, secondId])

    expect(result).toEqual({
      kind: 'found',
      data: [
        {
          repository_node_id: firstId,
          oid: 'b'.repeat(40),
          text,
          byte_size: text.length,
          is_binary: false,
          is_truncated: false,
        },
        null,
      ],
      rateLimit: { cost: 3, remaining: 4_497, resetAt: '2026-09-23T22:00:00Z', limit: 5_000, used: 503 },
    })
    const body = JSON.parse(String(requiredTestValue(test.requests[0]).init?.body))
    expect(body).toMatchObject({ variables: { ids: [firstId, secondId] } })
    expect(body.query).toContain('query MarketplaceBlobs')
    expect(body.query).toContain('oid text isTruncated isBinary byteSize')
  })

  it('preserves marketplace blob metadata when only GraphQL Blob.text fails', async () => {
    const nodeId = 'MDEwOlJlcG9zaXRvcnkxMjk2MjY5'
    const oid = 'c'.repeat(40)
    const test = harness([
      Response.json({
        data: {
          nodes: [
            {
              id: nodeId,
              object: {
                oid,
                byteSize: 128,
                isBinary: false,
                isTruncated: false,
                text: null,
              },
            },
          ],
          rateLimit: { cost: 2, remaining: 4_498, resetAt: '2026-09-23T22:00:00Z', limit: 5_000, used: 502 },
        },
        errors: [{ type: 'SOME_FIELD_ERROR', path: ['nodes', 0, 'object', 'text'], message: 'text unavailable' }],
      }),
    ])

    const result = await test.client.getMarketplaceBlobsByNodeId([nodeId])

    expect(result).toEqual({
      kind: 'found',
      data: [
        {
          repository_node_id: nodeId,
          oid,
          text: null,
          byte_size: 128,
          is_binary: false,
          is_truncated: false,
        },
      ],
      rateLimit: { cost: 2, remaining: 4_498, resetAt: '2026-09-23T22:00:00Z', limit: 5_000, used: 502 },
    })
  })

  it('returns a marketplace GraphQL timeout after the first timed-out transport attempt', async () => {
    const nodeId = 'MDEwOlJlcG9zaXRvcnkxMjk2MjY5'
    const timeoutSignal = AbortSignal.abort(new DOMException('Timed out', 'TimeoutError'))
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutSignal)
    try {
      const test = harness([new Error('timed out'), new Error('must not retry the same marketplace content batch')])

      expect(await test.client.getMarketplaceBlobsByNodeId([nodeId])).toEqual({
        kind: 'temporary-error',
        status: null,
        reason: 'GitHub GraphQL timeout',
        failureReason: 'graphql_timeout',
        retryable: true,
      })
      expect(test.requests).toHaveLength(1)
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  it('keeps valid marketplace blobs when another node is malformed', async () => {
    const firstId = 'MDEwOlJlcG9zaXRvcnkxMjk2MjY5'
    const secondId = 'MDEwOlJlcG9zaXRvcnkxMjk2Mjcw'
    const text = JSON.stringify({ plugins: [{ name: 'first' }] })
    const test = harness([
      Response.json({
        data: {
          nodes: [
            {
              id: firstId,
              object: {
                oid: 'b'.repeat(40),
                byteSize: text.length,
                isBinary: false,
                isTruncated: false,
                text,
              },
            },
            {
              id: secondId,
              object: {
                byteSize: 10,
                isBinary: false,
                isTruncated: false,
                text: '{}',
              },
            },
          ],
          rateLimit: { cost: 2, remaining: 4_498, resetAt: '2026-09-23T22:00:00Z', limit: 5_000, used: 502 },
        },
      }),
    ])

    const result = await test.client.getMarketplaceBlobsByNodeId([firstId, secondId])

    expect(result.kind).toBe('found')
    if (result.kind !== 'found') throw new Error('Expected a successful GraphQL batch')
    expect(result.data[0]).toMatchObject({ repository_node_id: firstId, oid: 'b'.repeat(40), text })
    expect(result.data[1]).toBeNull()
  })

  it('isolates marketplace node-scoped GraphQL errors instead of failing the whole batch', async () => {
    const firstId = 'MDEwOlJlcG9zaXRvcnkxMjk2MjY5'
    const secondId = 'MDEwOlJlcG9zaXRvcnkxMjk2Mjcw'
    const text = JSON.stringify({ plugins: [{ name: 'first' }] })
    const test = harness([
      Response.json({
        data: {
          nodes: [
            {
              id: firstId,
              object: {
                oid: 'b'.repeat(40),
                byteSize: text.length,
                isBinary: false,
                isTruncated: false,
                text,
              },
            },
            null,
          ],
          rateLimit: { cost: 2, remaining: 4_498, resetAt: '2026-09-23T22:00:00Z', limit: 5_000, used: 502 },
        },
        errors: [{ type: 'SOME_NODE_ERROR', path: ['nodes', 1, 'object', 'text'], message: 'blob unavailable' }],
      }),
    ])

    const result = await test.client.getMarketplaceBlobsByNodeId([firstId, secondId])

    expect(result.kind).toBe('found')
    if (result.kind !== 'found') throw new Error('Expected a successful GraphQL batch')
    expect(result.data[0]).toMatchObject({ repository_node_id: firstId, oid: 'b'.repeat(40), text })
    expect(result.data[1]).toBeNull()
  })

  it('accepts per-node NOT_FOUND errors when the matching GraphQL node is null', async () => {
    const firstId = 'MDEwOlJlcG9zaXRvcnkxMjk2MjY5'
    const missingId = 'MDEwOlJlcG9zaXRvcnkxMjk2Mjcw'
    const test = harness([
      Response.json({
        data: {
          nodes: [
            {
              id: firstId,
              url: repo.html_url,
              name: repo.name,
              description: repo.description,
              stargazerCount: repo.stargazers_count,
              forkCount: repo.forks_count,
              pushedAt: repo.pushed_at,
              isPrivate: false,
              owner: { login: repo.owner.login, url: repo.owner.html_url },
              watchers: { totalCount: repo.subscribers_count },
              object: { oid: 'a'.repeat(40) },
            },
            null,
          ],
          rateLimit: { cost: 2, remaining: 4_500, resetAt: '2026-09-23T22:00:00Z', limit: 5_000, used: 500 },
        },
        errors: [{ type: 'NOT_FOUND', path: ['nodes', 1], message: 'Could not resolve to a node with the global id' }],
      }),
    ])

    const result = await test.client.getRepositoriesByNodeId([firstId, missingId])

    expect(result.kind).toBe('found')
    if (result.kind !== 'found') throw new Error('Expected a successful GraphQL batch')
    expect(result.data[0]).toMatchObject({ node_id: firstId, html_url: repo.html_url })
    expect(result.data[1]).toBeNull()
  })

  it('backs off exponentially for GraphQL secondary limits and does not retry permission failures', async () => {
    const secondary = harness(
      Array.from({ length: 4 }, () => Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403 })),
    )
    expect(await secondary.client.getRepositoriesByNodeId(['MDEwOlJlcG9zaXRvcnkx'])).toMatchObject({ kind: 'temporary-error' })
    expect(secondary.requests.map(({ time }) => time)).toEqual([0, 60_000, 180_000, 420_000])

    const forbidden = harness([Response.json({ message: 'Resource not accessible by integration' }, { status: 403 })])
    await expect(forbidden.client.getRepositoriesByNodeId(['MDEwOlJlcG9zaXRvcnkx'])).rejects.toBeInstanceOf(GitHubFatalError)
    expect(forbidden.requests).toHaveLength(1)
  })

  it('treats a private repository as absent from the public catalog without retrying', async () => {
    const test = harness([Response.json({ ...repo, private: true })])
    expect(await test.client.getRepository('acme', 'catalog')).toEqual({ kind: 'not-found' })
    expect(test.requests).toHaveLength(1)
  })

  it('reads raw marketplace content and preserves an empty plugins array', async () => {
    const test = harness([
      Response.json({ name: 'catalog', owner: { name: 'maintainer' }, plugins: [] }, { headers: { etag: 'W/"marketplace-v1"' } }),
    ])
    expect(await test.client.getMarketplace('acme', 'catalog')).toEqual({
      kind: 'found',
      data: { plugins: [] },
      etag: 'W/"marketplace-v1"',
    })
    expect(requiredTestValue(test.requests[0]).url).toBe(
      'https://api.github.com/repos/acme/catalog/contents/.claude-plugin/marketplace.json',
    )
    expect(requiredTestValue(test.requests[0]).init?.headers).toMatchObject({ Accept: 'application/vnd.github.raw+json' })
  })

  it('parses marketplace files larger than the Contents API base64 limit', async () => {
    const largeManifest = { name: 'catalog', owner: { name: 'maintainer' }, plugins: [], padding: 'x'.repeat(1_100_000) }
    const test = harness([manifest(largeManifest)])
    expect(await test.client.getMarketplace('acme', 'catalog')).toEqual({ kind: 'found', data: { plugins: [] } })
    expect(test.requests).toHaveLength(1)
  })

  it('uses If-None-Match and accepts a 304 marketplace response without parsing a body', async () => {
    const test = harness([new Response(null, { status: 304 })])
    expect(await test.client.getMarketplace('acme', 'catalog', 'W/"marketplace-v1"')).toEqual({
      kind: 'not-modified',
      retryCount: 0,
    })
    expect(requiredTestValue(test.requests[0]).init?.headers).toMatchObject({ 'If-None-Match': 'W/"marketplace-v1"' })
  })

  it('treats an unexpected 304 without a conditional request as a temporary error', async () => {
    const test = harness([new Response(null, { status: 304 })])
    expect(await test.client.getRepository('acme', 'catalog')).toEqual({
      kind: 'temporary-error',
      status: 304,
      reason: 'Unexpected GitHub 304 response',
      retryCount: 0,
      failureReason: 'unexpected_304',
      retryable: false,
    })
    expect(test.requests).toHaveLength(1)
  })

  it('filters marketplace entries without a name and source', async () => {
    const test = harness([
      manifest({
        name: 'catalog',
        owner: { name: 'maintainer' },
        plugins: [
          { arbitrary: true },
          { name: 'missing-source' },
          { source: './plugins/unnamed' },
          { name: 'valid', source: './plugins/valid' },
          null,
          'unexpected entry',
        ],
      }),
    ])
    const result = await test.client.getMarketplace('acme', 'catalog')
    expect(result.kind).toBe('found')
    if (result.kind === 'found') expect(result.data.plugins).toEqual([{ name: 'valid', source: './plugins/valid' }])
  })

  it.each([
    { name: 'catalog', owner: { name: 'maintainer' }, plugins: {} },
    { name: 'catalog', owner: {}, plugins: [] },
    { name: 'catalog', plugins: [] },
  ])('rejects a marketplace with missing root data', async (input) => {
    const test = harness([manifest(input)])
    const result = await test.client.getMarketplace('acme', 'catalog')
    expect(result).toMatchObject({ kind: 'invalid-content', failure: 'invalid-manifest', retryCount: 0 })
    expect(test.requests).toHaveLength(1)
  })

  it('returns definitive 404 without a retry for both enrichment endpoints', async () => {
    const test = harness([new Response('', { status: 404 }), new Response('', { status: 404 })])
    expect(await test.client.getRepository('acme', 'catalog')).toEqual({ kind: 'not-found', retryCount: 0 })
    expect(await test.client.getMarketplace('acme', 'catalog')).toEqual({ kind: 'not-found', retryCount: 0 })
    expect(test.requests).toHaveLength(2)
  })

  it.each([() => new Response('%%%'), () => new Response('not json'), () => new Response(new Uint8Array([0xff])), () => new Response('')])(
    'returns malformed marketplace JSON without retries',
    async (response) => {
      const test = harness([response()])
      const result = await test.client.getMarketplace('acme', 'catalog')
      expect(result).toMatchObject({ kind: 'invalid-content', failure: 'invalid-json', retryCount: 0 })
      expect(test.requests).toHaveLength(1)
    },
  )

  it('retries when reading a marketplace response body fails', async () => {
    const brokenBody = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('stream read failed'))
        },
      }),
    )
    const test = harness([brokenBody, manifest({ name: 'catalog', owner: { name: 'maintainer' }, plugins: [] })])

    expect(await test.client.getMarketplace('acme', 'catalog')).toMatchObject({ kind: 'found', data: { plugins: [] } })
    expect(test.requests).toHaveLength(2)
  })

  it('retries transient requests at most twice with typed retry reasons', async () => {
    const test = harness([new Error('test-secret'), new Response('', { status: 503 }), new Response('', { status: 502 })])
    const result = await test.client.getMarketplace('acme', 'catalog')
    expect(result).toMatchObject({ kind: 'temporary-error', retryCount: 2, failureReason: 'server_5xx', retryable: true })
    expect(test.requests).toHaveLength(3)
    expect(test.logs).toContainEqual(expect.objectContaining({ bucket: 'core', retryReason: 'network' }))
    expect(test.logs).toContainEqual(expect.objectContaining({ bucket: 'core', retryReason: 'server_5xx' }))
  })

  it('supports one-attempt REST calls for the crawler first pass', async () => {
    const test = harness([new Response('', { status: 503 })])
    expect(await test.client.getRepository('acme', 'catalog', undefined, { maxAttempts: 1 })).toMatchObject({
      kind: 'temporary-error',
      retryCount: 0,
      failureReason: 'server_5xx',
      retryable: true,
    })
    expect(test.requests).toHaveLength(1)
  })

  it('preserves Retry-After as a deferred retry deadline for one-attempt 5xx calls', async () => {
    const test = harness([new Response('', { status: 503, headers: { 'retry-after': '30' } })])

    expect(await test.client.getRepository('acme', 'catalog', undefined, { maxAttempts: 1 })).toMatchObject({
      kind: 'temporary-error',
      retryCount: 0,
      failureReason: 'server_5xx',
      retryable: true,
      retryAt: 30_000,
    })
    expect(test.time).toBe(0)
    await expect(test.client.waitUntil(30_000)).resolves.toBe(30_000)
    expect(test.time).toBe(30_000)
  })

  it('waits for primary reset from quota headers on the next core request', async () => {
    const test = harness([
      Response.json(repo, { headers: { 'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '100' } }),
      Response.json(repo),
    ])
    await test.client.getRepository('acme', 'catalog')
    await test.client.getRepository('acme', 'catalog')
    expect(test.requests.map((request) => request.time)).toEqual([0, 101_000])
    expect(test.logs).toContainEqual({ bucket: 'core', remaining: 0 })
  })

  it('honors a Retry-After header even when a response succeeds', async () => {
    const test = harness([Response.json(repo, { headers: { 'retry-after': '20' } }), Response.json(repo)])
    await test.client.getRepository('acme', 'catalog')
    await test.client.getRepository('acme', 'catalog')
    expect(requiredTestValue(test.requests[1]).time).toBeGreaterThanOrEqual(20_000)
  })

  it('passes an abort signal to fetch so stalled requests have a deadline', async () => {
    const test = harness([Response.json(repo)])
    await test.client.getRepository('acme', 'catalog')
    expect(requiredTestValue(test.requests[0]).init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('retries a primary-limited 403 only after reset rather than marking the repo absent', async () => {
    const test = harness([
      new Response('', {
        status: 403,
        headers: { 'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '120' },
      }),
      Response.json(repo),
    ])
    expect(await test.client.getRepository('acme', 'catalog')).toEqual({ kind: 'found', data: repo })
    expect(requiredTestValue(test.requests[1]).time).toBeGreaterThan(120_000)
  })

  it('respects Retry-After and the local budget on 429', async () => {
    const test = harness([new Response('', { status: 429, headers: { 'retry-after': '30' } }), Response.json(repo)])
    expect(await test.client.getRepository('acme', 'catalog')).toEqual({ kind: 'found', data: repo })
    expect(requiredTestValue(test.requests[1]).time).toBeGreaterThanOrEqual(30_000)
  })

  it('limits rate-limit retries to two and honors the required wait', async () => {
    const test = harness(Array.from({ length: 3 }, () => new Response('', { status: 429, headers: { 'retry-after': '30' } })))

    expect(await test.client.getRepository('acme', 'catalog')).toMatchObject({ kind: 'temporary-error', retryCount: 2 })
    expect(test.requests).toHaveLength(3)
    expect(requiredTestValue(test.requests[1]).time).toBeGreaterThanOrEqual(60_000)
  })

  it('backs off for at least a minute and increases secondary delays', async () => {
    const test = harness([
      Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403 }),
      Response.json({ message: 'You have exceeded a secondary rate limit' }, { status: 403 }),
      Response.json(repo),
    ])
    expect(await test.client.getRepository('acme', 'catalog')).toEqual({ kind: 'found', data: repo })
    expect(requiredTestValue(test.requests[1]).time - requiredTestValue(test.requests[0]).time).toBeGreaterThanOrEqual(60_000)
    expect(requiredTestValue(test.requests[2]).time - requiredTestValue(test.requests[1]).time).toBeGreaterThanOrEqual(120_000)
  })

  it('adds jitter to secondary backoff while preserving its one-minute minimum', async () => {
    const test = harness([Response.json({ message: 'secondary rate limit' }, { status: 403 }), Response.json(repo)], () => 0.5)
    expect((await test.client.getRepository('acme', 'catalog')).kind).toBe('found')
    expect(requiredTestValue(test.requests[1]).time - requiredTestValue(test.requests[0]).time).toBeGreaterThan(60_000)
  })

  it('stops global authentication and permission failures without leaking token or body', async () => {
    for (const status of [401, 403]) {
      const test = harness([
        Response.json(
          { message: 'test-secret' },
          {
            status,
            headers: status === 403 ? { 'x-ratelimit-remaining': '4000' } : {},
          },
        ),
      ])
      await expect(test.client.getRepository('acme', 'catalog')).rejects.toBeInstanceOf(GitHubFatalError)
      expect(test.requests).toHaveLength(1)
      expect(JSON.stringify(test.logs)).not.toContain('test-secret')
    }
  })

  it('treats an unmarked 403 as a permission failure, not an indefinite quota retry', async () => {
    const test = harness([new Response('', { status: 403 })])
    await expect(test.client.getRepository('acme', 'catalog')).rejects.toBeInstanceOf(GitHubFatalError)
    expect(test.requests).toHaveLength(1)
  })

  it('identifies an administratively blocked repository on HTTP 403 without terminating the crawl fatally', async () => {
    const blockedPayload = {
      message: 'Repository access blocked',
      block: {
        reason: 'private_information',
        created_at: '2026-11-03T19:00:04Z',
        html_url: 'https://github.com/tos',
      },
    }
    const test = harness([
      Response.json(blockedPayload, {
        status: 403,
      }),
    ])
    const result = await test.client.getRepository('Prekzursil', 'agent-skills-toolchain')
    expect(result).toEqual({
      kind: 'repository-blocked',
      status: 403,
      reason: 'Repository access blocked',
      blockReason: 'private_information',
      blockedAt: '2026-11-03T19:00:04Z',
      retryCount: 0,
    })
    expect(test.requests).toHaveLength(1)
  })

  it('identifies an administratively blocked repository on HTTP 403 even when Retry-After is present', async () => {
    const blockedPayload = {
      message: 'Repository access blocked',
      block: {
        reason: 'private_information',
        created_at: '2026-11-03T19:00:04Z',
        html_url: 'https://github.com/tos',
      },
    }
    const test = harness([
      Response.json(blockedPayload, {
        status: 403,
        headers: {
          'retry-after': '60',
          'x-ratelimit-remaining': '10',
        },
      }),
    ])
    const result = await test.client.getRepository('Prekzursil', 'agent-skills-toolchain')
    expect(result).toEqual({
      kind: 'repository-blocked',
      status: 403,
      reason: 'Repository access blocked',
      blockReason: 'private_information',
      blockedAt: '2026-11-03T19:00:04Z',
      retryCount: 0,
    })
    expect(test.requests).toHaveLength(1)
  })

  it('identifies an administratively blocked repository on HTTP 403 even when rate limit remaining is 0', async () => {
    const blockedPayload = {
      message: 'Repository access blocked',
      block: {
        reason: 'private_information',
        created_at: '2026-11-03T19:00:04Z',
        html_url: 'https://github.com/tos',
      },
    }
    const test = harness([
      Response.json(blockedPayload, {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
        },
      }),
    ])
    const result = await test.client.getRepository('Prekzursil', 'agent-skills-toolchain')
    expect(result).toEqual({
      kind: 'repository-blocked',
      status: 403,
      reason: 'Repository access blocked',
      blockReason: 'private_information',
      blockedAt: '2026-11-03T19:00:04Z',
      retryCount: 0,
    })
    expect(test.requests).toHaveLength(1)
  })

  it('identifies a legally restricted repository on HTTP 451 as repository-blocked', async () => {
    const test = harness([new Response('Unavailable For Legal Reasons', { status: 451 })])
    const result = await test.client.getRepository('restricted', 'repo')
    expect(result).toMatchObject({
      kind: 'repository-blocked',
      status: 451,
      reason: 'Repository access blocked',
      retryCount: 0,
    })
    expect(test.requests).toHaveLength(1)
  })

  it('recognizes plain-text HTTP 451 in confirmRepositoryRemoval as repository-blocked', async () => {
    const test = harness([
      new Response(null, { status: 404 }),
      new Response('Unavailable For Legal Reasons', { status: 451, headers: { 'content-type': 'text/plain' } }),
    ])
    const result = await test.client.checkRepository('restricted', 'repo')
    expect(result).toEqual({
      kind: 'repository-blocked',
      status: 451,
      reason: 'Repository access blocked',
      blockReason: 'Unavailable for legal reasons',
      retryCount: 0,
    })
    expect(test.requests).toHaveLength(2)
  })

  it('recognizes direct public HEAD HTTP 451 in checkRepository and confirms it through API', async () => {
    const test = harness([
      new Response(null, { status: 451 }),
      Response.json(
        { message: 'Repository access blocked', block: { reason: 'dmca', created_at: '2026-11-01T00:00:00Z' } },
        { status: 451 },
      ),
    ])
    const result = await test.client.checkRepository('restricted', 'repo')
    expect(result).toEqual({
      kind: 'repository-blocked',
      status: 451,
      reason: 'Repository access blocked',
      blockReason: 'dmca',
      blockedAt: '2026-11-01T00:00:00Z',
      retryCount: 0,
    })
    expect(test.requests).toHaveLength(2)
  })

  it('falls back to repository-blocked when direct public HEAD HTTP 451 API confirmation returns an error', async () => {
    const test = harness([new Response(null, { status: 451 }), new Response(null, { status: 500 })])
    const result = await test.client.checkRepository('restricted', 'repo')
    expect(result).toEqual({
      kind: 'repository-blocked',
      status: 451,
      reason: 'Repository access blocked',
      blockReason: 'Unavailable for legal reasons',
      retryCount: 0,
    })
    expect(test.requests).toHaveLength(2)
  })

  it('falls back to repository-blocked and avoids deletion when direct public HEAD HTTP 451 API confirmation returns 404', async () => {
    const test = harness([new Response(null, { status: 451 }), new Response(null, { status: 404 })])
    const result = await test.client.checkRepository('restricted', 'repo')
    expect(result).toEqual({
      kind: 'repository-blocked',
      status: 451,
      reason: 'Repository access blocked',
      blockReason: 'Unavailable for legal reasons',
      retryCount: 0,
    })
    expect(test.requests).toHaveLength(2)
  })

  it('falls back to repository-blocked when direct public HEAD HTTP 451 API confirmation throws a network error', async () => {
    const test = harness([new Response(null, { status: 451 }), new Error('Connection reset by peer')])
    const result = await test.client.checkRepository('restricted', 'repo')
    expect(result).toEqual({
      kind: 'repository-blocked',
      status: 451,
      reason: 'Repository access blocked',
      blockReason: 'Unavailable for legal reasons',
      retryCount: 0,
    })
    expect(test.requests).toHaveLength(2)
  })

  it('accepts FORBIDDEN repository blocked errors in GraphQL batches without failing other nodes', async () => {
    const firstId = 'MDEwOlJlcG9zaXRvcnkxMjk2MjY5'
    const blockedId = 'MDEwOlJlcG9zaXRvcnkxMjk2Mjcw'
    const test = harness([
      Response.json({
        data: {
          nodes: [
            {
              id: firstId,
              url: repo.html_url,
              name: repo.name,
              description: repo.description,
              stargazerCount: repo.stargazers_count,
              forkCount: repo.forks_count,
              pushedAt: repo.pushed_at,
              isPrivate: false,
              owner: { login: repo.owner.login, url: repo.owner.html_url },
              watchers: { totalCount: repo.subscribers_count },
              object: { oid: 'a'.repeat(40) },
            },
            null,
          ],
          rateLimit: { cost: 2, remaining: 4_500, resetAt: '2026-09-23T22:00:00Z', limit: 5_000, used: 500 },
        },
        errors: [{ type: 'FORBIDDEN', path: ['nodes', 1], message: 'Repository access blocked: Terms of Service violation' }],
      }),
    ])

    const result = await test.client.getRepositoriesByNodeId([firstId, blockedId])
    expect(result.kind).toBe('found')
    if (result.kind !== 'found') throw new Error('Expected GraphQL batch to succeed')
    expect(result.data[0]).toMatchObject({ node_id: firstId, html_url: repo.html_url })
    expect(result.data[1]).toBeNull()
  })

  it('rejects invalid search queries as global configuration errors and bounds page numbers', async () => {
    const test = harness([new Response('', { status: 422 })])
    await expect(test.client.searchCode('bad query', 1)).rejects.toBeInstanceOf(GitHubFatalError)
    await expect(test.client.searchCode('good query', 11)).rejects.toBeInstanceOf(GitHubFatalError)
    expect(test.requests).toHaveLength(1)
  })

  it('never treats a malformed search response as an empty successful page', async () => {
    const test = harness(Array.from({ length: 4 }, () => Response.json({ ...page, incomplete_results: 'false' })))
    await expect(test.client.searchCode('q', 1)).rejects.toBeInstanceOf(GitHubTemporaryError)
  })

  it('preserves retries when code search ends in 404 after a retryable failure', async () => {
    const test = harness([new Response('', { status: 503 }), new Response('', { status: 404 })])

    await expect(test.client.searchCode('q', 1)).rejects.toMatchObject({
      status: 404,
      retryCount: 1,
    })
    expect(test.requests).toHaveLength(2)
  })

  it('reports zero retries when code search returns 404 on the first attempt', async () => {
    const test = harness([new Response('', { status: 404 })])

    await expect(test.client.searchCode('q', 1)).rejects.toMatchObject({
      status: 404,
      retryCount: 0,
    })
    expect(test.requests).toHaveLength(1)
  })

  it('returns temporary-error after bounded network and 5xx retries, without exposing exception text', async () => {
    const test = harness([new Error('test-secret'), new Response('', { status: 503 }), new Response('', { status: 502 })])
    const result = await test.client.getRepository('acme', 'catalog')
    expect(result).toMatchObject({ kind: 'temporary-error', retryCount: 2 })
    expect(JSON.stringify(result)).not.toContain('test-secret')
    expect(test.requests).toHaveLength(3)
    expect(requiredTestValue(test.requests[1]).time).toBeGreaterThan(requiredTestValue(test.requests[0]).time)
  })

  it('does not classify an HTTP 200 with invalid repo fields as found', async () => {
    const test = harness(Array.from({ length: 4 }, () => Response.json({ ...repo, owner: {} })))
    expect((await test.client.getRepository('acme', 'catalog')).kind).toBe('temporary-error')
  })
})
it('preserves shutdown when GraphQL transport resolves after shutdown', async () => {
  const shutdown = new AbortController()
  const client = new GitHubClient({
    token: 'test-secret',
    signal: shutdown.signal,
    clock: { now: () => 0, sleep: async () => {} },
    fetch: (async () => {
      shutdown.abort()
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch,
  })

  await expect(client.getRepositoriesByNodeId(['MDEwOlJlcG9zaXRvcnkx'])).rejects.toMatchObject({ category: 'terminated' })
})

it('preserves shutdown after a GraphQL body is read successfully', async () => {
  const shutdown = new AbortController()
  const payload = JSON.stringify({
    data: {
      nodes: [null],
      rateLimit: { cost: 1, remaining: 4_999, resetAt: '2026-09-23T22:00:00Z', limit: 5_000, used: 1 },
    },
  })
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      shutdown.abort()
      controller.enqueue(new TextEncoder().encode(payload))
      controller.close()
    },
  })
  const client = new GitHubClient({
    token: 'test-secret',
    signal: shutdown.signal,
    clock: { now: () => 0, sleep: async () => {} },
    fetch: (async () => new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch,
  })

  await expect(client.getRepositoriesByNodeId(['MDEwOlJlcG9zaXRvcnkx'])).rejects.toMatchObject({ category: 'terminated' })
})

it('preserves shutdown while reading a GraphQL success body', async () => {
  const shutdown = new AbortController()
  const body = new ReadableStream({
    pull(controller) {
      shutdown.abort()
      controller.error(new DOMException('shutdown body read', 'AbortError'))
    },
  })
  const client = new GitHubClient({
    token: 'test-secret',
    signal: shutdown.signal,
    clock: { now: () => 0, sleep: async () => {} },
    fetch: (async () => new Response(body, { status: 200 })) as unknown as typeof fetch,
  })

  await expect(client.getRepositoriesByNodeId(['MDEwOlJlcG9zaXRvcnkx'])).rejects.toMatchObject({ category: 'terminated' })
})

it('preserves shutdown while reading a GraphQL 403 body', async () => {
  const shutdown = new AbortController()
  const body = new ReadableStream({
    pull(controller) {
      shutdown.abort()
      controller.error(new DOMException('shutdown body read', 'AbortError'))
    },
  })
  const client = new GitHubClient({
    token: 'test-secret',
    signal: shutdown.signal,
    clock: { now: () => 0, sleep: async () => {} },
    fetch: (async () => new Response(body, { status: 403, headers: { 'x-ratelimit-remaining': '1' } })) as unknown as typeof fetch,
  })

  await expect(client.getRepositoriesByNodeId(['MDEwOlJlcG9zaXRvcnkx'])).rejects.toMatchObject({ category: 'terminated' })
})

it('aborts an in-flight GraphQL request when shutdown is requested', async () => {
  const shutdown = new AbortController()
  const requestSignals: AbortSignal[] = []
  const client = new GitHubClient({
    token: 'test-secret',
    signal: shutdown.signal,
    clock: { now: () => 0, sleep: async () => {} },
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal
      if (!(signal instanceof AbortSignal)) throw new Error('Expected request abort signal')
      requestSignals.push(signal)
      return await new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
        queueMicrotask(() => shutdown.abort())
      })
    }) as unknown as typeof fetch,
  })

  await expect(client.getRepositoriesByNodeId(['MDEwOlJlcG9zaXRvcnkx'])).rejects.toMatchObject({ category: 'terminated' })
  expect(requestSignals).toHaveLength(1)
  expect(requestSignals[0]?.aborted).toBe(true)
})

it('preserves shutdown while reading a 403 response body', async () => {
  const shutdown = new AbortController()
  const body = new ReadableStream({
    pull(controller) {
      shutdown.abort()
      controller.error(new DOMException('shutdown body read', 'AbortError'))
    },
  })
  const client = new GitHubClient({
    token: 'test-secret',
    signal: shutdown.signal,
    clock: { now: () => 0, sleep: async () => {} },
    fetch: (async () => new Response(body, { status: 403, headers: { 'x-ratelimit-remaining': '1' } })) as unknown as typeof fetch,
  })

  await expect(client.getRepository('acme', 'catalog')).rejects.toMatchObject({ category: 'terminated' })
})

it('cancels a production rate-limit wait when shutdown is requested', async () => {
  const shutdown = new AbortController()
  let requests = 0
  const client = new GitHubClient({
    token: 'test-secret',
    signal: shutdown.signal,
    log: (event) => {
      if (event.waitMs !== undefined) queueMicrotask(() => shutdown.abort())
    },
    fetch: (async () => {
      requests++
      return new Response('', {
        status: 429,
        headers: { 'Retry-After': '120' },
      })
    }) as unknown as typeof fetch,
  })

  await expect(client.getRepository('acme', 'catalog')).rejects.toMatchObject({ category: 'terminated' })
  expect(requests).toBe(1)
})

it('lets an in-flight GitHub request finish but refuses to start another after shutdown', async () => {
  const shutdown = new AbortController()
  const requests: string[] = []
  const client = new GitHubClient({
    token: 'test-secret',
    signal: shutdown.signal,
    clock: { now: () => 0, sleep: async () => {} },
    fetch: (async (input: RequestInfo | URL) => {
      requests.push(String(input))
      shutdown.abort()
      return Response.json(repo)
    }) as unknown as typeof fetch,
  })

  await expect(client.getRepository('acme', 'catalog')).rejects.toMatchObject({ category: 'terminated' })
  await expect(client.getRepository('acme', 'catalog')).rejects.toMatchObject({ category: 'terminated' })
  expect(requests).toHaveLength(1)
})

it('stops transient transport failures after three total requests', async () => {
  let time = 0
  let requests = 0
  const client = new GitHubClient({
    token: 'test-secret',
    clock: {
      now: () => time,
      sleep: async (milliseconds) => {
        time += milliseconds
      },
    },
    fetch: (async () => {
      requests++
      throw new Error('offline')
    }) as unknown as typeof fetch,
  })

  expect(await client.getRepository('acme', 'catalog')).toMatchObject({ kind: 'temporary-error', retryCount: 2 })
  expect(requests).toBe(3)
})

describe('GraphQL failure classification', () => {
  const ids = ['MDEwOlJlcG9zaXRvcnkx']

  it.each([401, 422])('does not retry fatal HTTP %i responses', async (status) => {
    const test = harness([new Response(null, { status })])
    await expect(test.client.getRepositoriesByNodeId(ids)).rejects.toBeInstanceOf(GitHubFatalError)
    expect(test.requests).toHaveLength(1)
  })

  it('returns a non-retryable result for an unexpected HTTP status', async () => {
    const test = harness([new Response(null, { status: 404 })])
    expect(await test.client.getRepositoriesByNodeId(ids)).toMatchObject({
      kind: 'temporary-error',
      status: 404,
      failureReason: 'http_error',
      retryable: false,
    })
    expect(test.requests).toHaveLength(1)
  })

  it('retries transient server errors and preserves the final failure reason', async () => {
    const test = harness(Array.from({ length: 4 }, () => new Response(null, { status: 503 })))
    expect(await test.client.getRepositoriesByNodeId(ids)).toMatchObject({
      kind: 'temporary-error',
      status: 503,
      failureReason: 'server_5xx',
      retryable: true,
    })
    expect(test.requests).toHaveLength(4)
    expect(test.requests.map(({ time }) => time)).toEqual([0, 1_000, 3_000, 7_000])
  })

  it.each([
    { message: 'secondary rate limit exceeded', failureReason: 'secondary_rate_limit' },
    { message: 'API rate limit exceeded', failureReason: 'primary_rate_limit' },
  ])('retries GraphQL payload errors classified as $failureReason', async ({ message, failureReason }) => {
    const test = harness(Array.from({ length: 4 }, () => Response.json({ errors: [{ message }] })))
    expect(await test.client.getRepositoriesByNodeId(ids)).toMatchObject({
      kind: 'temporary-error',
      failureReason,
      retryable: true,
    })
    expect(test.requests).toHaveLength(4)
    if (failureReason === 'secondary_rate_limit') {
      expect(test.requests.map(({ time }) => time)).toEqual([0, 60_000, 180_000, 420_000])
    }
  })

  it.each([
    null,
    { data: { nodes: [] } },
    { errors: [{ message: 'permission denied' }] },
    { data: { nodes: [null] }, errors: [{ type: 'NOT_FOUND', path: ['nodes', 1] }] },
    { data: { nodes: [null] }, errors: [{ type: 'UNEXPECTED', path: ['nodes', 0] }] },
  ])('rejects invalid GraphQL payload %# without returning partial data', async (payload) => {
    const test = harness([Response.json(payload)])
    expect(await test.client.getRepositoriesByNodeId(ids)).toMatchObject({
      kind: 'temporary-error',
      failureReason: 'graphql_invalid_response',
      retryable: true,
    })
    expect(test.requests).toHaveLength(1)
  })

  it('reports primary HTTP rate limit exhaustion after bounded retries', async () => {
    const test = harness(
      Array.from(
        { length: 4 },
        (_, index) =>
          new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(1 + 2 * index) } }),
      ),
    )
    expect(await test.client.getRepositoriesByNodeId(ids)).toMatchObject({
      kind: 'temporary-error',
      failureReason: 'primary_rate_limit',
      retryable: true,
    })
    expect(test.requests.map(({ time }) => time)).toEqual([0, 2_000, 4_000, 6_000])
  })
})
