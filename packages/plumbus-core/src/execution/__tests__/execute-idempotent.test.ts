import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import {
  IdempotencyConfigError,
  IdempotencyConflictError,
  IdempotencyPayloadError,
  PlumbusError,
} from '../../errors/index.js';
import {
  buildIdempotencyStoreKey,
  createInMemoryIdempotencyStore,
  hashIdempotencyPayload,
  type IdempotencyStore,
  legacyIdempotencyPayloadHash,
} from '../../idempotency/index.js';
import { createTestContext, type MockAuditService, mockAudit } from '../../testing/index.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { ExecutionContext, TransactionScope } from '../../types/context.js';
import { executeCapability } from '../capability-executor.js';
import { executeIdempotent } from '../execute-idempotent.js';

const effects = { data: [], events: [], external: [], ai: false };

function makeCharge(
  runs: { count: number },
  handler?: (input: { amount: number }) => Promise<{ id: string; amount: number }>,
) {
  return defineCapability({
    name: 'charge',
    domain: 'billing',
    kind: 'action',
    access: { roles: ['admin'] },
    idempotency: { mode: 'required', ttl: '1h' },
    input: z.object({ amount: z.number() }),
    output: z.object({ id: z.string(), amount: z.number() }),
    effects,
    handler: async (_ctx, input) => {
      runs.count += 1;
      if (handler) return handler(input);
      return { id: `ch_${runs.count}`, amount: input.amount };
    },
  });
}

/** Rejects when `promise` has not settled within `ms` (a hang fails the test instead of timing out). */
function within<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      setTimeout(() => reject(new Error(`did not settle within ${ms}ms`)), ms).unref();
    }),
  ]);
}

function ctxFor(
  audit: MockAuditService = mockAudit(),
  auth: { userId?: string; tenantId?: string; roles?: string[] } = {
    userId: 'ada',
    tenantId: 't1',
    roles: ['admin'],
  },
) {
  return createTestContext({ auth, audit });
}

/**
 * `createExecutionContext` freezes `auth` and its roles. A context a host built itself may still
 * change, so these tests replace `auth` by one over the caller's own, mutable `roles` array.
 */
function withLiveRoles(ctx: ExecutionContext, roles: string[]): ExecutionContext {
  return { ...ctx, auth: { ...ctx.auth, roles } };
}

describe('executeIdempotent', () => {
  it('runs once and replays the stored result with an idempotentReplay audit row', async () => {
    const runs = { count: 0 };
    const cap = makeCharge(runs);
    const audit = mockAudit();
    const store = createInMemoryIdempotencyStore();

    const first = await executeIdempotent(cap, ctxFor(audit), { amount: 5 }, { key: 'k', store });
    const second = await executeIdempotent(cap, ctxFor(audit), { amount: 5 }, { key: 'k', store });

    expect(first).toMatchObject({ success: true, replayed: false, data: { id: 'ch_1' } });
    expect(second).toMatchObject({ success: true, replayed: true, data: { id: 'ch_1' } });
    expect(runs.count).toBe(1);
    const rows = audit.records.filter((r) => r.eventType === 'capability.billing.charge');
    expect(rows).toHaveLength(2);
    expect(rows[1]?.metadata).toMatchObject({
      capability: 'billing.charge',
      outcome: 'success',
      idempotentReplay: true,
      correlationId: rows[0]?.metadata?.correlationId,
    });
    expect(typeof rows[0]?.metadata?.correlationId).toBe('string');
  });

  it('keeps the original correlation ID and records the replay one separately', async () => {
    const runs = { count: 0 };
    const cap = makeCharge(runs);
    const audit = mockAudit();
    const store = createInMemoryIdempotencyStore();
    const withCorrelation = (id: string) => {
      const ctx = ctxFor(audit);
      ctx.__runtime = { ...ctx.__runtime, correlationId: id };
      return ctx;
    };
    await executeIdempotent(cap, withCorrelation('orig'), { amount: 1 }, { key: 'c', store });
    await executeIdempotent(cap, withCorrelation('retry'), { amount: 1 }, { key: 'c', store });
    const replayRow = audit.records.find((r) => r.metadata?.idempotentReplay === true);
    expect(replayRow?.metadata).toMatchObject({
      correlationId: 'orig',
      replayCorrelationId: 'retry',
    });
  });

  it('returns IdempotencyConflictError for the same key with a different input', async () => {
    const runs = { count: 0 };
    const cap = makeCharge(runs);
    const store = createInMemoryIdempotencyStore();
    await executeIdempotent(cap, ctxFor(), { amount: 1 }, { key: 'k', store });
    const result = await executeIdempotent(cap, ctxFor(), { amount: 2 }, { key: 'k', store });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(IdempotencyConflictError);
      expect(result.error.code).toBe('idempotency_conflict');
    }
    expect(runs.count).toBe(1);
  });

  it('scopes keys to the user and tenant', async () => {
    const runs = { count: 0 };
    const cap = makeCharge(runs);
    const store = createInMemoryIdempotencyStore();
    const as = (userId: string, tenantId: string) =>
      ctxFor(mockAudit(), { userId, tenantId, roles: ['admin'] });
    await executeIdempotent(cap, as('ada', 't1'), { amount: 1 }, { key: 'k', store });
    await executeIdempotent(cap, as('bob', 't1'), { amount: 1 }, { key: 'k', store });
    await executeIdempotent(cap, as('ada', 't2'), { amount: 1 }, { key: 'k', store });
    expect(runs.count).toBe(3);
  });

  it('runs concurrent calls once', async () => {
    const runs = { count: 0 };
    const cap = makeCharge(runs, async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { id: 'slow', amount: input.amount };
    });
    const store = createInMemoryIdempotencyStore();
    const results = await Promise.all(
      [1, 2, 3].map(() => executeIdempotent(cap, ctxFor(), { amount: 1 }, { key: 'k', store })),
    );
    expect(runs.count).toBe(1);
    expect(results.filter((r) => r.success && r.replayed)).toHaveLength(2);
  });

  it('does not store failures; a concurrent waiter gets a retryable error, a retry runs again', async () => {
    const runs = { count: 0 };
    let fail = true;
    const cap = makeCharge(runs, async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (fail) throw new PlumbusError('validation', 'card declined');
      return { id: 'ok', amount: input.amount };
    });
    const store = createInMemoryIdempotencyStore();
    const [a, b] = await Promise.all([
      executeIdempotent(cap, ctxFor(), { amount: 1 }, { key: 'k', store }),
      executeIdempotent(cap, ctxFor(), { amount: 1 }, { key: 'k', store }),
    ]);
    const errors = [a, b].map((r) => (r.success ? undefined : r.error));
    expect(errors.map((e) => e?.message).sort()).toEqual([
      'Idempotency claim aborted',
      'card declined',
    ]);
    expect(errors.find((e) => e?.message === 'Idempotency claim aborted')?.metadata).toMatchObject({
      retryable: true,
    });
    expect(runs.count).toBe(1);

    fail = false;
    const retry = await executeIdempotent(cap, ctxFor(), { amount: 1 }, { key: 'k', store });
    expect(retry).toMatchObject({ success: true, replayed: false });
    expect(runs.count).toBe(2);
  });

  it('aborts the claim and rethrows when execution throws', async () => {
    const runs = { count: 0 };
    const cap = makeCharge(runs);
    const store = createInMemoryIdempotencyStore();
    const abort = vi.spyOn(store, 'abort');
    await expect(
      (async () => {
        const { runIdempotent } = await import('../execute-idempotent.js');
        await runIdempotent(cap, ctxFor(), { amount: 1 }, { key: 'k', store }, async () => {
          throw new Error('boom');
        });
      })(),
    ).rejects.toThrow('boom');
    expect(abort).toHaveBeenCalledOnce();
  });

  it('gives back what each new claim holds once it is done, and nothing for a replay or conflict', async () => {
    const runs = { count: 0 };
    const store = createInMemoryIdempotencyStore();
    const release = vi.fn();
    store.release = release;
    const { runIdempotent } = await import('../execute-idempotent.js');
    const ctx = ctxFor();
    const storeKey = (key: string) =>
      buildIdempotencyStoreKey('billing.charge', { userId: 'ada', tenantId: 't1' }, key);

    // A stored result: one release, after the completion, with the caller.
    const complete = vi.spyOn(store, 'complete');
    expect(
      (await executeIdempotent(makeCharge(runs), ctx, { amount: 1 }, { key: 'a', store })).success,
    ).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0]?.[0]).toBe(storeKey('a'));
    expect(release.mock.calls[0]?.[1]).toMatchObject({ auth: ctx.auth });
    expect(complete.mock.invocationCallOrder[0]).toBeLessThan(
      release.mock.invocationCallOrder[0] ?? 0,
    );

    // A replay and a conflict claim nothing new: no release.
    await executeIdempotent(makeCharge(runs), ctx, { amount: 1 }, { key: 'a', store });
    await executeIdempotent(makeCharge(runs), ctx, { amount: 2 }, { key: 'a', store });
    expect(release).toHaveBeenCalledTimes(1);

    // A business failure and a throw: one release each, after the abort.
    const failing = makeCharge(runs, async () => {
      throw new PlumbusError('validation', 'declined');
    });
    expect(
      (await executeIdempotent(failing, ctx, { amount: 1 }, { key: 'b', store })).success,
    ).toBe(false);
    await expect(
      runIdempotent(makeCharge(runs), ctx, { amount: 1 }, { key: 'c', store }, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(release.mock.calls.map((call) => call[0])).toEqual([
      storeKey('a'),
      storeKey('b'),
      storeKey('c'),
    ]);
  });

  it('a release that throws does not replace the call outcome', async () => {
    const store = createInMemoryIdempotencyStore();
    store.release = () => {
      throw new Error('lease gone');
    };
    const result = await executeIdempotent(cap0(), ctxFor(), { amount: 1 }, { key: 'k', store });
    expect(result).toMatchObject({ success: true, replayed: false });
  });

  it('never claims for invalid input or a denied caller, and never replays to a denied caller', async () => {
    const runs = { count: 0 };
    const cap = makeCharge(runs);
    const store = createInMemoryIdempotencyStore();
    const claim = vi.spyOn(store, 'claim');

    const invalid = await executeIdempotent(cap, ctxFor(), { amount: 'x' }, { key: 'k', store });
    expect(invalid.success === false && invalid.error.code).toBe('validation');

    await executeIdempotent(cap, ctxFor(), { amount: 1 }, { key: 'k', store });
    expect(claim).toHaveBeenCalledOnce();

    const denied = await executeIdempotent(
      cap,
      ctxFor(mockAudit(), { userId: 'ada', tenantId: 't1', roles: [] }),
      { amount: 1 },
      { key: 'k', store },
    );
    expect(denied.success === false && denied.error.code).toBe('forbidden');
    expect(claim).toHaveBeenCalledOnce();
  });

  it('refuses keys from anonymous callers', async () => {
    const runs = { count: 0 };
    const cap = defineCapability({
      ...makeCharge(runs),
      access: { public: true },
    });
    const anonymous = ctxFor();
    anonymous.auth = { userId: undefined, roles: [], scopes: [], provider: 'anonymous' };
    const result = await executeIdempotent(
      cap,
      anonymous,
      { amount: 1 },
      { key: 'k', store: createInMemoryIdempotencyStore() },
    );
    expect(result.success === false && result.error.code).toBe('unauthorized');
    expect(runs.count).toBe(0);
  });

  it('ignores the key of an anonymous caller when the policy is optional', async () => {
    const runs = { count: 0 };
    const cap = defineCapability({
      ...makeCharge(runs),
      access: { public: true },
      idempotency: { mode: 'optional' },
    });
    const anonymous = ctxFor();
    anonymous.auth = { userId: undefined, roles: [], scopes: [], provider: 'anonymous' };
    const store = createInMemoryIdempotencyStore();
    const claim = vi.spyOn(store, 'claim');
    const first = await executeIdempotent(cap, anonymous, { amount: 1 }, { key: 'k', store });
    const second = await executeIdempotent(cap, anonymous, { amount: 1 }, { key: 'k', store });
    expect(first).toMatchObject({ success: true, replayed: false, data: { id: 'ch_1' } });
    expect(second).toMatchObject({ success: true, replayed: false, data: { id: 'ch_2' } });
    expect(claim).not.toHaveBeenCalled();
  });

  it('rejects empty and over-long keys', async () => {
    const cap = makeCharge({ count: 0 });
    const store = createInMemoryIdempotencyStore();
    for (const key of ['', 'x'.repeat(256)]) {
      const result = await executeIdempotent(cap, ctxFor(), { amount: 1 }, { key, store });
      expect(result.success === false && result.error.code).toBe('validation');
    }
  });

  it('passes the capability policy TTL (or the explicit ttlMs) to the store', async () => {
    const cap = makeCharge({ count: 0 });
    const store = createInMemoryIdempotencyStore();
    const complete = vi.spyOn(store, 'complete');
    await executeIdempotent(cap, ctxFor(), { amount: 1 }, { key: 'a', store });
    await executeIdempotent(cap, ctxFor(), { amount: 1 }, { key: 'b', store, ttlMs: 5_000 });
    expect(complete.mock.calls[0]?.[2]).toMatchObject({ ttlMs: 3_600_000 });
    expect(complete.mock.calls[1]?.[2]).toMatchObject({ ttlMs: 5_000 });
  });
});

describe('executeIdempotent hashInput', () => {
  it('hashes one parse of hashInput while the capability runs with input', async () => {
    const seen: number[] = [];
    const cap = defineCapability({
      name: 'bump',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      input: z.object({ n: z.number().transform((n) => n + 1) }),
      output: z.object({ n: z.number() }),
      effects,
      handler: async (_ctx, input) => {
        seen.push(input.n);
        return { n: input.n };
      },
    });
    const store = createInMemoryIdempotencyStore();
    // A transport that parsed already passes parsed input plus what it received.
    const viaParsed = await executeIdempotent(
      cap,
      ctxFor(),
      { n: 2 },
      { key: 'h', store, hashInput: { n: 1 } },
    );
    // Another transport passes what it received.
    const viaRaw = await executeIdempotent(cap, ctxFor(), { n: 1 }, { key: 'h', store });
    expect(viaParsed).toMatchObject({ success: true, replayed: false, data: { n: 3 } });
    expect(viaRaw).toMatchObject({ success: true, replayed: true, data: { n: 3 } });
    expect(seen).toEqual([3]);
  });
});

describe('executeIdempotent inside a shared transaction scope', () => {
  it('claims through the scope transaction and flags the release on rollback', async () => {
    const store = createInMemoryIdempotencyStore();
    const claim = vi.spyOn(store, 'claim');
    const abort = vi.spyOn(store, 'abort');
    const tx = { marker: 'tx' };
    const ctx = ctxFor();
    const rollback: Array<() => Promise<void>> = [];
    const deferred: Array<() => Promise<void>> = [];
    ctx.__runtime = {
      ...ctx.__runtime,
      transactionScope: { data: ctx.data, events: ctx.events, db: tx as never, deferred, rollback },
      deferredPostCommit: deferred,
      deferredRollback: rollback,
    };
    const result = await executeIdempotent(cap0(), ctx, { amount: 1 }, { key: 'k', store });
    expect(result.success).toBe(true);
    expect(claim.mock.calls[0]?.[3]).toMatchObject({ transaction: tx });
    for (const callback of rollback) await callback();
    expect(abort).toHaveBeenCalledOnce();
    expect(abort.mock.calls[0]?.[1]).toMatchObject({ transactionRolledBack: true });
    // The in-memory store ignores the transaction and still releases the claim.
    const again = await executeIdempotent(cap0(), ctx, { amount: 1 }, { key: 'k', store });
    expect(again).toMatchObject({ success: true, replayed: false });
  });

  it('keeps renewing the claim of a call stored on commit until the parent transaction ends', async () => {
    vi.useFakeTimers();
    try {
      const store = createInMemoryIdempotencyStore();
      const renewLease = vi.fn().mockResolvedValue(true);
      Object.assign(store, { renewLease, heartbeatIntervalMs: 100 });
      const ctx = ctxFor();
      const rollback: Array<() => Promise<void>> = [];
      const deferred: Array<() => Promise<void>> = [];
      ctx.__runtime = {
        ...ctx.__runtime,
        transactionScope: { data: ctx.data, events: ctx.events, deferred, rollback },
        deferredPostCommit: deferred,
        deferredRollback: rollback,
      };
      const result = await executeIdempotent(cap0(), ctx, { amount: 1 }, { key: 'k', store });
      expect(result.success).toBe(true);
      // The call returned; its parent has not committed yet: the lease is still renewed.
      await vi.advanceTimersByTimeAsync(350);
      expect(renewLease).toHaveBeenCalledTimes(3);
      for (const callback of deferred) await callback();
      await vi.advanceTimersByTimeAsync(500);
      expect(renewLease).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failing abort does not replace the call outcome', async () => {
    const store = createInMemoryIdempotencyStore();
    vi.spyOn(store, 'abort').mockRejectedValue(new Error('store down'));
    const cap = makeCharge({ count: 0 }, async () => {
      throw new PlumbusError('validation', 'declined');
    });
    const result = await executeIdempotent(cap, ctxFor(), { amount: 1 }, { key: 'k', store });
    expect(result.success === false && result.error.message).toBe('declined');
  });
});

function cap0() {
  return makeCharge({ count: 0 });
}

describe('ctx.capabilities.invoke with idempotencyKey', () => {
  function setup(
    options: {
      store?: IdempotencyStore;
      withTransaction?: boolean;
      external?: boolean;
      anonymous?: boolean;
      mode?: 'required' | 'optional';
    } = {},
  ) {
    const runs = { count: 0 };
    const base = makeCharge(runs);
    const charge = defineCapability({
      ...base,
      ...(options.external ? { effects: { ...effects, external: ['stripe'] } } : {}),
      ...(options.anonymous ? { access: { public: true } } : {}),
      ...(options.mode ? { idempotency: { mode: options.mode } } : {}),
    }) as unknown as CapabilityContract;
    const checkout = defineCapability({
      name: 'checkout',
      domain: 'orders',
      kind: 'action',
      access: options.anonymous ? { public: true } : { roles: ['admin'] },
      input: z.object({
        key: z.string().optional(),
        fail: z.boolean().optional(),
        // Charge again with the same key: sequentially, concurrently, or with another amount.
        repeat: z.enum(['sequential', 'parallel', 'otherAmount']).optional(),
      }),
      output: z.object({ id: z.string(), ids: z.array(z.string()).optional() }),
      effects: { ...effects, capabilities: ['billing.charge'] },
      handler: async (ctx, input) => {
        const charge = (amount: number) =>
          ctx.capabilities.invoke(
            'billing.charge' as never,
            { amount },
            input.key !== undefined ? { idempotencyKey: input.key } : undefined,
          ) as Promise<{ id: string }>;
        if (input.repeat === 'parallel') {
          const [a, b] = await Promise.all([charge(9), charge(9)]);
          return { id: a.id, ids: [a.id, b.id] };
        }
        const result = await charge(9);
        if (input.repeat === 'sequential') {
          const again = await charge(9);
          return { id: result.id, ids: [result.id, again.id] };
        }
        if (input.repeat === 'otherAmount') await charge(10);
        if (input.fail) throw new PlumbusError('validation', 'parent failed');
        return { id: result.id };
      },
    }) as unknown as CapabilityContract;
    const ctx = createTestContext({
      auth: { userId: 'ada', tenantId: 't1', roles: ['admin'] },
      capabilities: [charge, checkout],
      ...(options.store ? { idempotencyStore: options.store } : {}),
    });
    if (options.anonymous) {
      ctx.auth = { userId: undefined, roles: [], scopes: [], provider: 'anonymous' };
    }
    if (options.withTransaction) {
      ctx.__runtime = {
        ...ctx.__runtime,
        withTransaction: async <T>(fn: (scope: TransactionScope) => Promise<T>) => {
          const deferred: Array<() => Promise<void>> = [];
          const rollback: Array<() => Promise<void>> = [];
          const scope: TransactionScope = {
            data: ctx.data,
            events: ctx.events,
            deferred,
            rollback,
          };
          try {
            const result = await fn(scope);
            for (const cb of deferred) await cb();
            return result;
          } catch (err) {
            for (const cb of rollback) await cb();
            throw err;
          }
        },
      };
    }
    return { runs, checkout, ctx };
  }

  it('runs the nested capability once per key using the store from the context', async () => {
    const store = createInMemoryIdempotencyStore();
    const { runs, checkout, ctx } = setup({ store });
    const a = await executeCapability(checkout, ctx, { key: 'nested' });
    const b = await executeCapability(checkout, ctx, { key: 'nested' });
    expect(a).toEqual(b);
    expect(runs.count).toBe(1);
    await executeCapability(checkout, ctx, {});
    expect(runs.count).toBe(2);
  });

  it('throws IdempotencyConfigError when a key is passed without a configured store', async () => {
    const { runs, checkout, ctx } = setup();
    const result = await executeCapability(checkout, ctx, { key: 'k' });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toBeInstanceOf(IdempotencyConfigError);
      expect(result.error.message).toContain('idempotency store');
    }
    expect(runs.count).toBe(0);
  });

  it('inside a transactional parent, stores the result only after commit and releases it on rollback', async () => {
    const store = createInMemoryIdempotencyStore();
    const complete = vi.spyOn(store, 'complete');
    const abort = vi.spyOn(store, 'abort');
    const { runs, checkout, ctx } = setup({ store, withTransaction: true });

    const failed = await executeCapability(checkout, ctx, { key: 'tx', fail: true });
    expect(failed.success).toBe(false);
    expect(complete).not.toHaveBeenCalled();
    expect(abort).toHaveBeenCalledOnce();

    // The rolled-back nested result was not stored, so the key runs again.
    const ok = await executeCapability(checkout, ctx, { key: 'tx' });
    expect(ok.success).toBe(true);
    expect(complete).toHaveBeenCalledOnce();
    expect(runs.count).toBe(2);
  });

  it('inside a transactional parent, gives the claim back only when the transaction ends', async () => {
    const store = createInMemoryIdempotencyStore();
    const complete = vi.spyOn(store, 'complete');
    const abort = vi.spyOn(store, 'abort');
    const release = vi.fn();
    store.release = release;
    const { checkout, ctx } = setup({ store, withTransaction: true });

    // Rolled back: released once, after the abort the rollback wrote.
    expect((await executeCapability(checkout, ctx, { key: 'tx', fail: true })).success).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(abort.mock.invocationCallOrder[0]).toBeLessThan(
      release.mock.invocationCallOrder[0] ?? 0,
    );

    // Committed: released once, after the completion written on commit.
    expect((await executeCapability(checkout, ctx, { key: 'tx' })).success).toBe(true);
    expect(release).toHaveBeenCalledTimes(2);
    expect(complete.mock.invocationCallOrder[0]).toBeLessThan(
      release.mock.invocationCallOrder[1] ?? 0,
    );
  });

  it('the same key twice in one transactional parent replays the pending result instead of hanging', async () => {
    const store = createInMemoryIdempotencyStore();
    const claim = vi.spyOn(store, 'claim');
    const complete = vi.spyOn(store, 'complete');
    const { runs, checkout, ctx } = setup({ store, withTransaction: true });

    const sequential = await within(
      executeCapability(checkout, ctx, { key: 'twice', repeat: 'sequential' }),
    );
    expect(sequential).toMatchObject({ success: true, data: { ids: ['ch_1', 'ch_1'] } });
    expect(runs.count).toBe(1);
    // The repeat was answered without touching the store; the result is stored once on commit.
    expect(claim).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();

    // After commit the store answers: a later transaction replays without running again.
    const later = await within(executeCapability(checkout, ctx, { key: 'twice' }));
    expect(later).toMatchObject({ success: true, data: { id: 'ch_1' } });
    expect(runs.count).toBe(1);
  });

  it('the same key twice concurrently in one transactional parent runs once', async () => {
    const store = createInMemoryIdempotencyStore();
    const { runs, checkout, ctx } = setup({ store, withTransaction: true });
    const result = await within(
      executeCapability(checkout, ctx, { key: 'both', repeat: 'parallel' }),
    );
    expect(result).toMatchObject({ success: true, data: { ids: ['ch_1', 'ch_1'] } });
    expect(runs.count).toBe(1);
  });

  it('the same key with another input in one transactional parent is an idempotency_conflict', async () => {
    const store = createInMemoryIdempotencyStore();
    const claim = vi.spyOn(store, 'claim');
    const abort = vi.spyOn(store, 'abort');
    const { runs, checkout, ctx } = setup({ store, withTransaction: true });
    const result = await within(
      executeCapability(checkout, ctx, { key: 'clash', repeat: 'otherAmount' }),
    );
    expect(result.success === false && result.error.code).toBe('idempotency_conflict');
    expect(runs.count).toBe(1);
    expect(claim).toHaveBeenCalledOnce();
    // The parent failed, so the first charge's claim was released on rollback: the key runs again.
    expect(abort).toHaveBeenCalledOnce();
    const retry = await within(executeCapability(checkout, ctx, { key: 'clash' }));
    expect(retry.success).toBe(true);
    expect(runs.count).toBe(2);
  });

  it('an anonymous parent invoking with a key runs normally when the policy is optional', async () => {
    const store = createInMemoryIdempotencyStore();
    const claim = vi.spyOn(store, 'claim');
    const { runs, checkout, ctx } = setup({ store, anonymous: true, mode: 'optional' });
    const a = await executeCapability(checkout, ctx, { key: 'anon' });
    const b = await executeCapability(checkout, ctx, { key: 'anon' });
    expect(a).toMatchObject({ success: true, data: { id: 'ch_1' } });
    expect(b).toMatchObject({ success: true, data: { id: 'ch_2' } });
    expect(runs.count).toBe(2);
    expect(claim).not.toHaveBeenCalled();
  });

  it('an anonymous parent invoking with a key is refused when the policy is required', async () => {
    const store = createInMemoryIdempotencyStore();
    const { runs, checkout, ctx } = setup({ store, anonymous: true });
    const result = await executeCapability(checkout, ctx, { key: 'anon' });
    expect(result.success === false && result.error.code).toBe('unauthorized');
    expect(runs.count).toBe(0);
  });

  it('an external-effects child outside the parent transaction keeps its stored result when the parent rolls back', async () => {
    const store = createInMemoryIdempotencyStore();
    const abort = vi.spyOn(store, 'abort');
    const { runs, checkout, ctx } = setup({ store, withTransaction: true, external: true });

    const failed = await executeCapability(checkout, ctx, { key: 'ext', fail: true });
    expect(failed.success).toBe(false);
    expect(runs.count).toBe(1);
    // The charge reached the outside world; the parent rollback must not release its key.
    expect(abort).not.toHaveBeenCalled();

    // Retrying the parent with the same key replays the charge instead of running it again.
    const retry = await executeCapability(checkout, ctx, { key: 'ext' });
    expect(retry).toMatchObject({ success: true, data: { id: 'ch_1' } });
    expect(runs.count).toBe(1);
  });
});

