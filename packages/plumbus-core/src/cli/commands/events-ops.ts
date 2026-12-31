// ── plumbus events (operational) ──
// Outbox backlog, dead-letter management, and event replay.

import type { Command } from 'commander';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { loadAppConfig } from '../../config/index.js';
import { closeDatabaseConnection, resolveDatabaseConnection } from '../../data/connection.js';
import { DataValidationError } from '../../errors/index.js';
import { deadLetterTable, idempotencyTable, outboxTable } from '../../events/outbox.js';
import type { EventQueue } from '../../events/index.js';
import { resolveRuntimeQueues, type RuntimeQueues } from '../../runtime/queue-factory.js';
import { type EventEnvelope, TrustedReplayActor } from '../../types/event.js';
import type { PlumbusConfig } from '../../types/index.js';
import { info, error as logError } from '../utils.js';

const FALLBACK_PUBLISH_CONCURRENCY = 10;

async function publishEnvelopesBatched(
  queue: Pick<EventQueue, 'publish' | 'publishMany'>,
  envelopes: EventEnvelope[],
): Promise<void> {
  if (envelopes.length === 0) return;

  if (typeof queue.publishMany === 'function') {
    await queue.publishMany(envelopes);
    return;
  }

  let nextIndex = 0;
  let failed = false;
  let firstError: unknown;
  const workerCount = Math.min(FALLBACK_PUBLISH_CONCURRENCY, envelopes.length);

  const workers = Array.from({ length: workerCount }, async () => {
    while (!failed) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= envelopes.length) return;
      try {
        await queue.publish(envelopes[idx] as EventEnvelope);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
        return;
      }
    }
  });

  await Promise.all(workers);
  if (failed) {
    throw firstError;
  }
}

export interface ReplayOutboxOptions {
  eventId?: string;
  consumer?: string;
  from?: string;
}

/**
 * Re-dispatch one outbox event by ID or a bulk range of dispatched events (`from`).
 * Batches queue publishes via `publishMany` when `--consumer` is not set; when
 * `--consumer` is set, clears idempotency and publishes sequentially per event so
 * a mid-batch publish failure never deletes idempotency records for unattempted events.
 */
export async function replayOutboxEvents(
  db: PostgresJsDatabase,
  queue: Pick<EventQueue, 'publish' | 'publishMany'>,
  opts: ReplayOutboxOptions,
): Promise<number> {
  if (opts.from) {
    const rows = await db
      .select()
      .from(outboxTable)
      .where(
        and(eq(outboxTable.status, 'dispatched'), gte(outboxTable.occurredAt, new Date(opts.from))),
      )
      .limit(100);

    if (rows.length === 0) {
      return 0;
    }

    const envelopes: EventEnvelope[] = rows.map((row) => ({
      id: row.id,
      eventType: row.eventType,
      version: row.version,
      occurredAt: row.occurredAt,
      actor: TrustedReplayActor.OutboxReplay,
      tenantId: row.tenantId ?? undefined,
      correlationId: row.correlationId,
      payload: row.payload as Record<string, unknown>,
    }));

    if (opts.consumer) {
      for (const envelope of envelopes) {
        await db
          .delete(idempotencyTable)
          .where(
            and(
              eq(idempotencyTable.eventId, envelope.id),
              eq(idempotencyTable.consumerId, opts.consumer),
            ),
          );
        await queue.publish(envelope);
      }
      return rows.length;
    }

    await publishEnvelopesBatched(queue, envelopes);
    return rows.length;
  }

  const eventId = opts.eventId ?? '';
  const rows = await db.select().from(outboxTable).where(eq(outboxTable.id, eventId)).limit(1);
  const row = rows[0];
  if (!row) {
    throw new DataValidationError(`Outbox event "${eventId}" not found`);
  }
  if (opts.consumer) {
    await db
      .delete(idempotencyTable)
      .where(
        and(eq(idempotencyTable.eventId, eventId), eq(idempotencyTable.consumerId, opts.consumer)),
      );
  }
  await queue.publish({
    id: row.id,
    eventType: row.eventType,
    version: row.version,
    occurredAt: row.occurredAt,
    actor: TrustedReplayActor.OutboxReplay,
    tenantId: row.tenantId ?? undefined,
    correlationId: row.correlationId,
    payload: row.payload as Record<string, unknown>,
  });
  return 1;
}

type Db = Awaited<ReturnType<typeof resolveDatabaseConnection>>['db'];

async function withDb<T>(fn: (db: Db, config: PlumbusConfig) => Promise<T>): Promise<T> {
  const config = await loadAppConfig();
  const connection = await resolveDatabaseConnection(config.database, {});
  try {
    return await fn(connection.db, config);
  } finally {
    await closeDatabaseConnection(connection);
  }
}

