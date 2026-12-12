import { describe, expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { PluginList } from '../repo/PluginList.tsx'
import { Chart, ChartTooltip, ChartTooltipContent } from './chart.tsx'

describe('chart tooltip rendering', () => {
  it('does not render an inactive or empty tooltip', () => {
    expect(renderToStaticMarkup(<ChartTooltipContent active={false} payload={[{ name: 'Repository count', value: 10 }]} />)).toBe('')
    expect(renderToStaticMarkup(<ChartTooltipContent active payload={[]} />)).toBe('')
  })

  it('renders the observed values and removes chart-only props from the HTML', () => {
    const html = renderToStaticMarkup(
      <Chart className="custom-chart">
        <ChartTooltip>
          <ChartTooltipContent
            active
            animationDuration={400}
            label="2026-12-01"
            payload={[
              { name: 'Repository count', value: 1200, color: 'red' },
              { name: 'Snapshot', value: 'Observed' },
            ]}
          />
        </ChartTooltip>
      </Chart>
    )
    expect(html).toContain('custom-chart')
    expect(html).toContain('2026-12-01')
    expect(html).toContain('Repository count: 1200')
    expect(html).toContain('Snapshot: Observed')
    expect(html).toContain('background-color:red')
    expect(html).not.toContain('animationDuration')
  })
})

describe('plugin component links', () => {
  it('renders safe MCP bundle links but keeps inline server names as plain text', () => {
    const html = renderToStaticMarkup(
      <PluginList
        defaultBranch="main"
        items={['https://example.com/tool.mcpb', { local: { command: 'node' } }]}
        repoPath="team/first"
        source="./"
        title="MCP Servers"
      />
    )
    expect(html).toContain('href="https://example.com/tool.mcpb"')
    expect(html).toContain('local')
    expect(html).not.toContain('href="https://github.com/team/first/blob/main/local"')
  })
})