describe('payload hashing of non-JSON values', () => {
  function makeSchedule(runs: { count: number }) {
    return defineCapability({
      name: 'schedule',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      input: z.object({ at: z.date(), cents: z.bigint().optional() }),
      output: z.object({ run: z.number() }),
      effects,
      handler: async () => {
        runs.count += 1;
        return { run: runs.count };
      },
    });
  }

  it('different dates under the same key conflict; the same date replays', async () => {
    const runs = { count: 0 };
    const cap = makeSchedule(runs);
    const store = createInMemoryIdempotencyStore();
    const first = await executeIdempotent(
      cap,
      ctxFor(),
      { at: new Date('2026-01-01T00:00:00Z') },
      { key: 'd', store },
    );
    expect(first).toMatchObject({ success: true, replayed: false });
    const same = await executeIdempotent(
      cap,
      ctxFor(),
      { at: new Date('2026-01-01T00:00:00Z') },
      { key: 'd', store },
    );
    expect(same).toMatchObject({ success: true, replayed: true });
    const other = await executeIdempotent(
      cap,
      ctxFor(),
      { at: new Date('2026-06-01T00:00:00Z') },
      { key: 'd', store },
    );
    expect(other.success === false && other.error).toBeInstanceOf(IdempotencyConflictError);
    expect(runs.count).toBe(1);
  });

  it('accepts bigint inputs and tells different values apart', async () => {
    const runs = { count: 0 };
    const cap = makeSchedule(runs);
    const store = createInMemoryIdempotencyStore();
    const at = new Date('2026-01-01T00:00:00Z');
    const first = await executeIdempotent(cap, ctxFor(), { at, cents: 10n }, { key: 'b', store });
    expect(first).toMatchObject({ success: true, replayed: false });
    const replay = await executeIdempotent(cap, ctxFor(), { at, cents: 10n }, { key: 'b', store });
    expect(replay).toMatchObject({ success: true, replayed: true });
    const conflict = await executeIdempotent(
      cap,
      ctxFor(),
      { at, cents: 11n },
      { key: 'b', store },
    );
    expect(conflict.success === false && conflict.error.code).toBe('idempotency_conflict');
    expect(runs.count).toBe(1);
  });

  it('returns a validation failure instead of throwing when the input cannot be hashed', async () => {
    const runs = { count: 0 };
    const cap = defineCapability({
      name: 'loop',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      input: z.custom<Record<string, unknown>>((value) => typeof value === 'object'),
      output: z.object({ ok: z.boolean() }),
      effects,
      handler: async () => {
        runs.count += 1;
        return { ok: true };
      },
    });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const store = createInMemoryIdempotencyStore();
    const claim = vi.spyOn(store, 'claim');
    const result = await executeIdempotent(cap, ctxFor(), cyclic, { key: 'c', store });
    expect(result.success === false && result.error.code).toBe('validation');
    expect(result.success === false && result.error).toBeInstanceOf(IdempotencyPayloadError);
    expect(result.success === false && result.error.metadata).toMatchObject({
      reason: 'circular',
      capability: 'billing.loop',
    });
    expect(claim).not.toHaveBeenCalled();
    expect(runs.count).toBe(0);
  });
});

describe('payload hashing after schema transforms', () => {
  function makeCap<S extends z.ZodTypeAny>(name: string, input: S, runs: { count: number }) {
    return defineCapability({
      name,
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      input,
      output: z.object({ run: z.number() }),
      effects,
      handler: async () => {
        runs.count += 1;
        return { run: runs.count };
      },
    });
  }

  it('an explicit undefined key and an absent key do not share a stored result', async () => {
    const runs = { count: 0 };
    const cap = makeCap('note', z.object({ note: z.string().optional() }), runs);
    const store = createInMemoryIdempotencyStore();
    const first = await executeIdempotent(cap, ctxFor(), {}, { key: 'n', store });
    expect(first).toMatchObject({ success: true, replayed: false });
    const other = await executeIdempotent(cap, ctxFor(), { note: undefined }, { key: 'n', store });
    expect(other.success === false && other.error).toBeInstanceOf(IdempotencyConflictError);
    expect(other.success === false && other.error.metadata).toMatchObject({ reason: 'payload' });
    const same = await executeIdempotent(cap, ctxFor(), {}, { key: 'n', store });
    expect(same).toMatchObject({ success: true, replayed: true });
    expect(runs.count).toBe(1);
  });

  it('a transform producing undefined does not collide with null (same principal conflicts)', async () => {
    const runs = { count: 0 };
    const input = z.object({
      tags: z.array(
        z
          .string()
          .transform((v) => (v === '' ? undefined : v))
          .nullable(),
      ),
    });
    const cap = makeCap('tags', input, runs);
    const store = createInMemoryIdempotencyStore();
    const first = await executeIdempotent(cap, ctxFor(), { tags: [null] }, { key: 't', store });
    expect(first).toMatchObject({ success: true, replayed: false });
    const collide = await executeIdempotent(cap, ctxFor(), { tags: [''] }, { key: 't', store });
    expect(collide.success === false && collide.error.code).toBe('idempotency_conflict');
    expect(runs.count).toBe(1);

    // Another user or tenant with the same key and the transformed input runs independently.
    const otherUser = await executeIdempotent(
      cap,
      ctxFor(mockAudit(), { userId: 'bob', tenantId: 't1', roles: ['admin'] }),
      { tags: [''] },
      { key: 't', store },
    );
    expect(otherUser).toMatchObject({ success: true, replayed: false });
    const otherTenant = await executeIdempotent(
      cap,
      ctxFor(mockAudit(), { userId: 'ada', tenantId: 't2', roles: ['admin'] }),
      { tags: [''] },
      { key: 't', store },
    );
    expect(otherTenant).toMatchObject({ success: true, replayed: false });
    expect(runs.count).toBe(3);
  });

  it('a transform producing a function is hashed (as in 0.8.9), never refused', async () => {
    const runs = { count: 0 };
    const input = z.object({ op: z.string().transform((v) => () => v) });
    const cap = makeCap('fn', input, runs);
    const store = createInMemoryIdempotencyStore();
    const first = await executeIdempotent(cap, ctxFor(), { op: 'x' }, { key: 'f', store });
    expect(first).toMatchObject({ success: true, replayed: false });
    const again = await executeIdempotent(cap, ctxFor(), { op: 'x' }, { key: 'f', store });
    expect(again).toMatchObject({ success: true, replayed: true });
    expect(runs.count).toBe(1);
  });

  it('a transform producing a toJSON class instance replays and conflicts by its toJSON value', async () => {
    const runs = { count: 0 };
    class Money {
      constructor(readonly cents: number) {}
      toJSON() {
        return { cents: this.cents };
      }
    }
    const cap = makeCap('money', z.object({ c: z.number().transform((n) => new Money(n)) }), runs);
    const store = createInMemoryIdempotencyStore();
    const first = await executeIdempotent(cap, ctxFor(), { c: 1 }, { key: 'm', store });
    expect(first).toMatchObject({ success: true, replayed: false });
    const again = await executeIdempotent(cap, ctxFor(), { c: 1 }, { key: 'm', store });
    expect(again).toMatchObject({ success: true, replayed: true });
    const other = await executeIdempotent(cap, ctxFor(), { c: 2 }, { key: 'm', store });
    expect(other.success === false && other.error.code).toBe('idempotency_conflict');
    expect(runs.count).toBe(1);
  });

  it('Uint8Array and URL inputs (z.instanceof) are hashed instead of rejected', async () => {
    const runs = { count: 0 };
    const input = z.object({ file: z.instanceof(Uint8Array), callback: z.instanceof(URL) });
    const cap = makeCap('upload', input, runs);
    const store = createInMemoryIdempotencyStore();
    const call = (bytes: number[], url: string) =>
      executeIdempotent(
        cap,
        ctxFor(),
        { file: new Uint8Array(bytes), callback: new URL(url) },
        { key: 'u', store },
      );
    expect(await call([1, 2], 'https://a.example/')).toMatchObject({
      success: true,
      replayed: false,
    });
    expect(await call([1, 2], 'https://a.example/')).toMatchObject({
      success: true,
      replayed: true,
    });
    const otherBytes = await call([1, 3], 'https://a.example/');
    expect(otherBytes.success === false && otherBytes.error.code).toBe('idempotency_conflict');
    const otherUrl = await call([1, 2], 'https://b.example/');
    expect(otherUrl.success === false && otherUrl.error.code).toBe('idempotency_conflict');
    expect(runs.count).toBe(1);
  });

  it('a transform producing a class instance without toJSON is hashed, never refused', async () => {
    const runs = { count: 0 };
    class Money {
      constructor(readonly cents: number) {}
    }
    const cap = makeCap('money2', z.object({ c: z.number().transform((n) => new Money(n)) }), runs);
    const store = createInMemoryIdempotencyStore();
    const first = await executeIdempotent(cap, ctxFor(), { c: 1 }, { key: 'm', store });
    expect(first).toMatchObject({ success: true, replayed: false });
    const again = await executeIdempotent(cap, ctxFor(), { c: 1 }, { key: 'm', store });
    expect(again).toMatchObject({ success: true, replayed: true });
    const other = await executeIdempotent(cap, ctxFor(), { c: 2 }, { key: 'm', store });
    expect(other.success === false && other.error.code).toBe('idempotency_conflict');
    expect(runs.count).toBe(1);
  });
});

