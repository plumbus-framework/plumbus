import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import {
  IdempotencyConfigError,
  IdempotencyConflictError,
  PlumbusError,
} from '../../errors/index.js';
import { createInMemoryIdempotencyStore, type IdempotencyStore } from '../../idempotency/index.js';
import { createTestContext, mockAudit, type MockAuditService } from '../../testing/index.js';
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
    expect(claim).not.toHaveBeenCalled();
    expect(runs.count).toBe(0);
  });
});
