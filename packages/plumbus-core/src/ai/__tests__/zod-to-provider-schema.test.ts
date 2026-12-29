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
});
