/**
 * Driver-shape helpers for the PostgreSQL stores.
 *
 * The stores are typed against `drizzle-orm/postgres-js`, but apps also hand them other
 * drizzle PostgreSQL databases (node-postgres, pg-proxy, …). `db.execute()` returns the
 * rows array itself on postgres-js and a `{ rows }` result object on node-postgres, so
 * raw-SQL results are always read through `resultRows()`.
 */

/** Rows of a `db.execute()` result: an array (postgres-js) or `{ rows }` (node-postgres). */
export function resultRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  if (typeof result === 'object' && result !== null) {
    const rows = (result as { rows?: unknown }).rows;
    if (Array.isArray(rows)) return rows as Record<string, unknown>[];
  }
  return [];
}

/** A boolean column as returned by any driver (`true`, or the text forms `t` / `true`). */
export function resultBoolean(value: unknown): boolean {
  return value === true || value === 't' || value === 'true';
}

/**
 * A `count(*)` column as returned by any driver (number, bigint or numeric text), or `null`
 * when the driver exposes no readable value. Callers must treat `null` as "unknown" and
 * never as `0`: an unknown row count must not be mistaken for an empty table.
 */
export function resultCount(value: unknown): number | null {
  const isNumericText = typeof value === 'string' && /^\d+$/.test(value);
  if (typeof value !== 'number' && typeof value !== 'bigint' && !isNumericText) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

/** SQLSTATE of a database error, if the driver exposes one (`code`, or on `cause`). */
export function sqlState(error: unknown): string | undefined {
  for (let current: unknown = error, depth = 0; current && depth < 4; depth++) {
    if (typeof current !== 'object') return undefined;
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** Logs each message key at most once per returned function (`[@plumbus/auth] …`). */
export function createWarnOnce(): (key: string, message: string) => void {
  const warned = new Set<string>();
  return (key, message) => {
    if (warned.has(key)) return;
    warned.add(key);
    console.warn(`[@plumbus/auth] ${message}`);
  };
}
