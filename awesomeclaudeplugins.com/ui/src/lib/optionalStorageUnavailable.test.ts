import { expect, it, mock } from 'bun:test'
import { createOptionalSessionStorage } from './optionalSessionStorage.ts'

it('disables missing storage on read and does not retry the provider', () => {
  const provider = mock(() => null)
  const unavailable = mock(() => {})
  const storage = createOptionalSessionStorage(provider, unavailable)

  expect(storage.getItem('query')).toBeNull()
  storage.setItem('query', 'new')
  expect(storage.getItem('query')).toBeNull()
  expect(provider).toHaveBeenCalledTimes(1)
  expect(unavailable).toHaveBeenCalledTimes(1)
})

it('disables missing storage on write and accepts the default unavailable callback', () => {
  const provider = mock(() => null)
  const storage = createOptionalSessionStorage(provider)
  storage.setItem('query', 'new')
  expect(storage.getItem('query')).toBeNull()
  expect(provider).toHaveBeenCalledTimes(1)
})
