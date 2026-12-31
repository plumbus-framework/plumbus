import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  IdempotencyAbortedError,
  IdempotencyInProgressError,
  IdempotencyPayloadError,
} from '../../errors/index.js';
import {
  buildIdempotencyStoreKey,
  canonicalIdempotencyJson,
  createInMemoryIdempotencyStore,
  createPostgresIdempotencyStore,
  decodeIdempotencyResult,
  encodeIdempotencyResult,
  hashIdempotencyPayload,
  IDEMPOTENCY_PAYLOAD_HASH_VERSION,
  idempotencyEntity,
  idempotencyKeysTable,
  idempotencyStoreKeyCapability,
  isInMemoryIdempotencyStore,
  legacyIdempotencyPayloadHash,
  parseIdempotencyTtl,
  sweepExpiredIdempotencyKeys,
} from '../index.js';
import { getTableName } from 'drizzle-orm';
import { collectSchemas } from '../../data/index.js';

describe('hashIdempotencyPayload', () => {
  const hash = hashIdempotencyPayload;

  it('returns exactly 64 lowercase hex chars (no prefix): SHA-256 of domain tag + NUL + canonical encoding, independent of key order', () => {
    const a = hash({ b: 2, a: { d: 1, c: [3, { f: 1, e: 2 }] } });
    const b = hash({ a: { c: [3, { e: 2, f: 1 }], d: 1 }, b: 2 });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(IDEMPOTENCY_PAYLOAD_HASH_VERSION).toBe('v2');
    const json = canonicalIdempotencyJson({ b: 1, a: 2 });
    expect(json).toBe('["obj",["a",["num","2"]],["b",["num","1"]]]');
    expect(a).toBe(
      createHash('sha256')
        .update(
          `plumbus.idempotency.payload.v2\0${canonicalIdempotencyJson({ a: { c: [3, { e: 2, f: 1 }], d: 1 }, b: 2 })}`,
        )
        .digest('hex'),
    );
  });

  it('fits a fixed-width char(64) payload-hash column for every kind of input', () => {
    for (const input of [undefined, null, '', 0, -0, 1n, [], {}, new Map(), 'x'.repeat(10_000)]) {
      expect(hash(input)).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('never equals a version 1 (bare hex of plain canonical JSON) hash', () => {
    for (const input of [{ amount: 1 }, {}, [], null, 'x', 0, undefined, { a: undefined }]) {
      const v1 = legacyIdempotencyPayloadHash(input);
      expect(v1).toMatch(/^[0-9a-f]{64}$/);
      expect(hash(input)).not.toBe(v1);
    }
    const v1 = createHash('sha256').update('{"amount":1}').digest('hex');
    expect(hash({ amount: 1 })).not.toBe(v1);
  });

  it('distinguishes different inputs', () => {
    expect(hash({ amount: 1 })).not.toBe(hash({ amount: 2 }));
    expect(hash(undefined)).toBe(hash(undefined));
  });

  it('keeps undefined-valued keys distinct from absent keys', () => {
    expect(hash({ value: undefined })).not.toBe(hash({}));
    expect(hash({ a: 1, value: undefined })).not.toBe(hash({ a: 1 }));
    expect(hash({ value: undefined })).not.toBe(hash({ value: null }));
  });

  it('keeps undefined, null and holes in arrays apart', () => {
    const holey: unknown[] = [];
    holey.length = 1;
    const variants = [[undefined], [null], holey, [], ['null'], [0], [false]];
    const hashes = new Set(variants.map((v) => hash(v)));
    expect(hashes.size).toBe(variants.length);
  });

  it('keeps top-level primitives of different types apart', () => {
    const variants: unknown[] = [
      undefined,
      null,
      'undefined',
      'null',
      0,
      '0',
      0n,
      false,
      'false',
      Number.NaN,
      'NaN',
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '',
      [],
      {},
      new Map(),
      new Set(),
      new Date(0),
    ];
    expect(new Set(variants.map((v) => hash(v))).size).toBe(variants.length);
  });

  it('treats -0 as 0 (JSON transports cannot carry -0) and other numbers exactly', () => {
    expect(hash(-0)).toBe(hash(0));
    expect(hash({ n: -0 })).toBe(hash({ n: 0 }));
    expect(hash(0.1 + 0.2)).not.toBe(hash(0.3));
    expect(hash(1)).not.toBe(hash(1.0000000000000002));
    expect(hash(Number.NaN)).toBe(hash(Number.NaN));
  });

  it('does not let strings mimic encoded structure', () => {
    expect(hash(['a', 'b'])).not.toBe(hash(['a,b']));
    expect(hash({ a: 'b' })).not.toBe(hash({ 'a"': 'b' }));
    expect(hash('["num","1"]')).not.toBe(hash(1));
    expect(hash({ $bigint: '10' })).not.toBe(hash(10n));
    expect(hash({ $date: '2026-01-01T00:00:00.000Z' })).not.toBe(
      hash(new Date('2026-01-01T00:00:00Z')),
    );
  });

  it('hashes Dates by their instant: different dates differ, the same date matches', () => {
    const jan = hash({ at: new Date('2026-01-01T00:00:00Z') });
    expect(jan).toBe(hash({ at: new Date('2026-01-01T00:00:00Z') }));
    expect(jan).not.toBe(hash({ at: new Date('2026-06-01T00:00:00Z') }));
    expect(hash(new Date(Number.NaN))).toBe(hash(new Date(Number.NaN)));
    expect(hash(new Date(Number.NaN))).not.toBe(hash(new Date(0)));
    expect(hash(new Date('2026-01-01T00:00:00Z'))).not.toBe(hash('2026-01-01T00:00:00.000Z'));
    expect(hash(new Date(5))).not.toBe(hash(5));
  });

  it('hashes bigints distinctly from numbers and strings', () => {
    expect(hash({ cents: 10n })).not.toBe(hash({ cents: 11n }));
    expect(hash({ cents: 10n })).not.toBe(hash({ cents: '10' }));
    expect(hash({ cents: 10n })).not.toBe(hash({ cents: 10 }));
  });

  it('hashes Map and Set by sorted entries', () => {
    expect(
      hash(
        new Map([
          ['a', 1],
          ['b', 2],
        ]),
      ),
    ).toBe(
      hash(
        new Map([
          ['b', 2],
          ['a', 1],
        ]),
      ),
    );
    expect(hash(new Map([['a', 1]]))).not.toBe(hash({ a: 1 }));
    expect(hash(new Map([[1, 'x']]))).not.toBe(hash(new Map([['1', 'x']])));
    expect(hash(new Set([1, 2]))).toBe(hash(new Set([2, 1])));
    expect(hash(new Set([1]))).not.toBe(hash(new Set([2])));
    expect(hash(new Set([1]))).not.toBe(hash([1]));
  });

  it('accepts null-prototype objects like plain objects', () => {
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    expect(hash(bare)).toBe(hash({ a: 1 }));
  });

  it('never refuses a function, symbol, boxed primitive, class instance or symbol key', () => {
    // Core 0.8.9 and earlier accepted all of these (JSON-like): refusing them now would turn
    // a working idempotent call into a 400 after an upgrade.
    const values: unknown[] = [
      () => 1,
      Symbol('s'),
      [() => 1],
      { f: () => 1 },
      new (class Money {})(),
      new (class Odd {
        toJSON = 1;
      })(),
      new String('x'),
      new Number(1),
      new WeakMap(),
      Promise.resolve(1),
      new (class Fn {
        toJSON = () => () => 1;
      })(),
      { [Symbol('k')]: 1 },
      { toJSON: () => 'x' },
      new Blob(['abc']),
    ];
    for (const value of values) {
      expect(hash(value)).toBe(hash(value));
    }
  });

  it('tags functions and symbols so they no longer hash like undefined or null', () => {
    expect(canonicalIdempotencyJson(() => 1)).toBe('["fn"]');
    expect(canonicalIdempotencyJson(Symbol('s'))).toBe('["sym","s"]');
    const variants: unknown[] = [
      { v: () => 1 },
      { v: Symbol('s') },
      { v: Symbol('t') },
      { v: undefined },
      { v: null },
      {},
      [() => 1],
      [undefined],
      [null],
    ];
    expect(new Set(variants.map((v) => hash(v))).size).toBe(variants.length);
    // A function's code is not hashed: two functions are the same input.
    expect(hash({ v: () => 1 })).toBe(hash({ v: () => 2 }));
  });

  it('hashes boxed primitives by type and value, apart from the primitive', () => {
    expect(canonicalIdempotencyJson(new String('x'))).toBe('["boxed","String",["str","x"]]');
    const variants: unknown[] = [
      new String('x'),
      'x',
      new String('y'),
      new Number(1),
      1,
      new Boolean(false),
      false,
      Object(1n),
      1n,
    ];
    expect(new Set(variants.map((v) => hash(v))).size).toBe(variants.length);
    expect(hash(new Number(1))).toBe(hash(new Number(1)));
  });

  it('hashes class instances without toJSON by constructor name and own properties', () => {
    class Money {
      constructor(
        readonly amount: number,
        readonly currency: string,
      ) {}
    }
    class Price {
      constructor(
        readonly amount: number,
        readonly currency: string,
      ) {}
    }
    expect(canonicalIdempotencyJson(new Money(1, 'EUR'))).toBe(
      '["instance","Money",["amount",["num","1"]],["currency",["str","EUR"]]]',
    );
    expect(hash(new Money(1, 'EUR'))).toBe(hash(new Money(1, 'EUR')));
    expect(hash(new Money(1, 'EUR'))).not.toBe(hash(new Money(2, 'EUR')));
    expect(hash(new Money(1, 'EUR'))).not.toBe(hash(new Price(1, 'EUR')));
    expect(hash(new Money(1, 'EUR'))).not.toBe(hash({ amount: 1, currency: 'EUR' }));
  });

  it('documented residual: state outside own enumerable properties is not hashed', () => {
    class Secret {
      readonly #value: string;
      constructor(value: string) {
        this.#value = value;
      }
      get value(): string {
        return this.#value;
      }
    }
    // As in version 1: instances differing only in private state share a hash.
    expect(hash(new Secret('a'))).toBe(hash(new Secret('b')));
  });

  it('hashes enumerable symbol keys after string keys, without changing other objects', () => {
    const k = Symbol('k');
    expect(canonicalIdempotencyJson({ a: 1, [k]: 2 })).toBe(
      '["obj",["a",["num","1"]],["symkeys",["sym","k",["num","2"]]]]',
    );
    expect(hash({ a: 1, [k]: 2 })).not.toBe(hash({ a: 1 }));
    expect(hash({ a: 1, [k]: 2 })).not.toBe(hash({ a: 1, [k]: 3 }));
    expect(hash({ [Symbol('k')]: 1 })).not.toBe(hash({ symkeys: Symbol('k') }));
    expect(hash({ [Symbol('k')]: 1 })).not.toBe(hash({ k: 1 }));
    const hidden = {};
    Object.defineProperty(hidden, Symbol('h'), { value: 1, enumerable: false });
    expect(hash(hidden)).toBe(hash({}));
  });

  it('rejects a toJSON that throws (version 1 refused it too)', () => {
    class Broken {
      toJSON(): never {
        throw new Error('nope');
      }
    }
    let error: unknown;
    try {
      hash({ value: new Broken() });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(IdempotencyPayloadError);
    expect((error as IdempotencyPayloadError).reason).toBe('unsupported_type');
    expect((error as IdempotencyPayloadError).metadata).toMatchObject({
      path: '$["value"]',
      type: 'Broken',
    });
    expect(() => legacyIdempotencyPayloadHash({ value: new Broken() })).toThrow();
  });

  describe('binary data', () => {
    it('hashes ArrayBuffer, typed arrays, Buffer and DataView by type and bytes', () => {
      expect(canonicalIdempotencyJson(new Uint8Array([1, 2, 255]))).toBe(
        '["bytes","Uint8Array","AQL/"]',
      );
      expect(canonicalIdempotencyJson(Buffer.from([1, 2, 255]))).toBe('["bytes","Buffer","AQL/"]');
      expect(canonicalIdempotencyJson(new Uint8Array([1, 2]).buffer)).toBe(
        '["bytes","ArrayBuffer","AQI="]',
      );
      expect(canonicalIdempotencyJson(new DataView(new Uint8Array([7]).buffer))).toBe(
        '["bytes","DataView","Bw=="]',
      );
      expect(hash({ data: new Uint8Array([1, 2]) })).toBe(hash({ data: new Uint8Array([1, 2]) }));
      expect(hash(new Float64Array([1.5]))).toBe(hash(new Float64Array([1.5])));
      expect(hash(new Float64Array([1.5]))).not.toBe(hash(new Float64Array([2.5])));
    });

    it('keeps Uint8Array, Buffer, other views, ArrayBuffer and arrays of numbers apart', () => {
      const variants: unknown[] = [
        new Uint8Array([1, 2]),
        Buffer.from([1, 2]),
        new Int8Array([1, 2]),
        new Uint8ClampedArray([1, 2]),
        new Uint8Array([1, 2]).buffer,
        new DataView(new Uint8Array([1, 2]).buffer),
        [1, 2],
        { 0: 1, 1: 2 },
        'AQI=',
        new Uint8Array([1, 3]),
        new Uint8Array([1, 2, 0]),
        new Uint8Array([]),
      ];
      expect(new Set(variants.map((v) => hash(v))).size).toBe(variants.length);
    });

    it('hashes only the bytes a view covers, not the rest of its buffer', () => {
      const backing = new Uint8Array([9, 1, 2, 9]);
      expect(hash(new Uint8Array(backing.buffer, 1, 2))).toBe(hash(new Uint8Array([1, 2])));
      expect(hash(Buffer.from(backing.buffer, 1, 2))).toBe(hash(Buffer.from([1, 2])));
    });
  });

  it('hashes URLs by href, distinct from the same string', () => {
    expect(canonicalIdempotencyJson(new URL('https://example.com/a?b=1'))).toBe(
      '["url","https://example.com/a?b=1"]',
    );
    expect(hash(new URL('https://EXAMPLE.com/a'))).toBe(hash(new URL('https://example.com/a')));
    expect(hash(new URL('https://example.com/a'))).not.toBe(hash(new URL('https://example.com/b')));
    expect(hash(new URL('https://example.com/'))).not.toBe(hash('https://example.com/'));
  });

  it('hashes RegExps by source and flags', () => {
    expect(canonicalIdempotencyJson(/a+b/gi)).toBe('["regexp","a+b","gi"]');
    expect(hash(/a/g)).toBe(hash(/a/g));
    expect(hash(/a/g)).not.toBe(hash(/a/i));
    expect(hash(/a/)).not.toBe(hash(/b/));
    expect(hash(/a/)).not.toBe(hash('/a/'));
    const moved = /a/g;
    moved.lastIndex = 3;
    expect(hash(moved)).toBe(hash(/a/g));
  });

  describe('objects with toJSON', () => {
    class Decimal {
      readonly #digits: string;
      constructor(digits: string) {
        this.#digits = digits;
      }
      toJSON(): string {
        return this.#digits;
      }
    }
    class OtherDecimal {
      constructor(readonly digits: string) {}
      toJSON(): string {
        return this.digits;
      }
    }

    it('hashes them by constructor name and toJSON() result', () => {
      expect(canonicalIdempotencyJson(new Decimal('1.50'))).toBe(
        '["tojson","Decimal",["str","1.50"]]',
      );
      expect(hash({ amount: new Decimal('1.5') })).toBe(hash({ amount: new Decimal('1.5') }));
      expect(hash(new Decimal('1.5'))).not.toBe(hash(new Decimal('1.6')));
    });

    it('keeps them apart from their toJSON value and from other classes', () => {
      expect(hash(new Decimal('1.5'))).not.toBe(hash('1.5'));
      expect(hash(new Decimal('1.5'))).not.toBe(hash(new OtherDecimal('1.5')));
      expect(hash(new Decimal('1.5'))).not.toBe(hash({ $tojson: '1.5' }));
    });

    it('uses an inherited toJSON and encodes a structured toJSON result', () => {
      class Base {
        toJSON(): unknown {
          return { kind: 'base', at: new Date(0) };
        }
      }
      class Child extends Base {}
      expect(canonicalIdempotencyJson(new Child())).toBe(
        '["tojson","Child",["obj",["at",["date","0"]],["kind",["str","base"]]]]',
      );
    });

    it('rejects a toJSON that returns itself as circular', () => {
      class Self {
        toJSON(): unknown {
          return this;
        }
      }
      expect(() => hash(new Self())).toThrow(
        expect.objectContaining({ reason: 'circular', name: 'IdempotencyPayloadError' }),
      );
    });

    it('accepts a finite toJSON chain deeper than 16 (version 1 hashed it)', () => {
      class Link {
        constructor(private readonly next: Link | undefined) {}
        toJSON(): unknown {
          return this.next ?? 'end';
        }
      }
      let value: Link | undefined;
      for (let i = 0; i < 40; i += 1) value = new Link(value);
      expect(hash({ value })).toMatch(/^[0-9a-f]{64}$/);
    });

    it('rejects an unbounded chain of fresh toJSON objects as too deep', () => {
      class Chain {
        toJSON(): unknown {
          return new Chain();
        }
      }
      let error: unknown;
      try {
        hash({ value: new Chain() });
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(IdempotencyPayloadError);
      expect((error as IdempotencyPayloadError).reason).toBe('too_deep');
      expect((error as IdempotencyPayloadError).code).toBe('validation');
      expect((error as IdempotencyPayloadError).metadata).toMatchObject({
        path: '$["value"]',
        type: 'Chain',
      });
    });
  });

  it('treats a plain object with a toJSON function property as data, not as a toJSON class', () => {
    expect(hash({ toJSON: () => 'x' })).not.toBe(hash('x'));
    expect(canonicalIdempotencyJson({ toJSON: () => 'x' })).toBe('["obj",["toJSON",["fn"]]]');
  });

  it('reports where an unhashable value is, without its content', () => {
    const cyclic: Record<string, unknown> = { secret: 'hunter2' };
    cyclic.self = cyclic;
    let error: unknown;
    try {
      hash({ items: [cyclic] });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(IdempotencyPayloadError);
    expect((error as IdempotencyPayloadError).metadata?.path).toBe('$["items"][0]["self"]');
    expect(JSON.stringify(error)).not.toContain('hunter2');
  });

  it('rejects circular references with IdempotencyPayloadError, but accepts shared refs', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => hash(cyclic)).toThrow(IdempotencyPayloadError);
    const cyclicArray: unknown[] = [];
    cyclicArray.push(cyclicArray);
    expect(() => hash(cyclicArray)).toThrow(IdempotencyPayloadError);
    const shared = { v: 1 };
    expect(() => hash({ a: shared, b: shared })).not.toThrow();
  });
});

describe('legacyIdempotencyPayloadHash (version 1, core 0.8.9 and earlier)', () => {
  const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

  it('reproduces the version 1 hash byte for byte', () => {
    expect(legacyIdempotencyPayloadHash({ b: 2, a: 1 })).toBe(sha('{"a":1,"b":2}'));
    expect(legacyIdempotencyPayloadHash(undefined)).toBe(sha('undefined'));
    expect(legacyIdempotencyPayloadHash({ v: undefined, f: () => 1 })).toBe(sha('{}'));
    expect(legacyIdempotencyPayloadHash([undefined])).toBe(sha('[null]'));
    expect(legacyIdempotencyPayloadHash({ at: new Date(0) })).toBe(
      sha('{"at":{"$date":"1970-01-01T00:00:00.000Z"}}'),
    );
    expect(legacyIdempotencyPayloadHash({ n: 10n, x: Number.NaN, $k: 1 })).toBe(
      sha('{"$$k":1,"n":{"$bigint":"10"},"x":{"$number":"NaN"}}'),
    );
    expect(
      legacyIdempotencyPayloadHash(
        new Map([
          ['b', 2],
          ['a', 1],
        ]),
      ),
    ).toBe(sha('{"$map":[["a",1],["b",2]]}'));
    expect(legacyIdempotencyPayloadHash(new Set([2, 1]))).toBe(sha('{"$set":[1,2]}'));
    expect(
      legacyIdempotencyPayloadHash(
        new (class M {
          a = 1;
        })(),
      ),
    ).toBe(sha('{"a":1}'));
  });

  it('throws a TypeError on a cycle', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => legacyIdempotencyPayloadHash(cyclic)).toThrow(TypeError);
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

  it.each([
    'pending',
    'completed',
  ])('checks principal before payload for %s claims', async (state) => {
    const store = createInMemoryIdempotencyStore();
    await store.claim('k', 'h', principal);
    if (state === 'completed') await store.complete('k', { ok: true });

    expect(await store.claim('k', 'other', { ...principal, tenantId: 't2' })).toEqual({
      status: 'conflict',
      reason: 'principal',
    });
    expect(await store.claim('k', 'other', principal)).toEqual({
      status: 'conflict',
      reason: 'payload',
    });
  });

  it('reclaims an expired result before checking its old principal or payload', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      const store = createInMemoryIdempotencyStore();
      await store.claim('k', 'h', principal);
      await store.complete('k', { ok: true }, { ttlMs: 10 });
      now.mockReturnValue(1011);
      expect((await store.claim('k', 'other', { userId: 'u2' })).status).toBe('new');
    } finally {
      now.mockRestore();
    }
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

  it('handles 10k in-flight burst at maxEntries without evicting any in-flight claims', async () => {
    const maxEntries = 10_000;
    const extra = 500;
    const store = createInMemoryIdempotencyStore({ maxEntries });

    for (let i = 0; i < maxEntries + extra; i++) {
      const claim = await store.claim(`burst-${i}`, 'h', principal);
      expect(claim.status).toBe('new');
    }

    // Spot-check first, middle, and last in-flight entries: none were evicted.
    for (const idx of [0, 1, 5_000, maxEntries - 1, maxEntries, maxEntries + extra - 1]) {
      const dup = await store.claim(`burst-${idx}`, 'h', principal);
      expect(dup.status).toBe('in-flight');
    }

    // Completing one while still above maxEntries resolves waiters, then evicts the completed record.
    const waiter = await store.claim('burst-0', 'h', principal);
    if (waiter.status !== 'in-flight') expect.unreachable('expected in-flight');
    await store.complete('burst-0', { done: true });
    expect((await waiter.wait).result).toEqual({ done: true });
    expect((await store.claim('burst-0', 'h', principal)).status).toBe('new');
  });

  it('evicts completed records strictly in completion order and never evicts in-flight claims', async () => {
    const store = createInMemoryIdempotencyStore({ maxEntries: 4 });

    const c1 = await store.claim('k1', 'h', principal);
    const c2 = await store.claim('k2', 'h', principal);
    const c3 = await store.claim('k3', 'h', principal);
    await store.claim('k-inflight', 'h', principal);
    if (c1.status !== 'new' || c2.status !== 'new' || c3.status !== 'new') {
      expect.unreachable('expected new claims');
    }

    // Complete out of claim order: k2 first, then k1, then k3.
    await store.complete('k2', { n: 2 }, { leaseToken: c2.leaseToken });
    await store.complete('k1', { n: 1 }, { leaseToken: c1.leaseToken });
    await store.complete('k3', { n: 3 }, { leaseToken: c3.leaseToken });

    // Adding k4 exceeds maxEntries=4, so oldest completed (k2) is evicted first.
    const c4 = await store.claim('k4', 'h', principal);
    expect(c4.status).toBe('new');
    expect((await store.claim('k-inflight', 'h', principal)).status).toBe('in-flight');
    expect((await store.claim('k1', 'h', principal)).status).toBe('replay');
    expect((await store.claim('k3', 'h', principal)).status).toBe('replay');
    expect((await store.claim('k2', 'h', principal)).status).toBe('new');
    // Re-claiming k2 evicted the next oldest completed record (k1), while k3 & k-inflight remain.
    expect((await store.claim('k3', 'h', principal)).status).toBe('replay');
    expect((await store.claim('k-inflight', 'h', principal)).status).toBe('in-flight');
    expect((await store.claim('k1', 'h', principal)).status).toBe('new');
  });

  it('prunes expired short-TTL entries inserted after long-TTL entries before evicting live records', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const store = createInMemoryIdempotencyStore({ maxEntries: 3 });

      const c1 = await store.claim('long-1', 'h', principal);
      const c2 = await store.claim('short-mid', 'h', principal);
      const c3 = await store.claim('long-2', 'h', principal);
      if (c1.status !== 'new' || c2.status !== 'new' || c3.status !== 'new') {
        expect.unreachable('expected new claims');
      }

      await store.complete(
        'long-1',
        { id: 'long-1' },
        { leaseToken: c1.leaseToken, ttlMs: 60_000 },
      );
      await store.complete(
        'short-mid',
        { id: 'short-mid' },
        { leaseToken: c2.leaseToken, ttlMs: 100 },
      );
      await store.complete(
        'long-2',
        { id: 'long-2' },
        { leaseToken: c3.leaseToken, ttlMs: 60_000 },
      );

      // Advance past short-mid's TTL while long-1 and long-2 are still live.
      vi.advanceTimersByTime(200);

      // Claiming + completing a 4th key should prune expired short-mid instead of evicting live long-1.
      const c4 = await store.claim('new-1', 'h', principal);
      if (c4.status !== 'new') expect.unreachable('expected new');
      await store.complete('new-1', { id: 'new-1' }, { leaseToken: c4.leaseToken, ttlMs: 60_000 });

      const r1 = await store.claim('long-1', 'h', principal);
      const r2 = await store.claim('long-2', 'h', principal);
      const r4 = await store.claim('new-1', 'h', principal);
      expect(r1.status === 'replay' && r1.record.result).toEqual({ id: 'long-1' });
      expect(r2.status === 'replay' && r2.record.result).toEqual({ id: 'long-2' });
      expect(r4.status === 'replay' && r4.record.result).toEqual({ id: 'new-1' });

      // Re-claiming short-mid directly starts a fresh claim.
      const reClaim = await store.claim('short-mid', 'h', principal);
      expect(reClaim.status).toBe('new');
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports infinite defaultTtlMs mixed with finite TTLs and re-claim after expiry', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const store = createInMemoryIdempotencyStore({
        maxEntries: 2,
        defaultTtlMs: Number.POSITIVE_INFINITY,
      });

      const c1 = await store.claim('forever', 'h', principal);
      const c2 = await store.claim('ephemeral', 'h', principal);
      if (c1.status !== 'new' || c2.status !== 'new') expect.unreachable('expected new');
      await store.complete('forever', { permanent: true }, { leaseToken: c1.leaseToken });
      await store.complete('ephemeral', { temp: true }, { leaseToken: c2.leaseToken, ttlMs: 50 });

      vi.advanceTimersByTime(100);
      // Re-claim expired ephemeral key directly.
      const c2Again = await store.claim('ephemeral', 'h', principal);
      if (c2Again.status !== 'new') expect.unreachable('expected new after expiry');
      await store.complete(
        'ephemeral',
        { temp: 2 },
        { leaseToken: c2Again.leaseToken, ttlMs: 5_000 },
      );

      const replayForever = await store.claim('forever', 'h', principal);
      const replayEphemeral = await store.claim('ephemeral', 'h', principal);
      expect(replayForever.status === 'replay' && replayForever.record.result).toEqual({
        permanent: true,
      });
      expect(replayEphemeral.status === 'replay' && replayEphemeral.record.result).toEqual({
        temp: 2,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('prunes short-lived records alongside 9,999 permanent records without scanning or evicting permanent entries', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const permanentCount = 9_999;
      const store = createInMemoryIdempotencyStore({
        maxEntries: 10_000,
        defaultTtlMs: Number.POSITIVE_INFINITY,
      });

      for (let i = 0; i < permanentCount; i++) {
        const claim = await store.claim(`perm-${i}`, 'h', principal);
        if (claim.status !== 'new') expect.unreachable(`expected new for perm-${i}`);
        await store.complete(`perm-${i}`, { perm: i }, { leaseToken: claim.leaseToken });
      }

      // Run 100 successive short-lived records at maxEntries capacity. Each expired short-lived
      // record must be reclaimed via the expiry min-heap without touching or evicting any of the
      // 9,999 permanent records.
      for (let round = 0; round < 100; round++) {
        const key = `ephemeral-${round}`;
        const claim = await store.claim(key, 'h', principal);
        if (claim.status !== 'new') expect.unreachable(`expected new for ${key}`);
        await store.complete(key, { round }, { leaseToken: claim.leaseToken, ttlMs: 50 });
        vi.advanceTimersByTime(100);
      }

      // All 9,999 permanent records must still replay intact.
      for (const idx of [0, 1, 1_000, 4_999, 9_997, 9_998]) {
        const replay = await store.claim(`perm-${idx}`, 'h', principal);
        expect(replay.status === 'replay' && replay.record.result).toEqual({ perm: idx });
      }

      // Previous short-lived records were expired and can be re-claimed as new (aborting each
      // so we don't displace permanent entries).
      for (const round of [0, 50, 99]) {
        const reClaim = await store.claim(`ephemeral-${round}`, 'h', principal);
        expect(reClaim.status).toBe('new');
        if (reClaim.status === 'new') {
          await store.abort(`ephemeral-${round}`, { leaseToken: reClaim.leaseToken });
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('prunes >64 completed records with staggered expirations while preserving all live keys', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const store = createInMemoryIdempotencyStore({ maxEntries: 500 });

      const expiredKeys: string[] = [];
      const liveKeys: Array<{ key: string; value: number }> = [];

      // Interleave 90 short-lived records with staggered TTLs, 60 long-lived records, and 20 permanent records.
      for (let i = 0; i < 170; i++) {
        const key = `stagger-${i}`;
        const claim = await store.claim(key, 'h', principal);
        if (claim.status !== 'new') expect.unreachable(`expected new for ${key}`);

        if (i % 17 === 0 || i % 17 === 9) {
          await store.complete(
            key,
            { idx: i },
            { leaseToken: claim.leaseToken, ttlMs: Number.POSITIVE_INFINITY },
          );
          liveKeys.push({ key, value: i });
        } else if (i % 2 === 0) {
          // Staggered short TTLs between 100ms and 900ms (out of insertion order).
          const ttlMs = 100 + ((i * 7) % 9) * 100;
          await store.complete(key, { idx: i }, { leaseToken: claim.leaseToken, ttlMs });
          expiredKeys.push(key);
        } else {
          await store.complete(key, { idx: i }, { leaseToken: claim.leaseToken, ttlMs: 60_000 });
          liveKeys.push({ key, value: i });
        }
      }

      expect(expiredKeys.length).toBeGreaterThan(64);

      // Advance past all short TTLs and complete one fresh key to trigger heap pruning.
      vi.advanceTimersByTime(1_000);
      const trigger = await store.claim('trigger', 'h', principal);
      if (trigger.status !== 'new') expect.unreachable('expected new trigger');
      await store.complete(
        'trigger',
        { ok: true },
        { leaseToken: trigger.leaseToken, ttlMs: 60_000 },
      );

      // Every live & permanent key must still replay with its original result.
      for (const { key, value } of liveKeys) {
        const replay = await store.claim(key, 'h', principal);
        expect(replay.status === 'replay' && replay.record.result).toEqual({ idx: value });
      }
      expect((await store.claim('trigger', 'h', principal)).status).toBe('replay');

      // Every expired key (>64 of them) must be re-claimable as new.
      for (const key of expiredKeys) {
        const reClaim = await store.claim(key, 'h', principal);
        expect(reClaim.status).toBe('new');
        if (reClaim.status === 'new') {
          await store.abort(key, { leaseToken: reClaim.leaseToken });
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('maintains exact FIFO completion-order eviction, heap consistency, and in-flight protection under sustained churn', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const maxEntries = 50;
      const inFlightCount = 5;
      const completedCapacity = maxEntries - inFlightCount;
      const store = createInMemoryIdempotencyStore({ maxEntries });

      // Keep 5 claims in-flight across the entire churn run.
      for (let i = 0; i < inFlightCount; i++) {
        const claim = await store.claim(`pinned-${i}`, 'h', principal);
        expect(claim.status).toBe('new');
      }

      // Sustained churn: 2,000 completions with mixed staggered TTLs (some evicted by FIFO
      // while still in the expiry heap, some permanent, some expiring mid-churn).
      const totalRounds = 2_000;
      for (let i = 0; i < totalRounds; i++) {
        const key = `churn-${i}`;
        const claim = await store.claim(key, 'h', principal);
        if (claim.status !== 'new') expect.unreachable(`expected new for ${key}`);

        const ttlMs =
          i % 10 === 0
            ? Number.POSITIVE_INFINITY
            : i < totalRounds - completedCapacity && i % 7 === 0
              ? 10 // expires early during churn
              : 100_000 + ((i * 31) % 5_000); // long staggered TTL so FIFO evicts arbitrary heap nodes
        await store.complete(key, { round: i }, { leaseToken: claim.leaseToken, ttlMs });

        if (i % 25 === 0) {
          vi.advanceTimersByTime(20);
        }
      }

      // All 5 pinned in-flight claims must remain protected.
      for (let i = 0; i < inFlightCount; i++) {
        expect((await store.claim(`pinned-${i}`, 'h', principal)).status).toBe('in-flight');
      }

      // The newest `completedCapacity` (45) completed records must all replay with exact results.
      const firstSurviving = totalRounds - completedCapacity;
      for (let i = firstSurviving; i < totalRounds; i++) {
        const replay = await store.claim(`churn-${i}`, 'h', principal);
        expect(replay.status === 'replay' && replay.record.result).toEqual({ round: i });
      }

      // Older records (before `firstSurviving`) were evicted in strict completion order.
      for (const oldIdx of [0, 1, 500, firstSurviving - 2, firstSurviving - 1]) {
        const evicted = await store.claim(`churn-${oldIdx}`, 'h', principal);
        expect(evicted.status).toBe('new');
        if (evicted.status === 'new') {
          await store.abort(`churn-${oldIdx}`, { leaseToken: evicted.leaseToken });
        }
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows re-claim after abort (release) and ignores stale lease tokens or post-complete aborts', async () => {
    const store = createInMemoryIdempotencyStore();
    const first = await store.claim('k', 'h1', principal);
    if (first.status !== 'new') expect.unreachable('expected new');
    const waiter = await store.claim('k', 'h1', principal);
    if (waiter.status !== 'in-flight') expect.unreachable('expected in-flight');

    await store.abort('k', { leaseToken: first.leaseToken });
    await expect(waiter.wait).rejects.toBeInstanceOf(IdempotencyAbortedError);

    const second = await store.claim('k', 'h1', principal);
    if (second.status !== 'new') expect.unreachable('expected new after abort');
    expect(second.leaseToken).not.toBe(first.leaseToken);

    // Stale token from aborted claim cannot complete or abort the new claim.
    await store.complete('k', { stale: true }, { leaseToken: first.leaseToken });
    await store.abort('k', { leaseToken: first.leaseToken });
    expect((await store.claim('k', 'h1', principal)).status).toBe('in-flight');

    await store.complete('k', { fresh: true }, { leaseToken: second.leaseToken });
    // Repeated complete or abort after completion is a no-op.
    await store.complete('k', { overwritten: true });
    await store.abort('k');
    const replay = await store.claim('k', 'h1', principal);
    expect(replay.status === 'replay' && replay.record.result).toEqual({ fresh: true });
  });

  it('returns exact conflict and in-flight statuses for concurrent duplicate claims', async () => {
    const store = createInMemoryIdempotencyStore();
    const first = await store.claim('k', 'hash-a', principal);
    if (first.status !== 'new') expect.unreachable('expected new');

    expect(await store.claim('k', 'hash-a', { userId: 'u2', tenantId: 't1' })).toEqual({
      status: 'conflict',
      reason: 'principal',
    });
    expect(await store.claim('k', 'hash-a', { userId: 'u1', tenantId: 't2' })).toEqual({
      status: 'conflict',
      reason: 'principal',
    });
    expect(await store.claim('k', 'hash-b', principal)).toEqual({
      status: 'conflict',
      reason: 'payload',
    });

    const dup = await store.claim('k', 'hash-a', principal);
    if (dup.status !== 'in-flight') expect.unreachable('expected in-flight');

    await store.complete('k', { value: 42 }, { leaseToken: first.leaseToken });
    expect((await dup.wait).result).toEqual({ value: 42 });

    // Conflicts also apply once completed.
    expect(await store.claim('k', 'hash-a', { userId: 'u2', tenantId: 't1' })).toEqual({
      status: 'conflict',
      reason: 'principal',
    });
    expect(await store.claim('k', 'hash-b', principal)).toEqual({
      status: 'conflict',
      reason: 'payload',
    });
    const replay = await store.claim('k', 'hash-a', principal);
    expect(replay.status === 'replay' && replay.record.result).toEqual({ value: 42 });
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
            limit: () => ({ for: () => ({ __subquery: true }) }),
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

describe('streaming hashIdempotencyPayload parity & edge cases', () => {
  it('matches SHA-256 of domain + NUL + canonicalIdempotencyJson across tricky payloads, large strings, >24 keys, surrogates, and re-entrant toJSON', () => {
    class CustomDecimal {
      constructor(readonly v: string) {}
      toJSON() {
        return { d: this.v };
      }
    }
    class CustomPlain {
      constructor(
        readonly z: number,
        readonly a: string,
      ) {}
    }
    class Reentrant {
      constructor(readonly id: string) {}
      toJSON() {
        return { nested: hashIdempotencyPayload({ id: this.id }) };
      }
    }

    const manyUnsortedKeys: Record<string, number> = {};
    for (let i = 40; i >= 0; i--) {
      manyUnsortedKeys[`k_${String(i).padStart(2, '0')}`] = i;
    }

    const symA = Symbol('alpha');
    const symEmpty = Symbol('');
    const symAnon = Symbol();
    const withSymbols: Record<string | symbol, unknown> = {
      b: 1,
      a: 2,
      [symA]: 'x',
      [symEmpty]: 'y',
      [symAnon]: 3,
    };

    const sparse: unknown[] = [];
    sparse.length = 4;
    sparse[1] = undefined;
    sparse[3] = 'tail';

    const payloads: unknown[] = [
      undefined,
      null,
      true,
      false,
      0,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '',
      'quotes " and \\ slashes \n\r\t\b\f\u0000\u001f',
      'emojis 👨‍👩‍👧‍👦🚀✨ and CJK 日本語',
      'lone surrogates \uD800 and \uDFFF',
      'a'.repeat(80_000),
      '🔥"\\\n\uD800'.repeat(8_000),
      123456789012345678901234567890n,
      () => 'fn',
      Symbol('s'),
      Symbol(''),
      Symbol(),
      new Date('2026-12-29T08:30:00.123Z'),
      new Date(Number.NaN),
      new Uint8Array([0, 1, 255]),
      Buffer.from([1, 2, 3]),
      new Int8Array([-128, 127]),
      new Float64Array([1.5, -0, Number.NaN]),
      new DataView(new Uint8Array([9, 1, 2, 9]).buffer, 1, 2),
      new Uint8Array([4, 5]).buffer,
      new URL('https://example.com/path?a=1#frag'),
      /a+b\d/gim,
      sparse,
      manyUnsortedKeys,
      Object.assign(Object.create(null) as Record<string, unknown>, { z: 1, a: 2 }),
      withSymbols,
      new Map<unknown, unknown>([
        ['b', 2],
        ['a', new Set([3, 1, 2n])],
      ]),
      new Set<unknown>([3, 1, 'x', null, undefined]),
      new String('boxed'),
      new Number(7),
      new Boolean(true),
      Object(5n),
      new CustomDecimal('9.99'),
      new CustomPlain(1, 'hi'),
      new Reentrant('reentrant-1'),
      Array.from({ length: 200 }, (_, i) => ({ z: i, a: `row-${i}`, ok: i % 2 === 0 })),
    ];

    for (const payload of payloads) {
      const expected = createHash('sha256')
        .update('plumbus.idempotency.payload.v2\0')
        .update(canonicalIdempotencyJson(payload))
        .digest('hex');
      expect(hashIdempotencyPayload(payload)).toBe(expected);
    }
  });

  it('matches canonical UTF-8 SHA-256 and fixed 0.8.12 golden vectors for non-ASCII Map, Set, and symbol keys', () => {
    // Fixed golden hashes computed from sha256("plumbus.idempotency.payload.v2\0" + canonicalIdempotencyJson(v))
    const goldenVectors: [string, unknown, string][] = [
      [
        'Set with accented é (U+00E9)',
        new Set(['é']),
        '09e08c1e95d766a5428e901c931daa38a369a490d283c387b9776bd6ec6c8969',
      ],
      [
        'Set with accented ǩ (U+01E9 — low byte collides with é under & 0xff)',
        new Set(['ǩ']),
        '5f8f9656fdb8f2daf7ccb992f6f18acac17f6f156395f9847069481541d81170',
      ],
      [
        'Set with U+0122 (low byte 0x22 matches ASCII quote)',
        new Set(['\u0122']),
        'ab5463f9137bad36f89d4aa83d9318b7be464f983bd183954f74a3d9d0d66530',
      ],
      [
        'Set with literal double quote',
        new Set(['"']),
        '0cb53812a760dac2ec568ea88ade6febe88a0eaefb2a6b745bf28fb3555f6bf8',
      ],
      [
        'Map with accented, CJK, and multi-codepoint emoji keys/values',
        new Map([
          ['café', '🚀'],
          ['日本語', '👨‍👩‍👧‍👦'],
        ]),
        '2d9c7493b2fb1b1f5825324fc670371b9e0f9355a094e52f6d928f735b5727af',
      ],
      [
        'Symbol-keyed property with accented & emoji description and value',
        { [Symbol('clé-🔑')]: 'val-é-🎉' },
        'a11c084d13cb797a53254918534b92b378962f9c8f553cd57b175887e34ea599',
      ],
    ];

    for (const [label, value, expectedGolden] of goldenVectors) {
      const expectedFromCanonical = createHash('sha256')
        .update('plumbus.idempotency.payload.v2\0')
        .update(canonicalIdempotencyJson(value), 'utf8')
        .digest('hex');
      expect(expectedFromCanonical, label).toBe(expectedGolden);
      expect(hashIdempotencyPayload(value), label).toBe(expectedGolden);
    }

    // Distinctness checks for byte-truncation collision pairs
    expect(hashIdempotencyPayload({ tags: new Set(['é']) })).not.toBe(
      hashIdempotencyPayload({ tags: new Set(['ǩ']) }),
    );
    expect(hashIdempotencyPayload(new Map([['é', 1]]))).not.toBe(
      hashIdempotencyPayload(new Map([['ǩ', 1]])),
    );
    expect(hashIdempotencyPayload({ [Symbol('é')]: 'é' })).not.toBe(
      hashIdempotencyPayload({ [Symbol('ǩ')]: 'ǩ' }),
    );
    expect(hashIdempotencyPayload(new Set(['\u0122']))).not.toBe(
      hashIdempotencyPayload(new Set(['"'])),
    );

    // Lone surrogates, astral pairs, and 64 KiB hash-buffer boundary crossings inside Map, Set, and symbol keys
    const boundaryPrefix = 'x'.repeat(65_500);
    const largeUnicode = 'éǩĢ🚀👨‍👩‍👧‍👦日本語𝄞\uD800\uDFFF'.repeat(3_500);
    const complexUnicodePayloads: unknown[] = [
      new Set(['é', 'ǩ', '\u0122', '🚀', '👨‍👩‍👧‍👦', '𝄞', '\uD800', '\uDFFF']),
      new Map<unknown, unknown>([
        ['k-\uD800', 'v-\uDFFF'],
        ['emoji-🚀', 'astral-𝄞'],
        [boundaryPrefix, 'éǩĢ🚀'],
        ['large', largeUnicode],
      ]),
      {
        pad: boundaryPrefix,
        tags: new Set([`${'é'.repeat(20)}`, largeUnicode]),
        [Symbol('sym-\uD800-🔑')]: largeUnicode,
        [Symbol('sym-é- boundary')]: 'ǩ-🎉-\uDFFF',
      },
    ];
    for (const payload of complexUnicodePayloads) {
      const expected = createHash('sha256')
        .update('plumbus.idempotency.payload.v2\0')
        .update(canonicalIdempotencyJson(payload), 'utf8')
        .digest('hex');
      expect(hashIdempotencyPayload(payload)).toBe(expected);
    }
  });

  it('reports exact nested paths for circular references inside Map, Set, and symbol keys', () => {
    const map = new Map<unknown, unknown>();
    map.set('k', map);
    expect(() => hashIdempotencyPayload({ m: map })).toThrow(
      expect.objectContaining({
        name: 'IdempotencyPayloadError',
        reason: 'circular',
        metadata: expect.objectContaining({ path: '$["m"]["<map:0>"]' }),
      }),
    );

    const set = new Set<unknown>();
    set.add(set);
    expect(() => hashIdempotencyPayload({ s: set })).toThrow(
      expect.objectContaining({
        name: 'IdempotencyPayloadError',
        reason: 'circular',
        metadata: expect.objectContaining({ path: '$["s"]["<set:0>"]' }),
      }),
    );

    const sym = Symbol('loop');
    const obj: Record<string | symbol, unknown> = {};
    obj[sym] = obj;
    expect(() => hashIdempotencyPayload({ o: obj })).toThrow(
      expect.objectContaining({
        name: 'IdempotencyPayloadError',
        reason: 'circular',
        metadata: expect.objectContaining({ path: '$["o"]["<symbol:loop>"]' }),
      }),
    );
  });

  it('encodeIdempotencyResult and decodeIdempotencyResult always return detached, mutation-isolated clones', () => {
    const plain = { ok: true, items: [{ id: '1', count: 2 }] };
    const encodedPlain = encodeIdempotencyResult(plain) as typeof plain;
    expect(encodedPlain).toEqual(plain);
    expect(encodedPlain).not.toBe(plain);
    expect(encodedPlain.items).not.toBe(plain.items);
    expect(encodedPlain.items[0]).not.toBe(plain.items[0]);

    plain.ok = false;
    const firstPlainItem = plain.items[0];
    if (firstPlainItem) firstPlainItem.count = 999;
    expect(encodedPlain).toEqual({ ok: true, items: [{ id: '1', count: 2 }] });

    const decodedPlain = decodeIdempotencyResult(encodedPlain) as typeof plain;
    expect(decodedPlain).toEqual(encodedPlain);
    expect(decodedPlain).not.toBe(encodedPlain);
    expect(decodedPlain.items).not.toBe(encodedPlain.items);
    expect(decodedPlain.items[0]).not.toBe(encodedPlain.items[0]);

    const firstEncodedItem = encodedPlain.items[0];
    if (firstEncodedItem) firstEncodedItem.id = 'mutated';
    expect(decodedPlain.items[0]?.id).toBe('1');

    const mixed = {
      plain: { a: 1 },
      when: new Date('2026-01-01T00:00:00.000Z'),
      $tag: 'literal',
      arr: [1, undefined, Number.NaN],
    };
    const encoded = encodeIdempotencyResult(mixed) as Record<string, unknown>;
    expect(encoded).not.toBe(mixed);
    expect(encoded.plain).not.toBe(mixed.plain);
    expect(encoded.$$tag).toBe('literal');
    mixed.plain.a = 42;
    expect((encoded.plain as { a: number }).a).toBe(1);
    const decoded = decodeIdempotencyResult(JSON.parse(JSON.stringify(encoded))) as typeof mixed;
    expect(decoded).toEqual({
      plain: { a: 1 },
      when: new Date('2026-01-01T00:00:00.000Z'),
      $tag: 'literal',
      arr: [1, undefined, Number.NaN],
    });
  });

  it('preserves baseline non-enumerable toJSON semantics in encodeIdempotencyResult', () => {
    // Plain object with non-enumerable toJSON: ignored (does not call toJSON and does not leak it to JSON.stringify).
    const plainWithToJson: Record<string, unknown> = { a: 1 };
    Object.defineProperty(plainWithToJson, 'toJSON', {
      value: () => ({ hijacked: true }),
      enumerable: false,
    });
    const encodedPlain = encodeIdempotencyResult(plainWithToJson);
    expect(encodedPlain).toEqual({ a: 1 });
    expect(JSON.stringify(encodedPlain)).toBe('{"a":1}');

    // Null-prototype object with non-enumerable toJSON: ignored the same way.
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: 2 });
    Object.defineProperty(nullProto, 'toJSON', {
      value: () => ({ hijacked: true }),
      enumerable: false,
    });
    const encodedNullProto = encodeIdempotencyResult(nullProto);
    expect(encodedNullProto).toEqual({ a: 2 });
    expect(JSON.stringify(encodedNullProto)).toBe('{"a":2}');

    // Class instance with prototype (non-enumerable) toJSON: invokes toJSON().
    class Amount {
      constructor(readonly cents: number) {}
      toJSON() {
        return { cents: this.cents, currency: 'USD' };
      }
    }
    expect(encodeIdempotencyResult(new Amount(500))).toEqual({ cents: 500, currency: 'USD' });

    // Class instance with own non-enumerable toJSON: invokes toJSON().
    class CustomBox {
      constructor(readonly raw: string) {
        Object.defineProperty(this, 'toJSON', {
          value: () => ({ boxed: this.raw }),
          enumerable: false,
        });
      }
    }
    expect(encodeIdempotencyResult(new CustomBox('ok'))).toEqual({ boxed: 'ok' });
  });
});
