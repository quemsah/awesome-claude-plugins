'use client'

import { useEffect } from 'react'
import { catalogApiContract, catalogApiUrl } from '../../lib/catalogApi.ts'
import { integer, objectSchema, registerTools, text } from '../../lib/webmcp-register.ts'

async function getPublicJson(url: string, signal?: AbortSignal) {
  const response = await fetch(url, {
    credentials: 'omit',
    redirect: 'error',
    headers: { accept: 'application/json' },
    signal: signal ?? null,
  })
  if (!response.ok) throw new Error(`Public API returned HTTP ${response.status}`)
  return { data: (await response.json()) as unknown }
}

// Tools reject invalid arguments before fetching and deliberately expose smaller pages than HTTP.
const DEFAULT_TOOL_PAGE_SIZE = 10
const MAX_TOOL_PAGE_SIZE = 30
const MAX_TOOL_PAGE = 1000
const { maxQueryLength, sortOptions } = catalogApiContract
const sort = {
  type: 'string',
  enum: [...sortOptions],
  description: `Sort order for matching repositories (defaults to ${sortOptions[0]}).`,
}
const pagination = {
  page: {
    type: 'integer',
    minimum: 0,
    maximum: MAX_TOOL_PAGE,
    description: '0-based page index (defaults to 0).',
  },
  pageSize: {
    type: 'integer',
    minimum: 1,
    maximum: MAX_TOOL_PAGE_SIZE,
    description: `Number of repositories per page, from 1 to ${MAX_TOOL_PAGE_SIZE} (defaults to ${DEFAULT_TOOL_PAGE_SIZE}).`,
  },
}

function sortValue(value: unknown = sortOptions[0]) {
  const option = sortOptions.find((candidate) => candidate === value)
  if (!option) throw new Error('Invalid sort')
  return option
}

function fetchPlugins(query: string, input: Record<string, unknown>, signal?: AbortSignal) {
  const url = catalogApiUrl({
    query,
    sort: sortValue(input.sort),
    page: integer(input.page === undefined ? 0 : input.page, 0, MAX_TOOL_PAGE),
    pageSize: integer(input.pageSize === undefined ? DEFAULT_TOOL_PAGE_SIZE : input.pageSize, 1, MAX_TOOL_PAGE_SIZE),
    view: 'full',
  })
  return getPublicJson(url, signal)
}

export function searchPlugins(input: Record<string, unknown>, signal?: AbortSignal) {
  const args = input ?? {}
  return fetchPlugins(text(args.query, maxQueryLength), args, signal)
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
          maxLength: maxQueryLength,
          description: `Search query (trimmed, 1-${maxQueryLength} characters; requires at least one 2+ character token or multiple tokens to match).`,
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
