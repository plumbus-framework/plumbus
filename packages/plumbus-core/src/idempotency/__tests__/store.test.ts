import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { IdempotencyAbortedError, IdempotencyInProgressError } from '../../errors/index.js';
import {
  buildIdempotencyStoreKey,
  canonicalIdempotencyJson,
  createInMemoryIdempotencyStore,
  createPostgresIdempotencyStore,
  decodeIdempotencyResult,
  encodeIdempotencyResult,
  hashIdempotencyPayload,
  idempotencyEntity,
  idempotencyKeysTable,
  idempotencyStoreKeyCapability,
  isInMemoryIdempotencyStore,
  parseIdempotencyTtl,
  sweepExpiredIdempotencyKeys,
} from '../index.js';
import { getTableName } from 'drizzle-orm';
import { collectSchemas } from '../../data/index.js';

describe('hashIdempotencyPayload', () => {
  it('returns the SHA-256 hex of the canonical JSON, independent of key order', () => {
    const a = hashIdempotencyPayload({ b: 2, a: { d: 1, c: [3, { f: 1, e: 2 }] } });
    const b = hashIdempotencyPayload({ a: { c: [3, { e: 2, f: 1 }], d: 1 }, b: 2 });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(
      createHash('sha256').update('{"a":{"c":[3,{"e":2,"f":1}],"d":1},"b":2}').digest('hex'),
    );
    expect(canonicalIdempotencyJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  it('distinguishes different inputs', () => {
    expect(hashIdempotencyPayload({ amount: 1 })).not.toBe(hashIdempotencyPayload({ amount: 2 }));
    expect(hashIdempotencyPayload(undefined)).toBe(hashIdempotencyPayload(undefined));
  });

  it('hashes Dates by their instant: different dates differ, the same date matches', () => {
    const jan = hashIdempotencyPayload({ at: new Date('2026-01-01T00:00:00Z') });
    expect(jan).toBe(hashIdempotencyPayload({ at: new Date('2026-01-01T00:00:00Z') }));
    expect(jan).not.toBe(hashIdempotencyPayload({ at: new Date('2026-06-01T00:00:00Z') }));
    expect(canonicalIdempotencyJson({ at: new Date('2026-01-01T00:00:00Z') })).toBe(
      '{"at":{"$date":"2026-01-01T00:00:00.000Z"}}',
    );
    expect(canonicalIdempotencyJson(new Date(Number.NaN))).toBe('{"$date":null}');
  });

  it('hashes bigints without throwing and never collides tagged values with plain data', () => {
    expect(() => hashIdempotencyPayload({ cents: 10n })).not.toThrow();
    expect(hashIdempotencyPayload({ cents: 10n })).not.toBe(hashIdempotencyPayload({ cents: 11n }));
    expect(hashIdempotencyPayload({ cents: 10n })).not.toBe(
      hashIdempotencyPayload({ cents: '10' }),
    );
    expect(hashIdempotencyPayload({ cents: 10n })).not.toBe(
      hashIdempotencyPayload({ cents: { $bigint: '10' } }),
    );
    expect(hashIdempotencyPayload(new Date('2026-01-01T00:00:00Z'))).not.toBe(
      hashIdempotencyPayload('2026-01-01T00:00:00.000Z'),
    );
    expect(hashIdempotencyPayload(new Date('2026-01-01T00:00:00Z'))).not.toBe(
      hashIdempotencyPayload({ $date: '2026-01-01T00:00:00.000Z' }),
    );
  });

  it('hashes Map and Set by sorted entries and non-finite numbers distinctly', () => {
    expect(
      hashIdempotencyPayload(
        new Map([
          ['a', 1],
          ['b', 2],
        ]),
      ),
    ).toBe(
      hashIdempotencyPayload(
        new Map([
          ['b', 2],
          ['a', 1],
        ]),
      ),
    );
    expect(hashIdempotencyPayload(new Set([1, 2]))).toBe(hashIdempotencyPayload(new Set([2, 1])));
    expect(hashIdempotencyPayload(new Set([1]))).not.toBe(hashIdempotencyPayload(new Set([2])));
    expect(hashIdempotencyPayload(Number.NaN)).not.toBe(hashIdempotencyPayload(null));
  });

  it('throws a TypeError on circular references instead of overflowing the stack', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => hashIdempotencyPayload(cyclic)).toThrow(TypeError);
    const shared = { v: 1 };
    expect(() => hashIdempotencyPayload({ a: shared, b: shared })).not.toThrow();
  });
});

describe('buildIdempotencyStoreKey', () => {
  it('combines the canonical capability name, tenant, user and key as a JSON array', () => {
    const principal = { userId: 'u1', tenantId: 't1' };
    expect(buildIdempotencyStoreKey({ domain: 'billing', name: 'charge' }, principal, 'k')).toBe(
      '["billing.charge","t1","u1","k"]',
    );
    expect(buildIdempotencyStoreKey('billing.charge', principal, 'k')).toBe(
      '["billing.charge","t1","u1","k"]',
    );
    expect(buildIdempotencyStoreKey('billing.charge', { userId: 'u1' }, 'k')).toBe(
      '["billing.charge",null,"u1","k"]',
    );
    expect(idempotencyStoreKeyCapability(buildIdempotencyStoreKey('a.b:c', principal, 'k'))).toBe(
      'a.b:c',
    );
    expect(idempotencyStoreKeyCapability('plain-key')).toBeUndefined();
  });

  it('never collides when a part contains a separator', () => {
    const a = buildIdempotencyStoreKey('billing.charge', { userId: 'acct' }, 'east:order42');
    const b = buildIdempotencyStoreKey('billing.charge', { userId: 'acct:east' }, 'order42');
    expect(a).not.toBe(b);
    // An empty tenant is not a missing one.
    expect(buildIdempotencyStoreKey('c.d', { tenantId: '', userId: 'u' }, 'k')).not.toBe(
      buildIdempotencyStoreKey('c.d', { userId: 'u' }, 'k'),
    );
  });

  it('keeps principals with separator characters independent in the in-memory store', async () => {
    const store = createInMemoryIdempotencyStore();
    const first = { userId: 'acct' };
    const second = { userId: 'acct:east' };
    const keyA = buildIdempotencyStoreKey('billing.charge', first, 'east:order42');
    const keyB = buildIdempotencyStoreKey('billing.charge', second, 'order42');
    expect((await store.claim(keyA, 'h', first)).status).toBe('new');
    await store.complete(keyA, { charged: 'acct' });
    const claimB = await store.claim(keyB, 'h', second);
    expect(claimB.status).toBe('new');
    await store.complete(keyB, { charged: 'acct:east' });
    const replayA = await store.claim(keyA, 'h', first);
    const replayB = await store.claim(keyB, 'h', second);
    expect(replayA.status === 'replay' && replayA.record.result).toEqual({ charged: 'acct' });
    expect(replayB.status === 'replay' && replayB.record.result).toEqual({ charged: 'acct:east' });
  });
});

describe('encodeIdempotencyResult / decodeIdempotencyResult', () => {
  const roundTrip = (value: unknown) =>
    decodeIdempotencyResult(JSON.parse(JSON.stringify(encodeIdempotencyResult(value))));

  it('round-trips values JSON cannot represent with their types', () => {
    const value = {
      at: new Date('2026-01-01T00:00:00Z'),
      invalid: new Date(Number.NaN),
      cents: 12345678901234567890n,
      byId: new Map<unknown, unknown>([
        ['b', 1],
        [2n, new Set(['x'])],
      ]),
      tags: new Set([3, 1]),
      missing: undefined,
      list: [undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
      nested: { $date: 'plain data', $$x: 1, $bigint: '1', other: null },
    };
    const back = roundTrip(value) as typeof value;
    expect(back.at).toBeInstanceOf(Date);
    expect(back.at.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(Number.isNaN(back.invalid.getTime())).toBe(true);
    expect(back.cents).toBe(12345678901234567890n);
    expect(back.byId).toEqual(value.byId);
    expect([...back.byId.keys()]).toEqual(['b', 2n]);
    expect(back.tags).toEqual(new Set([3, 1]));
    expect(Object.hasOwn(back, 'missing')).toBe(true);
    expect(back.missing).toBeUndefined();
    expect(back.list).toEqual([
      undefined,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]);
    expect(back.nested).toEqual(value.nested);
    expect(roundTrip(undefined)).toBeUndefined();
    expect(roundTrip(7n)).toBe(7n);
    expect(roundTrip({ $date: 'x' })).toEqual({ $date: 'x' });
  });

  it('keeps __proto__ as data and throws a TypeError on a circular reference', () => {
    const data = JSON.parse('{"__proto__":{"polluted":true}}');
    const back = roundTrip(data) as Record<string, unknown>;
    expect(Object.getPrototypeOf(back)).toBe(Object.prototype);
    expect(Object.hasOwn(back, '__proto__')).toBe(true);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => encodeIdempotencyResult(cyclic)).toThrow(TypeError);
  });
});

describe('createPostgresIdempotencyStore acquire timeout', () => {
  /** A drizzle-like handle whose every query never settles (no pool connection ever frees). */
  function hungDb(): never {
    const builder: unknown = new Proxy(() => builder, {
      get: (_target, prop) =>
        prop === 'then' ? (_resolve: unknown, _reject: unknown) => undefined : () => builder,
      apply: () => builder,
    });
    return builder as never;
  }

  it('fails a claim with a retryable store-unavailable error instead of hanging', async () => {
    const store = createPostgresIdempotencyStore(hungDb(), {
      acquireTimeoutMs: 40,
      logger: { warn: vi.fn() },
    });
    const started = Date.now();
    const error = await store
      .claim('k', 'h', { userId: 'u1' })
      .then(() => undefined)
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(IdempotencyInProgressError);
    expect((error as IdempotencyInProgressError).metadata).toMatchObject({
      retryable: true,
      reason: 'idempotency_store_unavailable',
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('does not emit unhandledRejection when a timed-out DB query rejects later', async () => {
    let rejectQuery: ((err: Error) => void) | undefined;
    const lateRejectDb = (): never => {
      const builder: unknown = new Proxy(() => builder, {
        get: (_target, prop) =>
          prop === 'then'
            ? (_resolve: unknown, reject: (err: Error) => void) => {
                rejectQuery = reject;
              }
            : () => builder,
        apply: () => builder,
      });
      return builder as never;
    };

    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const store = createPostgresIdempotencyStore(lateRejectDb(), {
        acquireTimeoutMs: 25,
        logger: { warn: vi.fn() },
      });
      await expect(store.claim('k', 'h', { userId: 'u1' })).rejects.toBeInstanceOf(
        IdempotencyInProgressError,
      );
      rejectQuery?.(new Error('late socket reset'));
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('parseIdempotencyTtl', () => {
  it('parses s/m/h/d durations and rejects anything else', () => {
    expect(parseIdempotencyTtl('45s')).toBe(45_000);
    expect(parseIdempotencyTtl('24h')).toBe(86_400_000);
    expect(parseIdempotencyTtl('1 day')).toBeUndefined();
  });
});

describe('createInMemoryIdempotencyStore', () => {
  const principal = { userId: 'u1', tenantId: 't1' };

  it('is recognised as in-memory', () => {
    expect(isInMemoryIdempotencyStore(createInMemoryIdempotencyStore())).toBe(true);
    expect(
      isInMemoryIdempotencyStore({
        claim: async () => ({ status: 'new' }),
        complete: async () => {},
        abort: async () => {},
      }),
    ).toBe(false);
  });

  it('keeps the correlation ID of the completing call', async () => {
    const store = createInMemoryIdempotencyStore();
    await store.claim('k', 'h', principal);
    await store.complete('k', { ok: true }, { correlationId: 'corr-1' });
    const replay = await store.claim('k', 'h', principal);
    expect(replay.status === 'replay' && replay.record.correlationId).toBe('corr-1');
  });

  it('rejects waiters with the retryable structured IdempotencyAbortedError', async () => {
    const store = createInMemoryIdempotencyStore();
    await store.claim('k', 'h', principal);
    const waiting = await store.claim('k', 'h', principal);
    await store.abort('k');
    if (waiting.status !== 'in-flight') throw new Error('expected in-flight');
    const error = await waiting.wait.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(IdempotencyAbortedError);
    expect((error as IdempotencyAbortedError).code).toBe('conflict');
    expect((error as IdempotencyAbortedError).metadata?.retryable).toBe(true);
  });

  it('gives each claim a lease token and ignores complete/abort with another token', async () => {
    const store = createInMemoryIdempotencyStore();
    const claim = await store.claim('k', 'h', principal);
    if (claim.status !== 'new') throw new Error('expected new');
    expect(typeof claim.leaseToken).toBe('string');
    await store.abort('k', { leaseToken: 'someone-else' });
    await store.complete('k', { stale: true }, { leaseToken: 'someone-else' });
    expect((await store.claim('k', 'h', principal)).status).toBe('in-flight');
    await store.complete('k', { ok: true }, { leaseToken: claim.leaseToken });
    const replay = await store.claim('k', 'h', principal);
    expect(replay.status === 'replay' && replay.record.result).toEqual({ ok: true });
  });
});

describe('idempotencyEntity', () => {
  it('maps to the plumbus_idempotency_key table with a unique store key', () => {
    expect(getTableName(idempotencyKeysTable)).toBe('plumbus_idempotency_key');
    expect(idempotencyEntity.tenantScoped).toBe(false);
    expect(idempotencyEntity.indexes).toContainEqual({ columns: ['storeKey'], unique: true });
    expect(idempotencyEntity.indexes).toContainEqual(['leaseExpiresAt']);
    expect(Object.isFrozen(idempotencyEntity)).toBe(true);
  });

  it('sweepExpiredIdempotencyKeys deletes in bounded batches until a partial batch returns', async () => {
    const batchResults = [[{ id: '1' }, { id: '2' }], [{ id: '3' }, { id: '4' }], [{ id: '5' }]];
    let calls = 0;
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: () => ({ __subquery: true }),
          }),
        }),
      }),
      delete: () => ({
        where: () => ({
          returning: async () => batchResults[calls++] ?? [],
        }),
      }),
    };

    const deleted = await sweepExpiredIdempotencyKeys(fakeDb as never, { batchSize: 2 });
    expect(deleted).toBe(5);
    expect(calls).toBe(3);
  });

  it('is opt-in: the framework schema does not include its table', () => {
    const tables = Object.values(collectSchemas([])).map((table) => getTableName(table));
    expect(tables).not.toContain('plumbus_idempotency_key');
    const withEntity = Object.values(collectSchemas([idempotencyEntity])).map((table) =>
      getTableName(table),
    );
    expect(withEntity).toContain('plumbus_idempotency_key');
  });
});
