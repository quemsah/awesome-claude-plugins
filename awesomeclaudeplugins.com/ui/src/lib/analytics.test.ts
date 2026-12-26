import { afterEach, describe, expect, it } from 'bun:test'
import { isPrivacyRestricted, shouldLoadAnalytics } from './analytics.ts'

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
