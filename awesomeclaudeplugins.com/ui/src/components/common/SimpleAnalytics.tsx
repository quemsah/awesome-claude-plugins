'use client'

import { usePathname } from 'next/navigation'
import Script from 'next/script'
import { useEffect, useRef, useState } from 'react'
import { flushPendingEvents, isPrivacyRestricted, SIMPLE_ANALYTICS_IGNORED_METRICS } from '../../lib/analytics.ts'

declare global {
  interface Navigator {
    globalPrivacyControl?: boolean
  }
}

const sensitiveReferrerPattern = /[?#]/u

type SimpleAnalyticsProps = {
  enabled: boolean
}

export function SimpleAnalytics({ enabled }: SimpleAnalyticsProps) {
  const [mayLoad, setMayLoad] = useState(false)
  const [ahrefsReady, setAhrefsReady] = useState(false)
  const pathname = usePathname()
  const lastAhrefsPath = useRef<string | null>(null)

  useEffect(() => {
    setMayLoad(enabled && !isPrivacyRestricted())
  }, [enabled])

  useEffect(() => {
    if (!mayLoad || document.getElementById('ahrefs-analytics')) return
    const script = document.createElement('script')
    script.id = 'ahrefs-analytics'
    script.async = true
    script.src = 'https://analytics.ahrefs.com/analytics.js'
    script.dataset.key = 'ZoFT3uYL8ioizpDo2KhWdA'
    script.setAttribute('data-no-form-submit', '')
    script.setAttribute('data-no-link-click', '')
    script.setAttribute('data-no-pageview-auto', '')
    script.onload = () => setAhrefsReady(true)
    script.onerror = () => script.remove()
    document.head.append(script)
  }, [mayLoad])

  // Ahrefs normally reports full URLs and link/form actions. Use manual pageviews
  // so catalog search terms and arbitrary query parameters are not sent.
  useEffect(() => {
    if (!(mayLoad && ahrefsReady && pathname) || isPrivacyRestricted()) return
    const script = document.getElementById('ahrefs-analytics')
    const analytics = Reflect.get(window, 'AhrefsAnalytics') as { sendEvent: (name: string) => void } | undefined
    if (!(script && analytics) || lastAhrefsPath.current === pathname) return
    if (document.referrer && sensitiveReferrerPattern.test(document.referrer)) return
    const url = new URL(pathname, window.location.origin)
    for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content']) {
      const value = new URLSearchParams(window.location.search).get(key)
      if (value) url.searchParams.set(key, value)
    }
    script.setAttribute('data-page-location', url.href)
    lastAhrefsPath.current = pathname
    try {
      analytics.sendEvent('pageview')
    } catch {
      // Analytics is optional.
    }
  }, [mayLoad, ahrefsReady, pathname])

  return mayLoad ? (
    <Script
      data-ignore-metrics={SIMPLE_ANALYTICS_IGNORED_METRICS}
      onReady={flushPendingEvents}
      src="https://scripts.simpleanalyticscdn.com/latest.js"
      strategy="afterInteractive"
    />
  ) : null
}
