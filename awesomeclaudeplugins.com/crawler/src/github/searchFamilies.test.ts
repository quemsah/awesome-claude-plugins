import { expect, it } from 'bun:test'
import { discoverySearchFamilies } from './searchFamilies.js'

it('builds the two marketplace discovery queries in stable order', () => {
  expect(discoverySearchFamilies.map(({ queryFamily }) => queryFamily)).toEqual([
    'marketplace_filename_path',
    'marketplace_path_literal',
    'plugin_filename_path',
  ])
  expect(discoverySearchFamilies.map(({ buildQuery }) => buildQuery([12, 34]))).toEqual([
    'filename:marketplace.json path:.claude-plugin size:12..34',
    '.claude-plugin/marketplace.json in:path size:12..34',
    'filename:plugin.json path:.claude-plugin size:12..34',
  ])
})
