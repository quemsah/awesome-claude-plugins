// WebMCP is experimental. Prefer the current Window tool manager; support earlier previews.
type Tool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  execute: (input: Record<string, unknown>, signal?: AbortSignal) => Promise<object> | object
}

type Registrar = {
  registerTool: (tool: object, options: { signal: AbortSignal }) => void | Promise<void>
}

type ExecutionOptions = { signal?: AbortSignal }

function reportRegistrationError(name: string, error: unknown): void {
  if (process.env.NODE_ENV === 'development') {
    console.warn(`WebMCP registration failed for ${name}`, error)
  }
}

function combineSignals(lifecycle: AbortSignal, execution?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  if (!execution) return { signal: lifecycle, cleanup: () => {} }
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([lifecycle, execution]), cleanup: () => {} }
  }
  const controller = new AbortController()
  const onLifecycleAbort = () => controller.abort(lifecycle.reason)
  const onExecutionAbort = () => controller.abort(execution.reason)
  lifecycle.addEventListener('abort', onLifecycleAbort, { once: true })
  execution.addEventListener('abort', onExecutionAbort, { once: true })
  return {
    signal: controller.signal,
    cleanup: () => {
      lifecycle.removeEventListener('abort', onLifecycleAbort)
      execution.removeEventListener('abort', onExecutionAbort)
    },
  }
}

export function registerTools(tools: Tool[], signal: AbortSignal): void {
  if (signal.aborted) return
  const modern = typeof window !== 'undefined' ? (window as Window & { toolManager?: Registrar }).toolManager : undefined
  const legacyDocument = typeof document !== 'undefined' ? (document as Document & { modelContext?: Registrar }).modelContext : undefined
  const legacyNavigator =
    typeof navigator !== 'undefined' ? (navigator as Navigator & { modelContext?: Registrar }).modelContext : undefined
  const registrar = [modern, legacyDocument, legacyNavigator].find((candidate) => typeof candidate?.registerTool === 'function')
  if (!registrar) return
  for (const { name, description, inputSchema, execute } of tools) {
    const run = async (input: unknown, options?: ExecutionOptions) => {
      if (signal.aborted || options?.signal?.aborted) throw new Error('Tool execution cancelled')
      const rawInput = input ?? {}
      if (typeof rawInput !== 'object' || Array.isArray(rawInput)) throw new Error('Expected object arguments')
      const args = rawInput as Record<string, unknown>
      const properties = inputSchema.properties
      if (inputSchema.additionalProperties === false && properties && typeof properties === 'object') {
        for (const key of Object.keys(args)) {
          if (!Object.hasOwn(properties, key)) throw new Error(`Unexpected argument: ${key}`)
        }
      }
      if (Array.isArray(inputSchema.required)) {
        for (const key of inputSchema.required) {
          if (typeof key === 'string' && args[key] === undefined) throw new Error(`Missing required argument: ${key}`)
        }
      }
      const { signal: executionSignal, cleanup } = combineSignals(signal, options?.signal)
      try {
        return await execute(args, executionSignal)
      } finally {
        cleanup()
      }
    }
    const annotations = { readOnlyHint: true, untrustedContentHint: true }
    const tool =
      registrar === modern
        ? { name, naturalLanguageProperties: { description, inputSchema, outputSchema: { type: 'object' }, annotations }, execute: run }
        : {
            name,
            description,
            inputSchema,
            annotations,
            execute: async (input: unknown, options?: ExecutionOptions) => ({
              content: [{ type: 'text', text: JSON.stringify(await run(input, options)) }],
            }),
          }
    try {
      // An unavailable or disabled experimental API must never break the app.
      Promise.resolve(registrar.registerTool(tool, { signal })).catch((error: unknown) => reportRegistrationError(name, error))
    } catch (error) {
      reportRegistrationError(name, error)
    }
  }
}

export function objectSchema(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

export function text(value: unknown, max: number): string {
  if (typeof value !== 'string') throw new Error('Invalid text argument')
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max) throw new Error('Invalid text argument')
  return trimmed
}

export function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new Error('Invalid integer argument')
  return value
}
