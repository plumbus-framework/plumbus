/**
 * Read the affected-row count from a Drizzle UPDATE/INSERT/DELETE result in a
 * driver-agnostic way. postgres-js exposes this as `.count` (the array-like
 * `Result` has `length === 0` when no RETURNING clause is used), while
 * node-postgres exposes it as `.rowCount`. Returning `length` is only a
 * correct fallback for queries that include `.returning(...)`.
 *
 * Historical bug: reading only `rowCount ?? length` silently returned 0 for
 * every postgres-js UPDATE without RETURNING, which caused `extendLease` to
 * always report "lease lost" even when the row was successfully updated.
 */
export function getRowsAffected(result: unknown, fallback = 0): number {
  const r = result as { rowCount?: unknown; count?: unknown; length?: unknown } | null | undefined;
  if (typeof r?.rowCount === 'number') return r.rowCount;
  if (typeof r?.count === 'number') return r.count;
  if (typeof r?.length === 'number') return r.length;
  return fallback;
}
