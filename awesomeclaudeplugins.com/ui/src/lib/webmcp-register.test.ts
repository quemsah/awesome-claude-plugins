import { afterEach, expect, it, vi } from 'bun:test'
import { browsePlugins, installWebMcp, searchPlugins } from '../components/common/WebMcp.tsx'
import { setEnvironment } from '../test/environment.ts'
import { objectSchema, registerTools } from './webmcp-register.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

type DomGlobalKey = 'window' | 'document' | 'navigator'

function withDomGlobals<T>(values: Partial<Record<DomGlobalKey, object | undefined>>, fn: () => T): T {
  const keys: DomGlobalKey[] = ['window', 'document', 'navigator']
  const originals = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  for (const key of keys) {
    const value = values[key]
    if (value === undefined) Reflect.deleteProperty(globalThis, key)
    else Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  try {
    return fn()
  } finally {
    for (const [index, key] of keys.entries()) {
      const original = originals[index]
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}

async function withDomGlobalsAsync<T>(values: Partial<Record<DomGlobalKey, object | undefined>>, fn: () => Promise<T>): Promise<T> {
  const keys: DomGlobalKey[] = ['window', 'document', 'navigator']
  const originals = keys.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  for (const key of keys) {
    const value = values[key]
    if (value === undefined) Reflect.deleteProperty(globalThis, key)
    else Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  try {
    return await fn()
  } finally {
    for (const [index, key] of keys.entries()) {
      const original = originals[index]
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}

it('rejects invalid search and pagination arguments before fetching', () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch')
  for (const input of [
    {},
    { query: '  ' },
    { query: 'a'.repeat(33) },
    { query: 123 },
    { query: 'test', page: -1 },
    { query: 'test', page: 1001 },
    { query: 'test', pageSize: 0 },
    { query: 'test', pageSize: 31 },
    { query: 'test', sort: null },
    { query: 'test', sort: 'invalid' },
  ]) {
    expect(() => searchPlugins(input)).toThrow()
  }
  expect(() => searchPlugins(undefined as unknown as Record<string, unknown>)).toThrow('Invalid text argument')
  expect(() => browsePlugins({ pageSize: 31 })).toThrow()
  expect(() => browsePlugins({ page: 1.5 })).toThrow()
  expect(() => browsePlugins({ sort: 'invalid' })).toThrow()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('uses the public API with normalized query, padded trim, pagination, defaults and HTTP error handling', async () => {
  const maxQuery = 'a'.repeat(32)
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(JSON.stringify({ total: 1 })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ total: 2 })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ total: 3 })))
    .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
  const { signal } = new AbortController()

  expect(await searchPlugins({ query: '  a & b  ', sort: 'forks-desc', page: 2, pageSize: 5 }, signal)).toEqual({ data: { total: 1 } })
  expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/catalog?q=a+%26+b&sort=forks-desc&page=2&pageSize=5', {
    credentials: 'omit',
    redirect: 'error',
    headers: { accept: 'application/json' },
    signal,
  })

  expect(await searchPlugins({ query: `  ${maxQuery}  ` })).toEqual({ data: { total: 2 } })
  expect(fetchMock).toHaveBeenNthCalledWith(2, `/api/catalog?q=${maxQuery}&sort=stars-desc&page=0&pageSize=10`, {
    credentials: 'omit',
    redirect: 'error',
    headers: { accept: 'application/json' },
    signal: null,
  })

  expect(await browsePlugins()).toEqual({ data: { total: 3 } })
  expect(fetchMock).toHaveBeenNthCalledWith(3, '/api/catalog?q=&sort=stars-desc&page=0&pageSize=10', {
    credentials: 'omit',
    redirect: 'error',
    headers: { accept: 'application/json' },
    signal: null,
  })

  await expect(browsePlugins({})).rejects.toThrow('Public API returned HTTP 429')
})

type LegacyRegisteredTool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: { readOnlyHint: boolean; untrustedContentHint: boolean }
  execute: (input: unknown, options?: { signal: AbortSignal }) => Promise<{ content: { type: string; text: string }[] }>
}

