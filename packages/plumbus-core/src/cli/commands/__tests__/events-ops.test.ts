import { drizzle } from 'drizzle-orm/postgres-js';
import { describe, expect, it, vi } from 'vitest';
import { createRedisQueue, type EventQueue, type RedisClient } from '../../../events/queue.js';
import { type EventEnvelope, TrustedReplayActor } from '../../../types/event.js';
import { replayOutboxEvents } from '../events-ops.js';

function makeOutboxArrayRow(index: number) {
  const iso = '2026-06-01 00:00:00+00';
  return [
    `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`, // id
    'order.created', // eventType
    '1', // version
    { index }, // payload
    'u-1', // actor
    't-1', // tenantId
    `corr-${index}`, // correlationId
    null, // causationId
    iso, // occurredAt
    'dispatched', // status
    iso, // dispatchedAt
    '0', // retryCount
    null, // lastError
  ];
}

function createFakeOutboxDb(rowsToSelect: unknown[][]) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const fakeSqlClient = {
    options: { parsers: {}, serializers: {} },
    unsafe(query: string, params: unknown[] = []) {
      let arrayMode = false;
      const run = async () => {
        queries.push({ sql: query, params });
        if (query.toLowerCase().startsWith('select')) {
          return arrayMode ? rowsToSelect : [];
        }
        return [];
      };
      let promise: Promise<unknown[]> | undefined;
      const getPromise = () => {
        if (!promise) promise = run();
        return promise;
      };
      return {
        values() {
          arrayMode = true;
          return getPromise();
        },
        // biome-ignore lint/suspicious/noThenProperty: Drizzle postgres-js driver awaits query objects directly
        then(onFulfilled: (value: unknown[]) => unknown, onRejected?: (err: unknown) => unknown) {
          return getPromise().then(onFulfilled, onRejected);
        },
      };
    },
  };
  const db = drizzle(fakeSqlClient as never);
  return { db, queries };
}

