import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CapabilityContract } from '@plumbus/core';
import { CapabilityRegistry, defineCapability, evaluateAccess } from '@plumbus/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createMcpAuthAdapter } from '../auth/mcp-auth-adapter.js';
import { resolveMcpAgentToken } from '../auth/resolve-agent-token.js';
import { createMcpServer } from '../server.js';
import type { McpServerConfig } from '../types.js';
import { freshDependencies } from './test-dependencies.js';

describe('createMcpAuthAdapter', () => {
  const agents = {
    'agent-a': {
      serviceAccountId: 'billing-agent',
      scopes: ['billing:read'],
      tenantId: 'tenant-1',
    },
  };

  it('authenticates Bearer token', async () => {
    const adapter = createMcpAuthAdapter({ agents });
    const auth = await adapter.authenticate('Bearer agent-a');
    expect(auth?.userId).toBe('billing-agent');
    expect(auth?.provider).toBe('mcp');
    expect(auth?.tenantId).toBe('tenant-1');
  });

  it('returns null for unknown token', async () => {
    const adapter = createMcpAuthAdapter({ agents });
    expect(await adapter.authenticate('Bearer unknown')).toBeNull();
  });

  it('resolves PLUMBUS_MCP_TOKEN env key', () => {
    expect(resolveMcpAgentToken(undefined, agents, 'agent-a')).toBe('agent-a');
    expect(resolveMcpAgentToken(undefined, agents, 'missing')).toBeNull();
  });
});

describe('MCP access with serviceAccounts', () => {
  const access = { serviceAccounts: ['billing-agent'], tenantScoped: true };

  it.each([
    { serviceAccountId: 'other-agent', tenantId: undefined, allowed: false },
    { serviceAccountId: 'billing-agent', tenantId: undefined, allowed: true },
    { serviceAccountId: 'billing-agent', tenantId: 'tenant-1', allowed: true },
  ])('checks $serviceAccountId with tenant $tenantId', async ({
    serviceAccountId,
    tenantId,
    allowed,
  }) => {
    const adapter = createMcpAuthAdapter({
      agents: { tok: { serviceAccountId, scopes: [], tenantId } },
    });
    const auth = await adapter.authenticate('Bearer tok');
    expect(auth).not.toBeNull();
    expect(evaluateAccess(access, auth as NonNullable<typeof auth>).allowed).toBe(allowed);
  });
});

describe('MCP tools/call with createMcpAuthAdapter', () => {
  const agents = {
    'agent-t1': {
      serviceAccountId: 'billing-agent',
      scopes: [],
      tenantId: 'tenant-1',
    },
  };

  const tenantCap = defineCapability({
    name: 'getTenantResource',
    kind: 'query',
    domain: 'billing',
    description: 'Tenant-scoped resource',
    exposeAs: ['mcp'],
    input: z.object({ resourceTenantId: z.string() }),
    output: z.object({ ok: z.boolean() }),
    access: {
      serviceAccounts: ['billing-agent'],
      tenantScoped: true,
    },
    effects: { data: [], events: [], external: [], ai: false },
    handler: async (ctx, input) => {
      if (input.resourceTenantId !== ctx.auth.tenantId) {
        throw ctx.errors.forbidden('Cross-tenant access denied');
      }
      return { ok: true };
    },
  });

  const registry = new CapabilityRegistry();
  registry.register(tenantCap as unknown as CapabilityContract);

  it('denies a cross-tenant call and allows the matching tenant on the same Bearer connection', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const origSend = clientTransport.send.bind(clientTransport);
    clientTransport.send = async (message, options) =>
      origSend(message, {
        ...options,
        authInfo: { token: 'agent-t1', clientId: 'test-client', scopes: [] },
      });

    const config: McpServerConfig = {
      registry,
      db: {} as McpServerConfig['db'],
      authAdapter: createMcpAuthAdapter({ agents }),
      createDependencies: freshDependencies,
    };

    const server = createMcpServer(config);
    await server.connect(serverTransport);
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(clientTransport);
    try {
      const call = (resourceTenantId: string) =>
        client.callTool({ name: 'billing.getTenantResource', arguments: { resourceTenantId } });
      const denied = await call('tenant-2');
      expect(denied.isError).toBe(true);
      const allowed = await call('tenant-1');
      expect(allowed.isError).toBeFalsy();
      expect(allowed.content).toEqual([{ type: 'text', text: JSON.stringify({ ok: true }) }]);
    } finally {
      await client.close();
      await server.close();
    }
  });
});

it('does not fall back to the environment token after an explicit invalid credential', async () => {
  const adapter = createMcpAuthAdapter({
    agents: { valid: { serviceAccountId: 'worker', scopes: [] } },
    envToken: 'valid',
  });
  expect(await adapter.authenticate(undefined)).toMatchObject({ userId: 'worker' });
  expect(await adapter.authenticate('Bearer invalid')).toBeNull();
  expect(await adapter.authenticate('Basic invalid')).toBeNull();
});
