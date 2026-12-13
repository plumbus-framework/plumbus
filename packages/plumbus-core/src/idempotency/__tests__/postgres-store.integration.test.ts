import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import {
  IdempotencyAbortedError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
} from '../../errors/index.js';
import { executeCapability, executeIdempotent } from '../../execution/index.js';
import { createTransactionRunner } from '../../execution/transactional-outbox.js';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import { createTestContext, mockAudit } from '../../testing/index.js';
import type { CapabilityContract } from '../../types/capability.js';
import {
  buildIdempotencyStoreKey,
  createPostgresIdempotencyStore,
  hashIdempotencyPayload,
  idempotencyKeysTable,
  legacyIdempotencyPayloadHash,
  sweepExpiredIdempotencyKeys,
} from '../index.js';

let pg: Awaited<ReturnType<typeof startPostgres>>;

beforeAll(async () => {
  pg = await startPostgres();
  const statements = await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson({ idempotencyKeysTable }),
  );
  for (const statement of statements) await pg.sql.unsafe(statement);
}, 30_000);

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  await pg.sql.unsafe('TRUNCATE plumbus_idempotency_key, audit_records');
});

const principal = { userId: 'ada', tenantId: 't1' };
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const quiet = { warn: vi.fn() };

describe('createPostgresIdempotencyStore', () => {
  it('claims, completes and replays a result', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    expect((await store.claim('k1', 'h', principal)).status).toBe('new');
    await store.complete('k1', { ok: 1 }, { correlationId: 'corr-1' });
    const replay = await store.claim('k1', 'h', principal);
    expect(replay).toMatchObject({
      status: 'replay',
      record: { result: { ok: 1 }, correlationId: 'corr-1', principal },
    });
  });

  it('reports payload conflicts and keeps undefined results distinct from null', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    await store.claim('k2', 'h', principal);
    await store.complete('k2', undefined);
    expect(await store.claim('k2', 'other', principal)).toEqual({
      status: 'conflict',
      reason: 'payload',
    });
    const replay = await store.claim('k2', 'h', principal);
    expect(replay.status === 'replay' && replay.record.result).toBeUndefined();
  });

  it('abort releases the key and rejects waiters with a retryable error', async () => {
    const holder = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const other = createPostgresIdempotencyStore(pg.db, { pollIntervalMs: 10, logger: quiet });
    await holder.claim('k3', 'h', principal);
    const waiting = await other.claim('k3', 'h', principal);
    expect(waiting.status).toBe('in-flight');
    await holder.abort('k3');
    if (waiting.status === 'in-flight') {
      await expect(waiting.wait).rejects.toBeInstanceOf(IdempotencyAbortedError);
    }
    expect((await other.claim('k3', 'h', principal)).status).toBe('new');
  });

  it('another instance waits for the in-flight claim and gets its result', async () => {
    const holder = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const other = createPostgresIdempotencyStore(pg.db, { pollIntervalMs: 10, logger: quiet });
    await holder.claim('k4', 'h', principal);
    const waiting = await other.claim('k4', 'h', principal);
    setTimeout(() => void holder.complete('k4', { done: true }), 50);
    if (waiting.status !== 'in-flight') throw new Error('expected in-flight');
    await expect(waiting.wait).resolves.toMatchObject({ result: { done: true } });
  });

  it('gives up waiting after waitTimeoutMs with a retryable in-progress error', async () => {
    const holder = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const other = createPostgresIdempotencyStore(pg.db, {
      pollIntervalMs: 10,
      waitTimeoutMs: 80,
      logger: quiet,
    });
    await holder.claim('k5', 'h', principal);
    const waiting = await other.claim('k5', 'h', principal);
    if (waiting.status !== 'in-flight') throw new Error('expected in-flight');
    const error = await waiting.wait.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(IdempotencyInProgressError);
    expect((error as IdempotencyInProgressError).metadata?.retryable).toBe(true);
    await holder.abort('k5');
  });

  it('recovers a claim left by a crashed process after its lease expires', async () => {
    // "Crashed" holder: short lease and no heartbeat before the lease runs out.
    const crashed = createPostgresIdempotencyStore(pg.db, {
      leaseMs: 100,
      heartbeatMs: 60_000,
      logger: quiet,
    });
    const survivor = createPostgresIdempotencyStore(pg.db, { pollIntervalMs: 10, logger: quiet });
    await crashed.claim('k6', 'h', principal);
    const before = await survivor.claim('k6', 'h', principal);
    expect(before.status).toBe('in-flight');
    if (before.status === 'in-flight') {
      // The waiter notices the expired lease instead of hanging.
      await expect(before.wait).rejects.toBeInstanceOf(IdempotencyAbortedError);
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect((await survivor.claim('k6', 'h', principal)).status).toBe('new');
    await survivor.complete('k6', { recovered: true });
    // The crashed holder's late completion no longer owns the row.
    await crashed.complete('k6', { stale: true });
    const replay = await survivor.claim('k6', 'h', principal);
    expect(replay.status === 'replay' && replay.record.result).toEqual({ recovered: true });
  });

  it('same-process takeover: the original holder cannot abort or complete the new claim', async () => {
    const logger = { warn: vi.fn() };
    // One instance, short lease, no heartbeat before the lease runs out.
    const store = createPostgresIdempotencyStore(pg.db, {
      leaseMs: 100,
      heartbeatMs: 60_000,
      logger,
    });
    const original = await store.claim('k-same', 'h', principal);
    if (original.status !== 'new') throw new Error('expected new');
    await new Promise((resolve) => setTimeout(resolve, 120));
    const taker = await store.claim('k-same', 'h', principal);
    if (taker.status !== 'new') throw new Error('expected takeover');
    expect(taker.leaseToken).toBeDefined();
    expect(taker.leaseToken).not.toBe(original.leaseToken);

    // The original holder fails late and aborts: the taker's row survives.
    await store.abort('k-same', { leaseToken: original.leaseToken });
    const [afterAbort] = await pg.db
      .select()
      .from(idempotencyKeysTable)
      .where(eq(idempotencyKeysTable.storeKey, 'k-same'));
    expect(afterAbort).toMatchObject({ status: 'in_flight', leaseToken: taker.leaseToken });

    // A late completion by the original holder is a logged no-op.
    await store.complete('k-same', { stale: true }, { leaseToken: original.leaseToken });
    expect(logger.warn).toHaveBeenCalled();

    await store.complete('k-same', { fresh: true }, { leaseToken: taker.leaseToken });
    const replay = await store.claim('k-same', 'h', principal);
    expect(replay.status === 'replay' && replay.record.result).toEqual({ fresh: true });
  });

  it('an expired in-flight claim with a different payload or principal is a conflict, not a takeover', async () => {
    const crashed = createPostgresIdempotencyStore(pg.db, {
      leaseMs: 50,
      heartbeatMs: 60_000,
      logger: quiet,
    });
    const other = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    await crashed.claim('k-mismatch', 'h', principal);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(await other.claim('k-mismatch', 'different', principal)).toEqual({
      status: 'conflict',
      reason: 'payload',
    });
    expect(await other.claim('k-mismatch', 'h', { userId: 'bob', tenantId: 't1' })).toEqual({
      status: 'conflict',
      reason: 'principal',
    });
    const [row] = await pg.db
      .select()
      .from(idempotencyKeysTable)
      .where(eq(idempotencyKeysTable.storeKey, 'k-mismatch'));
    expect(row?.payloadHash).toBe('h');
    // The matching retry still recovers the claim.
    expect((await other.claim('k-mismatch', 'h', principal)).status).toBe('new');
  });

  it('a waiter never replays the result of a different input that took the key over', async () => {
    const holder = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const intruder = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    // Polls slowly, so it misses the holder's short-lived record entirely.
    const slow = createPostgresIdempotencyStore(pg.db, { pollIntervalMs: 300, logger: quiet });
    await holder.claim('k-swap', 'h', principal);
    const waiting = await slow.claim('k-swap', 'h', principal);
    expect(waiting.status).toBe('in-flight');
    // The holder's record expires quickly; another input then takes the key and completes.
    await holder.complete('k-swap', { mine: true }, { ttlMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect((await intruder.claim('k-swap', 'other', principal)).status).toBe('new');
    await intruder.complete('k-swap', { theirs: true });
    if (waiting.status === 'in-flight') {
      await expect(waiting.wait).rejects.toBeInstanceOf(IdempotencyConflictError);
      await expect(waiting.wait).rejects.toMatchObject({ reason: 'payload' });
    }
  });

  it('keeps a long-running claim alive with the heartbeat', async () => {
    const holder = createPostgresIdempotencyStore(pg.db, {
      leaseMs: 120,
      heartbeatMs: 30,
      logger: quiet,
    });
    const other = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    await holder.claim('k7', 'h', principal);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await other.claim('k7', 'h', principal)).status).toBe('in-flight');
    await holder.complete('k7', { ok: true });
  });

  it('does not store results over maxResultBytes and releases the claim', async () => {
    const logger = { warn: vi.fn() };
    const store = createPostgresIdempotencyStore(pg.db, { maxResultBytes: 64, logger });
    await store.claim('k8', 'h', principal);
    await store.complete('k8', { blob: 'x'.repeat(200) });
    expect(logger.warn).toHaveBeenCalledOnce();
    const rows = await pg.db
      .select()
      .from(idempotencyKeysTable)
      .where(eq(idempotencyKeysTable.storeKey, 'k8'));
    expect(rows).toHaveLength(0);
    expect((await store.claim('k8', 'h', principal)).status).toBe('new');
  });

  it('expires records after their TTL and sweeps expired rows', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    await store.claim('old', 'h', principal);
    await store.complete('old', { v: 1 }, { ttlMs: 30 });
    await store.claim('fresh', 'h', principal);
    await store.complete('fresh', { v: 2 }, { ttlMs: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(await sweepExpiredIdempotencyKeys(pg.db)).toBe(1);
    const remaining = await pg.db.select().from(idempotencyKeysTable);
    expect(remaining.map((r: { storeKey: string }) => r.storeKey)).toEqual(['fresh']);

    // An expired row that was not swept yet is replaced on claim.
    await store.claim('old2', 'h', principal);
    await store.complete('old2', { v: 3 }, { ttlMs: 10 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await store.claim('old2', 'other-input', principal)).status).toBe('new');
  });
});

