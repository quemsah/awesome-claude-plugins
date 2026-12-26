import { sortOptionValues } from './sortOptions.ts'

declare global {
  interface Window {
    // biome-ignore lint/style/useNamingConvention: the tracker exposes this exact global name
    AhrefsAnalytics?: { sendEvent(name: string, options?: { props: Record<string, string> }): void }
    doNotTrack?: string
  }
  interface Navigator {
    globalPrivacyControl?: boolean
  }
}

export function shouldLoadAnalytics(railwayEnvironmentName: string | undefined): boolean {
  return railwayEnvironmentName === 'production'
}

export function isPrivacyRestricted(): boolean {
  if (typeof navigator === 'undefined') {
    return false
  }

  if (navigator.globalPrivacyControl === true) {
    return true
  }

  const nav = navigator as Navigator & { msDoNotTrack?: string }
  const win = typeof window !== 'undefined' ? (window as Window & { msDoNotTrack?: string }) : undefined

  return [nav.doNotTrack, nav.msDoNotTrack, win?.doNotTrack, win?.msDoNotTrack].some((dnt) => dnt === '1' || dnt === 'yes')
}

type CatalogEvent = 'copy_marketplace_add' | 'copy_plugin_install' | 'open_github' | 'search_no_results' | 'sort_change' | 'filter_change'
type PendingEvent = { name: CatalogEvent; page: string; props?: Record<string, string> }
const pendingEvents: PendingEvent[] = []
const maxPending = 25
const sensitiveReferrer = /[?#]/u

function maySendEvents(): boolean {
  return (
    typeof window !== 'undefined' &&
    document.documentElement.hasAttribute('data-ahrefs-enabled') &&
    !isPrivacyRestricted() &&
    !sensitiveReferrer.test(document.referrer)
  )
}

function send(script: HTMLElement, tracker: NonNullable<Window['AhrefsAnalytics']>, item: PendingEvent): boolean {
  // The tracker reads data-page-location for every event. Capture the original
  // pathname for queued clicks; never send the search, UTM values or fragment here.
  const previous = script.getAttribute('data-page-location')
  try {
    script.setAttribute('data-page-location', item.page)
    if (item.props) tracker.sendEvent(item.name, { props: item.props })
    else tracker.sendEvent(item.name)
    return true
  } catch {
    return false
  } finally {
    if (previous === null) script.removeAttribute('data-page-location')
    else script.setAttribute('data-page-location', previous)
  }
}

export function flushPendingEvents(): void {
  if (!maySendEvents()) {
    pendingEvents.length = 0
    return
  }
  const script = document.getElementById('ahrefs-analytics')
  const tracker = window.AhrefsAnalytics
  if (!(script && tracker)) return
  for (const item of pendingEvents.splice(0)) send(script, tracker, item)
}

export function trackEvent(name: CatalogEvent, values?: { sort?: string; filter?: string }): boolean {
  if (!maySendEvents()) {
    pendingEvents.length = 0
    return false
  }
  const item: PendingEvent = { name, page: window.location.origin + window.location.pathname }
  if (name === 'sort_change' && values?.sort && sortOptionValues.some((option) => option === values.sort)) {
    item.props = { sort: values.sort }
  }
  if (name === 'filter_change' && values?.filter && ['7days', '30days', 'all'].includes(values.filter)) {
    item.props = { filter: values.filter }
  }
  const script = document.getElementById('ahrefs-analytics')
  const tracker = window.AhrefsAnalytics
  if (script && tracker) return send(script, tracker, item)
  if (pendingEvents.length === maxPending) pendingEvents.shift()
  pendingEvents.push(item)
  return false
}

export function trackCopyPluginInstall(): boolean {
  return trackEvent('copy_plugin_install')
}
