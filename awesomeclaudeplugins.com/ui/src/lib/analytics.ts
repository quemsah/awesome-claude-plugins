declare global {
  interface Window {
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
