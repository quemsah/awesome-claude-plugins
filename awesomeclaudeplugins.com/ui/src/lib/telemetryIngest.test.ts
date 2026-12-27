import { describe, expect, it } from 'bun:test'
import { createTelemetryIngest, isRecord } from './telemetryIngest.ts'

function jsonRequest(body: string, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/telemetry', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.1', ...headers },
    body,
  })
}

describe('isRecord', () => {
  it('accepts only plain object records', () => {
    expect(isRecord({})).toBe(true)
    expect(isRecord({ value: 1 })).toBe(true)
    expect(isRecord(null)).toBe(false)
    expect(isRecord([])).toBe(false)
    expect(isRecord('value')).toBe(false)
  })
})

describe('createTelemetryIngest', () => {
  it('returns parsed JSON payloads and treats malformed JSON as null', async () => {
    const ingest = createTelemetryIngest(64)

    expect(await ingest(jsonRequest('{"metric":"LCP"}'))).toEqual({ ok: true, payload: { metric: 'LCP' } })
    expect(await ingest(jsonRequest('{'))).toEqual({ ok: true, payload: null })
  })

  it('rejects oversized declared and streamed bodies before parsing', async () => {
    const ingest = createTelemetryIngest(16)

    const declared = await ingest(jsonRequest('{}', { 'content-length': '17' }))
    expect(declared.ok).toBe(false)
    if (!declared.ok) expect(declared.response.status).toBe(413)

    const streamed = await ingest(jsonRequest('x'.repeat(17), { 'content-length': '1' }))
    expect(streamed.ok).toBe(false)
    if (!streamed.ok) expect(streamed.response.status).toBe(413)
  })

  it('rate limits each ingest instance independently', async () => {
    const first = createTelemetryIngest(64)
    const second = createTelemetryIngest(64)

    for (let index = 0; index < 30; index++) {
      expect((await first(jsonRequest('{}', { 'x-real-ip': '198.51.100.7' }))).ok).toBe(true)
    }

    const limited = await first(jsonRequest('{}', { 'x-real-ip': '198.51.100.7' }))
    expect(limited.ok).toBe(false)
    if (!limited.ok) {
      expect(limited.response.status).toBe(429)
      expect(limited.response.headers.get('retry-after')).toBe('60')
    }
    expect((await second(jsonRequest('{}', { 'x-real-ip': '198.51.100.7' }))).ok).toBe(true)
  })
})