type ModernRegisteredTool = {
  name: string
  naturalLanguageProperties: {
    description: string
    inputSchema: Record<string, unknown>
    outputSchema: { type: string }
    annotations: { readOnlyHint: boolean; untrustedContentHint: boolean }
  }
  execute: (input: unknown, options?: { signal: AbortSignal }) => Promise<unknown>
}

it('registers safely across missing globals and all WebMCP registrar variants', async () => {
  const execute = vi.fn((_input: Record<string, unknown>, _signal?: AbortSignal) => ({ total: 1 }))
  const tools = [{ name: 'search_plugins', description: 'Search', inputSchema: objectSchema({}), execute }]

  // SSR / missing globals and missing registrar must no-op without throwing.
  withDomGlobals({}, () => {
    registerTools(tools, new AbortController().signal)
  })
  withDomGlobals({ window: {}, document: {}, navigator: {} }, () => {
    registerTools(tools, new AbortController().signal)
    const preAborted = new AbortController()
    preAborted.abort()
    registerTools(tools, preAborted.signal)
  })
  expect(execute).not.toHaveBeenCalled()

  // Modern window.toolManager
  await withDomGlobalsAsync({ window: {}, document: {}, navigator: {} }, async () => {
    const registerTool = vi.fn((_tool: ModernRegisteredTool, _options: { signal: AbortSignal }) => {})
    Object.defineProperty(globalThis, 'window', { value: { toolManager: { registerTool } }, configurable: true, writable: true })

    const lifecycle = new AbortController()
    const execution = new AbortController()
    registerTools(tools, lifecycle.signal)

    const call = registerTool.mock.calls[0]
    if (!call) throw new Error('Expected modern tool registration')
    const [registered, options] = call
    expect(registered.name).toBe('search_plugins')
    expect(registered.naturalLanguageProperties).toEqual({
      description: 'Search',
      inputSchema: objectSchema({}),
      outputSchema: { type: 'object' },
      annotations: { readOnlyHint: true, untrustedContentHint: true },
    })
    expect(options.signal).toBe(lifecycle.signal)

    expect(await registered.execute({}, { signal: execution.signal })).toEqual({ total: 1 })
    const forwardedSignal = execute.mock.calls[0]?.[1]
    expect(forwardedSignal).toBeInstanceOf(AbortSignal)
    expect(forwardedSignal?.aborted).toBe(false)

    execution.abort()
    expect(forwardedSignal?.aborted).toBe(true)
    await expect(registered.execute({}, { signal: execution.signal })).rejects.toThrow('Tool execution cancelled')

    lifecycle.abort()
    expect(options.signal.aborted).toBe(true)
    await expect(registered.execute({})).rejects.toThrow('Tool execution cancelled')
  })

  // Legacy document.modelContext and navigator.modelContext
  for (const hostKey of ['document', 'navigator'] as const) {
    execute.mockClear()
    await withDomGlobalsAsync({ window: {}, document: {}, navigator: {} }, async () => {
      const registerTool = vi.fn((_tool: LegacyRegisteredTool, _options: { signal: AbortSignal }) => {})
      Object.defineProperty(globalThis, hostKey, { value: { modelContext: { registerTool } }, configurable: true, writable: true })

      const lifecycle = new AbortController()
      registerTools(tools, lifecycle.signal)

      const call = registerTool.mock.calls[0]
      if (!call) throw new Error(`Expected ${hostKey}.modelContext tool registration`)
      const [registered, options] = call
      expect(registered.name).toBe('search_plugins')
      expect(registered.annotations).toEqual({ readOnlyHint: true, untrustedContentHint: true })
      expect(options.signal).toBe(lifecycle.signal)

      expect(await registered.execute(undefined)).toEqual({
        content: [{ type: 'text', text: JSON.stringify({ total: 1 }) }],
      })
      expect(execute).toHaveBeenLastCalledWith({}, lifecycle.signal)

      lifecycle.abort()
      await expect(registered.execute({})).rejects.toThrow('Tool execution cancelled')
    })
  }
})

