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

  const rows = db.query(`PRAGMA ${source}`).all()
  if (!options?.simple) return rows
  const firstRow = rows[0]
  if (firstRow === undefined || firstRow === null || typeof firstRow !== 'object' || Array.isArray(firstRow)) {
    return undefined
  }
  return Object.values(firstRow)[0]
}
