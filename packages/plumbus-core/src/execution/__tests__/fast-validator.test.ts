import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createInMemoryIdempotencyStore } from '../../idempotency/index.js';
import { simulateFlow } from '../../testing/index.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { FlowDefinition } from '../../types/flow.js';
import type { AuthContext } from '../../types/security.js';
import { executeCapability } from '../capability-executor.js';
import { createExecutionContext } from '../context-factory.js';
import { executeIdempotent } from '../execute-idempotent.js';
import { fastSafeParse, getFastValidator } from '../fast-validator.js';

/**
 * Assert 100% structural, key-presence, prototype, sparse-array, and error-issue
 * equivalence between `fastSafeParse(schema, value)` and `schema.safeParse(value)`.
 */
function normalizeIssues(issues: readonly z.ZodIssue[]): unknown[] {
  return issues.map((issue) => {
    if (issue.code === 'invalid_union') {
      return {
        ...issue,
        unionErrors: issue.unionErrors.map((err) => normalizeIssues(err.issues)),
      };
    }
    return issue;
  });
}

function assertExactParity(schema: z.ZodTypeAny, value: unknown): void {
  const expected = schema.safeParse(value);
  const actual = fastSafeParse(schema, value);

  expect(actual.success).toBe(expected.success);
  if (expected.success && actual.success) {
    expect(actual.data).toStrictEqual(expected.data);
    assertShapeParity(actual.data, expected.data);
  } else if (!expected.success && !actual.success) {
    expect(normalizeIssues(actual.error.issues)).toEqual(normalizeIssues(expected.error.issues));
  }
}

function assertShapeParity(actual: unknown, expected: unknown): void {
  if (actual === null || expected === null) {
    expect(actual).toBe(expected);
    return;
  }
  if (typeof actual !== 'object' || typeof expected !== 'object') {
    expect(Object.is(actual, expected)).toBe(true);
    return;
  }
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual)).toBe(true);
    const aArr = actual as unknown[];
    expect(aArr.length).toBe(expected.length);
    for (let i = 0; i < expected.length; i++) {
      expect(i in aArr).toBe(i in expected);
      assertShapeParity(aArr[i], expected[i]);
    }
    return;
  }
  if (expected instanceof Date || expected instanceof Map || expected instanceof Set) {
    expect(actual).toStrictEqual(expected);
    return;
  }
  expect(Object.getPrototypeOf(actual)).toBe(Object.getPrototypeOf(expected));
  const aRec = actual as Record<string, unknown>;
  const eRec = expected as Record<string, unknown>;
  expect(Object.keys(aRec).sort()).toEqual(Object.keys(eRec).sort());
  for (const key of Object.keys(eRec)) {
    assertShapeParity(aRec[key], eRec[key]);
  }
}