it('validates runtime input objects, required keys, and additionalProperties: false', async () => {
  const execute = vi.fn(() => ({ ok: true }))
  const tools = [
    {
      name: 'search_plugins',
      description: 'Search',
      inputSchema: objectSchema({ query: { type: 'string' } }, ['query']),
      execute,
    },
    {
      name: 'browse_plugins',
      description: 'Browse',
      inputSchema: objectSchema({ sort: { type: 'string' } }),
      execute,
    },
  ]

  await withDomGlobalsAsync({ window: {}, document: {}, navigator: {} }, async () => {
    const registerTool = vi.fn((_tool: ModernRegisteredTool, _options: { signal: AbortSignal }) => {})
    Object.defineProperty(globalThis, 'window', { value: { toolManager: { registerTool } }, configurable: true, writable: true })
    registerTools(tools, new AbortController().signal)

    const searchTool = registerTool.mock.calls[0]?.[0]
    const browseTool = registerTool.mock.calls[1]?.[0]
    if (!(searchTool && browseTool)) throw new Error('Expected both tools to be registered')

    await expect(searchTool.execute('bad')).rejects.toThrow('Expected object arguments')
    await expect(searchTool.execute(['bad'])).rejects.toThrow('Expected object arguments')
    await expect(searchTool.execute(42)).rejects.toThrow('Expected object arguments')
    await expect(searchTool.execute(undefined)).rejects.toThrow('Missing required argument: query')
    await expect(searchTool.execute(null)).rejects.toThrow('Missing required argument: query')
    await expect(searchTool.execute({})).rejects.toThrow('Missing required argument: query')
    await expect(searchTool.execute({ query: 'claude', extra: true })).rejects.toThrow('Unexpected argument: extra')

    await expect(browseTool.execute({ unknown: 'value' })).rejects.toThrow('Unexpected argument: unknown')
    expect(await browseTool.execute(undefined)).toEqual({ ok: true })
    expect(await browseTool.execute(null)).toEqual({ ok: true })
    expect(execute).toHaveBeenCalledTimes(2)
  })
})

it('combines lifecycle and execution signals via fallback when AbortSignal.any is unavailable', async () => {
  const anyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
  Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true })

  try {
    await withDomGlobalsAsync({ window: {}, document: {}, navigator: {} }, async () => {
      const registerTool = vi.fn((_tool: ModernRegisteredTool, _options: { signal: AbortSignal }) => {})
      Object.defineProperty(globalThis, 'window', { value: { toolManager: { registerTool } }, configurable: true, writable: true })

      let capturedSignal: AbortSignal | undefined
      let resolvePending: (() => void) | undefined
      const tools = [
        {
          name: 'pending',
          description: 'Pending',
          inputSchema: objectSchema({}),
          execute: (_input: Record<string, unknown>, signal?: AbortSignal) => {
            capturedSignal = signal
            return new Promise<object>((resolve) => {
              resolvePending = () => resolve({ done: true })
            })
          },
        },
      ]

      const lifecycle = new AbortController()
      const execution = new AbortController()
      registerTools(tools, lifecycle.signal)
      const registered = registerTool.mock.calls[0]?.[0]
      if (!registered) throw new Error('Expected tool registration')

      const inFlight = registered.execute({}, { signal: execution.signal })
      expect(capturedSignal?.aborted).toBe(false)
      lifecycle.abort()
      expect(capturedSignal?.aborted).toBe(true)
      resolvePending?.()
      expect(await inFlight).toEqual({ done: true })

      // Also verify execution-signal abort path in fallback mode.
      const lifecycle2 = new AbortController()
      const execution2 = new AbortController()
      registerTools(tools, lifecycle2.signal)
      const registered2 = registerTool.mock.calls[1]?.[0]
      if (!registered2) throw new Error('Expected second tool registration')

      const inFlight2 = registered2.execute({}, { signal: execution2.signal })
      expect(capturedSignal?.aborted).toBe(false)
      execution2.abort()
      expect(capturedSignal?.aborted).toBe(true)
      resolvePending?.()
      expect(await inFlight2).toEqual({ done: true })
    })
  } finally {
    if (anyDescriptor) Object.defineProperty(AbortSignal, 'any', anyDescriptor)
    else Reflect.deleteProperty(AbortSignal, 'any')
  }
})

