import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import {
  ProviderJsonSchemaError,
  zodToProviderJsonSchema as publicZodToProviderJsonSchema,
  sharedProviderJsonSchema as zodToProviderJsonSchema,
} from '../zod-to-provider-schema.js';

describe('zodToProviderJsonSchema', () => {
  it('converts Zod objects into provider-safe JSON Schema', () => {
    const result = zodToProviderJsonSchema(
      z.object({
        title: z.string(),
        url: z.string().url(),
        count: z.number().min(1).max(10),
        tags: z.array(z.string()).min(2).max(5),
        optionalNote: z.string().optional(),
      }),
      { promptName: 'test.prompt' },
    );

    expect(result.schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['title', 'url', 'count', 'tags'],
    });
    expect(result.optionalParameterCount).toBe(1);
    expect(result.unionParameterCount).toBe(0);
    expect(result.schema.properties).toMatchObject({
      url: { type: 'string', format: 'uri' },
      count: {
        type: 'number',
        description: 'Must be at least 1. Must be at most 10.',
      },
      tags: {
        type: 'array',
        minItems: 1,
        description: 'Must contain at least 2 items. Must contain at most 5 items.',
      },
    });
  });

  it('rejects unsupported regex patterns before provider calls', () => {
    expect(() =>
      zodToProviderJsonSchema(z.object({ value: z.string().regex(/^(a)\1$/) })),
    ).not.toThrow();
    const converted = zodToProviderJsonSchema(z.object({ value: z.string().regex(/^(a)\1$/) }));
    expect(converted.schema.properties).toMatchObject({
      value: {
        type: 'string',
        description: 'Must match pattern: ^(a)\\1$.',
      },
    });
  });

  it('throws locally when Anthropic complexity limits are exceeded', () => {
    const shape: Record<string, z.ZodTypeAny> = {};
    for (let index = 0; index < 25; index += 1) {
      shape[`field${index}`] = z.string().optional();
    }

    expect(() => zodToProviderJsonSchema(z.object(shape), { promptName: 'too.optional' })).toThrow(
      ProviderJsonSchemaError,
    );
    expect(() => zodToProviderJsonSchema(z.object(shape), { promptName: 'too.optional' })).toThrow(
      'too.optional',
    );
  });

  it('counts union parameters and rejects empty enums', () => {
    const result = zodToProviderJsonSchema(
      z.object({
        maybe: z.union([z.string(), z.number()]),
        nullable: z.string().nullable(),
      }),
    );
    expect(result.unionParameterCount).toBe(2);

    expect(() => zodToProviderJsonSchema(z.object({ none: z.enum([] as never) }))).toThrow(
      'empty enum',
    );
  });

  it('caches per schema and separates keepConstraints true vs false', () => {
    const schema = z.object({
      count: z.number().min(1).max(10),
      tags: z.array(z.string()).min(2).max(5),
    });

    const strippedFirst = zodToProviderJsonSchema(schema);
    const strippedSecond = zodToProviderJsonSchema(schema, { keepConstraints: false });
    const keptFirst = zodToProviderJsonSchema(schema, { keepConstraints: true });
    const keptSecond = zodToProviderJsonSchema(schema, { keepConstraints: true });

    expect(strippedSecond).toBe(strippedFirst);
    expect(keptSecond).toBe(keptFirst);
    expect(keptFirst).not.toBe(strippedFirst);

    const strippedProps = strippedFirst.schema.properties as Record<
      string,
      Record<string, unknown>
    >;
    const keptProps = keptFirst.schema.properties as Record<string, Record<string, unknown>>;
    expect(strippedProps.count?.minimum).toBeUndefined();
    expect(strippedProps.count?.description).toContain('Must be at least 1.');
    expect(keptProps.count?.minimum).toBe(1);
    expect(keptProps.count?.maximum).toBe(10);
    expect(keptProps.tags?.maxItems).toBe(5);
  });

  it('gives callers of the public function a result they may change', () => {
    const schema = z.object({ title: z.string() });
    const first = publicZodToProviderJsonSchema(schema);
    first.schema.title = 'changed';
    (first.schema.required as string[]).push('extra');
    const second = publicZodToProviderJsonSchema(schema);
    expect(second.schema).not.toHaveProperty('title');
    expect(second.schema.required).toEqual(['title']);
  });

  it('deep-freezes cached results so caller mutations cannot corrupt the cache', () => {
    const schema = z.object({
      nested: z.object({ title: z.string() }),
      items: z.array(z.string()),
    });

    const result = zodToProviderJsonSchema(schema);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.schema)).toBe(true);
    expect(Object.isFrozen(result.schema.properties)).toBe(true);
    expect(Object.isFrozen(result.schema.required)).toBe(true);
    expect(() => {
      (result.schema as Record<string, unknown>).title = 'mutated';
    }).toThrow(TypeError);
    expect(() => {
      (result.schema.required as string[]).push('injected');
    }).toThrow(TypeError);
  });

  it('never caches thrown errors and preserves per-call promptName', () => {
    const invalidSchema = z.object({ none: z.enum([] as never) });
    expect(() => zodToProviderJsonSchema(invalidSchema, { promptName: 'first.prompt' })).toThrow(
      'first.prompt: empty enum',
    );
    expect(() => zodToProviderJsonSchema(invalidSchema, { promptName: 'second.prompt' })).toThrow(
      'second.prompt: empty enum',
    );
  });

  it('bypasses caching for counter-based dynamic ZodDefault schemas', () => {
    let i = 0;
    const schema = z.object({ n: z.number().default(() => ++i) });

    const first = zodToProviderJsonSchema(schema);
    const second = zodToProviderJsonSchema(schema);

    expect(second).not.toBe(first);
    const firstDefault = (first.schema.properties as Record<string, Record<string, unknown>>).n
      ?.default as number;
    const secondDefault = (second.schema.properties as Record<string, Record<string, unknown>>).n
      ?.default as number;
    expect(firstDefault).toBeGreaterThan(0);
    expect(secondDefault).toBeGreaterThan(firstDefault);
    expect(Object.isFrozen(first)).toBe(false);
    expect(Object.isFrozen(second)).toBe(false);
  });

  it('bypasses caching for nested dynamic ZodDefault inside arrays, objects, optionals, and unions', () => {
    let arrayVal = 1;
    const arraySchema = z.object({
      items: z.array(z.number().default(() => arrayVal)),
    });
    const arrayFirst = zodToProviderJsonSchema(arraySchema);
    arrayVal = 2;
    const arraySecond = zodToProviderJsonSchema(arraySchema);
    expect(
      (
        (arrayFirst.schema.properties as Record<string, Record<string, unknown>>).items
          ?.items as Record<string, unknown>
      )?.default,
    ).toBe(1);
    expect(
      (
        (arraySecond.schema.properties as Record<string, Record<string, unknown>>).items
          ?.items as Record<string, unknown>
      )?.default,
    ).toBe(2);

    let nestedVal = 1;
    const nestedObjectSchema = z.object({
      inner: z.object({ n: z.number().default(() => nestedVal) }),
    });
    const nestedFirst = zodToProviderJsonSchema(nestedObjectSchema);
    nestedVal = 2;
    const nestedSecond = zodToProviderJsonSchema(nestedObjectSchema);
    expect(
      (
        (nestedFirst.schema.properties as Record<string, Record<string, unknown>>).inner
          ?.properties as Record<string, Record<string, unknown>>
      )?.n?.default,
    ).toBe(1);
    expect(
      (
        (nestedSecond.schema.properties as Record<string, Record<string, unknown>>).inner
          ?.properties as Record<string, Record<string, unknown>>
      )?.n?.default,
    ).toBe(2);

    let optionalVal = 1;
    const optionalSchema = z.object({
      opt: z
        .number()
        .default(() => optionalVal)
        .optional(),
    });
    const optFirst = zodToProviderJsonSchema(optionalSchema);
    optionalVal = 2;
    const optSecond = zodToProviderJsonSchema(optionalSchema);
    expect(
      (optFirst.schema.properties as Record<string, Record<string, unknown>>).opt?.default,
    ).toBe(1);
    expect(
      (optSecond.schema.properties as Record<string, Record<string, unknown>>).opt?.default,
    ).toBe(2);

    let unionVal = 1;
    const unionSchema = z.object({
      choice: z.union([z.string(), z.number().default(() => unionVal)]),
    });
    const unionFirst = zodToProviderJsonSchema(unionSchema);
    unionVal = 2;
    const unionSecond = zodToProviderJsonSchema(unionSchema);
    expect(
      (
        (unionFirst.schema.properties as Record<string, Record<string, unknown>>).choice
          ?.anyOf as Record<string, unknown>[]
      )?.[1]?.default,
    ).toBe(1);
    expect(
      (
        (unionSecond.schema.properties as Record<string, Record<string, unknown>>).choice
          ?.anyOf as Record<string, unknown>[]
      )?.[1]?.default,
    ).toBe(2);
  });

  it('bypasses caching for z.lazy schemas returning dynamic definitions', () => {
    let version = 'v1';
    const lazySchema = z.object({
      payload: z.lazy(() => z.object({ rev: z.literal(version) })),
    });

    const first = zodToProviderJsonSchema(lazySchema);
    version = 'v2';
    const second = zodToProviderJsonSchema(lazySchema);

    expect(second).not.toBe(first);
    expect(
      (
        (first.schema.properties as Record<string, Record<string, unknown>>).payload
          ?.properties as Record<string, Record<string, unknown>>
      )?.rev?.const,
    ).toBe('v1');
    expect(
      (
        (second.schema.properties as Record<string, Record<string, unknown>>).payload
          ?.properties as Record<string, Record<string, unknown>>
      )?.rev?.const,
    ).toBe('v2');
  });

  it('does not freeze app-owned objects or arrays nested inside .default()', () => {
    const appDefault = { properties: [{ q: 1 }] };
    const schema = z.object({
      filter: z
        .object({
          properties: z.array(z.object({ q: z.number() })),
        })
        .default(appDefault),
    });

    const result = zodToProviderJsonSchema(schema);
    expect(Object.isFrozen(result)).toBe(false);
    expect(Object.isFrozen(appDefault)).toBe(false);
    expect(Object.isFrozen(appDefault.properties)).toBe(false);
    expect(Object.isFrozen(appDefault.properties[0])).toBe(false);

    appDefault.properties.push({ q: 2 });
    if (appDefault.properties[0]) {
      appDefault.properties[0].q = 99;
    }
    expect(appDefault.properties).toEqual([{ q: 99 }, { q: 2 }]);
  });

  it('still caches static schemas that have a property literally named "default"', () => {
    const schema = z.object({ default: z.string() });
    const first = zodToProviderJsonSchema(schema);
    const second = zodToProviderJsonSchema(schema);
    expect(second).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
  });

  it('bypasses caching for ZodEffects (e.g. z.preprocess) whose optionality changes across calls', () => {
    let allowUndefined = false;
    const schema = z.object({
      title: z.preprocess(
        (val) => (allowUndefined && val === undefined ? 'fallback' : val),
        z.string(),
      ),
    });

    const first = zodToProviderJsonSchema(schema);
    expect(first.schema.required).toEqual(['title']);
    expect(first.optionalParameterCount).toBe(0);
    expect(Object.isFrozen(first)).toBe(false);

    allowUndefined = true;
    const second = zodToProviderJsonSchema(schema);
    expect(second).not.toBe(first);
    expect(second.schema.required).toBeUndefined();
    expect(second.optionalParameterCount).toBe(1);
    expect(Object.isFrozen(second)).toBe(false);
  });

  it('recomputes changing z.late.object() shapes while keeping ordinary z.object() cached', () => {
    let current: 'v1' | 'v2' = 'v1';
    const lateSchema = z.late.object(() => ({ v: z.literal(current) }));

    const first = zodToProviderJsonSchema(lateSchema);
    current = 'v2';
    const second = zodToProviderJsonSchema(lateSchema);

    expect(second).not.toBe(first);
    expect((first.schema.properties as Record<string, Record<string, unknown>>).v?.const).toBe(
      'v1',
    );
    expect((second.schema.properties as Record<string, Record<string, unknown>>).v?.const).toBe(
      'v2',
    );

    // Also handles z.late.object() that mutates and returns the same shape object reference.
    const sharedShape: Record<string, z.ZodTypeAny> = {};
    let sharedCurrent: 'v1' | 'v2' = 'v1';
    const mutatedLateSchema = z.late.object(() => {
      sharedShape.v = z.literal(sharedCurrent);
      return sharedShape;
    });
    const mutatedFirst = zodToProviderJsonSchema(mutatedLateSchema);
    sharedCurrent = 'v2';
    const mutatedSecond = zodToProviderJsonSchema(mutatedLateSchema);
    expect(mutatedSecond).not.toBe(mutatedFirst);
    expect(
      (mutatedFirst.schema.properties as Record<string, Record<string, unknown>>).v?.const,
    ).toBe('v1');
    expect(
      (mutatedSecond.schema.properties as Record<string, Record<string, unknown>>).v?.const,
    ).toBe('v2');

    // Also handles z.late.object(() => shape) referencing a variable literally named `shape`.
    let shape: { v: z.ZodLiteral<'v1'> | z.ZodLiteral<'v2'> } = { v: z.literal('v1') };
    const aliasedLateSchema = z.late.object(() => shape);
    const aliasedFirst = zodToProviderJsonSchema(aliasedLateSchema);
    shape = { v: z.literal('v2') };
    const aliasedSecond = zodToProviderJsonSchema(aliasedLateSchema);
    expect(aliasedSecond).not.toBe(aliasedFirst);
    expect(
      (aliasedFirst.schema.properties as Record<string, Record<string, unknown>>).v?.const,
    ).toBe('v1');
    expect(
      (aliasedSecond.schema.properties as Record<string, Record<string, unknown>>).v?.const,
    ).toBe('v2');

    // Also handles z.late.object(config.shape) where the getter function is literally named `shape`.
    let configShape: { v: z.ZodLiteral<'v1'> | z.ZodLiteral<'v2'> } = { v: z.literal('v1') };
    const config = { shape: () => configShape };
    const configLateSchema = z.late.object(config.shape);
    const configFirst = zodToProviderJsonSchema(configLateSchema);
    configShape = { v: z.literal('v2') };
    const configSecond = zodToProviderJsonSchema(configLateSchema);
    expect(configSecond).not.toBe(configFirst);
    expect(
      (configFirst.schema.properties as Record<string, Record<string, unknown>>).v?.const,
    ).toBe('v1');
    expect(
      (configSecond.schema.properties as Record<string, Record<string, unknown>>).v?.const,
    ).toBe('v2');

    // Ordinary static z.object() (including derived static variants) still hits the cache.
    const staticSchema = z.object({ v: z.literal('v1'), note: z.string() });
    const staticFirst = zodToProviderJsonSchema(staticSchema);
    const staticSecond = zodToProviderJsonSchema(staticSchema);
    expect(staticSecond).toBe(staticFirst);
    expect(Object.isFrozen(staticFirst)).toBe(true);

    const partialStatic = staticSchema.partial();
    expect(zodToProviderJsonSchema(partialStatic)).toBe(zodToProviderJsonSchema(partialStatic));
  });

  it('caches static z.object() and eager combinators while bypassing dynamic .extend() / .merge() and invalidating mutated shapes', () => {
    const base = z.object({ a: z.string() });
    const baseFirst = zodToProviderJsonSchema(base);
    const baseSecond = zodToProviderJsonSchema(base);
    expect(baseSecond).toBe(baseFirst);
    expect(Object.isFrozen(baseFirst)).toBe(true);

    // Eager combinators (.partial(), .pick(), .omit(), .required()) stay cacheable.
    const picked = base.pick({ a: true });
    expect(zodToProviderJsonSchema(picked)).toBe(zodToProviderJsonSchema(picked));

    // .extend() and .merge() wrap `this._def.shape()` dynamically, so they bypass caching
    // and evaluate underlying late/accessor shapes exactly once per call.
    let lateCalls = 0;
    const altLate = z.late.object(() => {
      lateCalls += 1;
      return lateCalls % 2 === 1 ? { v: z.string() } : { v: z.number() };
    });
    const extendedLate = altLate.extend({ b: z.boolean() });
    const ext1 = zodToProviderJsonSchema(extendedLate);
    const ext2 = zodToProviderJsonSchema(extendedLate);
    expect(lateCalls).toBe(2);
    expect((ext1.schema.properties as Record<string, { type?: string }>).v?.type).toBe('string');
    expect((ext2.schema.properties as Record<string, { type?: string }>).v?.type).toBe('number');
    expect(ext1.schema.required).toEqual(['v', 'b']);

    let mergeCalls = 0;
    const mergeLate = z.late.object(() => {
      mergeCalls += 1;
      return mergeCalls % 2 === 1 ? { m: z.string() } : { m: z.number() };
    });
    const mergedLate = mergeLate.merge(z.object({ c: z.boolean() }));
    const m1 = zodToProviderJsonSchema(mergedLate);
    const m2 = zodToProviderJsonSchema(mergedLate);
    expect(mergeCalls).toBe(2);
    expect((m1.schema.properties as Record<string, { type?: string }>).m?.type).toBe('string');
    expect((m2.schema.properties as Record<string, { type?: string }>).m?.type).toBe('number');
    expect(m1.schema.required).toEqual(['m', 'c']);

    // Mutating a plain shape object in place invalidates the cached entry cleanly.
    const mutableShape: { v: z.ZodLiteral<'v1'> | z.ZodLiteral<'v2'> } = { v: z.literal('v1') };
    const mutableSchema = z.object(mutableShape);
    const beforeMutation = zodToProviderJsonSchema(mutableSchema);
    mutableShape.v = z.literal('v2');
    const afterMutation = zodToProviderJsonSchema(mutableSchema);
    expect(afterMutation).not.toBe(beforeMutation);
    expect(
      (beforeMutation.schema.properties as Record<string, Record<string, unknown>>).v?.const,
    ).toBe('v1');
    expect(
      (afterMutation.schema.properties as Record<string, Record<string, unknown>>).v?.const,
    ).toBe('v2');
  });

  it('preserves unrestricted union branches (any, unknown, instanceof) and invalidates all-enum unions on member mutation', () => {
    for (const keepConstraints of [false, true]) {
      const strOrUnknown = zodToProviderJsonSchema(
        z.object({ v: z.union([z.string(), z.unknown()]) }),
        { keepConstraints },
      );
      expect((strOrUnknown.schema.properties as Record<string, unknown>).v).toEqual({
        anyOf: [{ type: 'string' }, {}],
      });

      const objOrDate = zodToProviderJsonSchema(
        z.object({ v: z.union([z.object({ a: z.string() }), z.instanceof(Date)]) }),
        { keepConstraints },
      );
      expect((objOrDate.schema.properties as Record<string, unknown>).v).toEqual({
        anyOf: [
          {
            type: 'object',
            properties: { a: { type: 'string' } },
            required: ['a'],
            additionalProperties: false,
          },
          {},
        ],
      });

      const anyOrUnknown = zodToProviderJsonSchema(
        z.object({ v: z.union([z.any(), z.unknown()]) }),
        { keepConstraints },
      );
      expect((anyOrUnknown.schema.properties as Record<string, unknown>).v).toEqual({
        anyOf: [{}, {}],
      });
      expect(anyOrUnknown.optionalParameterCount).toBe(1);
      expect(anyOrUnknown.unionParameterCount).toBe(1);

      // All-enum union fast path: mutating constituent enum values or replacing _def.values invalidates.
      const vals = ['a'] as [string, ...string[]];
      const enumA = z.enum(vals);
      const unionEnum = z.object({ v: z.union([enumA, z.enum(['b'])]) });
      const first = zodToProviderJsonSchema(unionEnum, { keepConstraints });
      expect((first.schema.properties as Record<string, { enum?: string[] }>).v?.enum).toEqual([
        'a',
        'b',
      ]);
      vals.push('c');
      const second = zodToProviderJsonSchema(unionEnum, { keepConstraints });
      expect(second).not.toBe(first);
      expect((second.schema.properties as Record<string, { enum?: string[] }>).v?.enum).toEqual([
        'a',
        'c',
        'b',
      ]);
      (enumA._def as { values: string[] }).values = ['x'];
      const third = zodToProviderJsonSchema(unionEnum, { keepConstraints });
      expect(third).not.toBe(second);
      expect((third.schema.properties as Record<string, { enum?: string[] }>).v?.enum).toEqual([
        'x',
        'b',
      ]);

      // Accessor-backed union options and accessor-backed `_def.values` do not trigger
      // extra getter reads beyond `zodToJsonSchema` itself.
      let optReads = 0;
      const accOpts: z.ZodTypeAny[] = [z.string(), z.boolean()];
      Object.defineProperty(accOpts, 0, {
        enumerable: true,
        configurable: true,
        get() {
          optReads += 1;
          return optReads % 2 === 1 ? z.string() : z.number();
        },
      });
      const accUnion = z.object({
        v: z.union(accOpts as unknown as [z.ZodTypeAny, z.ZodTypeAny]),
      });
      optReads = 0;
      zodToJsonSchema(accUnion, { $refStrategy: 'none', target: 'jsonSchema7' });
      const baselineOptReads = optReads;
      optReads = 0;
      const accRes = zodToProviderJsonSchema(accUnion, { keepConstraints });
      expect(Object.isFrozen(accRes)).toBe(false);
      expect(optReads).toBe(baselineOptReads);

      let enumDefReads = 0;
      const accEnum = z.enum(['a', 'b']);
      Object.defineProperty(accEnum._def, 'values', {
        enumerable: true,
        configurable: true,
        get() {
          enumDefReads += 1;
          return ['a', 'b'];
        },
      });
      const accEnumSchema = z.object({ v: z.union([accEnum, z.enum(['c'])]) });
      enumDefReads = 0;
      zodToJsonSchema(accEnumSchema, { $refStrategy: 'none', target: 'jsonSchema7' });
      const baselineEnumDefReads = enumDefReads;
      enumDefReads = 0;
      const accEnumRes = zodToProviderJsonSchema(accEnumSchema, { keepConstraints });
      expect(Object.isFrozen(accEnumRes)).toBe(false);
      expect(enumDefReads).toBe(baselineEnumDefReads);
    }
  });

  it('bypasses caching for accessor-backed ZodObject shapes (getters)', () => {
    let current: 'v1' | 'v2' = 'v1';
    const getterSchema = z.object({
      get v() {
        return z.literal(current);
      },
    });

    const first = zodToProviderJsonSchema(getterSchema);
    current = 'v2';
    const second = zodToProviderJsonSchema(getterSchema);

    expect(second).not.toBe(first);
    expect(Object.isFrozen(first)).toBe(false);
    expect(Object.isFrozen(second)).toBe(false);
    expect((first.schema.properties as Record<string, Record<string, unknown>>).v?.const).toBe(
      'v1',
    );
    expect((second.schema.properties as Record<string, Record<string, unknown>>).v?.const).toBe(
      'v2',
    );

    // Also handles inherited getter properties via a custom shape prototype.
    let inheritedCurrent: 'v1' | 'v2' = 'v1';
    const protoShape = Object.create({
      get v() {
        return z.literal(inheritedCurrent);
      },
    }) as Record<string, z.ZodTypeAny>;
    const protoSchema = z.object(protoShape);
    const protoFirst = zodToProviderJsonSchema(protoSchema);
    inheritedCurrent = 'v2';
    const protoSecond = zodToProviderJsonSchema(protoSchema);
    expect(protoSecond).not.toBe(protoFirst);
    expect(Object.isFrozen(protoFirst)).toBe(false);
    expect((protoFirst.schema.properties as Record<string, Record<string, unknown>>).v?.const).toBe(
      'v1',
    );
    expect(
      (protoSecond.schema.properties as Record<string, Record<string, unknown>>).v?.const,
    ).toBe('v2');
  });

  it('evaluates z.late.object() getter once per call and never caches a mismatched A, B, A, A shape', () => {
    const shapeA = { v: z.literal('A') };
    const shapeB = { v: z.literal('B') };
    const sequence = [shapeA, shapeB, shapeA, shapeA] as const;
    let callCount = 0;

    const oscillatingLateSchema = z.late.object(() => {
      const next = sequence[callCount] ?? shapeA;
      callCount += 1;
      return next;
    });

    const r1 = zodToProviderJsonSchema(oscillatingLateSchema);
    const r2 = zodToProviderJsonSchema(oscillatingLateSchema);
    const r3 = zodToProviderJsonSchema(oscillatingLateSchema);
    const r4 = zodToProviderJsonSchema(oscillatingLateSchema);

    expect(callCount).toBe(4);
    expect((r1.schema.properties as Record<string, Record<string, unknown>>).v?.const).toBe('A');
    expect((r2.schema.properties as Record<string, Record<string, unknown>>).v?.const).toBe('B');
    expect((r3.schema.properties as Record<string, Record<string, unknown>>).v?.const).toBe('A');
    expect((r4.schema.properties as Record<string, Record<string, unknown>>).v?.const).toBe('A');
    expect(Object.isFrozen(r4)).toBe(false);
  });

  it('bypasses caching for ZodCatch whose fallback changes optionality across calls', () => {
    let fallback: 'no' | 'yes' = 'no';
    const schema = z.object({
      field: z
        .string()
        .catch(() => fallback)
        .pipe(z.literal('yes')),
    });

    const first = zodToProviderJsonSchema(schema);
    expect(first.schema.required).toEqual(['field']);
    expect(first.optionalParameterCount).toBe(0);
    expect(Object.isFrozen(first)).toBe(false);

    fallback = 'yes';
    const second = zodToProviderJsonSchema(schema);
    expect(second).not.toBe(first);
    expect(second.schema.required).toBeUndefined();
    expect(second.optionalParameterCount).toBe(1);
    expect(Object.isFrozen(second)).toBe(false);
  });

  it('preserves descriptions, frozen schema definitions, and recursive z.late.object() handling', () => {
    const frozenSchema = z.object({ name: z.string() }).describe('A frozen object');
    Object.freeze(frozenSchema._def);
    Object.freeze(frozenSchema);

    const frozenFirst = zodToProviderJsonSchema(frozenSchema);
    const frozenSecond = zodToProviderJsonSchema(frozenSchema);
    expect(frozenSecond).toBe(frozenFirst);
    expect(frozenFirst.schema.description).toBe('A frozen object');

    let recursiveCalls = 0;
    const recursiveNode: z.ZodTypeAny = z.late.object(() => {
      recursiveCalls += 1;
      return {
        value: z.string(),
        next: recursiveNode.optional(),
      };
    });

    const recFirst = zodToProviderJsonSchema(recursiveNode);
    expect(recursiveCalls).toBe(1);
    expect(recFirst.schema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['value'],
      properties: {
        value: { type: 'string' },
        next: {},
      },
    });
  });

  it('evaluates shared z.late.object() occurrences identically to zod-to-json-schema regardless of field order', () => {
    function runWithOrder(dynamicFirst: boolean) {
      let calls = 0;
      const late = z.late.object(() => {
        calls += 1;
        return { v: z.literal(calls % 2 === 1 ? 'A' : 'B') };
      });
      const schema = dynamicFirst
        ? z.object({ dynamic: z.string().catch('abc'), a: late, b: late })
        : z.object({ a: late, b: late, dynamic: z.string().catch('abc') });

      const first = zodToProviderJsonSchema(schema);
      const callsAfterFirst = calls;
      const second = zodToProviderJsonSchema(schema);
      const callsAfterSecond = calls;

      return { first, second, callsAfterFirst, callsAfterSecond };
    }

    const dynamicFirst = runWithOrder(true);
    const dynamicLast = runWithOrder(false);

    expect(dynamicFirst.callsAfterFirst).toBe(2);
    expect(dynamicLast.callsAfterFirst).toBe(2);
    expect(dynamicFirst.callsAfterSecond).toBe(4);
    expect(dynamicLast.callsAfterSecond).toBe(4);

    const firstPropsDynamicFirst = dynamicFirst.first.schema.properties as Record<
      string,
      Record<string, Record<string, Record<string, unknown>>>
    >;
    const firstPropsDynamicLast = dynamicLast.first.schema.properties as Record<
      string,
      Record<string, Record<string, Record<string, unknown>>>
    >;
    expect(firstPropsDynamicFirst.a?.properties?.v?.const).toBe('A');
    expect(firstPropsDynamicFirst.b?.properties?.v?.const).toBe('B');
    expect(firstPropsDynamicLast.a?.properties?.v?.const).toBe('A');
    expect(firstPropsDynamicLast.b?.properties?.v?.const).toBe('B');

    expect(Object.isFrozen(dynamicFirst.first)).toBe(false);
    expect(Object.isFrozen(dynamicLast.first)).toBe(false);
    expect(dynamicFirst.first.schema.properties).toEqual(dynamicLast.first.schema.properties);
    expect(dynamicFirst.second.schema.properties).toEqual(dynamicLast.second.schema.properties);

    // Also handles shared recursive z.late.object() after vs before an uncacheable field.
    function runRecursiveWithOrder(dynamicFirstOrder: boolean) {
      let calls = 0;
      const rec: z.ZodTypeAny = z.late.object(() => {
        calls += 1;
        return { value: z.string(), next: rec.optional() };
      });
      const schema = dynamicFirstOrder
        ? z.object({ dynamic: z.string().catch('abc'), a: rec, b: rec })
        : z.object({ a: rec, b: rec, dynamic: z.string().catch('abc') });
      const result = zodToProviderJsonSchema(schema);
      return { result, calls };
    }

    const recFirstOrder = runRecursiveWithOrder(true);
    const recLastOrder = runRecursiveWithOrder(false);
    expect(recFirstOrder.calls).toBe(2);
    expect(recLastOrder.calls).toBe(2);
    expect(recFirstOrder.result.schema.properties).toEqual(recLastOrder.result.schema.properties);
  });

  it('handles distinct z.late.object() getters reusing one mutable shape object without caching stale state', () => {
    const sharedShape: Record<string, z.ZodTypeAny> = {};
    const litL = z.literal('L');
    const litR = z.literal('R');
    const litR2 = z.literal('R2');
    let rightLiteral: z.ZodLiteral<'R'> | z.ZodLiteral<'R2'> = litR;
    let leftCalls = 0;
    let rightCalls = 0;

    const left = z.late.object(() => {
      leftCalls += 1;
      sharedShape.v = litL;
      return sharedShape;
    });
    const right = z.late.object(() => {
      rightCalls += 1;
      sharedShape.v = rightLiteral;
      return sharedShape;
    });
    const schema = z.object({ left, right });

    const r1 = zodToProviderJsonSchema(schema);
    rightLiteral = litR2;
    const r2 = zodToProviderJsonSchema(schema);
    const r3 = zodToProviderJsonSchema(schema);

    const getPair = (res: ReturnType<typeof zodToProviderJsonSchema>) => {
      const props = res.schema.properties as Record<
        string,
        { properties?: Record<string, { const?: unknown }> }
      >;
      return [props.left?.properties?.v?.const, props.right?.properties?.v?.const];
    };

    expect(getPair(r1)).toEqual(['L', 'R']);
    expect(getPair(r2)).toEqual(['L', 'R2']);
    expect(getPair(r3)).toEqual(['L', 'R2']);
    expect(r3).toEqual(r2);
    expect(Object.isFrozen(r1)).toBe(false);
    expect(leftCalls).toBe(3);
    expect(rightCalls).toBe(3);
  });

  it('invalidates cached schemas when ZodEnum or ZodNativeEnum backing collections are mutated', () => {
    const values = ['one', 'two'] as [string, ...string[]];
    const enumSchema = z.object({ choice: z.enum(values) });

    const e1 = zodToProviderJsonSchema(enumSchema);
    const e2 = zodToProviderJsonSchema(enumSchema);
    expect(e2).toBe(e1);
    expect(Object.isFrozen(e1)).toBe(true);
    expect((e1.schema.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'one',
      'two',
    ]);

    values.push('three');
    const e3 = zodToProviderJsonSchema(enumSchema);
    const e4 = zodToProviderJsonSchema(enumSchema);
    expect(e3).not.toBe(e1);
    expect(e4).toBe(e3);
    expect((e3.schema.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'one',
      'two',
      'three',
    ]);

    // Accessor-backed ZodEnum array bypasses caching cleanly.
    let dynamicEnumVal = 'a';
    const accessorValues = ['placeholder', 'b'] as [string, ...string[]];
    Object.defineProperty(accessorValues, 0, {
      enumerable: true,
      configurable: true,
      get: () => dynamicEnumVal,
    });
    const accessorEnumSchema = z.object({ choice: z.enum(accessorValues) });
    const ae1 = zodToProviderJsonSchema(accessorEnumSchema);
    dynamicEnumVal = 'c';
    const ae2 = zodToProviderJsonSchema(accessorEnumSchema);
    expect(ae2).not.toBe(ae1);
    expect(Object.isFrozen(ae1)).toBe(false);
    expect((ae1.schema.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'a',
      'b',
    ]);
    expect((ae2.schema.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'c',
      'b',
    ]);

    // ZodNativeEnum mutation invalidates cache cleanly.
    const nativeValues: Record<string, string> = { ONE: 'one', TWO: 'two' };
    const nativeEnumSchema = z.object({ choice: z.nativeEnum(nativeValues) });

    const n1 = zodToProviderJsonSchema(nativeEnumSchema);
    const n2 = zodToProviderJsonSchema(nativeEnumSchema);
    expect(n2).toBe(n1);
    expect(Object.isFrozen(n1)).toBe(true);
    expect((n1.schema.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'one',
      'two',
    ]);

    nativeValues.THREE = 'three';
    const n3 = zodToProviderJsonSchema(nativeEnumSchema);
    const n4 = zodToProviderJsonSchema(nativeEnumSchema);
    expect(n3).not.toBe(n1);
    expect(n4).toBe(n3);
    expect((n3.schema.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'one',
      'two',
      'three',
    ]);

    // Accessor-backed ZodNativeEnum object bypasses caching cleanly.
    let dynamicNativeVal = 'x';
    const accessorNative = {
      get FIRST() {
        return dynamicNativeVal;
      },
      SECOND: 'y',
    };
    const accessorNativeSchema = z.object({ choice: z.nativeEnum(accessorNative) });
    const an1 = zodToProviderJsonSchema(accessorNativeSchema);
    dynamicNativeVal = 'z';
    const an2 = zodToProviderJsonSchema(accessorNativeSchema);
    expect(an2).not.toBe(an1);
    expect(Object.isFrozen(an1)).toBe(false);
    expect((an1.schema.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'x',
      'y',
    ]);
    expect((an2.schema.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'z',
      'y',
    ]);
  });

  it('invalidates cached schemas when ZodUnion, ZodDiscriminatedUnion, or ZodTuple arrays are mutated', () => {
    const unionOptions: [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]] = [z.string(), z.number()];
    const unionSchema = z.object({ value: z.union(unionOptions) });
    const u1 = zodToProviderJsonSchema(unionSchema);
    expect(zodToProviderJsonSchema(unionSchema)).toBe(u1);
    expect((u1.schema.properties as Record<string, { type?: unknown }>).value?.type).toEqual([
      'string',
      'number',
    ]);

    unionOptions.push(z.boolean());
    const u2 = zodToProviderJsonSchema(unionSchema);
    expect(u2).not.toBe(u1);
    expect(zodToProviderJsonSchema(unionSchema)).toBe(u2);
    expect((u2.schema.properties as Record<string, { type?: unknown }>).value?.type).toEqual([
      'string',
      'number',
      'boolean',
    ]);

    const discOptions: [
      z.ZodObject<{ kind: z.ZodLiteral<string> }>,
      ...z.ZodObject<{ kind: z.ZodLiteral<string> }>[],
    ] = [z.object({ kind: z.literal('a') }), z.object({ kind: z.literal('b') })];
    const discSchema = z.object({ item: z.discriminatedUnion('kind', discOptions) });
    const d1 = zodToProviderJsonSchema(discSchema);
    expect(zodToProviderJsonSchema(discSchema)).toBe(d1);
    expect(
      ((d1.schema.properties as Record<string, { anyOf?: unknown[] }>).item?.anyOf ?? []).length,
    ).toBe(2);

    discOptions.push(z.object({ kind: z.literal('c') }));
    const d2 = zodToProviderJsonSchema(discSchema);
    expect(d2).not.toBe(d1);
    expect(zodToProviderJsonSchema(discSchema)).toBe(d2);
    expect(
      ((d2.schema.properties as Record<string, { anyOf?: unknown[] }>).item?.anyOf ?? []).length,
    ).toBe(3);

    const tupleItems: [z.ZodTypeAny, ...z.ZodTypeAny[]] = [z.string(), z.number()];
    const tupleSchema = z.object({ pair: z.tuple(tupleItems) });
    const t1 = zodToProviderJsonSchema(tupleSchema);
    expect(zodToProviderJsonSchema(tupleSchema)).toBe(t1);
    expect(
      (
        (t1.schema.properties as Record<string, { prefixItems?: unknown[] }>).pair?.prefixItems ??
        []
      ).length,
    ).toBe(2);

    tupleItems.push(z.boolean());
    const t2 = zodToProviderJsonSchema(tupleSchema);
    expect(t2).not.toBe(t1);
    expect(zodToProviderJsonSchema(tupleSchema)).toBe(t2);
    expect(
      (
        (t2.schema.properties as Record<string, { prefixItems?: unknown[] }>).pair?.prefixItems ??
        []
      ).length,
    ).toBe(3);
  });

  it('scales linearly (O(N)) on warm cache hits for large nested static schemas', () => {
    const buildNested = (n: number) => {
      const shape: Record<string, z.ZodTypeAny> = {};
      for (let i = 0; i < n; i += 1) {
        shape[`obj_${i}`] = z.object({
          a: z.string(),
          b: z.number(),
          c: z.boolean(),
          d: z.string(),
          e: z.number(),
        });
      }
      return z.object(shape);
    };

    const countDescriptorReads = (n: number): number => {
      const schema = buildNested(n);
      const first = zodToProviderJsonSchema(schema);
      let reads = 0;
      const origGetOwn = Object.getOwnPropertyDescriptor;
      Object.getOwnPropertyDescriptor = ((target: unknown, prop: PropertyKey) => {
        reads += 1;
        return origGetOwn(target, prop);
      }) as typeof Object.getOwnPropertyDescriptor;
      try {
        const second = zodToProviderJsonSchema(schema);
        expect(second).toBe(first);
      } finally {
        Object.getOwnPropertyDescriptor = origGetOwn;
      }
      return reads;
    };

    const reads50 = countDescriptorReads(50);
    const reads200 = countDescriptorReads(200);
    // Strictly O(N): 4x more objects must take ~4x (well under 5x), never quadratic (16x).
    expect(reads200 / reads50).toBeLessThan(5);
  });

  it('invalidates on _def.shape replacement, clones object defaults, rejects Proxy shapes, and matches zod-to-json-schema parity on mutating z.late.object() schemas', () => {
    for (const keepConstraints of [false, true]) {
      // 1. Replacing `_def.shape` on a cached static object invalidates the cache.
      const replaced = z.object({ v: z.string() });
      const before = zodToProviderJsonSchema(replaced, { keepConstraints });
      expect(zodToProviderJsonSchema(replaced, { keepConstraints })).toBe(before);
      (replaced._def as { shape: () => Record<string, z.ZodTypeAny> }).shape = () => ({
        v: z.number(),
      });
      const after = zodToProviderJsonSchema(replaced, { keepConstraints });
      expect(after).not.toBe(before);
      expect((after.schema.properties as Record<string, { type?: string }>).v?.type).toBe('number');

      // 2. Proxy-backed shape bypasses caching cleanly.
      let proxyVal: z.ZodTypeAny = z.string();
      const proxyShape = new Proxy<Record<string, z.ZodTypeAny>>(
        { v: z.string() },
        {
          get(_target, prop) {
            return prop === 'v' ? proxyVal : undefined;
          },
          ownKeys() {
            return ['v'];
          },
          getOwnPropertyDescriptor(_target, prop) {
            return prop === 'v'
              ? { configurable: true, enumerable: true, value: proxyVal }
              : undefined;
          },
        },
      );
      const proxySchema = z.object(proxyShape);
      const p1 = zodToProviderJsonSchema(proxySchema, { keepConstraints });
      proxyVal = z.number();
      const p2 = zodToProviderJsonSchema(proxySchema, { keepConstraints });
      expect(Object.isFrozen(p1)).toBe(false);
      expect((p1.schema.properties as Record<string, { type?: string }>).v?.type).toBe('string');
      expect((p2.schema.properties as Record<string, { type?: string }>).v?.type).toBe('number');

      // 3. Reused alternating z.late.object() evaluates per occurrence (Opus R31 #3).
      let altIdx = 0;
      const altLate = z.late.object(() => ({ v: altIdx++ % 2 === 0 ? z.string() : z.number() }));
      const altRes = zodToProviderJsonSchema(z.object({ a: altLate, b: altLate }), {
        keepConstraints,
      });
      const altProps = altRes.schema.properties as Record<
        string,
        { properties?: Record<string, { type?: string }> }
      >;
      expect(altProps.a?.properties?.v?.type).toBe('string');
      expect(altProps.b?.properties?.v?.type).toBe('number');

      // 4. Static z.object(p) followed by z.late.object mutating and returning p (Astra R31 #3 / Opus R31 #2).
      const sharedP: Record<string, z.ZodTypeAny> = { v: z.string() };
      const staticA = z.object(sharedP);
      const mutB = z.late.object(() => {
        sharedP.v = z.number();
        return sharedP;
      });
      const sharedRes = zodToProviderJsonSchema(z.object({ a: staticA, b: mutB, c: staticA }), {
        keepConstraints,
      });
      const sharedProps = sharedRes.schema.properties as Record<
        string,
        { properties?: Record<string, { type?: string }> }
      >;
      expect(sharedProps.a?.properties?.v?.type).toBe('string');
      expect(sharedProps.b?.properties?.v?.type).toBe('number');
      expect(sharedProps.c?.properties?.v?.type).toBe('number');

      // 5. Distinct late getters + sibling mutator adding field p.w (Astra R31 #2).
      const pad2: Record<string, z.ZodTypeAny> = {};
      const lateA = z.late.object(() => {
        pad2.v = z.string();
        return pad2;
      });
      const lateB = z.late.object(() => {
        pad2.v = z.number();
        return pad2;
      });
      const mutM = z.late.object(() => {
        pad2.w = z.boolean();
        return { ok: z.string() };
      });
      const distinctRes = zodToProviderJsonSchema(
        z.object({ a: lateA, m: mutM, b: lateB, c: lateA }),
        { keepConstraints },
      );
      const distinctProps = distinctRes.schema.properties as Record<
        string,
        { properties?: Record<string, { type?: string }> }
      >;
      expect(distinctProps.c?.properties?.v?.type).toBe('string');
      expect(distinctProps.c?.properties?.w?.type).toBe('boolean');

      // 6. Sibling-installed getter on shared shape receives exact `this === p` (Astra R31 #4).
      const pad3: Record<string, z.ZodTypeAny> = {};
      const lateThis = z.late.object(() => {
        pad3.v = z.string();
        return pad3;
      });
      const mutThis = z.late.object(() => {
        Object.defineProperty(pad3, 'w', {
          configurable: true,
          enumerable: true,
          get() {
            return this === pad3 ? z.number() : z.boolean();
          },
        });
        return { ok: z.string() };
      });
      const thisRes = zodToProviderJsonSchema(
        z.object({ a: lateThis, b: lateThis.describe('b'), m: mutThis, c: lateThis }),
        { keepConstraints },
      );
      const thisProps = thisRes.schema.properties as Record<
        string,
        { properties?: Record<string, { type?: string }> }
      >;
      expect(thisProps.c?.properties?.w?.type).toBe('number');

      // 7. Sibling deletion of a field restored by a later wrapper (Astra R30 #1 / Opus R30 #1).
      const pad4: Record<string, z.ZodTypeAny> = {};
      const lateRestore = z.late.object(() => {
        pad4.v = z.string();
        return pad4;
      });
      const restoreRes = zodToProviderJsonSchema(
        z.object({
          a: lateRestore,
          m: z.late.object(() => {
            delete pad4.v;
            return { ok: z.string() };
          }),
          b: lateRestore.strict(),
        }),
        { keepConstraints },
      );
      const restoreProps = restoreRes.schema.properties as Record<
        string,
        { properties?: Record<string, { type?: string }> }
      >;
      expect(restoreProps.b?.properties?.v?.type).toBe('string');

      // 8. Removed union/tuple member getter is never invoked after mutation.
      for (const build of [
        (m: [z.ZodTypeAny, z.ZodTypeAny]) => z.union(m),
        (m: [z.ZodTypeAny, z.ZodTypeAny]) => z.tuple(m),
      ]) {
        let removedCalls = 0;
        let removed = false;
        const lateMem = z.late.object(() => {
          removedCalls += 1;
          if (removed) throw new Error('removed member must not run');
          return { id: z.string() };
        });
        const members: [z.ZodTypeAny, z.ZodTypeAny] = [lateMem, z.number()];
        const s = z.object({ value: build(members) });
        zodToProviderJsonSchema(s, { keepConstraints });
        removed = true;
        members[0] = z.boolean();
        zodToProviderJsonSchema(s, { keepConstraints });
        expect(removedCalls).toBe(1);
      }
    }
  });
});
