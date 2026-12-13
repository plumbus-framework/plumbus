import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  type AuthContext,
  CapabilityRegistry,
  type ContextDependencies,
  defineCapability,
} from '@plumbus/core';
import {
  assertBoundedHeapGrowth,
  createTestContext,
  describe,
  expect,
  it,
} from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import Fastify from 'fastify';
import { getMcpTaskRegistryStats } from '../server.js';
import { registerMcpOnFastify } from '../transports/http.js';

const pingCap = defineCapability({
  name: 'ping',
  domain: 'test',
  description: 'Ping fixture',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { public: true },
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  effects: { data: [], events: [], external: [], ai: false },
  handler: async (_ctx, input) => ({ n: input.n }),
});

const PRINCIPAL: AuthContext = {
  userId: 'alice',
  tenantId: 't1',
  roles: ['user'],
  scopes: [],
  provider: 'mcp',
};

describe('@plumbus/mcp Tier 2 memory & GC regressions', () => {
  it('bounds heap growth and leaves zero task bindings across stateful session open/close churn', async () => {
    const registry = new CapabilityRegistry();
    registry.register(pingCap);

    const app = Fastify();
    registerMcpOnFastify(
      app,
      {
        registry,
        authAdapter: {
          verifiesAudience: 'https://mcp.test',
          async authenticate(header) {
            return header === 'Bearer tok' ? PRINCIPAL : null;
          },
        },
        createDependencies: (auth): ContextDependencies => {
          const ctx = createTestContext({ auth });
          return {
            auth: ctx.auth,
            data: ctx.data,
            events: ctx.events,
            flows: ctx.flows,
            ai: ctx.ai,
            audit: ctx.audit,
            errors: ctx.errors,
            logger: ctx.logger,
            time: ctx.time,
            config: ctx.config,
          };
        },
      },
      { stateless: false, sessionIdleTimeoutMs: 5_000, maxSessions: 64 },
    );

    await app.listen({ host: '127.0.0.1', port: 0 });
    const addr = app.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
    const url = new URL(`http://127.0.0.1:${addr.port}/mcp`);

    try {
      await assertBoundedHeapGrowth({
        label: 'MCP stateful session churn',
        warmup: 5,
        iterations: 40,
        maxBytesPerIteration: 64 * 1024,
        fn: async (i) => {
          const transport = new StreamableHTTPClientTransport(url, {
            requestInit: { headers: { authorization: 'Bearer tok' } },
          });
          const client = new Client({ name: 'soak-client', version: '1.0.0' });
          await client.connect(transport);
          const result = await client.callTool({ name: 'test.ping', arguments: { n: i } });
          expect(result.isError).not.toBe(true);
          await transport.terminateSession();
          await client.close();
        },
      });

      const stats = getMcpTaskRegistryStats();
      expect(stats.activeAbortControllers).toBe(0);
      expect(stats.boundTasks).toBe(0);
      expect(stats.trackedSessions).toBe(0);
    } finally {
      await app.close();
    }
  });
});
