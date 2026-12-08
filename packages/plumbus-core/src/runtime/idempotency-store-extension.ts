import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { IdempotencyStore } from '../idempotency/index.js';

/** An idempotency store, or a factory that builds one from the app database. */
export type IdempotencyStoreExtension =
  | IdempotencyStore
  | ((db: PostgresJsDatabase) => IdempotencyStore);

/** Resolve the app/server.ts `idempotencyStore` export (store or `(db) => store`). */
export function resolveIdempotencyStoreExtension(
  extension: IdempotencyStoreExtension | undefined,
  db: PostgresJsDatabase,
): IdempotencyStore | undefined {
  if (extension === undefined) return undefined;
  return typeof extension === 'function' ? extension(db) : extension;
}
