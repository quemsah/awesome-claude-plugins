import { expect, it, vi } from 'bun:test'
import { ShutdownError, sleepWithShutdown } from './shutdown.js'

it('rejects an already-aborted delay and cancels an active delay', async () => {
  const controller = new AbortController()
  const pending = sleepWithShutdown(60_000, controller.signal)
  controller.abort()
  await expect(pending).rejects.toBeInstanceOf(ShutdownError)
  await expect(sleepWithShutdown(60_000, controller.signal)).rejects.toBeInstanceOf(ShutdownError)
})

it('allows a delay to finish normally without reacting to a later abort', async () => {
  const controller = new AbortController()
  const add = vi.spyOn(controller.signal, 'addEventListener')
  const remove = vi.spyOn(controller.signal, 'removeEventListener')
  try {
    await sleepWithShutdown(0, controller.signal)
    expect(add).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1])
    controller.abort()
    expect(remove).toHaveBeenCalledTimes(1)
    await expect(sleepWithShutdown(0)).resolves.toBeUndefined()
  } finally {
    add.mockRestore()
    remove.mockRestore()
  }
})
