import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { setEnvironment } from '../../test/environment.ts'

type UseReportWebVitals = typeof import('next/web-vitals').useReportWebVitals
const useReportWebVitals = mock<UseReportWebVitals>()
mock.module('next/web-vitals', () => ({ useReportWebVitals }))

import { WebVitals } from './WebVitals.tsx'

let previousGlobals: { navigator?: PropertyDescriptor; window?: PropertyDescriptor } | undefined
let restoreEnvironment: (() => void) | undefined

afterEach(() => {
  if (previousGlobals?.navigator) Object.defineProperty(globalThis, 'navigator', previousGlobals.navigator)
  else Reflect.deleteProperty(globalThis, 'navigator')
  if (previousGlobals?.window) Object.defineProperty(globalThis, 'window', previousGlobals.window)
  else Reflect.deleteProperty(globalThis, 'window')
  previousGlobals = undefined
  restoreEnvironment?.()
  restoreEnvironment = undefined
  useReportWebVitals.mockReset()
})

describe('WebVitals', () => {
  beforeEach(() => {
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
    previousGlobals = {
      ...(navigatorDescriptor === undefined ? {} : { navigator: navigatorDescriptor }),
      ...(windowDescriptor === undefined ? {} : { window: windowDescriptor }),
    }
  })

  it('sends only the LCP element type and resource origin', () => {
    restoreEnvironment = setEnvironment([['NODE_ENV', 'production']])
    const sendBeacon = mock<(url: string, data: string) => boolean>()
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { sendBeacon } })
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { pathname: '/alice/repo' } } })

    WebVitals()
    const report = useReportWebVitals.mock.calls[0]?.[0]
    report?.({
      name: 'LCP',
      navigationType: 'navigate',
      entries: [
        {
          url: 'https://avatars.githubusercontent.com/u/123?token=private',
          element: { tagName: 'IMG' },
        } as LargestContentfulPaint,
      ],
      rating: 'poor',
      value: 8_000,
    })

    expect(sendBeacon).toHaveBeenCalledTimes(1)
    expect(sendBeacon).toHaveBeenCalledWith(
      '/api/vitals',
      JSON.stringify({
        name: 'LCP',
        navigationType: 'navigate',
        path: '/alice/repo',
        lcpElementType: 'IMG',
        lcpResourceOrigin: 'https://avatars.githubusercontent.com',
        rating: 'poor',
        release: undefined,
        value: 8_000,
      })
    )
    const payload = sendBeacon.mock.calls[0]?.[1]
    expect(payload).not.toContain('/u/123')
    expect(payload).not.toContain('token=private')
  })

  it('does not report metrics outside production', () => {
    restoreEnvironment = setEnvironment([['NODE_ENV', 'test']])
    const sendBeacon = mock<(url: string, data: string) => boolean>()
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { sendBeacon } })
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { pathname: '/alice/repo' } } })

    WebVitals()
    const report = useReportWebVitals.mock.calls[0]?.[0]
    report?.({
      name: 'LCP',
      navigationType: 'navigate',
      entries: [],
      rating: 'good',
      value: 1_000,
    })

    expect(sendBeacon).not.toHaveBeenCalled()
  })
})
