import { expect, it } from 'bun:test'
import { getAboutBreadcrumbs, getRepoBreadcrumbs, getStatsBreadcrumbs } from './breadcrumbs.ts'
import { BASE_URL } from './constants.ts'

it('builds canonical navigation paths for repository, statistics and about pages', () => {
  const home = { name: 'Home', url: BASE_URL }
  expect(getRepoBreadcrumbs({ name: 'tool.md', owner: { login: 'Example' } })).toEqual([
    home,
    { name: 'tool.md', url: `${BASE_URL}/Example/tool.md` },
  ])
  expect(getStatsBreadcrumbs()).toEqual([home, { name: 'Statistics', url: `${BASE_URL}/stats` }])
  expect(getAboutBreadcrumbs()).toEqual([home, { name: 'About', url: `${BASE_URL}/about` }])
})