describe('fast-validator: eligibility and WeakMap caching', () => {
  it('compiles eligible pure-check schemas and caches the compiled function', () => {
    const schema = z.object({
      id: z.string().min(1).max(32).startsWith('u_').endsWith('_1').includes('_'),
      tag: z
        .string()
        .length(4)
        .regex(/^[a-z]{4}$/),
      count: z.number().int().min(0).max(100),
      ratio: z.number().gt(0).lt(1).finite(),
      active: z.boolean(),
      role: z.enum(['admin', 'user']),
      lit: z.literal('v1'),
      opt: z.string().optional(),
      nullable: z.number().nullable(),
      nullish: z.boolean().nullish(),
      tags: z.array(z.string()).min(0).max(10),
      scores: z.array(z.number()),
      flags: z.array(z.boolean()),
      pair: z.tuple([z.string(), z.number()]),
      meta: z.record(z.string(), z.string()),
      either: z.union([z.string(), z.number()]),
    });

    const fn1 = getFastValidator(schema);
    const fn2 = getFastValidator(schema);
    expect(typeof fn1).toBe('function');
    expect(fn1).toBe(fn2);
  });

  it('marks transforming, format-checked, coerced, and unsupported schemas ineligible (null)', () => {
    const ineligibleSchemas: [string, z.ZodTypeAny][] = [
      ['ZodEffects transform', z.string().transform((s) => s.length)],
      ['ZodEffects refine', z.string().refine((s) => s.length > 0)],
      ['ZodEffects superRefine', z.object({ a: z.string() }).superRefine((_v, _c) => {})],
      ['ZodDefault', z.object({ a: z.string().default('x') })],
      ['ZodCatch', z.string().catch('fallback')],
      ['ZodDate', z.date()],
      ['ZodBigInt', z.bigint()],
      ['ZodSymbol', z.symbol()],
      ['ZodNaN', z.nan()],
      ['ZodMap', z.map(z.string(), z.number())],
      ['ZodSet', z.set(z.string())],
      ['ZodPromise', z.promise(z.string())],
      ['ZodFunction', z.function()],
      ['ZodPipeline', z.string().pipe(z.string().min(1))],
      ['ZodLazy', z.lazy(() => z.string())],
      ['ZodBranded', z.string().brand<'UserId'>()],
      ['ZodReadonly', z.object({ a: z.string() }).readonly()],
      ['ZodIntersection', z.intersection(z.object({ a: z.string() }), z.object({ b: z.number() }))],
      ['ZodCoerce string', z.coerce.string()],
      ['ZodCoerce number', z.coerce.number()],
      ['ZodCoerce boolean', z.coerce.boolean()],
      ['string.email', z.string().email()],
      ['string.uuid', z.string().uuid()],
      ['string.url', z.string().url()],
      ['string.datetime', z.string().datetime()],
      ['string.trim', z.string().trim()],
      ['string.toLowerCase', z.string().toLowerCase()],
      ['string.toUpperCase', z.string().toUpperCase()],
      ['string.regex global', z.string().regex(/abc/g)],
      ['string.regex sticky', z.string().regex(/abc/y)],
      ['number.multipleOf', z.number().multipleOf(0.5)],
      ['object.catchall', z.object({ a: z.string() }).catchall(z.number())],
      ['tuple.rest', z.tuple([z.string()]).rest(z.number())],
      ['record non-string key', z.record(z.enum(['a', 'b']), z.number())],
      ['object with toString key', z.object({ toString: z.string().optional() })],
      ['object with constructor key', z.object({ constructor: z.string().optional() })],
      ['object with __proto__ key', z.object({ ['__proto__']: z.string().optional() })],
      ['object with then key', z.object({ then: z.string().optional() })],
      ['object with catch key', z.object({ catch: z.string().optional() })],
      [
        'union with strip-object non-last branch',
        z.union([z.object({ a: z.string() }), z.object({ a: z.string(), b: z.number() })]),
      ],
      [
        'nested ineligible inside object array',
        z.object({ items: z.array(z.object({ createdAt: z.date() })) }),
      ],
    ];

    for (const [label, schema] of ineligibleSchemas) {
      expect(getFastValidator(schema), `Expected ${label} to be ineligible`).toBeNull();
    }
  });
});

