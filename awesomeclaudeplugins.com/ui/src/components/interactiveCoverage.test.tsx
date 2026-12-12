/** biome-ignore-all lint/style/useNamingConvention: GitHub and React test environment fields. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, mock, spyOn, vi } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { AppRouterContext, type AppRouterInstance } from 'next/dist/shared/lib/app-router-context.shared-runtime'
import { PathnameContext, SearchParamsContext } from 'next/dist/shared/lib/hooks-client-context.shared-runtime'
import { act, type ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { GitHubRepositorySchema } from '../schemas/github.schema.ts'
import type { Repo } from '../schemas/repo.schema.ts'

let createRoot: typeof import('react-dom/client').createRoot
let SearchPage: typeof import('./search/SearchPage.tsx').SearchPage
let useInstallCommand: typeof import('../hooks/useInstallCommand.ts').useInstallCommand
let InfiniteRepoGrid: typeof import('./search/InfiniteRepoGrid.tsx').InfiniteRepoGrid
let RepoPageClient: typeof import('./repo/RepoPageClient.tsx').RepoPageClient
let host: HTMLDivElement
let root: Root
const push = mock(() => {})
const replace = mock(() => {})
const router = { push, replace, refresh: () => {}, prefetch: async () => {} } as unknown as AppRouterInstance
const first = {
  id: 101,
  owner: 'team',
  repo_name: 'first',
  description: 'First plugin',
  stargazers_count: 10,
  forks_count: 2,
  subscribers_count: 1,
  plugins_count: 1,
} satisfies Repo
const second = { ...first, id: 102, repo_name: 'second', description: 'Second plugin' }
const snapshot = GitHubRepositorySchema.parse({
  name: 'first',
  default_branch: 'main',
  html_url: 'https://github.com/team/first',
  owner: { login: 'team', html_url: 'https://github.com/team' },
  description: 'Catalog snapshot',
})

beforeAll(async () => {
  GlobalRegistrator.register({ url: 'https://awesomeclaudeplugins.com/' })
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  ;({ createRoot } = await import('react-dom/client'))
  ;({ useInstallCommand } = await import('../hooks/useInstallCommand.ts'))
  ;({ SearchPage } = await import('./search/SearchPage.tsx'))
  ;({ InfiniteRepoGrid } = await import('./search/InfiniteRepoGrid.tsx'))
  ;({ RepoPageClient } = await import('./repo/RepoPageClient.tsx'))
})

beforeEach(() => {
  window.history.replaceState(null, '', '/')
  window.sessionStorage.clear()
  window.scrollTo(0, 0)
  push.mockClear()
  replace.mockClear()
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  mock.restore()
  host.remove()
})

afterAll(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: undefined })
  await GlobalRegistrator.unregister()
})

function mockFetch(implementation: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>) {
  return spyOn(globalThis, 'fetch').mockImplementation(Object.assign(implementation, { preconnect: () => {} }))
}

function isGitHubApiRequest(input: Parameters<typeof fetch>[0]) {
  const url = new URL(input instanceof Request ? input.url : String(input), window.location.origin)
  return url.hostname === 'api.github.com'
}

async function typeSearch(value: string) {
  const input = host.querySelector<HTMLInputElement>('#search')
  if (!input) throw new Error('Missing search field')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function advanceTimers(ms: number) {
  await act(async () => {
    vi.advanceTimersByTime(ms)
  })
}

async function render(node: ReactNode, search = '') {
  await act(async () => {
    root.render(
      <AppRouterContext.Provider value={router}>
        <PathnameContext.Provider value="/">
          <SearchParamsContext.Provider value={new URLSearchParams(search)}>{node}</SearchParamsContext.Provider>
        </PathnameContext.Provider>
      </AppRouterContext.Provider>
    )
  })
}

async function click(label: string) {
  const button = [...host.querySelectorAll('button')].find((item) => item.textContent?.trim() === label)
  if (!button) throw new Error(`Missing button: ${label}`)
  await act(async () => button.click())
}

function searchPage(total = 2) {
  return (
    <SearchPage initialPluginCount={2} initialRepos={[first]} initialSearchTerm="" initialSortOption="stars-desc" initialTotal={total} />
  )
}

function repoPage(overrides: Partial<Parameters<typeof RepoPageClient>[0]> = {}) {
  return (
    <RepoPageClient
      apiBaseUrl="https://api.github.com"
      owner="team"
      rawBaseUrl="https://raw.githubusercontent.com"
      repo={snapshot}
      repoName="first"
      repoPath="team/first"
      {...overrides}
    />
  )
}

it('keeps the first page after an append failure and retries the same page', async () => {
  const fetchMock = spyOn(globalThis, 'fetch')
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
  fetchMock.mockResolvedValueOnce(Response.json({ repos: [second], total: 2, pluginsCount: 2, hasMore: false }))
  await render(searchPage())
  expect(fetchMock).not.toHaveBeenCalled()
  await click('Load more')
  expect(host.textContent).toContain('First plugin')
  expect(host.textContent).toContain('Failed to load repositories')
  await click('Retry')
  expect(host.textContent).toContain('Second plugin')
  expect(host.textContent).toContain('Loaded 1 more repositories.')
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(String(fetchMock.mock.calls[0]?.[0])).toContain('page=1')
  expect(String(fetchMock.mock.calls[1]?.[0])).toContain('page=1')
})

it('replaces search results after external URL navigation and retries a failed replacement', async () => {
  const fetchMock = spyOn(globalThis, 'fetch')
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }))
  fetchMock.mockResolvedValueOnce(Response.json({ repos: [], total: 0, pluginsCount: 0, hasMore: false }))
  await render(searchPage())
  await render(searchPage(), 'q=missing&sort=forks-desc')
  expect(host.textContent).toContain('Failed to load repositories')
  expect(host.textContent).toContain('First plugin')
  await click('Retry')
  expect(host.textContent).toContain('No repositories match your search')
  expect(String(fetchMock.mock.calls[1]?.[0])).toContain('q=missing')
  expect(String(fetchMock.mock.calls[1]?.[0])).toContain('sort=forks-desc')
  expect(window.sessionStorage.getItem('last-search-url')).toBe('/?q=missing&sort=forks-desc')
})

it('normalizes an unknown sort from the address bar and records history navigation', async () => {
  const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ repos: [], total: 0, pluginsCount: 0, hasMore: false }))
  await render(searchPage(), 'sort=unsupported')
  expect(replace).toHaveBeenCalledWith('/', { scroll: false })
  await act(async () => window.dispatchEvent(new PopStateEvent('popstate')))
  expect(fetchMock).not.toHaveBeenCalled()
  await act(async () => window.dispatchEvent(new Event('pagehide')))
  expect(window.sessionStorage.getItem('catalog-scroll-positions')).not.toBeNull()
})

it('renders a successful marketplace and then live repository metadata', async () => {
  const fetchMock = mockFetch(async (input) =>
    isGitHubApiRequest(input)
      ? Response.json({ ...snapshot, description: 'Fresh GitHub description' })
      : Response.json({ name: 'catalog', owner: { name: 'team' }, plugins: [{ name: 'reviewer', source: './reviewer' }] })
  )
  await render(repoPage())
  expect(host.textContent).toContain('Fresh GitHub description')
  expect(host.textContent).toContain('reviewer')
  expect(host.textContent).not.toContain('Loading plugins...')
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('falls back to a standalone plugin after marketplace 404 and preserves the snapshot when GitHub is missing', async () => {
  mockFetch(async (input) =>
    String(input).endsWith('/plugin.json') ? Response.json({ name: 'standalone-reviewer' }) : new Response(null, { status: 404 })
  )
  await render(repoPage())
  expect(host.textContent).toContain('Catalog snapshot')
  expect(host.textContent).toContain('no longer available on GitHub')
  expect(host.textContent).toContain('standalone-reviewer')
  expect(host.textContent).toContain('View plugin.json')
})

it('reports missing manifests without presenting an install action', async () => {
  spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }))
  await render(repoPage())
  expect(host.textContent).toContain('No marketplace or standalone plugin manifest was found')
  expect(host.textContent).not.toContain('Loading plugins...')
})

it('keeps catalog standalone summaries when the manifest request is temporarily unavailable', async () => {
  mockFetch(async () => new Response(null, { status: 503 }))
  await render(repoPage({ manifestKind: 'standalone-plugin', catalogPlugins: [{ name: 'cached-reviewer' }] }))
  expect(host.textContent).toContain('Live plugin data is temporarily unavailable')
  expect(host.textContent).toContain('cached-reviewer')
  expect(host.textContent).toContain('Live GitHub data is temporarily unavailable')
})

it('retries a failed marketplace request and reports a valid empty marketplace', async () => {
  let manifestRequests = 0
  mockFetch(async (input) => {
    if (isGitHubApiRequest(input)) return Response.json(snapshot)
    manifestRequests++
    return manifestRequests === 1
      ? new Response(null, { status: 429 })
      : Response.json({ name: 'catalog', owner: { name: 'team' }, plugins: [] })
  })
  await render(repoPage())
  expect(host.textContent).toContain('request limit')
  await click('Retry')
  expect(manifestRequests).toBe(2)
  expect(host.textContent).toContain('No Claude Code plugins found')
  expect(host.textContent).not.toContain('request limit')
})

it('aborts pending live and manifest requests on unmount', async () => {
  const signals: AbortSignal[] = []
  mockFetch((_input, init) => {
    if (init?.signal) signals.push(init.signal)
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  })
  await render(repoPage())
  expect(signals).toHaveLength(2)
  await act(async () => root.render(null))
  expect(signals.every((signal) => signal.aborted)).toBe(true)
})

it('restores a saved catalog scroll position after filling the next page', async () => {
  window.sessionStorage.setItem('catalog-scroll-positions', JSON.stringify({ '/': 1200 }))
  const scroll = spyOn(window, 'scrollTo')
  const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ repos: [second], total: 2, pluginsCount: 2, hasMore: false })
  )
  await render(searchPage())
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(String(fetchMock.mock.calls[0]?.[0])).toContain('page=1')
  expect(host.textContent).toContain('Second plugin')
  expect(scroll).toHaveBeenCalledWith(0, 1200)
  expect(JSON.parse(window.sessionStorage.getItem('catalog-scroll-positions') ?? '{}')).not.toHaveProperty('/')
})

it('cancels a superseded append and ignores the stale response', async () => {
  let finishAppend: (response: Response) => void = () => {}
  let appendSignal: AbortSignal | undefined
  const fetchMock = mockFetch(async (input, init) => {
    if (String(input).includes('page=1')) {
      appendSignal = init?.signal ?? undefined
      return new Promise<Response>((resolve) => {
        finishAppend = resolve
      })
    }
    return Response.json({ repos: [], total: 0, pluginsCount: 0, hasMore: false })
  })
  await render(searchPage())
  await click('Load more')
  await render(searchPage(), 'q=new-search')
  expect(appendSignal?.aborted).toBe(true)
  await act(async () => finishAppend(Response.json({ repos: [second], total: 2, pluginsCount: 2, hasMore: false })))
  expect(host.textContent).toContain('No repositories match your search')
  expect(host.textContent).not.toContain('Second plugin')
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it('persists scroll on link navigation without letting a local search debounce override it', async () => {
  vi.useFakeTimers()
  try {
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ repos: [first], total: 1, pluginsCount: 1, hasMore: false })
    )
    await render(searchPage(1))
    await typeSearch('reviewer')
    expect(fetchMock).not.toHaveBeenCalled()
    await advanceTimers(250)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('q=reviewer')
    expect(replace).not.toHaveBeenCalled()

    const anchor = document.createElement('a')
    anchor.href = '/team/first'
    anchor.addEventListener('click', (event) => event.preventDefault())
    host.append(anchor)
    window.scrollTo(0, 270)
    await act(async () => anchor.click())
    expect(JSON.parse(window.sessionStorage.getItem('catalog-scroll-positions') ?? '{}')).toHaveProperty('/', 270)
    await advanceTimers(550)
    expect(replace).not.toHaveBeenCalled()
    anchor.remove()
  } finally {
    vi.useRealTimers()
  }
})

it('rearms intersection pagination only after scrolling beyond a settled load', async () => {
  const NativeObserver = globalThis.IntersectionObserver
  let intersect = () => {}
  class TestObserver extends NativeObserver {
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      super(callback, options)
      intersect = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this)
    }
  }
  globalThis.IntersectionObserver = TestObserver
  const loadMore = mock(() => {})
  const clock = spyOn(Date, 'now').mockReturnValue(10_000)
  const grid = (pendingLoad: 'append' | 'replace' | null, items: Repo[] = [first], replaceCompletion = 0) => (
    <InfiniteRepoGrid hasMore items={items} onLoadMore={loadMore} pendingLoad={pendingLoad} replaceCompletion={replaceCompletion} />
  )
  try {
    await render(grid(null))
    await act(async () => {
      intersect()
      intersect()
    })
    expect(loadMore).toHaveBeenCalledTimes(1)
    await render(grid('append'))
    await render(grid(null, [first, second]))
    await act(async () => intersect())
    expect(loadMore).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('Loaded 1 more repositories.')
    const footer = host.querySelector('button')?.parentElement
    const loadButton = [...host.querySelectorAll('button')].find((button) => button.textContent === 'Load more')
    const target = loadButton?.parentElement ?? footer
    if (!target) throw new Error('Missing pagination target')
    spyOn(target, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 100))
    clock.mockReturnValue(11_000)
    await act(async () => {
      window.scrollTo(0, window.scrollY + 100)
      window.dispatchEvent(new Event('scroll'))
    })
    expect(loadMore).toHaveBeenCalledTimes(2)
    await render(grid('replace', [first, second]))
    await render(grid(null, [second], 1))
    expect(host.textContent).toContain('Repository results updated.')
  } finally {
    globalThis.IntersectionObserver = NativeObserver
  }
})

it('shows invalid manifest entries while keeping valid plugins available', async () => {
  mockFetch(async (input) =>
    isGitHubApiRequest(input)
      ? Response.json(snapshot)
      : Response.json({
          name: 'catalog',
          owner: { name: 'team' },
          plugins: [
            { name: 'reviewer', source: './reviewer' },
            { name: '', source: './invalid' },
          ],
        })
  )
  await render(repoPage())
  expect(host.textContent).toContain('reviewer')
  expect(host.textContent).toContain('1 invalid plugin entry was skipped.')
})

it('copies a marketplace command and reports clipboard rejection', async () => {
  const write = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
  await render(searchPage(1))
  const button = host.querySelector<HTMLButtonElement>('[aria-label="Copy marketplace command"]')
  if (!button) throw new Error('Missing copy button')
  await act(async () => button.click())
  expect(write).toHaveBeenCalledWith('/plugin marketplace add team/first')
  expect(button.getAttribute('aria-label')).toBe('Marketplace command copied')
  write.mockRejectedValueOnce(new Error('permission denied'))
  await act(async () => button.click())
  expect(host.textContent).toContain('Unable to copy the marketplace command')
})

function Install({ verified }: { verified: boolean }) {
  const { handleCopyClick, copyError, isCopied, installCommand } = useInstallCommand(
    verified ? { pluginName: 'reviewer', marketplaceName: 'catalog', repoPath: 'team/first' } : { pluginName: 'reviewer' }
  )
  return (
    <div>
      <button onClick={handleCopyClick} type="button">
        Copy
      </button>
      <p>{installCommand}</p>
      <p>{isCopied ? 'Copied' : (copyError ?? '')}</p>
    </div>
  )
}

it('copies verified install commands and refuses unverified names', async () => {
  vi.useFakeTimers()
  try {
    const write = spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined)
    await render(<Install verified={false} />)
    await click('Copy')
    expect(write).not.toHaveBeenCalled()
    await render(<Install verified />)
    await click('Copy')
    expect(write).toHaveBeenCalledWith('/plugin install reviewer --marketplace team/first')
    expect(host.textContent).toContain('Copied')
    await advanceTimers(1999)
    expect(host.textContent).toContain('Copied')
    await advanceTimers(1)
    expect(host.textContent).not.toContain('Copied')
    write.mockRejectedValueOnce(new Error('permission denied'))
    await click('Copy')
    expect(host.textContent).toContain('Unable to copy the install command')
  } finally {
    vi.useRealTimers()
  }
})

it('focuses search from a fragment and applies typed text to the catalog and address bar', async () => {
  vi.useFakeTimers()
  try {
    window.history.replaceState(null, '', '/#search')
    const fetchMock = spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ repos: [], total: 0, pluginsCount: 0, hasMore: false }))
    await render(searchPage(1))
    const input = host.querySelector<HTMLInputElement>('#search')
    if (!input) throw new Error('Missing search field')
    expect(document.activeElement).toBe(input)
    await typeSearch('reviewer')
    await advanceTimers(249)
    expect(fetchMock).not.toHaveBeenCalled()
    await advanceTimers(1)
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('q=reviewer')
    expect(replace).not.toHaveBeenCalled()
    await advanceTimers(499)
    expect(replace).not.toHaveBeenCalled()
    await advanceTimers(1)
    expect(replace).toHaveBeenCalledWith('/?q=reviewer', { scroll: false })
    expect(replace).toHaveBeenCalledTimes(1)
  } finally {
    vi.useRealTimers()
  }
})
