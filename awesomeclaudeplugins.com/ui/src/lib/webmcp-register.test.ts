import { afterEach, expect, it, vi } from 'bun:test'
import { browsePlugins, searchPlugins } from '../components/common/WebMcp.tsx'
import { objectSchema, registerTools } from './webmcp-register.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

it('rejects invalid search and pagination arguments before fetching', () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch')
  for (const input of [{}, { query: '  ' }, { query: 'a'.repeat(33) }, { query: 'test', page: -1 }, { query: 'test', sort: null }]) {
    expect(() => searchPlugins(input)).toThrow()
  }
  expect(() => browsePlugins({ pageSize: 31 })).toThrow()
  expect(fetchMock).not.toHaveBeenCalled()
})

it('uses the public API with normalized query, pagination and cancellation', async () => {
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(JSON.stringify({ total: 1 })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ total: 1 })))
  const { signal } = new AbortController()

  expect(await searchPlugins({ query: '  a & b  ', sort: 'forks-desc', page: 2, pageSize: 5 }, signal)).toEqual({ data: { total: 1 } })
  expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/catalog?q=a+%26+b&sort=forks-desc&page=2&pageSize=5', {
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal,
  })
  await browsePlugins({})
  expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/catalog?q=&sort=stars-desc&page=0&pageSize=10', {
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal: null,
  })
})

type RegisteredTool = {
  execute: (input: unknown, options?: { signal: AbortSignal }) => Promise<unknown>
}

it('registers safely and forwards cancellation in both API versions', async () => {
  const globals = ['window', 'document', 'navigator'] as const
  const originals = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key))
  const execute = vi.fn((_input: Record<string, unknown>, _signal?: AbortSignal) => ({ total: 1 }))
  const tools = [{ name: 'search_plugins', description: 'Search', inputSchema: objectSchema({}), execute }]
  const setGlobal = (key: (typeof globals)[number], value: object) =>
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })

  try {
    setGlobal('window', {})
    setGlobal('document', {})
    setGlobal('navigator', {})
    registerTools(tools, new AbortController().signal)
    expect(execute).not.toHaveBeenCalled()

    for (const modern of [true, false]) {
      const registerTool = vi.fn((_tool: RegisteredTool, _options: { signal: AbortSignal }) => {})
      setGlobal('window', modern ? { toolManager: { registerTool } } : {})
      setGlobal('document', modern ? {} : { modelContext: { registerTool } })
      const lifecycle = new AbortController()
      const execution = new AbortController()

      registerTools(tools, lifecycle.signal)
      const call = registerTool.mock.calls[0]
      if (!call) throw new Error('Expected tool registration')
      const [registered, options] = call
      expect(options.signal).toBe(lifecycle.signal)
      await registered.execute({}, { signal: execution.signal })
      expect(execute).toHaveBeenLastCalledWith({}, execution.signal)

      execution.abort()
      await expect(registered.execute({}, { signal: execution.signal })).rejects.toThrow('Tool execution cancelled')
      lifecycle.abort()
      expect(options.signal.aborted).toBe(true)
      await expect(registered.execute({})).rejects.toThrow('Tool execution cancelled')
    }
  } finally {
    for (const [index, key] of globals.entries()) {
      const original = originals[index]
      if (original) Object.defineProperty(globalThis, key, original)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
