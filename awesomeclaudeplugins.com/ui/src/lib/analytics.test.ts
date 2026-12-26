import { afterEach, describe, expect, it } from 'bun:test'
import { flushPendingEvents, isPrivacyRestricted, shouldLoadAnalytics, trackCopyPluginInstall, trackEvent } from './analytics.ts'

describe('analytics', () => {
  const originalNavigator = globalThis.navigator
  const originalWindow = globalThis.window

  afterEach(() => {
    Object.defineProperty(globalThis, 'navigator', {
      value: originalNavigator,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(globalThis, 'window', {
      value: originalWindow,
      configurable: true,
      writable: true,
    })
  })

  describe('shouldLoadAnalytics', () => {
    it('only enables analytics in the Railway production environment', () => {
      expect(shouldLoadAnalytics('production')).toBe(true)
      expect(shouldLoadAnalytics('staging')).toBe(false)
      expect(shouldLoadAnalytics(undefined)).toBe(false)
    })
  })

  describe('isPrivacyRestricted', () => {
    it('returns false when no privacy signals are active', () => {
      Object.defineProperty(globalThis, 'navigator', {
        value: { globalPrivacyControl: false, doNotTrack: '0' },
        configurable: true,
        writable: true,
      })
      Object.defineProperty(globalThis, 'window', {
        value: { doNotTrack: undefined },
        configurable: true,
        writable: true,
      })
      expect(isPrivacyRestricted()).toBe(false)
    })

    it('returns true when globalPrivacyControl is true', () => {
      Object.defineProperty(globalThis, 'navigator', {
        value: { globalPrivacyControl: true },
        configurable: true,
        writable: true,
      })
      expect(isPrivacyRestricted()).toBe(true)
    })

    it('returns true when navigator.doNotTrack is "1"', () => {
      Object.defineProperty(globalThis, 'navigator', {
        value: { doNotTrack: '1' },
        configurable: true,
        writable: true,
      })
      expect(isPrivacyRestricted()).toBe(true)
    })

    it('returns true when navigator.doNotTrack is "yes"', () => {
      Object.defineProperty(globalThis, 'navigator', {
        value: { doNotTrack: 'yes' },
        configurable: true,
        writable: true,
      })
      expect(isPrivacyRestricted()).toBe(true)
    })

    it('returns true when window.doNotTrack is "1"', () => {
      Object.defineProperty(globalThis, 'navigator', {
        value: {},
        configurable: true,
        writable: true,
      })
      Object.defineProperty(globalThis, 'window', {
        value: { doNotTrack: '1' },
        configurable: true,
        writable: true,
      })
      expect(isPrivacyRestricted()).toBe(true)
    })
  })
})

describe('Ahrefs catalog events', () => {
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const priorDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const priorNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

  afterEach(() => {
    for (const [name, descriptor] of [
      ['window', priorWindow],
      ['document', priorDocument],
      ['navigator', priorNavigator],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  })

  function setup() {
    const calls: unknown[][] = []
    const attrs = new Map<string, string>([['data-page-location', 'https://catalog.test/?utm_source=campaign']])
    const location = new URL('https://catalog.test/browse/2?q=private#secret')
    const marker = {
      getAttribute: (key: string) => attrs.get(key) ?? null,
      setAttribute: (key: string, value: string) => attrs.set(key, value),
      removeAttribute: (key: string) => attrs.delete(key),
    }
    const nav = { globalPrivacyControl: false, doNotTrack: '0' }
    const doc = { documentElement: { hasAttribute: () => true }, referrer: '', getElementById: () => marker }
    const win: Pick<Window, 'AhrefsAnalytics'> & { location: URL } = { location }
    for (const [key, value] of Object.entries({ window: win, document: doc, navigator: nav })) {
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
    }
    function ready() {
      win.AhrefsAnalytics = {
        sendEvent: (...args) => {
          calls.push([attrs.get('data-page-location'), ...args])
        },
      }
    }
    return { calls, attrs, location, nav, doc, win, ready }
  }

  it('sends the six historical actions once, on their original path and with only the old sort/filter values', () => {
    const { calls, attrs, location, ready } = setup()
    trackEvent('copy_marketplace_add')
    trackCopyPluginInstall()
    location.pathname = '/stats'
    ready()
    flushPendingEvents()
    flushPendingEvents()
    trackEvent('open_github')
    trackEvent('search_no_results')
    trackEvent('sort_change', { sort: 'stars-desc' })
    trackEvent('filter_change', { filter: '7days' })
    expect(calls).toEqual([
      ['https://catalog.test/browse/2', 'copy_marketplace_add'],
      ['https://catalog.test/browse/2', 'copy_plugin_install'],
      ['https://catalog.test/stats', 'open_github'],
      ['https://catalog.test/stats', 'search_no_results'],
      ['https://catalog.test/stats', 'sort_change', { props: { sort: 'stars-desc' } }],
      ['https://catalog.test/stats', 'filter_change', { props: { filter: '7days' } }],
    ])
    expect(attrs.get('data-page-location')).toBe('https://catalog.test/?utm_source=campaign')
  })

  it('bounds the pending queue and rejects unknown metadata', () => {
    const { calls, ready } = setup()
    trackCopyPluginInstall()
    for (let i = 0; i < 25; i++) trackEvent('open_github')
    ready()
    flushPendingEvents()
    expect(calls).toHaveLength(25)
    expect(calls.every((row) => row[1] === 'open_github')).toBe(true)
    trackEvent('sort_change', { sort: 'private value' })
    trackEvent('search_no_results', { filter: 'all' })
    expect(calls.slice(-2)).toEqual([
      ['https://catalog.test/browse/2', 'sort_change'],
      ['https://catalog.test/browse/2', 'search_no_results'],
    ])
  })

  it('does not send in preview, after opt-out or with a sensitive referrer; tracker failures do not break actions', () => {
    const { calls, attrs, nav, doc, win, ready } = setup()
    trackCopyPluginInstall()
    nav.globalPrivacyControl = true
    ready()
    flushPendingEvents()
    nav.globalPrivacyControl = false
    flushPendingEvents()
    nav.doNotTrack = '1'
    expect(trackCopyPluginInstall()).toBe(false)
    nav.doNotTrack = '0'
    doc.referrer = 'https://other.test/?token=private'
    expect(trackCopyPluginInstall()).toBe(false)
    doc.referrer = ''
    doc.documentElement.hasAttribute = () => false
    expect(trackCopyPluginInstall()).toBe(false)
    expect(calls).toHaveLength(0)
    doc.documentElement.hasAttribute = () => true
    win.AhrefsAnalytics = {
      sendEvent: () => {
        throw new Error('blocked')
      },
    }
    expect(trackCopyPluginInstall()).toBe(false)
    expect(attrs.get('data-page-location')).toBe('https://catalog.test/?utm_source=campaign')
  })
})
