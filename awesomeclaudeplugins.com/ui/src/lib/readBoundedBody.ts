/**
 * Decode at most maxBytes from the request stream, including multibyte UTF-8.
 * Returns null on overflow without reading the rest of the body.
 */
export async function readBoundedBody(request: Request, maxBytes: number): Promise<string | null> {
  if (!request.body) {
    return ''
  }

  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let body = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) {
        return body + decoder.decode()
      }
      bytes += value.byteLength
      if (bytes > maxBytes) {
        // Do not wait for an upstream cancellation to finish before responding.
        void reader.cancel().catch(() => {})
        return null
      }
      body += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}
