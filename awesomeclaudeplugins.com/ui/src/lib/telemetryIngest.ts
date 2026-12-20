import { NextResponse } from 'next/server'
import { getRateLimitKey, RateLimiter } from './rateLimit.ts'
import { readBoundedBody } from './readBoundedBody.ts'

const MAX_RATE_LIMITED_CLIENTS = 10_000
const MAX_REQUESTS_PER_MINUTE = 30
const RATE_LIMIT_WINDOW_MS = 60_000

export type TelemetryIngestResult = { ok: true; payload: unknown } | { ok: false; response: NextResponse }

export type TelemetryIngest = (request: Request) => Promise<TelemetryIngestResult>

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null
    }
    throw error
  }
}

/**
 * Shared bounded POST ingest for telemetry routes. Each caller owns its own rate
 * limiter instance so one endpoint's quota never blocks another endpoint.
 */
export function createTelemetryIngest(maxBodyBytes: number): TelemetryIngest {
  const rateLimiter = new RateLimiter(MAX_RATE_LIMITED_CLIENTS, MAX_REQUESTS_PER_MINUTE, RATE_LIMIT_WINDOW_MS)

  return async (request) => {
    if (rateLimiter.isRateLimited(getRateLimitKey(request.headers))) {
      return { ok: false, response: new NextResponse(null, { status: 429, headers: { 'Retry-After': '60' } }) }
    }

    const declaredLength = Number.parseInt(request.headers.get('content-length') ?? '', 10)
    if (Number.isSafeInteger(declaredLength) && declaredLength > maxBodyBytes) {
      return { ok: false, response: new NextResponse(null, { status: 413 }) }
    }

    const body = await readBoundedBody(request, maxBodyBytes)
    if (body === null) {
      return { ok: false, response: new NextResponse(null, { status: 413 }) }
    }

    return { ok: true, payload: parseJson(body) }
  }
}
