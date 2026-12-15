'use client'

import { useEffect } from 'react'
import { sortOptionValues } from '../../lib/sortOptions.ts'
import { integer, objectSchema, registerTools, text } from '../../lib/webmcp-register.ts'

async function getPublicJson(path: string, params: Record<string, string>, signal?: AbortSignal) {
  const response = await fetch(`${path}?${new URLSearchParams(params)}`, {
    credentials: 'omit',
    redirect: 'error',
    headers: { accept: 'application/json' },
    signal: signal ?? null,
  })
  if (!response.ok) throw new Error(`Public API returned HTTP ${response.status}`)
  return { data: (await response.json()) as unknown }
}

const sort = {
  type: 'string',
  enum: [...sortOptionValues],
  description: 'Sort order for matching repositories (defaults to stars-desc).',
}
const pagination = {
  page: {
    type: 'integer',
    minimum: 0,
    maximum: 1000,
    description: '0-based page index (defaults to 0).',
  },
  pageSize: {
    type: 'integer',
    minimum: 1,
    maximum: 30,
    description: 'Number of repositories per page, from 1 to 30 (defaults to 10).',
  },
}

function sortValue(value: unknown): string {
  if (typeof value !== 'string' || !sortOptionValues.some((option) => option === value)) throw new Error('Invalid sort')
  return value
}

function fetchPlugins(query: string, input: Record<string, unknown>, signal?: AbortSignal) {
  return getPublicJson(
    '/api/catalog',
    {
      q: query,
      sort: sortValue(input.sort === undefined ? sortOptionValues[0] : input.sort),
      page: String(integer(input.page === undefined ? 0 : input.page, 0, 1000)),
      pageSize: String(integer(input.pageSize === undefined ? 10 : input.pageSize, 1, 30)),
    },
    signal
  )
}

export function searchPlugins(input: Record<string, unknown>, signal?: AbortSignal) {
  const args = input ?? {}
  return fetchPlugins(text(args.query, 32), args, signal)
}

export function browsePlugins(input: Record<string, unknown> = {}, signal?: AbortSignal) {
  return fetchPlugins('', input ?? {}, signal)
}

const tools = [
  {
    name: 'search_plugins',
    description: 'Search the public Claude Code plugin catalog. Returns matching repositories and available plugin names and descriptions.',
    inputSchema: objectSchema(
      {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: 32,
          description: 'Search query (trimmed, 1-32 characters; requires at least one 2+ character token or multiple tokens to match).',
        },
        sort,
        ...pagination,
      },
      ['query']
    ),
    execute: searchPlugins,
  },
  {
    name: 'browse_plugins',
    description: 'Browse the public plugin catalog ranked by stars, forks, plugin count or update time.',
    inputSchema: objectSchema({ sort, ...pagination }),
    execute: browsePlugins,
  },
]

export function installWebMcp() {
  const controller = new AbortController()
  registerTools(tools, controller.signal)
  return () => controller.abort()
}

export function WebMcp() {
  useEffect(installWebMcp, [])
  return null
}
