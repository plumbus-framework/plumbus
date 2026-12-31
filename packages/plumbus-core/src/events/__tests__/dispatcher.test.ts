import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { createAuditService } from '../../audit/service.js';
import { createPlumbusMetrics } from '../../observability/metrics.js';
import { createOutboxDispatcher } from '../dispatcher.js';
import { recordPipelineAuditBatch } from '../pipeline-audit.js';
import {
  createInMemoryQueue,
  createRedisQueue,
  QueueBatchPublishError,
  type RedisClient,
} from '../queue.js';

/**
 * Tests the dispatcher polling logic with mocked DB.
 * We simulate outbox rows and verify queue.publish & status updates.
 */

function makeRow(id: string, eventType = 'order.created') {
  return {
    id,
    eventType,
    version: '1',
    payload: { orderId: id },
    actor: 'user-1',
    tenantId: 'tenant-1',
    correlationId: 'corr-1',
    causationId: null,
    occurredAt: new Date(),
    status: 'pending',
    dispatchedAt: null,
    retryCount: '0',
    lastError: null,
  };
}

function mockDb(rows: any[]) {
  const updates: any[] = [];
  const updateSet = vi.fn().mockImplementation((values: any) => ({
    where: vi.fn().mockImplementation((condition?: SQL) => {
      updates.push(values);
      if (values.status === 'processing') {
        const matchedIds = condition
          ? rows
              .filter((r) => new PgDialect().sqlToQuery(condition).params.includes(r.id))
              .map((r) => ({ id: r.id }))
          : rows.map((r) => ({ id: r.id }));
        return {
          returning: vi.fn().mockImplementation(() => Promise.resolve(matchedIds)),
        };
      }
      return Promise.resolve();
    }),
    returning: vi.fn().mockImplementation(() => {
      updates.push(values);
      return {
        where: vi.fn().mockImplementation(() => {
          updates.push(values);
          return Promise.resolve(rows.map((r) => ({ id: r.id })));
        }),
      };
    }),
  }));

  return {
    _updates: updates,
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockResolvedValue(rows),
          }),
        }),
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: updateSet,
    }),
  } as any;
}

/** The in-memory queue as a durable, batching one: runs the batch path with in-process subscribers. */
function createBatchingQueue() {
  return { ...createInMemoryQueue(), durable: true };
}

