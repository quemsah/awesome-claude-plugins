/** biome-ignore-all lint/correctness/useExhaustiveDependencies: _replaceRetry reruns a failed replacement request. */

'use client'

import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useDebouncedCallback } from 'use-debounce'
import { trackEvent } from '../../lib/analytics.ts'
import { CATALOG_PAGE_SIZE } from '../../lib/catalogPagination.ts'
import { type CatalogRequestKind, mayStartCatalogRequest } from '../../lib/catalogRequestSlot.ts'
import {
  catalogScrollKey,
  clearScrollPosition,
  isCatalogListPath,
  readScrollPosition,
  saveScrollPosition,
} from '../../lib/catalogScroll.ts'
import { optionalSessionStorage } from '../../lib/optionalSessionStorage.ts'
import { buildSearchUrl, type PendingCatalogLoad, parseSortOption } from '../../lib/searchState.ts'
import type { SortOption } from '../../lib/sortOptions.ts'
import type { Repo } from '../../schemas/repo.schema.ts'
import { PendingSearchUrls } from './pendingSearchUrls.ts'
import { RepoList } from './RepoList.tsx'
import { SearchControls } from './SearchControls.tsx'

interface SearchPageProps {
  initialRepos: readonly Repo[]
  initialPluginCount: number
  initialSearchTerm: string
  initialSortOption: SortOption
  initialTotal: number
}

type CatalogApiResponse = {
  hasMore: boolean
  pluginsCount: number
  repos: Repo[]
  total: number
}

/**
 * Filling the grid back to a remembered offset is one catalog request per page, and the endpoint
 * rate limits each client, so restoration stops after this many pages and lets the scroll clamp.
 */
const MAX_RESTORE_FILL_PAGES = 10

