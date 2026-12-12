/** Preserve the prior pragma result shape for Bun's SQLite API. */
/**
 * @param {import('bun:sqlite').Database} db
 * @param {string} source
 * @param {{ simple?: boolean }} [options]
 * @returns {unknown}
 */
export function sqlitePragma(db, source, options) {
  if (/^\s*[a-z_]+\s*=/i.test(source)) {
    db.run(`PRAGMA ${source}`)
    return undefined
  }

  const rows = /** @type {Record<string, unknown>[]} */ (db.query(`PRAGMA ${source}`).all())
  return options?.simple ? (rows[0] ? Object.values(rows[0])[0] : undefined) : rows
}
