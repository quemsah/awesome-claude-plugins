export type EnvironmentValues = ReadonlyArray<readonly [string, string | undefined]>

export function setEnvironment(values: EnvironmentValues): () => void {
  const previous = new Map<string, string | undefined>()
  for (const [key] of values) previous.set(key, process.env[key])
  for (const [key, value] of values) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}