export function SearchPage({ initialPluginCount, initialRepos, initialSearchTerm, initialSortOption, initialTotal }: SearchPageProps) {
  const pathname = usePathname()
  const router = useRouter()
  const searchParams = useSearchParams()
  const [sortOption, setSortOption] = useState<SortOption>(parseSortOption(initialSortOption))
  const [searchTerm, setSearchTerm] = useState(initialSearchTerm)
  const [navigationVersion, setNavigationVersion] = useState(0)
  const [repos, setRepos] = useState<readonly Repo[]>(initialRepos)
  const [pluginsCount, setPluginsCount] = useState(initialPluginCount)
  const [total, setTotal] = useState(initialTotal)
  const [hasMore, setHasMore] = useState(initialTotal > initialRepos.length)
  const [pendingLoad, setPendingLoad] = useState<PendingCatalogLoad>(null)
  const [replaceCompletion, setReplaceCompletion] = useState(0)
  const [failedLoad, setFailedLoad] = useState<PendingCatalogLoad>(null)
  const [_replaceRetry, setReplaceRetry] = useState(0)
  const lastNoResultsQuery = useRef<string | null>(null)
  const initialRequest = useRef(true)
  const nextPage = useRef(1)
  const loadingController = useRef<AbortController | null>(null)
  // Which request owns the single catalog slot, claimed at dispatch rather than at commit. `pendingLoad`
  // only reaches the grid on the next render, and a pagination trigger firing inside that gap used to
  // read "nothing in flight", abort the running replacement and append onto the list it was replacing.
  const inFlightCatalogRequest = useRef<CatalogRequestKind | null>(null)
  const pendingScrollRestore = useRef<{ attempts: number; scrollY: number; url: string } | null>(null)
  const pendingSearchUrls = useRef(new PendingSearchUrls())

  const reportNoResults = useCallback((query: string, count: number) => {
    const normalized = query.trim()
    if (!normalized || count > 0) {
      lastNoResultsQuery.current = null
      return
    }
    if (lastNoResultsQuery.current === normalized) return
    lastNoResultsQuery.current = normalized
    trackEvent('search_no_results')
  }, [])

  const updateSearchUrl = useCallback(
    (nextSearchTerm: string, nextSortOption: SortOption, mode: 'push' | 'replace' = 'push') => {
      const currentSearch = searchParams.size > 0 ? `?${searchParams}` : ''
      const nextUrl = buildSearchUrl(pathname, currentSearch, {
        searchTerm: nextSearchTerm,
        sortOption: nextSortOption,
      })

      // Even if the browser still shows this URL, an older in-flight router write may change it.
      if (nextUrl !== `${pathname}${currentSearch}` || pendingSearchUrls.current.hasPendingDifferentFrom(nextUrl)) {
        pendingSearchUrls.current.track(nextUrl)
        router[mode](nextUrl, { scroll: false })
      }
      optionalSessionStorage.setItem('last-search-url', nextUrl)
    },
    [pathname, router, searchParams]
  )

  // The address bar lags the results on purpose: each write is a router round trip that re-renders the
  // server component. It resolves the state when it fires rather than when typing queued it, so a sort
  // option chosen during the wait cannot be written back out by an outdated snapshot.
  const debouncedReplaceSearchUrl = useDebouncedCallback(() => {
    updateSearchUrl(searchTerm, sortOption, 'replace')
  }, 500)

  const handleSearchChange = useCallback(
    (nextSearchTerm: string) => {
      setSearchTerm(nextSearchTerm)
      debouncedReplaceSearchUrl()
    },
    [debouncedReplaceSearchUrl]
  )

  const handleSortChange = useCallback(
    (nextSortOption: SortOption) => {
      // The immediate write below is the newest view of the state, so it supersedes a queued one.
      debouncedReplaceSearchUrl.cancel()
      setSortOption(nextSortOption)
      updateSearchUrl(searchTerm, nextSortOption)
    },
    [debouncedReplaceSearchUrl, searchTerm, updateSearchUrl]
  )

  // Strips a sort parameter the catalog cannot sort by. The test is the parameter against its own
  // parsed value, not against component state: state trails the url by a render, and writing it back
  // undid a forward navigation that had already applied the newer sort.
  useEffect(() => {
    const rawSortOption = searchParams.get('sort')
    if (rawSortOption === null || parseSortOption(rawSortOption) === rawSortOption) {
      return
    }
    updateSearchUrl(searchParams.get('q') ?? '', parseSortOption(rawSortOption), 'replace')
  }, [searchParams, updateSearchUrl])

  useEffect(() => {
    if (initialRequest.current) {
      initialRequest.current = false
      return
    }

    const controller = new AbortController()
    loadingController.current?.abort()
    loadingController.current = controller
    inFlightCatalogRequest.current = 'replace'
    nextPage.current = 1
    setPendingLoad('replace')
    setFailedLoad(null)
    const params = new URLSearchParams({ page: '0', pageSize: `${CATALOG_PAGE_SIZE}`, q: searchTerm, sort: sortOption, view: 'cards' })

    ;(async () => {
      try {
        const response = await fetch(`/api/catalog?${params}`, { signal: controller.signal })
        if (controller.signal.aborted) {
          return
        }
        if (!response.ok) {
          throw new Error(`Catalog request failed with status ${response.status}`)
        }
        const result = (await response.json()) as CatalogApiResponse
        setRepos(result.repos)
        setPluginsCount(result.pluginsCount)
        setTotal(result.total)
        setHasMore(result.hasMore)
        setReplaceCompletion((current) => current + 1)
        reportNoResults(searchTerm, result.total)
      } catch {
        if (!controller.signal.aborted) {
          setFailedLoad('replace')
        }
      } finally {
        if (!controller.signal.aborted) {
          inFlightCatalogRequest.current = null
          setPendingLoad(null)
        }
      }
    })().catch(() => {
      if (!controller.signal.aborted) {
        setFailedLoad('replace')
      }
    })

    return () => {
      controller.abort()
      if (loadingController.current === controller) {
        loadingController.current = null
      }
    }
  }, [_replaceRetry, searchTerm, sortOption, reportNoResults])

  const loadMore = useCallback(async () => {
    if (failedLoad === 'replace' || !(hasMore && mayStartCatalogRequest(inFlightCatalogRequest.current, 'append'))) {
      return
    }

    const controller = new AbortController()
    loadingController.current = controller
    inFlightCatalogRequest.current = 'append'
    setPendingLoad('append')
    setFailedLoad(null)
    const params = new URLSearchParams({
      page: `${nextPage.current}`,
      pageSize: `${CATALOG_PAGE_SIZE}`,
      q: searchTerm,
      sort: sortOption,
      view: 'cards',
    })

    try {
      const response = await fetch(`/api/catalog?${params}`, { signal: controller.signal })
      if (controller.signal.aborted) {
        return
      }
      if (!response.ok) {
        throw new Error(`Catalog request failed with status ${response.status}`)
      }
      const result = (await response.json()) as CatalogApiResponse
      setRepos((currentRepos) => [...currentRepos, ...result.repos])
      setHasMore(result.hasMore)
      nextPage.current += 1
    } catch {
      if (!controller.signal.aborted) {
        setFailedLoad('append')
      }
    } finally {
      if (!controller.signal.aborted) {
        inFlightCatalogRequest.current = null
        setPendingLoad(null)
      }
    }
  }, [failedLoad, hasMore, searchTerm, sortOption])

  const retryFailedLoad = useCallback(() => {
    if (failedLoad === 'append') {
      loadMore()
    } else if (failedLoad === 'replace') {
      setReplaceRetry((current) => current + 1)
    }
  }, [failedLoad, loadMore])

  useEffect(() => {
    optionalSessionStorage.setItem('last-search-url', `${window.location.pathname}${window.location.search}`)
  }, [])

  useEffect(() => {
    reportNoResults(initialSearchTerm, initialTotal)
  }, [initialSearchTerm, initialTotal, reportNoResults])

  useEffect(() => {
    const currentUrl = `${pathname}${searchParams.size > 0 ? `?${searchParams}` : ''}`
    if (!pendingSearchUrls.current.consume(currentUrl)) {
      setSearchTerm(searchParams.get('q') ?? '')
      setSortOption(parseSortOption(searchParams.get('sort')))
    }
    optionalSessionStorage.setItem('last-search-url', currentUrl)
  }, [pathname, searchParams])

  useEffect(() => {
    const onHistoryNavigation = () => {
      pendingSearchUrls.current.clear()
      debouncedReplaceSearchUrl.cancel()
      setNavigationVersion((current) => current + 1)
    }
    window.addEventListener('popstate', onHistoryNavigation)
    return () => window.removeEventListener('popstate', onHistoryNavigation)
  }, [debouncedReplaceSearchUrl])

  // The browser restores the offset against the document it finds on arrival, and the remounted list
  // only holds the first catalog page, so any position past that page lands short. Re-applying it
  // here once the grid has been refilled is what puts the visitor back where they left off.
  useEffect(() => {
    const url = catalogScrollKey(window.location.pathname, window.location.search)
    const scrollY = readScrollPosition(optionalSessionStorage, url)
    if (scrollY > 0) {
      pendingScrollRestore.current = { attempts: 0, scrollY, url }
    }
  }, [])

  // The offset is taken from the interaction that starts the navigation, not from the scroll events
  // it produces: committing a repository page scrolls this segment towards the top of `<main>` while
  // the address bar still reports the list route, which would store that transient position instead.
  useEffect(() => {
    const remember = () => {
      const { pathname, search } = window.location
      if (isCatalogListPath(pathname)) {
        saveScrollPosition(optionalSessionStorage, catalogScrollKey(pathname, search), window.scrollY)
      }
    }

    const onRequestStart = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null
      if (!anchor) return
      remember()

      // Next.js Link navigation does not fire popstate. Clear our router markers before a separate
      // same-origin navigation can commit a URL that happens to match an abandoned search write.
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        anchor.hasAttribute('download') ||
        (anchor.target !== '' && anchor.target !== '_self')
      ) {
        return
      }

      let destination: URL
      try {
        destination = new URL(anchor.href)
      } catch {
        return
      }
      if (
        destination.origin !== window.location.origin ||
        `${destination.pathname}${destination.search}` === `${window.location.pathname}${window.location.search}`
      ) {
        return
      }

      pendingSearchUrls.current.clear()
      debouncedReplaceSearchUrl.cancel()
      setNavigationVersion((current) => current + 1)
    }

    document.addEventListener('click', onRequestStart, true)
    window.addEventListener('pagehide', remember)
    return () => {
      document.removeEventListener('click', onRequestStart, true)
      window.removeEventListener('pagehide', remember)
    }
  }, [debouncedReplaceSearchUrl])

  useEffect(() => {
    const pending = pendingScrollRestore.current
    if (pending === null || pendingLoad !== null) {
      return
    }

    const url = catalogScrollKey(window.location.pathname, window.location.search)
    if (url !== pending.url) {
      pendingScrollRestore.current = null
      return
    }

    const liveParams = new URLSearchParams(window.location.search)
    const isListInSyncWithUrl = (liveParams.get('q') ?? '') === searchTerm && parseSortOption(liveParams.get('sort')) === sortOption
    if (!isListInSyncWithUrl) {
      return
    }

    const maximumScroll = document.documentElement.scrollHeight - window.innerHeight
    if (maximumScroll < pending.scrollY && hasMore && pending.attempts < MAX_RESTORE_FILL_PAGES) {
      // The offset can sit past the lazily loaded pages, so keep filling the grid until it fits.
      pendingScrollRestore.current = { ...pending, attempts: pending.attempts + 1 }
      loadMore()
      return
    }

    window.scrollTo(0, pending.scrollY)
    clearScrollPosition(optionalSessionStorage, pending.url)
    pendingScrollRestore.current = null
  }, [hasMore, loadMore, pendingLoad, searchTerm, sortOption])

  return (
    <>
      <SearchControls
        filteredPluginCount={pluginsCount}
        filteredRepoCount={total}
        navigationVersion={navigationVersion}
        onSearchChange={handleSearchChange}
        onSortChange={handleSortChange}
        searchTerm={searchTerm}
        sortOption={sortOption}
      />
      <RepoList
        failedLoad={failedLoad}
        hasMore={hasMore}
        onLoadMore={loadMore}
        onRetry={retryFailedLoad}
        pendingLoad={pendingLoad}
        replaceCompletion={replaceCompletion}
        sortedRepos={[...repos]}
      />
    </>
  )
}
