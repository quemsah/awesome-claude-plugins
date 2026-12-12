import { describe, expect, it } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { StatsItem } from '../../schemas/stats.schema.ts'
import { calculateTrend, fillMissingDates, StatsPage } from './StatsPage.tsx'

const DAY = 1000 * 60 * 60 * 24
const LATEST = Date.UTC(2026, 8, 19)

function snapshots(entries: Array<{ daysAgo: number; size: number }>): StatsItem[] {
  return entries.map((entry, index) => ({
    id: index + 1,
    date: new Date(LATEST - entry.daysAgo * DAY).toISOString(),
    size: entry.size,
  }))
}

const history = snapshots([
  { daysAgo: 20, size: 100 },
  { daysAgo: 10, size: 180 },
  { daysAgo: 3, size: 250 },
  { daysAgo: 0, size: 300 },
])

const lastWeek = history.slice(2)

describe('calculateTrend', () => {
  it('averages the increase over the range it is given', () => {
    expect(calculateTrend(history).averageDailyIncrease).toBe(10)
    expect(calculateTrend(lastWeek).averageDailyIncrease).toBe(16.67)
  })

  it('rounds midpoint averages symmetrically for growth and decline', () => {
    const growth = snapshots([
      { daysAgo: 200, size: 1000 },
      { daysAgo: 0, size: 1201 },
    ])
    const decline = snapshots([
      { daysAgo: 200, size: 1201 },
      { daysAgo: 0, size: 1000 },
    ])

    expect(calculateTrend(growth).averageDailyIncrease).toBe(1.01)
    expect(calculateTrend(decline).averageDailyIncrease).toBe(-1.01)
  })

  it('reports zero for a range too short to measure', () => {
    expect(calculateTrend(lastWeek.slice(1)).averageDailyIncrease).toBe(0)
    expect(calculateTrend([]).averageDailyIncrease).toBe(0)
  })
})

describe('fillMissingDates', () => {
  it('returns short histories unchanged and interpolates calendar gaps in chronological order', () => {
    expect(fillMissingDates([])).toEqual([])
    expect(fillMissingDates(lastWeek.slice(1))).toEqual(lastWeek.slice(1))

    const filled = fillMissingDates([
      { id: 2, date: '2026-09-03T00:00:00.000Z', size: 30 },
      { id: 1, date: '2026-09-01T00:00:00.000Z', size: 10 },
    ])

    expect(filled).toEqual([
      { id: 1, date: '2026-09-01T00:00:00.000Z', interpolated: false, size: 10 },
      { id: 1788307200, date: '2026-09-02T00:00:00.000Z', interpolated: true, size: 20 },
      { id: 2, date: '2026-09-03T00:00:00.000Z', interpolated: false, size: 30 },
    ])
  })
})

describe('StatsPage', () => {
  it('renders the latest count, range label, interpolated history, and accessible data table', () => {
    const html = renderToStaticMarkup(createElement(StatsPage, { stats: history }))

    expect(html).toContain('Total repositories')
    expect(html).toContain('300')
    expect(html).toContain('All time')
    expect(html).toContain('View chart data as a table')
    expect(html).toContain('Observed')
    expect(html).toContain('Interpolated')
    expect(html).toContain('Repository count over time')
  })

  it('renders zero values and an empty accessible data table when history is absent', () => {
    const html = renderToStaticMarkup(createElement(StatsPage, { stats: [] }))

    expect(html).toContain('Total repositories')
    expect(html).toContain('>0</div>')
    expect(html).toContain('View chart data as a table')
    expect(html).not.toContain('Interpolated')
  })
})
