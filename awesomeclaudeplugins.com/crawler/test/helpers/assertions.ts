export function requiredTestValue<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a test value to be present')
  return value
}
