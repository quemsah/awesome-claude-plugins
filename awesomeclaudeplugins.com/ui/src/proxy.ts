import { type NextRequest, NextResponse } from 'next/server'

import { isRepoPageEndingInMd } from './lib/markdownPaths.ts'

const STATIC_MARKDOWN_PATHS: Readonly<Record<string, string>> = {
  '/': '/index.md',
  '/about': '/about.md',
  '/stats': '/stats.md',
}

const RESERVED_REPOSITORY_ROOTS = new Set(['.well-known', '_next', 'api', 'browse', 'sitemap'])
const QUALITY_PARAMETER_PATTERN = /^q\s*=/i

// Certain malformed requests contain encoded separators or Unicode lookalikes.
// Reject them before Next.js tries to resolve them as route params.
const INVALID_PATH_CHARACTER_PATTERN = /[\uFFFD\u2044\u2215\u29F8\uFF0F\\]/u
const DOT_SEGMENT_PATTERN = /(?:^|\/)\.{2}(?:\/|$)/

function hasMalformedPath(pathname: string): boolean {
  if (INVALID_PATH_CHARACTER_PATTERN.test(pathname)) return true

  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return true
  }
  return INVALID_PATH_CHARACTER_PATTERN.test(decoded) || DOT_SEGMENT_PATTERN.test(decoded)
}

type MediaPreference = {
  quality: number
  specificity: number
}

export function proxy(request: NextRequest) {
  const { pathname, searchParams } = request.nextUrl
  if (hasMalformedPath(pathname)) {
    return new NextResponse(null, { status: 404 })
  }

  const requestedPath = pathname.slice(1)
  const accept = request.headers.get('accept')

  if (pathname.toLowerCase().endsWith('.md')) {
    const segments = requestedPath.slice(0, -3).split('/').filter(Boolean)
    if (segments.length !== 2 || RESERVED_REPOSITORY_ROOTS.has(segments[0]?.toLowerCase() ?? '')) {
      return NextResponse.next()
    }

    // A repository name can itself end in `.md`, which makes its HTML page indistinguishable from the
    // markdown representation of a different repository.
    if (isRepoPageEndingInMd(requestedPath)) {
      if (!acceptsMarkdown(accept)) {
        return NextResponse.next()
      }

      return rewriteRepositoryMarkdown(request, requestedPath.split('/').filter(Boolean), true)
    }

    const response = rewriteRepositoryMarkdown(request, segments)
    response.headers.set('X-Robots-Tag', 'noindex')
    return response
  }

  if (!acceptsMarkdown(accept)) {
    return NextResponse.next()
  }

  // The home page search and sort parameters change the HTML representation. Its static Markdown
  // alternate does not implement those views, so keep the parameterized URL in HTML.
  if (pathname === '/' && (searchParams.has('q') || searchParams.has('sort'))) {
    return NextResponse.next()
  }

  const staticMarkdownPath = STATIC_MARKDOWN_PATHS[pathname]
  if (staticMarkdownPath) {
    return rewriteMarkdown(request, staticMarkdownPath, true)
  }

  const segments = requestedPath.split('/').filter(Boolean)
  if (segments.length !== 2 || RESERVED_REPOSITORY_ROOTS.has(segments[0]?.toLowerCase() ?? '')) {
    return NextResponse.next()
  }

  return rewriteRepositoryMarkdown(request, segments, true)
}

export const config = {
  matcher: ['/((?!api(?:/|$)|_next(?:/|$)|og(?:/|$)|favicon\\.ico$).*)'],
}

function acceptsMarkdown(accept: string | null): boolean {
  if (!accept) {
    return false
  }

  const markdown = getMediaPreference(accept, 'text/markdown')
  if (markdown.specificity < 0 || markdown.quality <= 0) {
    return false
  }

  const html = getMediaPreference(accept, 'text/html')
  if (html.specificity < 0 || html.quality <= 0) {
    return true
  }

  if (markdown.quality !== html.quality) {
    return markdown.quality > html.quality
  }

  if (markdown.specificity !== html.specificity) {
    return markdown.specificity > html.specificity
  }

  // Cloudflare treats text/* as a Markdown request, while equal explicit types and */* keep
  // the browser-oriented HTML default.
  return markdown.specificity === 1
}

function mediaSpecificity(
  type: string | undefined,
  subtype: string | undefined,
  targetType: string | undefined,
  targetSubtype: string | undefined
): number {
  if (type === targetType && subtype === targetSubtype) return 2
  if (type === targetType && subtype === '*') return 1
  if (type === '*' && subtype === '*') return 0
  return -1
}

function getMediaPreference(accept: string, target: string): MediaPreference {
  const [targetType, targetSubtype] = target.toLowerCase().split('/')
  let best: MediaPreference = { quality: 0, specificity: -1 }

  for (const range of accept.split(',')) {
    const [mediaType = '', ...parameters] = range.split(';').map((part) => part.trim())
    const [type, subtype] = mediaType.toLowerCase().split('/')

    const specificity = mediaSpecificity(type, subtype, targetType, targetSubtype)

    if (specificity < 0) {
      continue
    }

    const qualityParameter = parameters.find((parameter) => QUALITY_PARAMETER_PATTERN.test(parameter))
    const quality = qualityParameter ? Number(qualityParameter.slice(qualityParameter.indexOf('=') + 1).trim()) : 1
    const normalizedQuality = Number.isFinite(quality) && quality >= 0 && quality <= 1 ? quality : 0

    if (specificity > best.specificity || (specificity === best.specificity && normalizedQuality > best.quality)) {
      best = { quality: normalizedQuality, specificity }
    }
  }

  return best
}

function rewriteRepositoryMarkdown(request: NextRequest, segments: string[], varyOnAccept = false) {
  return rewriteMarkdown(request, `/api/markdown/${segments.map(encodeURIComponent).join('/')}`, varyOnAccept)
}

function rewriteMarkdown(request: NextRequest, pathname: string, varyOnAccept: boolean) {
  const rewriteUrl = request.nextUrl.clone()
  rewriteUrl.pathname = pathname
  const response = NextResponse.rewrite(rewriteUrl)

  if (varyOnAccept) {
    response.headers.set('Vary', 'Accept')
  }

  return response
}