describe('fast-validator: primitive and composite parity vectors', () => {
  it('matches Zod on strings, numbers, booleans, literals, enums, null, undefined, void, any, unknown, never', () => {
    const Status = { Active: 'active', Pending: 'pending' } as const;
    const NumericEnum = { Zero: 0, One: 1, 0: 'Zero', 1: 'One' } as const;

    const vectors: [z.ZodTypeAny, unknown[]][] = [
      [z.string(), ['', 'hello', 123, null, undefined, {}, []]],
      [
        z.string().min(2).max(5).startsWith('a').endsWith('z').includes('m', { position: 1 }),
        ['amz', 'ammz', 'az', 'ammmzz', 'bmz', 'amx', 'mza', 123],
      ],
      [
        z
          .string()
          .length(3)
          .regex(/^[a-z0-9]+$/),
        ['a1b', 'ab', 'abcd', 'A1b', 'a-b', null],
      ],
      [z.number(), [0, -0, 42, -3.14, Infinity, -Infinity, Number.NaN, '42', null, undefined]],
      [
        z.number().int().min(0).max(10),
        [0, -0, 1, 10, -1, 11, 1.5, Infinity, -Infinity, Number.NaN, '5'],
      ],
      [z.number().gt(0).lt(5).finite(), [0.001, 4.999, 0, 5, -1, Infinity, Number.NaN]],
      [
        z.number().safe(),
        [
          0,
          Number.MAX_SAFE_INTEGER,
          Number.MIN_SAFE_INTEGER,
          Number.MAX_SAFE_INTEGER + 1,
          Infinity,
        ],
      ],
      [z.boolean(), [true, false, 0, 1, 'true', null, undefined]],
      [z.null(), [null, undefined, false, 0, '']],
      [z.undefined(), [undefined, null, false, 0]],
      [z.void(), [undefined, null, 0]],
      [z.any(), [undefined, null, 0, 'x', { a: 1 }, [1, 2]]],
      [z.unknown(), [undefined, null, 0, 'x', { a: 1 }, [1, 2]]],
      [z.never(), [undefined, null, 0, 'x']],
      [z.literal('ok'), ['ok', 'no', 0, null, undefined]],
      [z.literal(0), [0, -0, 1, '0', false]],
      [z.literal(true), [true, false, 1]],
      [z.literal(null), [null, undefined]],
      [z.literal(undefined), [undefined, null]],
      [z.enum(['only']), ['only', 'other', 1, null]],
      [z.enum(['a', 'b', 'c']), ['a', 'b', 'c', 'd', '', null, 1]],
      [z.nativeEnum(Status), ['active', 'pending', 'Active', 'other', 0, null]],
      [z.nativeEnum(NumericEnum), [0, 1, -0, 2, 'Zero', '0', null]],
      [z.string().optional(), ['hi', undefined, null, 123]],
      [z.string().nullable(), ['hi', null, undefined, 123]],
      [z.string().nullish(), ['hi', null, undefined, 123]],
      [z.array(z.string()), [[], ['a', 'b'], ['a', 1], 'not-array', null]],
      [z.array(z.number()), [[], [1, 2.5, -0, Infinity], [1, Number.NaN], ['1']]],
      [z.array(z.boolean()), [[], [true, false], [true, 1]]],
      [z.array(z.string()).min(1).max(3), [[], ['a'], ['a', 'b', 'c'], ['a', 'b', 'c', 'd']]],
      [z.array(z.number()).length(2), [[1], [1, 2], [1, 2, 3]]],
      [z.tuple([z.string(), z.number()]), [['a', 1], ['a'], ['a', 1, 2], [1, 'a'], 'x']],
      [
        z.record(z.string(), z.number()),
        [{}, { a: 1, b: 2 }, { a: 1, b: 'bad' }, { a: Number.NaN }, [], null],
      ],
      [z.record(z.string(), z.any()), [{}, { a: undefined, b: 1 }]],
      [z.record(z.string().min(2), z.boolean()), [{}, { ab: true }, { a: true }, { ab: 'no' }]],
      [z.union([z.string(), z.number(), z.boolean()]), ['hi', 42, true, null, undefined, {}]],
      [
        z.union([z.string(), z.object({ a: z.number() })]),
        ['hi', { a: 1 }, { a: 1, extra: true }, { a: 'bad' }, 99],
      ],
      [
        z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('a'), x: z.number() }),
          z.object({ kind: z.enum(['b', 'c']), y: z.string() }),
          z.object({ kind: z.literal(null), z: z.boolean() }),
        ]),
        [
          { kind: 'a', x: 1 },
          { kind: 'a', x: 1, extra: 'strip-me' },
          { kind: 'b', y: 'ok' },
          { kind: 'c', y: 'ok' },
          { kind: null, z: true },
          { kind: 'unknown', x: 1 },
          { kind: 'a', x: 'bad' },
          null,
          [],
          new Date(),
        ],
      ],
    ];

    for (const [schema, inputs] of vectors) {
      for (const input of inputs) {
        assertExactParity(schema, input);
      }
    }
  });

  it('matches Zod across object arities 0..10 (all required and mixed optional)', () => {
    for (let arity = 0; arity <= 10; arity++) {
      const reqShape: Record<string, z.ZodTypeAny> = {};
      const validReq: Record<string, unknown> = {};
      for (let i = 0; i < arity; i++) {
        reqShape[`f${i}`] = i % 2 === 0 ? z.string() : z.number();
        validReq[`f${i}`] = i % 2 === 0 ? `v${i}` : i;
      }
      const reqSchema = z.object(reqShape);
      expect(getFastValidator(reqSchema)).not.toBeNull();

      assertExactParity(reqSchema, validReq);
      assertExactParity(reqSchema, { ...validReq, extraKey: 123 });
      if (arity > 0) {
        const missingLast = { ...validReq };
        delete missingLast[`f${arity - 1}`];
        assertExactParity(reqSchema, missingLast);
        assertExactParity(reqSchema, { ...validReq, f0: null });
      }
    }

    const mixedSchema = z.object({
      req1: z.string(),
      req2: z.number(),
      opt1: z.string().optional(),
      opt2: z.boolean().optional(),
      anyField: z.any(),
    });
    expect(getFastValidator(mixedSchema)).not.toBeNull();

    const mixedCases = [
      { req1: 'a', req2: 1 },
      { req1: 'a', req2: 1, opt1: 'x' },
      { req1: 'a', req2: 1, opt1: undefined },
      { req1: 'a', req2: 1, opt1: undefined, opt2: true, anyField: null },
      { req1: 'a', req2: 1, opt1: 'x', extra: 'strip' },
      { req1: 'a', req2: 1, extra: undefined },
      { req1: 'a', req2: 1, opt1: 999 },
      { req1: 'a' },
    ];
    for (const c of mixedCases) {
      assertExactParity(mixedSchema, c);
    }
  });
});

