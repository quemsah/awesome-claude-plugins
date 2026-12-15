import { describe, expect, it } from 'bun:test'
import { readBoundedBody } from './readBoundedBody.ts'

function requestWithStream(body: ReadableStream<Uint8Array>) {
  const init = { method: 'POST', body, duplex: 'half' } as const
  return new Request('http://localhost', init)
}

describe('readBoundedBody', () => {
  it('accepts an empty body', async () => {
    expect(await readBoundedBody(new Request('http://localhost', { method: 'POST' }), 4)).toBe('')
  })

  it('decodes UTF-8 characters split across chunks at the byte limit', async () => {
    const bytes = new TextEncoder().encode('a€')
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 2))
        controller.enqueue(bytes.subarray(2))
        controller.close()
      },
    })
    expect(await readBoundedBody(requestWithStream(stream), 4)).toBe('a€')
  })

  it('returns on overflow without waiting for cancellation to settle', async () => {
    let finishCancellation = () => {}
    const cancellation = new Promise<void>((resolve) => {
      finishCancellation = resolve
    })
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(5))
      },
      cancel() {
        cancelled = true
        return cancellation
      },
    })
    try {
      expect(await readBoundedBody(requestWithStream(stream), 4)).toBeNull()
      expect(cancelled).toBe(true)
    } finally {
      finishCancellation()
    }
  })

  it('cancels the stream as soon as the byte limit is exceeded', async () => {
    let pulls = 0
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        controller.enqueue(new Uint8Array(3))
      },
      cancel() {
        cancelled = true
      },
    })
    expect(await readBoundedBody(requestWithStream(stream), 4)).toBeNull()
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThanOrEqual(3)
  })
})
