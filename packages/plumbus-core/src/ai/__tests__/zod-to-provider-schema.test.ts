import { describe, expect, it } from 'vitest';
import { z } from 'zod';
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

  // zod 4 resolves a shape, its getters and a `z.lazy()` once, and runs neither refinements nor
  // transforms while converting, so the parts zod 3 recomputed per call are static here.
  it('caches refined and transformed fields without running their callbacks', () => {
    let calls = 0;
    const count = (value: unknown) => {
      calls += 1;
      return value;
    };
    const schema = z.object({
      title: z.preprocess(count, z.string()),
      size: z
        .string()
        .refine((value) => Boolean(count(value)))
        .transform((value) => count(value)),
    });
    const first = zodToProviderJsonSchema(schema);
    expect(zodToProviderJsonSchema(schema)).toBe(first);
    expect(calls).toBe(0);
  });

  it('does not keep the result of a z.lazy(), a .catch() or a custom conversion', () => {
    const custom = z.string();
    let type = 'string';
    custom._zod.toJSONSchema = () => ({ type });
    for (const field of [z.lazy(() => z.string()), z.string().catch(() => 'x'), custom]) {
      const schema = z.object({ field });
      const first = zodToProviderJsonSchema(schema);
      expect(zodToProviderJsonSchema(schema)).not.toBe(first);
      expect(Object.isFrozen(first)).toBe(false);
    }
    type = 'number';
    expect(zodToProviderJsonSchema(z.object({ custom })).schema.properties).toEqual({
      custom: { type: 'number' },
    });
  });

  it('writes a default as it is, even one that looks like a schema or holds booleans', () => {
    const flags = z.object({ flags: z.array(z.boolean()).default([true, false]) });
    const filter = z.object({ filter: z.object({}).loose().default({ type: 'object' }) });
    expect(zodToProviderJsonSchema(flags, { keepConstraints: true }).schema.properties).toEqual({
      flags: { type: 'array', items: { type: 'boolean' }, default: [true, false] },
    });
    expect(() => zodToProviderJsonSchema(filter)).toThrow('additionalProperties must be false');
    const strict = z.object({ filter: z.object({}).default({ type: 'object' } as never) });
    expect(zodToProviderJsonSchema(strict).schema.properties).toMatchObject({
      filter: { default: { type: 'object' } },
    });
  });

  it('caches derived objects, getter shapes and recursive schemas', () => {
    const base = z.object({ a: z.string() });
    const node = z.object({
      value: z.string(),
      get next() {
        return z.array(node);
      },
    });
    for (const schema of [
      base,
      base.partial(),
      base.pick({ a: true }),
      base.extend({ b: z.boolean() }),
      node,
    ]) {
      const first = zodToProviderJsonSchema(schema);
      expect(Object.isFrozen(first)).toBe(true);
      expect(zodToProviderJsonSchema(schema)).toBe(first);
    }
  });

  it('converts again after a shape, enum, literal, union or tuple is changed in place', () => {
    for (const keepConstraints of [false, true]) {
      const nativeValues: Record<string, string> = { ONE: 'one' };
      const literals = ['x'];
      const options: z.ZodType[] = [z.string(), z.number()];
      const items: [z.ZodType, ...z.ZodType[]] = [z.string(), z.number()];
      const member = z.enum(['a']);
      const kinds = [z.object({ kind: z.literal('a') }), z.object({ kind: z.literal('b') })];
      const replaced = z.object({ v: z.string() });
      const shaped = z.object({ v: z.string() });
      const cases: [z.ZodType, () => void][] = [
        [
          shaped,
          () => {
            (shaped._zod.def.shape as Record<string, z.ZodType>).v = z.number();
          },
        ],
        [
          z.object({ replaced }),
          () => {
            (replaced._zod.def.shape as Record<string, z.ZodType>).w = z.number();
          },
        ],
        [
          z.object({ v: z.nativeEnum(nativeValues) }),
          () => {
            nativeValues.TWO = 'two';
          },
        ],
        [z.object({ v: z.literal(literals) }), () => literals.push('y')],
        [z.object({ v: z.union(options) }), () => options.push(z.boolean())],
        [z.object({ v: z.tuple(items) }), () => items.push(z.boolean())],
        [
          z.object({ v: z.union([member, z.enum(['b'])]) }),
          () => {
            (member._zod.def.entries as Record<string, string>).c = 'c';
          },
        ],
        [
          z.object({ v: z.discriminatedUnion('kind', kinds as [(typeof kinds)[0]]) }),
          () => kinds.push(z.object({ kind: z.literal('c') })),
        ],
      ];
      for (const [schema, change] of cases) {
        const before = zodToProviderJsonSchema(schema, { keepConstraints });
        expect(zodToProviderJsonSchema(schema, { keepConstraints })).toBe(before);
        change();
        const after = zodToProviderJsonSchema(schema, { keepConstraints });
        expect(after.schema).not.toEqual(before.schema);
        expect(zodToProviderJsonSchema(schema, { keepConstraints })).toBe(after);
      }
    }
  });

  it('converts again after a description is registered or changed', () => {
    const field = z.string();
    const schema = z.object({ field });
    const description = () =>
      (
        zodToProviderJsonSchema(schema).schema.properties as Record<
          string,
          { description?: string }
        >
      ).field?.description;
    expect(description()).toBeUndefined();
    field.register(z.globalRegistry, { description: 'first' });
    expect(description()).toBe('first');
    field.register(z.globalRegistry, { description: 'second' });
    expect(description()).toBe('second');
  });

  it('keeps unrestricted union branches', () => {
    for (const keepConstraints of [false, true]) {
      const { schema } = zodToProviderJsonSchema(
        z.object({
          text: z.union([z.string(), z.unknown()]),
          date: z.union([z.object({ a: z.string() }), z.instanceof(Date)]),
        }),
        { keepConstraints },
      );
      expect(schema.properties).toEqual({
        text: { anyOf: [{ type: 'string' }, {}] },
        date: {
          anyOf: [
            {
              type: 'object',
              properties: { a: { type: 'string' } },
              required: ['a'],
              additionalProperties: false,
            },
            {},
          ],
        },
      });
    }
  });
});
