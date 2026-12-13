import { and, eq } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { idempotencyTable } from './outbox.js';

export interface IdempotencyService {
  /** Returns true if this event has already been processed by this consumer */
  isProcessed(eventId: string, consumerId: string): Promise<boolean>;
  /** Mark an event as processed by a consumer */
  markProcessed(eventId: string, consumerId: string): Promise<void>;
}

/**
 * Creates an idempotency service backed by the event_idempotency table
 * on the given database. Tenanted delivery binds this to the resolved
 * tenant plane (`createIdempotencyService(handle.db)`), not a second store.
 */
export function createIdempotencyService(db: PostgresJsDatabase): IdempotencyService {
  return {
    async isProcessed(eventId: string, consumerId: string): Promise<boolean> {
      const rows = await db
        .select({ id: idempotencyTable.id })
        .from(idempotencyTable)
        .where(
          and(eq(idempotencyTable.eventId, eventId), eq(idempotencyTable.consumerId, consumerId)),
        )
        .limit(1);
      return rows.length > 0;
    },

    async markProcessed(eventId: string, consumerId: string): Promise<void> {
      // NOTE (0.9.0 / beta): Once `event_idempotency` has a deduplicated UNIQUE index on
      // (event_id, consumer_id), replace this plain insert + 23505 catch with
      // `.onConflictDoNothing({ target: [idempotencyTable.eventId, idempotencyTable.consumerId] })`.
      try {
        await db.insert(idempotencyTable).values({
          eventId,
          consumerId,
        });
      } catch (err: unknown) {
        const pgErr = err as { code?: string; cause?: { code?: string } } | null;
        if (pgErr?.code === '23505' || pgErr?.cause?.code === '23505') {
          return;
        }
        throw err;
      }
    },
  };
}
