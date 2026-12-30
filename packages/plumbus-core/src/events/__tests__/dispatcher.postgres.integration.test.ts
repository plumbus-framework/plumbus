import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import { createPlumbusMetrics } from '../../observability/metrics.js';
import { createOutboxDispatcher } from '../dispatcher.js';
import { deadLetterTable, outboxTable } from '../outbox.js';

const postgresBin = process.env.PLUMBUS_TEST_POSTGRES_BIN ?? '/usr/lib/postgresql/16/bin';
const hasPostgresBin = existsSync(join(postgresBin, 'initdb'));

describe.skipIf(!hasPostgresBin)('OutboxDispatcher (PostgreSQL integration)', () => {
  let pg: Awaited<ReturnType<typeof startPostgres>>;

  beforeAll(async () => {
    pg = await startPostgres();
  }, 30_000);

  afterAll(async () => {
    await pg?.close();
  });

  beforeEach(async () => {
    await pg.reset();
  });

  it('publishes events emitted together in the order they were written, under a large backlog', async () => {
    // Batches of 500 events share one timestamp, as `emitMany` writes them.
    await pg.sql`
      INSERT INTO event_outbox (event_type, payload, actor, correlation_id, occurred_at)
      SELECT 'order.placed', jsonb_build_object('i', g), 'user-1', 'corr-1',
             now() - interval '1 hour' + ((g - 1) / 500) * interval '1 second'
      FROM generate_series(1, 20000) g`;
    await pg.sql`ANALYZE event_outbox`;
    const published: number[] = [];
    const record = (event: { payload: unknown }) =>
      published.push((event.payload as { i: number }).i);
    const dispatcher = createOutboxDispatcher({
      db: pg.db,
      queue: {
        publish: async (event) => void record(event),
        publishMany: async (events) => events.forEach(record),
        subscribe: () => () => {},
        close: async () => {},
      },
    });
    for (let i = 0; i < 6; i++) await dispatcher.poll();
    expect(published).toEqual(Array.from({ length: 600 }, (_, i) => i + 1));
  });

  it('reports a running background poll until its claimed rows are released after stop()', async () => {
    await pg.sql`
      INSERT INTO event_outbox (event_type, payload, actor, correlation_id)
      SELECT 'order.placed', '{}'::jsonb, 'user-1', 'corr-1' FROM generate_series(1, 20)`;
    let failPublish!: (error: Error) => void;
    const publishMany = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          failPublish = reject;
        }),
    );
    const dispatcher = createOutboxDispatcher({
      db: pg.db,
      queue: { publish: vi.fn(), publishMany, subscribe: () => () => {}, close: async () => {} },
      logger: { info() {}, debug() {}, warn() {}, error() {} },
    });
    dispatcher.start();
    await vi.waitFor(() => expect(publishMany).toHaveBeenCalled());
    dispatcher.stop();
    expect(dispatcher.inFlight()).toHaveLength(1);
    failPublish(new Error('connection closed'));
    await Promise.all(dispatcher.inFlight());
    expect(dispatcher.inFlight()).toHaveLength(0);
    const rows = await pg.sql`SELECT 1 FROM event_outbox WHERE status = 'processing'`;
    expect(rows).toHaveLength(0);
  });

  it('fences finalization updates across lease expiry and reports accurate pending/retry gauge', async () => {
    const [inserted] = await pg.db
      .insert(outboxTable)
      .values({
        eventType: 'order.placed',
        version: '1',
        payload: { orderId: 'o-1' },
        actor: 'user-1',
        tenantId: 'tenant-1',
        correlationId: 'corr-1',
        status: 'pending',
      })
      .returning();
    expect(inserted).toBeDefined();
    if (!inserted) return;

    let rejectSlowPublish!: (err: Error) => void;
    const slowQueue = {
      publish: vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSlowPublish = reject;
          }),
      ),
      subscribe: vi.fn(() => () => {}),
      close: vi.fn(async () => {}),
    };
    const fastQueue = {
      publish: vi.fn(async () => {}),
      subscribe: vi.fn(() => () => {}),
      close: vi.fn(async () => {}),
    };

    const d1 = createOutboxDispatcher({
      db: pg.db,
      queue: slowQueue,
      claimTimeoutMs: 50,
    });
    const d2 = createOutboxDispatcher({
      db: pg.db,
      queue: fastQueue,
      claimTimeoutMs: 50,
    });

    const d1Poll = d1.poll();
    await vi.waitFor(() => expect(slowQueue.publish).toHaveBeenCalledTimes(1));

    // Wait for lease to expire so d2 reclaims and dispatches the row.
    await new Promise((r) => setTimeout(r, 80));
    expect(await d2.poll()).toBe(1);

    // d1 wakes up with a failure; its fenced update must NOT overwrite d2's dispatched row.
    rejectSlowPublish(new Error('late timeout'));
    expect(await d1Poll).toBe(0);

    const [finalRow] = await pg.db
      .select()
      .from(outboxTable)
      .where(eq(outboxTable.id, inserted.id));
    expect(finalRow?.status).toBe('dispatched');
    expect(finalRow?.retryCount).toBe('0');

    // Insert a retry row still in backoff and verify plumbus_outbox_pending reports 1 (> 0).
    await pg.db.insert(outboxTable).values({
      eventType: 'order.retry',
      version: '1',
      payload: { orderId: 'o-2' },
      actor: 'user-1',
      tenantId: 'tenant-1',
      correlationId: 'corr-2',
      status: 'retry',
      retryCount: '1',
      dispatchedAt: new Date(),
    });
    const metrics = createPlumbusMetrics();
    const d3 = createOutboxDispatcher({
      db: pg.db,
      queue: fastQueue,
      metrics,
      backoffBaseMs: 60_000,
    });
    expect(await d3.poll()).toBe(0);
    expect(metrics.outboxPending.get()).toBe(1);
  });

  it('atomically dead-letters exhausted rows and writes matching event_dead_letter rows', async () => {
    const [inserted] = await pg.db
      .insert(outboxTable)
      .values({
        eventType: 'order.exhausted',
        version: '1',
        payload: { orderId: 'o-dlq' },
        actor: 'user-1',
        tenantId: 'tenant-1',
        correlationId: 'corr-dlq',
        status: 'retry',
        retryCount: '4',
        dispatchedAt: new Date(Date.now() - 120_000),
      })
      .returning();
    expect(inserted).toBeDefined();
    if (!inserted) return;

    const failingQueue = {
      publish: vi.fn().mockRejectedValue(new Error('permanent failure')),
      subscribe: vi.fn(() => () => {}),
      close: vi.fn(async () => {}),
    };

    const dispatcher = createOutboxDispatcher({
      db: pg.db,
      queue: failingQueue,
      maxRetries: 5,
    });

    expect(await dispatcher.poll()).toBe(0);

    const [row] = await pg.db.select().from(outboxTable).where(eq(outboxTable.id, inserted.id));
    expect(row?.status).toBe('dead_lettered');

    const dlqRows = await pg.db
      .select()
      .from(deadLetterTable)
      .where(eq(deadLetterTable.eventId, inserted.id));
    expect(dlqRows).toHaveLength(1);
    expect(dlqRows[0]?.lastError).toBe('permanent failure');
  });
});
