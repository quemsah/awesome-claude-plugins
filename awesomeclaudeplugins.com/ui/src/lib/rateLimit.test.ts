import { describe, expect, it, vi } from 'bun:test'
import { getRateLimitKey, RateLimiter } from './rateLimit.ts'

describe('RateLimiter', () => {
  it('limits requests within a window and accepts requests after expiry', () => {
    const limiter = new RateLimiter(10, 2, 1_000)

    expect(limiter.isRateLimited('client', 100)).toBe(false)
    expect(limiter.isRateLimited('client', 200)).toBe(false)
    expect(limiter.isRateLimited('client', 300)).toBe(true)
    expect(limiter.isRateLimited('client', 1_100)).toBe(false)
  })

  it('rejects new clients at capacity without resetting existing quotas', () => {
    const limiter = new RateLimiter(2, 1, 1_000)

    expect(limiter.isRateLimited('first', 100)).toBe(false)
    expect(limiter.isRateLimited('second', 200)).toBe(false)
    expect(limiter.isRateLimited('third', 300)).toBe(true)
    expect(limiter.isRateLimited('first', 400)).toBe(true)
    expect(limiter.isRateLimited('second', 400)).toBe(true)
    expect(limiter.isRateLimited('third', 1_100)).toBe(false)
    expect(limiter.isRateLimited('second', 1_100)).toBe(true)
  })

  it('logs capacity pressure at most once per window without client identifiers', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const limiter = new RateLimiter(1, 1, 1_000)
      expect(limiter.isRateLimited('first', 100)).toBe(false)
      expect(limiter.isRateLimited('second', 200)).toBe(true)
      expect(limiter.isRateLimited('third', 300)).toBe(true)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(JSON.stringify({ event: 'rate_limit_capacity', maxEntries: 1 }))
      expect(limiter.isRateLimited('fourth', 1_100)).toBe(false)
      expect(limiter.isRateLimited('fifth', 1_200)).toBe(true)
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })

  it('keeps counting an active client when the map is full', () => {
    const limiter = new RateLimiter(2, 2, 1_000)

    expect(limiter.isRateLimited('first', 100)).toBe(false)
    expect(limiter.isRateLimited('second', 200)).toBe(false)
    expect(limiter.isRateLimited('first', 300)).toBe(false)
    expect(limiter.isRateLimited('first', 400)).toBe(true)
    expect(limiter.isRateLimited('newcomer', 1_100)).toBe(false)
    expect(limiter.isRateLimited('second', 1_100)).toBe(false)
  })

  it('reuses an expired key at capacity without discarding other clients', () => {
    const limiter = new RateLimiter(2, 1, 1_000)

    expect(limiter.isRateLimited('first', 100)).toBe(false)
    expect(limiter.isRateLimited('second', 200)).toBe(false)
    expect(limiter.isRateLimited('first', 1_100)).toBe(false)
    expect(limiter.isRateLimited('second', 1_100)).toBe(true)
  })
})

describe('getRateLimitKey', () => {
  it('uses only the Railway ingress header', () => {
    expect(
      getRateLimitKey(
        new Headers({
          'x-real-ip': '198.51.100.8',
          'x-vercel-forwarded-for': '198.51.100.9',
          'x-forwarded-for': '203.0.113.5',
          'cf-connecting-ip': '198.51.100.7',
        })
      )
    ).toBe('198.51.100.8')
    expect(getRateLimitKey(new Headers({ 'x-real-ip': '2001:db8::1' }))).toBe('2001:db8::1')
  })

  it('shares a fallback bucket for missing or invalid trusted headers', () => {
    expect(
      getRateLimitKey(
        new Headers({
          'x-vercel-forwarded-for': '198.51.100.9',
          'x-forwarded-for': '203.0.113.5',
          'cf-connecting-ip': '198.51.100.7',
        })
      )
    ).toBe('unknown')
    expect(getRateLimitKey(new Headers({ 'x-real-ip': '198.51.100.8, 203.0.113.5' }))).toBe('unknown')
    expect(getRateLimitKey(new Headers({ 'x-real-ip': 'invalid' }))).toBe('unknown')
    expect(getRateLimitKey(new Headers())).toBe('unknown')
  })
})
