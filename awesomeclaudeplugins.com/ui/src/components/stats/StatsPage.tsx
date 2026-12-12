'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { Area, AreaChart, Tooltip, XAxis, YAxis } from 'recharts'
import { formatDate } from '../../lib/utils.ts'
import type { StatsItem } from '../../schemas/stats.schema.ts'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../ui/card.tsx'
import { ChartContainer, ChartTooltipContent } from '../ui/chart.tsx'
import { collapseDailySnapshots, resolveStatsDisplay } from './statsView.ts'
import { TimeFilter } from './TimeFilter.tsx'

const timeRangeLabels: Record<string, string> = {
  '7days': 'Last 7 days',
  '30days': 'Last 30 days',
  all: 'All time',
}

const MILLISECONDS_IN_DAY = 1000 * 60 * 60 * 24

interface StatsPageProps {
  stats: StatsItem[]
}

type ChartStatsItem = StatsItem & {
  interpolated?: boolean
}

export function calculateTrend(filteredStats: StatsItem[]): {
  growth: number
  percentage: number
  periodDays: number
  averageDailyIncrease: number
} {
  if (filteredStats.length <= 1) {
    return { growth: 0, percentage: 0, periodDays: 0, averageDailyIncrease: 0 }
  }

  const firstStat = filteredStats.at(0)
  const lastStat = filteredStats.at(-1)
  if (!(firstStat && lastStat)) {
    return { growth: 0, percentage: 0, periodDays: 0, averageDailyIncrease: 0 }
  }

  const firstSize = firstStat.size
  const lastSize = lastStat.size
  const totalGrowth = lastSize - firstSize
  const firstDate = new Date(firstStat.date)
  const lastDate = new Date(lastStat.date)
  const periodDays = Math.max(1, Math.round((lastDate.getTime() - firstDate.getTime()) / MILLISECONDS_IN_DAY))

  const percentage = firstSize > 0 ? Math.round((totalGrowth / firstSize) * 10000) / 100 : 0

  return {
    growth: totalGrowth,
    percentage,
    periodDays,
    averageDailyIncrease: (() => {
      const average = totalGrowth / periodDays
      const roundedMagnitude = Number(`${Math.round(Number(`${Math.abs(average)}e2`))}e-2`)
      return roundedMagnitude === 0 ? 0 : Math.sign(average) * roundedMagnitude
    })(),
  }
}

export function fillMissingDates(stats: StatsItem[]): ChartStatsItem[] {
  if (stats.length <= 1) {
    return [...stats]
  }

  const statsWithDateObjects = stats.map((s) => ({ ...s, dateObj: new Date(s.date) }))
  const sortedStats = statsWithDateObjects.sort((a, b) => a.dateObj.getTime() - b.dateObj.getTime())

  const filledStats: ChartStatsItem[] = []

  for (const [index, currentItem] of sortedStats.entries()) {
    filledStats.push({ id: currentItem.id, date: currentItem.date, interpolated: false, size: currentItem.size })

    const nextItem = sortedStats.at(index + 1)
    if (nextItem) {
      const currentDate = currentItem.dateObj
      const nextDate = nextItem.dateObj

      const d1 = Date.UTC(currentDate.getUTCFullYear(), currentDate.getUTCMonth(), currentDate.getUTCDate())
      const d2 = Date.UTC(nextDate.getUTCFullYear(), nextDate.getUTCMonth(), nextDate.getUTCDate())
      const dayDiff = Math.round((d2 - d1) / MILLISECONDS_IN_DAY)

      if (dayDiff > 1) {
        const currentSize = currentItem.size
        const nextSize = nextItem.size
        const dailyIncrement = (nextSize - currentSize) / dayDiff

        for (let day = 1; day < dayDiff; day++) {
          const missingDate = new Date(d1 + day * MILLISECONDS_IN_DAY)

          const interpolatedSize = Math.round(currentSize + dailyIncrement * day)

          filledStats.push({
            id: Math.round(missingDate.getTime() / 1000),
            date: missingDate.toISOString(),
            interpolated: true,
            size: interpolatedSize,
          })
        }
      }
    }
  }

  return filledStats
}

function removeTitleTag(container: HTMLElement | null) {
  if (!container) return
  const titleTags = container.querySelectorAll('.recharts-wrapper title')
  titleTags.forEach((tag) => {
    tag.remove()
  })
}

