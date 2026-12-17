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