describe('OutboxDispatcher', () => {
  it('polls pending rows and publishes to queue', async () => {
    const rows = [makeRow('e1'), makeRow('e2')];
    const db = mockDb(rows);
    const queue = createInMemoryQueue();
    const published: string[] = [];
    queue.subscribe(async (e) => {
      published.push(e.id);
    });

    const dispatcher = createOutboxDispatcher({ db, queue });
    const count = await dispatcher.poll();

    expect(count).toBe(2);
    expect(published).toEqual(['e1', 'e2']);
  });

  it('marks rows as dispatched after publish', async () => {
    const db = mockDb([makeRow('e1')]);
    const queue = createInMemoryQueue();

    const dispatcher = createOutboxDispatcher({ db, queue });
    await dispatcher.poll();

    expect(db._updates.some((u: any) => u.status === 'processing')).toBe(true);
    const dispatchedUpdate = db._updates.find((u: any) => u.status === 'dispatched');
    expect(dispatchedUpdate).toBeDefined();
    expect(dispatchedUpdate.dispatchedAt).toBeInstanceOf(Date);
  });

  it('marks row as failed when queue.publish throws', async () => {
    const db = mockDb([makeRow('e1')]);
    const queue = {
      publish: vi.fn().mockRejectedValue(new Error('queue down')),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };

    const dispatcher = createOutboxDispatcher({ db, queue });
    const count = await dispatcher.poll();

    expect(count).toBe(0);
    const retryUpdate = db._updates.find((u: any) => u.status === 'retry');
    expect(retryUpdate).toBeDefined();
    expect(retryUpdate.lastError).toBe('queue down');
    expect(retryUpdate.retryCount).toBe('1');
  });

  it('dead-letters row after max retries exhausted', async () => {
    const row = {
      ...makeRow('e1'),
      retryCount: '4',
      status: 'retry',
      dispatchedAt: new Date(Date.now() - 120_000),
    };
    const inserts: any[] = [];
    const db = mockDb([row]);
    // Override select to return retry rows for second query
    let callCount = 0;
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockImplementation(() => {
              callCount++;
              return callCount === 1 ? Promise.resolve([]) : Promise.resolve([row]);
            }),
          }),
        }),
      }),
    });
    db.insert = vi.fn().mockReturnValue({
      values: vi.fn().mockImplementation((v: any) => {
        inserts.push(v);
        return Promise.resolve();
      }),
    });
    const queue = {
      publish: vi.fn().mockRejectedValue(new Error('still down')),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };

    const dispatcher = createOutboxDispatcher({ db, queue, maxRetries: 5 });
    await dispatcher.poll();

    expect(inserts).toHaveLength(1);
    expect(inserts[0].eventId).toBe('e1');
    expect(inserts[0].lastError).toBe('still down');
    // Row status updated to dead_lettered
    expect(db._updates.some((u: any) => u.status === 'dead_lettered')).toBe(true);
  });

  it('start/stop manages the polling interval', async () => {
    vi.useFakeTimers();
    try {
      const db = mockDb([]);
      const queue = createInMemoryQueue();
      const dispatcher = createOutboxDispatcher({ db, queue, pollIntervalMs: 500 });

      expect(dispatcher.isRunning).toBe(false);
      dispatcher.start();
      expect(dispatcher.isRunning).toBe(true);

      dispatcher.stop();
      expect(dispatcher.isRunning).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns 0 when outbox is empty', async () => {
    const db = mockDb([]);
    const queue = createInMemoryQueue();
    const dispatcher = createOutboxDispatcher({ db, queue });
    const count = await dispatcher.poll();
    expect(count).toBe(0);
  });

  it('polls each resolved tenant database and not the pool db', async () => {
    const pool = mockDb([makeRow('pool-should-not-run')]);
    const tenantA = mockDb([makeRow('e-a')]);
    const tenantB = mockDb([makeRow('e-b')]);
    const queue = createInMemoryQueue();
    const published: string[] = [];
    queue.subscribe(async (e) => {
      published.push(e.id);
    });

    const dispatcher = createOutboxDispatcher({
      db: pool,
      queue,
      resolver: {
        resolve: async (tenantRef: string) => ({
          db: tenantRef === 'a' ? tenantA : tenantB,
          coreSchema: 'core_plumbus',
          packageSchemaPrefix: 'pkg_',
          tenantRef,
        }),
      },
      listTenantRefs: async () => ['a', 'b'],
    });

    const count = await dispatcher.poll();
    expect(count).toBe(2);
    expect(published.sort()).toEqual(['e-a', 'e-b']);
    expect(pool.select).not.toHaveBeenCalled();
    expect(tenantA.select).toHaveBeenCalled();
    expect(tenantB.select).toHaveBeenCalled();
  });

  it('returns claims older than claimTimeoutMs to pending before selecting', async () => {
    const db = mockDb([]);
    const conditions: unknown[] = [];
    db.update = vi.fn().mockReturnValue({
      set: vi.fn().mockImplementation((values: any) => ({
        where: vi.fn().mockImplementation((condition: unknown) => {
          conditions.push({ values, condition });
          return Promise.resolve();
        }),
      })),
    });
    const queue = createInMemoryQueue();
    const dispatcher = createOutboxDispatcher({ db, queue, claimTimeoutMs: 60_000 });

    const before = Date.now();
    await dispatcher.poll();

    expect(conditions).toHaveLength(1);
    const { values, condition } = conditions[0] as { values: unknown; condition: SQL };
    expect(values).toEqual({ status: 'pending' });
    const query = new PgDialect().sqlToQuery(condition);
    expect(query.sql).toBe(
      '("event_outbox"."status" = $1 and "event_outbox"."dispatched_at" < $2)',
    );
    expect(query.params[0]).toBe('processing');
    const cutoff = new Date(query.params[1] as string).getTime();
    expect(cutoff).toBeGreaterThanOrEqual(before - 60_000);
    expect(cutoff).toBeLessThanOrEqual(Date.now() - 60_000);

    // Consecutive polls within claimTimeoutMs/4 skip redundant stale-claim UPDATEs
    await dispatcher.poll();
    await dispatcher.poll();
    expect(conditions).toHaveLength(1);
  });

  it('logs a failed timer poll instead of leaving an unhandled rejection', async () => {
    const db = mockDb([]);
    db.update = vi.fn().mockImplementation(() => {
      throw new Error('database unavailable');
    });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const dispatcher = createOutboxDispatcher({
      db,
      queue: createInMemoryQueue(),
      logger,
      pollIntervalMs: 60_000,
    });

    dispatcher.start();
    await new Promise((resolve) => setImmediate(resolve));
    dispatcher.stop();

    // Each plane's poll is contained, so the failure is logged with its plane.
    expect(logger.error).toHaveBeenCalledWith('Outbox poll failed for one plane', {
      tenantRef: 'default',
      error: 'database unavailable',
    });
  });

  it('uses publishMany and single fenced batched DB updates for multi-row batches via db.execute CTE', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => makeRow(`e-${i}`));
    const executeMock = vi.fn().mockResolvedValueOnce(rows);
    const updateCalls: Array<{ values: Record<string, unknown>; sql?: string }> = [];
    const db = {
      execute: executeMock,
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation((condition: SQL) => {
            updateCalls.push({ values, sql: new PgDialect().sqlToQuery(condition).sql });
            return Promise.resolve({ rowCount: rows.length });
          }),
        })),
      }),
    } as any;

    const order: string[] = [];
    const publishMany = vi.fn().mockImplementation(async () => {
      order.push('publishMany');
    });
    const publish = vi.fn().mockResolvedValue(undefined);
    const queue = {
      publish,
      publishMany,
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };
    const audit = {
      record: vi.fn().mockResolvedValue(undefined),
      recordMany: vi.fn().mockImplementation(async (entries: Array<{ eventType: string }>) => {
        order.push(`audit:${entries[0]?.eventType}`);
      }),
    };

    const dispatcher = createOutboxDispatcher({ db, queue, audit });
    const count = await dispatcher.poll();

    expect(count).toBe(5);
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(publishMany).toHaveBeenCalledTimes(1);
    expect(publishMany.mock.calls[0]?.[0]).toHaveLength(5);
    expect(publish).not.toHaveBeenCalled();
    // 1 stale-claim release + 1 fenced batched mark-dispatched update
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[1]?.values.status).toBe('dispatched');
    expect(updateCalls[1]?.sql).toContain('in (');
    expect(updateCalls[1]?.sql).toContain('"event_outbox"."status" =');
    expect(updateCalls[1]?.sql).toContain('"event_outbox"."dispatched_at" =');
    // Attempt audit batch written BEFORE publishMany; terminal outcome batch AFTER publishMany.
    expect(audit.recordMany).toHaveBeenCalledTimes(2);
    expect(audit.recordMany.mock.calls[0]?.[0]).toHaveLength(5);
    expect(audit.recordMany.mock.calls[1]?.[0]).toHaveLength(5);
    expect(order).toEqual([
      'audit:event.dispatch.attempt',
      'publishMany',
      'audit:event.dispatch.dispatched',
    ]);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('isolates a poison row in a 100-row batch by falling back to per-row publish', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => makeRow(`evt-${i}`));
    const poisonId = 'evt-50';
    const dispatchedIds: string[] = [];
    const retryIds: string[] = [];

    const db = {
      execute: vi.fn().mockResolvedValueOnce(rows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation((condition: SQL) => {
            const { sql: querySql, params } = new PgDialect().sqlToQuery(condition);
            const eventIds = params.filter(
              (p): p is string => typeof p === 'string' && p.startsWith('evt-'),
            );
            if (values.status === 'dispatched') {
              expect(querySql).toContain('"event_outbox"."status" =');
              expect(querySql).toContain('"event_outbox"."dispatched_at" =');
              dispatchedIds.push(...eventIds);
            } else if (values.status === 'retry') {
              expect(querySql).toContain('"event_outbox"."status" =');
              expect(querySql).toContain('"event_outbox"."dispatched_at" =');
              retryIds.push(...eventIds);
            }
            return Promise.resolve({ rowCount: eventIds.length });
          }),
        })),
      }),
    } as any;

    const queue = {
      publishMany: vi.fn().mockRejectedValue(new Error('poison payload rejected')),
      publish: vi.fn().mockImplementation(async (envelope: { id: string }) => {
        if (envelope.id === poisonId) throw new Error('oversized poison row');
      }),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const dispatcher = createOutboxDispatcher({ db, queue, batchSize: 100, logger });
    const count = await dispatcher.poll();

    expect(count).toBe(99);
    expect(queue.publishMany).toHaveBeenCalledTimes(1);
    expect(queue.publish).toHaveBeenCalledTimes(100);
    expect(logger.error).toHaveBeenCalledWith(
      'Outbox batch publish failed',
      expect.objectContaining({ batchSize: 100, confirmedCount: 0, ambiguous: false }),
    );
    expect(dispatchedIds).toHaveLength(99);
    expect(dispatchedIds).not.toContain(poisonId);
    expect(retryIds).toEqual([poisonId]);
  });

  it('recovers after dropped Redis mid-batch and dead-letters exhausted rows', async () => {
    const exhausted = { ...makeRow('e-dlq'), retryCount: '2' };
    const retryable = makeRow('e-retry');
    const state = new Map([
      [exhausted.id, { ...exhausted }],
      [retryable.id, { ...retryable }],
    ]);
    const deadLetters: unknown[] = [];

    const db = {
      execute: vi.fn().mockImplementation(async () => {
        const claimed = [];
        for (const row of state.values()) {
          if (row.status === 'pending' || row.status === 'retry') {
            row.status = 'processing';
            claimed.push({ ...row });
          }
        }
        return claimed;
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation((condition: SQL) => {
            const { params } = new PgDialect().sqlToQuery(condition);
            for (const p of params) {
              const row = typeof p === 'string' ? state.get(p) : undefined;
              if (row && typeof values.status === 'string') {
                row.status = values.status;
                if (typeof values.retryCount === 'string') row.retryCount = values.retryCount;
                if (typeof values.lastError === 'string') row.lastError = values.lastError;
              }
            }
            return Promise.resolve({ rowCount: params.length });
          }),
        })),
      }),
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockImplementation((val: unknown) => {
          if (Array.isArray(val)) deadLetters.push(...val);
          else deadLetters.push(val);
          return Promise.resolve();
        }),
      }),
    } as any;

    let redisUp = false;
    const published: string[] = [];
    const queue = {
      publishMany: vi.fn().mockImplementation(async (envelopes: Array<{ id: string }>) => {
        if (!redisUp) throw new Error('ECONNRESET');
        published.push(...envelopes.map((e) => e.id));
      }),
      publish: vi.fn().mockImplementation(async (envelope: { id: string }) => {
        if (!redisUp) throw new Error('ECONNRESET');
        published.push(envelope.id);
      }),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };

    const dispatcher = createOutboxDispatcher({ db, queue, maxRetries: 3 });

    // Poll 1: Redis is down
    expect(await dispatcher.poll()).toBe(0);
    expect(state.get('e-dlq')?.status).toBe('dead_lettered');
    expect(state.get('e-retry')?.status).toBe('retry');
    expect(state.get('e-retry')?.retryCount).toBe('1');
    expect(deadLetters).toHaveLength(1);

    // Poll 2: Redis reconnects -> retryable row recovers
    redisUp = true;
    expect(await dispatcher.poll()).toBe(1);
    expect(state.get('e-retry')?.status).toBe('dispatched');
    expect(published).toEqual(['e-retry']);
  });

  it('throttles stale-claim recovery to at most once per claimTimeoutMs / 4', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      let staleReclaims = 0;
      const db = {
        execute: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation(() => {
              staleReclaims++;
              return Promise.resolve({ rowCount: 0 });
            }),
          }),
        }),
      } as any;

      const dispatcher = createOutboxDispatcher({
        db,
        queue: createBatchingQueue(),
        claimTimeoutMs: 40_000, // throttle interval = 10_000ms
      });

      await dispatcher.poll();
      await dispatcher.poll();
      await dispatcher.poll();
      expect(staleReclaims).toBe(1);

      vi.advanceTimersByTime(9_999);
      await dispatcher.poll();
      expect(staleReclaims).toBe(1);

      vi.advanceTimersByTime(1);
      await dispatcher.poll();
      expect(staleReclaims).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drains full batches back-to-back in start() and halts cleanly on stop()', async () => {
    const allRows = Array.from({ length: 25 }, (_, i) => makeRow(`e-${i}`));
    let cursor = 0;
    const db = {
      execute: vi.fn().mockImplementation(async () => {
        const batch = allRows.slice(cursor, cursor + 10);
        cursor += batch.length;
        return batch;
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue({ rowCount: 10 }),
        }),
      }),
    } as any;

    const published: string[] = [];
    const queue = {
      publish: vi.fn(async (e: { id: string }) => {
        published.push(e.id);
      }),
      publishMany: vi.fn(async (envelopes: Array<{ id: string }>) => {
        published.push(...envelopes.map((e) => e.id));
      }),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };

    const dispatcher = createOutboxDispatcher({
      db,
      queue,
      batchSize: 10,
      pollIntervalMs: 60_000, // proves immediate drain handles all 3 batches without waiting
      drainWhileFull: true,
    });

    dispatcher.start();
    await vi.waitFor(() => expect(published).toHaveLength(25));
    dispatcher.stop();

    expect(dispatcher.isRunning).toBe(false);
    expect(db.execute).toHaveBeenCalledTimes(3);
  });

  it('does NOT run immediate drain loops on non-durable in-memory queues', async () => {
    const db = mockDb(Array.from({ length: 10 }, (_, i) => makeRow(`mem-${i}`)));
    const queue = createInMemoryQueue();
    const published: string[] = [];
    queue.subscribe(async (e) => {
      published.push(e.id);
    });

    const dispatcher = createOutboxDispatcher({
      db,
      queue,
      batchSize: 10,
      pollIntervalMs: 60_000,
    });

    dispatcher.start();
    await vi.waitFor(() => expect(published).toHaveLength(10));
    await new Promise((resolve) => setTimeout(resolve, 30));
    dispatcher.stop();
    await queue.close();

    // Only the initial tick ran, although the batch was full.
    expect(published).toHaveLength(10);
  });

  it.each([
    { name: 'an in-memory queue', custom: false },
    { name: 'a custom queue without publishMany', custom: true },
  ])('claims, publishes and finalizes one event at a time on $name', async ({ custom }) => {
    const steps: string[] = [];
    const rows = ['one', 'two', 'three'].map((id) => makeRow(id));
    const db = mockDb(rows);
    const set = db.update().set;
    db.update = () => ({
      set: (values: { status: string }) => {
        steps.push(values.status);
        return set(values);
      },
    });
    const record = async (event: { id: string }) => {
      steps.push(event.id);
    };
    const memory = createInMemoryQueue();
    memory.subscribe(record);
    const queue = custom
      ? { publish: record, subscribe: () => () => {}, close: async () => {} }
      : memory;

    expect(await createOutboxDispatcher({ db, queue }).poll()).toBe(3);
    // The first `pending` is the recovery of expired claims.
    expect(steps).toEqual([
      'pending',
      ...['one', 'two', 'three'].flatMap((id) => ['processing', id, 'dispatched']),
    ]);
  });

  it('leaves the remaining events pending when an in-memory dispatcher is stopped', async () => {
    const db = mockDb(['one', 'two', 'three'].map((id) => makeRow(id)));
    const published: string[] = [];
    const queue = createInMemoryQueue();
    const dispatcher = createOutboxDispatcher({ db, queue, pollIntervalMs: 60_000 });
    queue.subscribe(async (event) => {
      published.push(event.id);
      dispatcher.stop();
    });
    dispatcher.start();
    await Promise.all(dispatcher.inFlight());
    expect(published).toEqual(['one']);
    expect(db._updates.map((u: { status: string }) => u.status)).toEqual([
      'pending',
      'processing',
      'dispatched',
    ]);
  });

  it('prevents duplicate claims across two concurrent dispatchers sharing a DB', async () => {
    const available = Array.from({ length: 100 }, (_, i) => makeRow(`c-${i}`));
    const db = {
      execute: vi.fn().mockImplementation(async () => available.splice(0, 20)),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue({ rowCount: 20 }),
        }),
      }),
    } as any;

    const published: string[] = [];
    const queue = {
      durable: true,
      publish: vi.fn(async (e: { id: string }) => {
        published.push(e.id);
      }),
      publishMany: vi.fn(async (envelopes: Array<{ id: string }>) => {
        published.push(...envelopes.map((e) => e.id));
      }),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };

    const d1 = createOutboxDispatcher({ db, queue, batchSize: 20, pollIntervalMs: 60_000 });
    const d2 = createOutboxDispatcher({ db, queue, batchSize: 20, pollIntervalMs: 60_000 });

    d1.start();
    d2.start();
    await vi.waitFor(() => expect(published).toHaveLength(100));
    d1.stop();
    d2.stop();

    expect(new Set(published).size).toBe(100);
  });

  it('rejects unmatched claim IDs instead of falling back to unverified candidates', async () => {
    const db = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockResolvedValue([makeRow('real-id')]),
            }),
          }),
        }),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: any) => ({
          where: vi.fn().mockImplementation(() => {
            if (values.status === 'processing') {
              return { returning: vi.fn().mockResolvedValue([{ id: 'unrelated-sentinel' }]) };
            }
            return Promise.resolve();
          }),
        })),
      }),
    } as any;
    const queue = {
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };

    const dispatcher = createOutboxDispatcher({ db, queue });
    const count = await dispatcher.poll();
    expect(count).toBe(0);
    expect(queue.publish).not.toHaveBeenCalled();
  });

  it('fenced finalization prevents a delayed dispatcher after lease expiry from overwriting a newer dispatched row', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const row = makeRow('evt-race');
      const state = new Map<string, ReturnType<typeof makeRow>>([[row.id, { ...row }]]);

      const db = {
        execute: vi.fn().mockImplementation(async () => {
          const current = state.get('evt-race');
          if (!current || (current.status !== 'pending' && current.status !== 'retry')) return [];
          current.status = 'processing';
          current.dispatchedAt = new Date();
          return [{ ...current }];
        }),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
            where: vi.fn().mockImplementation((condition: SQL) => {
              const { sql: querySql, params } = new PgDialect().sqlToQuery(condition);
              const current = state.get('evt-race');
              if (!current) {
                return Object.assign(Promise.resolve({ rowCount: 0 }), {
                  returning: vi.fn().mockResolvedValue([]),
                });
              }
              // Stale-claim reclaim: status = 'processing' AND dispatched_at < cutoff
              if (querySql.includes('<')) {
                const cutoff = new Date(params[1] as string);
                if (
                  current.status === 'processing' &&
                  current.dispatchedAt &&
                  current.dispatchedAt < cutoff
                ) {
                  current.status = String(values.status);
                  return Promise.resolve({ rowCount: 1 });
                }
                return Promise.resolve({ rowCount: 0 });
              }
              // Fenced finalization: id = $1 AND status = 'processing' AND dispatched_at = $3
              const fenceStatus = params.find((p) => p === 'processing');
              const fenceTs = params.find(
                (p) => typeof p === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(p),
              ) as string | undefined;
              const matchesFence =
                current.status === fenceStatus &&
                current.dispatchedAt !== null &&
                fenceTs !== undefined &&
                current.dispatchedAt.toISOString() === new Date(fenceTs).toISOString();
              if (!matchesFence) {
                return Object.assign(Promise.resolve({ rowCount: 0 }), {
                  returning: vi.fn().mockResolvedValue([]),
                });
              }
              current.status = String(values.status);
              if (values.dispatchedAt instanceof Date) current.dispatchedAt = values.dispatchedAt;
              if (typeof values.retryCount === 'string') current.retryCount = values.retryCount;
              if (typeof values.lastError === 'string') current.lastError = values.lastError;
              return Object.assign(Promise.resolve({ rowCount: 1 }), {
                returning: vi.fn().mockResolvedValue([{ id: current.id }]),
              });
            }),
          })),
        }),
      } as any;

      let publishStarted!: () => void;
      const d1PublishEntered = new Promise<void>((resolve) => {
        publishStarted = resolve;
      });
      let rejectSlowPublish!: (err: Error) => void;
      const d1Queue = {
        publishMany: vi.fn(),
        publish: vi.fn(() => {
          publishStarted();
          return new Promise<void>((_resolve, reject) => {
            rejectSlowPublish = reject;
          });
        }),
        subscribe: vi.fn().mockReturnValue(() => {}),
        close: vi.fn(),
      };
      const d2Queue = {
        publishMany: vi.fn(),
        publish: vi.fn().mockResolvedValue(undefined),
        subscribe: vi.fn().mockReturnValue(() => {}),
        close: vi.fn(),
      };

      const d1 = createOutboxDispatcher({ db, queue: d1Queue, claimTimeoutMs: 10_000 });
      const d2 = createOutboxDispatcher({ db, queue: d2Queue, claimTimeoutMs: 10_000 });

      // Dispatcher 1 claims evt-race at T=0 and stalls in queue.publish
      const d1Poll = d1.poll();
      await d1PublishEntered;
      expect(state.get('evt-race')?.status).toBe('processing');

      // Lease expires (> 10_000ms); Dispatcher 2 reclaims and dispatches evt-race at T=15s
      vi.advanceTimersByTime(15_000);
      expect(await d2.poll()).toBe(1);
      expect(state.get('evt-race')?.status).toBe('dispatched');
      const d2DispatchedAt = state.get('evt-race')?.dispatchedAt;

      // Dispatcher 1 finally wakes up with a failure and attempts fenced retry update using T=0
      rejectSlowPublish(new Error('late timeout'));
      expect(await d1Poll).toBe(0);

      // Dispatcher 2's dispatched row MUST remain untouched!
      expect(state.get('evt-race')?.status).toBe('dispatched');
      expect(state.get('evt-race')?.dispatchedAt).toBe(d2DispatchedAt);
      expect(state.get('evt-race')?.retryCount).toBe('0');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rolls back dead-letter transition atomically when dead-letter insert fails inside transaction', async () => {
    const row = { ...makeRow('e-atomic-dlq'), retryCount: '4', status: 'retry' };
    let persistedStatus = 'processing';
    const persistedDlq: unknown[] = [];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const db = {
      execute: vi.fn().mockResolvedValueOnce([row]),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue({ rowCount: 0 }),
        }),
      }),
      transaction: vi.fn().mockImplementation(async (fn: (tx: any) => Promise<unknown>) => {
        let txStatus = persistedStatus;
        const txDlq: unknown[] = [];
        const tx = {
          update: vi.fn().mockReturnValue({
            set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockImplementation(async () => {
                  txStatus = String(values.status);
                  return [{ id: row.id }];
                }),
              }),
            })),
          }),
          insert: vi.fn().mockReturnValue({
            values: vi.fn().mockImplementation(async () => {
              throw new Error('dead_letter_table disk full');
            }),
          }),
        };
        const result = await fn(tx);
        // Only commit on success (simulating Postgres transactional rollback on throw).
        persistedStatus = txStatus;
        persistedDlq.push(...txDlq);
        return result;
      }),
    } as any;

    const queue = {
      publish: vi.fn().mockRejectedValue(new Error('broker down')),
      publishMany: vi.fn(),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };

    const dispatcher = createOutboxDispatcher({ db, queue, maxRetries: 5, logger });
    await dispatcher.poll();

    expect(db.transaction).toHaveBeenCalledTimes(1);
    // Outbox row was rolled back (NOT left dead_lettered without a DLQ row)
    expect(persistedStatus).toBe('processing');
    expect(persistedDlq).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledWith(
      'Outbox dead-letter update failed',
      expect.objectContaining({ count: 1, error: 'dead_letter_table disk full' }),
    );
  });

  it('stops per-row fallback before claimTimeoutMs expires and releases unattempted rows to pending', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const rows = Array.from({ length: 5 }, (_, i) => makeRow(`slow-${i}`));
      const releasedIds: string[] = [];
      const dispatchedIds: string[] = [];

      const db = {
        execute: vi.fn().mockResolvedValueOnce(rows),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
            where: vi.fn().mockImplementation((condition: SQL) => {
              const { sql: querySql, params } = new PgDialect().sqlToQuery(condition);
              const ids = params.filter(
                (p): p is string => typeof p === 'string' && p.startsWith('slow-'),
              );
              if (values.status === 'dispatched') {
                dispatchedIds.push(...ids);
              } else if (values.status === 'pending' && !querySql.includes('<')) {
                expect(querySql).toContain('"event_outbox"."status" =');
                expect(querySql).toContain('"event_outbox"."dispatched_at" =');
                releasedIds.push(...ids);
              }
              return Object.assign(Promise.resolve({ rowCount: ids.length }), {
                returning: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))),
              });
            }),
          })),
        }),
      } as any;

      const queue = {
        publishMany: vi.fn().mockRejectedValue(new Error('poison payload rejected')),
        publish: vi.fn().mockImplementation(async () => {
          // Each publish takes 4s against claimTimeoutMs=10s (75% budget = 7.5s):
          // slow-0 at 0->4s, slow-1 at 4->8s -> slow-2..4 released unattempted!
          vi.advanceTimersByTime(4_000);
        }),
        subscribe: vi.fn().mockReturnValue(() => {}),
        close: vi.fn(),
      };

      const dispatcher = createOutboxDispatcher({ db, queue, claimTimeoutMs: 10_000 });
      const count = await dispatcher.poll();

      expect(count).toBe(2);
      expect(queue.publish).toHaveBeenCalledTimes(2);
      expect(dispatchedIds).toEqual(['slow-0', 'slow-1']);
      expect(releasedIds).toEqual(['slow-2', 'slow-3', 'slow-4']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not republish confirmed prefix when publishMany fails on chunk 2', async () => {
    const rows = Array.from({ length: 505 }, (_, i) => makeRow(`chunk-${i}`));
    const dispatchedIds: string[] = [];
    const retryIds: string[] = [];

    const db = {
      execute: vi.fn().mockResolvedValueOnce(rows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation((condition: SQL) => {
            const { params } = new PgDialect().sqlToQuery(condition);
            const ids = params.filter(
              (p): p is string => typeof p === 'string' && p.startsWith('chunk-'),
            );
            if (values.status === 'dispatched') dispatchedIds.push(...ids);
            if (values.status === 'retry') retryIds.push(...ids);
            return Object.assign(Promise.resolve({ rowCount: ids.length }), {
              returning: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))),
            });
          }),
        })),
      }),
    } as any;

    const queue = {
      publishMany: vi
        .fn()
        .mockRejectedValue(
          new QueueBatchPublishError('ERR chunk 2 rejected', 500, new Error('ERR value too large')),
        ),
      publish: vi.fn().mockImplementation(async (envelope: { id: string }) => {
        if (envelope.id === 'chunk-502') throw new Error('bad row');
      }),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const dispatcher = createOutboxDispatcher({ db, queue, batchSize: 600, logger });
    const count = await dispatcher.poll();

    // 500 from chunk 1 + 4 healthy from chunk 2 = 504 dispatched; chunk 1 was NEVER republished!
    expect(count).toBe(504);
    expect(queue.publish).toHaveBeenCalledTimes(5);
    expect(queue.publish.mock.calls.map((c) => c[0].id)).toEqual([
      'chunk-500',
      'chunk-501',
      'chunk-502',
      'chunk-503',
      'chunk-504',
    ]);
    expect(dispatchedIds).toHaveLength(504);
    expect(retryIds).toEqual(['chunk-502']);
    expect(logger.error).toHaveBeenCalledWith(
      'Outbox batch publish failed',
      expect.objectContaining({ batchSize: 505, confirmedCount: 500, ambiguous: false }),
    );
  });

  it('logs ambiguous timeout on publishMany and marks 200 rows for retry without blind per-row replay', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => makeRow(`to-${i}`));
    const retryIds: string[] = [];

    const db = {
      execute: vi.fn().mockResolvedValueOnce(rows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation((condition: SQL) => {
            const { params } = new PgDialect().sqlToQuery(condition);
            const ids = params.filter(
              (p): p is string => typeof p === 'string' && p.startsWith('to-'),
            );
            if (values.status === 'retry') retryIds.push(...ids);
            return Object.assign(Promise.resolve({ rowCount: ids.length }), {
              returning: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))),
            });
          }),
        })),
      }),
    } as any;

    const queue = {
      publishMany: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('Command timed out'), { code: 'ETIMEDOUT' })),
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const dispatcher = createOutboxDispatcher({ db, queue, batchSize: 200, logger });
    const count = await dispatcher.poll();

    expect(count).toBe(0);
    expect(queue.publish).not.toHaveBeenCalled();
    expect(retryIds).toHaveLength(200);
    expect(logger.error).toHaveBeenCalledWith(
      'Outbox batch publish failed',
      expect.objectContaining({ batchSize: 200, confirmedCount: 0, ambiguous: true }),
    );
  });

  it('isolates dispatched, retry, and dead-letter DB updates and preserves audit writes when dispatched update fails', async () => {
    const okRow = makeRow('iso-ok');
    const retryRow = makeRow('iso-retry');
    const dlqRow = { ...makeRow('iso-dlq'), retryCount: '2' };
    let dispatchedAttempts = 0;
    const retryUpdated: string[] = [];
    const dlqUpdated: string[] = [];
    const dlqInserted: any[] = [];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const makeUpdateMock = () =>
      vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation((condition: SQL) => {
            const { params } = new PgDialect().sqlToQuery(condition);
            const ids = params.filter(
              (p): p is string => typeof p === 'string' && p.startsWith('iso-'),
            );
            if (values.status === 'dispatched') {
              dispatchedAttempts++;
              return {
                returning: vi.fn().mockRejectedValue(new Error('transient lock timeout')),
              };
            }
            if (values.status === 'retry') {
              retryUpdated.push(...ids);
            }
            if (values.status === 'dead_lettered') {
              dlqUpdated.push(...ids);
            }
            return Object.assign(Promise.resolve({ rowCount: ids.length }), {
              returning: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))),
            });
          }),
        })),
      });

    const db = {
      execute: vi.fn().mockResolvedValueOnce([okRow, retryRow, dlqRow]),
      update: makeUpdateMock(),
      transaction: vi.fn().mockImplementation(async (fn: (tx: any) => Promise<unknown>) =>
        fn({
          update: makeUpdateMock(),
          insert: vi.fn().mockReturnValue({
            values: vi.fn().mockImplementation(async (v: unknown) => {
              dlqInserted.push(v);
            }),
          }),
        }),
      ),
    } as any;

    const queue = {
      publishMany: vi.fn().mockRejectedValue(new Error('poison row in batch')),
      publish: vi.fn().mockImplementation(async (envelope: { id: string }) => {
        if (envelope.id !== 'iso-ok') throw new Error('publish rejected');
      }),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };
    const recordedAudits: Array<{ eventType: string; metadata?: Record<string, unknown> }> = [];
    const audit = {
      record: vi.fn().mockResolvedValue(undefined),
      recordMany: vi.fn().mockImplementation(async (entries: any[]) => {
        recordedAudits.push(...entries);
      }),
    };

    const dispatcher = createOutboxDispatcher({ db, queue, maxRetries: 3, audit, logger });
    const count = await dispatcher.poll();

    // Dispatched update failed after 3 attempts, logged error, and did NOT block retry/DLQ/audits!
    expect(count).toBe(0);
    expect(dispatchedAttempts).toBe(3);
    expect(logger.error).toHaveBeenCalledWith(
      'Outbox dispatched status update failed',
      expect.objectContaining({ count: 1, error: 'transient lock timeout' }),
    );
    expect(retryUpdated).toEqual(['iso-retry']);
    expect(dlqUpdated).toEqual(['iso-dlq']);
    expect(dlqInserted).toHaveLength(1);
    // Attempt audits (3) recorded before publish AND terminal failure audits (2) recorded in finally!
    expect(recordedAudits.filter((a) => a.eventType === 'event.dispatch.attempt')).toHaveLength(3);
    expect(recordedAudits.filter((a) => a.eventType === 'event.dispatch.failed')).toHaveLength(2);
  });

  it('reports plumbus_outbox_pending > 0 when waiting retry rows exist during a broker outage', async () => {
    const metrics = createPlumbusMetrics();
    const db = {
      execute: vi
        .fn()
        // First call: COUNT(*) of pending + retry rows returns 3 waiting retries
        .mockResolvedValueOnce([{ count: 3 }])
        // Second call: CTE claim returns 0 because retries are still in backoff
        .mockResolvedValueOnce([]),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue({ rowCount: 0 }),
        }),
      }),
    } as any;

    const dispatcher = createOutboxDispatcher({
      db,
      queue: createBatchingQueue(),
      metrics,
    });

    const dispatched = await dispatcher.poll();
    expect(dispatched).toBe(0);
    expect(metrics.outboxPending.get()).toBe(3);
  });

  it('recordPipelineAuditBatch falls back to individual record() writes when recordMany fails', async () => {
    const persisted: string[] = [];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const audit = {
      recordMany: vi.fn().mockRejectedValue(new Error('Invalid audit outcome')),
      record: vi.fn().mockImplementation(async (action: string, meta?: Record<string, unknown>) => {
        if (meta?.eventId === 'bad') throw new Error('Invalid audit outcome');
        persisted.push(`${action}:${meta?.eventId}`);
      }),
    };

    await recordPipelineAuditBatch(audit, logger, [
      { action: 'event.dispatch.attempt', metadata: { eventId: 'ok-1' } },
      { action: 'event.dispatch.attempt', metadata: { eventId: 'bad' } },
      { action: 'event.dispatch.attempt', metadata: { eventId: 'ok-2' } },
    ]);

    expect(audit.recordMany).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledTimes(3);
    expect(persisted).toEqual(['event.dispatch.attempt:ok-1', 'event.dispatch.attempt:ok-2']);
    expect(logger.error).toHaveBeenCalledWith(
      'Event pipeline audit write failed',
      expect.objectContaining({ eventId: 'bad' }),
    );
  });

  it('does not dead-letter or consume retries on unattempted chunk 2 events when chunk 1 times out on final retry', async () => {
    // 520 events all on their final retry attempt (retryCount = '4', maxRetries = 5)
    const rows = Array.from({ length: 520 }, (_, i) => ({
      ...makeRow(`chunk-timeout-${i}`),
      status: 'retry',
      retryCount: '4',
    }));
    const dlqUpdatedIds: string[] = [];
    const dlqInsertedEventIds: string[] = [];
    const releasedPendingIds: string[] = [];
    const retryUpdatedIds: string[] = [];

    const makeUpdateMock = () =>
      vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation((condition: SQL) => {
            const { sql: querySql, params } = new PgDialect().sqlToQuery(condition);
            const ids = params.filter(
              (p): p is string => typeof p === 'string' && p.startsWith('chunk-timeout-'),
            );
            if (values.status === 'dead_lettered') dlqUpdatedIds.push(...ids);
            else if (values.status === 'pending' && !querySql.includes('<'))
              releasedPendingIds.push(...ids);
            else if (values.status === 'retry') retryUpdatedIds.push(...ids);
            return Object.assign(Promise.resolve({ rowCount: ids.length }), {
              returning: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))),
            });
          }),
        })),
      });

    const db = {
      execute: vi.fn().mockResolvedValueOnce(rows),
      update: makeUpdateMock(),
      transaction: vi.fn().mockImplementation(async (fn: (tx: any) => Promise<unknown>) =>
        fn({
          update: makeUpdateMock(),
          insert: vi.fn().mockReturnValue({
            values: vi.fn().mockImplementation(async (vals: any) => {
              const list = Array.isArray(vals) ? vals : [vals];
              for (const entry of list) dlqInsertedEventIds.push(entry.eventId);
            }),
          }),
        }),
      ),
    } as any;

    const queue = {
      publishMany: vi
        .fn()
        .mockRejectedValue(
          new QueueBatchPublishError(
            'ETIMEDOUT',
            0,
            Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
            500,
          ),
        ),
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const dispatcher = createOutboxDispatcher({
      db,
      queue,
      batchSize: 600,
      maxRetries: 5,
      logger,
    });
    const count = await dispatcher.poll();

    expect(count).toBe(0);
    expect(queue.publish).not.toHaveBeenCalled();
    // Chunk 1 (indices 0..499) was attempted and timed out on final attempt -> dead-lettered
    expect(dlqUpdatedIds).toHaveLength(500);
    expect(dlqInsertedEventIds).toHaveLength(500);
    expect(dlqUpdatedIds[0]).toBe('chunk-timeout-0');
    expect(dlqUpdatedIds[499]).toBe('chunk-timeout-499');
    // Chunk 2 (indices 500..519) was NEVER attempted -> released to pending, NOT dead-lettered, retryCount untouched!
    expect(releasedPendingIds).toHaveLength(20);
    expect(releasedPendingIds[0]).toBe('chunk-timeout-500');
    expect(releasedPendingIds[19]).toBe('chunk-timeout-519');
    expect(retryUpdatedIds).toHaveLength(0);
  });

  it('skips batch publishMany and releases claimed rows when lease expires during pre-publish audit write', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const rows = Array.from({ length: 4 }, (_, i) => makeRow(`exp-batch-${i}`));
      const releasedIds: string[] = [];

      const db = {
        execute: vi.fn().mockResolvedValueOnce(rows),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
            where: vi.fn().mockImplementation((condition: SQL) => {
              const { sql: querySql, params } = new PgDialect().sqlToQuery(condition);
              const ids = params.filter(
                (p): p is string => typeof p === 'string' && p.startsWith('exp-batch-'),
              );
              if (values.status === 'pending' && !querySql.includes('<')) {
                releasedIds.push(...ids);
              }
              return Object.assign(Promise.resolve({ rowCount: ids.length }), {
                returning: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))),
              });
            }),
          })),
        }),
      } as any;

      const audit = {
        record: vi.fn().mockResolvedValue(undefined),
        recordMany: vi.fn().mockImplementation(async () => {
          // Slow audit write exhausts the 10s claimTimeoutMs before publishMany starts
          vi.advanceTimersByTime(10_500);
        }),
      };
      const queue = {
        publish: vi.fn().mockResolvedValue(undefined),
        publishMany: vi.fn().mockResolvedValue(undefined),
        subscribe: vi.fn().mockReturnValue(() => {}),
        close: vi.fn(),
      };

      const dispatcher = createOutboxDispatcher({
        db,
        queue,
        audit,
        claimTimeoutMs: 10_000,
      });
      const count = await dispatcher.poll();

      expect(count).toBe(0);
      expect(queue.publishMany).not.toHaveBeenCalled();
      expect(queue.publish).not.toHaveBeenCalled();
      expect(releasedIds).toEqual(['exp-batch-0', 'exp-batch-1', 'exp-batch-2', 'exp-batch-3']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips batch publishMany and releases claimed rows when shutdown abort fires before publish starts', async () => {
    const rows = Array.from({ length: 4 }, (_, i) => makeRow(`abort-batch-${i}`));
    const releasedIds: string[] = [];
    const controller = new AbortController();

    const db = {
      execute: vi.fn().mockResolvedValueOnce(rows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation((condition: SQL) => {
            const { sql: querySql, params } = new PgDialect().sqlToQuery(condition);
            const ids = params.filter(
              (p): p is string => typeof p === 'string' && p.startsWith('abort-batch-'),
            );
            if (values.status === 'pending' && !querySql.includes('<')) {
              releasedIds.push(...ids);
            }
            return Object.assign(Promise.resolve({ rowCount: ids.length }), {
              returning: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))),
            });
          }),
        })),
      }),
    } as any;

    const audit = {
      record: vi.fn().mockResolvedValue(undefined),
      recordMany: vi.fn().mockImplementation(async () => {
        // Shutdown abort triggers during attempt audit write
        controller.abort();
      }),
    };
    const queue = {
      publish: vi.fn().mockResolvedValue(undefined),
      publishMany: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };

    const dispatcher = createOutboxDispatcher({
      db,
      queue,
      audit,
      signal: controller.signal,
    });
    const count = await dispatcher.poll();

    expect(count).toBe(0);
    expect(queue.publishMany).not.toHaveBeenCalled();
    expect(queue.publish).not.toHaveBeenCalled();
    expect(releasedIds).toEqual([
      'abort-batch-0',
      'abort-batch-1',
      'abort-batch-2',
      'abort-batch-3',
    ]);
  });

  it('recordPipelineAuditBatch never duplicates already-written entry 1 when entry 2 fails on a writer without writeMany', async () => {
    const writtenEventIds: string[] = [];
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const writer = {
      write: vi.fn().mockImplementation(async (event: { metadata?: Record<string, unknown> }) => {
        const eventId = String(event.metadata?.eventId);
        if (eventId === 'evt-2') {
          throw new Error('writer rejected evt-2');
        }
        writtenEventIds.push(eventId);
      }),
    };
    const audit = createAuditService({
      db: {} as never,
      auth: { userId: 'worker', roles: ['system'], scopes: [], provider: 'worker' },
      component: 'event-worker',
      writer,
    });

    await recordPipelineAuditBatch(audit, logger, [
      { action: 'event.dispatch.attempt', metadata: { eventId: 'evt-1' } },
      { action: 'event.dispatch.attempt', metadata: { eventId: 'evt-2' } },
    ]);

    // Entry 1 succeeded once and was NEVER duplicated on fallback!
    expect(writtenEventIds).toEqual(['evt-1']);
    expect(logger.error).toHaveBeenCalledWith(
      'Event pipeline audit write failed',
      expect.objectContaining({ eventId: 'evt-2' }),
    );
  });

  it('recordPipelineAuditBatch reuses stable IDs on writeMany fallback so ON CONFLICT deduplicates partial writes', async () => {
    const persistedById = new Map<string, string>();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const writer = {
      writeMany: vi
        .fn()
        .mockImplementation(
          async (events: Array<{ id?: string; metadata?: Record<string, unknown> }>) => {
            // Simulate entry 1 persisting before an ambiguous failure on entry 2
            const first = events[0];
            if (first?.id && !persistedById.has(first.id)) {
              persistedById.set(first.id, String(first.metadata?.eventId));
            }
            throw new Error('partial writeMany failure');
          },
        ),
      write: vi
        .fn()
        .mockImplementation(async (event: { id?: string; metadata?: Record<string, unknown> }) => {
          const eventId = String(event.metadata?.eventId);
          if (eventId === 'evt-2') {
            throw new Error('evt-2 rejected');
          }
          // Emulate PostgreSQL ON CONFLICT (id) DO NOTHING
          if (event.id && !persistedById.has(event.id)) {
            persistedById.set(event.id, eventId);
          }
        }),
    };
    const audit = createAuditService({
      db: {} as never,
      auth: { userId: 'worker', roles: ['system'], scopes: [], provider: 'worker' },
      component: 'event-worker',
      writer,
    });

    await recordPipelineAuditBatch(audit, logger, [
      { action: 'event.dispatch.attempt', metadata: { eventId: 'evt-1' } },
      { action: 'event.dispatch.attempt', metadata: { eventId: 'evt-2' } },
    ]);

    // Entry 1 has the exact same ID on fallback, so only 1 row exists in the store (no duplicate!)
    expect(Array.from(persistedById.values())).toEqual(['evt-1']);
    const batchFirstId = writer.writeMany.mock.calls[0]?.[0]?.[0]?.id;
    const fallbackFirstCall = writer.write.mock.calls.find(
      ([ev]) => ev.metadata?.eventId === 'evt-1',
    );
    expect(batchFirstId).toBeDefined();
    expect(fallbackFirstCall?.[0]?.id).toBe(batchFirstId);
  });

  it('preserves event.dispatch.failed audits for earlier committed retry groups when a later retry group update fails', async () => {
    const row1 = { ...makeRow('grp-1'), retryCount: '0' };
    const row2 = { ...makeRow('grp-2'), retryCount: '1' };
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let retryUpdateCall = 0;

    const db = {
      execute: vi.fn().mockResolvedValueOnce([row1, row2]),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation((condition: SQL) => {
            const { params } = new PgDialect().sqlToQuery(condition);
            const ids = params.filter(
              (p): p is string => typeof p === 'string' && p.startsWith('grp-'),
            );
            if (values.status === 'retry') {
              retryUpdateCall++;
              if (retryUpdateCall === 2) {
                return {
                  returning: vi.fn().mockRejectedValue(new Error('group 2 db error')),
                };
              }
            }
            return Object.assign(Promise.resolve({ rowCount: ids.length }), {
              returning: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))),
            });
          }),
        })),
      }),
    } as any;

    const queue = {
      publishMany: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })),
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };
    const recordedAudits: Array<{ eventType: string; metadata?: Record<string, unknown> }> = [];
    const audit = {
      record: vi
        .fn()
        .mockImplementation(async (eventType: string, metadata?: Record<string, unknown>) => {
          recordedAudits.push({ eventType, metadata });
        }),
      recordMany: vi.fn().mockImplementation(async (entries: any[]) => {
        recordedAudits.push(...entries);
      }),
    };

    const dispatcher = createOutboxDispatcher({ db, queue, maxRetries: 5, audit, logger });
    await dispatcher.poll();

    const failedAudits = recordedAudits.filter((a) => a.eventType === 'event.dispatch.failed');
    expect(failedAudits).toHaveLength(1);
    expect(failedAudits[0]?.metadata).toMatchObject({
      eventId: 'grp-1',
      disposition: 'retry',
    });
    expect(logger.error).toHaveBeenCalledWith(
      'Outbox retry status update failed',
      expect.objectContaining({ count: 1, error: 'group 2 db error' }),
    );
  });

  /** Outbox DB double that records which row IDs each finalization status was written to. */
  function trackingDb(rows: ReturnType<typeof makeRow>[]) {
    const rowIds = new Set(rows.map((row) => row.id));
    const byStatus: Record<string, string[]> = {};
    const releaseValues: Record<string, unknown>[] = [];
    const deadLetterInserts: unknown[] = [];
    const db = {
      execute: vi.fn().mockResolvedValueOnce(rows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation((condition: SQL) => {
            const { params } = new PgDialect().sqlToQuery(condition);
            const ids = params.filter((p): p is string => typeof p === 'string' && rowIds.has(p));
            // The stale-claim sweep also writes `pending`, but names no row IDs.
            if (ids.length > 0) {
              const status = String(values.status);
              byStatus[status] = [...(byStatus[status] ?? []), ...ids];
              if (status === 'pending') releaseValues.push(values);
            }
            return Object.assign(Promise.resolve({ rowCount: ids.length }), {
              returning: vi.fn().mockResolvedValue(ids.map((id) => ({ id }))),
            });
          }),
        })),
      }),
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockImplementation(async (values: unknown) => {
          deadLetterInserts.push(...(Array.isArray(values) ? values : [values]));
        }),
      }),
    } as any;
    return { db, byStatus, releaseValues, deadLetterInserts };
  }

  function silentLogger() {
    return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }

  it('does not dead-letter an unattempted final-retry event when a subscriber throws synchronously', async () => {
    const rows = ['sync-1', 'sync-2', 'sync-3'].map((id) => ({ ...makeRow(id), retryCount: '4' }));
    const { db, byStatus, releaseValues, deadLetterInserts } = trackingDb(rows);
    const queue = createBatchingQueue();
    const attempted: string[] = [];
    queue.subscribe((envelope) => {
      attempted.push(envelope.id);
      if (envelope.id === 'sync-2') throw new Error('Command timed out');
      return Promise.resolve();
    });

    const dispatcher = createOutboxDispatcher({ db, queue, maxRetries: 5, logger: silentLogger() });
    const count = await dispatcher.poll();

    expect(count).toBe(1);
    expect(attempted).toEqual(['sync-1', 'sync-2']);
    expect(byStatus).toEqual({
      dispatched: ['sync-1'],
      dead_lettered: ['sync-2'],
      pending: ['sync-3'],
    });
    expect(deadLetterInserts).toEqual([expect.objectContaining({ eventId: 'sync-2' })]);
    // Released with its retry count untouched.
    expect(releaseValues).toEqual([{ status: 'pending' }]);
  });

  it('preserves confirmed and attempted counts when a synchronous subscriber throws a null-prototype object', async () => {
    const rows = ['nullp-1', 'nullp-2', 'nullp-3'].map((id) => ({
      ...makeRow(id),
      retryCount: '4',
    }));
    const { db, byStatus, releaseValues, deadLetterInserts } = trackingDb(rows);
    const queue = createBatchingQueue();
    const attempted: string[] = [];
    queue.subscribe((envelope) => {
      attempted.push(envelope.id);
      if (envelope.id === 'nullp-2') {
        throw Object.assign(Object.create(null), { code: 'ETIMEDOUT' });
      }
      return Promise.resolve();
    });

    const dispatcher = createOutboxDispatcher({ db, queue, maxRetries: 5, logger: silentLogger() });
    const count = await dispatcher.poll();

    expect(count).toBe(1);
    expect(attempted).toEqual(['nullp-1', 'nullp-2']);
    expect(byStatus).toEqual({
      dispatched: ['nullp-1'],
      dead_lettered: ['nullp-2'],
      pending: ['nullp-3'],
    });
    expect(deadLetterInserts).toEqual([expect.objectContaining({ eventId: 'nullp-2' })]);
    expect(releaseValues).toEqual([{ status: 'pending' }]);
  });

  it('transitions failed rows cleanly when a subscriber throws a non-timeout null-prototype object', async () => {
    const rows = ['np-plain-1', 'np-plain-2', 'np-plain-3'].map((id) => ({
      ...makeRow(id),
      retryCount: '4',
    }));
    const { db, byStatus, deadLetterInserts } = trackingDb(rows);
    const queue = createBatchingQueue();
    const attempted: string[] = [];
    queue.subscribe((envelope) => {
      attempted.push(envelope.id);
      if (envelope.id === 'np-plain-2') {
        throw Object.assign(Object.create(null), { reason: 'non-timeout' });
      }
      return Promise.resolve();
    });

    const dispatcher = createOutboxDispatcher({ db, queue, maxRetries: 5, logger: silentLogger() });
    const count = await dispatcher.poll();

    expect(count).toBe(2);
    expect(attempted).toEqual(['np-plain-1', 'np-plain-2', 'np-plain-2', 'np-plain-3']);
    expect(byStatus).toEqual({
      dispatched: ['np-plain-1', 'np-plain-3'],
      dead_lettered: ['np-plain-2'],
    });
    expect(deadLetterInserts).toEqual([expect.objectContaining({ eventId: 'np-plain-2' })]);
  });

  it('finalizes confirmed rows and transitions failures when a thrown error has a throwing message getter', async () => {
    const rows = ['badmsg-1', 'badmsg-2', 'badmsg-3'].map((id) => ({
      ...makeRow(id),
      retryCount: '4',
    }));
    const { db, byStatus, deadLetterInserts } = trackingDb(rows);
    const queue = createBatchingQueue();
    const attempted: string[] = [];
    queue.subscribe((envelope) => {
      attempted.push(envelope.id);
      if (envelope.id === 'badmsg-2') {
        const hostile: Record<string, unknown> = {};
        Object.defineProperty(hostile, 'message', {
          get() {
            throw new Error('message getter exploded');
          },
        });
        throw hostile;
      }
      return Promise.resolve();
    });

    const dispatcher = createOutboxDispatcher({ db, queue, maxRetries: 5, logger: silentLogger() });
    const count = await dispatcher.poll();

    expect(count).toBe(2);
    expect(attempted).toEqual(['badmsg-1', 'badmsg-2', 'badmsg-2', 'badmsg-3']);
    expect(byStatus).toEqual({
      dispatched: ['badmsg-1', 'badmsg-3'],
      dead_lettered: ['badmsg-2'],
    });
    expect(deadLetterInserts).toEqual([expect.objectContaining({ eventId: 'badmsg-2' })]);
  });

  it('finalizes rows safely when a custom publishMany throws a null-prototype object or throwing count getters', async () => {
    for (const makeHostile of [
      () => {
        const err = new QueueBatchPublishError('boom', 1, new Error('inner'), 2);
        Object.defineProperty(err, 'publishedCount', {
          get() {
            throw new Error('instance publishedCount getter exploded');
          },
        });
        Object.defineProperty(err, 'attemptedCount', {
          get() {
            throw new Error('instance attemptedCount getter exploded');
          },
        });
        return err;
      },
      () => Object.assign(Object.create(null), { code: 'ETIMEDOUT' }),
      () => {
        const err: Record<string, unknown> = {};
        Object.defineProperty(err, 'publishedCount', {
          get() {
            throw new Error('publishedCount getter exploded');
          },
        });
        Object.defineProperty(err, 'attemptedCount', {
          get() {
            throw new Error('attemptedCount getter exploded');
          },
        });
        Object.defineProperty(err, 'message', {
          get() {
            throw new Error('message getter exploded');
          },
        });
        return err;
      },
    ]) {
      const rows = ['cust-1', 'cust-2'].map((id) => ({ ...makeRow(id), retryCount: '4' }));
      const { db, byStatus } = trackingDb(rows);
      const queue = {
        publishMany: vi.fn().mockRejectedValue(makeHostile()),
        publish: vi.fn().mockResolvedValue(undefined),
        subscribe: vi.fn().mockReturnValue(() => {}),
        close: vi.fn(),
      };
      const dispatcher = createOutboxDispatcher({
        db,
        queue,
        maxRetries: 5,
        logger: silentLogger(),
      });
      await dispatcher.poll();
      // Neither case aborted poll(): either dead-lettered (ETIMEDOUT) or fell back and dispatched.
      expect((byStatus.dispatched?.length ?? 0) + (byStatus.dead_lettered?.length ?? 0)).toBe(2);
    }
  });

  it('does not deliver earlier events twice when a subscriber throws an ordinary error synchronously', async () => {
    const rows = ['ord-1', 'ord-2', 'ord-3'].map((id) => ({ ...makeRow(id), retryCount: '4' }));
    const { db, byStatus } = trackingDb(rows);
    const queue = createBatchingQueue();
    const attempted: string[] = [];
    queue.subscribe((envelope) => {
      attempted.push(envelope.id);
      if (envelope.id === 'ord-2') throw new Error('bad payload');
      return Promise.resolve();
    });

    const dispatcher = createOutboxDispatcher({ db, queue, maxRetries: 5, logger: silentLogger() });
    const count = await dispatcher.poll();

    expect(count).toBe(2);
    // ord-2 is tried once more on its own to isolate it; ord-1 is never replayed.
    expect(attempted).toEqual(['ord-1', 'ord-2', 'ord-2', 'ord-3']);
    expect(byStatus).toEqual({ dispatched: ['ord-1', 'ord-3'], dead_lettered: ['ord-2'] });
  });

  it('delivers each event once when a subscriber rejects asynchronously', async () => {
    const rows = ['async-1', 'async-2', 'async-3'].map((id) => makeRow(id));
    const { db, byStatus } = trackingDb(rows);
    const queue = createBatchingQueue();
    const attempted: string[] = [];
    queue.subscribe(async (envelope) => {
      attempted.push(envelope.id);
      if (envelope.id === 'async-2') throw new Error('bad payload');
    });

    const dispatcher = createOutboxDispatcher({ db, queue, logger: silentLogger() });
    expect(await dispatcher.poll()).toBe(3);
    await queue.close();

    expect(attempted).toEqual(['async-1', 'async-2', 'async-3']);
    expect(byStatus).toEqual({ dispatched: ['async-1', 'async-2', 'async-3'] });
  });

  it.each([
    'stop()',
    'abort signal',
    'lease expiry',
  ] as const)('stops a 520-event Redis batch before chunk 2 on %s, finalizing 500 and releasing 20', async (trigger) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const rows = Array.from({ length: 520 }, (_, i) => makeRow(`halt-${i}`));
      const { db, byStatus, releaseValues } = trackingDb(rows);
      const controller = new AbortController();
      const claimTimeoutMs = 10_000;
      const chunks: number[] = [];
      const client = {
        lpush: vi.fn().mockImplementation(async (_key: string, ...values: string[]) => {
          chunks.push(values.length);
          if (trigger === 'stop()') dispatcher.stop();
          else if (trigger === 'abort signal') controller.abort();
          else vi.setSystemTime(Date.now() + claimTimeoutMs * 0.8);
          return values.length;
        }),
        lrem: vi.fn(),
        lrange: vi.fn(),
        eval: vi.fn(),
        quit: vi.fn().mockResolvedValue(undefined),
      } as unknown as RedisClient;
      const queue = createRedisQueue(client, { ownsClient: false });
      const dispatcher = createOutboxDispatcher({
        db,
        queue,
        batchSize: 600,
        claimTimeoutMs,
        signal: controller.signal,
        logger: silentLogger(),
      });

      const count = await dispatcher.poll();
      await queue.close();

      expect(chunks).toEqual([500]);
      expect(count).toBe(500);
      expect(byStatus).toEqual({
        dispatched: rows.slice(0, 500).map((row) => row.id),
        pending: rows.slice(500).map((row) => row.id),
      });
      expect(releaseValues).toEqual([{ status: 'pending' }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('OutboxDispatcher over tenant planes', () => {
  /** A resolver with leases that records which planes were held, and how many at once. */
  function leasingResolver(planes: Record<string, any>, failing: string[] = []) {
    let held = 0;
    let maxHeld = 0;
    const visits: string[] = [];
    const purposes: unknown[] = [];
    return {
      visits,
      purposes,
      get held() {
        return held;
      },
      get maxHeld() {
        return maxHeld;
      },
      resolver: {
        resolve: async () => {
          throw new Error('the dispatcher must lease, not resolve');
        },
        acquire: async (tenantRef: string, options?: { purpose?: string }) => {
          if (failing.includes(tenantRef)) throw new Error(`no route for ${tenantRef}`);
          purposes.push(options?.purpose);
          visits.push(tenantRef);
          held += 1;
          maxHeld = Math.max(maxHeld, held);
          let released = false;
          return {
            handle: {
              db: planes[tenantRef],
              coreSchema: 'core_plumbus',
              packageSchemaPrefix: 'pkg_',
              tenantRef,
            },
            release() {
              if (!released) held -= 1;
              released = true;
            },
          };
        },
      },
    };
  }

  it('holds one plane at a time, for background work, and gives each back', async () => {
    const planes = { a: mockDb([makeRow('e-a')]), b: mockDb([makeRow('e-b')]), c: mockDb([]) };
    const tracked = leasingResolver(planes);
    const dispatcher = createOutboxDispatcher({
      db: mockDb([]),
      queue: createInMemoryQueue(),
      resolver: tracked.resolver,
      listTenantRefs: () => ['a', 'b', 'c'],
    });
    expect(await dispatcher.poll()).toBe(2);
    expect(tracked.visits).toEqual(['a', 'b', 'c']);
    expect(tracked.maxHeld).toBe(1);
    expect(tracked.held).toBe(0);
    expect(new Set(tracked.purposes)).toEqual(new Set(['background']));
  });

  it('skips a tenant it cannot resolve and still pumps the others', async () => {
    const planes = { a: mockDb([makeRow('e-a')]), c: mockDb([makeRow('e-c')]) };
    const tracked = leasingResolver(planes, ['b']);
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const dispatcher = createOutboxDispatcher({
      db: mockDb([]),
      queue: createInMemoryQueue(),
      logger,
      resolver: tracked.resolver,
      listTenantRefs: () => ['a', 'b', 'c'],
    });
    expect(await dispatcher.poll()).toBe(2);
    expect(logger.error).toHaveBeenCalledWith(
      'Outbox poll failed for one plane',
      expect.objectContaining({ tenantRef: 'b', error: 'no route for b' }),
    );
    expect(tracked.held).toBe(0);
  });

  it('backs off idle planes up to idlePlaneBackoffMaxMs, keeps busy ones every poll, and wake() resets', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const planes = { busy: mockDb([makeRow('e-busy')]), idle: mockDb([]) };
      const tracked = leasingResolver(planes);
      const dispatcher = createOutboxDispatcher({
        db: mockDb([]),
        queue: createInMemoryQueue(),
        pollIntervalMs: 1000,
        idlePlaneBackoffMaxMs: 4000,
        resolver: tracked.resolver,
        listTenantRefs: () => ['busy', 'idle'],
      });
      const idleVisitsAt: number[] = [];
      for (let at = 0; at <= 12_000; at += 1000) {
        vi.setSystemTime(at);
        const before = tracked.visits.filter((ref) => ref === 'idle').length;
        await dispatcher.poll();
        if (tracked.visits.filter((ref) => ref === 'idle').length > before) idleVisitsAt.push(at);
      }
      // Skipped for 1 s, 2 s, then 4 s (the cap) after each idle visit.
      expect(idleVisitsAt).toEqual([0, 1000, 3000, 7000, 11_000]);
      expect(tracked.visits.filter((ref) => ref === 'busy')).toHaveLength(13);

      dispatcher.wake('idle');
      vi.setSystemTime(12_000);
      await dispatcher.poll();
      expect(tracked.visits.at(-1)).toBe('idle');
    } finally {
      vi.useRealTimers();
    }
  });

  it('visits every plane every poll by default', async () => {
    const planes = { idle: mockDb([]) };
    const tracked = leasingResolver(planes);
    const dispatcher = createOutboxDispatcher({
      db: mockDb([]),
      queue: createInMemoryQueue(),
      resolver: tracked.resolver,
      listTenantRefs: () => ['idle'],
    });
    for (let i = 0; i < 3; i += 1) await dispatcher.poll();
    expect(tracked.visits).toEqual(['idle', 'idle', 'idle']);
  });

  it('refuses a negative idle back-off', () => {
    expect(() =>
      createOutboxDispatcher({
        db: mockDb([]),
        queue: createInMemoryQueue(),
        idlePlaneBackoffMaxMs: -1,
      }),
    ).toThrow('idlePlaneBackoffMaxMs must be a whole number');
  });

  it('caches listTenantRefs while idlePlaneBackoffMaxMs is active and refreshes on wake() or expiry', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      const planes = { idle: mockDb([]) };
      const tracked = leasingResolver(planes);
      const listTenantRefs = vi.fn(() => ['idle']);
      const dispatcher = createOutboxDispatcher({
        db: mockDb([]),
        queue: createInMemoryQueue(),
        pollIntervalMs: 1000,
        idlePlaneBackoffMaxMs: 30_000,
        resolver: tracked.resolver,
        listTenantRefs,
      });

      // Default tenantListCacheMs = min(30_000, 10_000) = 10_000 ms.
      for (let at = 0; at < 10_000; at += 1000) {
        vi.setSystemTime(at);
        await dispatcher.poll();
      }
      expect(listTenantRefs).toHaveBeenCalledTimes(1);

      // Cache expires at 10_000 ms.
      vi.setSystemTime(10_000);
      await dispatcher.poll();
      expect(listTenantRefs).toHaveBeenCalledTimes(2);

      // wake() without args or for an unknown tenant refreshes on the next poll.
      dispatcher.wake();
      vi.setSystemTime(11_000);
      await dispatcher.poll();
      expect(listTenantRefs).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a negative tenantListCacheMs', () => {
    expect(() =>
      createOutboxDispatcher({
        db: mockDb([]),
        queue: createInMemoryQueue(),
        tenantListCacheMs: -1,
      }),
    ).toThrow('tenantListCacheMs must be a whole number');
  });
});
