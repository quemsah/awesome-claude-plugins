import { expect, it } from 'bun:test'
import { getMcpBundleUrl } from './mcpBundleUrl.ts'

it.each(['https://', 'https://[bad]/file.mcpb', 'https://user:pass@example.com/file.mcpb', 'https://example.com/file.dxt?download=1'])(
  'rejects malformed or unsafe bundle URL %s',
  (url) => {
    expect(getMcpBundleUrl(url)).toBeNull()
  }
)

it('accepts direct secure bundle URLs and rejects unsupported extensions', () => {
  expect(getMcpBundleUrl('https://example.com/tool.MCPB')).toBe('https://example.com/tool.MCPB')
  expect(getMcpBundleUrl('https://example.com/tool.dxt')).toBe('https://example.com/tool.dxt')
  expect(getMcpBundleUrl('https://example.com/tool.zip')).toBeNull()
  expect(getMcpBundleUrl('http://example.com/tool.dxt')).toBeNull()
})
