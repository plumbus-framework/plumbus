import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { zodToProviderJsonSchema } from '../../ai/zod-to-provider-schema.js';
import { zodToMcpInputSchema, zodToMcpOutputSchema } from '../mcp-json-schema.js';

describe('zodToMcpInputSchema', () => {
  const input = z.object({
    limit: z.number().int().min(1).max(50).describe('Page size'),
    ratio: z.number().gt(0).lt(1),
    name: z.string().min(2).max(10),
    tags: z.array(z.string()).min(2).max(5),
  });

  it('publishes limits as keywords', () => {
    expect(zodToMcpInputSchema(input).properties).toEqual({
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Page size' },
      ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
      name: { type: 'string', minLength: 2, maxLength: 10 },
      tags: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 5 },
    });
  });

  it('leaves the structured-output converter unchanged: limits stay in the description', () => {
    const { schema } = zodToProviderJsonSchema(input);
    expect((schema.properties as Record<string, unknown>).limit).toEqual({
      type: 'integer',
      description: 'Page size Must be at least 1. Must be at most 50.',
    });
  });
});

describe('zodToMcpOutputSchema', () => {
  it('describes the JSON form of an object output', () => {
    expect(
      zodToMcpOutputSchema(
        z.object({
          id: z.string().uuid(),
          at: z.date(),
          count: z.number().int().max(5),
          note: z.string().nullable().optional(),
        }),
      ),
    ).toEqual({
      type: 'object',
      properties: {
        id: { type: 'string' },
        at: { type: 'string' },
        count: { type: 'integer', maximum: 5 },
        note: { type: ['string', 'null'] },
      },
      required: ['id', 'at', 'count'],
    });
  });

  it('keeps a field that is named like a keyword', () => {
    const schema = zodToMcpOutputSchema(z.object({ format: z.string(), pattern: z.string() }));
    expect(schema?.properties).toEqual({ format: { type: 'string' }, pattern: { type: 'string' } });
  });

  it('leaves values without a static JSON shape open', () => {
    const schema = zodToMcpOutputSchema(
      z.object({ n: z.string().transform(Number), m: z.map(z.string(), z.number()) }),
    );
    expect(schema?.properties).toEqual({ n: {}, m: {} });
    // A transform can return undefined, which JSON leaves out; a Map is always written.
    expect(schema?.required).toEqual(['m']);
  });

  it('describes what is left out of an object and what becomes null in an array', () => {
    const maybe = z.string().optional();
    expect(
      zodToMcpOutputSchema(
        z.object({
          kept: z.string().default('x'),
          given: maybe.nonoptional(),
          list: z.array(maybe).min(1).max(3),
          pair: z.tuple([z.string(), z.number()]),
          either: z.union([z.string(), z.undefined()]),
          fallback: z.number().catch(0),
        }),
      ),
    ).toEqual({
      type: 'object',
      properties: {
        kept: { type: 'string' },
        given: { type: 'string' },
        list: { type: 'array', items: { type: ['string', 'null'] }, minItems: 1, maxItems: 3 },
        pair: {
          type: 'array',
          items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          maxItems: 2,
        },
        either: { anyOf: [{ type: 'string' }, {}] },
        fallback: {},
      },
      required: ['kept', 'given', 'list', 'pair'],
    });
  });

  it('describes enums, literals, records and extra fields', () => {
    // The object a TypeScript enum compiles to, with its reverse mapping.
    const Level = { Low: 1, High: 2, 1: 'Low', 2: 'High' } as const;
    const schema = zodToMcpOutputSchema(
      z
        .object({
          one: z.literal('a'),
          some: z.literal(['a', 'b', null]),
          named: z.enum(['x', 'y']).nullable(),
          level: z.enum(Level),
          counts: z.record(z.string(), z.int()),
        })
        .catchall(z.boolean()),
    );
    expect(schema?.properties).toEqual({
      one: { const: 'a' },
      some: { enum: ['a', 'b', null] },
      named: { anyOf: [{ enum: ['x', 'y'] }, { type: 'null' }] },
      level: { enum: [1, 2] },
      counts: { type: 'object', additionalProperties: { type: 'integer' } },
    });
    expect(schema?.additionalProperties).toEqual({ type: 'boolean' });
    // A later release may add a field: a strict object does not refuse it here.
    expect(zodToMcpOutputSchema(z.strictObject({ a: z.string() }))).not.toHaveProperty(
      'additionalProperties',
    );
  });

  it('leaves a schema that contains itself open where it repeats', () => {
    const node = z.object({
      name: z.string(),
      get children() {
        return z.array(node);
      },
    });
    expect(zodToMcpOutputSchema(node)).toEqual({
      type: 'object',
      properties: { name: { type: 'string' }, children: { type: 'array', items: {} } },
      required: ['name', 'children'],
    });
  });

  it('drops limits a value need not keep once it was overwritten', () => {
    const schema = zodToMcpOutputSchema(
      z.object({
        text: z
          .string()
          .max(3)
          .overwrite((value) => `${value}...`),
      }),
    );
    expect(schema?.properties).toEqual({ text: { type: 'string' } });
  });

  it('gives a union of objects the object type MCP requires', () => {
    const schema = zodToMcpOutputSchema(
      z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('a') }),
        z.object({ kind: z.literal('b'), value: z.number() }),
      ]),
    );
    expect(schema?.type).toBe('object');
    expect(schema?.anyOf).toHaveLength(2);
  });

  it.each([
    ['array', z.array(z.string())],
    ['string', z.string()],
    ['any', z.any()],
    ['root transform', z.object({ a: z.string() }).transform((v) => v.a)],
  ])('returns undefined for a %s output', (_name, schema) => {
    expect(zodToMcpOutputSchema(schema)).toBeUndefined();
  });
});
