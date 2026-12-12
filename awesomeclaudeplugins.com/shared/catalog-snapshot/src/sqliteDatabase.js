import { Database } from 'bun:sqlite'

const bindingMethods = new Set(['all', 'get', 'iterate', 'raw', 'run', 'values'])
/** @type {WeakSet<import('bun:sqlite').Statement<unknown, import('bun:sqlite').SQLQueryBindings[]>>} */
const statementsWithBindings = new WeakSet()

/** @param {unknown} value */
function isNamedBindingObject(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !ArrayBuffer.isView(value) &&
    !(value instanceof ArrayBuffer)
  )
}

/**
 * @param {import('bun:sqlite').Statement<unknown, import('bun:sqlite').SQLQueryBindings[]>} statement
 * @param {readonly unknown[]} bindings
 */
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

/**
 * @param {import('bun:sqlite').Statement<unknown, import('bun:sqlite').SQLQueryBindings[]>} statement
 * @param {boolean} [hasInitialBindings]
 */
function wrapStatement(statement, hasInitialBindings = false) {
  if (hasInitialBindings) statementsWithBindings.add(statement)
  return new Proxy(statement, {
    get(target, property) {
      /** @type {unknown} */
      const value = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (typeof property !== 'string' || !bindingMethods.has(property)) return value.bind(target)

      /** @param {...unknown} bindings */
      return (...bindings) => {
        if (bindings.length > 0 || !statementsWithBindings.has(target)) {
          assertPositionalBindingCount(target, bindings)
        }
        /** @type {unknown} */
        const result = Reflect.apply(value, target, bindings)
        if (bindings.length > 0) statementsWithBindings.add(target)
        return result
      }
    },
  })
}

/**
 * Opens a Bun SQLite connection that rejects missing positional and named bindings.
 * @type {typeof import('./sqliteDatabase.d.ts').openSqliteDatabase}
 */
export function openSqliteDatabase(filename, options = {}) {
  const database = new Database(filename, { ...options, strict: true })

  return new Proxy(database, {
    get(target, property) {
      /** @type {unknown} */
      const value = Reflect.get(target, property, target)
      if (property === 'prepare' && typeof value === 'function') {
        /**
         * @param {string} sql
         * @param {unknown} [bindings]
         */
        return (sql, bindings) => {
          const statement = /** @type {import('bun:sqlite').Statement<unknown, import('bun:sqlite').SQLQueryBindings[]>} */ (Reflect.apply(value, target, [sql, bindings]))
          if (bindings !== undefined) {
            assertPositionalBindingCount(statement, Array.isArray(bindings) ? bindings : [bindings])
          }
          return wrapStatement(statement, bindings !== undefined)
        }
      }
      if (property === 'query' && typeof value === 'function') {
        /** @param {string} sql */
        return (sql) => wrapStatement(/** @type {import('bun:sqlite').Statement<unknown, import('bun:sqlite').SQLQueryBindings[]>} */ (Reflect.apply(value, target, [sql])))
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
