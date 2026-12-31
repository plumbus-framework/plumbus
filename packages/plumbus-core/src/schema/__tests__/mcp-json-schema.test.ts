import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { zodToProviderJsonSchema } from '../../ai/zod-to-provider-schema.js';
import { defineCapability } from '../../define/defineCapability.js';
import { defineFlow } from '../../define/defineFlow.js';
import { createFlowService } from '../../flows/flow-service.js';
import { FlowRegistry } from '../../flows/registry.js';
import { buildMcpToolDefinition } from '../../mcp/manifest-generator.js';
import { zodToJsonSchemaObject } from '../json-schema.js';
import { zodToMcpInputSchema, zodToMcpOutputSchema } from '../mcp-json-schema.js';
import { zodInputToJsonSchema } from '../zod-input-to-json-schema.js';

vi.mock('../json-schema.js', { spy: true });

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

  it('returns mutable cloned schemas across MCP and flow-description fallback boundaries', () => {
    // 1. Promise-backed MCP input
    const promiseInput = z.object({ p: z.promise(z.string()) });
    const mcpSchema = zodToMcpInputSchema(promiseInput);
    expect(Object.isFrozen(mcpSchema)).toBe(false);
    mcpSchema.description = 'mutated';
    expect(mcpSchema.description).toBe('mutated');

    // 2. Mutable capability + frozen capability with transformed output
    const staticInput = z.object({ q: z.string() });
    const mutableCap = {
      name: 'mutableCap',
      kind: 'query' as const,
      domain: 'test',
      input: staticInput,
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => ({ ok: true }),
    };
    const mutableTool = buildMcpToolDefinition(mutableCap);
    expect(Object.isFrozen(mutableTool.inputSchema)).toBe(false);
    mutableTool.inputSchema.description = 'mutated-cap';
    expect(mutableTool.inputSchema.description).toBe('mutated-cap');

    const frozenCapWithTransform = defineCapability({
      name: 'transformedCap',
      kind: 'query',
      domain: 'test',
      input: staticInput,
      output: z.object({ n: z.string().transform(Number) }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => ({ n: 1 }),
    });
    const transformedTool = buildMcpToolDefinition(frozenCapWithTransform, { outputSchema: true });
    expect(Object.isFrozen(transformedTool.inputSchema)).toBe(false);
    transformedTool.inputSchema.description = 'mutated-transformed';
    expect(transformedTool.inputSchema.description).toBe('mutated-transformed');

    // 3. Mutable flow definition
    const frozenFlow = defineFlow({
      name: 'mutableFlow',
      domain: 'test',
      input: staticInput,
      steps: [{ name: 's1', type: 'capability', capability: 'transformedCap' }],
    });
    const mutableFlow = { ...frozenFlow };
    const registry = new FlowRegistry();
    registry.register(mutableFlow);
    const flowService = createFlowService({} as never, { roles: ['system'], scopes: [] }, registry);
    const desc = flowService.describe('mutableFlow');
    expect(desc?.parameters).toBeDefined();
    expect(Object.isFrozen(desc?.parameters)).toBe(false);
    if (desc?.parameters) {
      desc.parameters.description = 'mutated-flow';
      expect(desc.parameters.description).toBe('mutated-flow');
    }

    // 4. `zodInputToJsonSchema` (and capability description boundary) returns fresh mutable clones
    const sdk1 = zodInputToJsonSchema(staticInput);
    const sdk2 = zodInputToJsonSchema(staticInput);
    expect(sdk2).not.toBe(sdk1);
    expect(Object.isFrozen(sdk1)).toBe(false);
    (sdk1.properties as Record<string, Record<string, unknown>>).q = { type: 'number' };
    expect((sdk2.properties as Record<string, Record<string, unknown>>).q).toEqual({
      type: 'string',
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

describe('reuse of converted schemas', () => {
  it('writes a Date default as an ISO string', () => {
    const at = new Date('2026-01-02T03:04:05.000Z');
    const schema = z.object({ at: z.date().default(at) });
    for (let call = 0; call < 2; call++) {
      const published = JSON.parse(JSON.stringify(zodToMcpInputSchema(schema)));
      expect(published.properties.at.default).toBe('2026-01-02T03:04:05.000Z');
    }
  });

  it('converts a schema with constant defaults once, and one with computed defaults per call', () => {
    const constant = z
      .object({ limit: z.number().default(10), tags: z.array(z.string()).default(['a']) })
      .extend({ q: z.string() });
    const conversions = vi.mocked(zodToJsonSchemaObject);
    conversions.mockClear();
    const first = zodToMcpInputSchema(constant);
    (first.properties as Record<string, unknown>).limit = 'changed by the caller';
    const second = zodToMcpInputSchema(constant);
    expect(conversions).toHaveBeenCalledTimes(1);
    expect(second.properties).toMatchObject({ limit: { default: 10 }, q: { type: 'string' } });

    let tenant = 'a';
    const computed = z.object({
      nested: z.array(z.object({ t: z.string().default(() => tenant) })),
    });
    expect(JSON.stringify(zodToMcpInputSchema(computed))).toContain('"default":"a"');
    tenant = 'b';
    expect(JSON.stringify(zodToMcpInputSchema(computed))).toContain('"default":"b"');
  });
});
