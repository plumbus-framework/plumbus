import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AISpendLimiter } from '../ai/spend/types.js';

/** A spending limiter, or a factory that builds one from the app database. */
export type AISpendLimiterExtension = AISpendLimiter | ((db: PostgresJsDatabase) => AISpendLimiter);

/** Resolve the app/server.ts `aiSpendLimiter` export (limiter or `(db) => limiter`). */
export function resolveAISpendLimiterExtension(
  extension: AISpendLimiterExtension | undefined,
  db: PostgresJsDatabase,
): AISpendLimiter | undefined {
  return typeof extension === 'function' ? extension(db) : extension;
}
