import { expect, it } from 'bun:test'
import { validateSnapshot } from './validate.js'

const validRepo = {
  stargazers_count: 12,
  forks_count: 0,
  subscribers_count: 3,
  description: null,
  owner: 'Owner',
  repo_name: 'Repo',
  plugins_count: null,
  catalog_updated_at: '2026-01-01T00:00:00.000Z',
  id: 7,
}
const validStats = [{ id: 5, date: '2026-01-01T00:00:00.000Z', size: 1 }]

it('accepts UTF-8 JSON preserving canonical case and null fields', () => {
  expect(() =>
    validateSnapshot(Buffer.from(`${JSON.stringify([validRepo])}\n`, 'utf8'), `${JSON.stringify(validStats)}\n`, {
      expectedSize: 1,
      requireLatestSize: true,
    }),
  ).not.toThrow()
})

it('reports issue count and paths for malformed records instead of silently dropping them', () => {
  const malformed = { ...validRepo, owner: 'bad/owner', stargazers_count: -1, plugins_count: 1.5 }
  const extra = { ...validRepo, id: 8, repo_updated: 'internal' }
  expect(() => validateSnapshot(JSON.stringify([malformed, extra]), JSON.stringify(validStats))).toThrow(
    /4 issues.*repos\[0\]\.owner.*repos\[0\]\.stargazers_count.*repos\[0\]\.plugins_count.*repos\[1\]\.repo_updated/s,
  )
})

it('uses the public plugin-summary contract when validating parsed snapshots', () => {
  const valid = { ...validRepo, plugins: [] }
  expect(() => validateSnapshot(JSON.stringify([valid]), JSON.stringify(validStats))).not.toThrow()
  const malformed = [{ ...validRepo, plugins: [{ description: `bad${String.fromCharCode(0xd800)}` }] }]
  expect(() => validateSnapshot(JSON.stringify(malformed), JSON.stringify(validStats))).toThrow(/invalid public plugin summary/)
})

it('validates public plugin summary counts up to 500 and rejects beyond 500', () => {
  const plugins500 = Array.from({ length: 500 }, (_, i) => ({ name: `plugin-${i + 1}` }))
  const valid = [{ ...validRepo, plugins: plugins500, plugins_count: 500 }]
  expect(() => validateSnapshot(JSON.stringify(valid), JSON.stringify(validStats))).not.toThrow()

  const plugins501 = Array.from({ length: 501 }, (_, i) => ({ name: `plugin-${i + 1}` }))
  const overLimit = [{ ...validRepo, plugins: plugins501, plugins_count: 501 }]
  expect(() => validateSnapshot(JSON.stringify(overLimit), JSON.stringify(validStats))).toThrow(/repos\[0\]\.plugins/)
})

it('keeps diagnostic paths but excludes arbitrary field names that could contain secrets', () => {
  const malformed = { ...validRepo, stargazers_count: -1, 'token-private-value': true }
  let thrown: unknown
  try {
    validateSnapshot(JSON.stringify([malformed]), JSON.stringify(validStats))
  } catch (error) {
    thrown = error
  }
  expect(thrown).toMatchObject({ count: 2, paths: ['repos[0]', 'repos[0].stargazers_count'] })
  expect(JSON.stringify((thrown as { paths: string[] }).paths)).not.toContain('token-private-value')
})

it('rejects wrong top-level shape and empty snapshots instead of returning empty success', () => {
  expect(() => validateSnapshot('{"rows":[]}', JSON.stringify(validStats))).toThrow(/repos.*array/i)
  expect(() => validateSnapshot('[]', JSON.stringify(validStats))).toThrow(/repos.*empty/i)
  expect(() => validateSnapshot(JSON.stringify([validRepo]), '[]')).toThrow(/stats.*empty/i)
  expect(() => validateSnapshot('not json', JSON.stringify(validStats))).toThrow(/repos.*JSON/i)
})

it('reports malformed stats paths, dates, ids and sizes, without requiring historical sizes to match today', () => {
  expect(() =>
    validateSnapshot(
      JSON.stringify([validRepo]),
      JSON.stringify([
        { id: 2, date: '2026-01-01T00:00:00.000Z', size: 0 },
        { id: 2, date: 'bad', size: -4 },
      ]),
    ),
  ).toThrow(/stats\[1\]\.id.*stats\[1\]\.date.*stats\[1\]\.size/s)
  expect(() => validateSnapshot(JSON.stringify([validRepo]), JSON.stringify([{ ...validStats[0], size: 0 }]))).not.toThrow()
})

it('rejects inconsistent catalog size and a mismatching latest stats draft when requested', () => {
  expect(() => validateSnapshot(JSON.stringify([validRepo]), JSON.stringify(validStats), { expectedSize: 2 })).toThrow(/repos.*size.*2/i)
  expect(() =>
    validateSnapshot(JSON.stringify([validRepo]), JSON.stringify([{ ...validStats[0], size: 2 }]), {
      requireLatestSize: true,
    }),
  ).toThrow(/stats\[0\]\.size.*repos.*1/i)
})

it('rejects malformed UTF-8 byte sequences and unpaired surrogate strings', () => {
  expect(() => validateSnapshot(Uint8Array.of(0xff), JSON.stringify(validStats))).toThrow(/repos.*UTF-8/i)
  expect(() => validateSnapshot(JSON.stringify([validRepo]), `[\ud800]`)).toThrow(/stats.*UTF-8/i)
})

it('requires a canonical UTC timestamp for each repository catalog record', () => {
  expect(() =>
    validateSnapshot(JSON.stringify([{ ...validRepo, catalog_updated_at: '2026-01-01T00:00:00Z' }]), JSON.stringify(validStats)),
  ).toThrow(/catalog_updated_at.*valid ISO UTC timestamp/)
  const { catalog_updated_at: _, ...missingTimestamp } = validRepo
  expect(() => validateSnapshot(JSON.stringify([missingTimestamp]), JSON.stringify(validStats))).toThrow(
    /catalog_updated_at.*required field/i,
  )
})

it('accepts optional canonical UTC freshness metadata and rejects malformed dates', () => {
  const valid = {
    ...validRepo,
    pushed_at: '2026-10-30T12:00:00.000Z',
    catalog_added_at: '2025-01-02T00:00:00.000Z',
    archived: false,
    license: 'MIT',
  }
  expect(() => validateSnapshot(JSON.stringify([valid]), JSON.stringify(validStats))).not.toThrow()
  expect(() => validateSnapshot(JSON.stringify([{ ...valid, pushed_at: '2026-10-30T12:00:00Z' }]), JSON.stringify(validStats))).toThrow(
    /pushed_at.*valid ISO UTC timestamp/,
  )
})
