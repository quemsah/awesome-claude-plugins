import { describe, expect, it } from 'bun:test'
import type { CodeSearchPacing } from '../src/github/rateBudget.js'
import { rateTracker } from '../src/service/rateTracker.js'
import { benchmark, benchmarkInputs, benchmarkQueries } from './benchmark-code-search.js'

describe('Code Search benchmark', () => {
  it('requires a bounded page count and a deadline within four hours', () => {
    const now = Date.parse('2026-12-27T09:00:00Z')
    const env = { CODE_SEARCH_BENCHMARK_DEADLINE_UTC: '2026-12-27T12:00:00Z' }
    expect(benchmarkInputs(env, now).maxPages).toBe(240)
    expect(benchmarkInputs({ ...env, CODE_SEARCH_BENCHMARK_PAGES: '100' }, now).maxPages).toBe(100)
    for (const invalid of ['0', '501', '2.5', 'oops']) {
      expect(() => benchmarkInputs({ ...env, CODE_SEARCH_BENCHMARK_PAGES: invalid }, now)).toThrow()
    }
    expect(() => benchmarkInputs({}, now)).toThrow()
    expect(() => benchmarkInputs({ CODE_SEARCH_BENCHMARK_DEADLINE_UTC: '2026-12-27T14:00:00Z' }, now)).toThrow()
    expect([...benchmarkQueries()]).toHaveLength(48)
  })

  it('replays identical logical query/page pairs, uses one client, and measures successful pages', async () => {
    let time = 0
    const trackers = { current: rateTracker() }
    let mode: CodeSearchPacing['mode'] = 'fixed'
    const calls: Record<CodeSearchPacing['mode'], Array<[string, number]>> = { fixed: [], adaptive: [] }
    const result = await benchmark(
      {
        setCodeSearchPacing: (profile) => {
          mode = profile.mode
        },
        isCodeSearchCircuitOpen: () => false,
        searchCode: async (query, page) => {
          calls[mode].push([query, page])
          time += mode === 'fixed' ? 12_000 : 10_000
          trackers.current.log({ bucket: 'code_search', request: true })
          trackers.current.log({ bucket: 'code_search', codeSearchPage: 'complete' })
          return { total_count: 350, incomplete_results: false, items: [] }
        },
      },
      trackers,
      12,
      new AbortController().signal,
      () => {},
      () => time,
    )
    expect(calls.fixed).toHaveLength(12)
    expect(calls.adaptive).toEqual(calls.fixed)
    expect(new Set(calls.fixed.map(([query]) => query)).size).toBe(3)
    expect(result.fixed).toMatchObject({ completed: true, logicalPages: 12, completePagesPerHour: 300 })
    expect(result.adaptive).toMatchObject({ completed: true, logicalPages: 12, completePagesPerHour: 360 })
  })

  it('does not continue with another profile after the circuit opens', async () => {
    const trackers = { current: rateTracker() }
    let calls = 0
    let profiles = 0
    const result = await benchmark(
      {
        setCodeSearchPacing: () => {
          profiles++
        },
        isCodeSearchCircuitOpen: () => calls >= 1,
        searchCode: async () => {
          calls++
          return { total_count: 100, incomplete_results: false, items: [] }
        },
      },
      trackers,
      12,
      new AbortController().signal,
      () => {},
    )
    expect(calls).toBe(1)
    expect(profiles).toBe(1)
    expect(result.fixed.completed).toBe(false)
    expect(result.adaptive).toBeUndefined()
  })
})
