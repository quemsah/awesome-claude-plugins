import { describe, expect, it } from 'bun:test'
import { renderOgDescription, sanitizeOgDescription } from '../../../../lib/ogText.ts'
import { GET } from './route.tsx'

const catalogOwner = 'ykdojo'
const catalogRepo = 'claude-code-tips'

function get(owner: string, repo: string) {
  return GET(new Request(`http://localhost/og/${owner}/${repo}`), { params: Promise.resolve({ owner, repo }) })
}

describe('GET /og/[owner]/[repo]', () => {
  it('keeps multilingual text but excludes symbols that trigger dynamic font fallback', () => {
    expect(sanitizeOgDescription('  ✻ Tools 🚀 for Ελληνικά and Русский  ')).toBe('Tools for Ελληνικά and Русский')
    expect(sanitizeOgDescription('✨ ✻ 🚀')).toBe('')
  })

  it('recovers a late Arabic shaping failure without discarding supported descriptions', async () => {
    const original = 'دليل الكتابة'
    const renders: string[] = []
    const image = await renderOgDescription(original, (description) => {
      renders.push(description)
      if (description === original) {
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('lookupType: 5 - substFormat: 3 is not yet supported'))
            },
          })
        )
      }
      return new Response('fallback')
    })
    expect(await image.text()).toBe('fallback')
    expect(renders).toEqual([original, 'Claude Code plugin repository'])

    const success = await renderOgDescription(
      original,
      (description) => new Response(description, { headers: { 'content-type': 'image/png' } })
    )
    expect(await success.text()).toBe(original)
    expect(success.headers.get('content-type')).toBe('image/png')
  })

  it('does not mask unrelated renderer failures', async () => {
    const error = new Error('render failed')
    const image = renderOgDescription(
      'فارسی',
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(error)
            },
          })
        )
    )
    await expect(image).rejects.toThrow('render failed')
  })

  it('renders a PNG for a catalog repository', async () => {
    const response = await get(catalogOwner, catalogRepo)
    const body = await response.arrayBuffer()

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(body.byteLength).toBeGreaterThan(0)
  }, 15_000)

  it('returns 404 for a repository outside the catalog', async () => {
    const response = await get('not-a-repository', 'not-a-repository')

    expect(response.status).toBe(404)
  })
})