describe('fast-validator: adversarial & bad-condition stress tests', () => {
  it('handles extra keys on strip, strict, and passthrough objects (top-level and nested in arrays)', () => {
    const itemBase = z.object({ id: z.string(), val: z.number() });
    const stripSchema = z.object({ items: z.array(itemBase) });
    const strictSchema = z.object({ items: z.array(itemBase.strict()) }).strict();
    const passSchema = z.object({ items: z.array(itemBase.passthrough()) }).passthrough();

    const payloads = [
      { items: [{ id: '1', val: 10 }] },
      { items: [{ id: '1', val: 10, extra: 'nested' }] },
      { items: [{ id: '1', val: 10 }], topExtra: true },
      { items: [{ id: '1', val: 10, extra: undefined }], topExtra: undefined },
      { items: [{ id: '1', val: 'bad', extra: 1 }] },
    ];

    for (const schema of [stripSchema, strictSchema, passSchema]) {
      expect(getFastValidator(schema)).not.toBeNull();
      for (const p of payloads) {
        assertExactParity(schema, p);
      }
    }
  });

  it('handles __proto__, constructor, toString, thenables, null-proto, class instances, and non-plain objects', () => {
    const stripObj = z.object({ a: z.string() });
    const strictObj = z.object({ a: z.string() }).strict();
    const passObj = z.object({ a: z.string() }).passthrough();
    const recObj = z.record(z.string(), z.unknown());

    const protoPayload = JSON.parse('{"__proto__":{"polluted":1},"a":"ok"}') as unknown;
    const ctorPayload = { a: 'ok', constructor: 'not-a-fn' };
    const toStringPayload = { a: 'ok', toString: 'override' };
    const nullProtoPayload = Object.assign(Object.create(null), { a: 'ok' });
    const inheritedPayload = Object.create({ a: 'inherited' });
    class Box {
      a = 'from-class';
    }
    const classInstance = new Box();
    const thenable = {
      a: 'ok',
      then() {},
      catch() {},
    };
    const nonEnumKnownWithUnknown = { extra: 1 };
    Object.defineProperty(nonEnumKnownWithUnknown, 'a', {
      value: 'ok',
      enumerable: false,
    });
    const nonEnumKnownOnly = {};
    Object.defineProperty(nonEnumKnownOnly, 'a', {
      value: 'ok',
      enumerable: false,
    });

    const adversarialInputs: unknown[] = [
      protoPayload,
      ctorPayload,
      toStringPayload,
      nullProtoPayload,
      inheritedPayload,
      classInstance,
      thenable,
      nonEnumKnownWithUnknown,
      nonEnumKnownOnly,
      new Date(),
      new Map(),
      new Set(),
      /regex/,
      Promise.resolve('ok'),
      ['a'],
      null,
      undefined,
    ];

    for (const schema of [stripObj, strictObj, passObj, recObj]) {
      for (const input of adversarialInputs) {
        assertExactParity(schema, input);
      }
    }
  });

  it('handles sparse arrays identically to Zod (converting holes via fallback when element accepts undefined)', () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparseAny = new Array(3);
    sparseAny[1] = 'middle';

    const sparseStrings = new Array(2);
    sparseStrings[0] = 'ok';

    const sparseTuple = new Array(2);
    sparseTuple[1] = 'ok';

    assertExactParity(z.array(z.any()), sparseAny);
    assertExactParity(z.array(z.unknown()), sparseAny);
    assertExactParity(z.array(z.undefined()), new Array(2));
    assertExactParity(z.array(z.string().optional()), sparseAny);
    assertExactParity(z.array(z.string()), sparseStrings);
    assertExactParity(z.tuple([z.undefined(), z.string()]), sparseTuple);
  });

  it('preserves exact Zod union branch ordering when an earlier branch strips unknown keys', () => {
    const unionSchema = z.union([
      z.object({ a: z.string() }),
      z.object({ a: z.string(), b: z.number() }),
    ]);
    assertExactParity(unionSchema, { a: 'hi', b: 1 });
    assertExactParity(unionSchema, { a: 'hi' });
    assertExactParity(unionSchema, { b: 1 });
  });

  it('handles ineligible schemas via clean Zod fallback', () => {
    const transformSchema = z.object({
      email: z.string().email(),
      id: z.string().uuid(),
      ts: z.string().datetime(),
      createdAt: z.date(),
      big: z.bigint(),
      count: z.coerce.number(),
      label: z.string().default('unnamed'),
      upper: z.string().transform((s) => s.toUpperCase()),
      even: z.number().refine((n) => n % 2 === 0, 'must be even'),
    });

    expect(getFastValidator(transformSchema)).toBeNull();
    assertExactParity(transformSchema, {
      email: 'alice@example.com',
      id: '550e8400-e29b-41d4-a716-446655440000',
      ts: '2026-01-01T00:00:00Z',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      big: 42n,
      count: '7',
      upper: 'hello',
      even: 4,
    });
    assertExactParity(transformSchema, {
      email: 'not-an-email',
      id: 'not-uuid',
      ts: 'bad',
      createdAt: 'not-date',
      big: 42,
      count: 'nan',
      upper: 'hello',
      even: 3,
    });
  });

  it('handles deeply nested structures (depth 35)', () => {
    let schema: z.ZodTypeAny = z.object({ leaf: z.number().int() });
    let validPayload: unknown = { leaf: 7 };
    let invalidPayload: unknown = { leaf: 'not-an-int' };
    let extraKeyPayload: unknown = { leaf: 7, extra: 'strip' };

    for (let d = 0; d < 35; d++) {
      schema = z.object({ depth: z.number(), child: schema });
      validPayload = { depth: d, child: validPayload };
      invalidPayload = { depth: d, child: invalidPayload };
      extraKeyPayload = { depth: d, child: extraKeyPayload };
    }

    expect(getFastValidator(schema)).not.toBeNull();
    assertExactParity(schema, validPayload);
    assertExactParity(schema, invalidPayload);
    assertExactParity(schema, extraKeyPayload);
  });

  it('handles 10,000-row nested payload stress test (valid, tail invalid, tail extra key)', () => {
    const rowSchema = z.object({
      id: z.string(),
      amount: z.number(),
      status: z.enum(['active', 'pending']),
      tags: z.array(z.string()),
      meta: z.object({ region: z.string(), note: z.string().optional() }),
    });
    const listSchema = z.object({ total: z.number(), items: z.array(rowSchema) });
    expect(getFastValidator(listSchema)).not.toBeNull();

    const rows = Array.from({ length: 10_000 }, (_, i) => ({
      id: `r-${i}`,
      amount: i * 1.25,
      status: i % 2 === 0 ? 'active' : 'pending',
      tags: ['a', 'b'],
      meta: { region: 'us-east-1' },
    }));

    const valid = { total: 10_000, items: rows };
    const fastRes = fastSafeParse(listSchema, valid);
    expect(fastRes.success).toBe(true);
    if (fastRes.success) {
      expect(fastRes.data).toEqual(valid);
      expect(fastRes.data).not.toBe(valid);
      expect(fastRes.data.items).not.toBe(valid.items);
      expect(fastRes.data.items[0]).not.toBe(valid.items[0]);
    }

    const tailInvalid = {
      total: 10_000,
      items: rows.map((r, i) => (i === 9_999 ? { ...r, amount: Number.NaN } : r)),
    };
    assertExactParity(listSchema, tailInvalid);

    const tailExtra = {
      total: 10_000,
      items: rows.map((r, i) => (i === 9_999 ? { ...r, extra: 'drop-me' } : r)),
    };
    const fastExtra = fastSafeParse(listSchema, tailExtra);
    expect(fastExtra.success).toBe(true);
    if (fastExtra.success) {
      expect('extra' in (fastExtra.data.items[9_999] as Record<string, unknown>)).toBe(false);
    }
  });

  it('matches Zod across 120 deterministic fuzzed payloads on a rich nested schema', () => {
    const schema = z.object({
      id: z.string().min(1),
      kind: z.enum(['a', 'b', 'c']),
      score: z.number().min(-100).max(100),
      active: z.boolean(),
      optionalNote: z.string().optional(),
      nullableCount: z.number().int().nullable(),
      tags: z.array(z.string()),
      tuple: z.tuple([z.string(), z.boolean()]),
      event: z.discriminatedUnion('type', [
        z.object({ type: z.literal('click'), x: z.number(), y: z.number() }),
        z.object({ type: z.literal('view'), path: z.string() }),
      ]),
      attrs: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
    });
    expect(getFastValidator(schema)).not.toBeNull();

    // Deterministic LCG PRNG
    let seed = 0x51a7c3d1;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)] as T;

    for (let i = 0; i < 120; i++) {
      const obj: Record<string, unknown> = {
        id: next() < 0.85 ? `id-${i}` : pick(['', 42, null]),
        kind: next() < 0.85 ? pick(['a', 'b', 'c']) : pick(['d', 1, undefined]),
        score:
          next() < 0.85
            ? Math.round((next() * 200 - 100) * 10) / 10
            : pick([101, -101, Number.NaN, Infinity, '5']),
        active: next() < 0.85 ? next() < 0.5 : pick([0, 'true', null]),
        nullableCount:
          next() < 0.4
            ? null
            : next() < 0.85
              ? Math.floor(next() * 50)
              : pick([1.5, undefined, 'x']),
        tags: next() < 0.85 ? ['t1', 't2'].slice(0, Math.floor(next() * 3)) : pick([[1], 'nope']),
        tuple: next() < 0.85 ? ['k', next() < 0.5] : pick([['k'], ['k', true, 1], [1, true]]),
        event:
          next() < 0.45
            ? { type: 'click', x: Math.floor(next() * 100), y: next() < 0.85 ? 5 : 'bad' }
            : next() < 0.9
              ? { type: 'view', path: next() < 0.85 ? '/home' : 123 }
              : { type: 'other' },
        attrs: {
          k1: pick(['v', 1, true, null]),
          ...(next() < 0.15 ? { bad: {} } : {}),
        },
      };
      if (next() < 0.4) {
        obj.optionalNote = next() < 0.8 ? 'note' : next() < 0.9 ? undefined : 123;
      }
      if (next() < 0.25) {
        obj.unexpectedExtra = 'should-be-stripped';
      }
      assertExactParity(schema, obj);
    }
  });
});

