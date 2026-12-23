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
  type IdempotencyStore,
} from '../../idempotency/index.js';
import { createTestContext, type MockAuditService, mockAudit } from '../../testing/index.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { TransactionScope } from '../../types/context.js';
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