it('handles synchronous and asynchronous registerTool errors without throwing', async () => {
  const tools = [{ name: 'search_plugins', description: 'Search', inputSchema: objectSchema({}), execute: () => ({}) }]
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

  const restoreDev = setEnvironment([['NODE_ENV', 'development']])
  try {
    await withDomGlobalsAsync({ window: {}, document: {}, navigator: {} }, async () => {
      const registerTool = vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error('sync disabled')
        })
        .mockImplementationOnce(() => Promise.reject(new Error('async rejected')))
      Object.defineProperty(globalThis, 'window', { value: { toolManager: { registerTool } }, configurable: true, writable: true })

      registerTools(tools, new AbortController().signal)
      registerTools(tools, new AbortController().signal)
      await Promise.resolve()
      expect(warnSpy).toHaveBeenCalledTimes(2)
    })
  } finally {
    restoreDev()
  }

  warnSpy.mockClear()
  const restoreProd = setEnvironment([['NODE_ENV', 'production']])
  try {
    await withDomGlobalsAsync({ window: {}, document: {}, navigator: {} }, async () => {
      const registerTool = vi.fn(() => {
        throw new Error('disabled in production')
      })
      Object.defineProperty(globalThis, 'window', { value: { toolManager: { registerTool } }, configurable: true, writable: true })
      registerTools(tools, new AbortController().signal)
      expect(warnSpy).not.toHaveBeenCalled()
    })
  } finally {
    restoreProd()
  }
})

it('installWebMcp registers search_plugins and browse_plugins and cancels in-flight fetch on cleanup', async () => {
  let capturedFetchSignal: AbortSignal | null | undefined
  const pendingFetch = Object.assign(
    (_url: URL | RequestInfo, init?: RequestInit) => {
      capturedFetchSignal = init?.signal
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('Fetch aborted')), { once: true })
      })
    },
    { preconnect: fetch.preconnect }
  )
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(JSON.stringify({ total: 5, repos: [] })))
    .mockImplementationOnce(pendingFetch)

  await withDomGlobalsAsync({ window: {}, document: {}, navigator: {} }, async () => {
    const registerTool = vi.fn((_tool: LegacyRegisteredTool, _options: { signal: AbortSignal }) => {})
    Object.defineProperty(globalThis, 'navigator', { value: { modelContext: { registerTool } }, configurable: true, writable: true })

    const cleanup = installWebMcp()
    expect(registerTool).toHaveBeenCalledTimes(2)

    const searchEntry = registerTool.mock.calls[0]
    const browseEntry = registerTool.mock.calls[1]
    if (!(searchEntry && browseEntry)) throw new Error('Expected search_plugins and browse_plugins registrations')

    const [searchTool, searchOptions] = searchEntry
    const [browseTool, browseOptions] = browseEntry
    expect(searchTool.name).toBe('search_plugins')
    expect(browseTool.name).toBe('browse_plugins')
    expect(searchOptions.signal).toBe(browseOptions.signal)

    const searchProperties = searchTool.inputSchema.properties as Record<string, { description?: string }>
    expect(searchProperties.query).toMatchObject({ minLength: 1, maxLength: 32 })
    expect(searchProperties.page).toMatchObject({ minimum: 0, maximum: 1000 })
    expect(searchProperties.pageSize).toMatchObject({ minimum: 1, maximum: 30 })
    expect(searchProperties.query?.description).toContain('2+ character')
    expect(searchProperties.page?.description).toContain('0-based')

    expect(await browseTool.execute(undefined)).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ data: { total: 5, repos: [] } }) }],
    })
    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/catalog?q=&sort=stars-desc&page=0&pageSize=10', {
      credentials: 'omit',
      redirect: 'error',
      headers: { accept: 'application/json' },
      signal: browseOptions.signal,
    })

    // Trigger an in-flight search_plugins call and verify cleanup aborts its fetch signal.
    const inFlightSearch = searchTool.execute({ query: '  mcp  ' })
    expect(capturedFetchSignal?.aborted).toBe(false)

    cleanup()
    expect(browseOptions.signal.aborted).toBe(true)
    expect(capturedFetchSignal?.aborted).toBe(true)
    await expect(inFlightSearch).rejects.toThrow('Fetch aborted')
    await expect(browseTool.execute(undefined)).rejects.toThrow('Tool execution cancelled')
  })
})
