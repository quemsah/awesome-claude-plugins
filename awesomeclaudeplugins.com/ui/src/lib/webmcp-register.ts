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

export function registerTools(tools: Tool[], signal: AbortSignal): void {
  if (typeof window === 'undefined' || signal.aborted) return
  const modern = (window as Window & { toolManager?: Registrar }).toolManager
  const legacyDocument = (document as Document & { modelContext?: Registrar }).modelContext
  const legacyNavigator = (navigator as Navigator & { modelContext?: Registrar }).modelContext
  const registrar = [modern, legacyDocument, legacyNavigator].find((candidate) => typeof candidate?.registerTool === 'function')
  if (!registrar) return
  for (const { name, description, inputSchema, execute } of tools) {
    const run = async (input: unknown, options?: ExecutionOptions) => {
      if (signal.aborted || options?.signal?.aborted) throw new Error('Tool execution cancelled')
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected object arguments')
      return execute(input as Record<string, unknown>, options?.signal)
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
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('Invalid text argument')
  return value.trim()
}

export function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new Error('Invalid integer argument')
  return value
}
