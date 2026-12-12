import { afterEach, beforeEach, expect, it, mock } from 'bun:test'
import { copyText } from './clipboard.ts'

let navigatorDescriptor: PropertyDescriptor | undefined
let documentDescriptor: PropertyDescriptor | undefined

beforeEach(() => {
  navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
})

function restoreGlobal(name: 'navigator' | 'document', descriptor: PropertyDescriptor | undefined) {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor)
  else Reflect.deleteProperty(globalThis, name)
}

afterEach(() => {
  restoreGlobal('navigator', navigatorDescriptor)
  restoreGlobal('document', documentDescriptor)
})

function setupClipboard(fails: boolean, fallback: 'success' | 'denied' | 'throws') {
  const writeText = mock(async (_text: string) => {
    if (fails) throw new Error('Clipboard permission denied')
  })
  const textarea = { value: '', style: {}, setAttribute: mock(() => {}), select: mock(() => {}), remove: mock(() => {}) }
  const append = mock(() => {})
  const execCommand = mock((_command: string) => {
    if (fallback === 'throws') throw new Error('Copy unavailable')
    return fallback === 'success'
  })
  const createElement = mock(() => textarea)
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement, body: { append }, execCommand } })
  return { writeText, textarea, append, execCommand, createElement }
}

it('uses the modern clipboard without inserting a fallback textarea', async () => {
  const clipboard = setupClipboard(false, 'success')
  expect(await copyText('install command')).toBe(true)
  expect(clipboard.writeText).toHaveBeenCalledWith('install command')
  expect(clipboard.createElement).not.toHaveBeenCalled()
})

it('falls back to selecting the exact command and removes the temporary textarea', async () => {
  const clipboard = setupClipboard(true, 'success')
  expect(await copyText('install command')).toBe(true)
  expect(clipboard.textarea.value).toBe('install command')
  expect(clipboard.append).toHaveBeenCalledWith(clipboard.textarea)
  expect(clipboard.textarea.select).toHaveBeenCalledTimes(1)
  expect(clipboard.execCommand).toHaveBeenCalledWith('copy')
  expect(clipboard.textarea.remove).toHaveBeenCalledTimes(1)
})

it('returns failure and removes temporary DOM even if the fallback is denied or throws', async () => {
  for (const fallback of ['denied', 'throws'] as const) {
    const clipboard = setupClipboard(true, fallback)
    expect(await copyText('install command')).toBe(false)
    expect(clipboard.textarea.remove).toHaveBeenCalledTimes(1)
  }
})
