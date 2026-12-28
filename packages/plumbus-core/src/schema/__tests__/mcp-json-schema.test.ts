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

  it('allows the null JSON writes for a number that may be infinite', () => {
    const schema = zodToMcpOutputSchema(
      z.object({ any: z.number(), finite: z.number().finite(), bounded: z.number().min(0).max(1) }),
    );
    expect(schema?.properties).toEqual({
      any: { type: ['number', 'null'] },
      finite: { type: 'number' },
      bounded: { type: 'number', minimum: 0, maximum: 1 },
    });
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
