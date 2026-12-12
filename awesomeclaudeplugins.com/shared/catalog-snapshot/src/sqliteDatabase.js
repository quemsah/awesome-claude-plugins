import { Database } from 'bun:sqlite'

const bindingMethods = new Set(['all', 'get', 'iterate', 'raw', 'run', 'values'])
const statementsWithBindings = new WeakSet()

function isNamedBindingObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value) &&
    !(value instanceof ArrayBuffer)
  )
}

function assertPositionalBindingCount(statement, bindings) {
  // Bun strict mode validates named objects; paramsCount covers positional bindings without parsing SQL text.
  const expected = statement.paramsCount
  if (typeof expected !== 'number') {
    throw new Error('Bun SQLite statement does not expose its parameter count')
  }
  if (!isNamedBindingObject(bindings[0]) && bindings.length !== expected) {
    throw new RangeError(`SQLite query expected ${expected} positional bindings, received ${bindings.length}`)
  }
}

function wrapStatement(statement, hasInitialBindings = false) {
  if (hasInitialBindings) statementsWithBindings.add(statement)
  return new Proxy(statement, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (!bindingMethods.has(property)) return value.bind(target)

      return (...bindings) => {
        if (bindings.length > 0 || !statementsWithBindings.has(target)) {
          assertPositionalBindingCount(target, bindings)
        }
        const result = Reflect.apply(value, target, bindings)
        if (bindings.length > 0) statementsWithBindings.add(target)
        return result
      }
    },
  })
}

/** Opens a Bun SQLite connection that rejects missing positional and named bindings. */
export function openSqliteDatabase(filename, options = {}) {
  const database = new Database(filename, { ...options, strict: true })

  return new Proxy(database, {
    get(target, property) {
      const value = Reflect.get(target, property, target)
      if (property === 'prepare') {
        return (sql, bindings) => {
          const statement = Reflect.apply(value, target, [sql, bindings])
          if (bindings !== undefined) {
            assertPositionalBindingCount(statement, Array.isArray(bindings) ? bindings : [bindings])
          }
          return wrapStatement(statement, bindings !== undefined)
        }
      }
      if (property === 'query') {
        return (sql) => wrapStatement(Reflect.apply(value, target, [sql]))
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
