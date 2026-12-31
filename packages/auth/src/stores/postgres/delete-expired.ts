import { inArray, lte } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { authLoginTransactions, authSessions } from './schema.js';

export async function deleteExpired(
  db: PostgresJsDatabase,
  table: typeof authSessions | typeof authLoginTransactions,
  now: Date,
): Promise<number> {
  const batchSize = 1_000;
  let totalDeleted = 0;
  for (;;) {
    const expiredBatch = db
      .select({ id: table.id })
      .from(table)
      .where(lte(table.expiresAt, now))
      .limit(batchSize);
    const deleted = await db
      .delete(table)
      .where(inArray(table.id, expiredBatch))
      .returning({ id: table.id });
    totalDeleted += deleted.length;
    if (deleted.length < batchSize) break;
  }
  return totalDeleted;
}