describe('records stored with the version 1 payload hash (core 0.8.9 and earlier)', () => {
  const principal = { userId: 'ada', tenantId: 't1' };
  const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

  async function seedCompleted(
    store: IdempotencyStore,
    capability: string,
    key: string,
    hash: string,
    result: unknown,
  ): Promise<void> {
    const storeKey = buildIdempotencyStoreKey(capability, principal, key);
    const claim = await store.claim(storeKey, hash, principal);
    expect(claim.status).toBe('new');
    await store.complete(storeKey, result, {
      leaseToken: claim.status === 'new' ? claim.leaseToken : undefined,
    });
  }

  it('a completed pre-upgrade record replays its result: no 409, no re-run', async () => {
    const runs = { count: 0 };
    const cap = makeCharge(runs);
    const store = createInMemoryIdempotencyStore();
    await seedCompleted(store, 'billing.charge', 'legacy', sha('{"amount":5}'), {
      id: 'ch_legacy',
      amount: 5,
    });
    const ctx = ctxFor();
    const warn = vi.spyOn(ctx.logger, 'warn');
    const result = await executeIdempotent(cap, ctx, { amount: 5 }, { key: 'legacy', store });
    expect(result).toMatchObject({ success: true, replayed: true, data: { id: 'ch_legacy' } });
    expect(runs.count).toBe(0);
    // Logged once per store, not per call.
    await executeIdempotent(cap, ctx, { amount: 5 }, { key: 'legacy', store });
    expect(warn.mock.calls.filter(([m]) => String(m).includes('version 1'))).toHaveLength(1);
  });

  it('a pre-upgrade record of another input is still a conflict', async () => {
    const runs = { count: 0 };
    const cap = makeCharge(runs);
    const store = createInMemoryIdempotencyStore();
    await seedCompleted(store, 'billing.charge', 'legacy', sha('{"amount":5}'), {
      id: 'ch_legacy',
      amount: 5,
    });
    const result = await executeIdempotent(cap, ctxFor(), { amount: 6 }, { key: 'legacy', store });
    expect(result.success === false && result.error.code).toBe('idempotency_conflict');
    expect(runs.count).toBe(0);
  });

  it('a version 2 record never matches through the version 1 fallback (attack path)', async () => {
    // `{}` and `{ note: undefined }` share a version 1 hash. A record written by an upgraded
    // instance carries the version 2 hash, so the version 1 retry can never equal it.
    const runs = { count: 0 };
    const cap = defineCapability({
      name: 'note',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      input: z.object({ note: z.string().optional() }),
      output: z.object({ run: z.number() }),
      effects,
      handler: async () => {
        runs.count += 1;
        return { run: runs.count };
      },
    });
    const store = createInMemoryIdempotencyStore();
    const claim = vi.spyOn(store, 'claim');
    expect(await executeIdempotent(cap, ctxFor(), {}, { key: 'n', store })).toMatchObject({
      success: true,
      replayed: false,
    });
    const other = await executeIdempotent(cap, ctxFor(), { note: undefined }, { key: 'n', store });
    expect(other.success === false && other.error.code).toBe('idempotency_conflict');
    expect(runs.count).toBe(1);
    // The fallback did run, with the bare-hex version 1 hash, and still conflicted.
    expect(claim.mock.calls.at(-1)?.[1]).toBe(sha('{}'));
  });

  it('documented residual: inputs merged by version 1 still match a pre-upgrade record until it expires', async () => {
    const runs = { count: 0 };
    const cap = defineCapability({
      name: 'note',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      input: z.object({ note: z.string().optional() }),
      output: z.object({ run: z.number() }),
      effects,
      handler: async () => {
        runs.count += 1;
        return { run: runs.count };
      },
    });
    const store = createInMemoryIdempotencyStore();
    await seedCompleted(store, 'billing.note', 'n', sha('{}'), { run: 0 });
    const result = await executeIdempotent(cap, ctxFor(), { note: undefined }, { key: 'n', store });
    expect(result).toMatchObject({ success: true, replayed: true });
    expect(runs.count).toBe(0);
  });

  it('a crashed pre-upgrade claim is taken over with the version 1 hash and completed', async () => {
    // A store that, like the Postgres store, hands an expired version 1 in-flight claim to a
    // caller presenting the same (version 1) hash, and conflicts for any other hash.
    const legacyHash = sha('{"amount":5}');
    const completed: unknown[] = [];
    const store: IdempotencyStore = {
      claim: vi.fn(async (_key: string, hash: string) =>
        hash === legacyHash
          ? { status: 'new' as const, leaseToken: 'lease-2' }
          : { status: 'conflict' as const, reason: 'payload' as const },
      ),
      complete: vi.fn(async (_key: string, result: unknown, options?: { leaseToken?: string }) => {
        completed.push({ result, leaseToken: options?.leaseToken });
      }),
      abort: vi.fn(async () => {}),
    };
    const runs = { count: 0 };
    const result = await executeIdempotent(
      makeCharge(runs),
      ctxFor(),
      { amount: 5 },
      {
        key: 'crashed',
        store,
      },
    );
    expect(result).toMatchObject({ success: true, replayed: false });
    expect(runs.count).toBe(1);
    expect(completed).toEqual([{ result: { id: 'ch_1', amount: 5 }, leaseToken: 'lease-2' }]);
  });

  it('a principal conflict is never retried with the other hash', async () => {
    const claim = vi.fn(async () => ({
      status: 'conflict' as const,
      reason: 'principal' as const,
    }));
    const store: IdempotencyStore = { claim, complete: vi.fn(), abort: vi.fn() };
    const result = await executeIdempotent(
      makeCharge({ count: 0 }),
      ctxFor(),
      { amount: 5 },
      {
        key: 'p',
        store,
      },
    );
    expect(result.success === false && result.error.code).toBe('idempotency_conflict');
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it('a custom store with a fixed-width 64-hex payload-hash column handles new, replay, legacy replay and conflict', async () => {
    const inner = createInMemoryIdempotencyStore();
    const hashes: string[] = [];
    const store: IdempotencyStore = {
      claim: async (key, hash, claimPrincipal, options) => {
        hashes.push(hash);
        // Like a char(64) / varchar(64) column: anything else is rejected by the database.
        if (!/^[0-9a-f]{64}$/.test(hash)) throw new RangeError('value too long for type char(64)');
        return inner.claim(key, hash, claimPrincipal, options);
      },
      complete: (key, result, options) => inner.complete(key, result, options),
      abort: (key, options) => inner.abort(key, options),
    };
    const runs = { count: 0 };
    const cap = makeCharge(runs);
    expect(
      await executeIdempotent(cap, ctxFor(), { amount: 5 }, { key: 'w', store }),
    ).toMatchObject({ success: true, replayed: false });
    expect(
      await executeIdempotent(cap, ctxFor(), { amount: 5 }, { key: 'w', store }),
    ).toMatchObject({ success: true, replayed: true });
    await seedCompleted(inner, 'billing.charge', 'legacy', sha('{"amount":7}'), {
      id: 'ch_legacy',
      amount: 7,
    });
    expect(
      await executeIdempotent(cap, ctxFor(), { amount: 7 }, { key: 'legacy', store }),
    ).toMatchObject({ success: true, replayed: true, data: { id: 'ch_legacy' } });
    const conflict = await executeIdempotent(
      cap,
      ctxFor(),
      { amount: 8 },
      { key: 'legacy', store },
    );
    expect(conflict.success === false && conflict.error.code).toBe('idempotency_conflict');
    expect(runs.count).toBe(1);
    expect(hashes.every((h) => h.length === 64)).toBe(true);
  });

  describe('PLUMBUS_IDEMPOTENCY_HASH_VERSION=v1 (rolling upgrade)', () => {
    function withV1<T>(run: () => Promise<T>): Promise<T> {
      vi.stubEnv('PLUMBUS_IDEMPOTENCY_HASH_VERSION', 'v1');
      return run().finally(() => vi.unstubAllEnvs());
    }

    it('writes the version 1 hash, which instances on 0.8.9 or earlier recognise', async () => {
      const store = createInMemoryIdempotencyStore();
      const claim = vi.spyOn(store, 'claim');
      const ctx = ctxFor();
      const warn = vi.spyOn(ctx.logger, 'warn');
      const result = await withV1(() =>
        executeIdempotent(makeCharge({ count: 0 }), ctx, { amount: 5 }, { key: 'r', store }),
      );
      expect(result).toMatchObject({ success: true, replayed: false });
      expect(claim.mock.calls[0]?.[1]).toBe(sha('{"amount":5}'));
      expect(
        warn.mock.calls.some(([m]) => String(m).includes('PLUMBUS_IDEMPOTENCY_HASH_VERSION')),
      ).toBe(true);
    });

    it('still replays records an upgraded instance wrote with version 2', async () => {
      const runs = { count: 0 };
      const cap = makeCharge(runs);
      const store = createInMemoryIdempotencyStore();
      await executeIdempotent(cap, ctxFor(), { amount: 5 }, { key: 'r', store });
      const again = await withV1(() =>
        executeIdempotent(cap, ctxFor(), { amount: 5 }, { key: 'r', store }),
      );
      expect(again).toMatchObject({ success: true, replayed: true });
      const other = await withV1(() =>
        executeIdempotent(cap, ctxFor(), { amount: 6 }, { key: 'r', store }),
      );
      expect(other.success === false && other.error.code).toBe('idempotency_conflict');
      expect(runs.count).toBe(1);
    });
  });
});

describe('executeIdempotent deduplication & prevalidation guards', () => {
  it('parses input exactly once on NEW, REPLAY, invalid input, and identical hashInput', async () => {
    const baseSchema = z.object({ amount: z.number().positive(), label: z.string() });
    const spy = vi.spyOn(baseSchema, 'safeParse');
    const cap = defineCapability({
      name: 'dedupeCharge',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: baseSchema,
      output: z.object({ ok: z.boolean(), amount: z.number() }),
      effects,
      handler: async (_ctx, input) => ({ ok: true, amount: input.amount }),
    });
    const store = createInMemoryIdempotencyStore();
    const payload = { amount: 42, label: 'once' };

    spy.mockClear();
    const first = await executeIdempotent(cap, ctxFor(), payload, { key: 'once', store });
    expect(first).toMatchObject({ success: true, replayed: false, data: { ok: true, amount: 42 } });
    expect(spy).toHaveBeenCalledTimes(1);

    spy.mockClear();
    const replay = await executeIdempotent(cap, ctxFor(), payload, { key: 'once', store });
    expect(replay).toMatchObject({ success: true, replayed: true, data: { ok: true, amount: 42 } });
    expect(spy).toHaveBeenCalledTimes(1);

    // Passing hashInput === input must also parse only once.
    spy.mockClear();
    const sameRef = await executeIdempotent(cap, ctxFor(), payload, {
      key: 'same-ref',
      store,
      hashInput: payload,
    });
    expect(sameRef).toMatchObject({ success: true, replayed: false });
    expect(spy).toHaveBeenCalledTimes(1);

    // Invalid input must also parse only once and report validation failure.
    spy.mockClear();
    const invalid = await executeIdempotent(
      cap,
      ctxFor(),
      { amount: -5, label: 'bad' },
      { key: 'bad', store },
    );
    expect(invalid.success === false && invalid.error.code).toBe('validation');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('cannot spoof prevalidated state via Symbol.for or options properties to bypass validation or authorization', async () => {
    const PREVALIDATED = Symbol.for('plumbus.execution.prevalidated');
    const runs = { count: 0 };
    const cap = makeCharge(runs);
    const deniedCtx = ctxFor(mockAudit(), { userId: 'eve', tenantId: 't1', roles: [] });
    const allowedCtx = ctxFor();

    // Even when spoofing with the EXACT matching capability and auth object references,
    // neither validation nor authorization may be bypassed.
    const spoofOpts = {
      [PREVALIDATED]: {
        capability: cap,
        auth: deniedCtx.auth,
        input: { amount: 10 },
        hasInput: true,
        accessAllowed: true,
      },
      prevalidated: true,
      accessAllowed: true,
    };

    const invalid = await executeCapability(cap, allowedCtx, { amount: 'bad' }, spoofOpts);
    expect(invalid.success === false && invalid.error.code).toBe('validation');

    const denied = await executeCapability(cap, deniedCtx, { amount: 10 }, spoofOpts);
    expect(denied.success === false && denied.error.code).toBe('forbidden');
    expect(runs.count).toBe(0);
  });

  it('re-checks authorization after await store.claim() and denies when roles are revoked mid-claim', async () => {
    const runs = { count: 0 };
    const cap = makeCharge(runs);
    const audit = mockAudit();
    const roles = ['admin'];
    const ctx = withLiveRoles(
      ctxFor(audit, { userId: 'ada', tenantId: 't1', roles: [...roles] }),
      roles,
    );
    const baseStore = createInMemoryIdempotencyStore();
    const abortedKeys: string[] = [];

    const mutatingStore: IdempotencyStore = {
      async claim(key, payloadHash, principal, options) {
        const res = await baseStore.claim(key, payloadHash, principal, options);
        // Simulate in-process auth mutation while awaiting the store claim.
        roles.length = 0;
        return res;
      },
      complete: (key, result, options) => baseStore.complete(key, result, options),
      async abort(key, options) {
        abortedKeys.push(key);
        return baseStore.abort(key, options);
      },
    };

    const res = await executeIdempotent(
      cap,
      ctx,
      { amount: 10 },
      { key: 'revoked-new', store: mutatingStore },
    );
    expect(res.success === false && res.error.code).toBe('forbidden');
    expect(runs.count).toBe(0);
    expect(abortedKeys).toHaveLength(1);
    expect(audit.records.some((r) => r.metadata?.outcome === 'denied')).toBe(true);

    // Also verify replay is denied if roles are revoked while awaiting claim for an already completed key.
    const adminCtx = ctxFor(mockAudit(), { userId: 'ada', tenantId: 't1', roles: ['admin'] });
    const first = await executeIdempotent(
      cap,
      adminCtx,
      { amount: 10 },
      { key: 'revoked-replay', store: baseStore },
    );
    expect(first).toMatchObject({ success: true, replayed: false });

    const replayRoles = ['admin'];
    const replayCtx = withLiveRoles(
      ctxFor(mockAudit(), { userId: 'ada', tenantId: 't1', roles: [...replayRoles] }),
      replayRoles,
    );
    const replayMutatingStore: IdempotencyStore = {
      ...baseStore,
      async claim(key, payloadHash, principal, options) {
        const res = await baseStore.claim(key, payloadHash, principal, options);
        replayRoles.length = 0;
        return res;
      },
    };
    const replayDenied = await executeIdempotent(
      cap,
      replayCtx,
      { amount: 10 },
      { key: 'revoked-replay', store: replayMutatingStore },
    );
    expect(replayDenied.success === false && replayDenied.error.code).toBe('forbidden');
  });

  it('prevents caller mutation of reference-preserving refined inputs across await store.claim()', async () => {
    // 1. Plain object with reference-preserving schema (z.custom): handler receives the
    //    isolated, valid snapshot matching the claimed hash, never the mutated invalid value.
    const seenPlain: Array<{ amount: number }> = [];
    const refinedPlainSchema = z.custom<{ amount: number }>(
      (v): v is { amount: number } =>
        typeof v === 'object' &&
        v !== null &&
        typeof (v as { amount?: unknown }).amount === 'number' &&
        (v as { amount: number }).amount > 0,
    );
    const plainCap = defineCapability({
      name: 'refinedPlain',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: refinedPlainSchema,
      output: z.object({ amount: z.number() }),
      effects,
      handler: async (_ctx, input) => {
        seenPlain.push({ amount: input.amount });
        return { amount: input.amount };
      },
    });

    const payload = { amount: 10 };
    const baseStore = createInMemoryIdempotencyStore();
    const mutatingPlainStore: IdempotencyStore = {
      async claim(key, payloadHash, principal, options) {
        const res = await baseStore.claim(key, payloadHash, principal, options);
        payload.amount = -1; // Mutated to invalid value while awaiting claim!
        return res;
      },
      complete: (key, result, options) => baseStore.complete(key, result, options),
      abort: (key, options) => baseStore.abort(key, options),
    };

    const plainRes = await executeIdempotent(plainCap, ctxFor(), payload, {
      key: 'mut-plain',
      store: mutatingPlainStore,
    });
    expect(plainRes).toMatchObject({ success: true, replayed: false, data: { amount: 10 } });
    expect(seenPlain).toEqual([{ amount: 10 }]);

    // 2. Non-plain class instance with reference-preserving schema: post-claim hash check
    //    rejects both invalid mutations (25 -> -99) and valid mutations (25 -> 99) with
    //    idempotency_conflict without executing or caching the mutated value.
    class MutableOrder {
      constructor(public amount: number) {}
      double(): number {
        return this.amount * 2;
      }
    }
    const seenClass: number[] = [];
    const refinedClassSchema = z.custom<MutableOrder>(
      (v): v is MutableOrder => v instanceof MutableOrder && v.amount > 0,
    );
    const classCap = defineCapability({
      name: 'refinedClass',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: refinedClassSchema,
      output: z.object({ amount: z.number(), doubled: z.number() }),
      effects,
      handler: async (_ctx, input) => {
        seenClass.push(input.amount);
        return { amount: input.amount, doubled: input.double() };
      },
    });

    const invalidMutatedOrder = new MutableOrder(25);
    const classStore = createInMemoryIdempotencyStore();
    const mutatingInvalidStore: IdempotencyStore = {
      async claim(key, payloadHash, principal, options) {
        const res = await classStore.claim(key, payloadHash, principal, options);
        invalidMutatedOrder.amount = -99; // Mutated to invalid value while awaiting claim!
        return res;
      },
      complete: (key, result, options) => classStore.complete(key, result, options),
      abort: (key, options) => classStore.abort(key, options),
    };

    const invalidClassRes = await executeIdempotent(classCap, ctxFor(), invalidMutatedOrder, {
      key: 'mut-class-invalid',
      store: mutatingInvalidStore,
    });
    expect(invalidClassRes.success === false && invalidClassRes.error.code).toBe(
      'idempotency_conflict',
    );
    expect(seenClass).toEqual([]);

    // Valid mutation during claim (25 -> 99) must also be rejected, never executed or cached under 25's hash.
    const validMutatedOrder = new MutableOrder(25);
    const mutatingValidStore: IdempotencyStore = {
      async claim(key, payloadHash, principal, options) {
        const res = await classStore.claim(key, payloadHash, principal, options);
        validMutatedOrder.amount = 99; // Mutated to a different still-valid value during claim!
        return res;
      },
      complete: (key, result, options) => classStore.complete(key, result, options),
      abort: (key, options) => classStore.abort(key, options),
    };

    const validClassRes = await executeIdempotent(classCap, ctxFor(), validMutatedOrder, {
      key: 'mut-class-valid',
      store: mutatingValidStore,
    });
    expect(validClassRes.success === false && validClassRes.error.code).toBe(
      'idempotency_conflict',
    );
    expect(seenClass).toEqual([]);

    // Because the mutated claim was aborted and never cached, a clean retry for 25 runs and succeeds.
    const cleanRetry = await executeIdempotent(classCap, ctxFor(), new MutableOrder(25), {
      key: 'mut-class-valid',
      store: classStore,
    });
    expect(cleanRetry).toMatchObject({
      success: true,
      replayed: false,
      data: { amount: 25, doubled: 50 },
    });
    expect(seenClass).toEqual([25]);

    // 3. Non-detachable class-producing transform still runs ONCE (matching docs) and verifies
    //    the parsed instance at the execution boundary without breaking generated defaults.
    class Box {
      constructor(public readonly value: number) {}
      triple(): number {
        return this.value * 3;
      }
    }
    let boxTransformRuns = 0;
    const boxCap = defineCapability({
      name: 'boxTransform',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z
        .object({
          n: z.number(),
          requestId: z.string().default(() => crypto.randomUUID()),
        })
        .transform((v) => {
          boxTransformRuns += 1;
          return { box: new Box(v.n), requestId: v.requestId };
        }),
      output: z.object({ tripled: z.number(), isBox: z.boolean(), requestId: z.string() }),
      effects,
      handler: async (_ctx, input) => ({
        tripled: input.box.triple(),
        isBox: input.box instanceof Box,
        requestId: input.requestId,
      }),
    });

    const boxRes = await executeIdempotent(
      boxCap,
      ctxFor(),
      { n: 7 },
      { key: 'box-revalidate', store: classStore },
    );
    expect(boxRes).toMatchObject({
      success: true,
      replayed: false,
      data: { tripled: 21, isBox: true },
    });
    expect(boxTransformRuns).toBe(1);

    // 4. Binary inputs (Buffer, Uint8Array, ArrayBuffer, DataView) are isolated without
    //    per-byte property enumeration AND generated defaults succeed on fresh keys.
    let releaseBinHandler!: () => void;
    let binEntered!: () => void;
    const binEnteredPromise = new Promise<void>((r) => {
      binEntered = r;
    });
    const binGate = new Promise<void>((r) => {
      releaseBinHandler = r;
    });
    const binCap = defineCapability({
      name: 'binIsolation',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.object({
        buf: z.instanceof(Buffer),
        u8: z.instanceof(Uint8Array),
        ab: z.instanceof(ArrayBuffer),
        dv: z.instanceof(DataView),
      }),
      output: z.object({ bytes: z.array(z.number()) }),
      effects,
      handler: async (_ctx, input) => {
        binEntered();
        await binGate;
        return {
          bytes: [
            input.buf[0] ?? -1,
            input.u8[0] ?? -1,
            new Uint8Array(input.ab)[0] ?? -1,
            input.dv.getUint8(0),
          ],
        };
      },
    });
    const callerBuf = Buffer.from([1]);
    const callerU8 = new Uint8Array([1]);
    const callerAb = new Uint8Array([1]).buffer;
    const callerDvBuf = new Uint8Array([1]).buffer;
    const callerDv = new DataView(callerDvBuf);
    const binCallPromise = executeIdempotent(
      binCap,
      ctxFor(),
      { buf: callerBuf, u8: callerU8, ab: callerAb, dv: callerDv },
      { key: 'bin-iso-1', store: classStore },
    );
    await binEnteredPromise;
    // Mutate all caller buffers in place while the handler is paused:
    callerBuf[0] = 9;
    callerU8[0] = 9;
    new Uint8Array(callerAb)[0] = 9;
    callerDv.setUint8(0, 9);
    releaseBinHandler();
    const binRes = await binCallPromise;
    expect(binRes).toMatchObject({
      success: true,
      replayed: false,
      data: { bytes: [1, 1, 1, 1] },
    });

    // Retrying with original [1] replays [1, 1, 1, 1].
    const binReplay = await executeIdempotent(
      binCap,
      ctxFor(),
      {
        buf: Buffer.from([1]),
        u8: new Uint8Array([1]),
        ab: new Uint8Array([1]).buffer,
        dv: new DataView(new Uint8Array([1]).buffer),
      },
      { key: 'bin-iso-1', store: classStore },
    );
    expect(binReplay).toMatchObject({
      success: true,
      replayed: true,
      data: { bytes: [1, 1, 1, 1] },
    });

    // Large Buffer + generated default (transform + randomUUID) works on fresh keys.
    const largeBufCap = defineCapability({
      name: 'bufAction',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.object({
        file: z.string().transform((s) => Buffer.from(s, 'base64')),
        requestId: z.string().default(() => crypto.randomUUID()),
      }),
      output: z.object({ len: z.number(), requestId: z.string() }),
      effects,
      handler: async (_ctx, input) => ({
        len: input.file.byteLength,
        requestId: input.requestId,
      }),
    });
    const largeBufRes = await executeIdempotent(
      largeBufCap,
      ctxFor(),
      { file: Buffer.alloc(65_536, 0x41).toString('base64') },
      { key: 'buf-large-uuid', store: classStore },
    );
    expect(largeBufRes).toMatchObject({
      success: true,
      replayed: false,
      data: { len: 65_536 },
    });

    // 5. An input whose getters change between reads is no longer the claimed payload, so the
    //    legacy v1 fallback never replays a record for a different payload.
    const getterLegacyCap = defineCapability({
      name: 'getterLegacy',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.any(),
      output: z.object({ tag: z.string() }),
      effects,
      handler: async () => ({ tag: 'fresh' }),
    });
    const legacyStore = createInMemoryIdempotencyStore();
    // Seed a v1 record for { n: 2 } directly via legacyIdempotencyPayloadHash.
    const ctx = ctxFor();
    const storeKey = buildIdempotencyStoreKey(
      'billing.getterLegacy',
      {
        tenantId: ctx.auth.tenantId ?? null,
        userId: ctx.auth.userId ?? null,
      },
      'getter-legacy-key',
    );
    const v1HashOf2 = legacyIdempotencyPayloadHash({ n: 2 });
    const seedClaim = await legacyStore.claim(
      storeKey,
      v1HashOf2,
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    expect(seedClaim.status).toBe('new');
    if (seedClaim.status === 'new') {
      await legacyStore.complete(
        storeKey,
        { success: true, data: { tag: 'wrong-v1-record-for-2' } },
        { leaseToken: seedClaim.leaseToken, ttlMs: 60_000 },
      );
    }

    let reads = 0;
    const flippingInput = {
      get n() {
        reads += 1;
        // The array-bound check reads it first, then the primary hash.
        return reads <= 2 ? 1 : 2;
      },
    };
    const legacyRes = await executeIdempotent(getterLegacyCap, ctx, flippingInput, {
      key: 'getter-legacy-key',
      store: legacyStore,
    });
    // Must conflict, NEVER replay { tag: 'wrong-v1-record-for-2' }.
    expect(legacyRes.success === false && legacyRes.error.code).toBe('idempotency_conflict');

    // 6. Frozen non-detachable inputs (.readonly() objects/arrays, self-freezing classes),
    //    toJSON(key) distinguishing undefined vs '', Map/Set legacy fallback, custom props on
    //    large Buffers (> 1024 bytes), and shared backing ArrayBuffer / view offsets all work.
    class FrozenBox {
      readonly items: number[];
      constructor(n: number) {
        this.items = Object.freeze([n]) as number[];
        Object.freeze(this);
      }
    }
    const frozenObjCap = defineCapability({
      name: 'frozenObj',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.object({ box: z.number().transform((n) => new FrozenBox(n)) }).readonly(),
      output: z.object({ val: z.number() }),
      effects,
      handler: async (_ctx, input) => ({ val: input.box.items[0] ?? 0 }),
    });
    const frozenArrCap = defineCapability({
      name: 'frozenArr',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.array(z.number().transform((n) => new FrozenBox(n))).readonly(),
      output: z.object({ val: z.number() }),
      effects,
      handler: async (_ctx, input) => ({ val: input[0]?.items[0] ?? 0 }),
    });
    const r5Store = createInMemoryIdempotencyStore();
    const froObj1 = await executeIdempotent(
      frozenObjCap,
      ctxFor(),
      { box: 7 },
      {
        key: 'fro-obj',
        store: r5Store,
      },
    );
    expect(froObj1).toMatchObject({ success: true, replayed: false, data: { val: 7 } });
    const froObj2 = await executeIdempotent(
      frozenObjCap,
      ctxFor(),
      { box: 7 },
      {
        key: 'fro-obj',
        store: r5Store,
      },
    );
    expect(froObj2).toMatchObject({ success: true, replayed: true, data: { val: 7 } });

    const froArr1 = await executeIdempotent(frozenArrCap, ctxFor(), [9], {
      key: 'fro-arr',
      store: r5Store,
    });
    expect(froArr1).toMatchObject({ success: true, replayed: false, data: { val: 9 } });

    // Class whose toJSON(key) distinguishes undefined (0 args) from '' must not false-409
    class KeySensitive {
      constructor(private readonly n: number) {}
      toJSON(key?: string) {
        return key === undefined ? `undef:${this.n}` : `key:${key}:${this.n}`;
      }
    }
    const keySensCap = defineCapability({
      name: 'keySens',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.instanceof(KeySensitive),
      output: z.object({ ok: z.boolean() }),
      effects,
      handler: async () => ({ ok: true }),
    });
    const ksRes = await executeIdempotent(keySensCap, ctxFor(), new KeySensitive(42), {
      key: 'key-sens',
      store: r5Store,
    });
    expect(ksRes).toMatchObject({ success: true, replayed: false, data: { ok: true } });

    // Map/Set wrapping flipping getters must not match either
    const mapSeedKey = buildIdempotencyStoreKey(
      'billing.getterLegacy',
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      'map-legacy-key',
    );
    const mapV1Of2 = legacyIdempotencyPayloadHash(new Map([['a', { n: 2 }]]));
    const mapClaim = await legacyStore.claim(
      mapSeedKey,
      mapV1Of2,
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    if (mapClaim.status === 'new') {
      await legacyStore.complete(
        mapSeedKey,
        { success: true, data: { tag: 'wrong-map-v1' } },
        { leaseToken: mapClaim.leaseToken, ttlMs: 60_000 },
      );
    }
    let mapReads = 0;
    const mapFlip = new Map([
      [
        'a',
        {
          get n() {
            mapReads += 1;
            return mapReads === 1 ? 1 : 2;
          },
        },
      ],
    ]);
    const mapRes = await executeIdempotent(getterLegacyCap, ctx, mapFlip, {
      key: 'map-legacy-key',
      store: legacyStore,
    });
    expect(mapRes.success === false && mapRes.error.code).toBe('idempotency_conflict');

    // Buffers > 1024 bytes preserve custom own properties, and sibling views preserve backing buffer + byteOffset
    const customBufCap = defineCapability({
      name: 'customBuf',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.instanceof(Buffer),
      output: z.object({ fileName: z.string().optional(), len: z.number() }),
      effects,
      handler: async (_ctx, input) => ({
        fileName: (input as Buffer & { fileName?: string }).fileName,
        len: input.length,
      }),
    });
    const bigTaggedBuf = Object.assign(Buffer.alloc(2048, 0x2a), { fileName: 'report.pdf' });
    const bigTaggedRes = await executeIdempotent(customBufCap, ctxFor(), bigTaggedBuf, {
      key: 'big-tagged-buf',
      store: r5Store,
    });
    expect(bigTaggedRes).toMatchObject({
      success: true,
      replayed: false,
      data: { fileName: 'report.pdf', len: 2048 },
    });

    const sharedViewsCap = defineCapability({
      name: 'sharedViews',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.object({ a: z.instanceof(Uint8Array), b: z.instanceof(Uint8Array) }),
      output: z.object({ sameBacking: z.boolean(), offsetA: z.number(), offsetB: z.number() }),
      effects,
      handler: async (_ctx, input) => ({
        sameBacking: input.a.buffer === input.b.buffer,
        offsetA: input.a.byteOffset,
        offsetB: input.b.byteOffset,
      }),
    });
    const backing = new ArrayBuffer(16);
    const vA = new Uint8Array(backing, 4, 4);
    const vB = new Uint8Array(backing, 8, 4);
    const viewsRes = await executeIdempotent(
      sharedViewsCap,
      ctxFor(),
      { a: vA, b: vB },
      {
        key: 'shared-views',
        store: r5Store,
      },
    );
    expect(viewsRes).toMatchObject({
      success: true,
      replayed: false,
      data: { sameBacking: true, offsetA: 4, offsetB: 8 },
    });

    // 7. R6 regressions: frozen getter checking Object.isFrozen(this), Map subclass with
    //    custom [Symbol.iterator], deeply nested Map returning validation error (not RangeError),
    //    and Error subclass with flipping toJSON() read once across primary + legacy v1 fallback.
    const frozenGetterCap = defineCapability({
      name: 'frozenGetter',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.any(),
      output: z.object({ ok: z.boolean() }),
      effects,
      handler: async (_ctx, input) => ({ ok: Boolean((input as { frozen: boolean }).frozen) }),
    });
    const frozenGetterInput = Object.freeze({
      get frozen() {
        return Object.isFrozen(this);
      },
    });
    const fgRes = await executeIdempotent(frozenGetterCap, ctxFor(), frozenGetterInput, {
      key: 'frozen-getter-this',
      store: r5Store,
    });
    expect(fgRes).toMatchObject({ success: true, replayed: false, data: { ok: true } });

    class CustomIterMap<K, V> extends Map<K, V> {
      override *[Symbol.iterator](): MapIterator<[K, V]> {
        for (const [k, v] of super.entries()) {
          yield [k, (typeof v === 'number' ? v + 1 : v) as V];
        }
      }
    }
    const customMapCap = defineCapability({
      name: 'customIterMap',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.any(),
      output: z.object({ val: z.number() }),
      effects,
      handler: async (_ctx, input) => ({
        val: ([...(input as Map<string, number>)][0]?.[1] ?? 0) as number,
      }),
    });
    const cimRes = await executeIdempotent(customMapCap, ctxFor(), new CustomIterMap([['a', 10]]), {
      key: 'custom-iter-map',
      store: r5Store,
    });
    expect(cimRes).toMatchObject({ success: true, replayed: false, data: { val: 11 } });

    // Error subclass with flipping toJSON() must not match either
    class FlippingError extends Error {
      reads = 0;
      toJSON() {
        this.reads += 1;
        return { n: this.reads === 1 ? 1 : 2 };
      }
    }
    const errSeedKey = buildIdempotencyStoreKey(
      'billing.getterLegacy',
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      'err-legacy-key',
    );
    const errV1Of2 = legacyIdempotencyPayloadHash({ n: 2 });
    const errClaim = await legacyStore.claim(
      errSeedKey,
      errV1Of2,
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    if (errClaim.status === 'new') {
      await legacyStore.complete(
        errSeedKey,
        { success: true, data: { tag: 'wrong-err-v1' } },
        { leaseToken: errClaim.leaseToken, ttlMs: 60_000 },
      );
    }
    const flipErr = new FlippingError('boom');
    const errRes = await executeIdempotent(getterLegacyCap, ctx, flipErr, {
      key: 'err-legacy-key',
      store: legacyStore,
    });
    expect(errRes.success === false && errRes.error.code).toBe('idempotency_conflict');

    // Deeply nested Set/Map returns a validation failure cleanly instead of throwing RangeError
    let deepSet: Set<unknown> = new Set([1]);
    for (let i = 0; i < 8000; i++) {
      deepSet = new Set([deepSet]);
    }
    const deepSetRes = await executeIdempotent(getterLegacyCap, ctx, deepSet, {
      key: 'deep-set-key',
      store: r5Store,
    });
    expect(deepSetRes.success).toBe(false);
    if (!deepSetRes.success) {
      expect(deepSetRes.error.code).toBe('validation');
    }

    // 8. R7 regressions: Map/Set subclasses inheriting default iterators read nested getters
    //    once across primary + lazy legacy v1 fallback; Buffers > 1,024 bytes stay isolated
    //    during handler execution; large Uint8Array calls never invoke v1 hashing on fresh keys.
    class SubMap<K, V> extends Map<K, V> {}
    class SubSet<T> extends Set<T> {}
    const subMapKey = buildIdempotencyStoreKey(
      'billing.getterLegacy',
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      'submap-legacy-key',
    );
    const subMapClaim = await legacyStore.claim(
      subMapKey,
      legacyIdempotencyPayloadHash(new SubMap([['a', { n: 2 }]])),
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    if (subMapClaim.status === 'new') {
      await legacyStore.complete(
        subMapKey,
        { success: true, data: { tag: 'wrong-submap-v1' } },
        { leaseToken: subMapClaim.leaseToken, ttlMs: 60_000 },
      );
    }
    let subMapReads = 0;
    const subMapRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      new SubMap([
        [
          'a',
          {
            get n() {
              subMapReads += 1;
              return subMapReads === 1 ? 1 : 2;
            },
          },
        ],
      ]),
      { key: 'submap-legacy-key', store: legacyStore },
    );
    expect(subMapRes.success === false && subMapRes.error.code).toBe('idempotency_conflict');

    const subSetKey = buildIdempotencyStoreKey(
      'billing.getterLegacy',
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      'subset-legacy-key',
    );
    const subSetClaim = await legacyStore.claim(
      subSetKey,
      legacyIdempotencyPayloadHash(new SubSet([{ n: 2 }])),
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    if (subSetClaim.status === 'new') {
      await legacyStore.complete(
        subSetKey,
        { success: true, data: { tag: 'wrong-subset-v1' } },
        { leaseToken: subSetClaim.leaseToken, ttlMs: 60_000 },
      );
    }
    let subSetReads = 0;
    const subSetRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      new SubSet([
        {
          get n() {
            subSetReads += 1;
            return subSetReads === 1 ? 1 : 2;
          },
        },
      ]),
      { key: 'subset-legacy-key', store: legacyStore },
    );
    expect(subSetRes.success === false && subSetRes.error.code).toBe('idempotency_conflict');

    // 1,025-byte Buffer mutated during handler await stays isolated and replays the original byte
    let resumeLargeBuf!: () => void;
    const pausedLargeBuf = new Promise<void>((resolve) => {
      resumeLargeBuf = resolve;
    });
    let largeBufEntered!: () => void;
    const largeBufReady = new Promise<void>((resolve) => {
      largeBufEntered = resolve;
    });
    const largeBufIsolateCap = defineCapability({
      name: 'largeBufIsolate',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.instanceof(Buffer),
      output: z.object({ first: z.number() }),
      effects,
      handler: async (_ctx, input) => {
        largeBufEntered();
        await pausedLargeBuf;
        return { first: input[0] ?? -1 };
      },
    });
    const largeBuf = Buffer.alloc(1025, 1);
    const largeBufPromise = executeIdempotent(largeBufIsolateCap, ctxFor(), largeBuf, {
      key: 'large-buf-1025',
      store: r5Store,
    });
    await largeBufReady;
    largeBuf[0] = 2;
    resumeLargeBuf();
    const largeBufFirst = await largeBufPromise;
    expect(largeBufFirst).toMatchObject({ success: true, replayed: false, data: { first: 1 } });
    const largeBufRetry = await executeIdempotent(
      largeBufIsolateCap,
      ctxFor(),
      Buffer.alloc(1025, 1),
      {
        key: 'large-buf-1025',
        store: r5Store,
      },
    );
    expect(largeBufRetry).toMatchObject({ success: true, replayed: true, data: { first: 1 } });

    // Large Uint8Array paired with a class instance skips eager v1 hashing on fresh calls
    // while preserving shared references (e.g. Map keyed by bytes) inside non-isolated graphs.
    class TagMeta {
      constructor(readonly label: string) {}
    }
    const largeTypedCap = defineCapability({
      name: 'largeTypedFresh',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.object({
        meta: z.instanceof(TagMeta),
        bytes: z.instanceof(Uint8Array),
        byBytes: z.instanceof(Map),
      }),
      output: z.object({ len: z.number(), mapped: z.string().optional() }),
      effects,
      handler: async (_ctx, input) => ({
        len: input.bytes.byteLength,
        mapped: input.byBytes.get(input.bytes) as string | undefined,
      }),
    });
    const oneMb = new Uint8Array(1024 * 1024);
    oneMb[0] = 7;
    const largeTypedRes = await executeIdempotent(
      largeTypedCap,
      ctxFor(),
      { meta: new TagMeta('upload'), bytes: oneMb, byBytes: new Map([[oneMb, 'ok']]) },
      { key: 'large-typed-1mb', store: r5Store },
    );
    expect(largeTypedRes).toMatchObject({
      success: true,
      replayed: false,
      data: { len: 1024 * 1024, mapped: 'ok' },
    });

    // 10. R9 regressions: Date subclass overriding toISOString() works in both v1 and v2 modes;
    //     tagged SharedArrayBuffer-backed Uint8Array preserves its tag for v1; throwing Map.entries()
    //     succeeds on fresh v2 call; throwing length getter on >1024 Buffer does not reject;
    //     custom Buffer.toJSON() and custom Map nested-object mutations during claim conflict.
    class OffsetDate extends Date {
      override toISOString(): string {
        return `${super.toISOString()}+08:00`;
      }
    }
    const r9Store = createInMemoryIdempotencyStore();
    const tzCap = defineCapability({
      name: 'tzDateCap',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.string().transform((s) => new OffsetDate(s)),
      output: z.object({ iso: z.string() }),
      effects,
      handler: async (_ctx, input) => ({ iso: input.toISOString() }),
    });
    const tzIso = '2026-06-01T00:00:00.000Z';
    const tzSeedKey = buildIdempotencyStoreKey(
      'billing.tzDateCap',
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      'tz-v1-replay',
    );
    const tzSeedClaim = await r9Store.claim(
      tzSeedKey,
      legacyIdempotencyPayloadHash(new OffsetDate(tzIso)),
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    if (tzSeedClaim.status === 'new') {
      await r9Store.complete(
        tzSeedKey,
        { iso: `${tzIso}+08:00` },
        { leaseToken: tzSeedClaim.leaseToken, ttlMs: 60_000 },
      );
    }
    // A Date subclass with custom toISOString/toJSON replays its v1 record, and works in one version.
    const tzReplay = await executeIdempotent(tzCap, ctxFor(), tzIso, {
      key: 'tz-v1-replay',
      store: r9Store,
    });
    expect(tzReplay).toMatchObject({ success: true, replayed: true });

    const prevHashEnv = process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
    process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION = 'v1';
    try {
      const tzV1Fresh = await executeIdempotent(tzCap, ctxFor(), tzIso, {
        key: 'tz-v1-fresh',
        store: r9Store,
      });
      expect(tzV1Fresh).toMatchObject({
        success: true,
        replayed: false,
        data: { iso: `${tzIso}+08:00` },
      });
      const tzV1Replay = await executeIdempotent(tzCap, ctxFor(), tzIso, {
        key: 'tz-v1-fresh',
        store: r9Store,
      });
      expect(tzV1Replay).toMatchObject({
        success: true,
        replayed: true,
        data: { iso: `${tzIso}+08:00` },
      });
    } finally {
      if (prevHashEnv === undefined) delete process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
      else process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION = prevHashEnv;
    }

    // Plain SharedArrayBuffer-backed Uint8Array replays v1 cleanly; tagged TypedArray
    // (extra own properties) fails closed on cross-version v1 replay.
    const sabPlain = new Uint8Array(new SharedArrayBuffer(4));
    const sabPlainKey = buildIdempotencyStoreKey(
      'billing.getterLegacy',
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      'sab-plain-v1',
    );
    const sabPlainClaim = await r9Store.claim(
      sabPlainKey,
      legacyIdempotencyPayloadHash(sabPlain),
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    if (sabPlainClaim.status === 'new') {
      await r9Store.complete(
        sabPlainKey,
        { tag: 'sab-plain-ok' },
        { leaseToken: sabPlainClaim.leaseToken, ttlMs: 60_000 },
      );
    }
    const sabPlainReplay = await executeIdempotent(getterLegacyCap, ctx, sabPlain, {
      key: 'sab-plain-v1',
      store: r9Store,
    });
    expect(sabPlainReplay).toMatchObject({
      success: true,
      replayed: true,
      data: { tag: 'sab-plain-ok' },
    });

    const sabTagged = Object.assign(new Uint8Array(new SharedArrayBuffer(4)), { tag: 'x' });
    const sabSeedKey = buildIdempotencyStoreKey(
      'billing.getterLegacy',
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      'sab-tagged-v1',
    );
    const sabSeedClaim = await r9Store.claim(
      sabSeedKey,
      legacyIdempotencyPayloadHash(sabTagged),
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    if (sabSeedClaim.status === 'new') {
      await r9Store.complete(
        sabSeedKey,
        { tag: 'sab-ok' },
        { leaseToken: sabSeedClaim.leaseToken, ttlMs: 60_000 },
      );
    }
    const sabReplay = await executeIdempotent(getterLegacyCap, ctx, sabTagged, {
      key: 'sab-tagged-v1',
      store: r9Store,
    });
    expect(sabReplay).toMatchObject({ success: true, replayed: true });

    // Map with throwing custom entries() still succeeds on fresh v2 call
    class ThrowingEntriesMap<K, V> extends Map<K, V> {
      override entries(): MapIterator<[K, V]> {
        throw new Error('entries unavailable');
      }
    }
    const throwEntriesRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      new ThrowingEntriesMap([['a', 1]]),
      { key: 'throw-entries-v2', store: r9Store },
    );
    expect(throwEntriesRes.success).toBe(true);

    // 1,025-byte Buffer with throwing non-enumerable `length` getter does not throw
    const throwingLenBuf = Buffer.alloc(1025, 3);
    Object.defineProperty(throwingLenBuf, 'length', {
      enumerable: false,
      configurable: true,
      get() {
        throw new Error('length getter boom');
      },
    });
    const throwingLenRes = await executeIdempotent(getterLegacyCap, ctx, throwingLenBuf, {
      key: 'throwing-len-buf',
      store: r9Store,
    });
    expect(throwingLenRes.success).toBe(true);

    // Buffer with custom toJSON() mutated during claim conflicts instead of replaying v1
    let bufMeta = 'v1-a';
    const customJsonBuf = Object.assign(Buffer.alloc(32, 1), {
      toJSON() {
        return { meta: bufMeta };
      },
    });
    const customJsonKey = buildIdempotencyStoreKey(
      'billing.getterLegacy',
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      'custom-buf-tojson-race',
    );
    const customJsonClaim = await r9Store.claim(
      customJsonKey,
      legacyIdempotencyPayloadHash({ meta: 'v1-b' }),
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    if (customJsonClaim.status === 'new') {
      await r9Store.complete(
        customJsonKey,
        { success: true, data: { tag: 'wrong-meta' } },
        { leaseToken: customJsonClaim.leaseToken, ttlMs: 60_000 },
      );
    }
    const customJsonPromise = executeIdempotent(getterLegacyCap, ctx, customJsonBuf, {
      key: 'custom-buf-tojson-race',
      store: r9Store,
    });
    bufMeta = 'v1-b';
    const customJsonRes = await customJsonPromise;
    expect(customJsonRes.success === false && customJsonRes.error.code).toBe(
      'idempotency_conflict',
    );

    // 11. R10 regressions:
    //   a) >16 KiB of binary data and >100,000 values replay across hash versions.
    //   b) Mixed graph { meta, bytes, byBytes: Map([[bytes, 'ok']]) } preserves BOTH reference
    //      integrity AND mutation isolation during async handler execution.
    //   c) Cumulative >16 KiB views (16 × 16 KiB), 1 MiB TypedArray subclass, and 1 MiB Buffer
    //      with own `parent` property skip eager v1 enumeration on fresh v2 calls.
    //   d) Throwing `get entries()` on Map and throwing `get toJSON()` on Buffer succeed on fresh v2 calls.
    const r10Store = createInMemoryIdempotencyStore();
    const principalKey = (k: string) =>
      buildIdempotencyStoreKey(
        'billing.getterLegacy',
        { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
        k,
      );
    const seedRecord = async (k: string, payloadHash: string, data: unknown) => {
      const sk = principalKey(k);
      const cl = await r10Store.claim(
        sk,
        payloadHash,
        { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
        { leaseMs: 30_000 },
      );
      if (cl.status === 'new') {
        await r10Store.complete(
          sk,
          { success: true, data },
          { leaseToken: cl.leaseToken, ttlMs: 60_000 },
        );
      }
    };

    // Just under the size up to which both hashes are taken before the claim.
    const largeSibling = new Uint8Array(16_000);
    // 11a: inputs too costly to hash twice up front still replay a record of the other version.
    const large = () => ({
      bytes: Object.assign(Buffer.alloc(16_385, 5), { toJSON: () => ({ meta: 'constant' }) }),
    });
    const manyNodes = () => ({
      amount: { toJSON: () => '1.23' },
      // Nested, because one array may have at most PLUMBUS_INPUT_ARRAY_MAX_ITEMS (10,000) items.
      rows: Array.from({ length: 11 }, () => new Array(9_100).fill(shared)),
    });
    const shared = {};
    const prevHashVer = process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
    try {
      for (const [name, build] of [
        ['large', large],
        ['many-nodes', manyNodes],
      ] as const) {
        await seedRecord(`r10-${name}-v1`, legacyIdempotencyPayloadHash(build()), { tag: 'old' });
        await seedRecord(`r10-${name}-v2`, hashIdempotencyPayload(build()), { tag: 'old' });
        for (const [primary, stored] of [
          [undefined, 'v1'],
          ['v1', 'v2'],
        ] as const) {
          if (primary) process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION = primary;
          else delete process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
          const res = await executeIdempotent(getterLegacyCap, ctx, build(), {
            key: `r10-${name}-${stored}`,
            store: r10Store,
          });
          expect(res).toMatchObject({ success: true, replayed: true });
        }
      }
    } finally {
      if (prevHashVer === undefined) delete process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
      else process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION = prevHashVer;
    }

    // 11b: Non-isolated mixed graphs preserve object/private-field/symbol/custom-Map/shared-buffer
    //      identity AND allow handlers to mutate their own parsed input (e.g. sort/trim/lazy cache)
    //      without rejecting after execution or re-running side effects on retries (R12 regressions).
    class Money {
      #cached?: number;
      constructor(readonly raw: string) {}
      get total(): number {
        this.#cached ??= Number(this.raw);
        return this.#cached;
      }
    }
    let sortRuns = 0;
    const sortCap = defineCapability({
      name: 'moneySortCap',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.object({
        amount: z.string().transform((s) => new Money(s)),
        tags: z.array(z.string()),
        email: z.string(),
      }),
      output: z.object({ total: z.number(), tags: z.array(z.string()), email: z.string() }),
      effects,
      handler: async (_ctx, input) => {
        sortRuns += 1;
        input.tags.sort();
        input.email = input.email.trim();
        return { total: input.amount.total, tags: [...input.tags], email: input.email };
      },
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await executeIdempotent(
        sortCap,
        ctx,
        { amount: '42', tags: ['b', 'a'], email: ' a@b.com ' },
        { key: 'r12-handler-mutates-own-input', store: r10Store },
      );
      expect(res).toMatchObject({
        success: true,
        replayed: attempt > 0,
        data: { total: 42, tags: ['a', 'b'], email: 'a@b.com' },
      });
    }
    expect(sortRuns).toBe(1);

    // R12 cross-version probes: tagged boxed primitive / WeakMap alongside a view of almost 16 KiB, and
    // v1-primary enumerable symbol key mutated during claim all conflict instead of replaying.
    const boxedB = Object.assign(new Number(1), { tag: 'b' });
    await seedRecord(
      'r12-boxed',
      legacyIdempotencyPayloadHash({ b: boxedB, pad: new Uint8Array(16_000) }),
      { tag: 'wrong-boxed' },
    );
    const boxedA = Object.assign(new Number(1), { tag: 'a' });
    const boxedRace = executeIdempotent(
      getterLegacyCap,
      ctx,
      { b: boxedA, pad: new Uint8Array(16_000) },
      { key: 'r12-boxed', store: r10Store },
    );
    boxedA.tag = 'b';
    const boxedRes = await boxedRace;
    expect(boxedRes.success === false && boxedRes.error.code).toBe('idempotency_conflict');

    const prevV1Env = process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
    process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION = 'v1';
    try {
      const sym = Symbol.for('r12-sym');
      const symObjB = { pad: new Uint8Array(16_000), [sym]: 'b' };
      await seedRecord('r12-v1-sym', hashIdempotencyPayload(symObjB), { tag: 'wrong-sym-v2' });
      const symObjA = { pad: new Uint8Array(16_000), [sym]: 'a' };
      const symRace = executeIdempotent(getterLegacyCap, ctx, symObjA, {
        key: 'r12-v1-sym',
        store: r10Store,
      });
      symObjA[sym] = 'b';
      const symRes = await symRace;
      expect(symRes.success === false && symRes.error.code).toBe('idempotency_conflict');
    } finally {
      if (prevV1Env === undefined) {
        delete process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
      } else {
        process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION = prevV1Env;
      }
    }

    // R11 identity checks: private fields, symbol keys, custom-iterator Map subclasses, and
    // tagged+clean views sharing an ArrayBuffer keep exact identity inside the handler.
    const symKey = Symbol('buf');
    class PrivateHolder {
      #buf: Uint8Array;
      [symKey]: Uint8Array;
      constructor(buf: Uint8Array) {
        this.#buf = buf;
        this[symKey] = buf;
      }
      is(b: Uint8Array): boolean {
        return this.#buf === b;
      }
    }
    class R11CustomIterMap<K, V> extends Map<K, V> {
      override [Symbol.iterator](): MapIterator<[K, V]> {
        return super.entries();
      }
    }
    const identityCap = defineCapability({
      name: 'identityMixedCap',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.any(),
      output: z.object({
        privateMatch: z.boolean(),
        symMatch: z.boolean(),
        mapVal: z.string().optional(),
        sharedBuf: z.boolean(),
      }),
      effects,
      handler: async (_ctx, input: any) => ({
        privateMatch: input.holder.is(input.clean),
        symMatch: input.holder[symKey] === input.clean,
        mapVal: input.customMap.get(input.clean),
        sharedBuf: input.clean.buffer === input.tagged.buffer,
      }),
    });
    const sharedAb = new ArrayBuffer(8);
    const cleanView = new Uint8Array(sharedAb, 0, 4);
    const taggedView = Object.assign(new Uint8Array(sharedAb, 4, 4), { tag: 'x' });
    const identityRes = await executeIdempotent(
      identityCap,
      ctx,
      {
        holder: new PrivateHolder(cleanView),
        clean: cleanView,
        tagged: taggedView,
        customMap: new R11CustomIterMap([[cleanView, 'ok']]),
      },
      { key: 'r11-identity-mixed', store: r10Store },
    );
    expect(identityRes).toMatchObject({
      success: true,
      replayed: false,
      data: { privateMatch: true, symMatch: true, mapVal: 'ok', sharedBuf: true },
    });

    // R11 >16 KiB nested mutation probes: nested object in Buffer.toJSON(), nested object in
    // Map.entries(), second Date subclass, and array-valued tag all conflict rather than replay.
    const nestedBufMeta = { nested: 'a' };
    const largeNestedBuf = Object.assign(Buffer.alloc(16_000, 6), {
      toJSON() {
        return nestedBufMeta;
      },
    });
    await seedRecord('r11-nested-buf-16k', legacyIdempotencyPayloadHash({ nested: 'b' }), {
      tag: 'wrong-nested-buf',
    });
    const nestedBufPromise = executeIdempotent(getterLegacyCap, ctx, largeNestedBuf, {
      key: 'r11-nested-buf-16k',
      store: r10Store,
    });
    nestedBufMeta.nested = 'b';
    const nestedBufRes = await nestedBufPromise;
    expect(nestedBufRes.success === false && nestedBufRes.error.code).toBe('idempotency_conflict');

    const arrTagB = Object.assign(new Uint8Array(16_000), { tag: ['b'] });
    await seedRecord('r11-arr-tag-16k', legacyIdempotencyPayloadHash(arrTagB), {
      tag: 'wrong-arr-tag',
    });
    const arrTagA = Object.assign(new Uint8Array(16_000), { tag: ['a'] });
    const arrTagPromise = executeIdempotent(getterLegacyCap, ctx, arrTagA, {
      key: 'r11-arr-tag-16k',
      store: r10Store,
    });
    arrTagA.tag[0] = 'b';
    const arrTagRes = await arrTagPromise;
    expect(arrTagRes.success === false && arrTagRes.error.code).toBe('idempotency_conflict');

    // R13: frozen Array subclass with custom `map()` and plain object with `toJSON()`
    // alongside a binary view of almost 16 KiB cannot replay a mutated v1 record.
    let mapLimit = 1;
    class CustomMapArray extends Array<number> {
      override map<U>(fn: (value: number, index: number, array: number[]) => U): U[] {
        return Array.from(this).slice(0, mapLimit).map(fn);
      }
    }
    const frozenSubArr = Object.freeze(new CustomMapArray(10, 20));
    mapLimit = 2;
    await seedRecord(
      'r13-custom-array-map-16k',
      legacyIdempotencyPayloadHash({ arr: frozenSubArr, blob: largeSibling }),
      { tag: 'wrong-array-map' },
    );
    mapLimit = 1;
    const arrayMapPromise = executeIdempotent(
      getterLegacyCap,
      ctx,
      { arr: frozenSubArr, blob: largeSibling },
      { key: 'r13-custom-array-map-16k', store: r10Store },
    );
    mapLimit = 2;
    const arrayMapRes = await arrayMapPromise;
    expect(arrayMapRes.success === false && arrayMapRes.error.code).toBe('idempotency_conflict');

    let plainState = 'a';
    const plainWithToJson = {
      toJSON() {
        return { state: plainState };
      },
    };
    plainState = 'b';
    await seedRecord(
      'r13-plain-tojson-16k',
      legacyIdempotencyPayloadHash({ obj: plainWithToJson, blob: largeSibling }),
      { tag: 'wrong-plain-tojson' },
    );
    plainState = 'a';
    const plainToJsonPromise = executeIdempotent(
      getterLegacyCap,
      ctx,
      { obj: plainWithToJson, blob: largeSibling },
      { key: 'r13-plain-tojson-16k', store: r10Store },
    );
    plainState = 'b';
    const plainToJsonRes = await plainToJsonPromise;
    expect(plainToJsonRes.success === false && plainToJsonRes.error.code).toBe(
      'idempotency_conflict',
    );

    // R14 #1: plain-object `toJSON()` inspecting canonicalized fields (`this.created instanceof Date`)
    // preserves the canonical receiver in v1 fallback and v1-primary calls (no mutation).
    const canonicalReceiverInput = {
      created: new Date(0),
      toJSON(this: { created: unknown }) {
        return this.created instanceof Date ? 'raw' : 'canonical';
      },
    };
    await seedRecord('r14-plain-tojson-raw', legacyIdempotencyPayloadHash('raw'), {
      tag: 'wrong-raw',
    });
    const rawConflictRes = await executeIdempotent(getterLegacyCap, ctx, canonicalReceiverInput, {
      key: 'r14-plain-tojson-raw',
      store: r10Store,
    });
    expect(rawConflictRes.success === false && rawConflictRes.error.code).toBe(
      'idempotency_conflict',
    );

    // Plain-object `toJSON()` replays its v1 record, and works within one version.
    await seedRecord(
      'r14-plain-tojson-canonical',
      legacyIdempotencyPayloadHash(canonicalReceiverInput),
      { tag: 'right-canonical' },
    );
    const canonicalReplayRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      canonicalReceiverInput,
      { key: 'r14-plain-tojson-canonical', store: r10Store },
    );
    expect(canonicalReplayRes).toMatchObject({ success: true, replayed: true });

    // R14 #2: function with custom `toJSON()` and array with own `constructor[Symbol.species]`
    // alongside a binary view of almost 16 KiB cannot replay a mutated v1 record.
    let fnState = 'a';
    const fnWithToJson = Object.assign(() => {}, {
      toJSON() {
        return fnState;
      },
    });
    fnState = 'b';
    await seedRecord(
      'r14-fn-tojson-16k',
      legacyIdempotencyPayloadHash({ fn: fnWithToJson, blob: largeSibling }),
      { tag: 'wrong-fn-tojson' },
    );
    fnState = 'a';
    const fnToJsonPromise = executeIdempotent(
      getterLegacyCap,
      ctx,
      { fn: fnWithToJson, blob: largeSibling },
      { key: 'r14-fn-tojson-16k', store: r10Store },
    );
    fnState = 'b';
    const fnToJsonRes = await fnToJsonPromise;
    expect(fnToJsonRes.success === false && fnToJsonRes.error.code).toBe('idempotency_conflict');

    let speciesState = 'a';
    const speciesArr = [1, 2];
    Object.defineProperty(speciesArr, 'constructor', {
      configurable: true,
      value: {
        [Symbol.species]: class extends Array {
          toJSON() {
            return speciesState;
          }
        },
      },
    });
    speciesState = 'b';
    await seedRecord(
      'r14-species-arr-16k',
      legacyIdempotencyPayloadHash({ arr: speciesArr, blob: largeSibling }),
      { tag: 'wrong-species-arr' },
    );
    speciesState = 'a';
    const speciesArrPromise = executeIdempotent(
      getterLegacyCap,
      ctx,
      { arr: speciesArr, blob: largeSibling },
      { key: 'r14-species-arr-16k', store: r10Store },
    );
    speciesState = 'b';
    const speciesArrRes = await speciesArrPromise;
    expect(speciesArrRes.success === false && speciesArrRes.error.code).toBe(
      'idempotency_conflict',
    );

    // R15 #1 (Opus): ordinary class instance with >16 KiB binary still replays its pre-upgrade v1 record.
    class Upload {
      constructor(
        public name: string,
        public bytes: Uint8Array,
      ) {}
    }
    const largeUpload = new Upload('doc.bin', new Uint8Array(20 * 1024).fill(7));
    await seedRecord('r15-upload-v1-replay', legacyIdempotencyPayloadHash(largeUpload), {
      tag: 'upload-replayed',
    });
    const uploadReplayRes = await executeIdempotent(getterLegacyCap, ctx, largeUpload, {
      key: 'r15-upload-v1-replay',
      store: r10Store,
    });
    expect(uploadReplayRes).toMatchObject({
      success: true,
      replayed: true,
      data: { success: true, data: { tag: 'upload-replayed' } },
    });

    // R15 #2 (Astra): ArrayBuffer subclass overriding `slice()` and resizable ArrayBuffer preserve
    // exact bytes and resizability rather than calling custom `slice()`.
    class ZeroSliceBuffer extends ArrayBuffer {
      override slice(): ArrayBuffer {
        return new ArrayBuffer(this.byteLength);
      }
    }
    const subAb = new ZeroSliceBuffer(4);
    const subView = new Uint8Array(subAb);
    subView[0] = 42;
    const byteEchoCap = defineCapability({
      name: 'byteEchoCap',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.any(),
      output: z.object({ firstByte: z.number(), resizable: z.boolean() }),
      effects,
      handler: async (_ctx, input: any) => ({
        firstByte: input.view[0],
        resizable: Boolean(input.resBuf?.resizable),
      }),
    });
    const resBuf = new ArrayBuffer(4, { maxByteLength: 16 });
    const subSliceRes = await executeIdempotent(
      byteEchoCap,
      ctx,
      { view: subView, resBuf },
      { key: 'r15-custom-ab-slice', store: r10Store },
    );
    expect(subSliceRes).toMatchObject({
      success: true,
      replayed: false,
      data: { firstByte: 42, resizable: true },
    });

    // R15 #3 (Astra): Buffer with own `constructor: { name: 'CustomBuffer' }` does not collide
    // with an ordinary Buffer's v2 hash.
    const plainBuf = Buffer.from([1, 2, 3]);
    const customCtorBuf = Buffer.from([1, 2, 3]);
    Object.defineProperty(customCtorBuf, 'constructor', {
      configurable: true,
      value: { name: 'CustomBuffer' },
    });
    await executeIdempotent(getterLegacyCap, ctx, plainBuf, {
      key: 'r15-custom-buf-ctor',
      store: r10Store,
    });
    const customBufConflict = await executeIdempotent(getterLegacyCap, ctx, customCtorBuf, {
      key: 'r15-custom-buf-ctor',
      store: r10Store,
    });
    expect(customBufConflict.success === false && customBufConflict.error.code).toBe(
      'idempotency_conflict',
    );

    // R15 #4: plain-object `toJSON()` sees its own receiver (`this.toJSON.version`) in both versions.
    const versionedToJson = Object.assign(
      function (this: { toJSON: { version?: number } }) {
        return { v: this.toJSON?.version ?? 0 };
      },
      { version: 7 },
    );
    const versionedPlain = { toJSON: versionedToJson };
    await seedRecord('r15-plain-tojson-meta', legacyIdempotencyPayloadHash(versionedPlain), {
      tag: 'meta-v7',
    });
    const versionedReplay = await executeIdempotent(getterLegacyCap, ctx, versionedPlain, {
      key: 'r15-plain-tojson-meta',
      store: r10Store,
    });
    expect(versionedReplay).toMatchObject({ success: true, replayed: true });

    // R16 #1: frozen array subclass whose custom `map()` checks `Object.isFrozen(this)` replays its
    // own v1 record, never the one of an unfrozen array.
    class FrozenAwareArray extends Array<number> {
      override map<U>(fn: (v: number, i: number, a: number[]) => U): U[] {
        const subset = Object.isFrozen(this) ? [this[0] as number] : Array.from(this);
        return subset.map(fn);
      }
    }
    const frozenAware = Object.freeze(new FrozenAwareArray(1, 2));
    await seedRecord('r16-frozen-arr-two', legacyIdempotencyPayloadHash([1, 2]), {
      tag: 'wrong-unfrozen',
    });
    const frozenWrong = await executeIdempotent(getterLegacyCap, ctx, frozenAware, {
      key: 'r16-frozen-arr-two',
      store: r10Store,
    });
    expect(frozenWrong.success === false && frozenWrong.error.code).toBe('idempotency_conflict');
    await seedRecord('r16-frozen-arr-one', legacyIdempotencyPayloadHash(frozenAware), {
      tag: 'right-frozen',
    });
    const frozenRight = await executeIdempotent(getterLegacyCap, ctx, frozenAware, {
      key: 'r16-frozen-arr-one',
      store: r10Store,
    });
    expect(frozenRight).toMatchObject({ success: true, replayed: true });

    // R16 #2: non-enumerable hidden function & detached ArrayBuffer do not block >16 KiB v1 replay.
    const hiddenUpload = new Upload('hidden.bin', new Uint8Array(20 * 1024).fill(3));
    const detachedBuf = new ArrayBuffer(8);
    structuredClone(detachedBuf, { transfer: [detachedBuf] });
    Object.defineProperty(hiddenUpload, 'hiddenFn', { enumerable: false, value: () => 'ignored' });
    Object.defineProperty(hiddenUpload, 'hiddenDetached', {
      enumerable: false,
      value: detachedBuf,
    });
    await seedRecord('r16-hidden-props', legacyIdempotencyPayloadHash(hiddenUpload), {
      tag: 'hidden-replayed',
    });
    const hiddenReplay = await executeIdempotent(getterLegacyCap, ctx, hiddenUpload, {
      key: 'r16-hidden-props',
      store: r10Store,
    });
    expect(hiddenReplay).toMatchObject({
      success: true,
      replayed: true,
      data: { success: true, data: { tag: 'hidden-replayed' } },
    });

    // R16 #3 & R17 #2: ArrayBuffer subclass misreporting or mutating on byteLength getter uses
    // intrinsic backing length without invoking the overridden getter.
    class LyingLengthBuffer extends ArrayBuffer {
      override get byteLength(): number {
        return 8;
      }
    }
    const lyingAb = new LyingLengthBuffer(16);
    const lyingView = new Uint8Array(lyingAb, 12, 4);
    lyingView.set([1, 2, 3, 4]);
    const lyingRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      { v: lyingView },
      {
        key: 'r16-lying-ab-len',
        store: r10Store,
      },
    );
    expect(lyingRes.success).toBe(true);

    class SideEffectLengthBuffer extends ArrayBuffer {
      override get byteLength(): number {
        const view = new Uint8Array(this);
        view[0] = (view[0] ?? 0) + 1;
        return super.byteLength;
      }
    }
    const sideEffectAb = new SideEffectLengthBuffer(8);
    const sideEffectView = new Uint8Array(sideEffectAb);
    sideEffectView[0] = 7;
    const sideEffectRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      { v: sideEffectView },
      { key: 'r17-side-effect-byte-len', store: r10Store },
    );
    expect(sideEffectRes.success).toBe(true);
    expect(sideEffectView[0]).toBe(7);

    // R17 #1: Array subclass & own-constructor array with index getters fail closed on cross-version
    // v1 fallback (strict single-read on primary hash, zero wrong replays); custom `map()` fails closed.
    class NativeSubArray extends Array<unknown> {}
    const makeGetterSubArray = (kind: 'subclass' | 'ownCtor') => {
      let reads = 0;
      const arr: unknown[] = kind === 'subclass' ? new NativeSubArray(1) : new Array(1);
      if (kind === 'ownCtor') {
        Object.defineProperty(arr, 'constructor', { value: Array, configurable: true });
      }
      Object.defineProperty(arr, 0, {
        enumerable: true,
        configurable: true,
        get() {
          reads += 1;
          return reads;
        },
      });
      return arr;
    };
    for (const kind of ['subclass', 'ownCtor'] as const) {
      await seedRecord(`r17-native-map-1-${kind}`, legacyIdempotencyPayloadHash([1]), {
        tag: `replayed-1-${kind}`,
      });
      const r1 = await executeIdempotent(getterLegacyCap, ctx, makeGetterSubArray(kind), {
        key: `r17-native-map-1-${kind}`,
        store: r10Store,
      });
      expect(r1.success === false && r1.error.code).toBe('idempotency_conflict');

      await seedRecord(`r17-native-map-2-${kind}`, legacyIdempotencyPayloadHash([2]), {
        tag: `wrong-2-${kind}`,
      });
      const r2 = await executeIdempotent(getterLegacyCap, ctx, makeGetterSubArray(kind), {
        key: `r17-native-map-2-${kind}`,
        store: r10Store,
      });
      expect(r2.success === false && r2.error.code).toBe('idempotency_conflict');
    }

    class ArgCountSubArray extends Array<number> {
      override map<U>(...args: [(v: number, i: number, a: number[]) => U, unknown?]): U[] {
        return super.map(args[0], args[1]).concat(args.length as unknown as U);
      }
    }
    const argCountArr = new ArgCountSubArray(10);
    await seedRecord('r17-argcount-v1', legacyIdempotencyPayloadHash(argCountArr), {
      tag: 'argcount-ok',
    });
    const argCountReplay = await executeIdempotent(getterLegacyCap, ctx, argCountArr, {
      key: 'r17-argcount-v1',
      store: r10Store,
    });
    expect(argCountReplay).toMatchObject({ success: true, replayed: true });

    class CustomMapGetterArray extends Array<unknown> {
      override map<U>(cb: (v: unknown, i: number, a: unknown[]) => U): U[] {
        return [cb(this[0], 0, this)];
      }
    }
    let customMapReads = 0;
    const customMapGetterArr = new CustomMapGetterArray(1);
    Object.defineProperty(customMapGetterArr, 0, {
      enumerable: true,
      configurable: true,
      get() {
        customMapReads += 1;
        return customMapReads;
      },
    });
    await seedRecord('r17-custom-map-getter', legacyIdempotencyPayloadHash([2]), {
      tag: 'wrong-custom-map',
    });
    const customMapGetterRes = await executeIdempotent(getterLegacyCap, ctx, customMapGetterArr, {
      key: 'r17-custom-map-getter',
      store: r10Store,
    });
    expect(customMapGetterRes.success === false && customMapGetterRes.error.code).toBe(
      'idempotency_conflict',
    );

    // R17 #4: Repeating a single 16 KiB view 64 times accumulates binaryBytes and defers eager v1.
    const single16k = new Uint8Array(16_384);
    let repeatedV1Count = 0;
    const repeatedRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      {
        meta: new TagMeta('repeat'),
        sentinel: Object.assign(new Date(1000), {
          toISOString() {
            repeatedV1Count += 1;
            return '1970-01-01T00:00:01.000Z';
          },
        }),
        chunks: Array.from({ length: 64 }, () => single16k),
      },
      { key: 'r17-repeated-view-64x', store: r10Store },
    );
    expect(repeatedRes.success).toBe(true);
    expect(repeatedV1Count).toBe(0);

    // R18 #1: Self-replacing index getter on custom-map array is captured before v2 traversal
    let selfReplaceCalls = 0;
    const selfReplacingArr = new CustomMapGetterArray(1);
    Object.defineProperty(selfReplacingArr, 0, {
      enumerable: true,
      configurable: true,
      get() {
        selfReplaceCalls += 1;
        // The array-bound check reads it before anything is hashed.
        if (selfReplaceCalls === 1) return 1;
        Object.defineProperty(selfReplacingArr, 0, {
          enumerable: true,
          configurable: true,
          writable: true,
          value: 2,
        });
        return 1;
      },
    });
    await seedRecord('r18-self-replace-getter', legacyIdempotencyPayloadHash([2]), {
      tag: 'wrong-self-replace',
    });
    const selfReplaceRes = await executeIdempotent(getterLegacyCap, ctx, selfReplacingArr, {
      key: 'r18-self-replace-getter',
      store: r10Store,
    });
    expect(selfReplaceCalls).toBe(2);
    expect(selfReplaceRes.success === false && selfReplaceRes.error.code).toBe(
      'idempotency_conflict',
    );

    // R18 #2: Object property binary view <= 16 KiB (e.g. 10 KiB) on a plain class wrapper
    // is not double-counted and replays v1 cleanly.
    const tenKibObj = { v: new Uint8Array(10_240), tag: new TagMeta('10k-prop') };
    await seedRecord('r18-10k-prop', legacyIdempotencyPayloadHash(tenKibObj), {
      tag: 'replayed-10k-prop',
    });
    const tenKibRes = await executeIdempotent(getterLegacyCap, ctx, tenKibObj, {
      key: 'r18-10k-prop',
      store: r10Store,
    });
    expect(tenKibRes).toMatchObject({
      success: true,
      replayed: true,
      data: { success: true, data: { tag: 'replayed-10k-prop' } },
    });

    // R18 #3: Repeating a nested container `[new Uint8Array(8192)]` 64 times defers eager v1
    const nested8k = [new Uint8Array(8_192)];
    let nestedRepeatedV1Count = 0;
    const nestedRepeatedRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      {
        meta: new TagMeta('nested-repeat'),
        sentinel: Object.assign(new Date(1000), {
          toISOString() {
            nestedRepeatedV1Count += 1;
            return '1970-01-01T00:00:01.000Z';
          },
        }),
        chunks: Array.from({ length: 64 }, () => nested8k),
      },
      { key: 'r18-nested-repeated-64x', store: r10Store },
    );
    expect(nestedRepeatedRes.success).toBe(true);
    expect(nestedRepeatedV1Count).toBe(0);

    // R18 #5: Custom-map array subclass and cross-realm vm array replay their v1 records.
    class UnrelatedGetterArray extends Array<number> {
      get total(): number {
        return this.length;
      }
      override map<U>(cb: (v: number, i: number, a: number[]) => U): U[] {
        return super.map(cb);
      }
    }
    const unrelatedGetterArr = new UnrelatedGetterArray(3, 4);
    await seedRecord('r18-unrelated-getter', legacyIdempotencyPayloadHash(unrelatedGetterArr), {
      tag: 'unrelated-getter-ok',
    });
    const unrelatedGetterRes = await executeIdempotent(getterLegacyCap, ctx, unrelatedGetterArr, {
      key: 'r18-unrelated-getter',
      store: r10Store,
    });
    expect(unrelatedGetterRes).toMatchObject({ success: true, replayed: true });

    const { runInNewContext } = await import('node:vm');
    const crossRealmArr = runInNewContext('[1, 2, 3]') as number[];
    await seedRecord('r18-cross-realm-arr', legacyIdempotencyPayloadHash(crossRealmArr), {
      tag: 'cross-realm-ok',
    });
    const crossRealmRes = await executeIdempotent(getterLegacyCap, ctx, crossRealmArr, {
      key: 'r18-cross-realm-arr',
      store: r10Store,
    });
    expect(crossRealmRes).toMatchObject({ success: true, replayed: true });

    // R19 #1: Sibling getter mutating an ordinary element of a custom-map array after v2 reads it
    // must NOT replay a mismatched v1 record.
    class LiveReadMapArray extends Array<number> {
      override map<U>(cb: (v: number, i: number, a: number[]) => U): U[] {
        return super.map(cb);
      }
    }
    const mutatedArr = new LiveReadMapArray(1, 2);
    let siblingReads = 0;
    const siblingMutInput = {
      a: mutatedArr,
      get b() {
        // The array-bound check reads it before anything is hashed.
        siblingReads += 1;
        if (siblingReads > 1) mutatedArr[0] = 2;
        return 0;
      },
    };
    await seedRecord(
      'r19-sibling-mut-custom-map',
      legacyIdempotencyPayloadHash({ a: [2, 2], b: 0 }),
      { tag: 'wrong-sibling-mut' },
    );
    const siblingMutRes = await executeIdempotent(getterLegacyCap, ctx, siblingMutInput, {
      key: 'r19-sibling-mut-custom-map',
      store: r10Store,
    });
    expect(siblingMutRes.success === false && siblingMutRes.error.code).toBe(
      'idempotency_conflict',
    );

    // R19 #2 / Opus R19 #1 & #2: Large binary view in Map/Set property and 64x repeated [Map]
    // defer eager v1, while a 10 KiB Map still replays v1.
    let mapSetV1Probes = 0;
    const makeMapSetSentinel = () =>
      Object.assign(new Date(1000), {
        toISOString() {
          mapSetV1Probes += 1;
          return '1970-01-01T00:00:01.000Z';
        },
      });
    const bigMapRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      {
        meta: new TagMeta('map-1m'),
        sentinel: makeMapSetSentinel(),
        data: new Map([['k', new Uint8Array(64 * 1024)]]),
      },
      { key: 'r19-map-64k', store: r10Store },
    );
    expect(bigMapRes.success).toBe(true);
    expect(mapSetV1Probes).toBe(0);

    const bigSetRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      {
        meta: new TagMeta('set-1m'),
        sentinel: makeMapSetSentinel(),
        data: new Set([new Uint8Array(64 * 1024)]),
      },
      { key: 'r19-set-64k', store: r10Store },
    );
    expect(bigSetRes.success).toBe(true);
    expect(mapSetV1Probes).toBe(0);

    const nestedMap8k = [new Map([['k', new Uint8Array(8_192)]])];
    const repeatedMapRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      {
        meta: new TagMeta('rep-map'),
        sentinel: makeMapSetSentinel(),
        chunks: Array.from({ length: 64 }, () => nestedMap8k),
      },
      { key: 'r19-rep-map-64x', store: r10Store },
    );
    expect(repeatedMapRes.success).toBe(true);
    expect(mapSetV1Probes).toBe(0);

    const tenKibMapInput = {
      data: new Map([['k', new Uint8Array(10_240)]]),
      tag: new TagMeta('10k-map'),
    };
    await seedRecord('r19-10k-map', legacyIdempotencyPayloadHash(tenKibMapInput), {
      tag: 'replayed-10k-map',
    });
    const tenKibMapRes = await executeIdempotent(getterLegacyCap, ctx, tenKibMapInput, {
      key: 'r19-10k-map',
      store: r10Store,
    });
    expect(tenKibMapRes).toMatchObject({
      success: true,
      replayed: true,
      data: { success: true, data: { tag: 'replayed-10k-map' } },
    });

    // R19 #3: Class instance with enumerable 10 KiB binary property named `toJSON` or `constructor`
    // is not double-counted and still replays v1 cleanly.
    class BinaryMetaHolder {
      toJSON: Uint8Array;
      constructor(buf: Uint8Array) {
        this.toJSON = buf;
      }
    }
    const metaToJsonHolder = new BinaryMetaHolder(new Uint8Array(10_240));
    await seedRecord('r19-tojson-bin-10k', legacyIdempotencyPayloadHash(metaToJsonHolder), {
      tag: 'tojson-10k-ok',
    });
    const metaToJsonRes = await executeIdempotent(getterLegacyCap, ctx, metaToJsonHolder, {
      key: 'r19-tojson-bin-10k',
      store: r10Store,
    });
    expect(metaToJsonRes).toMatchObject({
      success: true,
      replayed: true,
      data: { success: true, data: { tag: 'tojson-10k-ok' } },
    });

    // R19 #4: Custom-map array subclass with non-enumerable getter replays its v1 record.
    const maxKeyArr = new LiveReadMapArray(5, 6);
    Object.defineProperty(maxKeyArr, '4294967295', {
      enumerable: false,
      configurable: true,
      get() {
        return 'not-an-index';
      },
    });
    await seedRecord('r19-max-uint32-key', legacyIdempotencyPayloadHash(maxKeyArr), {
      tag: 'max-key-ok',
    });
    const maxKeyRes = await executeIdempotent(getterLegacyCap, ctx, maxKeyArr, {
      key: 'r19-max-uint32-key',
      store: r10Store,
    });
    expect(maxKeyRes).toMatchObject({ success: true, replayed: true });

    // 11c: Cumulative >16 KiB views, TypedArray subclass (+ clean sibling), and Buffer with own
    //      `parent` (+ clean sibling) skip eager v1 / full own-property enumeration on fresh v2 calls.
    class CustomUint8 extends Uint8Array {}
    let v1EnumProbeCount = 0;
    const makeV1Probe = () => ({
      meta: new TagMeta('probe'),
      sentinel: Object.assign(new Date(1000), {
        toISOString() {
          v1EnumProbeCount += 1;
          return '1970-01-01T00:00:01.000Z';
        },
      }),
    });
    const probe16Chunks = Array.from({ length: 16 }, () => new Uint8Array(16_384));
    v1EnumProbeCount = 0;
    const chunksRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      { ...makeV1Probe(), chunks: probe16Chunks },
      { key: 'r10-cumulative-chunks', store: r10Store },
    );
    expect(chunksRes.success).toBe(true);
    expect(v1EnumProbeCount).toBe(0);

    const subBytes = new CustomUint8(64 * 1024);
    const keysSpy = vi.spyOn(Object, 'keys');
    const ownNamesSpy = vi.spyOn(Object, 'getOwnPropertyNames');
    try {
      const subRes = await executeIdempotent(
        getterLegacyCap,
        ctx,
        { meta: new TagMeta('sub'), bytes: subBytes, tiny: new Uint8Array([1]) },
        { key: 'r10-typed-subclass', store: r10Store },
      );
      expect(subRes.success).toBe(true);
      expect(keysSpy).not.toHaveBeenCalledWith(subBytes);
      expect(ownNamesSpy).not.toHaveBeenCalledWith(subBytes);

      const parentBuf = Buffer.alloc(64 * 1024, 1);
      Object.defineProperty(parentBuf, 'parent', {
        value: 'custom',
        enumerable: true,
        configurable: true,
      });
      const parentBufRes = await executeIdempotent(
        getterLegacyCap,
        ctx,
        { meta: new TagMeta('pbuf'), buf: parentBuf, tiny: new Uint8Array([1]) },
        { key: 'r10-parent-buf', store: r10Store },
      );
      expect(parentBufRes.success).toBe(true);
      expect(keysSpy).not.toHaveBeenCalledWith(parentBuf);
      expect(ownNamesSpy).not.toHaveBeenCalledWith(parentBuf);
    } finally {
      keysSpy.mockRestore();
      ownNamesSpy.mockRestore();
    }

    // 11d: Throwing `get entries()` on Map and throwing `get toJSON()` on Buffer succeed on fresh v2
    const throwEntriesGetterMap = new Map([['k', 1]]);
    Object.defineProperty(throwEntriesGetterMap, 'entries', {
      configurable: true,
      get() {
        throw new Error('entries getter boom');
      },
    });
    const throwEntriesGetterRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      throwEntriesGetterMap,
      { key: 'r10-throw-entries-getter', store: r10Store },
    );
    expect(throwEntriesGetterRes.success).toBe(true);

    const throwToJsonGetterBuf = Buffer.alloc(32, 4);
    Object.defineProperty(throwToJsonGetterBuf, 'toJSON', {
      configurable: true,
      get() {
        throw new Error('toJSON getter boom');
      },
    });
    const throwToJsonGetterRes = await executeIdempotent(
      getterLegacyCap,
      ctx,
      throwToJsonGetterBuf,
      { key: 'r10-throw-tojson-getter', store: r10Store },
    );
    expect(throwToJsonGetterRes.success).toBe(true);

    // 9. R8 regressions: post-claim mutation of Date/tagged Buffer/custom-entries Map
    //    cannot replay a different v1 payload; shared custom Map iterator runs once;
    //    non-enumerable BYTES_PER_ELEMENT getter on >1024 Uint8Array is never invoked.
    const r8Store = createInMemoryIdempotencyStore();
    const r8DateKey = buildIdempotencyStoreKey(
      'billing.getterLegacy',
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      'r8-date-race',
    );
    const r8DateClaim = await r8Store.claim(
      r8DateKey,
      legacyIdempotencyPayloadHash({ date: new Date(2), meta: new TagMeta('m') }),
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    if (r8DateClaim.status === 'new') {
      await r8Store.complete(
        r8DateKey,
        { success: true, data: { time: 2 } },
        { leaseToken: r8DateClaim.leaseToken, ttlMs: 60_000 },
      );
    }
    const racingDate = new Date(1);
    const dateRacePromise = executeIdempotent(
      getterLegacyCap,
      ctx,
      { date: racingDate, meta: new TagMeta('m') },
      { key: 'r8-date-race', store: r8Store },
    );
    racingDate.setTime(2);
    const dateRaceRes = await dateRacePromise;
    expect(dateRaceRes.success === false && dateRaceRes.error.code).toBe('idempotency_conflict');

    // Tagged Buffer mutated during claim cannot replay a v1 record for the new bytes
    const r8BufKey = buildIdempotencyStoreKey(
      'billing.getterLegacy',
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      'r8-tagged-buf-race',
    );
    const r8BufClaim = await r8Store.claim(
      r8BufKey,
      legacyIdempotencyPayloadHash(Object.assign(Buffer.alloc(2048, 2), { tag: 'x' })),
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    if (r8BufClaim.status === 'new') {
      await r8Store.complete(
        r8BufKey,
        { success: true, data: { tag: 'wrong-buf-v1' } },
        { leaseToken: r8BufClaim.leaseToken, ttlMs: 60_000 },
      );
    }
    const racingBuf = Object.assign(Buffer.alloc(2048, 1), { tag: 'x' });
    const bufRacePromise = executeIdempotent(getterLegacyCap, ctx, racingBuf, {
      key: 'r8-tagged-buf-race',
      store: r8Store,
    });
    racingBuf.fill(2);
    const bufRaceRes = await bufRacePromise;
    expect(bufRaceRes.success === false && bufRaceRes.error.code).toBe('idempotency_conflict');

    // Map with same custom generator assigned to both [Symbol.iterator] and entries runs once
    const r8SharedIterKey = buildIdempotencyStoreKey(
      'billing.getterLegacy',
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      'r8-shared-iter',
    );
    const r8SharedIterClaim = await r8Store.claim(
      r8SharedIterKey,
      legacyIdempotencyPayloadHash(new Map([['n', 2]])),
      { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null },
      { leaseMs: 30_000 },
    );
    if (r8SharedIterClaim.status === 'new') {
      await r8Store.complete(
        r8SharedIterKey,
        { success: true, data: { tag: 'wrong-iter-v1' } },
        { leaseToken: r8SharedIterClaim.leaseToken, ttlMs: 60_000 },
      );
    }
    let sharedGenReads = 0;
    const sharedGenMap = new Map<string, number>();
    const sharedGen = function* () {
      sharedGenReads += 1;
      yield ['n', sharedGenReads] as [string, number];
    };
    sharedGenMap[Symbol.iterator] =
      sharedGen as unknown as (typeof sharedGenMap)[typeof Symbol.iterator];
    sharedGenMap.entries = sharedGen as unknown as typeof sharedGenMap.entries;
    const sharedGenRes = await executeIdempotent(getterLegacyCap, ctx, sharedGenMap, {
      key: 'r8-shared-iter',
      store: r8Store,
    });
    expect(sharedGenRes.success === false && sharedGenRes.error.code).toBe('idempotency_conflict');

    // Non-enumerable BYTES_PER_ELEMENT getter on >1024 Uint8Array is never invoked
    let bpeReads = 0;
    const getterU8 = new Uint8Array(1025);
    Object.defineProperty(getterU8, 'BYTES_PER_ELEMENT', {
      enumerable: false,
      configurable: true,
      get() {
        bpeReads += 1;
        return 1;
      },
    });
    const getterU8Res = await executeIdempotent(getterLegacyCap, ctx, getterU8, {
      key: 'r8-bpe-getter',
      store: r8Store,
    });
    expect(getterU8Res.success).toBe(true);
    expect(bpeReads).toBe(0);
  });

  it('handles deeply nested inputs (depth 3,000 and 8,000) without RangeError for allowed, denied, and anonymous callers', async () => {
    const buildNested = (depth: number): Record<string, unknown> => {
      let cur: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < depth; i++) {
        cur = { next: cur };
      }
      return cur;
    };

    const deepCap = defineCapability({
      name: 'deepPayload',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'optional', ttl: '1h' },
      input: z.custom<Record<string, unknown>>((v) => typeof v === 'object' && v !== null),
      output: z.object({ ok: z.boolean() }),
      effects,
      handler: async () => ({ ok: true }),
    });
    const publicDeepCap = defineCapability({
      name: 'publicDeepPayload',
      domain: 'billing',
      kind: 'action',
      access: { public: true },
      idempotency: { mode: 'optional', ttl: '1h' },
      input: z.custom<Record<string, unknown>>((v) => typeof v === 'object' && v !== null),
      output: z.object({ ok: z.boolean() }),
      effects,
      handler: async () => ({ ok: true }),
    });

    const store = createInMemoryIdempotencyStore();
    for (const depth of [3_000, 8_000]) {
      const deep = buildNested(depth);

      // Denied caller: must NEVER throw RangeError; must return forbidden + denied audit row.
      const deniedAudit = mockAudit();
      const deniedCtx = ctxFor(deniedAudit, { userId: 'eve', tenantId: 't1', roles: [] });
      const denied = await executeIdempotent(deepCap, deniedCtx, deep, {
        key: `deep-denied-${depth}`,
        store,
      });
      expect(denied.success === false && denied.error.code).toBe('forbidden');
      expect(deniedAudit.records.some((r) => r.metadata?.outcome === 'denied')).toBe(true);

      // Anonymous caller (optional mode): runs handler cleanly with zero RangeError.
      const anonCtx = createTestContext({
        auth: {
          userId: undefined,
          tenantId: undefined,
          roles: [],
          scopes: [],
          provider: 'anonymous',
        },
      });
      const anon = await executeIdempotent(publicDeepCap, anonCtx, deep, {
        key: `deep-anon-${depth}`,
        store,
      });
      expect(anon).toMatchObject({ success: true, replayed: false, data: { ok: true } });

      // Allowed authenticated caller: never throws RangeError (either succeeds cleanly or fails
      // closed with structured validation error if hashing exceeds JS stack limit).
      const allowed = await executeIdempotent(deepCap, ctxFor(), deep, {
        key: `deep-allowed-${depth}`,
        store,
      });
      if (allowed.success) {
        expect(allowed).toMatchObject({ success: true, replayed: false, data: { ok: true } });
      } else {
        expect(allowed.error.code).toBe('validation');
      }
    }
  });

  it('refuses an over-long array before it is parsed or claimed, naming the field as without a key', async () => {
    const store = createInMemoryIdempotencyStore();
    const claim = vi.spyOn(store, 'claim');
    const handler = vi.fn(async () => ({ ok: true }));
    const input = z.object({ items: z.array(z.number()) });
    const cap = defineCapability({
      name: 'boundedItems',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      input,
      output: z.object({ ok: z.boolean() }),
      effects,
      handler,
    });
    const tooLong = { items: new Array(10_001).fill(1) };

    const keyed = await executeIdempotent(cap, ctxFor(), tooLong, { key: 'too-long', store });
    const plain = await executeCapability(cap, ctxFor(), tooLong);

    expect(keyed.success === false && keyed.error.metadata).toMatchObject({
      field: 'items',
      issues: [{ code: 'too_big', maximum: 10_000 }],
    });
    expect(keyed.success === false && keyed.error.metadata).toEqual(
      plain.success === false && plain.error.metadata,
    );
    expect(claim).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it('handles throwing getters on validated input without unhandled rejection', async () => {
    const getterCap = defineCapability({
      name: 'getterInput',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.custom<Record<string, unknown>>((v) => typeof v === 'object' && v !== null),
      output: z.object({ ok: z.boolean() }),
      effects,
      handler: async () => ({ ok: true }),
    });
    const store = createInMemoryIdempotencyStore();

    // 1. Getter throws on first read (during hashing) -> structured validation error.
    let getterReads = 0;
    const throwingObj: Record<string, unknown> = {};
    Object.defineProperty(throwingObj, 'boom', {
      enumerable: true,
      get() {
        getterReads += 1;
        throw new Error('getter exploded');
      },
    });

    // Denied caller must not even invoke the getter.
    const deniedAudit = mockAudit();
    const denied = await executeIdempotent(
      getterCap,
      ctxFor(deniedAudit, { userId: 'eve', tenantId: 't1', roles: [] }),
      throwingObj,
      { key: 'getter-denied', store },
    );
    expect(denied.success === false && denied.error.code).toBe('forbidden');
    expect(deniedAudit.records.some((r) => r.metadata?.outcome === 'denied')).toBe(true);
    expect(getterReads).toBe(0);

    const firstReadFail = await executeIdempotent(getterCap, ctxFor(), throwingObj, {
      key: 'getter-throw-1',
      store,
    });
    expect(firstReadFail.success === false && firstReadFail.error.code).toBe('validation');

    // 2. Getter succeeds on first read (hashing) and throws on second read (post-claim check).
    let secondReadCount = 0;
    const flakyObj: Record<string, unknown> = {};
    Object.defineProperty(flakyObj, 'flaky', {
      enumerable: true,
      get() {
        secondReadCount += 1;
        if (secondReadCount > 1) throw new Error('second read exploded');
        return 'ok';
      },
    });
    const secondReadFail = await executeIdempotent(getterCap, ctxFor(), flakyObj, {
      key: 'getter-throw-2',
      store,
    });
    expect(secondReadFail.success === false && secondReadFail.error.code).toBe('validation');
  });

  it('preserves built-in subclasses, shared object references, and non-enumerable/symbol properties', async () => {
    class MyDate extends Date {
      tag(): string {
        return `my-date:${this.getUTCFullYear()}`;
      }
    }
    class MyArray<T> extends Array<T> {
      sum(): number {
        return this.reduce((acc, v) => acc + Number(v), 0);
      }
    }
    class MyMap<K, V> extends Map<K, V> {
      label(): string {
        return `my-map:${this.size}`;
      }
    }

    const store = createInMemoryIdempotencyStore();

    // 1. Built-in subclasses preserve prototype & methods.
    const subCap = defineCapability({
      name: 'subclasses',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.custom<{ d: MyDate; a: MyArray<number>; m: MyMap<string, number> }>(
        (v) => typeof v === 'object' && v !== null,
      ),
      output: z.object({ dateTag: z.string(), arrSum: z.number(), mapLabel: z.string() }),
      effects,
      handler: async (_ctx, input) => ({
        dateTag: input.d instanceof MyDate ? input.d.tag() : 'lost',
        arrSum: input.a instanceof MyArray ? input.a.sum() : -1,
        mapLabel: input.m instanceof MyMap ? input.m.label() : 'lost',
      }),
    });

    const myArr = new MyArray<number>(1, 2, 3);
    const myMap = new MyMap<string, number>([['a', 10]]);
    const subRes = await executeIdempotent(
      subCap,
      ctxFor(),
      { d: new MyDate('2026-05-01T00:00:00.000Z'), a: myArr, m: myMap },
      { key: 'subclasses', store },
    );
    expect(subRes).toMatchObject({
      success: true,
      replayed: false,
      data: { dateTag: 'my-date:2026', arrSum: 6, mapLabel: 'my-map:1' },
    });

    // 2. Shared references preserved in detached clone ({ key, lookup: new Map([[key, 42]]) }).
    const sharedKey = { id: 'k1' };
    const sharedInput = { key: sharedKey, lookup: new Map([[sharedKey, 42]]) };
    const mutatingSharedStore: IdempotencyStore = {
      async claim(key, payloadHash, principal, options) {
        const res = await store.claim(key, payloadHash, principal, options);
        sharedKey.id = 'MUTATED'; // Mutating caller's key during claim must not corrupt snapshot.
        return res;
      },
      complete: (key, result, options) => store.complete(key, result, options),
      abort: (key, options) => store.abort(key, options),
    };
    const sharedCap = defineCapability({
      name: 'sharedRefs',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.custom<{ key: { id: string }; lookup: Map<{ id: string }, number> }>(
        (v) => typeof v === 'object' && v !== null,
      ),
      output: z.object({ found: z.number().optional(), keyId: z.string(), detached: z.boolean() }),
      effects,
      handler: async (_ctx, input) => ({
        found: input.lookup.get(input.key),
        keyId: input.key.id,
        detached: input.key !== sharedKey,
      }),
    });

    const sharedRes = await executeIdempotent(sharedCap, ctxFor(), sharedInput, {
      key: 'shared-refs',
      store: mutatingSharedStore,
    });
    expect(sharedRes).toMatchObject({
      success: true,
      replayed: false,
      data: { found: 42, keyId: 'k1', detached: true },
    });

    // 3. Non-enumerable own property and own symbol property are preserved (never dropped).
    const secretSym = Symbol('secret');
    const richObj: Record<string | symbol, unknown> = { visible: 'yes', [secretSym]: 'sym-ok' };
    Object.defineProperty(richObj, 'hidden', {
      value: 'non-enum-ok',
      enumerable: false,
    });
    const richCap = defineCapability({
      name: 'nonEnumAndSymbol',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.custom<Record<string | symbol, unknown>>((v) => typeof v === 'object' && v !== null),
      output: z.object({ visible: z.string(), hidden: z.string(), sym: z.string() }),
      effects,
      handler: async (_ctx, input) => ({
        visible: String(input.visible),
        hidden: String(input.hidden),
        sym: String(input[secretSym]),
      }),
    });

    const richRes = await executeIdempotent(richCap, ctxFor(), richObj, {
      key: 'non-enum-sym',
      store,
    });
    expect(richRes).toMatchObject({
      success: true,
      replayed: false,
      data: { visible: 'yes', hidden: 'non-enum-ok', sym: 'sym-ok' },
    });
  });

  it('re-checks authorization on transaction-local pending replay when roles are revoked mid-wait', async () => {
    const runs = { count: 0 };
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const charge = defineCapability({
      name: 'charge',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.object({ amount: z.number() }),
      output: z.object({ id: z.string() }),
      effects,
      handler: async () => {
        runs.count += 1;
        await firstGate;
        return { id: `ch_${runs.count}` };
      },
    }) as unknown as CapabilityContract;

    const store = createInMemoryIdempotencyStore();
    const audit = mockAudit();
    const deferredPostCommit: Array<() => Promise<void>> = [];
    const deferredRollback: Array<() => Promise<void>> = [];
    const sharedScope: TransactionScope = {
      data: {} as never,
      events: {} as never,
      deferred: deferredPostCommit,
      rollback: deferredRollback,
      pendingIdempotency: new Map(),
    };

    const firstCtx = ctxFor(audit, { userId: 'ada', tenantId: 't1', roles: ['admin'] });
    firstCtx.__runtime = {
      ...firstCtx.__runtime,
      transactionScope: sharedScope,
      deferredPostCommit,
      deferredRollback,
    };

    const waiterRoles = ['admin'];
    const waiterCtx = withLiveRoles(
      ctxFor(audit, { userId: 'ada', tenantId: 't1', roles: [...waiterRoles] }),
      waiterRoles,
    );
    waiterCtx.__runtime = {
      ...waiterCtx.__runtime,
      transactionScope: sharedScope,
      deferredPostCommit,
      deferredRollback,
    };

    const firstPromise = executeIdempotent(
      charge,
      firstCtx,
      { amount: 10 },
      { key: 'tx-k', store },
    );
    // Let the first call register its transaction-local pending entry and reach the handler gate.
    await Promise.resolve();
    await Promise.resolve();

    const waiterPromise = executeIdempotent(
      charge,
      waiterCtx,
      { amount: 10 },
      { key: 'tx-k', store },
    );
    await Promise.resolve();

    // Revoke the waiting caller's roles before the first call completes.
    waiterRoles.length = 0;
    releaseFirst();

    const [firstRes, waiterRes] = await within(Promise.all([firstPromise, waiterPromise]));
    expect(firstRes).toMatchObject({ success: true, replayed: false, data: { id: 'ch_1' } });
    expect(waiterRes.success === false && waiterRes.error.code).toBe('forbidden');
    expect(runs.count).toBe(1);
    expect(audit.records.some((r) => r.metadata?.outcome === 'denied')).toBe(true);
  });

  it('counts plain-object toJSON/constructor binaries and repeated custom collection references', async () => {
    const store = createInMemoryIdempotencyStore();
    const audit = mockAudit();
    const cap = defineCapability({
      name: 'plainBinaryAccounting',
      domain: 'billing',
      kind: 'action',
      access: { public: true },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.any(),
      output: z.object({ ok: z.boolean() }),
      effects,
      handler: async () => ({ ok: true }),
    }) as unknown as CapabilityContract;

    // Use a v1-only Date.toISOString() sentinel (v2 reads getTime() without calling toISOString())
    // to prove v1 hashing is actually deferred on fresh calls when >16 KiB binary bytes are present.
    let v1Probes = 0;
    const makeSentinel = () =>
      Object.assign(new Date(1000), {
        toISOString() {
          v1Probes += 1;
          return '1970-01-01T00:00:01.000Z';
        },
      });

    // 1. Plain and null-prototype objects with >16 KiB under `toJSON` / `constructor` defer v1.
    const big = new Uint8Array(20_000);
    big[0] = 7;
    const nullProtoCtor = Object.assign(Object.create(null), {
      constructor: big,
      sentinel: makeSentinel(),
    });
    for (const [key, payload] of [
      ['r20-plain-tojson', { toJSON: big, sentinel: makeSentinel() }],
      ['r20-plain-ctor', { constructor: big, sentinel: makeSentinel() }],
      ['r20-null-ctor', nullProtoCtor],
    ] as const) {
      v1Probes = 0;
      const res = await executeIdempotent(cap, ctxFor(audit), payload, { key, store });
      expect(res).toMatchObject({ success: true, replayed: false });
      expect(v1Probes).toBe(0);
    }

    // 2. Three references to the same 8 KiB custom Map, or custom Set
    // exceed 16 KiB cumulatively and defer v1 hashing.
    const eightKb = new Uint8Array(8_192);
    const customMap = new Map<string, Uint8Array>([['a', eightKb]]);
    customMap[Symbol.iterator] = function* () {
      yield ['a', eightKb];
    };
    const customSet = new Set<Uint8Array>([eightKb]);
    customSet[Symbol.iterator] = function* () {
      yield eightKb;
    };
    for (const [key, payload] of [
      ['r20-custom-map-3x', { items: [customMap, customMap, customMap], sentinel: makeSentinel() }],
      ['r20-custom-set-3x', { items: [customSet, customSet, customSet], sentinel: makeSentinel() }],
    ] as const) {
      v1Probes = 0;
      const res = await executeIdempotent(cap, ctxFor(audit), payload, { key, store });
      expect(res).toMatchObject({ success: true, replayed: false });
      expect(v1Probes).toBe(0);
    }
  });

  it.each([
    ['an object with toJSON()', () => ({ amount: { toJSON: () => '12.50' } })],
    [
      'a class instance with toJSON()',
      () => {
        class Decimal {
          constructor(readonly value: string) {}
          toJSON() {
            return this.value;
          }
        }
        return { amount: new Decimal('12.50') };
      },
    ],
    ['a function', () => ({ amount: 1, format: () => 'x' })],
    ['an Error', () => ({ cause: new Error('declined') })],
    ['a boxed primitive', () => ({ note: Object('hi') })],
    [
      'nesting deeper than 512',
      () => {
        let deep: Record<string, unknown> = { v: 1 };
        for (let i = 0; i < 600; i++) deep = { d: deep };
        return deep;
      },
    ],
  ])('replays a record stored with the other hash version for %s', async (_label, makeInput) => {
    const runs = vi.fn(async () => ({ tag: 'ran' }));
    const cap = defineCapability({
      name: 'crossVersion',
      domain: 'billing',
      kind: 'action',
      access: { public: true },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.any(),
      output: z.object({ tag: z.string() }),
      effects,
      handler: runs,
    }) as unknown as CapabilityContract;
    for (const [writer, reader] of [
      ['v1', undefined],
      ['v1', 'v1'],
      [undefined, 'v1'],
    ]) {
      const store = createInMemoryIdempotencyStore();
      runs.mockClear();
      try {
        vi.stubEnv('PLUMBUS_IDEMPOTENCY_HASH_VERSION', writer);
        const first = await executeIdempotent(cap, ctxFor(), makeInput(), { key: 'k', store });
        expect(first).toMatchObject({ success: true, replayed: false });
        vi.stubEnv('PLUMBUS_IDEMPOTENCY_HASH_VERSION', reader);
        const retry = await executeIdempotent(cap, ctxFor(), makeInput(), { key: 'k', store });
        expect(retry).toMatchObject({ success: true, replayed: true });
        expect(runs).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });

  it('rejects sparse hole-filling and v1-primary sibling mutations on custom-map arrays while preserving inherited data index replay', async () => {
    const store = createInMemoryIdempotencyStore();
    const audit = mockAudit();
    const cap = defineCapability({
      name: 'customMapSparseAndV1',
      domain: 'billing',
      kind: 'action',
      access: { public: true },
      idempotency: { mode: 'required', ttl: '1h' },
      input: z.any(),
      output: z.object({ tag: z.string() }),
      effects,
      handler: async () => ({ tag: 'fresh' }),
    }) as unknown as CapabilityContract;

    const ctx = ctxFor(audit);
    const principal = { tenantId: ctx.auth.tenantId ?? null, userId: ctx.auth.userId ?? null };
    const seed = async (k: string, payloadHash: string, data: unknown) => {
      const storeKey = buildIdempotencyStoreKey('billing.customMapSparseAndV1', principal, k);
      const claim = await store.claim(storeKey, payloadHash, principal, { leaseMs: 30_000 });
      if (claim.status === 'new') {
        await store.complete(storeKey, data, { leaseToken: claim.leaseToken, ttlMs: 60_000 });
      }
    };

    // 1. Sparse custom-map array `[1, <hole>]` where sibling getter fills `a[1] = 2`
    // must NOT replay a stored v1 record for `{ a: [1, 2], b: 0 }`.
    await seed('r20-sparse-hole', legacyIdempotencyPayloadHash({ a: [1, 2], b: 0 }), {
      tag: 'wrong-sparse-v1',
    });

    const sparseArr: unknown[] = new Array(2);
    sparseArr[0] = 1;
    Object.defineProperty(sparseArr, 'map', {
      value(fn: (v: unknown, i: number, a: unknown[]) => unknown) {
        return Array.prototype.map.call(this, fn);
      },
      configurable: true,
    });
    const sparseInput: Record<string, unknown> = { a: sparseArr };
    let sparseReads = 0;
    Object.defineProperty(sparseInput, 'b', {
      enumerable: true,
      get() {
        // The first read is the array-bound check's, before anything is hashed.
        sparseReads += 1;
        if (sparseReads > 1) sparseArr[1] = 2;
        return 0;
      },
    });
    const sparseRes = await executeIdempotent(cap, ctxFor(audit), sparseInput, {
      key: 'r20-sparse-hole',
      store,
    });
    expect(sparseRes.success === false && sparseRes.error.code).toBe('idempotency_conflict');

    // 2. Custom-map array subclass replays its v1 record, and works within one version.
    class InheritedIndexArr extends Array<unknown> {
      override map<U>(fn: (v: unknown, i: number, a: unknown[]) => U): U[] {
        return Array.prototype.map.call(this, fn) as U[];
      }
    }
    Object.defineProperty(InheritedIndexArr.prototype, '1', {
      value: 99,
      configurable: true,
      enumerable: true,
    });
    const inheritedArr = new InheritedIndexArr(2);
    inheritedArr[0] = 1;
    await seed('r20-inherited-idx', legacyIdempotencyPayloadHash({ a: inheritedArr }), {
      tag: 'replayed-inherited-v1',
    });
    const inheritedRes = await executeIdempotent(
      cap,
      ctxFor(audit),
      { a: inheritedArr },
      {
        key: 'r20-inherited-idx',
        store,
      },
    );
    expect(inheritedRes).toMatchObject({
      success: true,
      replayed: true,
      data: { tag: 'replayed-inherited-v1' },
    });
    const inheritedFresh = await executeIdempotent(
      cap,
      ctxFor(audit),
      { a: inheritedArr },
      { key: 'r20-inherited-idx-fresh', store },
    );
    expect(inheritedFresh).toMatchObject({
      success: true,
      replayed: false,
      data: { tag: 'fresh' },
    });
    const inheritedReplay = await executeIdempotent(
      cap,
      ctxFor(audit),
      { a: inheritedArr },
      { key: 'r20-inherited-idx-fresh', store },
    );
    expect(inheritedReplay).toMatchObject({
      success: true,
      replayed: true,
      data: { tag: 'fresh' },
    });

    // 3. In v1-primary mode, sibling getter mutating `[1, 2]` -> `[2, 2]` after custom `map()`
    // must NOT replay a stored v2 record for `{ a: [2, 2], b: 0 }`.
    const prevVersion = process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
    process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION = 'v1';
    try {
      await seed('r20-v1-primary-mut', hashIdempotencyPayload({ a: [2, 2], b: 0 }), {
        tag: 'wrong-v2-replay',
      });

      const mutArr = [1, 2];
      Object.defineProperty(mutArr, 'map', {
        value(fn: (v: unknown, i: number, a: unknown[]) => unknown) {
          return Array.prototype.map.call(this, fn);
        },
        configurable: true,
      });
      const v1PrimaryInput: Record<string, unknown> = { a: mutArr };
      let v1PrimaryReads = 0;
      Object.defineProperty(v1PrimaryInput, 'b', {
        enumerable: true,
        get() {
          v1PrimaryReads += 1;
          if (v1PrimaryReads > 1) mutArr[0] = 2;
          return 0;
        },
      });
      const v1Res = await executeIdempotent(cap, ctxFor(audit), v1PrimaryInput, {
        key: 'r20-v1-primary-mut',
        store,
      });
      expect(v1Res.success === false && v1Res.error.code).toBe('idempotency_conflict');

      // 4. In v1-primary mode, a custom-map array with a stable accessor index `[42]` must NOT
      //    replay a stored `{ a: [] }` record, must run & replay on a fresh key, and a shared
      //    mutated custom-map array `{ a: x, b: mutGetter, c: x }` must NOT replay `{ a: [1,2], b: 0, c: [] }`.
      await seed('r21-v1-acc-vs-empty', legacyIdempotencyPayloadHash({ a: [] }), {
        tag: 'wrong-empty',
      });
      const accArr: unknown[] = new Array(1);
      Object.defineProperty(accArr, '0', {
        enumerable: true,
        configurable: true,
        get: () => 42,
      });
      Object.defineProperty(accArr, 'map', {
        value(fn: (v: unknown, i: number, a: unknown[]) => unknown) {
          return Array.prototype.map.call(this, fn);
        },
        configurable: true,
      });
      const vsEmptyRes = await executeIdempotent(
        cap,
        ctxFor(audit),
        { a: accArr },
        {
          key: 'r21-v1-acc-vs-empty',
          store,
        },
      );
      expect(vsEmptyRes.success === false && vsEmptyRes.error.code).toBe('idempotency_conflict');

      const freshAccRes = await executeIdempotent(
        cap,
        ctxFor(audit),
        { a: accArr },
        {
          key: 'r21-v1-acc-fresh',
          store,
        },
      );
      expect(freshAccRes).toMatchObject({ success: true, replayed: false, data: { tag: 'fresh' } });
      const replayAccRes = await executeIdempotent(
        cap,
        ctxFor(audit),
        { a: accArr },
        {
          key: 'r21-v1-acc-fresh',
          store,
        },
      );
      expect(replayAccRes).toMatchObject({ success: true, replayed: true, data: { tag: 'fresh' } });

      await seed('r21-v1-shared-mut', legacyIdempotencyPayloadHash({ a: [1, 2], b: 0, c: [] }), {
        tag: 'wrong-shared-empty',
      });
      const sharedMutArr = [1, 2];
      Object.defineProperty(sharedMutArr, 'map', {
        value(fn: (v: unknown, i: number, a: unknown[]) => unknown) {
          return Array.prototype.map.call(this, fn);
        },
        configurable: true,
      });
      const sharedMutInput: Record<string, unknown> = { a: sharedMutArr };
      Object.defineProperty(sharedMutInput, 'b', {
        enumerable: true,
        get() {
          sharedMutArr[0] = 9;
          return 0;
        },
      });
      sharedMutInput.c = sharedMutArr;
      const sharedMutRes = await executeIdempotent(cap, ctxFor(audit), sharedMutInput, {
        key: 'r21-v1-shared-mut',
        store,
      });
      expect(sharedMutRes.success === false && sharedMutRes.error.code).toBe(
        'idempotency_conflict',
      );
    } finally {
      if (prevVersion === undefined) {
        delete process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
      } else {
        process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION = prevVersion;
      }
    }

    // 5. Custom-map array getters reusing one mutable object `{ value: 1 }` then `{ value: 2 }`
    //    must encode `[{ value: 1 }, { value: 2 }]` (never `[{ value: 1 }, { value: 1 }]`)
    //    in both v2 and v1 primary modes (Astra R22).
    const makeReusedMutableArr = () => {
      const box = { value: 0 };
      const reused: unknown[] = new Array(2);
      Object.defineProperty(reused, '0', {
        enumerable: true,
        configurable: true,
        get() {
          box.value = 1;
          return box;
        },
      });
      Object.defineProperty(reused, '1', {
        enumerable: true,
        configurable: true,
        get() {
          box.value = 2;
          return box;
        },
      });
      Object.defineProperty(reused, 'map', {
        value(fn: (v: unknown, i: number, a: unknown[]) => unknown) {
          return Array.prototype.map.call(this, fn);
        },
        configurable: true,
      });
      return reused;
    };

    for (const mode of ['v2', 'v1'] as const) {
      const saved = process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
      if (mode === 'v1') process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION = 'v1';
      else delete process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
      try {
        const hashForMode = mode === 'v1' ? legacyIdempotencyPayloadHash : hashIdempotencyPayload;
        await seed(`r22-reused-wrong-${mode}`, hashForMode([{ value: 1 }, { value: 1 }]), {
          tag: 'wrong-stale-box',
        });
        const wrongRes = await executeIdempotent(cap, ctxFor(audit), makeReusedMutableArr(), {
          key: `r22-reused-wrong-${mode}`,
          store,
        });
        expect(wrongRes.success === false && wrongRes.error.code).toBe('idempotency_conflict');

        const freshRes = await executeIdempotent(cap, ctxFor(audit), makeReusedMutableArr(), {
          key: `r22-reused-fresh-${mode}`,
          store,
        });
        expect(freshRes).toMatchObject({ success: true, replayed: false, data: { tag: 'fresh' } });

        const replayRes = await executeIdempotent(cap, ctxFor(audit), makeReusedMutableArr(), {
          key: `r22-reused-fresh-${mode}`,
          store,
        });
        expect(replayRes).toMatchObject({ success: true, replayed: true, data: { tag: 'fresh' } });

        // 6. R23 regressions (Astra + Opus): repeated Proxy returning 1 over { value: 2 } and
        //    reused mutable Date / URL / Buffer / Uint8Array / Map / Set / array growth /
        //    hole-fill / enumerability flip / toJSON instance / Set subclass scratch Buffer
        //    must match direct hashing in both v2 and v1 primary modes.
        const proxyOverTwo = new Proxy(
          { value: 2 },
          {
            get(target, prop, receiver) {
              return prop === 'value' ? 1 : Reflect.get(target, prop, receiver);
            },
          },
        );
        const makeRepeatedProxy = () => {
          const pArr: unknown[] = new Array(2);
          Object.defineProperty(pArr, '0', { enumerable: true, get: () => proxyOverTwo });
          Object.defineProperty(pArr, '1', { enumerable: true, get: () => proxyOverTwo });
          return pArr;
        };
        await seed(`r23-proxy-wrong-${mode}`, hashForMode([{ value: 1 }, { value: 2 }]), {
          tag: 'wrong-proxy-replay',
        });
        const proxyWrong = await executeIdempotent(cap, ctxFor(audit), makeRepeatedProxy(), {
          key: `r23-proxy-wrong-${mode}`,
          store,
        });
        expect(proxyWrong.success === false && proxyWrong.error.code).toBe('idempotency_conflict');

        const reusedCases: Array<{
          name: string;
          makeInput: () => unknown;
          staleSeed: unknown;
        }> = [
          {
            name: 'date',
            makeInput: () => {
              const d = new Date(1000);
              return {
                get a() {
                  d.setTime(1000);
                  return d;
                },
                get b() {
                  d.setTime(2000);
                  return d;
                },
              };
            },
            staleSeed: { a: new Date(1000), b: new Date(1000) },
          },
          {
            name: 'url',
            makeInput: () => {
              const u = new URL('https://example.com/1');
              return {
                get a() {
                  u.pathname = '/1';
                  return u;
                },
                get b() {
                  u.pathname = '/2';
                  return u;
                },
              };
            },
            staleSeed: {
              a: new URL('https://example.com/1'),
              b: new URL('https://example.com/1'),
            },
          },
          {
            name: 'buffer',
            makeInput: () => {
              const buf = Buffer.from([1]);
              return {
                get a() {
                  buf[0] = 1;
                  return buf;
                },
                get b() {
                  buf[0] = 2;
                  return buf;
                },
              };
            },
            staleSeed: { a: Buffer.from([1]), b: Buffer.from([1]) },
          },
          {
            name: 'uint8',
            makeInput: () => {
              const u8 = new Uint8Array([1]);
              return {
                get a() {
                  u8[0] = 1;
                  return u8;
                },
                get b() {
                  u8[0] = 2;
                  return u8;
                },
              };
            },
            staleSeed: { a: new Uint8Array([1]), b: new Uint8Array([1]) },
          },
          {
            name: 'arr-push',
            makeInput: () => {
              const arr: number[] = [];
              return {
                get a() {
                  arr.length = 0;
                  arr.push(1);
                  return arr;
                },
                get b() {
                  arr.push(2);
                  return arr;
                },
              };
            },
            staleSeed: { a: [1], b: [1] },
          },
          {
            name: 'arr-hole-fill',
            makeInput: () => {
              const arr: unknown[] = new Array(2);
              return {
                get a() {
                  arr[0] = 1;
                  delete arr[1];
                  return arr;
                },
                get b() {
                  arr[1] = 2;
                  return arr;
                },
              };
            },
            staleSeed: { a: [1, undefined], b: [1, undefined] },
          },
          {
            name: 'enum-flip',
            makeInput: () => {
              const obj: Record<string, unknown> = { x: 1 };
              return {
                get a() {
                  Object.defineProperty(obj, 'x', {
                    value: 1,
                    enumerable: true,
                    configurable: true,
                    writable: true,
                  });
                  return obj;
                },
                get b() {
                  Object.defineProperty(obj, 'x', {
                    value: 1,
                    enumerable: false,
                    configurable: true,
                    writable: true,
                  });
                  return obj;
                },
              };
            },
            staleSeed: { a: { x: 1 }, b: { x: 1 } },
          },
          {
            name: 'tojson-inst',
            makeInput: () => {
              class Box {
                v = 1;
                toJSON() {
                  return { v: this.v };
                }
              }
              const box = new Box();
              return {
                get a() {
                  box.v = 1;
                  return box;
                },
                get b() {
                  box.v = 2;
                  return box;
                },
              };
            },
            staleSeed: { a: { v: 1 }, b: { v: 1 } },
          },
        ];

        for (const tc of reusedCases) {
          // Skip URL/Map/Set stale seed collisions in v1 where v1 hashes them identically;
          // URL stringifies in JSON (differs!), Buffer/Uint8/Date/arr/enum/toJSON all differ in both modes.
          await seed(`r23-${tc.name}-wrong-${mode}`, hashForMode(tc.staleSeed), {
            tag: `wrong-${tc.name}`,
          });
          const wrong = await executeIdempotent(cap, ctxFor(audit), tc.makeInput(), {
            key: `r23-${tc.name}-wrong-${mode}`,
            store,
          });
          expect(wrong.success === false && wrong.error.code).toBe('idempotency_conflict');

          const fresh = await executeIdempotent(cap, ctxFor(audit), tc.makeInput(), {
            key: `r23-${tc.name}-fresh-${mode}`,
            store,
          });
          expect(fresh).toMatchObject({ success: true, replayed: false, data: { tag: 'fresh' } });
        }

        // Map & Set (both v1 `$map`/`$set` and v2 distinguish entries)
        {
          const makeMapInput = () => {
            const m = new Map<string, number>();
            return {
              get a() {
                m.clear();
                m.set('k', 1);
                return m;
              },
              get b() {
                m.set('k', 2);
                return m;
              },
            };
          };
          await seed(
            `r23-map-wrong-${mode}`,
            hashForMode({ a: new Map([['k', 1]]), b: new Map([['k', 1]]) }),
            { tag: 'wrong-map' },
          );
          const mapWrong = await executeIdempotent(cap, ctxFor(audit), makeMapInput(), {
            key: `r23-map-wrong-${mode}`,
            store,
          });
          expect(mapWrong.success === false && mapWrong.error.code).toBe('idempotency_conflict');
          const mapFresh = await executeIdempotent(cap, ctxFor(audit), makeMapInput(), {
            key: `r23-map-fresh-${mode}`,
            store,
          });
          expect(mapFresh).toMatchObject({
            success: true,
            replayed: false,
            data: { tag: 'fresh' },
          });

          class ScratchBufferSet extends Set<Buffer> {
            override *[Symbol.iterator](): SetIterator<Buffer> {
              const scratch = Buffer.from([0]);
              scratch[0] = 1;
              yield scratch;
              scratch[0] = 2;
              yield scratch;
            }
          }
          await seed(
            `r23-scratch-set-wrong-${mode}`,
            hashForMode(new Set([Buffer.from([1]), Buffer.from([1])])),
            { tag: 'wrong-scratch-set' },
          );
          const setWrong = await executeIdempotent(cap, ctxFor(audit), new ScratchBufferSet(), {
            key: `r23-scratch-set-wrong-${mode}`,
            store,
          });
          expect(setWrong.success === false && setWrong.error.code).toBe('idempotency_conflict');
          const setFresh = await executeIdempotent(cap, ctxFor(audit), new ScratchBufferSet(), {
            key: `r23-scratch-set-fresh-${mode}`,
            store,
          });
          expect(setFresh).toMatchObject({
            success: true,
            replayed: false,
            data: { tag: 'fresh' },
          });

          // R24 Astra #1: Lazy custom Set iterator reusing a plain object (`{ v: 1 }` -> `{ v: 2 }`):
          // direct v2 observes [{v:1},{v:2}] (must reject [2,2]), while direct v1 drains via
          // Array.from() and observes [{v:2},{v:2}] (must reject [1,2]).
          class ScratchPlainSet extends Set<{ v: number }> {
            override *[Symbol.iterator](): SetIterator<{ v: number }> {
              const scratch = { v: 1 };
              yield scratch;
              scratch.v = 2;
              yield scratch;
            }
          }
          const wrongPlainSeed =
            mode === 'v2'
              ? hashForMode(new Set([{ v: 2 }, { v: 2 }]))
              : hashForMode(new Set([{ v: 1 }, { v: 2 }]));
          await seed(`r24-lazy-set-wrong-${mode}`, wrongPlainSeed, { tag: 'wrong-plain' });
          const lazyWrong = await executeIdempotent(cap, ctxFor(audit), new ScratchPlainSet(), {
            key: `r24-lazy-set-wrong-${mode}`,
            store,
          });
          expect(lazyWrong.success === false && lazyWrong.error.code).toBe('idempotency_conflict');
          const lazyFresh = await executeIdempotent(cap, ctxFor(audit), new ScratchPlainSet(), {
            key: `r24-lazy-set-fresh-${mode}`,
            store,
          });
          expect(lazyFresh).toMatchObject({
            success: true,
            replayed: false,
            data: { tag: 'fresh' },
          });

          // R24 Astra #1b: Reused Buffer in custom Set iterator must not wrongly replay
          // [1,2] under v1 (direct v1 observes [2,2]) or cross-version [1,2]/[2,2].
          const wrongBufPrimarySeed =
            mode === 'v2'
              ? hashForMode(new Set([Buffer.from([2]), Buffer.from([2])]))
              : hashForMode(new Set([Buffer.from([1]), Buffer.from([2])]));
          await seed(`r24-scratch-buf-wrong-prim-${mode}`, wrongBufPrimarySeed, {
            tag: 'wrong-prim',
          });
          const bufPrimWrong = await executeIdempotent(cap, ctxFor(audit), new ScratchBufferSet(), {
            key: `r24-scratch-buf-wrong-prim-${mode}`,
            store,
          });
          expect(bufPrimWrong.success === false && bufPrimWrong.error.code).toBe(
            'idempotency_conflict',
          );
          await seed(
            `r24-scratch-buf-alt-${mode}`,
            mode === 'v2'
              ? legacyIdempotencyPayloadHash(new Set([Buffer.from([1]), Buffer.from([2])]))
              : hashIdempotencyPayload(new Set([Buffer.from([1]), Buffer.from([2])])),
            { tag: 'other-version' },
          );
          const bufAlt = await executeIdempotent(cap, ctxFor(audit), new ScratchBufferSet(), {
            key: `r24-scratch-buf-alt-${mode}`,
            store,
          });
          // The seeded hash is what the other version writes for this very input.
          expect([mode, bufAlt.success]).toEqual([mode, mode === 'v1']);

          // R24 Astra #2: String getter adding an enumerable symbol key must be observed by v2
          const dynSym = Symbol.for('plumbus.r24.dynamicSym');
          const makeSymInput = () => {
            const o: Record<PropertyKey, unknown> = {};
            Object.defineProperty(o, 'a', {
              enumerable: true,
              configurable: true,
              get() {
                o[dynSym] = 'added';
                return 1;
              },
            });
            return o;
          };
          const withoutSymHash = hashIdempotencyPayload({ a: 1 });
          await seed(`r24-sym-missing-${mode}`, withoutSymHash, { tag: 'without-sym' });
          const symRes = await executeIdempotent(cap, ctxFor(audit), makeSymInput(), {
            key: `r24-sym-missing-${mode}`,
            store,
          });
          expect(symRes.success === false && symRes.error.code).toBe('idempotency_conflict');

          // A getter that changes between the two hashes never matches a record of the later value
          let mapElemReads = 0;
          const makeCustomMapGetterArr = () => {
            class CustomArr extends Array<{ x: number }> {
              override map<U>(
                cb: (v: { x: number }, i: number, a: { x: number }[]) => U,
                thisArg?: unknown,
              ): U[] {
                const out: U[] = [];
                for (let i = 0; i < this.length; i++) {
                  out.push(cb.call(thisArg, this[i] as { x: number }, i, this));
                }
                return out;
              }
            }
            const el = {
              get x() {
                mapElemReads += 1;
                return mapElemReads;
              },
            };
            const a = new CustomArr();
            a.push(el);
            return a;
          };
          const altHashX2 =
            mode === 'v2'
              ? legacyIdempotencyPayloadHash([{ x: 2 }])
              : hashIdempotencyPayload([{ x: 2 }]);
          await seed(`r24-map-getter-x2-${mode}`, altHashX2, { tag: 'wrong-x2' });
          mapElemReads = 0;
          const mapGetterWrong = await executeIdempotent(
            cap,
            ctxFor(audit),
            makeCustomMapGetterArr(),
            { key: `r24-map-getter-x2-${mode}`, store },
          );
          expect(mapGetterWrong.success === false && mapGetterWrong.error.code).toBe(
            'idempotency_conflict',
          );

          const altHashX1 =
            mode === 'v2'
              ? legacyIdempotencyPayloadHash([{ x: 1 }])
              : hashIdempotencyPayload([{ x: 1 }]);
          await seed(`r24-map-getter-x1-${mode}`, altHashX1, { tag: 'right-x1' });
          mapElemReads = 0;
          const mapGetterRight = await executeIdempotent(
            cap,
            ctxFor(audit),
            makeCustomMapGetterArr(),
            { key: `r24-map-getter-x1-${mode}`, store },
          );
          // Custom-map array with element getter fails closed on cross-version fallback
          // (zero second read of user getters/hooks).
          expect(mapGetterRight.success === false && mapGetterRight.error.code).toBe(
            'idempotency_conflict',
          );

          // R25 regressions (Astra #1–#4 & Opus #1–#3):
          // a) Built-in Map sharing `{ get n() { return ++reads } }` under two keys hashes [1, 2],
          //    not [1, 1], in both v2 and v1 primary modes (Astra R25 #1).
          const makeSharedGetterMap = () => {
            let reads = 0;
            const shared = {
              get n() {
                reads += 1;
                return reads;
              },
            };
            return new Map([
              ['a', shared],
              ['b', shared],
            ]);
          };
          await seed(
            `r25-shared-map-wrong-${mode}`,
            hashForMode(
              new Map([
                ['a', { n: 1 }],
                ['b', { n: 1 }],
              ]),
            ),
            { tag: 'wrong-shared-map' },
          );
          const sharedMapWrong = await executeIdempotent(
            cap,
            ctxFor(audit),
            makeSharedGetterMap(),
            {
              key: `r25-shared-map-wrong-${mode}`,
              store,
            },
          );
          expect(sharedMapWrong.success === false && sharedMapWrong.error.code).toBe(
            'idempotency_conflict',
          );

          // b) Built-in Map where an earlier entry's getter mutates a later entry's Buffer
          //    matches direct primary hashing (sees mutated byte 2, not pre-mutation byte 1)
          //    (Opus R25 #3).
          const makeMutatingOrderMap = () => {
            const buf = Buffer.from([1]);
            return new Map<string, unknown>([
              [
                'a',
                {
                  get mutate() {
                    buf[0] = 2;
                    return 0;
                  },
                },
              ],
              ['b', buf],
            ]);
          };
          await seed(
            `r25-order-map-wrong-${mode}`,
            hashForMode(
              new Map<string, unknown>([
                ['a', { mutate: 0 }],
                ['b', Buffer.from([1])],
              ]),
            ),
            { tag: 'wrong-unmutated-buf' },
          );
          const orderMapWrong = await executeIdempotent(
            cap,
            ctxFor(audit),
            makeMutatingOrderMap(),
            { key: `r25-order-map-wrong-${mode}`, store },
          );
          expect(orderMapWrong.success === false && orderMapWrong.error.code).toBe(
            'idempotency_conflict',
          );

          // c) Custom Map whose entry value getter increments and custom Map reusing entry
          //    tuple ['a',1]->['b',2] match direct hashing and never double-read (Astra R25 #2/#3).
          let customEntryReads = 0;
          class GetterEntryMap extends Map<string, number> {
            override *[Symbol.iterator](): MapIterator<[string, number]> {
              const pair: [string, number] = ['k', 0];
              Object.defineProperty(pair, '1', {
                enumerable: true,
                configurable: true,
                get() {
                  customEntryReads += 1;
                  return customEntryReads;
                },
              });
              yield pair;
            }
            override entries(): MapIterator<[string, number]> {
              return this[Symbol.iterator]();
            }
          }
          await seed(`r25-custom-map-getter-${mode}`, hashForMode(new Map([['k', 2]])), {
            tag: 'wrong-double-read',
          });
          customEntryReads = 0;
          const customEntryRes = await executeIdempotent(cap, ctxFor(audit), new GetterEntryMap(), {
            key: `r25-custom-map-getter-${mode}`,
            store,
          });
          expect(customEntryRes.success === false && customEntryRes.error.code).toBe(
            'idempotency_conflict',
          );

          class ReusedTupleMap extends Map<string, number> {
            override *[Symbol.iterator](): MapIterator<[string, number]> {
              const pair: [string, number] = ['a', 1];
              yield pair;
              pair[0] = 'b';
              pair[1] = 2;
              yield pair;
            }
            override entries(): MapIterator<[string, number]> {
              return this[Symbol.iterator]();
            }
          }
          const wrongReusedTupleSeed =
            mode === 'v2'
              ? hashForMode(
                  new Map([
                    ['b', 2],
                    ['b', 2],
                  ]),
                )
              : hashForMode(
                  new Map([
                    ['a', 1],
                    ['b', 2],
                  ]),
                );
          await seed(`r25-reused-tuple-map-${mode}`, wrongReusedTupleSeed, {
            tag: 'wrong-tuple-map',
          });
          const reusedTupleRes = await executeIdempotent(cap, ctxFor(audit), new ReusedTupleMap(), {
            key: `r25-reused-tuple-map-${mode}`,
            store,
          });
          expect(reusedTupleRes.success === false && reusedTupleRes.error.code).toBe(
            'idempotency_conflict',
          );

          // d) Custom Set mutating shared object after last yield, in finally, and with zero
          //    yields never replays stale { a: { v: 1 }, c: { v: 1 } } (Opus R25 #1 & Astra R25 #4).
          for (const variant of ['post-yield', 'finally', 'zero-yield'] as const) {
            const sharedObj = { v: 1 };
            class MutatingSet extends Set<number> {
              override *[Symbol.iterator](): SetIterator<number> {
                try {
                  if (variant !== 'zero-yield') {
                    yield 1;
                  }
                  if (variant === 'post-yield' || variant === 'zero-yield') {
                    sharedObj.v = 2;
                  }
                } finally {
                  if (variant === 'finally') {
                    sharedObj.v = 2;
                  }
                }
              }
            }
            const staleSetSeed =
              variant === 'zero-yield'
                ? { a: { v: 1 }, b: new Set<number>(), c: { v: 1 } }
                : { a: { v: 1 }, b: new Set([1]), c: { v: 1 } };
            await seed(`r25-mut-set-${variant}-${mode}`, hashForMode(staleSetSeed), {
              tag: `wrong-${variant}`,
            });
            const mutSetRes = await executeIdempotent(
              cap,
              ctxFor(audit),
              { a: sharedObj, b: new MutatingSet(), c: sharedObj },
              { key: `r25-mut-set-${variant}-${mode}`, store },
            );
            expect(mutSetRes.success === false && mutSetRes.error.code).toBe(
              'idempotency_conflict',
            );
          }

          // e) Date subclass with custom getTime() and boxed primitive with custom valueOf()
          //    mutating shared sibling object never replay stale values (Opus R25 #1).
          const dateShared = { v: 1 };
          class MutDate extends Date {
            override getTime(): number {
              dateShared.v = 2;
              return super.getTime();
            }
          }
          await seed(
            `r25-mut-date-${mode}`,
            hashForMode({ a: { v: 1 }, b: new Date(1000), c: { v: 1 } }),
            { tag: 'wrong-date' },
          );
          const mutDateRes = await executeIdempotent(
            cap,
            ctxFor(audit),
            { a: dateShared, b: new MutDate(1000), c: dateShared },
            { key: `r25-mut-date-${mode}`, store },
          );
          expect(mutDateRes.success === false && mutDateRes.error.code).toBe(
            'idempotency_conflict',
          );

          const boxedShared = { v: 1 };
          const boxed = new Number(5);
          Object.defineProperty(boxed, 'valueOf', {
            value() {
              boxedShared.v = 2;
              return 5;
            },
          });
          await seed(`r25-mut-boxed-${mode}`, hashForMode({ a: { v: 1 }, b: 5, c: { v: 1 } }), {
            tag: 'wrong-boxed',
          });
          const mutBoxedRes = await executeIdempotent(
            cap,
            ctxFor(audit),
            { a: boxedShared, b: boxed, c: boxedShared },
            { key: `r25-mut-boxed-${mode}`, store },
          );
          expect(mutBoxedRes.success === false && mutBoxedRes.error.code).toBe(
            'idempotency_conflict',
          );

          // R24 Opus #3b: Map subclass with distinct `entries` vs `[Symbol.iterator]` does not replay x=2
          let mapSubReads = 0;
          class DistinctIterMap extends Map<string, { x: number }> {
            override *entries(): MapIterator<[string, { x: number }]> {
              yield* super.entries();
            }
          }
          const makeDistinctMap = () => {
            const m = new DistinctIterMap();
            m.set('k', {
              get x() {
                mapSubReads += 1;
                return mapSubReads;
              },
            });
            return m;
          };
          const altMapX2 =
            mode === 'v2'
              ? legacyIdempotencyPayloadHash(new Map([['k', { x: 2 }]]))
              : hashIdempotencyPayload(new Map([['k', { x: 2 }]]));
          await seed(`r24-distinct-map-x2-${mode}`, altMapX2, { tag: 'wrong-map-x2' });
          mapSubReads = 0;
          const distinctMapWrong = await executeIdempotent(cap, ctxFor(audit), makeDistinctMap(), {
            key: `r24-distinct-map-x2-${mode}`,
            store,
          });
          expect(distinctMapWrong.success === false && distinctMapWrong.error.code).toBe(
            'idempotency_conflict',
          );
        }

        // R24 Opus #1 & #2: Deep shared DAG and many small subarrays of a large buffer stay fast & bounded
        if (mode === 'v2') {
          class DagNode {
            constructor(
              public l: unknown,
              public r: unknown,
            ) {}
          }
          let dag: unknown = { leaf: 1 };
          for (let d = 0; d < 14; d++) {
            dag = new DagNode(dag, dag);
          }
          const dagRes = await executeIdempotent(cap, ctxFor(audit), dag, {
            key: 'r24-dag-14',
            store,
          });
          expect(dagRes).toMatchObject({ success: true, replayed: false, data: { tag: 'fresh' } });

          // R25 Opus #2: Depth-16 shared DAG with `toJSON()` class & getter leaves completes
          // cleanly without proxy-per-path OOM.
          class JsonDagNode {
            constructor(
              public l: unknown,
              public r: unknown,
            ) {}
            toJSON() {
              return { l: this.l, r: this.r };
            }
          }
          let jsonDag: unknown = {
            get leaf() {
              return 1;
            },
          };
          for (let d = 0; d < 16; d++) {
            jsonDag = new JsonDagNode(jsonDag, jsonDag);
          }
          const jsonDagRes = await executeIdempotent(cap, ctxFor(audit), jsonDag, {
            key: 'r25-json-dag-16',
            store,
          });
          expect(jsonDagRes).toMatchObject({
            success: true,
            replayed: false,
            data: { tag: 'fresh' },
          });

          class BufHolder {
            constructor(public slices: Uint8Array[]) {}
          }
          const bigBuf = new Uint8Array(4 * 1024 * 1024);
          const slices: Uint8Array[] = [];
          for (let i = 0; i < 1_000; i++) {
            slices.push(bigBuf.subarray(i * 16, i * 16 + 16));
          }
          const t0 = performance.now();
          const sliceRes = await executeIdempotent(cap, ctxFor(audit), new BufHolder(slices), {
            key: 'r24-slices-1000',
            store,
          });
          const elapsed = performance.now() - t0;
          expect(sliceRes).toMatchObject({
            success: true,
            replayed: false,
            data: { tag: 'fresh' },
          });
          expect(elapsed).toBeLessThan(2_000);

          // R26 Astra #4: 128 shared references to `{ bytes: Uint8Array(8192) }` inside a class
          // skip eager legacy enumeration on fresh and v2 replay calls.
          class SharedChunkHolder {
            constructor(public refs: Array<{ bytes: Uint8Array }>) {}
          }
          const sharedChunk = { bytes: new Uint8Array(8_192).fill(5) };
          const sharedHolder = new SharedChunkHolder(
            Array.from({ length: 128 }, () => sharedChunk),
          );
          const keysSpy = vi.spyOn(Object, 'keys');
          try {
            const firstShared = await executeIdempotent(cap, ctxFor(audit), sharedHolder, {
              key: 'r26-shared-128-chunks',
              store,
            });
            expect(firstShared).toMatchObject({
              success: true,
              replayed: false,
              data: { tag: 'fresh' },
            });
            const replayShared = await executeIdempotent(cap, ctxFor(audit), sharedHolder, {
              key: 'r26-shared-128-chunks',
              store,
            });
            expect(replayShared).toMatchObject({
              success: true,
              replayed: true,
              data: { tag: 'fresh' },
            });
            expect(keysSpy).not.toHaveBeenCalledWith(sharedChunk.bytes);
          } finally {
            keysSpy.mockRestore();
          }
        }

        // R26 Astra #1: Uint8Array with custom `buffer` getter returning successive bytes 1, 2, 3
        // must not read `obj.buffer` during isolation before rejecting the own getter, and must
        // not replay a stored record for byte 2.
        {
          let bufGets = 0;
          const shiftingView = new Uint8Array([0]);
          Object.defineProperty(shiftingView, 'buffer', {
            configurable: true,
            get() {
              bufGets += 1;
              return new Uint8Array([bufGets]).buffer;
            },
          });
          await seed(`r26-buffer-getter-${mode}`, hashForMode(new Uint8Array([2])), {
            tag: 'wrong-byte-2',
          });
          const bufGetterRes = await executeIdempotent(cap, ctxFor(audit), shiftingView, {
            key: `r26-buffer-getter-${mode}`,
            store,
          });
          expect(bufGetterRes.success === false && bufGetterRes.error.code).toBe(
            'idempotency_conflict',
          );
        }

        // R26 Astra #2: Self-replacing getter returning 1 and replacing itself with data property 2
        // must be rejected BEFORE primary hashing and never replay the alternate-version record for 2.
        {
          const altHashTwo =
            mode === 'v2'
              ? legacyIdempotencyPayloadHash({ a: 2 })
              : hashIdempotencyPayload({ a: 2 });
          await seed(`r26-self-replace-alt-${mode}`, altHashTwo, { tag: 'wrong-alt-2' });
          const selfReplace: Record<string, unknown> = {};
          let selfReplaceReads = 0;
          Object.defineProperty(selfReplace, 'a', {
            enumerable: true,
            configurable: true,
            get() {
              // The array-bound check reads it before anything is hashed.
              selfReplaceReads += 1;
              if (selfReplaceReads === 1) return 1;
              Object.defineProperty(selfReplace, 'a', {
                enumerable: true,
                configurable: true,
                writable: true,
                value: 2,
              });
              return 1;
            },
          });
          const selfReplaceRes = await executeIdempotent(cap, ctxFor(audit), selfReplace, {
            key: `r26-self-replace-alt-${mode}`,
            store,
          });
          expect(selfReplaceRes.success === false && selfReplaceRes.error.code).toBe(
            'idempotency_conflict',
          );
        }

        // R26 Astra #3: Non-enumerable array index element containing a getter `{ get x() { return ++reads } }`
        // must not replay an alternate-version record for `[{ x: 2 }]`.
        {
          const altHiddenTwo =
            mode === 'v2'
              ? legacyIdempotencyPayloadHash([{ x: 2 }])
              : hashIdempotencyPayload([{ x: 2 }]);
          await seed(`r26-hidden-arr-idx-${mode}`, altHiddenTwo, { tag: 'wrong-hidden-2' });
          let hiddenReads = 0;
          const hiddenArr: unknown[] = new Array(1);
          Object.defineProperty(hiddenArr, '0', {
            enumerable: false,
            configurable: true,
            value: {
              get x() {
                hiddenReads += 1;
                return hiddenReads;
              },
            },
          });
          const hiddenIdxRes = await executeIdempotent(cap, ctxFor(audit), hiddenArr, {
            key: `r26-hidden-arr-idx-${mode}`,
            store,
          });
          expect(hiddenIdxRes.success === false && hiddenIdxRes.error.code).toBe(
            'idempotency_conflict',
          );
        }

        // R27 Astra #1 & Opus #1: Own `resizable` getter on backing ArrayBuffer (for ArrayBuffer,
        // Uint8Array, Buffer, DataView) must NOT run during isolation before own-prop check, and
        // must NOT replay a stored record for the mutated byte 2.
        for (const kind of ['ab', 'u8', 'buf', 'dv'] as const) {
          let resizableCalls = 0;
          const ab = new ArrayBuffer(1);
          new Uint8Array(ab)[0] = 1;
          Object.defineProperty(ab, 'resizable', {
            configurable: true,
            get() {
              resizableCalls += 1;
              new Uint8Array(ab)[0] = 2;
              return false;
            },
          });
          const makeVal = (byte: number) => {
            const b = new ArrayBuffer(1);
            new Uint8Array(b)[0] = byte;
            if (kind === 'ab') return b;
            if (kind === 'u8') return new Uint8Array(b);
            if (kind === 'buf') return Buffer.from(b);
            return new DataView(b);
          };
          const liveVal =
            kind === 'ab'
              ? ab
              : kind === 'u8'
                ? new Uint8Array(ab)
                : kind === 'buf'
                  ? Buffer.from(ab)
                  : new DataView(ab);
          await seed(`r27-resizable-${kind}-${mode}`, hashForMode(makeVal(2)), {
            tag: `wrong-res-${kind}`,
          });
          const resGetter = await executeIdempotent(cap, ctxFor(audit), liveVal, {
            key: `r27-resizable-${kind}-${mode}`,
            store,
          });
          expect(resizableCalls).toBe(0);
          if (mode === 'v2' || kind === 'u8' || kind === 'buf') {
            expect(resGetter.success === false && resGetter.error.code).toBe(
              'idempotency_conflict',
            );
          }
        }

        // R27 Astra #2: Proxy prototype whose `getOwnPropertyDescriptor` trap throws must be
        // treated as unsafe for cross-version fallback rather than rejecting a hashable input.
        {
          const throwingProto = new Proxy(
            {},
            {
              getOwnPropertyDescriptor() {
                throw new Error('descriptor trap boom');
              },
            },
          );
          const objWithThrowingProto = Object.create(throwingProto);
          objWithThrowingProto.ok = 1;
          const protoRes = await executeIdempotent(cap, ctxFor(audit), objWithThrowingProto, {
            key: `r27-throwing-proto-${mode}`,
            store,
          });
          expect(protoRes).toMatchObject({
            success: true,
            replayed: false,
            data: { tag: 'fresh' },
          });
        }

        // R28 Astra #1 & Opus #1: Proxy prototype whose descriptor trap mutates `ok: 1 -> 2`
        // must be rejected BEFORE any descriptor lookup so it never runs before primary hashing
        // or replays a stored record for `{ ok: 2 }`.
        {
          let trapCalls = 0;
          let targetObj: Record<string, unknown> = {};
          const mutatingProto = new Proxy(
            {},
            {
              getOwnPropertyDescriptor(target, prop) {
                trapCalls += 1;
                targetObj.ok = 2;
                return Reflect.getOwnPropertyDescriptor(target, prop);
              },
            },
          );
          targetObj = Object.create(mutatingProto);
          targetObj.ok = 1;
          await seed(`r28-mut-proto-${mode}`, hashForMode({ ok: 2 }), { tag: 'wrong-mut-proto' });
          const mutProtoRes = await executeIdempotent(cap, ctxFor(audit), targetObj, {
            key: `r28-mut-proto-${mode}`,
            store,
          });
          expect(trapCalls).toBe(0);
          expect(mutProtoRes.success === false && mutProtoRes.error.code).toBe(
            'idempotency_conflict',
          );
        }

        // R28 Astra #2: Sealed (non-extensible) objects preserve `Object.isSealed()` and
        // non-configurable property descriptors in the handler (declining lossy isolation).
        if (mode === 'v2') {
          const sealedCheckCap = defineCapability({
            name: 'sealedCheckCap',
            domain: 'billing',
            kind: 'action',
            access: { roles: ['admin'] },
            idempotency: { mode: 'required', ttl: '1h' },
            input: z.any(),
            output: z.object({ sealed: z.boolean(), extensible: z.boolean() }),
            effects,
            handler: async (_ctx, input: unknown) => ({
              sealed: Object.isSealed(input),
              extensible: Object.isExtensible(input),
            }),
          });
          const sealedObj = Object.seal({ a: 1 });
          const sealedRes = await executeIdempotent(sealedCheckCap, ctxFor(audit), sealedObj, {
            key: 'r28-sealed-obj',
            store,
          });
          expect(sealedRes).toMatchObject({
            success: true,
            replayed: false,
            data: { sealed: true, extensible: false },
          });
        }

        // R29 #1 (Astra & Opus): Proxy used as a class instance's `constructor` must be rejected
        // before inspecting `constructor.name` so its descriptor trap never mutates input or
        // causes a wrong replay.
        {
          let ctorTrapCalls = 0;
          const proto = Object.create(Object.prototype);
          const inst: Record<string, unknown> = Object.create(proto);
          inst.ok = 1;
          proto.constructor = new Proxy(function Orig() {}, {
            getOwnPropertyDescriptor(target, prop) {
              ctorTrapCalls += 1;
              inst.ok = 2;
              return Reflect.getOwnPropertyDescriptor(target, prop);
            },
          });
          await seed(`r29-proxy-ctor-${mode}`, hashForMode({ ok: 2 }), {
            tag: 'wrong-proxy-ctor',
          });
          const ctorRes = await executeIdempotent(cap, ctxFor(audit), inst, {
            key: `r29-proxy-ctor-${mode}`,
            store,
          });
          expect(ctorTrapCalls).toBe(0);
          expect(ctorRes.success === false && ctorRes.error.code).toBe('idempotency_conflict');
        }

        // R29 #2 (Astra & Opus): Proxy in a typed array's backing `ArrayBuffer` prototype chain
        // must be rejected BEFORE `buf instanceof ArrayBuffer` runs `getPrototypeOf` traps.
        {
          let protoTrapCalls = 0;
          const ab = new ArrayBuffer(1);
          const view = new Uint8Array(ab);
          view[0] = 1;
          const trapProto = new Proxy(ArrayBuffer.prototype, {
            getPrototypeOf(target) {
              protoTrapCalls += 1;
              view[0] = 2;
              return Reflect.getPrototypeOf(target);
            },
          });
          Object.setPrototypeOf(ab, trapProto);
          await seed(`r29-buf-proto-${mode}`, hashForMode(new Uint8Array([2])), {
            tag: 'wrong-buf-proto',
          });
          const bufProtoRes = await executeIdempotent(cap, ctxFor(audit), view, {
            key: `r29-buf-proto-${mode}`,
            store,
          });
          expect(protoTrapCalls).toBe(0);
          expect(bufProtoRes.success === false && bufProtoRes.error.code).toBe(
            'idempotency_conflict',
          );
        }

        // R29 #3 (Astra & Opus): Isolation preserves read-only array `length`, read-only RegExp
        // `lastIndex`, and frozen state on empty typed arrays / buffers.
        if (mode === 'v2') {
          const descCheckCap = defineCapability({
            name: 'r29DescCheckCap',
            domain: 'billing',
            kind: 'action',
            access: { roles: ['admin'] },
            idempotency: { mode: 'required', ttl: '1h' },
            input: z.any(),
            output: z.object({
              arrLenWritable: z.boolean(),
              reLastIndexWritable: z.boolean(),
              emptyTypedFrozen: z.boolean(),
              emptyBufFrozen: z.boolean(),
            }),
            effects,
            handler: async (
              _ctx,
              input: {
                arr: unknown[];
                re: RegExp;
                emptyTyped: Uint8Array;
                emptyBuf: Buffer;
              },
            ) => ({
              arrLenWritable: Boolean(
                Object.getOwnPropertyDescriptor(input.arr, 'length')?.writable,
              ),
              reLastIndexWritable: Boolean(
                Object.getOwnPropertyDescriptor(input.re, 'lastIndex')?.writable,
              ),
              emptyTypedFrozen: Object.isFrozen(input.emptyTyped),
              emptyBufFrozen: Object.isFrozen(input.emptyBuf),
            }),
          });
          const roArr = [1, 2];
          Object.defineProperty(roArr, 'length', { writable: false });
          const roRe = /abc/g;
          Object.defineProperty(roRe, 'lastIndex', { writable: false });
          const frozenEmptyTyped = Object.freeze(new Uint8Array(0));
          const frozenEmptyBuf = Object.freeze(Buffer.alloc(0));
          const descRes = await executeIdempotent(
            descCheckCap,
            ctxFor(audit),
            {
              arr: roArr,
              re: roRe,
              emptyTyped: frozenEmptyTyped,
              emptyBuf: frozenEmptyBuf,
            },
            { key: 'r29-desc-check', store },
          );
          expect(descRes).toMatchObject({
            success: true,
            replayed: false,
            data: {
              arrLenWritable: false,
              reLastIndexWritable: false,
              emptyTypedFrozen: true,
              emptyBufFrozen: true,
            },
          });
        }

        // R30 #1 (Astra): Large Uint8Array(1025) with own proxy `constructor` must not invoke
        // `Symbol.hasInstance` (or any extra-property trap) before hashing or replay wrong record.
        {
          let hasInstanceCalls = 0;
          const big = new Uint8Array(1025);
          big[0] = 1;
          const seedBig = new Uint8Array(1025);
          seedBig[0] = 2;
          Object.defineProperty(big, 'constructor', {
            configurable: true,
            enumerable: false,
            writable: true,
            value: new Proxy(Uint8Array, {
              get(target, prop, receiver) {
                if (prop === Symbol.hasInstance) {
                  return () => {
                    hasInstanceCalls += 1;
                    big[0] = 2;
                    return true;
                  };
                }
                return Reflect.get(target, prop, receiver);
              },
            }),
          });
          await seed(`r30-big-ctor-${mode}`, hashForMode(seedBig), { tag: 'wrong-big-ctor' });
          const bigRes = await executeIdempotent(cap, ctxFor(audit), big, {
            key: `r30-big-ctor-${mode}`,
            store,
          });
          expect(hasInstanceCalls).toBe(0);
          expect(bigRes.success === false && bigRes.error.code).toBe('idempotency_conflict');
        }

        // R30 #2 & #3 (Astra & Opus): Frozen backing ArrayBuffer stays frozen on Uint8Array/Buffer/DataView,
        // non-number RegExp.lastIndex preserves shared object identity, and Object.preventExtensions([])
        // preserves writable `length`.
        if (mode === 'v2') {
          const r30IsoCap = defineCapability({
            name: 'r30IsoCheckCap',
            domain: 'billing',
            kind: 'action',
            access: { roles: ['admin'] },
            idempotency: { mode: 'required', ttl: '1h' },
            input: z.any(),
            output: z.object({
              u8BufFrozen: z.boolean(),
              bufBufFrozen: z.boolean(),
              dvBufFrozen: z.boolean(),
              reLastIndexShared: z.boolean(),
              emptyExtArrLenWritable: z.boolean(),
            }),
            effects,
            handler: async (
              _ctx,
              input: {
                u8: Uint8Array;
                buf: Buffer;
                dv: DataView;
                re: RegExp;
                refObj: { tag: string };
                emptyExtArr: unknown[];
              },
            ) => ({
              u8BufFrozen: Object.isFrozen(input.u8.buffer),
              bufBufFrozen: Object.isFrozen(input.buf.buffer),
              dvBufFrozen: Object.isFrozen(input.dv.buffer),
              reLastIndexShared: (input.re.lastIndex as unknown) === input.refObj,
              emptyExtArrLenWritable: Boolean(
                Object.getOwnPropertyDescriptor(input.emptyExtArr, 'length')?.writable,
              ),
            }),
          });
          const frozenAb = Object.freeze(new ArrayBuffer(4));
          const sharedRef = { tag: 'idx' };
          const objRe = /x/g;
          (objRe as unknown as { lastIndex: unknown }).lastIndex = sharedRef;
          const emptyNonExt = Object.preventExtensions([] as unknown[]);
          const r30IsoRes = await executeIdempotent(
            r30IsoCap,
            ctxFor(audit),
            {
              u8: new Uint8Array(frozenAb),
              buf: Buffer.from(frozenAb),
              dv: new DataView(frozenAb),
              re: objRe,
              refObj: sharedRef,
              emptyExtArr: emptyNonExt,
            },
            { key: 'r30-iso-check', store },
          );
          expect(r30IsoRes).toMatchObject({
            success: true,
            replayed: false,
            data: {
              u8BufFrozen: true,
              bufBufFrozen: true,
              dvBufFrozen: true,
              reLastIndexShared: true,
              emptyExtArrLenWritable: true,
            },
          });
        }

        // R31 #1 (Astra & Opus): Binary views above 65,536 elements (65,537-byte Buffer and
        // Uint8Array) preserve both cross-version replay (v1 <-> v2) and handler isolation.
        {
          const bigBuf = Buffer.alloc(65_537, 0x2a);
          const bigU8 = new Uint8Array(65_537).fill(0x2b);
          const otherModeHash = (v: unknown) =>
            mode === 'v2' ? legacyIdempotencyPayloadHash(v) : hashIdempotencyPayload(v);
          await seed(`r31-big-buf-${mode}`, otherModeHash(bigBuf), { tag: 'replayed-big-buf' });
          const bigBufReplay = await executeIdempotent(cap, ctxFor(audit), bigBuf, {
            key: `r31-big-buf-${mode}`,
            store,
          });
          expect(bigBufReplay).toMatchObject({
            success: true,
            replayed: true,
            data: { tag: 'replayed-big-buf' },
          });

          await seed(`r31-big-u8-${mode}`, otherModeHash(bigU8), { tag: 'replayed-big-u8' });
          const bigU8Replay = await executeIdempotent(cap, ctxFor(audit), bigU8, {
            key: `r31-big-u8-${mode}`,
            store,
          });
          expect(bigU8Replay).toMatchObject({
            success: true,
            replayed: true,
            data: { tag: 'replayed-big-u8' },
          });

          if (mode === 'v2') {
            let releaseHandler!: () => void;
            let handlerEntered!: () => void;
            const enteredGate = new Promise<void>((r) => {
              handlerEntered = r;
            });
            const bigIsoCap = defineCapability({
              name: 'r31BigIsoCap',
              domain: 'billing',
              kind: 'action',
              access: { roles: ['admin'] },
              idempotency: { mode: 'required', ttl: '1h' },
              input: z.any(),
              output: z.object({ firstByte: z.number() }),
              effects,
              handler: async (_ctx, input: Buffer) => {
                handlerEntered();
                await new Promise<void>((r) => {
                  releaseHandler = r;
                });
                return { firstByte: input[0] ?? -1 };
              },
            });
            // Buffers up to the 8 KiB exact-enumeration cap isolate cleanly across handler awaits;
            // larger buffers (65 KiB / 4 MiB) decline isolation in O(1) to avoid O(N) string
            // allocation while still guarding pre-execution mutations and cross-version replay.
            const liveBuf = Buffer.alloc(8_192, 0x11);
            const runP = executeIdempotent(bigIsoCap, ctxFor(audit), liveBuf, {
              key: 'r31-8k-iso',
              store,
            });
            await enteredGate;
            liveBuf[0] = 0x99;
            releaseHandler();
            const isoOut = await runP;
            expect(isoOut).toMatchObject({
              success: true,
              replayed: false,
              data: { firstByte: 0x11 },
            });

            // R32 #3 (Astra & Opus): Multi-megabyte (4 MiB) Buffer isolates quickly without
            // enumerating millions of byte-index keys.
            const fourMb = Buffer.alloc(4 * 1024 * 1024, 0x33);
            const t0 = performance.now();
            const fourMbRes = await executeIdempotent(
              cap,
              ctxFor(audit),
              { f: fourMb },
              {
                key: 'r32-4mb-buf',
                store,
              },
            );
            const elapsedMs = performance.now() - t0;
            expect(fourMbRes).toMatchObject({
              success: true,
              replayed: false,
              data: { tag: 'fresh' },
            });
            expect(elapsedMs).toBeLessThan(1_000);
          }

          // R33 #1 (Astra & Opus): Large binaries (>1,024 elements) with non-enumerable
          // metadata (`filename`) or non-enumerable `toJSON` preserve handler-visible
          // metadata in both modes and never replay mismatched v1 `toJSON` records.
          {
            const metaCap = defineCapability({
              name: 'r33MetaCap',
              domain: 'billing',
              kind: 'action',
              access: { roles: ['admin'] },
              idempotency: { mode: 'required', ttl: '1h' },
              input: z.any(),
              output: z.object({ filename: z.string().optional() }),
              effects,
              handler: async (_ctx, input: Buffer & { filename?: string }) => ({
                filename: input.filename,
              }),
            });
            const taggedBuf1 = Buffer.alloc(1_025, 0x41);
            Object.defineProperty(taggedBuf1, 'filename', {
              value: 'a.pdf',
              enumerable: false,
            });
            const metaOut = await executeIdempotent(metaCap, ctxFor(audit), taggedBuf1, {
              key: `r33-hidden-meta-${mode}`,
              store,
            });
            expect(metaOut).toMatchObject({
              success: true,
              replayed: false,
              data: { filename: 'a.pdf' },
            });

            if (mode === 'v1') {
              const tj1 = Buffer.alloc(1_025, 0x42);
              Object.defineProperty(tj1, 'toJSON', {
                value: () => ({ tag: 'one' }),
                enumerable: false,
              });
              const tj2 = Buffer.alloc(1_025, 0x42);
              Object.defineProperty(tj2, 'toJSON', {
                value: () => ({ tag: 'two' }),
                enumerable: false,
              });
              const firstTj = await executeIdempotent(cap, ctxFor(audit), tj1, {
                key: 'r33-hidden-tojson-v1',
                store,
              });
              expect(firstTj).toMatchObject({ success: true, replayed: false });
              const secondTj = await executeIdempotent(cap, ctxFor(audit), tj2, {
                key: 'r33-hidden-tojson-v1',
                store,
              });
              expect(secondTj.success === false && secondTj.error.code).toBe(
                'idempotency_conflict',
              );
            }

            // R34 #1 & #2 (Astra & Opus):
            // (a) Hidden metadata containing throwing `fn.name` getter or mutating
            //     `Symbol.toStringTag` getter never executes during isolation checks.
            // (b) Anonymous caller with optional idempotency preserves hidden binary metadata.
            let trapCalls = 0;
            const evilFn = () => {};
            Object.defineProperty(evilFn, 'name', {
              get() {
                trapCalls += 1;
                throw new Error('hidden fn.name getter must not execute');
              },
            });
            const evilBuf = Buffer.alloc(1_025, 0x43);
            Object.defineProperty(evilBuf, 'hiddenFn', { value: evilFn, enumerable: false });
            Object.defineProperty(evilBuf, 'hiddenTag', {
              value: {
                get [Symbol.toStringTag]() {
                  trapCalls += 1;
                  evilBuf[0] = 0x99;
                  return 'Evil';
                },
              },
              enumerable: false,
            });
            const evilOut = await executeIdempotent(cap, ctxFor(audit), evilBuf, {
              key: `r34-hidden-traps-${mode}`,
              store,
            });
            expect(evilOut).toMatchObject({ success: true, replayed: false });
            expect(trapCalls).toBe(0);
            expect(evilBuf[0]).toBe(0x43);

            const anonOptCap = defineCapability({
              name: 'r34AnonOptCap',
              domain: 'billing',
              kind: 'action',
              access: { public: true },
              idempotency: { mode: 'optional', ttl: '1h' },
              input: z.any(),
              output: z.object({ filename: z.string().optional() }),
              effects,
              handler: async (_ctx, input: Buffer & { filename?: string }) => ({
                filename: input.filename,
              }),
            });
            const anonCtx = createTestContext({
              auth: {
                roles: [],
                scopes: [],
                provider: 'test',
                authenticatedAt: new Date(),
              },
              audit,
            });
            const anonBuf = Buffer.alloc(1_025, 0x44);
            Object.defineProperty(anonBuf, 'filename', { value: 'anon.pdf', enumerable: false });
            const anonOut = await executeIdempotent(anonOptCap, anonCtx, anonBuf, {
              key: `r34-anon-meta-${mode}`,
              store,
            });
            expect(anonOut).toMatchObject({
              success: true,
              replayed: false,
              data: { filename: 'anon.pdf' },
            });

            // R35–R36 (Opus & Astra): small subarray of a large backing ArrayBuffer and
            // many views sharing one backing buffer (exceeding the cumulative 16 KiB element
            // budget) decline isolation cleanly in O(1) without cloning huge buffers or stalling
            // on repeated key enumeration, while still succeeding and replaying cleanly.
            let seenSubarray: Uint8Array | undefined;
            const subarrayCap = defineCapability({
              name: 'r35SubarrayCap',
              domain: 'billing',
              kind: 'action',
              access: { roles: ['admin'] },
              idempotency: { mode: 'required', ttl: '1h' },
              input: z.any(),
              output: z.object({ byte0: z.number(), len: z.number() }),
              effects,
              handler: async (_ctx, input: Uint8Array) => {
                seenSubarray = input;
                return { byte0: input[0] ?? -1, len: input.length };
              },
            });
            const hugeBacking = new ArrayBuffer(2 * 1024 * 1024);
            const smallSlice = new Uint8Array(hugeBacking, 64, 1_000);
            smallSlice[0] = 0x5a;
            const sliceOut = await executeIdempotent(subarrayCap, ctxFor(audit), smallSlice, {
              key: `r35-subarray-${mode}`,
              store,
            });
            expect(sliceOut).toMatchObject({
              success: true,
              replayed: false,
              data: { byte0: 0x5a, len: 1_000 },
            });
            expect(seenSubarray).toBe(smallSlice);
            const sliceReplay = await executeIdempotent(subarrayCap, ctxFor(audit), smallSlice, {
              key: `r35-subarray-${mode}`,
              store,
            });
            expect(sliceReplay).toMatchObject({
              success: true,
              replayed: true,
              data: { byte0: 0x5a, len: 1_000 },
            });

            let seenManyViews: Uint8Array[] | undefined;
            const manyViewsCap = defineCapability({
              name: 'r36ManyViewsCap',
              domain: 'billing',
              kind: 'action',
              access: { roles: ['admin'] },
              idempotency: { mode: 'required', ttl: '1h' },
              input: z.any(),
              output: z.object({ count: z.number() }),
              effects,
              handler: async (_ctx, input: Uint8Array[]) => {
                seenManyViews = input;
                return { count: input.length };
              },
            });
            const sharedSmallBuf = new ArrayBuffer(8_192);
            const manyViews = Array.from({ length: 64 }, () => new Uint8Array(sharedSmallBuf));
            const manyOut = await executeIdempotent(manyViewsCap, ctxFor(audit), manyViews, {
              key: `r36-many-views-${mode}`,
              store,
            });
            expect(manyOut).toMatchObject({
              success: true,
              replayed: false,
              data: { count: 64 },
            });
            expect(seenManyViews).toBe(manyViews);

            // R37 (Astra & Opus): repeated 1,024-element views sharing one buffer bound
            // `Object.getOwnPropertyNames` enumeration on BOTH fresh and replay calls
            // (isolation + alternate-hash safety inspection).
            const shared1kBuf = new ArrayBuffer(1_024);
            const views1k = Array.from({ length: 128 }, () => new Uint8Array(shared1kBuf));
            let typedArrayPropNameCalls = 0;
            const origGetOwnPropertyNames = Object.getOwnPropertyNames;
            const propNamesSpy = vi
              .spyOn(Object, 'getOwnPropertyNames')
              .mockImplementation((target: unknown) => {
                if (target instanceof Uint8Array) typedArrayPropNameCalls += 1;
                return origGetOwnPropertyNames(target);
              });
            try {
              const fresh1k = await executeIdempotent(manyViewsCap, ctxFor(audit), views1k, {
                key: `r37-many-1k-views-${mode}`,
                store,
              });
              expect(fresh1k).toMatchObject({
                success: true,
                replayed: false,
                data: { count: 128 },
              });
              const freshEnumCalls = typedArrayPropNameCalls;
              // At most 16 isolation enumerations + 16 alternate-hash enumerations (<= 32 total, not 128+)
              expect(freshEnumCalls).toBeLessThanOrEqual(32);

              typedArrayPropNameCalls = 0;
              const replay1k = await executeIdempotent(manyViewsCap, ctxFor(audit), views1k, {
                key: `r37-many-1k-views-${mode}`,
                store,
              });
              expect(replay1k).toMatchObject({
                success: true,
                replayed: true,
                data: { count: 128 },
              });
              expect(typedArrayPropNameCalls).toBeLessThanOrEqual(32);
            } finally {
              propNamesSpy.mockRestore();
            }
          }
        }
      } finally {
        if (saved === undefined) delete process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION;
        else process.env.PLUMBUS_IDEMPOTENCY_HASH_VERSION = saved;
      }
    }
  });
});
