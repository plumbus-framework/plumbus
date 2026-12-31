import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  type AuthAdapter,
  type CapabilityContract,
  CapabilityRegistry,
  defineCapability,
} from '@plumbus/core';
import { buildMcpManifest } from '@plumbus/core/mcp';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
// Import the public types from the package barrel so this asserts they are
// re-exported from `@plumbus/mcp` (the path docs tell consumers to use).
import type { McpServerConfig, McpToolCallInfo } from '../index.js';
import { createMcpServer } from '../server.js';
import { createTestMcpServer } from '../testing/create-test-mcp-server.js';
import { freshDependencies } from './test-dependencies.js';

describe('createMcpServer', () => {
  const mcpCap = defineCapability({
    name: 'echo',
    kind: 'query',
    domain: 'test',
    description: 'Echo input',
    exposeAs: ['mcp'],
    input: z.object({ message: z.string() }),
    output: z.object({ message: z.string() }),
    access: { public: true },
    effects: { data: [], events: [], external: [], ai: false },
    handler: async (_ctx, input) => ({ message: input.message }),
  });

  const privateCap = defineCapability({
    name: 'secret',
    kind: 'query',
    domain: 'test',
    description: 'Not exposed',
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => ({ ok: true }),
  });

  const restrictedCap = defineCapability({
    name: 'restricted',
    kind: 'query',
    domain: 'test',
    description: 'Service account only',
    exposeAs: ['mcp'],
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    access: { serviceAccounts: ['billing-agent'] },
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => ({ ok: true }),
  });

  const registry = new CapabilityRegistry();
  registry.registerAll([mcpCap, privateCap, restrictedCap] as unknown as CapabilityContract[]);

  function buildConfig(authAdapter: AuthAdapter): McpServerConfig {
    return {
      registry,
      db: {} as McpServerConfig['db'],
      authAdapter,
      createDependencies: freshDependencies,
    };
  }

  async function connectClient(config: McpServerConfig): Promise<Client> {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer(config);
    await server.connect(serverTransport);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(clientTransport);
    return client;
  }

  it('buildMcpManifest lists only MCP tools', () => {
    const manifest = buildMcpManifest(registry);
    expect(manifest.tools.map((t) => t.name).sort()).toEqual(['test.echo', 'test.restricted']);
  });

  it('creates MCP server instance', () => {
    const server = createMcpServer(
      buildConfig({
        async authenticate() {
          return null;
        },
      }),
    );
    expect(server).toBeDefined();
  });

  it('tools/call succeeds for authorized public tool', async () => {
    const client = await connectClient(
      buildConfig({
        async authenticate() {
          return {
            userId: 'test',
            roles: [],
            scopes: [],
            provider: 'test',
          };
        },
      }),
    );

    const result = await client.callTool({ name: 'test.echo', arguments: { message: 'hi' } });
    expect(result.isError).toBeFalsy();
    const content = result.content as Array<{ type: string; text?: string }>;
    const text = content[0];
    expect(text?.type).toBe('text');
    expect(JSON.parse(text?.text ?? '')).toEqual({ message: 'hi' });
  });

  it('tools/call returns isError when access is denied', async () => {
    const client = await connectClient(
      buildConfig({
        async authenticate() {
          return null;
        },
      }),
    );

    const result = await client.callTool({ name: 'test.restricted', arguments: {} });
    expect(result.isError).toBe(true);
  });

  it('tools/call returns isError for unknown tool', async () => {
    const client = await connectClient(
      buildConfig({
        async authenticate() {
          return { userId: 'test', roles: [], scopes: [], provider: 'test' };
        },
      }),
    );

    const result = await client.callTool({ name: 'missing-tool', arguments: {} });
    expect(result.isError).toBe(true);
    const content = result.content as Array<{ type: string; text?: string }>;
    const text = content[0];
    expect(text?.type).toBe('text');
    expect(JSON.parse(text?.text ?? '').code).toBe('not_found');
  });
});

describe('onMcpToolCall hook', () => {
  const echo = defineCapability({
    name: 'echo-for-hook',
    kind: 'query',
    domain: 'test',
    description: 'Echo capability for testing onMcpToolCall',
    input: z.object({ message: z.string() }),
    output: z.object({ echoed: z.string() }),
    access: { public: true },
    effects: { data: [], events: [], external: [], ai: false },
    exposeAs: ['mcp'],
    mcp: { description: 'Echo' },
    async handler(_ctx, input) {
      return { echoed: input.message };
    },
  });

  it('fires on success with status:success and a non-negative durationMs', async () => {
    const calls: McpToolCallInfo[] = [];
    const { client, close } = await createTestMcpServer({
      capabilities: [echo],
      auth: { userId: 'test-user' },
      onMcpToolCall: (info) => void calls.push(info),
    });
    try {
      await client.callTool({ name: 'test.echo-for-hook', arguments: { message: 'hi' } });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.capabilityName).toBe('test.echo-for-hook');
      expect(calls[0]?.status).toBe('success');
      expect(calls[0]?.durationMs).toBeGreaterThanOrEqual(0);
      expect(calls[0]?.provider).toBe('mcp');
      expect(calls[0]?.userId).toBe('test-user');
    } finally {
      await close();
    }
  });

  it('fires on error with status:error and errorCode set', async () => {
    const calls: McpToolCallInfo[] = [];
    const { client, close } = await createTestMcpServer({
      capabilities: [echo],
      auth: { userId: 'test-user' },
      onMcpToolCall: (info) => void calls.push(info),
    });
    try {
      await client.callTool({ name: 'test.echo-for-hook', arguments: { wrong: 'shape' } });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.status).toBe('error');
      expect(calls[0]?.errorCode).toBeDefined();
    } finally {
      await close();
    }
  });
});