describe('replayOutboxEvents', () => {
  it('batches idempotency DELETE and uses publishBatch for bulk --from replay', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => makeOutboxArrayRow(i));
    const { db, queries } = createFakeOutboxDb(rows);
    const publishedBatches: EventEnvelope[][] = [];
    const publish = vi.fn(async () => {});
    const queue: Pick<EventQueue, 'publish' | 'publishBatch'> = {
      publish,
      async publishBatch(envelopes) {
        publishedBatches.push(envelopes);
      },
    };

    const count = await replayOutboxEvents(db, queue, {
      from: '2026-01-01T00:00:00Z',
      consumer: 'consumer-1',
    });

    expect(count).toBe(50);
    // 1 SELECT + 1 batched DELETE (not 50 sequential DELETEs)
    expect(queries).toHaveLength(2);
    expect(queries[1]?.sql.toLowerCase()).toContain('delete from "event_idempotency"');
    expect(queries[1]?.sql.toLowerCase()).toContain(' in ');
    expect(queries[1]?.params).toContain('consumer-1');

    // 1 publishBatch call containing all 50 envelopes with TrustedReplayActor.OutboxReplay
    expect(publish).not.toHaveBeenCalled();
    expect(publishedBatches).toHaveLength(1);
    expect(publishedBatches[0]).toHaveLength(50);
    expect(publishedBatches[0]?.[0]).toMatchObject({
      id: '00000000-0000-4000-8000-000000000001',
      eventType: 'order.created',
      version: '1',
      actor: TrustedReplayActor.OutboxReplay,
      tenantId: 't-1',
      correlationId: 'corr-0',
      payload: { index: 0 },
    });
  });

  it('chunks idempotency DELETE statements when >500 events are returned', async () => {
    const rows = Array.from({ length: 650 }, (_, i) => makeOutboxArrayRow(i));
    const { db, queries } = createFakeOutboxDb(rows);
    const published: EventEnvelope[] = [];
    const queue: Pick<EventQueue, 'publish' | 'publishBatch'> = {
      async publish() {},
      async publishBatch(envelopes) {
        published.push(...envelopes);
      },
    };

    const count = await replayOutboxEvents(db, queue, {
      from: '2026-01-01T00:00:00Z',
      consumer: 'consumer-chunk',
    });

    expect(count).toBe(650);
    expect(published).toHaveLength(650);
    const deleteQueries = queries.filter((q) => q.sql.toLowerCase().startsWith('delete'));
    expect(deleteQueries).toHaveLength(2);
    // 500 event IDs + 1 consumerId, then 150 event IDs + 1 consumerId
    expect(deleteQueries[0]?.params).toHaveLength(501);
    expect(deleteQueries[1]?.params).toHaveLength(151);
  });

  it('is a no-op with zero deletes or publishes when --from matches no rows', async () => {
    const { db, queries } = createFakeOutboxDb([]);
    const publish = vi.fn(async () => {});
    const publishBatch = vi.fn(async () => {});

    const count = await replayOutboxEvents(
      db,
      { publish, publishBatch },
      {
        from: '2026-01-01T00:00:00Z',
        consumer: 'consumer-1',
      },
    );

    expect(count).toBe(0);
    expect(queries).toHaveLength(1);
    expect(publish).not.toHaveBeenCalled();
    expect(publishBatch).not.toHaveBeenCalled();
  });

  it('falls back to bounded concurrent publish when queue does not implement publishBatch', async () => {
    const rows = Array.from({ length: 35 }, (_, i) => makeOutboxArrayRow(i));
    const { db } = createFakeOutboxDb(rows);
    const publishedIds: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;

    const minimalQueue: Pick<EventQueue, 'publish'> = {
      async publish(envelope) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        publishedIds.push(envelope.id);
        inFlight -= 1;
      },
    };

    const count = await replayOutboxEvents(db, minimalQueue, {
      from: '2026-01-01T00:00:00Z',
    });

    expect(count).toBe(35);
    expect(publishedIds).toHaveLength(35);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(10);
  });

  it('propagates partial publish errors in fallback mode and stops scheduling remaining items', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => makeOutboxArrayRow(i));
    const { db } = createFakeOutboxDb(rows);
    let attempts = 0;

    const failingQueue: Pick<EventQueue, 'publish'> = {
      async publish(envelope) {
        attempts += 1;
        if (envelope.correlationId === 'corr-3') {
          throw new Error('broker unavailable');
        }
        await new Promise((r) => setTimeout(r, 2));
      },
    };

    await expect(
      replayOutboxEvents(db, failingQueue, {
        from: '2026-01-01T00:00:00Z',
      }),
    ).rejects.toThrow('broker unavailable');
    expect(attempts).toBeLessThan(50);
  });

  it('replays a single outbox event by ID and throws if missing', async () => {
    const { db, queries } = createFakeOutboxDb([makeOutboxArrayRow(0)]);
    const published: EventEnvelope[] = [];
    const queue: Pick<EventQueue, 'publish'> = {
      async publish(env) {
        published.push(env);
      },
    };

    const count = await replayOutboxEvents(db, queue, {
      eventId: '00000000-0000-4000-8000-000000000001',
      consumer: 'consumer-1',
    });
    expect(count).toBe(1);
    expect(published).toHaveLength(1);
    expect(queries.filter((q) => q.sql.toLowerCase().startsWith('delete'))).toHaveLength(1);

    const empty = createFakeOutboxDb([]);
    await expect(replayOutboxEvents(empty.db, queue, { eventId: 'missing-id' })).rejects.toThrow(
      'Outbox event "missing-id" not found',
    );
  });

  it('chunks Redis queue publishBatch calls at 500 items and rejects after close', async () => {
    const lpushCalls: string[][] = [];
    const fakeRedis: RedisClient = {
      async lpush(_key, ...values) {
        lpushCalls.push(values);
        return values.length;
      },
      async lrem() {
        return 0;
      },
      async lrange() {
        return [];
      },
      async eval() {
        return null;
      },
      async quit() {},
    };
    const queue = createRedisQueue(fakeRedis, { ownsClient: false });
    const envelopes: EventEnvelope[] = Array.from({ length: 620 }, (_, i) => ({
      id: `evt-${i}`,
      eventType: 'order.created',
      version: '1',
      occurredAt: new Date(),
      actor: TrustedReplayActor.OutboxReplay,
      correlationId: `c-${i}`,
      payload: { i },
    }));

    await queue.publishBatch?.([]);
    expect(lpushCalls).toHaveLength(0);

    await queue.publishBatch?.(envelopes);
    expect(lpushCalls).toHaveLength(2);
    expect(lpushCalls[0]).toHaveLength(500);
    expect(lpushCalls[1]).toHaveLength(120);

    await queue.close();
    await expect(queue.publishBatch?.(envelopes.slice(0, 1))).rejects.toThrow('Queue is closed');
  });
});
