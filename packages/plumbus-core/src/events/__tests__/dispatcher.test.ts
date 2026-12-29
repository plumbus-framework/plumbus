import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { createOutboxDispatcher } from '../dispatcher.js';
import { createInMemoryQueue } from '../queue.js';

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
    where: vi.fn().mockImplementation(() => {
      updates.push(values);
      if (values.status === 'processing') {
        return {
          returning: vi.fn().mockImplementation(() => Promise.resolve([{ id: 'row-1' }])),
        };
      }
      return Promise.resolve();
    }),
    returning: vi.fn().mockImplementation(() => {
      updates.push(values);
      return {
        where: vi.fn().mockImplementation(() => {
          updates.push(values);
          return Promise.resolve([{ id: 'row-1' }]);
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
    const db = mockDb([]);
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

    expect(logger.error).toHaveBeenCalledWith('Outbox poll failed', {
      error: 'database unavailable',
    });
  });

  it('uses publishMany and single batched DB updates for multi-row batches via db.execute CTE', async () => {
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

    const publishMany = vi.fn().mockResolvedValue(undefined);
    const publish = vi.fn().mockResolvedValue(undefined);
    const queue = {
      publish,
      publishMany,
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn(),
    };
    const audit = {
      record: vi.fn().mockResolvedValue(undefined),
      recordMany: vi.fn().mockResolvedValue(undefined),
    };

    const dispatcher = createOutboxDispatcher({ db, queue, audit });
    const count = await dispatcher.poll();

    expect(count).toBe(5);
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(publishMany).toHaveBeenCalledTimes(1);
    expect(publishMany.mock.calls[0]?.[0]).toHaveLength(5);
    expect(publish).not.toHaveBeenCalled();
    // 1 stale-claim release + 1 batched mark-dispatched update
    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[1]?.values.status).toBe('dispatched');
    expect(updateCalls[1]?.sql).toContain('in (');
    // 1 batched audit call for all 5 attempts + 5 dispatched entries
    expect(audit.recordMany).toHaveBeenCalledTimes(1);
    expect(audit.recordMany.mock.calls[0]?.[0]).toHaveLength(10);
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
            const { params } = new PgDialect().sqlToQuery(condition);
            if (values.status === 'dispatched') {
              dispatchedIds.push(...(params as string[]));
            } else if (values.status === 'retry') {
              retryIds.push(...(params as string[]));
            }
            return Promise.resolve({ rowCount: params.length });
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

    const dispatcher = createOutboxDispatcher({ db, queue, batchSize: 100 });
    const count = await dispatcher.poll();

    expect(count).toBe(99);
    expect(queue.publishMany).toHaveBeenCalledTimes(1);
    expect(queue.publish).toHaveBeenCalledTimes(100);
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
        queue: createInMemoryQueue(),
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
    });

    dispatcher.start();
    await vi.waitFor(() => expect(published).toHaveLength(25));
    dispatcher.stop();

    expect(dispatcher.isRunning).toBe(false);
    expect(db.execute).toHaveBeenCalledTimes(3);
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
});
