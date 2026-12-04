import { type AgentSkillFrontmatter, getSkillFrontmatterIssue, parseSkillFrontmatter } from '@awesome-claude-plugins/catalog-contract'
import { isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml'

export const SKILL_MANIFEST_MAX_BYTES = 256 * 1024
export const SKILL_FRONTMATTER_MAX_BYTES = 16 * 1024
export const SKILL_FRONTMATTER_MAX_KEYS = 128
export const SKILL_FRONTMATTER_MAX_DEPTH = 8
export const SKILL_PARSER_VERSION = 1

export type SkillManifestDiagnosticCode = 'missing_frontmatter' | 'policy_limit' | 'parse_error' | 'format_invalid'

export type SkillManifestDiagnostic = {
  code: SkillManifestDiagnosticCode
  message: string
  path?: Array<string | number>
}

export type SkillManifestParseResult =
  | { ok: true; manifest: AgentSkillFrontmatter; body: string; parserVersion: number }
  | { ok: false; diagnostic: SkillManifestDiagnostic; parserVersion: number }

type NodeLike = {
  anchor?: string
  tag?: string
  items?: NodeLike[] | Array<{ key?: NodeLike; value?: NodeLike }>
  value?: unknown
}

function failure(code: SkillManifestDiagnosticCode, message: string, path?: Array<string | number>): SkillManifestParseResult {
  return { ok: false, diagnostic: { code, message, ...(path ? { path } : {}) }, parserVersion: SKILL_PARSER_VERSION }
}

function bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

function visitYamlNode(node: NodeLike, depth: number, budget: { keys: number }): SkillManifestDiagnostic | undefined {
  if (depth > SKILL_FRONTMATTER_MAX_DEPTH) return { code: 'policy_limit', message: 'YAML nesting depth exceeds the policy limit' }
  if (isAlias(node as never)) return { code: 'format_invalid', message: 'YAML aliases are not supported' }
  if (node.anchor) return { code: 'format_invalid', message: 'YAML anchors are not supported' }
  if (node.tag) return { code: 'format_invalid', message: 'Explicit YAML tags are not supported' }

  if (isMap(node as never)) {
    for (const pair of node.items as Array<{ key: NodeLike; value: NodeLike }>) {
      budget.keys += 1
      if (budget.keys > SKILL_FRONTMATTER_MAX_KEYS) {
        return { code: 'policy_limit', message: 'YAML key count exceeds the policy limit' }
      }
      if (!isScalar(pair.key as never) || typeof pair.key.value !== 'string') {
        return { code: 'format_invalid', message: 'YAML mapping keys must be strings' }
      }
      if (pair.key.value === '<<') return { code: 'format_invalid', message: 'YAML merge keys are not supported' }
      const keyIssue = visitYamlNode(pair.key, depth + 1, budget)
      if (keyIssue) return keyIssue
      const valueIssue = visitYamlNode(pair.value, depth + 1, budget)
      if (valueIssue) return valueIssue
    }
  } else if (isSeq(node as never)) {
    for (const item of node.items as NodeLike[]) {
      const issue = visitYamlNode(item, depth + 1, budget)
      if (issue) return issue
    }
  }
  return undefined
}

function toPlainValue(node: NodeLike): unknown {
  if (isScalar(node as never)) return node.value
  if (isSeq(node as never)) return (node.items as NodeLike[]).map(toPlainValue)
  if (isMap(node as never)) {
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>
    for (const pair of node.items as Array<{ key: NodeLike; value: NodeLike }>) {
      output[String(pair.key.value)] = toPlainValue(pair.value)
    }
    return output
  }
  return null
}

function partitionFrontmatter(value: Record<string, unknown>): Record<string, unknown> {
  const known = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools', 'extensions'])
  const extensionValues = Object.fromEntries(Object.entries(value).filter(([key]) => !known.has(key)))
  const suppliedExtensions = value.extensions
  // Do not let unknown fields hide invalid explicit extensions or overwrite them.
  if (Object.hasOwn(value, 'extensions')) {
    if (!suppliedExtensions || typeof suppliedExtensions !== 'object' || Array.isArray(suppliedExtensions)) return value
    if (Object.keys(extensionValues).some((key) => Object.hasOwn(suppliedExtensions, key))) {
      return { ...value, extensions: null }
    }
  }
  const extensions = Object.hasOwn(value, 'extensions')
    ? { ...(suppliedExtensions as Record<string, unknown>), ...extensionValues }
    : Object.keys(extensionValues).length > 0
      ? extensionValues
      : undefined
  const frontmatter = Object.fromEntries(Object.entries(value).filter(([key]) => known.has(key)))
  return { ...frontmatter, ...(extensions ? { extensions } : {}) }
}

/** Parse a strict Agent Skills SKILL.md without evaluating or expanding its contents. */
export function parseSkillMarkdown(source: string): SkillManifestParseResult {
  if (bytes(source) > SKILL_MANIFEST_MAX_BYTES) return failure('policy_limit', 'SKILL.md exceeds the 256 KiB policy limit')
  if (source.startsWith('\uFEFF')) return failure('format_invalid', 'UTF-8 BOM is not supported')

  const opening = source.startsWith('---\r\n') ? 5 : source.startsWith('---\n') ? 4 : -1
  if (opening < 0) return failure('missing_frontmatter', 'Expected YAML frontmatter starting with --- on the first line')

  const closingDelimiter = /^---[ \t]*\r?$/mu
  const remainder = source.slice(opening)
  const closingMatch = closingDelimiter.exec(remainder)
  if (!closingMatch) return failure('missing_frontmatter', 'Expected a closing YAML frontmatter delimiter')
  const yamlText = remainder.slice(0, closingMatch.index)
  // Keep the source body byte-for-byte (including CRLF) because this module validates metadata,
  // it does not rewrite the author's Markdown or produce an installable copy.
  const body = remainder.slice(closingMatch.index + closingMatch[0].length).replace(/^\n/u, '')
  if (bytes(yamlText) > SKILL_FRONTMATTER_MAX_BYTES) {
    return failure('policy_limit', 'YAML frontmatter exceeds the 16 KiB policy limit')
  }

  const document = parseDocument(yamlText, { uniqueKeys: true, schema: 'core', version: '1.2' })
  if (document.errors.length > 0) return failure('parse_error', document.errors[0]?.message ?? 'Invalid YAML frontmatter')
  if (document.warnings.length > 0) return failure('parse_error', document.warnings[0]?.message ?? 'YAML frontmatter warning')
  if (document.contents === null || !isMap(document.contents)) {
    return failure('format_invalid', 'YAML frontmatter must be a mapping')
  }

  const structuralIssue = visitYamlNode(document.contents as NodeLike, 0, { keys: 0 })
  if (structuralIssue) return { ok: false, diagnostic: structuralIssue, parserVersion: SKILL_PARSER_VERSION }

  const value = toPlainValue(document.contents as NodeLike)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return failure('format_invalid', 'YAML frontmatter must be a mapping')
  }
  const frontmatter = partitionFrontmatter(value as Record<string, unknown>)
  const issue = getSkillFrontmatterIssue(frontmatter)
  if (issue) return { ok: false, diagnostic: issue, parserVersion: SKILL_PARSER_VERSION }
  const manifest = parseSkillFrontmatter(frontmatter)
  if (!manifest) return failure('format_invalid', 'YAML frontmatter did not satisfy the Agent Skills profile')
  return { ok: true, manifest, body, parserVersion: SKILL_PARSER_VERSION }
}
