import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test'
import { POST } from './route.ts'

// Advance beyond the rate-limit window before every test, including repeated runs.
let now = Date.now()
beforeEach(() => {
  now += 60_001
  vi.spyOn(Date, 'now').mockReturnValue(now)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('POST /api/reports', () => {
  it('deduplicates repeated reports and logs a route template as one structured warning', async () => {
    const info = mockInfo()
    const report = cspReport(
      'https://awesomeclaudeplugins.com/alexjx/skills',
      'require-trusted-types-for',
      'https://static.example.com/assets/script.js?token=secret'
    )

    const response = await post([report, report, report])

    expect(response.status).toBe(204)
    expect(info).toHaveBeenCalledTimes(1)
    expect(parseEvent(info)).toEqual({
      message: 'CSP violation report',
      level: 'warn',
      event: 'csp_violation',
      route: '/[owner]/[repo]',
      directive: 'require-trusted-types-for',
      disposition: 'enforce',
      blockedKind: 'url',
      blockedOrigin: 'https://static.example.com',
      blockedScheme: null,
    })
    expect(String(info.mock.calls[0]?.[0])).not.toContain('alexjx')
    expect(String(info.mock.calls[0]?.[0])).not.toContain('token=secret')
  })

  it('accepts ten reports and ignores excess reports before logging', async () => {
    const info = mockInfo()
    const reports = Array.from({ length: 10 }, (_, index) => cspReport('https://awesomeclaudeplugins.com/', `directive-${index}`))

    expect((await post(reports)).status).toBe(204)
    expect(info).toHaveBeenCalledTimes(10)
    info.mockClear()

    expect((await post([...reports, cspReport('https://awesomeclaudeplugins.com/', 'ignored-directive')])).status).toBe(204)
    expect(info).toHaveBeenCalledTimes(10)
    expect(JSON.stringify(info.mock.calls)).not.toContain('ignored-directive')
  })

  it('identifies browser extension reports without logging the extension id', async () => {
    const info = mockInfo()
    await post(cspReport('https://awesomeclaudeplugins.com/', 'script-src-elem', 'chrome-extension'))

    expect(parseEvent(info)).toMatchObject({ blockedKind: 'extension', blockedOrigin: null, blockedScheme: 'chrome-extension' })
  })

  it('classifies browser reports that contain only a non-HTTP scheme', async () => {
    const info = mockInfo()
    await post([
      cspReport('https://awesomeclaudeplugins.com/', 'img-src', 'data'),
      cspReport('https://awesomeclaudeplugins.com/', 'img-src', 'blob'),
      cspReport('https://awesomeclaudeplugins.com/', 'img-src', 'filesystem'),
    ])

    expect(info).toHaveBeenCalledTimes(3)
    expect(info.mock.calls.map(([entry]) => parseLogEntry(entry))).toEqual([
      expect.objectContaining({ blockedKind: 'data', blockedScheme: 'data' }),
      expect.objectContaining({ blockedKind: 'blob', blockedScheme: 'blob' }),
      expect.objectContaining({ blockedKind: 'scheme', blockedScheme: 'filesystem' }),
    ])
  })

  it('logs report-only policy violations as info', async () => {
    const info = mockInfo()
    await post(cspReport('https://awesomeclaudeplugins.com/', 'script-src', 'inline', 'report'))

    expect(parseEvent(info)).toMatchObject({ level: 'info', disposition: 'report' })
  })

  it('keeps distinct directives as distinct events', async () => {
    const info = mockInfo()
    await post(
      [cspReport('https://awesomeclaudeplugins.com/stats', 'script-src'), cspReport('https://awesomeclaudeplugins.com/stats', 'style-src')],
      '198.51.100.2'
    )

    expect(info).toHaveBeenCalledTimes(2)
  })
})

function cspReport(documentUrl: string, effectiveDirective: string, blockedUrl = 'inline', disposition: 'enforce' | 'report' = 'enforce') {
  return {
    type: 'csp-violation',
    body: {
      // biome-ignore lint/style/useNamingConvention: Reporting API uses the standard documentURL field name.
      documentURL: documentUrl,
      effectiveDirective,
      // biome-ignore lint/style/useNamingConvention: Reporting API uses the standard blockedURL field name.
      blockedURL: blockedUrl,
      disposition,
    },
  }
}

function mockInfo() {
  return vi.spyOn(console, 'info').mockImplementation(() => {})
}

function parseEvent(info: ReturnType<typeof mockInfo>) {
  return parseLogEntry(info.mock.calls[0]?.[0])
}

function parseLogEntry(entry: unknown) {
  return JSON.parse(String(entry)) as Record<string, unknown>
}

async function post(payload: unknown, clientIp = '198.51.100.1') {
  const request = new Request('http://localhost/api/reports', {
    method: 'POST',
    headers: { 'content-type': 'application/reports+json', 'x-forwarded-for': clientIp },
    body: JSON.stringify(payload),
  })

  return POST(request)
}

describe('CSP report input boundaries', () => {
  it('rejects oversized declared and actual bodies without logging them', async () => {
    const info = mockInfo()
    for (const { body, length } of [
      { body: '{}', length: '16385' },
      { body: 'x'.repeat(16_385), length: '2' },
    ]) {
      const response = await POST(
        new Request('http://localhost/api/reports', {
          method: 'POST',
          headers: { 'content-length': length, 'x-forwarded-for': '198.51.100.20' },
          body,
        })
      )
      expect(response.status).toBe(413)
    }
    expect(info).not.toHaveBeenCalled()
  })

  it('rejects oversized UTF-8 bodies without a declared length', async () => {
    const info = mockInfo()
    const response = await POST(
      new Request('http://localhost/api/reports', {
        method: 'POST',
        body: JSON.stringify('€'.repeat(6_000)),
      })
    )
    expect(response.status).toBe(413)
    expect(info).not.toHaveBeenCalled()
  })

  it('ignores malformed JSON and unrelated reports', async () => {
    const info = mockInfo()
    const response = await POST(
      new Request('http://localhost/api/reports', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.21' },
        body: '{',
      })
    )
    expect(response.status).toBe(204)
    expect((await post([null, 42, [], { type: 'deprecation', body: {} }], '198.51.100.21')).status).toBe(204)
    expect(info).not.toHaveBeenCalled()
  })

  it('accepts legacy reports and removes private or malformed URL data', async () => {
    const info = mockInfo()
    await post(
      [
        {
          'csp-report': {
            'document-uri': 'not a URL',
            'blocked-uri': 'not a URL',
            'violated-directive': 'script-src',
            disposition: 'unknown',
          },
        },
        { 'csp-report': { 'blocked-uri': 'moz-extension://private-id/script.js' } },
        { 'csp-report': { 'blocked-uri': ' ' } },
      ],
      '198.51.100.22'
    )
    expect(info.mock.calls.map(([entry]) => parseLogEntry(entry))).toEqual([
      expect.objectContaining({ route: null, blockedKind: 'other', disposition: null }),
      expect.objectContaining({ route: null, blockedKind: 'extension', blockedScheme: 'moz-extension', blockedOrigin: null }),
      expect.objectContaining({ route: null, blockedKind: null, directive: null }),
    ])
    expect(JSON.stringify(info.mock.calls)).not.toContain('private-id')
  })

  it('rate limits repeated reports from one client without blocking another', async () => {
    const info = mockInfo()
    for (let index = 0; index < 30; index++) {
      expect((await post(null, '198.51.100.23')).status).toBe(204)
    }
    const limited = await post(null, '198.51.100.23')
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('60')
    expect((await post(null, '198.51.100.24')).status).toBe(204)
    expect(info).not.toHaveBeenCalled()
  })
})