describe('createPostgresIdempotencyStore result encoding', () => {
  it('replays bigint, Date, Map and Set results with their original types', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const result = {
      cents: 9007199254740993n,
      at: new Date('2026-03-04T05:06:07.890Z'),
      byId: new Map([['a', 1n]]),
      tags: new Set(['x']),
      note: undefined,
    };
    expect((await store.claim('typed', 'h', principal)).status).toBe('new');
    await store.complete('typed', result);
    const replay = await store.claim('typed', 'h', principal);
    if (replay.status !== 'replay') throw new Error('expected replay');
    const back = replay.record.result as typeof result;
    expect(typeof back.cents).toBe('bigint');
    expect(back.cents).toBe(9007199254740993n);
    expect(back.at).toBeInstanceOf(Date);
    expect(back.at.getTime()).toBe(result.at.getTime());
    expect(back.byId).toEqual(new Map([['a', 1n]]));
    expect(back.tags).toEqual(new Set(['x']));
    expect(Object.hasOwn(back, 'note')).toBe(true);
  });

  it('a result that cannot be encoded releases the claim, so a retry runs again', async () => {
    const logger = { warn: vi.fn() };
    const store = createPostgresIdempotencyStore(pg.db, { logger });
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    expect((await store.claim('cyclic', 'h', principal)).status).toBe('new');
    await expect(store.complete('cyclic', cyclic)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn.mock.calls[0]?.[0]).toMatch(/cannot be stored/);
    const rows = await pg.db
      .select()
      .from(idempotencyKeysTable)
      .where(eq(idempotencyKeysTable.storeKey, 'cyclic'));
    expect(rows).toHaveLength(0);
    expect((await store.claim('cyclic', 'h', principal)).status).toBe('new');
  });

  it('keeps the heartbeat running until the completed result is written', async () => {
    const events: string[] = [];
    const conn = pg.connect({
      debug: (_connection, query, parameters) => {
        if (/^update "plumbus_idempotency_key"/i.test(query) && parameters.includes('completed')) {
          events.push('write');
        }
      },
    });
    const store = createPostgresIdempotencyStore(conn.db, { heartbeatMs: 60_000, logger: quiet });
    const timers: unknown[] = [];
    const setSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((
      ...args: Parameters<typeof setInterval>
    ) => {
      const timer = realSetInterval(...args);
      timers.push(timer);
      return timer;
    }) as typeof setInterval);
    try {
      expect((await store.claim('beat', 'h', principal)).status).toBe('new');
    } finally {
      setSpy.mockRestore();
    }
    expect(timers).toHaveLength(1);
    const clearSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation(((
      timer: Parameters<typeof clearInterval>[0],
    ) => {
      if (timers.includes(timer)) events.push('stop-heartbeat');
      realClearInterval(timer);
    }) as typeof clearInterval);
    try {
      await store.complete('beat', { ok: 1n });
    } finally {
      clearSpy.mockRestore();
    }
    expect(events).toEqual(['write', 'stop-heartbeat']);
  });

  it('keys of principals whose IDs contain separators stay independent', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const first = { userId: 'acct' };
    const second = { userId: 'acct:east' };
    const keyA = buildIdempotencyStoreKey('billing.charge', first, 'east:order42');
    const keyB = buildIdempotencyStoreKey('billing.charge', second, 'order42');
    expect((await store.claim(keyA, 'h', first)).status).toBe('new');
    await store.complete(keyA, { charged: 'acct' });
    expect((await store.claim(keyB, 'h', second)).status).toBe('new');
    await store.complete(keyB, { charged: 'acct:east' });
    const replayA = await store.claim(keyA, 'h', first);
    const replayB = await store.claim(keyB, 'h', second);
    expect(replayA.status === 'replay' && replayA.record.result).toEqual({ charged: 'acct' });
    expect(replayB.status === 'replay' && replayB.record.result).toEqual({ charged: 'acct:east' });
    const rows = await pg.db.select().from(idempotencyKeysTable);
    expect(rows.map((r: { capability: string }) => r.capability)).toEqual([
      'billing.charge',
      'billing.charge',
    ]);
  });
});

