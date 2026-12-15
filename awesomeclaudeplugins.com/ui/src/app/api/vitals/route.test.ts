import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { POST } from './route.ts'

const BASE_METRIC = { name: 'LCP', rating: 'good', value: 2_400 }

// Advance beyond the rate-limit window before every test, including repeated runs.
let now = Date.now()
beforeEach(() => {
  now += 60_001
  vi.spyOn(Date, 'now').mockReturnValue(now)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('POST /api/vitals', () => {
  it('logs one structured info event with the route template', async () => {
    const info = mockInfo()
    const response = await post({ ...BASE_METRIC, navigationType: 'navigate', path: '/obra/superpowers', release: 'abc123' })

    expect(response.status).toBe(204)
    expect(info).toHaveBeenCalledTimes(1)

    const event = parseEvent(info)
    expect(event).toEqual({
      message: 'Web vital',
      level: 'info',
      event: 'web_vital',
      metric: 'LCP',
      navigationType: 'navigate',
      path: '/[owner]/[repo]',
      rating: 'good',
      release: 'abc123',
      lcpElementType: null,
      lcpResourceOrigin: null,
      value: 2_400,
    })
    expect(String(info.mock.calls[0]?.[0])).not.toContain('superpowers')
  })

  it('marks a non-good metric as a warning', async () => {
    const info = mockInfo()
    await post({ ...BASE_METRIC, rating: 'poor', path: '/stats' }, '198.51.100.7')

    expect(parseEvent(info)).toMatchObject({ level: 'warn', path: '/stats', rating: 'poor' })
  })

  it('logs only the LCP element type and resource origin', async () => {
    const info = mockInfo()
    await post(
      {
        ...BASE_METRIC,
        rating: 'poor',
        lcpElementType: 'img',
        lcpResourceOrigin: 'https://avatars.githubusercontent.com',
      },
      '198.51.100.11'
    )

    expect(parseEvent(info)).toMatchObject({
      metric: 'LCP',
      lcpElementType: 'IMG',
      lcpResourceOrigin: 'https://avatars.githubusercontent.com',
    })
    expect(String(info.mock.calls[0]?.[0])).not.toContain('token=private')
  })

  it('drops invalid optional LCP diagnostics without losing the metric', async () => {
    const info = mockInfo()
    const response = await post(
      {
        ...BASE_METRIC,
        lcpElementType: 'INVALID TAG',
        lcpResourceOrigin: 'https://avatars.githubusercontent.com/u/123?token=private',
      },
      '198.51.100.12'
    )

    expect(response.status).toBe(204)
    expect(info).toHaveBeenCalledTimes(1)
    expect(parseEvent(info)).toMatchObject({
      metric: 'LCP',
      lcpElementType: null,
      lcpResourceOrigin: null,
    })
    expect(String(info.mock.calls[0]?.[0])).not.toContain('token=private')
  })

  it('collapses a forged path onto a known template', async () => {
    const info = mockInfo()
    await post({ ...BASE_METRIC, path: '/quemsah/private-notes/deep/secret' }, '198.51.100.8')

    expect(parseEvent(info)).toMatchObject({ path: 'other' })
  })

  it('logs a null path when the client omits it', async () => {
    const info = mockInfo()
    await post(BASE_METRIC, '198.51.100.9')

    expect(parseEvent(info)).toMatchObject({ path: null })
  })

  it('still rejects payloads with an unknown metric name', async () => {
    const info = mockInfo()
    const response = await post({ name: 'REFERRER', rating: 'good', value: 1, path: '/obra/superpowers' }, '198.51.100.10')

    expect(response.status).toBe(400)
    expect(info).not.toHaveBeenCalled()
  })
})

function mockInfo() {
  return vi.spyOn(console, 'info').mockImplementation(() => {})
}

function parseEvent(info: ReturnType<typeof mockInfo>) {
  return JSON.parse(String(info.mock.calls[0]?.[0])) as Record<string, unknown>
}

async function post(payload: Record<string, unknown>, clientIp = '198.51.100.1') {
  const request = new Request('http://localhost/api/vitals', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': clientIp },
    body: JSON.stringify(payload),
  })

  return POST(request)
}

describe('web vital input boundaries', () => {
  it('rejects oversized declared bodies and invalid or oversized JSON', async () => {
    const info = mockInfo()
    const cases = [
      { body: '{}', length: '4097', status: 413 },
      { body: 'x'.repeat(4097), length: '2', status: 413 },
      { body: '{', length: '1', status: 400 },
      { body: 'null', length: '4', status: 400 },
    ]
    for (const { body, length, status } of cases) {
      const response = await POST(
        new Request('http://localhost/api/vitals', {
          method: 'POST',
          headers: { 'content-length': length, 'x-forwarded-for': '198.51.100.30' },
          body,
        })
      )
      expect(response.status).toBe(status)
    }
    expect(info).not.toHaveBeenCalled()
  })

  it('rejects oversized UTF-8 bodies without a declared length', async () => {
    const info = mockInfo()
    const response = await POST(
      new Request('http://localhost/api/vitals', {
        method: 'POST',
        body: JSON.stringify('€'.repeat(1_500)),
      })
    )
    expect(response.status).toBe(413)
    expect(info).not.toHaveBeenCalled()
  })

  it('rejects unsafe context and malformed metric values', async () => {
    const info = mockInfo()
    for (const invalid of [
      { path: 'relative' },
      { release: 'bad\nrelease' },
      { navigationType: 'x'.repeat(129) },
      { value: '12' },
      { rating: 'x'.repeat(33) },
    ]) {
      expect((await post({ ...BASE_METRIC, ...invalid }, '198.51.100.31')).status).toBe(400)
    }
    expect(info).not.toHaveBeenCalled()
  })

  it('omits LCP-only fields for other metrics and normalizes unknown ratings', async () => {
    const info = mockInfo()
    const response = await post(
      {
        ...BASE_METRIC,
        name: 'CLS',
        rating: 'unexpected',
        lcpElementType: 'img',
        lcpResourceOrigin: 'https://avatars.githubusercontent.com',
      },
      '198.51.100.32'
    )
    expect(response.status).toBe(204)
    const event = parseEvent(info)
    expect(event).toMatchObject({ metric: 'CLS', rating: 'unknown', level: 'warn' })
    expect(event).not.toHaveProperty('lcpResourceOrigin')
    expect(event).not.toHaveProperty('lcpElementType')
  })

  it('rate limits one client independently of others', async () => {
    const info = mockInfo()
    for (let index = 0; index < 30; index++) {
      expect((await post({}, '198.51.100.33')).status).toBe(400)
    }
    const limited = await post({}, '198.51.100.33')
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
    expect((await post({}, '198.51.100.34')).status).toBe(400)
    expect(info).not.toHaveBeenCalled()
  })
})
