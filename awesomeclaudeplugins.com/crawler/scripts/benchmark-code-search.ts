import { GitHubClient, GitHubTemporaryError } from '../src/github/client.js'
import { CODE_SEARCH_ADAPTIVE_START_MS, CODE_SEARCH_MIN_SPACING_MS, type CodeSearchPacing, type RateLog } from '../src/github/rateBudget.js'
import { discoverySearchFamilies } from '../src/github/searchFamilies.js'
import type { SizeRange } from '../src/github/sizeRanges.js'
import { type RateTracker, rateTracker } from '../src/service/rateTracker.js'
import { throwIfShutdown } from '../src/shutdown.js'

type SearchWork = { query: string; page: number }
const sampleRanges: SizeRange[] = [
  [0, 99],
  [100, 199],
  [200, 399],
  [400, 599],
  [600, 799],
  [800, 999],
  [1000, 1249],
  [1250, 1499],
  [1500, 1999],
  [2000, 2999],
  [3000, 4999],
  [5000, 7999],
  [8000, 11999],
  [12000, 19999],
  [20000, 39999],
  [40000, 400000],
]

export function benchmarkInputs(env: NodeJS.ProcessEnv, now: number): { maxPages: number; deadline: number } {
  const maxPages = Number(env.CODE_SEARCH_BENCHMARK_PAGES ?? '240')
  const deadline = Date.parse(env.CODE_SEARCH_BENCHMARK_DEADLINE_UTC ?? '')
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 500) throw new Error('Benchmark page limit must be 1..500')
  if (!Number.isFinite(deadline) || deadline <= now || deadline - now > 4 * 3_600_000) {
    throw new Error('Benchmark requires a future deadline within four hours, before the next scheduled crawl')
  }
  return { maxPages, deadline }
}

export function* benchmarkQueries(): Generator<string> {
  for (const range of sampleRanges) {
    for (const family of discoverySearchFamilies) yield family.buildQuery(range)
  }
}

type BenchmarkClient = Pick<GitHubClient, 'searchCode' | 'setCodeSearchPacing' | 'isCodeSearchCircuitOpen'>
type Report = {
  profile: CodeSearchPacing
  logicalPages: number
  failedPages: number
  durationMs: number
  successfulPagesPerHour: number
  completePagesPerHour: number
  returnedItems: number
  uniqueRepositories: number
  circuitOpen: boolean
  completed: boolean
  buckets: RateTracker['buckets']
}

export async function benchmark(
  client: BenchmarkClient,
  trackers: { current: RateTracker },
  maxPages: number,
  signal: AbortSignal,
  report: (event: string, value: unknown) => void,
  now = Date.now,
): Promise<{ fixed: Report; adaptive?: Report }> {
  const plan: SearchWork[] = []
  async function phase(profile: CodeSearchPacing, replay: boolean): Promise<Report> {
    trackers.current = rateTracker()
    client.setCodeSearchPacing(profile)
    const started = now()
    let logicalPages = 0
    let failedPages = 0
    let completed = false
    let returnedItems = 0
    const repositories = new Set<string>()
    const limit = replay ? plan.length : maxPages
    const search = async (work: SearchWork) => {
      throwIfShutdown(signal)
      if (!replay) plan.push(work)
      logicalPages++
      try {
        const result = await client.searchCode(work.query, work.page)
        returnedItems += result.items.length
        for (const item of result.items) repositories.add(item.repository.html_url.toLowerCase())
        return result
      } catch (error) {
        if (signal.aborted || !(error instanceof GitHubTemporaryError)) throw error
        failedPages++
        return null
      } finally {
        if (logicalPages % 20 === 0)
          report('benchmark.progress', {
            profile,
            logicalPages,
            failedPages,
            buckets: trackers.current.buckets,
            durationMs: now() - started,
          })
      }
    }
    const snapshot = (): Report => {
      const durationMs = Math.max(1, now() - started)
      const buckets = trackers.current.buckets
      const successful = buckets.code_search.successfulPages ?? 0
      return {
        profile,
        logicalPages,
        failedPages,
        durationMs,
        returnedItems,
        uniqueRepositories: repositories.size,
        successfulPagesPerHour: Math.round((successful * 3_600_000) / durationMs),
        completePagesPerHour: Math.round(((successful - (buckets.code_search.incompletePages ?? 0)) * 3_600_000) / durationMs),
        circuitOpen: client.isCodeSearchCircuitOpen(),
        completed,
        buckets,
      }
    }
    try {
      if (replay) {
        for (const work of plan) {
          if (client.isCodeSearchCircuitOpen()) break
          await search(work)
        }
      } else {
        for (const query of benchmarkQueries()) {
          if (logicalPages >= limit || client.isCodeSearchCircuitOpen()) break
          const first = await search({ query, page: 1 })
          if (!first) continue
          const pages = Math.min(10, Math.ceil(first.total_count / 100))
          for (let page = 2; page <= pages; page++) {
            if (logicalPages >= limit || client.isCodeSearchCircuitOpen()) break
            await search({ query, page })
          }
        }
      }
      completed = logicalPages === limit && !client.isCodeSearchCircuitOpen() && !signal.aborted
    } finally {
      report('benchmark.phase_completed', snapshot())
    }
    return snapshot()
  }

  const fixed = await phase({ mode: 'fixed', spacingMs: CODE_SEARCH_MIN_SPACING_MS }, false)
  if (!fixed.completed) return { fixed }
  const adaptive = await phase({ mode: 'adaptive', spacingMs: CODE_SEARCH_ADAPTIVE_START_MS }, true)
  return { fixed, adaptive }
}

async function main() {
  const { maxPages, deadline } = benchmarkInputs(process.env, Date.now())
  const token = process.env.GITHUB_READ_TOKEN?.trim()
  if (!token) throw new Error('GITHUB_READ_TOKEN is required')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()))
  const stop = () => controller.abort()
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  const trackers = { current: rateTracker() }
  const log: RateLog = (event) => trackers.current.log(event)
  const client = new GitHubClient({ token, signal: controller.signal, log })
  const report = (event: string, value: unknown) => console.log(JSON.stringify({ event, timestamp: new Date().toISOString(), value }))
  try {
    report('benchmark.started', { maxPages, deadline: new Date(deadline).toISOString() })
    const result = await benchmark(client, trackers, maxPages, controller.signal, report)
    report('benchmark.completed', result)
    if (!result.fixed.completed || !result.adaptive?.completed) process.exitCode = 1
  } catch (error) {
    report('benchmark.stopped', {
      reason: controller.signal.aborted ? 'deadline-or-shutdown' : error instanceof Error ? error.name : 'unknown',
    })
    process.exitCode = 1
  } finally {
    clearTimeout(timer)
    process.off('SIGTERM', stop)
    process.off('SIGINT', stop)
  }
}

if (import.meta.main) await main()