describe('nested keyed calls on a one-connection pool', () => {
  /** A transactional parent that invokes `billing.charge` with an idempotency key. */
  function setup(options: { external: boolean; acquireTimeoutMs?: number }) {
    const pool = pg.connect({ max: 1 });
    const store = createPostgresIdempotencyStore(pool.db, {
      logger: quiet,
      ...(options.acquireTimeoutMs !== undefined
        ? { acquireTimeoutMs: options.acquireTimeoutMs }
        : {}),
    });
    const runs = { count: 0 };
    const charge = defineCapability({
      name: 'charge',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required' },
      input: z.object({ amount: z.number() }),
      output: z.object({ run: z.number() }),
      effects: {
        data: [],
        events: [],
        external: options.external ? ['stripe'] : [],
        ai: false,
      },
      handler: async () => {
        runs.count += 1;
        return { run: runs.count };
      },
    }) as unknown as CapabilityContract;
    const checkout = defineCapability({
      name: 'checkout',
      domain: 'orders',
      kind: 'action',
      // Core 0.9 opens capability transactions lazily; this test models a parent
      // that has already opened its transaction on the 1-connection pool.
      transactional: 'eager',
      access: { roles: ['admin'] },
      input: z.object({ key: z.string() }),
      output: z.object({ run: z.number() }),
      effects: { data: [], events: [], external: [], ai: false, capabilities: ['billing.charge'] },
      handler: async (ctx, input) =>
        (await ctx.capabilities.invoke(
          'billing.charge' as never,
          { amount: 5 },
          { idempotencyKey: input.key },
        )) as { run: number },
    }) as unknown as CapabilityContract;
    const ctx = createTestContext({
      auth: { userId: 'ada', tenantId: 't1', roles: ['admin'] },
      audit: mockAudit(),
      capabilities: [charge, checkout],
      idempotencyStore: store,
    });
    ctx.__runtime = {
      ...ctx.__runtime,
      withTransaction: createTransactionRunner({
        db: pool.db,
        entities: { createDataService: () => ctx.data } as never,
        events: { get: () => undefined } as never,
        getAuth: () => ctx.auth,
        getAudit: () => ctx.audit,
      }),
    };
    const storeKey = buildIdempotencyStoreKey(
      'billing.charge',
      { userId: 'ada', tenantId: 't1' },
      'pool-1',
    );
    return { checkout, ctx, runs, storeKey };
  }

  function within<T>(promise: Promise<T>, ms: number): Promise<T> {
    return Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error(`hung for ${ms}ms`)), ms).unref();
      }),
    ]);
  }

  it('a child sharing the parent transaction claims on its connection and completes', async () => {
    const { checkout, ctx, runs, storeKey } = setup({ external: false });
    const first = await within(executeCapability(checkout, ctx, { key: 'pool-1' }), 5_000);
    expect(first).toMatchObject({ success: true, data: { run: 1 } });
    const [row] = await pg.db
      .select()
      .from(idempotencyKeysTable)
      .where(eq(idempotencyKeysTable.storeKey, storeKey));
    expect(row?.status).toBe('completed');
    // The committed claim and its stored result replay for the next parent.
    const second = await within(executeCapability(checkout, ctx, { key: 'pool-1' }), 5_000);
    expect(second).toMatchObject({ success: true, data: { run: 1 } });
    expect(runs.count).toBe(1);
  });

  it('a child outside the parent transaction fails retryably within acquireTimeoutMs', async () => {
    const { checkout, ctx, runs, storeKey } = setup({ external: true, acquireTimeoutMs: 200 });
    const started = Date.now();
    const result = await within(executeCapability(checkout, ctx, { key: 'pool-1' }), 5_000);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(IdempotencyInProgressError);
      expect(result.error.metadata).toMatchObject({
        retryable: true,
        reason: 'idempotency_store_unavailable',
      });
    }
    expect(runs.count).toBe(0);
    // The queued claim insert lands once the parent releases the connection: an in-flight
    // row nobody holds, which expires with its lease.
    await vi.waitFor(async () => {
      const [row] = await pg.db
        .select()
        .from(idempotencyKeysTable)
        .where(eq(idempotencyKeysTable.storeKey, storeKey));
      expect(row?.status).toBe('in_flight');
    });
  });
});

