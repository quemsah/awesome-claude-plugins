import { isIP } from 'node:net'

type RateLimitEntry = {
  count: number
  resetAt: number
}

export class RateLimiter {
  private readonly entries = new Map<string, RateLimitEntry>()
  private nextCapacityWarningAt = Number.NEGATIVE_INFINITY

  constructor(
    private readonly maxEntries: number,
    private readonly maxRequests: number,
    private readonly windowMs: number
  ) {}

  isRateLimited(key: string, now = Date.now()): boolean {
    const existing = this.entries.get(key)
    if (existing && existing.resetAt > now) {
      if (existing.count >= this.maxRequests) {
        return true
      }
      existing.count++
      return false
    }

    this.entries.delete(key)
    if (this.maxRequests <= 0) {
      return true
    }
    if (!this.reclaimCapacity(now)) {
      if (now >= this.nextCapacityWarningAt) {
        this.nextCapacityWarningAt = now + this.windowMs
        console.warn(JSON.stringify({ event: 'rate_limit_capacity', maxEntries: this.maxEntries }))
      }
      return true
    }

    this.entries.set(key, { count: 1, resetAt: now + this.windowMs })
    return false
  }

  // Fixed windows stay in insertion order. Reclaim expired entries only; when all
  // slots are active, reject new clients rather than resetting existing quotas.
  private reclaimCapacity(now: number): boolean {
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.entries().next()
      if (oldest.done || oldest.value[1].resetAt > now) {
        return false
      }
      this.entries.delete(oldest.value[0])
    }
    return true
  }
}

/**
 * Railway's public HTTP ingress overwrites X-Real-IP. Trust no fallback header:
 * the origin has a public Railway domain as well as a custom domain.
 * Private-network callers must be trusted separately.
 */
export function getRateLimitKey(headers: Headers): string {
  const value = headers.get('x-real-ip')?.trim()
  return value && isIP(value) ? value : 'unknown'
}
