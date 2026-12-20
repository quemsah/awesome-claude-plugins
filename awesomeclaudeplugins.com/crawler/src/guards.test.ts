import { expect, it } from 'bun:test'
import { isAbort, nonnegativeInteger, record, retryAfter } from './guards.js'

it('recognizes plain object records only', () => {
  expect(record({})).toBe(true)
  expect(record({ value: 1 })).toBe(true)
  expect(record(null)).toBe(false)
  expect(record([])).toBe(false)
  expect(record('text')).toBe(false)
  expect(record(1)).toBe(false)
})

it('accepts only non-negative safe integer counts', () => {
  expect(nonnegativeInteger(0)).toBe(true)
  expect(nonnegativeInteger(42)).toBe(true)
  expect(nonnegativeInteger(-1)).toBe(false)
  expect(nonnegativeInteger(1.5)).toBe(false)
  expect(nonnegativeInteger(Number.MAX_SAFE_INTEGER + 1)).toBe(false)
  expect(nonnegativeInteger('1')).toBe(false)
  expect(nonnegativeInteger(null)).toBe(false)
})

it('detects abort and timeout errors by name', () => {
  const abort = new Error('aborted')
  abort.name = 'AbortError'
  const timeout = new Error('timed out')
  timeout.name = 'TimeoutError'
  expect(isAbort(abort)).toBe(true)
  expect(isAbort(timeout)).toBe(true)
  expect(isAbort(new Error('other'))).toBe(false)
  expect(isAbort('AbortError')).toBe(false)
  expect(isAbort(null)).toBe(false)
})

it('parses Retry-After seconds and HTTP dates', () => {
  const now = Date.parse('2026-09-23T12:00:00.000Z')
  expect(retryAfter(new Headers(), now)).toBeNull()
  expect(retryAfter(new Headers({ 'retry-after': '4' }), now)).toBe(4000)
  expect(retryAfter(new Headers({ 'Retry-After': '1.2' }), now)).toBe(1200)
  expect(retryAfter(new Headers({ 'retry-after': 'Wed, 23 Sep 2026 12:00:10 GMT' }), now)).toBe(10_000)
  expect(retryAfter(new Headers({ 'retry-after': 'Wed, 23 Sep 2026 11:59:50 GMT' }), now)).toBe(0)
  expect(retryAfter(new Headers({ 'retry-after': '' }), now)).toBeNull()
  expect(retryAfter(new Headers({ 'retry-after': 'not a date' }), now)).toBeNull()
})
