import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  type CapabilityContract,
  CapabilityRegistry,
  type ContextDependencies,
  defineCapability,
} from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { describe, expect, it } from 'vitest';
import { createMcpServer } from '../server.js';
import type { McpServerConfig } from '../types.js';

const common = {
  domain: 'ops',
  exposeAs: ['mcp' as const],
  access: { public: true },
  effects: { data: [], events: [], external: [], ai: false },
};

const report = defineCapability({
  ...common,
  name: 'report',
  description: 'Read a report',
  kind: 'query',
  input: z.object({ limit: z.number().int().min(1).max(50) }),
  output: z.object({ at: z.date(), note: z.string().optional(), size: z.number() }),
  handler: async (_ctx, input) => ({ at: new Date('2026-12-28T00:00:00Z'), size: input.limit }),
});
const names = defineCapability({
  ...common,
  name: 'names',
  description: 'List names',
  kind: 'query',
  input: z.object({}),
  output: z.array(z.string()),
  handler: async () => ['a'],
});
const exportJob = defineCapability({
  ...common,
  name: 'export',
  description: 'Export',
  kind: 'job',
  input: z.object({}),
  output: z.object({ done: z.boolean() }),
  handler: async () => ({ done: true }),
});

async function connect(
  extra: Partial<McpServerConfig> = {},
  capabilities: unknown[] = [report, names, exportJob],
): Promise<Client> {
  const registry = new CapabilityRegistry();
  registry.registerAll(capabilities.map((cap) => cap as CapabilityContract));
  const shared = createTestContext();
  const server = createMcpServer({
    registry,
    db: {} as McpServerConfig['db'],
    authAdapter: {
      authenticate: async () => ({ userId: 'u', roles: [], scopes: [], provider: 'test' }),
    },
    createDependencies: (auth) => ({ ...shared, auth }) as unknown as ContextDependencies,
    ...extra,
  });
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

describe('published input limits', () => {
  it('publishes minimum and maximum in tools/list', async () => {
    const { tools } = await (await connect()).listTools();
    const tool = tools.find((t) => t.name === 'ops.report');
    expect(tool?.inputSchema.properties?.limit).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 50,
    });
  });
});

describe('structuredOutput', () => {
  it('is off by default: no schema and a text-only result, as before', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.some((tool) => tool.outputSchema !== undefined)).toBe(false);
    const result = await client.callTool({ name: 'ops.report', arguments: { limit: 2 } });
    expect(result.structuredContent).toBeUndefined();
  });

  it('publishes the schema and returns a result the SDK client validates against it', async () => {
    const client = await connect({ structuredOutput: true });
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'ops.report');
    expect(tool?.outputSchema).toMatchObject({ type: 'object', required: ['at', 'size'] });
    const result = await client.callTool({ name: 'ops.report', arguments: { limit: 2 } });
    expect(result.structuredContent).toEqual({ at: '2026-12-28T00:00:00.000Z', size: 2 });
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '')).toEqual(
      result.structuredContent,
    );
  });

  it('keeps errors as errors', async () => {
    const client = await connect({ structuredOutput: true });
    await client.listTools();
    const result = await client.callTool({ name: 'ops.report', arguments: { limit: 99 } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });

  it('publishes no schema for non-object outputs and for jobs', async () => {
    const client = await connect({ structuredOutput: true });
    const { tools } = await client.listTools();
    for (const name of ['ops.names', 'ops.export']) {
      expect(tools.find((tool) => tool.name === name)?.outputSchema).toBeUndefined();
    }
    const result = await client.callTool({ name: 'ops.names', arguments: {} });
    expect(result.structuredContent).toBeUndefined();
    expect(result.isError).toBeFalsy();
  });

  it.each([
    ['a transform to undefined', z.string().transform(() => undefined), 'x'],
    [
      'a nullable one',
      z
        .string()
        .transform(() => undefined)
        .nullable(),
      'x',
    ],
    ['an infinite number', z.number(), Number.POSITIVE_INFINITY],
    ['one in a union', z.union([z.number(), z.string()]), Number.POSITIVE_INFINITY],
    [
      'one behind wrappers',
      z
        .number()
        .refine(() => true)
        .brand('n')
        .readonly(),
      -1 / 0,
    ],
    ['a fallback its own schema refuses', z.number().positive().catch(0), -1],
    ['missing array items', z.array(z.string().optional()), [undefined, 'a']],
    ['infinite array items', z.array(z.number()), [Number.POSITIVE_INFINITY]],
    ['tuple items', z.tuple([z.number(), z.string().optional()]), [1 / 0, undefined]],
    ['record values', z.record(z.number().optional()), { a: 1 / 0, b: undefined }],
    [
      'a map, a set and a date',
      z.object({ m: z.map(z.string(), z.number()), s: z.set(z.string()), d: z.date() }),
      { m: new Map(), s: new Set(), d: new Date(0) },
    ],
    ['an enum or an infinite number', z.union([z.enum(['a']), z.number()]), 1 / 0],
  ])('gives a schema that accepts %s', async (_name, field, value) => {
    const tool = defineCapability({
      ...common,
      name: 'odd',
      description: 'Odd',
      kind: 'query',
      input: z.object({}),
      output: z.object({ field, nested: z.object({ list: z.array(z.object({ field })) }) }),
      handler: async () => ({ field: value, nested: { list: [{ field: value }] } }) as never,
    });
    const client = await connect({ structuredOutput: true }, [tool]);
    const { tools } = await client.listTools();
    expect(tools[0]?.outputSchema?.type).toBe('object');
    // The SDK client checks the result against the schema and throws when it does not match.
    const result = await client.callTool({ name: 'ops.odd', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toBeDefined();
  });
});
