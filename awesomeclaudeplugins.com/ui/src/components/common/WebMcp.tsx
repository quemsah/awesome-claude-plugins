'use client'

import { useEffect } from 'react'
import { integer, objectSchema, registerTools, text } from '../../lib/webmcp-register.ts'
import { sortOptionValues } from '../../lib/sortOptions.ts'

async function getPublicJson(path: string, params: Record<string, string>, signal?: AbortSignal) {
  const response = await fetch(path + '?' + new URLSearchParams(params), {
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal,
  })
  if (!response.ok) throw new Error('Public API returned HTTP ' + response.status)
  return { data: await response.json() as unknown }
}

const sort = { type: 'string', enum: [...sortOptionValues] }
const pagination = {
  page: { type: 'integer', minimum: 0, maximum: 1000 },
  pageSize: { type: 'integer', minimum: 1, maximum: 30 },
}

function sortValue(value: unknown): string {
  if (typeof value !== 'string' || !sortOptionValues.some(option => option === value)) throw new Error('Invalid sort')
  return value
}

export function searchPlugins(input: Record<string, unknown>, signal?: AbortSignal) {
  return getPublicJson('/api/catalog', {
    q: input.query === undefined ? '' : text(input.query, 32),
    sort: sortValue(input.sort ?? sortOptionValues[0]),
    page: String(integer(input.page ?? 0, 0, 1000)),
    pageSize: String(integer(input.pageSize ?? 10, 1, 30)),
  }, signal)
}

const tools = [
  {
    name: 'search_plugins',
    description: 'Search the public Claude Code plugin catalog. Returns matching repositories and available plugin names and descriptions.',
    inputSchema: objectSchema({ query: { type: 'string', minLength: 1, maxLength: 32 }, sort, ...pagination }, ['query']),
    execute: searchPlugins,
  },
  {
    name: 'browse_plugins',
    description: 'Browse the public plugin catalog ranked by stars, forks, plugin count or update time.',
    inputSchema: objectSchema({ sort, ...pagination }),
    execute: (input: Record<string, unknown>, signal?: AbortSignal) => searchPlugins({ sort: input.sort, page: input.page, pageSize: input.pageSize }, signal),
  },
]

export function WebMcp() {
  useEffect(() => {
    const controller = new AbortController()
    registerTools(tools, controller.signal)
    return () => controller.abort()
  }, [])
  return null
}