describe('executeIdempotent with the Postgres store', () => {
  it('the same key twice inside one transactional parent replays without waiting on the store', async () => {
    let runs = 0;
    const cap = defineCapability({
      name: 'charge',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required' },
      input: z.object({ amount: z.number() }),
      output: z.object({ runs: z.number() }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => {
        runs += 1;
        return { runs };
      },
    });
    const store = createPostgresIdempotencyStore(pg.db, { pollIntervalMs: 10, logger: quiet });
    const ctx = createTestContext({
      auth: { userId: 'ada', tenantId: 't1', roles: ['admin'] },
      audit: mockAudit(),
    });
    const postCommit: Array<() => Promise<void>> = [];
    // Shares a parent's transaction scope, as a nested invoke inside a transactional action does.
    ctx.__runtime = {
      ...ctx.__runtime,
      transactionScope: { data: ctx.data, events: ctx.events, deferred: postCommit, rollback: [] },
      deferredPostCommit: postCommit,
      deferredRollback: [],
    };
    const call = (amount: number) =>
      Promise.race([
        executeIdempotent(cap, ctx, { amount }, { key: 'tx-twice', store }),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error('hung')), 2_000).unref();
        }),
      ]);
    const first = await call(1);
    const second = await call(1);
    const other = await call(2);
    expect(first).toMatchObject({ success: true, replayed: false, data: { runs: 1 } });
    expect(second).toMatchObject({ success: true, replayed: true, data: { runs: 1 } });
    expect(other.success === false && other.error.code).toBe('idempotency_conflict');
    expect(runs).toBe(1);
    // Commit stores the result once; afterwards the store itself replays it.
    for (const callback of postCommit) await callback();
    const replay = await store.claim(
      buildIdempotencyStoreKey('billing.charge', { userId: 'ada', tenantId: 't1' }, 'tx-twice'),
      (await pg.db.select().from(idempotencyKeysTable))[0]?.payloadHash ?? '',
      { userId: 'ada', tenantId: 't1' },
    );
    expect(replay.status === 'replay' && replay.record.result).toEqual({ runs: 1 });
  });

  it('runs two concurrent calls from different instances once', async () => {
    let runs = 0;
    const cap = defineCapability({
      name: 'charge',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required' },
      input: z.object({ amount: z.number() }),
      output: z.object({ runs: z.number() }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => {
        runs += 1;
        await new Promise((resolve) => setTimeout(resolve, 80));
        return { runs };
      },
    });
    const ctx = () =>
      createTestContext({
        auth: { userId: 'ada', tenantId: 't1', roles: ['admin'] },
        audit: mockAudit(),
      });
    const instanceA = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const instanceB = createPostgresIdempotencyStore(pg.db, { pollIntervalMs: 10, logger: quiet });
    const [a, b] = await Promise.all([
      executeIdempotent(cap, ctx(), { amount: 1 }, { key: 'pay-1', store: instanceA }),
      executeIdempotent(cap, ctx(), { amount: 1 }, { key: 'pay-1', store: instanceB }),
    ]);
    expect(runs).toBe(1);
    expect(a.success && b.success).toBe(true);
    if (a.success && b.success) {
      expect(a.data).toEqual(b.data);
      expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    }
    const [row] = await pg.db
      .select()
      .from(idempotencyKeysTable)
      .where(
        eq(
          idempotencyKeysTable.storeKey,
          buildIdempotencyStoreKey('billing.charge', { userId: 'ada', tenantId: 't1' }, 'pay-1'),
        ),
      );
    expect(row?.status).toBe('completed');
    expect(row?.capability).toBe('billing.charge');
    expect(row?.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.payloadHash).toBe(hashIdempotencyPayload({ amount: 1 }));
  });

  it('works with a fixed-width char(64) payload_hash column: new, replay, legacy replay, conflict', async () => {
    await pg.sql.unsafe(
      'ALTER TABLE plumbus_idempotency_key ALTER COLUMN payload_hash TYPE char(64)',
    );
    try {
      let runs = 0;
      const cap = defineCapability({
        name: 'charge',
        domain: 'billing',
        kind: 'action',
        access: { roles: ['admin'] },
        idempotency: { mode: 'required' },
        input: z.object({ amount: z.number() }),
        output: z.object({ runs: z.number() }),
        effects: { data: [], events: [], external: [], ai: false },
        handler: async () => {
          runs += 1;
          return { runs };
        },
      });
      const ctx = () =>
        createTestContext({
          auth: { userId: 'ada', tenantId: 't1', roles: ['admin'] },
          audit: mockAudit(),
        });
      const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
      const first = await executeIdempotent(cap, ctx(), { amount: 1 }, { key: 'w', store });
      const again = await executeIdempotent(cap, ctx(), { amount: 1 }, { key: 'w', store });
      expect(first).toMatchObject({ success: true, replayed: false });
      expect(again).toMatchObject({ success: true, replayed: true });

      // A record written by core 0.8.9 or earlier (version 1 hash) still replays.
      const legacyKey = buildIdempotencyStoreKey('billing.charge', principal, 'legacy');
      const claim = await store.claim(legacyKey, legacyIdempotencyPayloadHash({ amount: 2 }), {
        ...principal,
      });
      expect(claim.status).toBe('new');
      await store.complete(
        legacyKey,
        { runs: 99 },
        {
          leaseToken: claim.status === 'new' ? claim.leaseToken : undefined,
        },
      );
      const legacy = await executeIdempotent(cap, ctx(), { amount: 2 }, { key: 'legacy', store });
      expect(legacy).toMatchObject({ success: true, replayed: true, data: { runs: 99 } });
      const conflict = await executeIdempotent(cap, ctx(), { amount: 3 }, { key: 'legacy', store });
      expect(conflict.success === false && conflict.error.code).toBe('idempotency_conflict');
      expect(runs).toBe(1);
    } finally {
      await pg.sql.unsafe('TRUNCATE plumbus_idempotency_key');
      await pg.sql.unsafe(
        'ALTER TABLE plumbus_idempotency_key ALTER COLUMN payload_hash TYPE text',
      );
    }
  });
});
