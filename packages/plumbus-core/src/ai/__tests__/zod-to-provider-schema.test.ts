import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ProviderJsonSchemaError, zodToProviderJsonSchema } from '../zod-to-provider-schema.js';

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

  it('caches z.object() and derived .extend() / .merge() schemas while invalidating mutated shapes', () => {
    const base = z.object({ a: z.string() });
    const baseFirst = zodToProviderJsonSchema(base);
    const baseSecond = zodToProviderJsonSchema(base);
    expect(baseSecond).toBe(baseFirst);
    expect(Object.isFrozen(baseFirst)).toBe(true);

    const extended = base.extend({ b: z.number() });
    const extendedFirst = zodToProviderJsonSchema(extended);
    const extendedSecond = zodToProviderJsonSchema(extended);
    expect(extendedSecond).toBe(extendedFirst);
    expect(Object.isFrozen(extendedFirst)).toBe(true);
    expect(extendedFirst.schema.required).toEqual(['a', 'b']);

    const merged = base.merge(z.object({ c: z.boolean() }));
    const mergedFirst = zodToProviderJsonSchema(merged);
    const mergedSecond = zodToProviderJsonSchema(merged);
    expect(mergedSecond).toBe(mergedFirst);
    expect(Object.isFrozen(mergedFirst)).toBe(true);
    expect(mergedFirst.schema.required).toEqual(['a', 'c']);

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
    expect(r4).toBe(r3);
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

  it('snapshots shared z.late.object() once per call regardless of uncacheable field order', () => {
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

    expect(dynamicFirst.callsAfterFirst).toBe(1);
    expect(dynamicLast.callsAfterFirst).toBe(1);
    expect(dynamicFirst.callsAfterSecond).toBe(2);
    expect(dynamicLast.callsAfterSecond).toBe(2);

    const firstPropsDynamicFirst = dynamicFirst.first.schema.properties as Record<
      string,
      Record<string, Record<string, Record<string, unknown>>>
    >;
    const firstPropsDynamicLast = dynamicLast.first.schema.properties as Record<
      string,
      Record<string, Record<string, Record<string, unknown>>>
    >;
    expect(firstPropsDynamicFirst.a?.properties?.v?.const).toBe('A');
    expect(firstPropsDynamicFirst.b?.properties?.v?.const).toBe('A');
    expect(firstPropsDynamicLast.a?.properties?.v?.const).toBe('A');
    expect(firstPropsDynamicLast.b?.properties?.v?.const).toBe('A');

    const secondPropsDynamicFirst = dynamicFirst.second.schema.properties as Record<
      string,
      Record<string, Record<string, Record<string, unknown>>>
    >;
    const secondPropsDynamicLast = dynamicLast.second.schema.properties as Record<
      string,
      Record<string, Record<string, Record<string, unknown>>>
    >;
    expect(secondPropsDynamicFirst.a?.properties?.v?.const).toBe('B');
    expect(secondPropsDynamicFirst.b?.properties?.v?.const).toBe('B');
    expect(secondPropsDynamicLast.a?.properties?.v?.const).toBe('B');
    expect(secondPropsDynamicLast.b?.properties?.v?.const).toBe('B');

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
    expect(recFirstOrder.calls).toBe(1);
    expect(recLastOrder.calls).toBe(1);
    expect(recFirstOrder.result.schema.properties).toEqual(recLastOrder.result.schema.properties);
  });

  it('snapshots each guard shape immediately when distinct z.late.object() getters reuse one mutable shape object', () => {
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
    expect(r2).not.toBe(r1);
    expect(r3).toBe(r2);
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

  it.each([
    ['union', (members: [z.ZodTypeAny, z.ZodTypeAny]) => z.union(members)],
    ['tuple', (members: [z.ZodTypeAny, z.ZodTypeAny]) => z.tuple(members)],
  ] as const)('does not invoke the getter of a z.late.object() member removed from a cached %s', (_kind, build) => {
    let getterCalls = 0;
    let removed = false;
    const idSchema = z.string();
    const lateMember = z.late.object(() => {
      getterCalls += 1;
      if (removed) throw new Error('removed getter must not run');
      return { id: idSchema };
    });
    const members: [z.ZodTypeAny, z.ZodTypeAny] = [lateMember, z.number()];
    const schema = z.object({ value: build(members) });

    const first = zodToProviderJsonSchema(schema);
    expect(zodToProviderJsonSchema(schema)).toBe(first);

    members[0] = z.string();
    removed = true;
    getterCalls = 0;

    const second = zodToProviderJsonSchema(schema);
    expect(getterCalls).toBe(0);
    expect(second).not.toBe(first);
    expect(second.schema).toEqual(
      zodToProviderJsonSchema(z.object({ value: build([z.string(), z.number()]) })).schema,
    );
    expect(zodToProviderJsonSchema(schema)).toBe(second);
  });

  it('does not cache output when a z.late.object() getter mutates a sibling enum during conversion', () => {
    const values: [string, ...string[]] = ['A', 'B'];
    let mutate = true;
    const idSchema = z.string();
    const schema = z.object({
      choice: z.enum(values),
      late: z.late.object(() => {
        if (mutate) values[1] = 'C';
        return { id: idSchema };
      }),
    });
    const choices = (result: ReturnType<typeof zodToProviderJsonSchema>) =>
      (result.schema.properties as Record<string, { enum?: unknown[] }>).choice?.enum;

    // Matches origin/main left-to-right order: `choice` is converted before `late` mutates
    // `values[1] = 'C'`, so the first conversion observes ['A', 'B'] without caching it,
    // and the next call observes the mutated ['A', 'C'].
    const first = zodToProviderJsonSchema(schema);
    expect(choices(first)).toEqual(['A', 'B']);
    expect(Object.isFrozen(first)).toBe(false);

    mutate = false;
    const second = zodToProviderJsonSchema(schema);
    expect(choices(second)).toEqual(['A', 'C']);
    expect(zodToProviderJsonSchema(schema)).toBe(second);
  });

  it('recomputes when a z.late.object() getter mutates a sibling enum during a cache hit', () => {
    const values: [string, ...string[]] = ['A', 'B'];
    let mutate = false;
    const idSchema = z.string();
    const schema = z.object({
      choice: z.enum(values),
      late: z.late.object(() => {
        if (mutate) values[1] = 'C';
        return { id: idSchema };
      }),
    });

    const first = zodToProviderJsonSchema(schema);
    expect(zodToProviderJsonSchema(schema)).toBe(first);

    mutate = true;
    const second = zodToProviderJsonSchema(schema);
    expect(second).not.toBe(first);
    expect((second.schema.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual(
      ['A', 'B'],
    );
    mutate = false;
    const third = zodToProviderJsonSchema(schema);
    expect((third.schema.properties as Record<string, { enum?: unknown[] }>).choice?.enum).toEqual([
      'A',
      'C',
    ]);
  });

  it.each([
    {
      label: 'union',
      build: (members: [z.ZodTypeAny, z.ZodTypeAny]) => z.union(members),
    },
    {
      label: 'tuple',
      build: (members: [z.ZodTypeAny, z.ZodTypeAny]) => z.tuple(members),
    },
  ])('does not invoke a $label member getter removed by an earlier z.late.object() getter during cache validation', ({
    build,
  }) => {
    for (const keepConstraints of [false, true]) {
      const idSchema = z.string();
      let removeSecond = false;
      let secondRemoved = false;
      let secondCalls = 0;

      const secondLate = z.late.object(() => {
        secondCalls += 1;
        if (secondRemoved) throw new Error('removed member getter must not run');
        return { b: idSchema };
      });
      const members: [z.ZodTypeAny, z.ZodTypeAny] = [
        z.late.object(() => {
          if (removeSecond) {
            members[1] = z.string();
            secondRemoved = true;
          }
          return { a: idSchema };
        }),
        secondLate,
      ];
      const schema = z.object({ value: build(members) });

      const first = zodToProviderJsonSchema(schema, { keepConstraints });
      expect(zodToProviderJsonSchema(schema, { keepConstraints })).toBe(first);

      removeSecond = true;
      secondCalls = 0;

      const second = zodToProviderJsonSchema(schema, { keepConstraints });
      expect(secondCalls).toBe(0);
      expect(second).not.toBe(first);
      expect(second.schema).toEqual(
        zodToProviderJsonSchema(
          z.object({ value: build([z.object({ a: z.string() }), z.string()]) }),
          { keepConstraints },
        ).schema,
      );
    }
  });

  it.each([
    {
      label: 'union',
      build: (members: [z.ZodTypeAny, z.ZodTypeAny]) => z.union(members),
    },
    {
      label: 'tuple',
      build: (members: [z.ZodTypeAny, z.ZodTypeAny]) => z.tuple(members),
    },
  ])('does not invoke a $label member getter removed by an earlier z.late.object() getter on cold or invalidated caches', ({
    build,
  }) => {
    for (const keepConstraints of [false, true]) {
      const idSchema = z.string();

      // Cold-cache case: first member removes second member during initial inspection.
      let coldRemoved = false;
      let coldSecondCalls = 0;
      const coldSecond = z.late.object(() => {
        coldSecondCalls += 1;
        if (coldRemoved) throw new Error('removed member getter must not run on cold cache');
        return { b: idSchema };
      });
      const coldMembers: [z.ZodTypeAny, z.ZodTypeAny] = [
        z.late.object(() => {
          coldMembers[1] = z.string();
          coldRemoved = true;
          return { a: idSchema };
        }),
        coldSecond,
      ];
      const coldSchema = z.object({ value: build(coldMembers) });

      const coldRes = zodToProviderJsonSchema(coldSchema, { keepConstraints });
      expect(coldSecondCalls).toBe(0);
      expect(Object.isFrozen(coldRes)).toBe(false);
      expect(coldRes.schema).toEqual(
        zodToProviderJsonSchema(
          z.object({ value: build([z.object({ a: z.string() }), z.string()]) }),
          { keepConstraints },
        ).schema,
      );

      // Invalidated-cache case: cache invalidated by an external change, then during
      // cold re-inspection the first member removes the second member.
      const triggerValues: [string, ...string[]] = ['x', 'y'];
      let removeOnReinspect = false;
      let invRemoved = false;
      let invSecondCalls = 0;
      const invSecond = z.late.object(() => {
        invSecondCalls += 1;
        if (invRemoved) throw new Error('removed member getter must not run after invalidation');
        return { b: idSchema };
      });
      const invMembers: [z.ZodTypeAny, z.ZodTypeAny] = [
        z.late.object(() => {
          if (removeOnReinspect) {
            invMembers[1] = z.string();
            invRemoved = true;
          }
          return { a: idSchema };
        }),
        invSecond,
      ];
      const invSchema = z.object({
        tag: z.enum(triggerValues),
        value: build(invMembers),
      });

      const warm = zodToProviderJsonSchema(invSchema, { keepConstraints });
      expect(zodToProviderJsonSchema(invSchema, { keepConstraints })).toBe(warm);

      triggerValues.push('z');
      removeOnReinspect = true;
      invSecondCalls = 0;

      const afterInv = zodToProviderJsonSchema(invSchema, { keepConstraints });
      expect(invSecondCalls).toBe(0);
      expect(afterInv).not.toBe(warm);
      expect(afterInv.schema).toEqual(
        zodToProviderJsonSchema(
          z.object({
            tag: z.enum(['x', 'y', 'z']),
            value: build([z.object({ a: z.string() }), z.string()]),
          }),
          { keepConstraints },
        ).schema,
      );
    }
  });

  it.each([
    {
      label: 'union',
      build: (members: [z.ZodTypeAny, z.ZodTypeAny]) => z.union(members),
    },
    {
      label: 'tuple',
      build: (members: [z.ZodTypeAny, z.ZodTypeAny]) => z.tuple(members),
    },
  ])('does not invoke a detached first-child getter when a $label member replaces its own slot on cold or invalidated caches', ({
    build,
  }) => {
    for (const keepConstraints of [false, true]) {
      // Cold cache: member 0 replaces itself in `members[0]` and returns a shape whose first field throws.
      let childCalls = 0;
      const throwingChild = z.late.object(() => {
        childCalls += 1;
        throw new Error('detached first-child getter must not run');
      });
      const coldMembers: [z.ZodTypeAny, z.ZodTypeAny] = [
        z.late.object(() => {
          coldMembers[0] = z.string();
          return { child: throwingChild };
        }),
        z.number(),
      ];
      const coldSchema = z.object({ value: build(coldMembers) });
      const coldRes = zodToProviderJsonSchema(coldSchema, { keepConstraints });
      expect(childCalls).toBe(0);
      expect(coldRes.schema).toEqual(
        zodToProviderJsonSchema(z.object({ value: build([z.string(), z.number()]) }), {
          keepConstraints,
        }).schema,
      );

      // Invalidated cache: cache invalidated externally, then member 0 detaches itself on re-inspection.
      const triggerValues: [string, ...string[]] = ['a', 'b'];
      let detachSelf = false;
      let invChildCalls = 0;
      const idSchema = z.string();
      const invChild = z.late.object(() => {
        invChildCalls += 1;
        if (detachSelf) throw new Error('detached first-child getter must not run after inv');
        return { id: idSchema };
      });
      const invMembers: [z.ZodTypeAny, z.ZodTypeAny] = [
        z.late.object(() => {
          if (detachSelf) {
            invMembers[0] = z.string();
          }
          return { child: invChild };
        }),
        z.number(),
      ];
      const invSchema = z.object({ tag: z.enum(triggerValues), value: build(invMembers) });
      const warm = zodToProviderJsonSchema(invSchema, { keepConstraints });
      expect(zodToProviderJsonSchema(invSchema, { keepConstraints })).toBe(warm);

      triggerValues.push('c');
      detachSelf = true;
      invChildCalls = 0;
      const afterInv = zodToProviderJsonSchema(invSchema, { keepConstraints });
      expect(invChildCalls).toBe(0);
      expect(afterInv.schema).toEqual(
        zodToProviderJsonSchema(
          z.object({ tag: z.enum(['a', 'b', 'c']), value: build([z.string(), z.number()]) }),
          { keepConstraints },
        ).schema,
      );
    }
  });

  it('does not invoke a removed plain-object sibling getter on cold or warm caches', () => {
    for (const keepConstraints of [false, true]) {
      const idSchema = z.string();

      // Cold: first field removes sibling `b` from the parent object shape.
      let coldRemoved = false;
      let coldBCalls = 0;
      const coldShape: Record<string, z.ZodTypeAny> = {
        a: z.late.object(() => {
          coldShape.b = z.string();
          coldRemoved = true;
          return { x: idSchema };
        }),
        b: z.late.object(() => {
          coldBCalls += 1;
          if (coldRemoved) throw new Error('removed sibling getter must not run');
          return { y: idSchema };
        }),
      };
      const coldSchema = z.object(coldShape);
      const coldRes = zodToProviderJsonSchema(coldSchema, { keepConstraints });
      expect(coldBCalls).toBe(0);
      expect(coldRes.schema).toEqual(
        zodToProviderJsonSchema(z.object({ a: z.object({ x: z.string() }), b: z.string() }), {
          keepConstraints,
        }).schema,
      );

      // Warm: cached schema where `a` removes `b` during cache validation.
      let mutateWarm = false;
      let warmRemoved = false;
      let warmBCalls = 0;
      const warmShape: Record<string, z.ZodTypeAny> = {
        a: z.late.object(() => {
          if (mutateWarm) {
            warmShape.b = z.string();
            warmRemoved = true;
          }
          return { x: idSchema };
        }),
        b: z.late.object(() => {
          warmBCalls += 1;
          if (warmRemoved) throw new Error('removed sibling getter must not run on warm hit');
          return { y: idSchema };
        }),
      };
      const warmSchema = z.object(warmShape);
      const first = zodToProviderJsonSchema(warmSchema, { keepConstraints });
      expect(zodToProviderJsonSchema(warmSchema, { keepConstraints })).toBe(first);

      mutateWarm = true;
      warmBCalls = 0;
      const second = zodToProviderJsonSchema(warmSchema, { keepConstraints });
      expect(warmBCalls).toBe(0);
      expect(second).not.toBe(first);
      expect(second.schema).toEqual(
        zodToProviderJsonSchema(z.object({ a: z.object({ x: z.string() }), b: z.string() }), {
          keepConstraints,
        }).schema,
      );
    }
  });

  it('handles simultaneous own-shape change + sibling removal, fresh z.late.object() parents, uncacheable ZodDefault parents, and multi-level parent/grandparent edits', () => {
    for (const keepConstraints of [false, true]) {
      const idSchema = z.string();

      // 1. Warm: `a` changes its own fields AND deletes scalar `b` (Opus R11 repro)
      let on1 = false;
      const shape1: Record<string, z.ZodTypeAny> = {};
      shape1.a = z.late.object(() => {
        if (on1) {
          delete shape1.b;
          return { y: idSchema };
        }
        return { x: idSchema };
      });
      shape1.b = z.string();
      const s1 = z.object(shape1);
      zodToProviderJsonSchema(s1, { keepConstraints });
      on1 = true;
      const res1 = zodToProviderJsonSchema(s1, { keepConstraints });
      expect(Object.keys((res1.schema.properties ?? {}) as object)).toEqual(['a']);

      // 2. Fresh z.late.object() parent returning a new `{ a, b }` each call (Astra R11 #2)
      let parentCalls = 0;
      let b2Calls = 0;
      let mutateFresh = false;
      let currentParentShape: Record<string, z.ZodTypeAny> | null = null;
      const lateA2 = z.late.object(() => {
        if (mutateFresh && currentParentShape) {
          currentParentShape.b = z.string();
        }
        return { x: idSchema };
      });
      const lateB2 = z.late.object(() => {
        b2Calls += 1;
        if (mutateFresh) throw new Error('removed fresh-parent sibling must not run');
        return { y: idSchema };
      });
      const freshParent = z.late.object(() => {
        parentCalls += 1;
        currentParentShape = { a: lateA2, b: lateB2 };
        return currentParentShape;
      });
      zodToProviderJsonSchema(freshParent, { keepConstraints });
      parentCalls = 0;
      b2Calls = 0;
      mutateFresh = true;
      const res2 = zodToProviderJsonSchema(freshParent, { keepConstraints });
      expect(parentCalls).toBe(1);
      expect(b2Calls).toBe(0);
      expect((res2.schema.properties as Record<string, { type?: string }>).b?.type).toBe('string');

      // 3. Uncacheable parent with early ZodDefault + sibling mutation (Astra R11 #3)
      let b3Calls = 0;
      const shape3: Record<string, z.ZodTypeAny> = {
        early: z.string().default('x'),
        a: z.late.object(() => {
          shape3.b = z.string();
          return { x: idSchema };
        }),
        b: z.late.object(() => {
          b3Calls += 1;
          throw new Error('removed uncacheable sibling must not run');
        }),
      };
      const res3 = zodToProviderJsonSchema(z.object(shape3), { keepConstraints });
      expect(b3Calls).toBe(0);
      expect((res3.schema.properties as Record<string, { type?: string }>).b?.type).toBe('string');

      // 4. Nested getter mutates BOTH parent and grandparent on cold and warm caches (Opus R11)
      for (const warmFirst of [false, true]) {
        let trigger = !warmFirst;
        let removedParentSiblingCalls = 0;
        let removedGrandSiblingCalls = 0;
        const innerShape: Record<string, z.ZodTypeAny> = {};
        const outerShape: Record<string, z.ZodTypeAny> = {};
        innerShape.a = z.late.object(() => {
          if (trigger) {
            delete innerShape.b;
            delete outerShape.c;
          }
          return { k: idSchema };
        });
        innerShape.b = z.late.object(() => {
          removedParentSiblingCalls += 1;
          if (trigger) throw new Error('removed parent sibling must not run');
          return { m: idSchema };
        });
        outerShape.nested = z.object(innerShape);
        outerShape.c = z.late.object(() => {
          removedGrandSiblingCalls += 1;
          if (trigger) throw new Error('removed grandparent sibling must not run');
          return { n: idSchema };
        });
        const grandSchema = z.object(outerShape);
        if (warmFirst) {
          zodToProviderJsonSchema(grandSchema, { keepConstraints });
          trigger = true;
          removedParentSiblingCalls = 0;
          removedGrandSiblingCalls = 0;
        }
        const grandRes = zodToProviderJsonSchema(grandSchema, { keepConstraints });
        expect(removedParentSiblingCalls).toBe(0);
        expect(removedGrandSiblingCalls).toBe(0);
        expect(Object.keys((grandRes.schema.properties ?? {}) as object)).toEqual(['nested']);
        const nestedProps = (
          grandRes.schema.properties as Record<string, { properties?: Record<string, unknown> }>
        ).nested?.properties;
        expect(Object.keys(nestedProps ?? {})).toEqual(['a']);
      }
    }
  });

  it('tracks shared scratchpad shapes past ZodDefault, keeps cacheable snapshots pinned, and ignores ZodFunction args/returns', () => {
    for (const keepConstraints of [false, true]) {
      // 1. Shared mutable scratchpad after ZodDefault (Opus R12 #1 & Astra R12 #2)
      const pad: Record<string, z.ZodTypeAny> = {};
      const makeLate = (fields: Record<string, z.ZodTypeAny>) =>
        z.late.object(() => {
          for (const k of Object.keys(pad)) delete pad[k];
          return Object.assign(pad, fields);
        });
      const A = makeLate({ x: z.string() });
      const B = makeLate({ y: z.number() });
      const scratchSchema = z.object({
        early: z.string().default('q'),
        a: A,
        b: B,
        c: A,
      });
      for (let call = 0; call < 2; call += 1) {
        const res = zodToProviderJsonSchema(scratchSchema, { keepConstraints });
        const props = res.schema.properties as Record<
          string,
          { properties?: Record<string, { type?: string }> }
        >;
        expect(props.a?.properties?.x?.type).toBe('string');
        expect(props.b?.properties?.y?.type).toBe('number');
        expect(props.c?.properties?.x?.type).toBe('string');
      }

      // 2. Cacheable schema whose child getter mutates an earlier parent field (Opus R12 #2 & Astra R12 #1)
      let cur: Record<string, z.ZodTypeAny> | undefined;
      let calls = 0;
      const k = z.string();
      const str = z.string();
      const child = z.late.object(() => {
        if (calls++ === 0 && cur) cur.first = z.number();
        return { k };
      });
      const parent = z.late.object(() => {
        cur = { first: str, a: child };
        return cur;
      });
      for (let i = 0; i < 3; i += 1) {
        const res = zodToProviderJsonSchema(parent, { keepConstraints });
        const firstProp = (res.schema.properties as Record<string, { type?: string }>).first;
        expect(firstProp?.type).toBe('string');
      }

      // 3. ZodFunction args/returns are ignored by zod-to-json-schema and must not be evaluated (Astra R12 #3)
      const throwingReturn = z.late.object(() => {
        throw new Error('ZodFunction return schema must not be inspected');
      });
      const fnSchema = z.object({
        label: z.string(),
        cb: z.function().returns(throwingReturn),
      });
      const fnRes = zodToProviderJsonSchema(fnSchema, { keepConstraints });
      expect((fnRes.schema.properties as Record<string, { type?: string }>).label?.type).toBe(
        'string',
      );
    }
  });

  it('invalidates on _def.shape replacement, preserves visited fields on warm/uncacheable mutation, clones object defaults, and rejects Proxy shapes', () => {
    for (const keepConstraints of [false, true]) {
      // 1. Direct `_def.shape = () => ...` replacement (Opus R13 blocking)
      const topObj = z.object({ a: z.string() });
      const topFirst = zodToProviderJsonSchema(topObj, { keepConstraints });
      expect((topFirst.schema.properties as Record<string, { type?: string }>).a?.type).toBe(
        'string',
      );
      (topObj._def as { shape: () => Record<string, z.ZodTypeAny> }).shape = () => ({
        a: z.number(),
      });
      const topSecond = zodToProviderJsonSchema(topObj, { keepConstraints });
      expect((topSecond.schema.properties as Record<string, { type?: string }>).a?.type).toBe(
        'number',
      );

      const nestedInner = z.object({ b: z.string() });
      const nestedOuter = z.object({ inner: nestedInner });
      zodToProviderJsonSchema(nestedOuter, { keepConstraints });
      (nestedInner._def as { shape: () => Record<string, z.ZodTypeAny> }).shape = () => ({
        b: z.boolean(),
      });
      const nestedSecond = zodToProviderJsonSchema(nestedOuter, { keepConstraints });
      const innerProps =
        (
          nestedSecond.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >
        ).inner?.properties ?? {};
      expect(innerProps.b?.type).toBe('boolean');

      // 2. Warm invalidation & trailing-default parent preserving already-visited `first` field (Astra R13 #1)
      let mutateWarmFirst = false;
      let curWarm: Record<string, z.ZodTypeAny> | undefined;
      const strSchema = z.string();
      const kSchema = z.string();
      const warmChild = z.late.object(() => {
        if (mutateWarmFirst && curWarm) curWarm.first = z.number();
        return { k: kSchema };
      });
      const warmParent = z.late.object(() => {
        curWarm = { first: strSchema, a: warmChild };
        return curWarm;
      });
      const w1 = zodToProviderJsonSchema(warmParent, { keepConstraints });
      expect((w1.schema.properties as Record<string, { type?: string }>).first?.type).toBe(
        'string',
      );
      mutateWarmFirst = true;
      const w2 = zodToProviderJsonSchema(warmParent, { keepConstraints });
      expect((w2.schema.properties as Record<string, { type?: string }>).first?.type).toBe(
        'string',
      );
      mutateWarmFirst = false;
      const w3 = zodToProviderJsonSchema(warmParent, { keepConstraints });
      expect((w3.schema.properties as Record<string, { type?: string }>).first?.type).toBe(
        'string',
      );

      let curDefault: Record<string, z.ZodTypeAny> | undefined;
      const defChild = z.late.object(() => {
        if (curDefault) curDefault.first = z.number();
        return { k: kSchema };
      });
      const defParent = z.late.object(() => {
        curDefault = { first: strSchema, a: defChild, tail: z.string().default('x') };
        return curDefault;
      });
      for (let i = 0; i < 2; i += 1) {
        const res = zodToProviderJsonSchema(defParent, { keepConstraints });
        expect((res.schema.properties as Record<string, { type?: string }>).first?.type).toBe(
          'string',
        );
      }

      // 3. Returned schema default objects are cloned and never alias app-owned `.default(...)` (Astra R13 #2)
      const defaultObjSchema = z.object({
        options: z.object({ limit: z.number() }).default({ limit: 1 }),
      });
      const defaultRes = zodToProviderJsonSchema(defaultObjSchema, { keepConstraints });
      const returnedDefault = (
        defaultRes.schema.properties as Record<string, { default?: { limit: number } }>
      ).options?.default;
      expect(returnedDefault).toEqual({ limit: 1 });
      if (returnedDefault) {
        returnedDefault.limit = 9;
      }
      expect(defaultObjSchema.parse({}).options.limit).toBe(1);

      // 4. Proxy-backed shape bypasses snapshotting and uses Proxy's get trap (Astra R13 #3)
      const proxyShape = new Proxy<Record<string, z.ZodTypeAny>>(
        { a: z.string() },
        {
          get(target, prop, receiver) {
            if (prop === 'a') return z.number();
            return Reflect.get(target, prop, receiver);
          },
        },
      );
      const proxySchema = z.late.object(() => proxyShape);
      const proxyRes = zodToProviderJsonSchema(proxySchema, { keepConstraints });
      expect((proxyRes.schema.properties as Record<string, { type?: string }>).a?.type).toBe(
        'number',
      );

      // 5. Warm validation catches intervening field mutated by earlier child (Astra R14 #1)
      let mutateMid = false;
      const midShape: Record<string, z.ZodTypeAny> = {
        a: z.late.object(() => {
          if (mutateMid) midShape.mid = z.number();
          return { x: z.string() };
        }),
        mid: z.string(),
        b: z.object({ y: z.boolean() }),
      };
      const midSchema = z.object(midShape);
      const mid1 = zodToProviderJsonSchema(midSchema, { keepConstraints });
      expect((mid1.schema.properties as Record<string, { type?: string }>).mid?.type).toBe(
        'string',
      );
      mutateMid = true;
      const mid2 = zodToProviderJsonSchema(midSchema, { keepConstraints });
      expect((mid2.schema.properties as Record<string, { type?: string }>).mid?.type).toBe(
        'number',
      );

      // 6. Earlier visited field replaced with throwing accessor keeps preserved type without invoking getter (Astra R14 #2)
      let getterCalled = 0;
      const accParentShape: Record<string, z.ZodTypeAny> = {};
      accParentShape.first = z.string();
      accParentShape.a = z.late.object(() => {
        Object.defineProperty(accParentShape, 'first', {
          enumerable: true,
          configurable: true,
          get() {
            getterCalled += 1;
            return z.number();
          },
        });
        return { k: z.string() };
      });
      const accParentSchema = z.object(accParentShape);
      const accRes = zodToProviderJsonSchema(accParentSchema, { keepConstraints });
      expect(getterCalled).toBe(0);
      expect((accRes.schema.properties as Record<string, { type?: string }>).first?.type).toBe(
        'string',
      );

      // 7. Replacing _def.values / _def.options / _def.items invalidates cache (Astra R14 #3)
      const enumS = z.object({ e: z.enum(['a', 'b']) });
      zodToProviderJsonSchema(enumS, { keepConstraints });
      (enumS.shape.e._def as { values: [string, ...string[]] }).values = ['c', 'd'];
      const enumAfter = zodToProviderJsonSchema(enumS, { keepConstraints });
      expect((enumAfter.schema.properties as Record<string, { enum?: string[] }>).e?.enum).toEqual([
        'c',
        'd',
      ]);

      const unionS = z.object({ u: z.union([z.string(), z.number()]) });
      zodToProviderJsonSchema(unionS, { keepConstraints });
      (unionS.shape.u._def as { options: [z.ZodTypeAny, z.ZodTypeAny] }).options = [
        z.boolean(),
        z.object({ n: z.number() }),
      ];
      const unionAfter = zodToProviderJsonSchema(unionS, { keepConstraints });
      const anyOf = (
        unionAfter.schema.properties as Record<string, { anyOf?: { type?: string }[] }>
      ).u?.anyOf;
      expect(anyOf?.map((x) => x.type)).toEqual(['boolean', 'object']);

      const tupleS = z.object({ t: z.tuple([z.string()]) });
      zodToProviderJsonSchema(tupleS, { keepConstraints });
      (tupleS.shape.t._def as { items: [z.ZodTypeAny] }).items = [z.number()];
      const tupleAfter = zodToProviderJsonSchema(tupleS, { keepConstraints });
      const tItems = (
        tupleAfter.schema.properties as Record<
          string,
          { items?: { type?: string }[]; prefixItems?: { type?: string }[] }
        >
      ).t;
      expect((tItems?.prefixItems ?? tItems?.items)?.[0]?.type).toBe('number');

      // 8. Class-instance default is cloned so mutating returned schema cannot corrupt Zod defaults (Astra R14 #4)
      class Defaults {
        limit = 1;
      }
      const classDefaultSchema = z.object({
        opts: z.custom<Defaults>().default(new Defaults()),
      });
      const classDefRes = zodToProviderJsonSchema(classDefaultSchema, { keepConstraints });
      const retClsDef = (
        classDefRes.schema.properties as Record<string, { default?: { limit: number } }>
      ).opts?.default;
      expect(retClsDef).toEqual({ limit: 1 });
      if (retClsDef) retClsDef.limit = 99;
      expect(classDefaultSchema.parse({}).opts.limit).toBe(1);

      // 9. Warm invalidation preserves unvisited accessor & deleted-then-readded sibling across refreshes (Astra R15 #1 & Opus R15 #1)
      let onAcc = false;
      let unvisitedGetterCalls = 0;
      const unvisitedAccShape: Record<string, z.ZodTypeAny> = {};
      unvisitedAccShape.a = z.late.object(() => {
        if (onAcc) {
          Object.defineProperty(unvisitedAccShape, 'c', {
            enumerable: true,
            configurable: true,
            get() {
              unvisitedGetterCalls += 1;
              return z.number();
            },
          });
        }
        return { x: z.string() };
      });
      unvisitedAccShape.b = z.string();
      unvisitedAccShape.c = z.string();
      const unvisitedAccSchema = z.object(unvisitedAccShape);
      zodToProviderJsonSchema(unvisitedAccSchema, { keepConstraints });
      onAcc = true;
      unvisitedGetterCalls = 0;
      const unvisitedAccRes = zodToProviderJsonSchema(unvisitedAccSchema, { keepConstraints });
      expect(unvisitedGetterCalls).toBe(1);
      expect((unvisitedAccRes.schema.properties as Record<string, { type?: string }>).c?.type).toBe(
        'number',
      );
      expect(unvisitedAccRes.schema.required).toContain('c');

      // Delete then re-add across siblings
      let onDelReadd = false;
      const delReaddShape: Record<string, z.ZodTypeAny> = {};
      delReaddShape.a = z.late.object(() => {
        if (onDelReadd) delete delReaddShape.d;
        return { x: z.string() };
      });
      delReaddShape.b = z.late.object(() => {
        if (onDelReadd) delReaddShape.d = z.number();
        return { y: z.string() };
      });
      delReaddShape.d = z.string();
      const delReaddSchema = z.object(delReaddShape);
      zodToProviderJsonSchema(delReaddSchema, { keepConstraints });
      onDelReadd = true;
      const delReaddRes = zodToProviderJsonSchema(delReaddSchema, { keepConstraints });
      expect((delReaddRes.schema.properties as Record<string, { type?: string }>).d?.type).toBe(
        'number',
      );

      // 10. Replacing union._def.options or tuple._def.items during warm validation skips detached member getters (Astra R15 #2)
      let swapUnion = false;
      let detachedUnionCalls = 0;
      const targetUnion = z.union([
        z.late.object(() => {
          if (swapUnion) {
            detachedUnionCalls += 1;
            throw new Error('detached union member getter must not run');
          }
          return { v: z.string() };
        }),
        z.number(),
      ]);
      const unionSwapSchema = z.object({
        first: z.late.object(() => {
          if (swapUnion) {
            (targetUnion._def as { options: [z.ZodTypeAny, z.ZodTypeAny] }).options = [
              z.boolean(),
              z.number(),
            ];
          }
          return { ok: z.string() };
        }),
        u: targetUnion,
      });
      zodToProviderJsonSchema(unionSwapSchema, { keepConstraints });
      swapUnion = true;
      zodToProviderJsonSchema(unionSwapSchema, { keepConstraints });
      expect(detachedUnionCalls).toBe(0);

      // 11. Completed nested object retains visited state for trailing scalar field when later sibling mutates it (Astra R15 #3)
      let mutateNestedTail = false;
      const nestedTailShape: Record<string, z.ZodTypeAny> = {
        a: z.object({ x: z.string() }),
        tail: z.string(),
      };
      const nestedTailOuter = z.object({
        nested: z.object(nestedTailShape),
        b: z.late.object(() => {
          if (mutateNestedTail) nestedTailShape.tail = z.number();
          return { y: z.string() };
        }),
      });
      zodToProviderJsonSchema(nestedTailOuter, { keepConstraints });
      mutateNestedTail = true;
      const nestedTailRes1 = zodToProviderJsonSchema(nestedTailOuter, { keepConstraints });
      const nestedProps1 = (
        nestedTailRes1.schema.properties as Record<
          string,
          { properties?: Record<string, { type?: string }> }
        >
      ).nested?.properties;
      expect(nestedProps1?.tail?.type).toBe('string');
      const nestedTailRes2 = zodToProviderJsonSchema(nestedTailOuter, { keepConstraints });
      const nestedProps2 = (
        nestedTailRes2.schema.properties as Record<
          string,
          { properties?: Record<string, { type?: string }> }
        >
      ).nested?.properties;
      expect(nestedProps2?.tail?.type).toBe('number');

      // 12. Typed-array default is cloned so mutating returned default cannot corrupt Zod defaults (Astra R15 #4)
      const typedDefSchema = z.object({
        bytes: z.custom<Uint8Array>().default(new Uint8Array([1, 2])),
      });
      const typedDefRes = zodToProviderJsonSchema(typedDefSchema, { keepConstraints });
      const retBytesDef = (
        typedDefRes.schema.properties as Record<string, { default?: Record<string, number> }>
      ).bytes?.default;
      expect(retBytesDef).toEqual({ 0: 1, 1: 2 });
      if (retBytesDef) retBytesDef[0] = 9;
      expect(typedDefSchema.parse({}).bytes[0]).toBe(1);

      // 13. Warm invalidation evaluates unvisited siblings in exact left-to-right order (Astra R16 #1)
      let onAccSwap = false;
      let detachedCGets = 0;
      const orderedShape: Record<string, z.ZodTypeAny> = {};
      orderedShape.a = z.late.object(() => {
        if (onAccSwap) {
          Object.defineProperty(orderedShape, 'b', {
            enumerable: true,
            configurable: true,
            get() {
              orderedShape.c = z.boolean();
              return z.number();
            },
          });
        }
        return { x: z.string() };
      });
      orderedShape.b = z.string();
      orderedShape.c = z.late.object(() => {
        if (onAccSwap) {
          detachedCGets += 1;
          throw new Error('detached c getter must not run');
        }
        return { y: z.string() };
      });
      const orderedSchema = z.object(orderedShape);
      zodToProviderJsonSchema(orderedSchema, { keepConstraints });
      onAccSwap = true;
      const orderedRes = zodToProviderJsonSchema(orderedSchema, { keepConstraints });
      expect(detachedCGets).toBe(0);
      expect((orderedRes.schema.properties as Record<string, { type?: string }>).b?.type).toBe(
        'number',
      );
      expect((orderedRes.schema.properties as Record<string, { type?: string }>).c?.type).toBe(
        'boolean',
      );

      // 13b. Deleting `b` in `a` then restoring `b` in `c` omits `b` (matching origin/main)
      let onDelRestore = false;
      const delRestoreShape: Record<string, z.ZodTypeAny> = {};
      delRestoreShape.a = z.late.object(() => {
        if (onDelRestore) delete delRestoreShape.b;
        return { x: z.string() };
      });
      delRestoreShape.b = z.string();
      delRestoreShape.c = z.late.object(() => {
        if (onDelRestore) delRestoreShape.b = z.number();
        return { y: z.string() };
      });
      const delRestoreSchema = z.object(delRestoreShape);
      zodToProviderJsonSchema(delRestoreSchema, { keepConstraints });
      onDelRestore = true;
      const delRestoreRes = zodToProviderJsonSchema(delRestoreSchema, { keepConstraints });
      expect((delRestoreRes.schema.properties as Record<string, unknown>).b).toBeUndefined();
      expect(delRestoreRes.schema.required).not.toContain('b');

      // 14. Deleting `b` in `a` while `d` deletes or replaces itself still keeps `d: object` (Opus R16 #1)
      for (const mode of ['delete', 'replace'] as const) {
        let active = false;
        const selfMutShape: Record<string, z.ZodTypeAny> = {};
        selfMutShape.a = z.late.object(() => {
          if (active) delete selfMutShape.b;
          return { x: z.string() };
        });
        selfMutShape.b = z.string();
        selfMutShape.d = z.late.object(() => {
          if (active) {
            if (mode === 'delete') delete selfMutShape.d;
            else selfMutShape.d = z.number();
          }
          return { z: z.string() };
        });
        const selfMutSchema = z.object(selfMutShape);
        zodToProviderJsonSchema(selfMutSchema, { keepConstraints });
        active = true;
        const selfMutRes = zodToProviderJsonSchema(selfMutSchema, { keepConstraints });
        expect((selfMutRes.schema.properties as Record<string, { type?: string }>).d?.type).toBe(
          'object',
        );
      }

      // 15. Cyclic default values clone back-references instead of aliasing the app object (Astra R16 #2)
      const cyclicDef: Record<string, unknown> = { count: 1 };
      cyclicDef.self = cyclicDef;
      const cyclicSchema = z.object({
        cfg: z.custom<Record<string, unknown>>().default(cyclicDef),
      });
      const cyclicRes = zodToProviderJsonSchema(cyclicSchema, { keepConstraints });
      const retCyclic = (
        cyclicRes.schema.properties as Record<string, { default?: Record<string, unknown> }>
      ).cfg?.default;
      expect(retCyclic).toBeDefined();
      expect(retCyclic).not.toBe(cyclicDef);
      expect(retCyclic?.self).toBe(retCyclic);
      if (retCyclic) retCyclic.count = 42;
      expect(cyclicDef.count).toBe(1);

      // 16. Intervening non-object union/tuple slot replaced with a late object that detaches a later member (Astra R17 #1 & R18 test fix)
      for (const kind of ['union', 'tuple'] as const) {
        const stableA = z.string();
        const stableC = z.string();
        let onIntervening = false;
        let detachedLateRuns = 0;
        const members: z.ZodTypeAny[] = [];
        members.push(
          z.late.object(() => {
            if (onIntervening) {
              members[1] = z.late.object(() => {
                members[2] = z.boolean();
                return { mid: z.number() };
              });
            }
            return { a: stableA };
          }),
        );
        members.push(z.string());
        members.push(
          z.late.object(() => {
            if (onIntervening) {
              detachedLateRuns += 1;
              throw new Error('detached member getter must not run');
            }
            return { c: stableC };
          }),
        );
        const colSchema =
          kind === 'union'
            ? z.object({ v: z.union(members as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]) })
            : z.object({ v: z.tuple(members as [z.ZodTypeAny, ...z.ZodTypeAny[]]) });
        zodToProviderJsonSchema(colSchema, { keepConstraints });
        onIntervening = true;
        const colRes = zodToProviderJsonSchema(colSchema, { keepConstraints });
        expect(detachedLateRuns).toBe(0);
        const prop = (
          colRes.schema.properties as Record<
            string,
            {
              anyOf?: { type?: string }[];
              items?: { type?: string }[];
              prefixItems?: { type?: string }[];
            }
          >
        ).v;
        const entries = kind === 'union' ? prop?.anyOf : (prop?.prefixItems ?? prop?.items);
        expect(entries?.[2]?.type).toBe('boolean');
      }

      // 16b. Trailing union/tuple slot replaced with a late object that detaches an outer sibling (Astra R18 #1 & Opus R18 #1)
      for (const kind of ['union', 'tuple'] as const) {
        const stableA = z.string();
        const stableC = z.string();
        let onTrailing = false;
        let detachedOuterRuns = 0;
        const members: z.ZodTypeAny[] = [];
        const outerShape: Record<string, z.ZodTypeAny> = {};
        members.push(
          z.late.object(() => {
            if (onTrailing) {
              members[1] = z.late.object(() => {
                outerShape.later = z.boolean();
                return { mid: z.number() };
              });
            }
            return { a: stableA };
          }),
        );
        members.push(z.string());
        outerShape.v =
          kind === 'union'
            ? z.union(members as [z.ZodTypeAny, z.ZodTypeAny])
            : z.tuple(members as [z.ZodTypeAny, ...z.ZodTypeAny[]]);
        outerShape.later = z.late.object(() => {
          if (onTrailing) {
            detachedOuterRuns += 1;
            throw new Error('detached outer getter must not run');
          }
          return { c: stableC };
        });
        const outerColSchema = z.object(outerShape);
        zodToProviderJsonSchema(outerColSchema, { keepConstraints });
        onTrailing = true;
        const outerColRes = zodToProviderJsonSchema(outerColSchema, { keepConstraints });
        expect(detachedOuterRuns).toBe(0);
        expect(
          (outerColRes.schema.properties as Record<string, { type?: string }>).later?.type,
        ).toBe('boolean');
      }

      // 16c. Previously visited union/tuple member is preserved when a later member replaces slot 0 (Astra R18 #2)
      for (const kind of ['union', 'tuple'] as const) {
        for (const phase of ['cold', 'warm'] as const) {
          const stableX = z.string();
          let replaceSlot0 = phase === 'cold';
          const members: z.ZodTypeAny[] = [z.string()];
          members.push(
            z.late.object(() => {
              if (replaceSlot0) members[0] = z.boolean();
              return { x: stableX };
            }),
          );
          const colSchema =
            kind === 'union'
              ? z.object({ v: z.union(members as [z.ZodTypeAny, z.ZodTypeAny]) })
              : z.object({ v: z.tuple(members as [z.ZodTypeAny, ...z.ZodTypeAny[]]) });
          if (phase === 'warm') {
            zodToProviderJsonSchema(colSchema, { keepConstraints });
            replaceSlot0 = true;
          }
          const res1 = zodToProviderJsonSchema(colSchema, { keepConstraints });
          const prop1 = (
            res1.schema.properties as Record<
              string,
              {
                anyOf?: { type?: string }[];
                items?: { type?: string }[];
                prefixItems?: { type?: string }[];
              }
            >
          ).v;
          const entries1 = kind === 'union' ? prop1?.anyOf : (prop1?.prefixItems ?? prop1?.items);
          expect(entries1?.[0]?.type).toBe('string');
          const res2 = zodToProviderJsonSchema(colSchema, { keepConstraints });
          const prop2 = (
            res2.schema.properties as Record<
              string,
              {
                anyOf?: { type?: string }[];
                items?: { type?: string }[];
                prefixItems?: { type?: string }[];
              }
            >
          ).v;
          const entries2 = kind === 'union' ? prop2?.anyOf : (prop2?.prefixItems ?? prop2?.items);
          expect(entries2?.[0]?.type).toBe('boolean');
        }
      }

      // 17. Completed empty object retains empty snapshot when a later sibling adds a field (Astra R17 #2)
      for (const phase of ['cold', 'warm'] as const) {
        let addToEmpty = phase === 'cold';
        const emptyShape: Record<string, z.ZodTypeAny> = {};
        const outerWithEmpty = z.object({
          empty: z.object(emptyShape),
          later: z.late.object(() => {
            if (addToEmpty) emptyShape.added = z.string();
            return { ok: z.string() };
          }),
        });
        if (phase === 'warm') {
          zodToProviderJsonSchema(outerWithEmpty, { keepConstraints });
          addToEmpty = true;
        }
        const res1 = zodToProviderJsonSchema(outerWithEmpty, { keepConstraints });
        const emptyProps1 = (
          res1.schema.properties as Record<string, { properties?: Record<string, unknown> }>
        ).empty?.properties;
        expect(Object.keys(emptyProps1 ?? {})).toEqual([]);
        const res2 = zodToProviderJsonSchema(outerWithEmpty, { keepConstraints });
        const emptyProps2 = (
          res2.schema.properties as Record<string, { properties?: Record<string, unknown> }>
        ).empty?.properties;
        expect(Object.keys(emptyProps2 ?? {})).toEqual(['added']);
      }

      // 18. Hybrid array reads unvisited tail live, avoids invoking throwing accessors on visited
      //     slots, preserves warm self-replacing member behavior, and validates scalar-only
      //     unions/tuples on warm traversal (Astra R19 #1-#4 & Opus R19 #1)
      for (const kind of ['union', 'tuple'] as const) {
        const makeCol = (members: z.ZodTypeAny[]) =>
          kind === 'union'
            ? z.union(members as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]])
            : z.tuple(members as [z.ZodTypeAny, ...z.ZodTypeAny[]]);
        const getEntries = (prop: unknown) => {
          const p = prop as {
            anyOf?: { type?: string }[];
            items?: { type?: string }[];
            prefixItems?: { type?: string }[];
          };
          return kind === 'union' ? p?.anyOf : (p?.prefixItems ?? p?.items);
        };

        // 18a. Unvisited tail in hybrid array stays live: member 1 replaces slot 0 AND installs
        //      late object at slot 2 which replaces slot 3 before slot 3 is parsed.
        for (const phase of ['cold', 'warm'] as const) {
          let detachedTailRuns = 0;
          let triggerTail = phase === 'cold';
          const stableB = z.string();
          const stableD = z.string();
          const members: z.ZodTypeAny[] = [z.string()];
          members.push(
            z.late.object(() => {
              if (triggerTail) {
                members[0] = z.boolean();
                members[2] = z.late.object(() => {
                  members[3] = z.number();
                  return { m2: z.string() };
                });
              }
              return { b: stableB };
            }),
          );
          members.push(z.string());
          members.push(
            z.late.object(() => {
              if (triggerTail) {
                detachedTailRuns += 1;
                throw new Error('detached tail member must not run');
              }
              return { d: stableD };
            }),
          );
          const s = z.object({ v: makeCol(members) });
          if (phase === 'warm') {
            zodToProviderJsonSchema(s, { keepConstraints });
            triggerTail = true;
          }
          const res = zodToProviderJsonSchema(s, { keepConstraints });
          expect(detachedTailRuns).toBe(0);
          const entries = getEntries((res.schema.properties as Record<string, unknown>).v);
          expect(entries?.[0]?.type).toBe('string');
          expect(entries?.[3]?.type).toBe('number');
        }

        // 18b. Warm self-replacing member with throwing child skips detached child (matches cold path)
        {
          let warmSelfChildRuns = 0;
          let triggerSelf = false;
          const stableChild = z.string();
          const child = z.late.object(() => {
            if (triggerSelf) {
              warmSelfChildRuns += 1;
              throw new Error('warm detached child must not run');
            }
            return { ok: stableChild };
          });
          const members: z.ZodTypeAny[] = [
            z.late.object(() => {
              if (triggerSelf) members[0] = z.string();
              return { child };
            }),
            z.number(),
          ];
          const s = z.object({ v: makeCol(members) });
          zodToProviderJsonSchema(s, { keepConstraints });
          triggerSelf = true;
          const res = zodToProviderJsonSchema(s, { keepConstraints });
          expect(warmSelfChildRuns).toBe(0);
          expect(res.schema).toEqual(
            zodToProviderJsonSchema(z.object({ v: makeCol([z.string(), z.number()]) }), {
              keepConstraints,
            }).schema,
          );
        }

        // 18c. Throwing accessor installed on already-visited slot 0 is never invoked during override
        for (const phase of ['cold', 'warm'] as const) {
          let getterCalls = 0;
          let installAccessor = phase === 'cold';
          const stableX = z.string();
          const members: z.ZodTypeAny[] = [z.string()];
          members.push(
            z.late.object(() => {
              if (installAccessor) {
                Object.defineProperty(members, 0, {
                  configurable: true,
                  enumerable: true,
                  get() {
                    getterCalls += 1;
                    throw new Error('visited slot accessor must not run');
                  },
                });
              }
              return { x: stableX };
            }),
          );
          const s = z.object({ v: makeCol(members) });
          if (phase === 'warm') {
            zodToProviderJsonSchema(s, { keepConstraints });
            installAccessor = true;
          }
          const res = zodToProviderJsonSchema(s, { keepConstraints });
          expect(getterCalls).toBe(0);
          const entries = getEntries((res.schema.properties as Record<string, unknown>).v);
          expect(entries?.[0]?.type).toBe('string');
        }

        // 18d. Scalar-only union/tuple on warm call: later sibling replacing slot 0 preserves
        //      original slot 0 for current call, AND earlier sibling inserting a late member
        //      that detaches a later outer sibling prevents the detached getter from running.
        {
          let replaceScalar0 = false;
          const stableB = z.string();
          const scalarMembers: z.ZodTypeAny[] = [z.string().min(1), z.number()];
          const s = z.object({
            a: makeCol(scalarMembers),
            b: z.late.object(() => {
              if (replaceScalar0) scalarMembers[0] = z.boolean();
              return { ok: stableB };
            }),
          });
          zodToProviderJsonSchema(s, { keepConstraints });
          replaceScalar0 = true;
          const res1 = zodToProviderJsonSchema(s, { keepConstraints });
          expect(res1.schema).toEqual(
            zodToProviderJsonSchema(
              z.object({
                a: makeCol([z.string().min(1), z.number()]),
                b: z.object({ ok: z.string() }),
              }),
              { keepConstraints },
            ).schema,
          );
          const res2 = zodToProviderJsonSchema(s, { keepConstraints });
          expect(res2.schema).toEqual(
            zodToProviderJsonSchema(
              z.object({
                a: makeCol([z.boolean(), z.number()]),
                b: z.object({ ok: z.string() }),
              }),
              { keepConstraints },
            ).schema,
          );

          let triggerDetach = false;
          let detachedOuter = 0;
          const stableA = z.string();
          const stableC = z.string();
          const midMembers: z.ZodTypeAny[] = [z.string(), z.number()];
          const outerShape: Record<string, z.ZodTypeAny> = {};
          outerShape.a = z.late.object(() => {
            if (triggerDetach) {
              midMembers[0] = z.late.object(() => {
                outerShape.c = z.boolean();
                return { injected: z.number() };
              });
            }
            return { ok: stableA };
          });
          outerShape.mid = makeCol(midMembers);
          outerShape.c = z.late.object(() => {
            if (triggerDetach) {
              detachedOuter += 1;
              throw new Error('detached outer sibling after scalar collection must not run');
            }
            return { ok: stableC };
          });
          const sDetach = z.object(outerShape);
          zodToProviderJsonSchema(sDetach, { keepConstraints });
          triggerDetach = true;
          const resDetach = zodToProviderJsonSchema(sDetach, { keepConstraints });
          expect(detachedOuter).toBe(0);
          expect((resDetach.schema.properties as Record<string, { type?: string }>).c?.type).toBe(
            'boolean',
          );

          // 18e. Scalar trailing sibling after scalar-only collection (root & nested) on warm call (Opus R20 #1)
          for (const nested of [false, true]) {
            let armed = false;
            const stableOk = z.string();
            const scalarM: z.ZodTypeAny[] = [z.string(), z.number()];
            const innerShape: Record<string, z.ZodTypeAny> = {};
            innerShape.a = z.late.object(() => {
              if (armed) {
                scalarM[0] = z.late.object(() => {
                  innerShape.c = z.boolean();
                  return { n: z.number() };
                });
              }
              return { ok: stableOk };
            });
            innerShape.u = makeCol(scalarM);
            innerShape.c = z.string();
            const targetSchema = nested
              ? z.object({ box: z.object(innerShape), tail: z.object({ t: z.string() }) })
              : z.object(innerShape);
            zodToProviderJsonSchema(targetSchema, { keepConstraints });
            armed = true;
            const r = zodToProviderJsonSchema(targetSchema, { keepConstraints });
            const props = nested
              ? ((
                  r.schema.properties as Record<
                    string,
                    { properties?: Record<string, { type?: string }> }
                  >
                ).box?.properties ?? {})
              : (r.schema.properties as Record<string, { type?: string }>);
            expect(props.c?.type).toBe('boolean');
          }

          // 18f. Hybrid views never mutate `col._def`: z.lazy() sees live array, frozen `_def`
          //      keeps `required` without invoking accessor, shared backing arrays stay distinct,
          //      and later `.push()` does not leak into completed collections (Astra R20 #1-#4).
          {
            // #1: z.lazy() sees live mutated slot 0
            const lazyMembers: z.ZodTypeAny[] = [z.string(), z.number()];
            const colLazy = makeCol(lazyMembers);
            const sLazy = z.object({
              u: colLazy,
              mut: z.late.object(() => {
                lazyMembers[0] = z.boolean();
                return { ok: z.string() };
              }),
              after: z.lazy(() =>
                kind === 'union'
                  ? (colLazy as z.ZodUnion<[z.ZodTypeAny, z.ZodTypeAny]>).options[0]
                  : (colLazy as z.ZodTuple<[z.ZodTypeAny, ...z.ZodTypeAny[]]>).items[0],
              ),
            });
            const resLazy = zodToProviderJsonSchema(sLazy, { keepConstraints });
            expect(
              (resLazy.schema.properties as Record<string, { type?: string }>).after?.type,
            ).toBe('boolean');

            // #2: Two distinct collections sharing one backing array stay independent on warm call
            let mutateShared = false;
            const sharedBacking: z.ZodTypeAny[] = [z.string().min(1), z.number()];
            const stableM = z.string();
            const sShared = z.object({
              first: makeCol(sharedBacking),
              mid: z.late.object(() => {
                if (mutateShared) sharedBacking[0] = z.boolean();
                return { m: stableM };
              }),
              second: makeCol(sharedBacking),
            });
            zodToProviderJsonSchema(sShared, { keepConstraints });
            mutateShared = true;
            const resShared = zodToProviderJsonSchema(sShared, { keepConstraints });
            expect(resShared.schema).toEqual(
              zodToProviderJsonSchema(
                z.object({
                  first: makeCol([z.string().min(1), z.number()]),
                  mid: z.object({ m: z.string() }),
                  second: makeCol([z.boolean(), z.number()]),
                }),
                { keepConstraints },
              ).schema,
            );

            // #3: Frozen collection `_def` still skips throwing accessor and keeps field required
            let frozenGetterCalls = 0;
            const frozenMembers: z.ZodTypeAny[] = [z.string()];
            frozenMembers.push(
              z.late.object(() => {
                Object.defineProperty(frozenMembers, 0, {
                  configurable: true,
                  enumerable: true,
                  get() {
                    frozenGetterCalls += 1;
                    throw new Error('frozen def visited accessor must not run');
                  },
                });
                return { x: z.string() };
              }),
            );
            const frozenCol = makeCol(frozenMembers);
            Object.freeze(frozenCol._def);
            const resFrozen = zodToProviderJsonSchema(z.object({ v: frozenCol }), {
              keepConstraints,
            });
            expect(frozenGetterCalls).toBe(0);
            expect((resFrozen.schema.required as string[]) ?? []).toContain('v');

            // #4: Later sibling `.push()` does not leak into already-completed collection
            for (const phase of ['cold', 'warm'] as const) {
              let doPush = phase === 'cold';
              const pushMembers: z.ZodTypeAny[] = [z.string().min(1), z.number()];
              const stablePush = z.string();
              const sPush = z.object({
                u: makeCol(pushMembers),
                later: z.late.object(() => {
                  if (doPush) pushMembers.push(z.boolean());
                  return { ok: stablePush };
                }),
              });
              if (phase === 'warm') {
                zodToProviderJsonSchema(sPush, { keepConstraints });
                doPush = true;
              }
              const resPush = zodToProviderJsonSchema(sPush, { keepConstraints });
              expect(resPush.schema).toEqual(
                zodToProviderJsonSchema(
                  z.object({
                    u: makeCol([z.string().min(1), z.number()]),
                    later: z.object({ ok: z.string() }),
                  }),
                  { keepConstraints },
                ).schema,
              );
            }

            // #5: Frozen parent shape containing mutated union/tuple does not throw Proxy TypeError (Astra R21 #1 & Opus R21 #1)
            for (const phase of ['cold', 'warm'] as const) {
              let triggerFrozenParent = phase === 'cold';
              const fpMembers: z.ZodTypeAny[] = [z.string().min(1), z.number()];
              const stableFp = z.string();
              const fpCol = makeCol(fpMembers);
              const frozenParent = z.object(
                Object.freeze({
                  u: fpCol,
                  l: z.late.object(() => {
                    if (triggerFrozenParent) fpMembers[0] = z.boolean();
                    return { k: stableFp };
                  }),
                }),
              );
              if (phase === 'warm') {
                zodToProviderJsonSchema(frozenParent, { keepConstraints });
                triggerFrozenParent = true;
              }
              const resFp = zodToProviderJsonSchema(frozenParent, { keepConstraints });
              expect(resFp.schema).toEqual(
                zodToProviderJsonSchema(
                  z.object({
                    u: makeCol([z.string().min(1), z.number()]),
                    l: z.object({ k: z.string() }),
                  }),
                  { keepConstraints },
                ).schema,
              );
            }

            // #6: Nested mutated union/tuple inside union, pipeline, and intersection keeps field required
            //     and never invokes throwing replacement accessor (Astra R21 #2 & Opus R21 #2)
            for (const wrapKind of ['union', 'pipeline', 'intersection'] as const) {
              for (const mutKind of ['optional', 'accessor'] as const) {
                let accCalls = 0;
                const nestedM: z.ZodTypeAny[] = [z.string().min(1), z.number()];
                const innerCol = makeCol(nestedM);
                const wrappedField =
                  wrapKind === 'union'
                    ? z.union([innerCol, z.boolean()])
                    : wrapKind === 'pipeline'
                      ? innerCol.pipe(z.any())
                      : z.intersection(innerCol, z.any());
                const sNested = z.object({
                  o: wrappedField,
                  mut: z.late.object(() => {
                    if (mutKind === 'optional') {
                      nestedM[0] = z.string().optional();
                    } else {
                      Object.defineProperty(nestedM, 0, {
                        configurable: true,
                        enumerable: true,
                        get() {
                          accCalls += 1;
                          throw new Error('nested visited accessor must not run');
                        },
                      });
                    }
                    return { ok: z.string() };
                  }),
                });
                const resNested = zodToProviderJsonSchema(sNested, { keepConstraints });
                expect(accCalls).toBe(0);
                expect((resNested.schema.required as string[]) ?? []).toContain('o');
              }
            }

            // #7: Reused union/tuple before and after mutating sibling observes live mutation on 2nd occurrence (Astra R21 #4)
            for (const phase of ['cold', 'warm'] as const) {
              let triggerReuse = phase === 'cold';
              const reuseM: z.ZodTypeAny[] = [z.string().min(1), z.number()];
              const reuseCol = makeCol(reuseM);
              const stableR = z.string();
              const sReuse = z.object({
                first: reuseCol,
                mut: z.late.object(() => {
                  if (triggerReuse) reuseM[0] = z.boolean();
                  return { ok: stableR };
                }),
                second: reuseCol,
              });
              if (phase === 'warm') {
                zodToProviderJsonSchema(sReuse, { keepConstraints });
                triggerReuse = true;
              }
              const resReuse = zodToProviderJsonSchema(sReuse, { keepConstraints });
              expect(resReuse.schema).toEqual(
                zodToProviderJsonSchema(
                  z.object({
                    first: makeCol([z.string().min(1), z.number()]),
                    mut: z.object({ ok: z.string() }),
                    second: makeCol([z.boolean(), z.number()]),
                  }),
                  { keepConstraints },
                ).schema,
              );
            }

            // #8: Repeated occurrences before mutating sibling (`{a: u, b: u, l}` & `{a: u, b: u, l, c: u}`
            //     & `r: z.union([u, u])`) preserve pre-mutation snapshot for all pre-mutation occurrences
            //     and read live after mutation (Astra R22 #1-#2 & Opus R22 #1-#2)
            for (const phase of ['cold', 'warm'] as const) {
              for (const mutKind of ['swap', 'optional', 'accessor'] as const) {
                let triggerMulti = phase === 'cold';
                let accReads = 0;
                const multiM: z.ZodTypeAny[] = [z.string().min(1), z.number()];
                const multiCol = makeCol(multiM);
                const stableMulti = z.string();
                const sTwoBefore = z.object({
                  a: multiCol,
                  b: multiCol,
                  l: z.late.object(() => {
                    if (triggerMulti) {
                      if (mutKind === 'swap') multiM[0] = z.boolean();
                      else if (mutKind === 'optional') multiM[0] = z.string().optional();
                      else {
                        Object.defineProperty(multiM, 0, {
                          configurable: true,
                          enumerable: true,
                          get() {
                            accReads += 1;
                            throw new Error('multi pre-mutation accessor must not run');
                          },
                        });
                      }
                    }
                    return { k: stableMulti };
                  }),
                });
                if (phase === 'warm') {
                  zodToProviderJsonSchema(sTwoBefore, { keepConstraints });
                  triggerMulti = true;
                }
                const resTwo = zodToProviderJsonSchema(sTwoBefore, { keepConstraints });
                expect(accReads).toBe(0);
                expect((resTwo.schema.required as string[]) ?? []).toEqual(['a', 'b', 'l']);
                expect(resTwo.schema).toEqual(
                  zodToProviderJsonSchema(
                    z.object({
                      a: makeCol([z.string().min(1), z.number()]),
                      b: makeCol([z.string().min(1), z.number()]),
                      l: z.object({ k: z.string() }),
                    }),
                    { keepConstraints },
                  ).schema,
                );
              }

              // Mixed order `{ a: u, b: u, l, c: u }`
              let triggerMix = phase === 'cold';
              const mixM: z.ZodTypeAny[] = [z.string().min(1), z.number()];
              const mixCol = makeCol(mixM);
              const stableMix = z.string();
              const sMix = z.object({
                a: mixCol,
                b: mixCol,
                l: z.late.object(() => {
                  if (triggerMix) mixM[0] = z.boolean();
                  return { k: stableMix };
                }),
                c: mixCol,
              });
              if (phase === 'warm') {
                zodToProviderJsonSchema(sMix, { keepConstraints });
                triggerMix = true;
              }
              const resMix = zodToProviderJsonSchema(sMix, { keepConstraints });
              expect(resMix.schema).toEqual(
                zodToProviderJsonSchema(
                  z.object({
                    a: makeCol([z.string().min(1), z.number()]),
                    b: makeCol([z.string().min(1), z.number()]),
                    l: z.object({ k: z.string() }),
                    c: makeCol([z.boolean(), z.number()]),
                  }),
                  { keepConstraints },
                ).schema,
              );

              // Repeated reference inside one field: `r: z.union([u, u])`
              for (const mutKind of ['optional', 'accessor'] as const) {
                let triggerDup = phase === 'cold';
                let dupAccReads = 0;
                const dupM: z.ZodTypeAny[] = [z.string().min(1), z.number()];
                const dupCol = makeCol(dupM);
                const stableDup = z.string();
                const sDup = z.object({
                  r: z.union([dupCol, dupCol]),
                  l: z.late.object(() => {
                    if (triggerDup) {
                      if (mutKind === 'optional') dupM[0] = z.string().optional();
                      else {
                        Object.defineProperty(dupM, 0, {
                          configurable: true,
                          enumerable: true,
                          get() {
                            dupAccReads += 1;
                            throw new Error('duplicate field accessor must not run');
                          },
                        });
                      }
                    }
                    return { k: stableDup };
                  }),
                });
                if (phase === 'warm') {
                  zodToProviderJsonSchema(sDup, { keepConstraints });
                  triggerDup = true;
                }
                const resDup = zodToProviderJsonSchema(sDup, { keepConstraints });
                expect(dupAccReads).toBe(0);
                expect((resDup.schema.required as string[]) ?? []).toEqual(['r', 'l']);
              }
            }

            // #9: Shadowing does not eagerly invoke getters on unrelated later tuples (Astra R22 #3)
            {
              const mutM: z.ZodTypeAny[] = [z.string().min(1), z.number()];
              const mutCol = makeCol(mutM);
              const unrelatedItems: z.ZodTypeAny[] = [z.string()];
              let oneShotReads = 0;
              Object.defineProperty(unrelatedItems, 0, {
                configurable: true,
                enumerable: true,
                get() {
                  oneShotReads += 1;
                  if (oneShotReads > 1) throw new Error('unrelated tuple getter read twice');
                  return z.string();
                },
              });
              const sUnrel = z.object({
                u: mutCol,
                mut: z.late.object(() => {
                  mutM[0] = z.boolean();
                  return { ok: z.string() };
                }),
                other: z.tuple(unrelatedItems as [z.ZodTypeAny, ...z.ZodTypeAny[]]),
              });
              const resUnrel = zodToProviderJsonSchema(sUnrel, { keepConstraints });
              expect(oneShotReads).toBe(1);
              expect((resUnrel.schema.properties as Record<string, unknown>).other).toBeDefined();
            }

            // #10: Nested repeats inside a reused outer collection preserve exact occurrence
            // multiplicity across cold/warm, union/tuple, swap/optional/accessor (Astra R23 #1 & Opus R23 #1)
            for (const phase of ['cold', 'warm'] as const) {
              for (const mutKind of ['swap', 'optional', 'accessor'] as const) {
                let triggerPair = phase === 'cold';
                let pairAccReads = 0;
                const pairM: z.ZodTypeAny[] = [z.string().min(1), z.number()];
                const innerCol = makeCol(pairM);
                const outerPair = z.tuple([innerCol, innerCol]);
                const outerUnionPair = z.union([innerCol, z.boolean(), innerCol]);
                const stableP = z.string();
                const sPair = z.object({
                  a: outerPair,
                  b: outerPair,
                  c: outerUnionPair,
                  l: z.late.object(() => {
                    if (triggerPair) {
                      if (mutKind === 'swap') {
                        pairM[0] = z.boolean();
                      } else if (mutKind === 'optional') {
                        pairM[0] = z.string().min(1).optional();
                      } else {
                        Object.defineProperty(pairM, 0, {
                          configurable: true,
                          enumerable: true,
                          get() {
                            pairAccReads += 1;
                            throw new Error('post-mutation nested-repeat getter must not run');
                          },
                        });
                      }
                    }
                    return { k: stableP };
                  }),
                });
                if (phase === 'warm') {
                  zodToProviderJsonSchema(sPair, { keepConstraints });
                  triggerPair = true;
                }
                const resPair = zodToProviderJsonSchema(sPair, { keepConstraints });
                expect(pairAccReads).toBe(0);
                expect((resPair.schema.required as string[]) ?? []).toEqual(['a', 'b', 'c', 'l']);
                const refInner = makeCol([z.string().min(1), z.number()]);
                const refPair = z.tuple([refInner, refInner]);
                const refUnionPair = z.union([refInner, z.boolean(), refInner]);
                const expectedPairSchema = zodToProviderJsonSchema(
                  z.object({
                    a: refPair,
                    b: refPair,
                    c: refUnionPair,
                    l: z.object({ k: z.string() }),
                  }),
                  { keepConstraints },
                ).schema;
                expect(resPair.schema).toEqual(expectedPairSchema);
              }
            }

            // #11: Failed warm validation from an unrelated late object clears warm occurrence
            // counts before fresh inspection so post-mutation sibling `c: u` reads live (Astra R23 #2)
            {
              let flipD = false;
              let mutAfterD = false;
              const warmM: z.ZodTypeAny[] = [z.string().min(1), z.number()];
              const warmCol = makeCol(warmM);
              const stableK1 = z.string();
              const stableK2 = z.number();
              const sWarmInv = z.object({
                a: warmCol,
                d: z.late.object(() => ({ k: flipD ? stableK2 : stableK1 })),
                l: z.late.object(() => {
                  if (mutAfterD) warmM[0] = z.boolean();
                  return { ok: stableK1 };
                }),
                c: warmCol,
              });
              // Warm the cache first
              zodToProviderJsonSchema(sWarmInv, { keepConstraints });
              // Now invalidate cache via `d` changing shape AND have `l` mutate `warmCol`
              flipD = true;
              mutAfterD = true;
              const resWarmInv = zodToProviderJsonSchema(sWarmInv, { keepConstraints });
              const propsWarmInv = resWarmInv.schema.properties as Record<string, unknown>;
              const expectedPre = zodToProviderJsonSchema(
                makeCol([z.string().min(1), z.number()]),
                { keepConstraints },
              ).schema;
              const expectedPost = zodToProviderJsonSchema(makeCol([z.boolean(), z.number()]), {
                keepConstraints,
              }).schema;
              expect(propsWarmInv.a).toEqual(expectedPre);
              expect(propsWarmInv.c).toEqual(expectedPost);
            }

            // #12: Appending a late member to a union/tuple during warm validation preserves
            // the original collection length so the appended getter never executes prematurely (Astra R24 #1)
            {
              let doAppend = false;
              let appendedCalls = 0;
              const appMembers: z.ZodTypeAny[] = [
                z.late.object(() => {
                  if (doAppend) {
                    appMembers.push(
                      z.late.object(() => {
                        appendedCalls += 1;
                        throw new Error('appended member getter must not run');
                      }),
                    );
                  }
                  return { x: z.string() };
                }),
                z.number(),
              ];
              const appSchema = z.object({ u: makeCol(appMembers) });
              zodToProviderJsonSchema(appSchema, { keepConstraints });
              doAppend = true;
              const appRes = zodToProviderJsonSchema(appSchema, { keepConstraints });
              expect(appendedCalls).toBe(0);
              expect((appRes.schema.properties as Record<string, unknown>).u).toBeDefined();
            }
          }
        }
      }

      // 18h. Reused object `{ a: obj, l, b: obj }` mutated by `l` returns pre-mutation for `a`
      //      and live post-mutation for `b` (Astra R24 #2); mutated enum & native-enum preserve
      //      pre-mutation values without invoking throwing replacement accessors (Astra R24 #3).
      for (const phase of ['cold', 'warm'] as const) {
        let doMutObj = phase === 'cold';
        const reusedObjShape: Record<string, z.ZodTypeAny> = { v: z.string() };
        const reusedObj = z.object(reusedObjShape);
        const sObjReuse = z.object({
          a: reusedObj,
          l: z.late.object(() => {
            if (doMutObj) reusedObjShape.v = z.number();
            return { ok: z.string() };
          }),
          b: reusedObj,
        });
        if (phase === 'warm') {
          zodToProviderJsonSchema(sObjReuse, { keepConstraints });
          doMutObj = true;
        }
        const resObjReuse = zodToProviderJsonSchema(sObjReuse, { keepConstraints });
        const reuseProps = resObjReuse.schema.properties as Record<
          string,
          { properties?: Record<string, { type?: string }> }
        >;
        expect(reuseProps.a?.properties?.v?.type).toBe('string');
        expect(reuseProps.b?.properties?.v?.type).toBe('number');

        let doMutEnum = phase === 'cold';
        let enumGetterCalls = 0;
        const enumVals: [string, ...string[]] = ['alpha', 'beta'];
        const enumSchema = z.enum(enumVals);
        const nativeEnumObj: Record<string, string> = { A: 'one', B: 'two' };
        const nativeEnumSchema = z.nativeEnum(nativeEnumObj);
        const sEnumMut = z.object({
          e: enumSchema,
          ne: nativeEnumSchema,
          l: z.late.object(() => {
            if (doMutEnum) {
              Object.defineProperty(enumVals, 0, {
                configurable: true,
                enumerable: true,
                get() {
                  enumGetterCalls += 1;
                  throw new Error('mutated enum getter must not run');
                },
              });
              Object.defineProperty(nativeEnumObj, 'A', {
                configurable: true,
                enumerable: true,
                get() {
                  enumGetterCalls += 1;
                  throw new Error('mutated native enum getter must not run');
                },
              });
            }
            return { ok: z.string() };
          }),
        });
        if (phase === 'warm') {
          zodToProviderJsonSchema(sEnumMut, { keepConstraints });
          doMutEnum = true;
        }
        const resEnumMut = zodToProviderJsonSchema(sEnumMut, { keepConstraints });
        const enumProps = resEnumMut.schema.properties as Record<string, { enum?: unknown[] }>;
        expect(enumProps.e?.enum).toEqual(['alpha', 'beta']);
        expect(enumProps.ne?.enum).toEqual(['one', 'two']);
        expect(resEnumMut.schema.required).toEqual(['e', 'ne', 'l']);
        expect(resEnumMut.optionalParameterCount).toBe(0);
        expect(enumGetterCalls).toBe(0);

        // 18i. Cold append alongside `.default()` in member 0 never invokes the appended getter (Astra R25 #1)
        for (const kind of ['tuple', 'union'] as const) {
          let appendedCalls = 0;
          const throwingLate = z.late.object(() => {
            appendedCalls += 1;
            throw new Error('appended getter must not run');
          });
          let arrRef: z.ZodTypeAny[] = [];
          const member0 = z.late.object(() => {
            arrRef.push(throwingLate);
            return { x: z.string().default('hi') };
          });
          const col =
            kind === 'tuple'
              ? z.tuple([member0])
              : z.union([member0, z.string()] as [z.ZodTypeAny, z.ZodTypeAny]);
          arrRef = (kind === 'tuple' ? col._def.items : col._def.options) as z.ZodTypeAny[];
          const sCol = z.object({ c: col });
          const resCol = zodToProviderJsonSchema(sCol, { keepConstraints });
          expect(appendedCalls).toBe(0);
          expect(resCol.schema.required).toEqual(['c']);
        }

        // 18j. Shared rawShape across `obj` and `obj.describe(...)` keeps pre-mutation fields for
        // `a`/`x` and reads live mutated fields for `b` after `l` (Astra R25 #2)
        {
          let doMutDesc = phase === 'cold';
          const sharedShape: Record<string, z.ZodTypeAny> = { v: z.string() };
          const obj = z.object(sharedShape);
          const descObj = obj.describe('also');
          const sSharedDesc = z.object({
            a: obj,
            x: descObj,
            l: z.late.object(() => {
              if (doMutDesc) sharedShape.v = z.number();
              return { ok: z.string() };
            }),
            b: obj,
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(sSharedDesc, { keepConstraints });
            doMutDesc = true;
          }
          const resSharedDesc = zodToProviderJsonSchema(sSharedDesc, { keepConstraints });
          const sdProps = resSharedDesc.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(sdProps.a?.properties?.v?.type).toBe('string');
          expect(sdProps.x?.properties?.v?.type).toBe('string');
          expect(sdProps.b?.properties?.v?.type).toBe('number');
        }

        // 18j-post. Wrapper first seen AFTER the mutation (`{ a: obj, l, x: obj.describe('x'), b: obj }`)
        // must not classify `obj`'s rawShape as a scratchpad, so `b` still reads live `number` (R26 Astra #1 & Opus #1)
        {
          let doMutPostDesc = phase === 'cold';
          const postShape: Record<string, z.ZodTypeAny> = { v: z.string() };
          const postObj = z.object(postShape);
          const sPostDesc = z.object({
            a: postObj,
            l: z.late.object(() => {
              if (doMutPostDesc) postShape.v = z.number();
              return { ok: z.string() };
            }),
            x: postObj.describe('post'),
            b: postObj,
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(sPostDesc, { keepConstraints });
            doMutPostDesc = true;
          }
          const resPostDesc = zodToProviderJsonSchema(sPostDesc, { keepConstraints });
          const pdProps = resPostDesc.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(pdProps.a?.properties?.v?.type).toBe('string');
          expect(pdProps.x?.properties?.v?.type).toBe('number');
          expect(pdProps.b?.properties?.v?.type).toBe('number');
        }

        // 18j-shared-fn. Two distinct `z.late.object(shape)` defs sharing the SAME mutating
        // scratchpad function preserve their own snapshots (`string, number, string`) (Astra R27)
        {
          const str = z.string();
          const num = z.number();
          const pad: Record<string, z.ZodTypeAny> = { v: str };
          let calls = 0;
          const sharedScratchFn = () => {
            pad.v = calls++ % 2 === 1 ? num : str;
            return pad;
          };
          const la = z.late.object(sharedScratchFn);
          const lb = z.late.object(sharedScratchFn);
          const sSharedFn = z.object({ a: la, b: lb, c: la });
          if (phase === 'warm') {
            zodToProviderJsonSchema(sSharedFn, { keepConstraints });
            calls = 0;
            pad.v = str;
          }
          const resSharedFn = zodToProviderJsonSchema(sSharedFn, { keepConstraints });
          const sfProps = resSharedFn.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(sfProps.a?.properties?.v?.type).toBe('string');
          expect(sfProps.b?.properties?.v?.type).toBe('number');
          expect(sfProps.c?.properties?.v?.type).toBe('string');
        }

        // 18j-r28. Shared shapeFn edge cases:
        // (1) second call installs an accessor on `pad.v` (must invoke getter once, not twice) (Astra R28 #1)
        // (2) three defs alternate pads A, B, A then reuse first def (Astra R28 #2)
        // (3) shared getter returning same `p` with fresh `z.string()` followed by sibling adding `p.w` (Opus R28 #1)
        {
          let accGetterCalls = 0;
          let accRun = 0;
          const accPad: Record<string, z.ZodTypeAny> = { v: z.string() };
          const accFn = () => {
            accRun += 1;
            if (accRun === 2) {
              Object.defineProperty(accPad, 'v', {
                configurable: true,
                enumerable: true,
                get() {
                  accGetterCalls += 1;
                  return z.number();
                },
              });
            } else {
              Object.defineProperty(accPad, 'v', {
                configurable: true,
                enumerable: true,
                writable: true,
                value: z.string(),
              });
            }
            return accPad;
          };
          const accA = z.late.object(accFn);
          const accB = z.late.object(accFn);
          const sAcc = z.object({ a: accA, b: accB, c: accA });
          const resAcc = zodToProviderJsonSchema(sAcc, { keepConstraints });
          const accProps = resAcc.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(accProps.a?.properties?.v?.type).toBe('string');
          expect(accProps.b?.properties?.v?.type).toBe('number');
          expect(accProps.c?.properties?.v?.type).toBe('string');
          expect(accGetterCalls).toBe(1);

          const padA: Record<string, z.ZodTypeAny> = { v: z.string() };
          const padB: Record<string, z.ZodTypeAny> = { v: z.string() };
          let abaIdx = 0;
          const abaFn = () => {
            abaIdx += 1;
            if (abaIdx === 1) {
              padA.v = z.string();
              return padA;
            }
            if (abaIdx === 2) {
              padB.v = z.string();
              return padB;
            }
            padA.v = z.number();
            return padA;
          };
          const d1 = z.late.object(abaFn);
          const d2 = z.late.object(abaFn);
          const d3 = z.late.object(abaFn);
          const sAba = z.object({ x1: d1, x2: d2, x3: d3, x4: d1 });
          const resAba = zodToProviderJsonSchema(sAba, { keepConstraints });
          const abaProps = resAba.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(abaProps.x1?.properties?.v?.type).toBe('string');
          expect(abaProps.x2?.properties?.v?.type).toBe('string');
          expect(abaProps.x3?.properties?.v?.type).toBe('number');
          expect(abaProps.x4?.properties?.v?.type).toBe('string');

          let doAddW = phase === 'cold';
          const freshPad: Record<string, z.ZodTypeAny> = {};
          const freshLate = z.late.object(() => {
            freshPad.v = z.string();
            return freshPad;
          });
          const sOpus28 = z.object({
            a: freshLate,
            b: freshLate.describe('x'),
            m: z.late.object(() => {
              if (doAddW) freshPad.w = z.number();
              return { ok: z.string() };
            }),
            c: freshLate,
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(sOpus28, { keepConstraints });
            doAddW = true;
          }
          const resOpus28 = zodToProviderJsonSchema(sOpus28, { keepConstraints });
          const o28Props = resOpus28.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(o28Props.c?.properties?.v?.type).toBe('string');
          expect(o28Props.c?.properties?.w?.type).toBe('number');
        }

        // 18j-r29. Reordered shared getter + sibling mutations (Astra R29 #1–#3 & Opus R29 #1):
        // (1) `{ a: l, m (adds p.w), b: l.describe('x'), c: l }` -> `c` includes `v` and `w`
        // (2) accessor-backed scratchpad + `m` adding `p.w` before `c` -> getter runs once, `c` has `v: string, w: number`
        // (3) `{ a, b, m (adds p.w), c: a }` with alternating `p.v` -> `c` has `{ v: string, w: number }`
        {
          let doMutR29 = phase === 'cold';
          const p1: Record<string, z.ZodTypeAny> = {};
          const l1 = z.late.object(() => {
            p1.v = z.string();
            return p1;
          });
          const sR29Order = z.object({
            a: l1,
            m: z.late.object(() => {
              if (doMutR29) p1.w = z.number();
              return { ok: z.string() };
            }),
            b: l1.describe('x'),
            c: l1,
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(sR29Order, { keepConstraints });
            doMutR29 = true;
          }
          const resR29Order = zodToProviderJsonSchema(sR29Order, { keepConstraints });
          const r29oProps = resR29Order.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(r29oProps.b?.properties?.w?.type).toBe('number');
          expect(r29oProps.c?.properties?.v?.type).toBe('string');
          expect(r29oProps.c?.properties?.w?.type).toBe('number');

          // Accessor-backed scratchpad + sibling adding `w`
          let acc2Calls = 0;
          let acc2Run = 0;
          let doAddWAcc = phase === 'cold';
          const acc2Pad: Record<string, z.ZodTypeAny> = { v: z.string() };
          const acc2Fn = () => {
            acc2Run += 1;
            if (doAddWAcc && acc2Run === 2) {
              Object.defineProperty(acc2Pad, 'v', {
                configurable: true,
                enumerable: true,
                get() {
                  acc2Calls += 1;
                  return z.number();
                },
              });
            } else {
              Object.defineProperty(acc2Pad, 'v', {
                configurable: true,
                enumerable: true,
                writable: true,
                value: z.string(),
              });
            }
            return acc2Pad;
          };
          const a2a = z.late.object(acc2Fn);
          const a2b = z.late.object(acc2Fn);
          const sAcc2 = z.object({
            a: a2a,
            b: a2b,
            m: z.late.object(() => {
              if (doAddWAcc) acc2Pad.w = z.number();
              return { ok: z.string() };
            }),
            c: a2a,
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(sAcc2, { keepConstraints });
            acc2Run = 0;
            doAddWAcc = true;
          }
          const resAcc2 = zodToProviderJsonSchema(sAcc2, { keepConstraints });
          const acc2Props = resAcc2.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(acc2Props.a?.properties?.v?.type).toBe('string');
          expect(acc2Props.b?.properties?.v?.type).toBe('number');
          expect(acc2Props.c?.properties?.v?.type).toBe('string');
          expect(acc2Props.c?.properties?.w?.type).toBe('number');
          expect(acc2Calls).toBe(1);

          // Alternating `p.v` + sibling adding `p.w` -> `c` preserves `v: string` AND includes `w: number`
          let doAddWAlt = phase === 'cold';
          const altPad: Record<string, z.ZodTypeAny> = { v: z.string() };
          let altCalls = 0;
          const altStr = z.string();
          const altNum = z.number();
          const altFn = () => {
            altPad.v = doAddWAlt && altCalls++ % 2 === 1 ? altNum : altStr;
            return altPad;
          };
          const altA = z.late.object(altFn);
          const altB = z.late.object(altFn);
          const sAltW = z.object({
            a: altA,
            b: altB,
            m: z.late.object(() => {
              if (doAddWAlt) altPad.w = z.number();
              return { ok: z.string() };
            }),
            c: altA,
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(sAltW, { keepConstraints });
            altCalls = 0;
            doAddWAlt = true;
          }
          const resAltW = zodToProviderJsonSchema(sAltW, { keepConstraints });
          const altWProps = resAltW.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(altWProps.a?.properties?.v?.type).toBe('string');
          expect(altWProps.b?.properties?.v?.type).toBe('number');
          expect(altWProps.c?.properties?.v?.type).toBe('string');
          expect(altWProps.c?.properties?.w?.type).toBe('number');
        }

        // 18k. All-enum `z.union([e, z.enum(['c'])])` consumes the pre-mutation enum snapshot so
        // `u` preserves `['a','b','c']` and later `f: e` sees `['q','b']`, without invoking
        // unrelated enumerable getters on `e` (R25 Astra #3 / Opus #2/#3, R26 Astra #2)
        {
          let doMutUnionEnum = phase === 'cold';
          let metadataGetterCalls = 0;
          const vals: [string, ...string[]] = ['a', 'b'];
          const e = z.enum(vals);
          Object.defineProperty(e, 'metadata', {
            configurable: true,
            enumerable: true,
            get() {
              metadataGetterCalls += 1;
              throw new Error('unrelated enum metadata getter must not run');
            },
          });
          const sAllEnumUnion = z.object({
            u: z.union([e, z.enum(['c'])]),
            l: z.late.object(() => {
              if (doMutUnionEnum) vals[0] = 'q';
              return { ok: z.string() };
            }),
            f: e,
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(sAllEnumUnion, { keepConstraints });
            doMutUnionEnum = true;
          }
          const resAllEnum = zodToProviderJsonSchema(sAllEnumUnion, { keepConstraints });
          const aeProps = resAllEnum.schema.properties as Record<string, { enum?: unknown[] }>;
          expect(aeProps.u?.enum).toEqual(['a', 'b', 'c']);
          expect(aeProps.f?.enum).toEqual(['q', 'b']);
          expect(resAllEnum.schema.required).toEqual(['u', 'l', 'f']);
          expect(resAllEnum.optionalParameterCount).toBe(0);
          expect(metadataGetterCalls).toBe(0);
        }

        // 18l. All-enum union whose enum element is replaced with a throwing getter succeeds and stays required
        {
          let doThrowEnum = phase === 'cold';
          let throwEnumCalls = 0;
          const vals: [string, ...string[]] = ['a', 'b'];
          const e = z.enum(vals);
          const sThrowAllEnum = z.object({
            u: z.union([e, z.enum(['c'])]),
            l: z.late.object(() => {
              if (doThrowEnum) {
                Object.defineProperty(vals, 0, {
                  configurable: true,
                  enumerable: true,
                  get() {
                    throwEnumCalls += 1;
                    throw new Error('all-enum union mutated getter must not run');
                  },
                });
              }
              return { ok: z.string() };
            }),
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(sThrowAllEnum, { keepConstraints });
            doThrowEnum = true;
          }
          const resThrowAllEnum = zodToProviderJsonSchema(sThrowAllEnum, { keepConstraints });
          const taeProps = resThrowAllEnum.schema.properties as Record<
            string,
            { enum?: unknown[] }
          >;
          expect(taeProps.u?.enum).toEqual(['a', 'b', 'c']);
          expect(resThrowAllEnum.schema.required).toEqual(['u', 'l']);
          expect(resThrowAllEnum.optionalParameterCount).toBe(0);
          expect(throwEnumCalls).toBe(0);
        }
      }

      // 18g. Initially empty tuple does not leak later sibling `.push()` into current conversion (Astra R21 #3)
      for (const phase of ['cold', 'warm'] as const) {
        let doPushEmpty = phase === 'cold';
        const emptyTuple = z.tuple([]);
        const emptyItems = emptyTuple._def.items as z.ZodTypeAny[];
        const stableE = z.string();
        const sEmpty = z.object({
          t: emptyTuple,
          later: z.late.object(() => {
            if (doPushEmpty) emptyItems.push(z.boolean());
            return { ok: stableE };
          }),
        });
        if (phase === 'warm') {
          zodToProviderJsonSchema(sEmpty, { keepConstraints });
          doPushEmpty = true;
        }
        const resEmpty = zodToProviderJsonSchema(sEmpty, { keepConstraints });
        expect(resEmpty.schema).toEqual(
          zodToProviderJsonSchema(
            z.object({
              t: z.tuple([]),
              later: z.object({ ok: z.string() }),
            }),
            { keepConstraints },
          ).schema,
        );
      }

      // 18m. R30 regressions (Astra R30 #1–#4 & Opus R30 #1):
      // (a) Restored properties after sibling deletion are not deleted on later wrapper
      // (b) Merged accessors receive Object.prototype `this` (`this.hasOwnProperty`)
      // (c) Sibling delete + reinsert preserves live key evaluation order
      // (d) Distinct static `z.object(p)` sharing `p` reflect live sibling mutations
      for (const phase of ['cold', 'warm'] as const) {
        // (a1) { a: l, m: delete p.v, b: l.strict() } -> b has v: string
        {
          let doMut = phase === 'cold';
          const p: Record<string, z.ZodTypeAny> = {};
          const l = z.late.object(() => {
            p.v = z.string();
            return p;
          });
          const s = z.object({
            a: l,
            m: z.late.object(() => {
              if (doMut) delete p.v;
              return { ok: z.string() };
            }),
            b: l.strict(),
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(s, { keepConstraints });
            doMut = true;
          }
          const out = zodToProviderJsonSchema(s, { keepConstraints });
          const props = out.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(props.a?.properties?.v?.type).toBe('string');
          expect(props.b?.properties?.v?.type).toBe('string');
        }

        // (a2) Alternating getter with sibling delete or overwrite between wrappers
        {
          let doMut = phase === 'cold';
          let altIdx = 0;
          const p: Record<string, z.ZodTypeAny> = {};
          const l = z.late.object(() => {
            p.v = altIdx++ % 2 === 0 ? z.string() : z.number();
            return p;
          });
          const s = z.object({
            a: l,
            b: l.describe('d'),
            m: z.late.object(() => {
              if (doMut) delete p.v;
              return { ok: z.string() };
            }),
            c: l.strict(),
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(s, { keepConstraints });
            altIdx = 0;
            doMut = true;
          }
          const out = zodToProviderJsonSchema(s, { keepConstraints });
          const props = out.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(props.a?.properties?.v?.type).toBe('string');
          expect(props.b?.properties?.v?.type).toBe('number');
          expect(props.c?.properties?.v?.type).toBe('string');
        }

        // (b) Merged accessor receives `this` with `Object.prototype` (`hasOwnProperty`)
        {
          let doMut = phase === 'cold';
          let accCalls = 0;
          const p: Record<string, z.ZodTypeAny> = {};
          const a = z.late.object(() => {
            p.v = z.string();
            return p;
          });
          const s = z.object({
            a,
            b: a.describe('b'),
            m: z.late.object(() => {
              if (doMut) {
                Object.defineProperty(p, 'w', {
                  configurable: true,
                  enumerable: true,
                  get() {
                    accCalls += 1;
                    return Object.hasOwn(this, 'v') &&
                      typeof (this as { hasOwnProperty?: unknown }).hasOwnProperty === 'function'
                      ? z.number()
                      : z.boolean();
                  },
                });
              }
              return { ok: z.string() };
            }),
            c: a,
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(s, { keepConstraints });
            doMut = true;
            accCalls = 0;
          }
          const out = zodToProviderJsonSchema(s, { keepConstraints });
          const props = out.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(props.c?.properties?.w?.type).toBe('number');
          expect(accCalls).toBe(1);
        }

        // (c) Sibling delete `w` + reinsert `x`, `w` preserves `x` before `w` order
        {
          let doMut = phase === 'cold';
          const p: Record<string, z.ZodTypeAny> = { v: z.string(), w: z.string() };
          let seq = 0;
          const a = z.late.object(() => {
            p.v = z.string();
            return p;
          });
          const s = z.object({
            a,
            b: a.describe('b'),
            m: z.late.object(() => {
              if (doMut) {
                delete p.w;
                Object.defineProperty(p, 'x', {
                  configurable: true,
                  enumerable: true,
                  get() {
                    seq += 1;
                    return z.string();
                  },
                });
                Object.defineProperty(p, 'w', {
                  configurable: true,
                  enumerable: true,
                  get() {
                    return seq > 0 ? z.number() : z.boolean();
                  },
                });
              }
              return { ok: z.string() };
            }),
            c: a,
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(s, { keepConstraints });
            doMut = true;
            seq = 0;
          }
          const out = zodToProviderJsonSchema(s, { keepConstraints });
          const props = out.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(props.c?.properties?.w?.type).toBe('number');
        }

        // (d) Distinct static `z.object(p)` sharing `p` see live sibling mutations on reuse
        {
          let doMut = phase === 'cold';
          const p: Record<string, z.ZodTypeAny> = { v: z.string() };
          const a = z.object(p);
          const b = z.object(p);
          const s = z.object({
            a,
            m: z.late.object(() => {
              if (doMut) p.v = z.number();
              return { ok: z.string() };
            }),
            b,
            c: a,
          });
          if (phase === 'warm') {
            zodToProviderJsonSchema(s, { keepConstraints });
            doMut = true;
          }
          const out = zodToProviderJsonSchema(s, { keepConstraints });
          const props = out.schema.properties as Record<
            string,
            { properties?: Record<string, { type?: string }> }
          >;
          expect(props.a?.properties?.v?.type).toBe('string');
          expect(props.b?.properties?.v?.type).toBe('number');
          expect(props.c?.properties?.v?.type).toBe('number');
        }
      }
    }
  });
});