async function withEventPublisher(
  fn: (db: Db, events: RuntimeQueues['events']) => Promise<void>,
): Promise<void> {
  await withDb(async (db, config) => {
    const queues = await resolveRuntimeQueues(config);
    try {
      // The CLI's own memory queue has no subscribers. Check before clearing idempotency.
      if (!queues.isDurable) {
        throw new DataValidationError(
          'Event retry and replay require a durable queue. Configure Redis with the same queue prefix as the worker.',
        );
      }
      await fn(db, queues.events);
    } finally {
      await queues.close();
    }
  });
}

export async function getEventsStatus(): Promise<Record<string, unknown>> {
  return withDb(async (db) => {
    const pending = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(outboxTable)
      .where(eq(outboxTable.status, 'pending'));
    const dlq = await db.select({ count: sql<number>`count(*)::int` }).from(deadLetterTable);
    const oldest = await db
      .select({ occurredAt: outboxTable.occurredAt })
      .from(outboxTable)
      .where(eq(outboxTable.status, 'pending'))
      .orderBy(outboxTable.occurredAt)
      .limit(1);

    const config = await loadAppConfig();
    const queues = await resolveRuntimeQueues(config, { preferInMemory: true });
    const queueDepths = queues.getDepths ? await queues.getDepths() : null;

    return {
      outboxPending: pending[0]?.count ?? 0,
      deadLetterCount: dlq[0]?.count ?? 0,
      oldestPendingAt: oldest[0]?.occurredAt?.toISOString() ?? null,
      queueBackend: queues.backend,
      queueDepths,
    };
  });
}

export function registerEventsOpsCommands(eventsCmd: Command): void {
  eventsCmd
    .command('status')
    .description('Outbox backlog, DLQ count, queue backend summary')
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }) => {
      try {
        const status = await getEventsStatus();
        if (opts.json) {
          console.log(JSON.stringify(status, null, 2));
          return;
        }
        info(`Outbox pending: ${status.outboxPending}`);
        info(`Dead letter: ${status.deadLetterCount}`);
        info(`Oldest pending: ${status.oldestPendingAt ?? 'n/a'}`);
        info(`Queue backend: ${status.queueBackend}`);
        if (status.queueDepths) {
          const d = status.queueDepths as { events: number; flows: number; jobs: number };
          info(`Queue depths — events: ${d.events}, flows: ${d.flows}, jobs: ${d.jobs}`);
        }
      } catch (err) {
        logError(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  const dlq = eventsCmd.command('dead-letter').description('Manage event dead-letter queue');

  dlq
    .command('list')
    .description('List event dead-letter rows')
    .option('--limit <n>', 'Max rows', '20')
    .option('--json', 'Output JSON')
    .action(async (opts: { limit?: string; json?: boolean }) => {
      const limit = parseInt(opts.limit ?? '20', 10);
      try {
        const rows = await withDb(async (db) =>
          db.select().from(deadLetterTable).orderBy(desc(deadLetterTable.failedAt)).limit(limit),
        );
        if (opts.json) {
          console.log(JSON.stringify(rows, null, 2));
          return;
        }
        for (const row of rows) {
          info(
            `${row.id} ${row.eventType} consumer=${row.consumerId ?? 'n/a'} retries=${row.retryCount}`,
          );
        }
      } catch (err) {
        logError(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  dlq
    .command('retry <id>')
    .description('Re-publish a dead-letter event to the events queue')
    .action(async (id: string) => {
      try {
        await withEventPublisher(async (db, events) => {
          const rows = await db
            .select()
            .from(deadLetterTable)
            .where(eq(deadLetterTable.id, id))
            .limit(1);
          const row = rows[0];
          if (!row) {
            throw new DataValidationError(`Dead-letter row "${id}" not found`);
          }
          const dlqMeta = row.metadata as { tenantId?: string | null } | null;
          await events.publish({
            id: row.eventId,
            eventType: row.eventType,
            version: '1',
            occurredAt: new Date(),
            actor: TrustedReplayActor.OpsRetry,
            tenantId: dlqMeta?.tenantId ?? undefined,
            correlationId: row.eventId,
            payload: row.payload as Record<string, unknown>,
            metadata: dlqMeta?.tenantId != null ? { tenantId: dlqMeta.tenantId } : undefined,
          });
        });
        info(`Re-published dead-letter ${id} to events queue`);
      } catch (err) {
        logError(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });

  eventsCmd
    .command('replay <eventId>')
    .description('Re-dispatch outbox event(s) to the queue')
    .option('--consumer <id>', 'Clear idempotency for this consumer before replay')
    .option('--from <date>', 'Bulk replay dispatched events from ISO date')
    .action(async (eventId: string, opts: { consumer?: string; from?: string }) => {
      try {
        await withEventPublisher(async (db, events) => {
          const replayed = await replayOutboxEvents(db, events, {
            eventId,
            consumer: opts.consumer,
            from: opts.from,
          });
          info(
            opts.from ? `Replayed ${replayed} outbox event(s)` : `Replayed outbox event ${eventId}`,
          );
        });
      } catch (err) {
        logError(err instanceof Error ? err.message : String(err));
        process.exit(1);
      }
    });
}