export function StatsPage({ stats }: StatsPageProps) {
  const chartRef = useRef<HTMLDivElement>(null)
  const [timeRange, setTimeRange] = useState('all')

  const dailyStats = useMemo(() => collapseDailySnapshots(stats), [stats])
  const { isEmptyRange, displayStats } = useMemo(() => resolveStatsDisplay(dailyStats, timeRange), [dailyStats, timeRange])

  const chartData = useMemo(() => {
    const filledData = fillMissingDates(displayStats)
    return filledData.map((item) => ({
      date: item.date,
      interpolated: item.interpolated ?? false,
      size: item.size,
      formattedDate: formatDate(new Date(item.date)),
      snapshotType: item.interpolated ? 'Interpolated' : 'Observed',
    }))
  }, [displayStats])

  const trendData = useMemo(() => calculateTrend(displayStats), [displayStats])

  const activeRangeLabel = isEmptyRange ? timeRangeLabels.all : (timeRangeLabels[timeRange] ?? 'the selected period')
  const latestSnapshotLabel = chartData.at(-1)?.formattedDate ?? ''
  const firstChartItem = chartData.at(0)
  const lastChartItem = chartData.at(-1)
  const chartDateRange = firstChartItem && lastChartItem ? ` (${firstChartItem.formattedDate} to ${lastChartItem.formattedDate})` : ''

  useEffect(() => {
    if (!chartRef.current) return

    const observer = new MutationObserver(() => {
      removeTitleTag(chartRef.current)
    })

    observer.observe(chartRef.current, {
      childList: true,
      subtree: true,
    })

    removeTitleTag(chartRef.current)

    return () => observer.disconnect()
  }, [])

  return (
    <div className="space-y-6">
      <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <TimeFilter onTimeRangeChange={setTimeRange} value={timeRange} />
        {!isEmptyRange && timeRange !== 'all' && trendData.periodDays > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium">Trend:</span>
            <span className={`font-bold ${trendData.growth >= 0 ? 'text-success' : 'text-danger'}`}>
              {trendData.growth >= 0 ? '+' : ''}
              {trendData.growth.toLocaleString('en-US')} ({trendData.percentage}%)
            </span>
          </div>
        )}
      </div>

      {isEmptyRange ? (
        <div className="border-border bg-muted text-muted-foreground rounded-md border px-4 py-3 text-sm" role="status">
          No snapshots were recorded for {timeRangeLabels[timeRange] ?? 'the selected period'}. Showing the latest snapshot from{' '}
          <span className="text-foreground font-medium">{latestSnapshotLabel}</span>.
        </div>
      ) : null}

      <div className="grid gap-6 md:grid-cols-2">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">
              <h2>Total repositories</h2>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{chartData.at(-1)?.size.toLocaleString('en-US') ?? '0'}</div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">
              <h2>Avg daily increase</h2>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              {trendData.averageDailyIncrease >= 0 ? '+' : ''}
              {trendData.averageDailyIncrease.toLocaleString('en-US')}
            </div>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>
            <h2>Repository count over time</h2>
          </CardTitle>
          <CardDescription>
            {activeRangeLabel}
            {chartDateRange}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ChartContainer
            aria-label="Repository growth chart showing daily repository count over time"
            className="h-100"
            config={{
              size: {
                label: 'Repository count',
              },
            }}
            ref={chartRef}
            role="img"
          >
            <AreaChart aria-label="Repository growth over time" data={chartData} margin={{ top: 0, right: 8, left: 0, bottom: 0 }}>
              <defs>
                <linearGradient id="fillSize" x1="0" x2="0" y1="0" y2="1">
                  <stop offset="5%" stopColor="var(--chart-1)" stopOpacity={0.8} />
                  <stop offset="95%" stopColor="var(--chart-1)" stopOpacity={0.1} />
                </linearGradient>
              </defs>
              <XAxis
                aria-label="Date"
                axisLine={false}
                dataKey="formattedDate"
                tickFormatter={(value) => value}
                tickLine={false}
                tickMargin={8}
              />
              <YAxis
                aria-label="Repository count"
                axisLine={false}
                tickFormatter={(value) =>
                  value >= 1000 ? `${(value / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })}k` : `${value}`
                }
                tickLine={false}
                tickMargin={4}
                width={32}
              />
              <Tooltip content={<ChartTooltipContent />} />
              <Area
                dataKey="size"
                fill="url(#fillSize)"
                fillOpacity={0.4}
                name="Repository count"
                stackId="a"
                stroke="var(--chart-1)"
                type="monotone"
              />
            </AreaChart>
          </ChartContainer>
          <details className="mt-6">
            <summary className="cursor-pointer text-sm font-medium">View chart data as a table</summary>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">Repository count over time</caption>
                <thead>
                  <tr className="border-b">
                    <th className="p-2" scope="col">
                      Date
                    </th>
                    <th className="p-2" scope="col">
                      Repository count
                    </th>
                    <th className="p-2" scope="col">
                      Snapshot type
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {chartData.map((item) => (
                    <tr className="border-b" key={item.date}>
                      <td className="p-2">{item.formattedDate}</td>
                      <td className="p-2">{item.size.toLocaleString('en-US')}</td>
                      <td className="p-2">{item.snapshotType}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </CardContent>
      </Card>
    </div>
  )
}