describe('fast-validator: executeCapability integration parity', () => {
  function makeCtx() {
    const auth: AuthContext = {
      userId: 'u1',
      tenantId: 't1',
      roles: ['admin'],
      scopes: ['read', 'write'],
      provider: 'test',
    };
    return createExecutionContext({
      auth,
      data: {},
      audit: { record: vi.fn().mockResolvedValue(undefined) },
    });
  }

  it('strips extra keys on input and output identically to Zod', async () => {
    const cap = {
      name: 'echo',
      kind: 'query',
      domain: 'test',
      input: z.object({ id: z.string() }),
      output: z.object({ id: z.string(), ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      handler: async (_ctx: unknown, input: { id: string }) => {
        expect(Object.keys(input)).toEqual(['id']);
        return { id: input.id, ok: true, secret: 'must-strip' };
      },
    } as unknown as CapabilityContract;

    const res = await executeCapability(cap, makeCtx(), { id: 'abc', extraInput: 'drop-me' });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data).toStrictEqual({ id: 'abc', ok: true });
    }
  });

  it('preserves exact Zod error issues on invalid input and invalid output', async () => {
    const inputSchema = z.object({ count: z.number().int().min(1) });
    const outputSchema = z.object({ status: z.enum(['ok', 'done']) });
    const cap = {
      name: 'check',
      kind: 'query',
      domain: 'test',
      input: inputSchema,
      output: outputSchema,
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      handler: async () => ({ status: 'invalid-status' }),
    } as unknown as CapabilityContract;

    const badInput = { count: 0 };
    const inputRes = await executeCapability(cap, makeCtx(), badInput);
    const zodInputErr = inputSchema.safeParse(badInput);
    expect(inputRes.success).toBe(false);
    expect(zodInputErr.success).toBe(false);
    if (!inputRes.success && !zodInputErr.success) {
      expect(inputRes.error.code).toBe('validation');
      expect(inputRes.error.metadata?.issues).toEqual(zodInputErr.error.issues);
    }

    const outputRes = await executeCapability(cap, makeCtx(), { count: 5 });
    const zodOutputErr = outputSchema.safeParse({ status: 'invalid-status' });
    expect(outputRes.success).toBe(false);
    expect(zodOutputErr.success).toBe(false);
    if (!outputRes.success && !zodOutputErr.success) {
      expect(outputRes.error.code).toBe('internal');
      expect(outputRes.error.metadata?.issues).toEqual(zodOutputErr.error.issues);
    }
  });

  it('supports defaults, transforms, and refines via automatic Zod fallback', async () => {
    const cap = {
      name: 'transforming',
      kind: 'query',
      domain: 'test',
      input: z.object({
        name: z.string().trim().default('world'),
        count: z.coerce.number().refine((n) => n > 0),
      }),
      output: z.object({
        greeting: z.string(),
        doubled: z.number(),
      }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      handler: async (_ctx: unknown, input: { name: string; count: number }) => ({
        greeting: `Hello ${input.name}`,
        doubled: input.count * 2,
      }),
    } as unknown as CapabilityContract;

    const res = await executeCapability(cap, makeCtx(), { name: '  Alice  ', count: '3' });
    expect(res.success).toBe(true);
    if (res.success) {
      expect(res.data).toEqual({ greeting: 'Hello Alice', doubled: 6 });
    }
  });

  it('detaches caller objects, arrays, tuples, and records while keeping z.any()/z.unknown() references', () => {
    const opaque = { keepRef: true };
    const schema = z.object({
      nested: z.object({ count: z.number() }),
      items: z.array(z.object({ label: z.string() })),
      pair: z.tuple([z.string(), z.object({ ok: z.boolean() })]),
      attrs: z.record(z.string(), z.array(z.string())),
      rawAny: z.any(),
      rawUnknown: z.unknown(),
    });
    const shared = { label: 'a' };
    const input = Object.freeze({
      nested: Object.freeze({ count: 1 }),
      items: Object.freeze([shared, shared]),
      pair: ['k', { ok: true }] as [string, { ok: boolean }],
      attrs: { g: ['x'] },
      rawAny: opaque,
      rawUnknown: opaque,
    });

    const res = fastSafeParse(schema, input);
    expect(res.success).toBe(true);
    if (!res.success) return;

    expect(res.data).not.toBe(input);
    expect(res.data.nested).not.toBe(input.nested);
    expect(res.data.items).not.toBe(input.items);
    expect(res.data.items[0]).not.toBe(res.data.items[1]);
    expect(res.data.pair).not.toBe(input.pair);
    expect(res.data.attrs).not.toBe(input.attrs);
    expect(res.data.attrs.g).not.toBe(input.attrs.g);
    expect(res.data.rawAny).toBe(opaque);
    expect(res.data.rawUnknown).toBe(opaque);

    // Mutating returned output does not throw on previously frozen inputs or affect caller data
    res.data.nested.count = 99;
    if (res.data.items[0]) {
      res.data.items[0].label = 'changed';
    }
    expect(input.nested.count).toBe(1);
    expect(shared.label).toBe('a');
    expect(res.data.items[1]?.label).toBe('a');
  });

  it('prevents handler input mutation from corrupting caller retries, idempotency keys, flow state, or cached outputs', async () => {
    // 1. Handler mutates input + caller retries with same object & idempotency key
    const store = createInMemoryIdempotencyStore();
    const chargeCap = {
      name: 'charge',
      kind: 'action',
      domain: 'billing',
      input: z.object({ amount: z.number() }),
      output: z.object({ total: z.number() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      idempotency: { mode: 'optional' as const },
      handler: async (_ctx: unknown, input: { amount: number }) => {
        input.amount += 5;
        return { total: input.amount };
      },
    } as unknown as CapabilityContract;

    const callerPayload = { amount: 100 };
    const first = await executeIdempotent(chargeCap, makeCtx(), callerPayload, {
      key: 'idem-1',
      store,
    });
    expect(first).toEqual({ success: true, data: { total: 105 }, replayed: false });
    expect(callerPayload.amount).toBe(100);

    const retry = await executeIdempotent(chargeCap, makeCtx(), callerPayload, {
      key: 'idem-1',
      store,
    });
    expect(retry).toEqual({ success: true, data: { total: 105 }, replayed: true });

    // 2. Handler returning a module-level cached object: caller mutating output does not mutate cache
    const cachedOutput = { id: 'c1', tags: ['v1'] };
    const cachedCap = {
      name: 'getCached',
      kind: 'query',
      domain: 'billing',
      input: z.object({ id: z.string() }),
      output: z.object({ id: z.string(), tags: z.array(z.string()) }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      handler: async () => cachedOutput,
    } as unknown as CapabilityContract;

    const out1 = await executeCapability(cachedCap, makeCtx(), { id: 'c1' });
    expect(out1.success).toBe(true);
    if (out1.success) {
      out1.data.tags.push('mutated');
    }
    expect(cachedOutput.tags).toEqual(['v1']);

    // 3. Output with non-enumerable toJSON does not leak undeclared private fields on JSON.stringify
    const toJsonCap = {
      name: 'publicView',
      kind: 'query',
      domain: 'billing',
      input: z.object({ id: z.string() }),
      output: z.object({ id: z.string() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      handler: async () => {
        const val = { id: 'u1' };
        Object.defineProperty(val, 'toJSON', {
          enumerable: false,
          value: () => ({ id: 'u1', secret: 'leaked' }),
        });
        return val;
      },
    } as unknown as CapabilityContract;

    const pubRes = await executeCapability(toJsonCap, makeCtx(), { id: 'u1' });
    expect(pubRes.success).toBe(true);
    if (pubRes.success) {
      expect(JSON.stringify(pubRes.data)).toBe('{"id":"u1"}');
    }

    // 4. Flow step mutating literal frozen input and $input.items does not crash or corrupt later steps
    const mutatingStepCap = {
      name: 'mutateTags',
      kind: 'action',
      domain: 'billing',
      input: z.object({ tags: z.array(z.string()) }),
      output: z.object({ count: z.number() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      handler: async (_ctx: unknown, input: { tags: string[] }) => {
        input.tags.push('x');
        return { count: input.tags.length };
      },
    } as unknown as CapabilityContract;

    const flow = Object.freeze({
      name: 'tagFlow',
      domain: 'billing',
      input: z.object({ tags: z.array(z.string()) }),
      steps: Object.freeze([
        Object.freeze({
          name: 'step1',
          type: 'capability' as const,
          capability: 'billing.mutateTags',
          input: Object.freeze({ tags: Object.freeze(['a']) }),
        }),
        Object.freeze({
          name: 'step2',
          type: 'capability' as const,
          capability: 'billing.mutateTags',
          input: { tags: '$input.tags' },
        }),
        Object.freeze({
          name: 'step3',
          type: 'capability' as const,
          capability: 'billing.mutateTags',
          input: { tags: '$input.tags' },
        }),
      ]),
    }) as unknown as FlowDefinition;

    const sim = await simulateFlow(
      flow,
      { tags: ['init1', 'init2'] },
      { capabilities: [mutatingStepCap], auth: { roles: ['admin'] } },
    );
    expect(sim.status).toBe('completed');
    expect(sim.stepResults.get('step1')?.data).toEqual({ count: 2 });
    expect(sim.stepResults.get('step2')?.data).toEqual({ count: 3 });
    expect(sim.stepResults.get('step3')?.data).toEqual({ count: 3 });
  });

  it('takes the compiled fast path without calling schema._parse on valid input', () => {
    const schema = z.object({ id: z.string(), count: z.number().int() });
    const parseSpy = vi.spyOn(schema, '_parse');
    const res = fastSafeParse(schema, { id: 'ok', count: 42 });
    expect(res).toEqual({ success: true, data: { id: 'ok', count: 42 } });
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();
  });

  it('respects spied schema.safeParse methods', () => {
    const schema = z.object({ id: z.string() });
    const spy = vi.spyOn(schema, 'safeParse');
    const res = fastSafeParse(schema, { id: 'ok' });
    expect(res).toEqual({ success: true, data: { id: 'ok' } });
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});

describe('fast-validator: shapes that change after compilation', () => {
  it('delegates getter-backed fields to Zod on every parse', () => {
    let min = 1;
    const schema = z.object({
      get count() {
        return z.number().min(min);
      },
    });
    expect(fastSafeParse(schema, { count: 2 }).success).toBe(true);
    min = 3;
    expect(fastSafeParse(schema, { count: 2 }).success).toBe(false);
    expect(getFastValidator(schema)).toBeNull();
  });

  it('follows a field replaced on the live shape, also in a nested object', () => {
    const inner = z.object({ count: z.number() });
    const schema = z.object({ inner });
    expect(fastSafeParse(schema, { inner: { count: 2 } }).success).toBe(true);
    (inner.shape as { count: z.ZodNumber }).count = z.number().min(3);
    expect(schema.safeParse({ inner: { count: 2 } }).success).toBe(false);
    expect(fastSafeParse(schema, { inner: { count: 2 } }).success).toBe(false);
  });
});
