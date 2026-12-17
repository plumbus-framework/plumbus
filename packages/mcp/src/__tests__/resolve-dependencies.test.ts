import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  type AuthContext,
  CapabilityRegistry,
  type ContextDependencies,
  defineCapability,
  PlumbusError,
} from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpServer } from '../server.js';
import { registerMcpOnFastify } from '../transports/http.js';
import type { McpServerConfig } from '../types.js';

const adminReport = defineCapability({
  name: 'adminReport',
  domain: 'ops',
  description: 'Requires resolved admin role and tenant',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { roles: ['tenant-admin'], tenantScoped: true },
  input: z.object({}),
  output: z.object({ userId: z.string(), tenantId: z.string(), roles: z.array(z.string()) }),
  effects: { data: [], events: [], external: [], ai: false },
  handler: async (ctx) => ({
    userId: ctx.auth.userId ?? '',
    tenantId: ctx.auth.tenantId ?? '',
    roles: [...ctx.auth.roles],
  }),
});

const crossTenantPing = defineCapability({
  name: 'crossTenantPing',
  domain: 'ops',
  description: 'Cross-tenant tool with tenantScoped: false',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { roles: ['tenant-admin'], tenantScoped: false },
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  effects: { data: [], events: [], external: [], ai: false },
  handler: async () => ({ ok: true }),
});

const hiddenTool = defineCapability({
  name: 'secretTool',
  domain: 'ops',
  description: 'Requires super-admin role',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { roles: ['super-admin'], tenantScoped: true },
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  effects: { data: [], events: [], external: [], ai: false },
  handler: async () => ({ ok: true }),
});

function buildDeps(auth: AuthContext): ContextDependencies {
  const testCtx = createTestContext({ auth });
  return {
    auth,
    data: testCtx.data,
    events: testCtx.events,
    flows: testCtx.flows,
    ai: testCtx.ai,
    audit: testCtx.audit,
    errors: testCtx.errors,
    logger: testCtx.logger,
    time: testCtx.time,
    config: testCtx.config,
    security: testCtx.security,
  };
}

function makeRegistry(): CapabilityRegistry {
  const registry = new CapabilityRegistry();
  registry.register(adminReport);
  registry.register(crossTenantPing);
  registry.register(hiddenTool);
  return registry;
}

const apps: FastifyInstance[] = [];
const clients: Client[] = [];

afterEach(async () => {
  while (clients.length > 0) {
    await clients
      .pop()
      ?.close()
      .catch(() => {});
  }
  while (apps.length > 0) {
    await apps
      .pop()
      ?.close()
      .catch(() => {});
  }
});

async function startServer(
  config: McpServerConfig,
  options: Parameters<typeof registerMcpOnFastify>[2] = {},
  beforeRegister?: (app: FastifyInstance) => void,
): Promise<{ app: FastifyInstance; url: string }> {
  const app = Fastify({ logger: false });
  apps.push(app);
  beforeRegister?.(app);
  await registerMcpOnFastify(app, config, options);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  return { app, url: address };
}

async function connectHttpClient(url: string, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  clients.push(client);
  await client.connect(transport);
  return client;
}

describe('McpServerConfig.resolveDependencies', () => {
  it('resolves roles/tenant asynchronously for initialize instructions, tools/list, tools/call, and discovery without double resolution', async () => {
    const resolveCalls: Array<{ bypassTenantScope?: boolean }> = [];
    let released = 0;

    const config: McpServerConfig = {
      registry: makeRegistry(),
      db: {} as McpServerConfig['db'],
      // Raw token carries no roles and no tenant — matching live-session authority projection.
      authAdapter: {
        authenticate: async (header) =>
          header === 'Bearer admin-jwt'
            ? { userId: 'u-admin', roles: [], scopes: [], provider: 'mcp', sessionId: 'sess-1' }
            : null,
      },
      createDependencies: buildDeps,
      resolveDependencies: async (auth, options) => {
        resolveCalls.push({ bypassTenantScope: options?.bypassTenantScope });
        const enriched: AuthContext = {
          ...auth,
          tenantId: 'tenant-alpha',
          roles: ['tenant-admin'],
        };
        return {
          dependencies: buildDeps(enriched),
          db: config.db,
          release: () => {
            released += 1;
          },
        };
      },
      server: {
        name: 'test-mcp',
        instructions: (auth) =>
          auth.roles.includes('tenant-admin') ? 'Admin instructions' : 'Basic instructions',
      },
    };

    const { url } = await startServer(config, { stateless: true, requireDiscoveryAuth: true });
    const client = await connectHttpClient(url, 'admin-jwt');

    // initialize saw resolved roles in per-caller instructions
    expect(client.getInstructions()).toBe('Admin instructions');
    // Allow any background post-initialize GET /mcp probe from the SDK client to settle.
    await new Promise((r) => setTimeout(r, 30));
    const callsAfterInit = resolveCalls.length;
    expect(callsAfterInit).toBeGreaterThanOrEqual(1);

    // tools/list returns tools authorized by resolved roles (and hides super-admin tool)
    const beforeList = resolveCalls.length;
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual([
      'ops.adminReport',
      'ops.crossTenantPing',
    ]);
    // Single resolveDependencies call for the stateless tools/list HTTP request
    expect(resolveCalls.length - beforeList).toBe(1);

    // tools/call executes with the resolved auth context in one resolveDependencies call
    const beforeCall = resolveCalls.length;
    const result = await client.callTool({ name: 'ops.adminReport', arguments: {} });
    expect(result.isError).not.toBe(true);
    const payload = JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? '');
    expect(payload).toEqual({
      userId: 'u-admin',
      tenantId: 'tenant-alpha',
      roles: ['tenant-admin'],
    });
    expect(resolveCalls.length - beforeCall).toBe(1);
    expect(resolveCalls[resolveCalls.length - 1]).toEqual({ bypassTenantScope: false });

    // tenantScoped: false tool passes bypassTenantScope: true in one call
    const beforeCross = resolveCalls.length;
    const crossResult = await client.callTool({ name: 'ops.crossTenantPing', arguments: {} });
    expect(crossResult.isError).not.toBe(true);
    expect(resolveCalls.length - beforeCross).toBe(1);
    expect(resolveCalls[resolveCalls.length - 1]).toEqual({ bypassTenantScope: true });

    // GET /mcp/discovery also uses resolved roles
    const discRes = await fetch(`${url}/mcp/discovery`, {
      headers: { authorization: 'Bearer admin-jwt' },
    });
    expect(discRes.status).toBe(200);
    const discBody = (await discRes.json()) as { manifest: { tools: Array<{ name: string }> } };
    expect(discBody.manifest.tools.map((t) => t.name).sort()).toEqual([
      'ops.adminReport',
      'ops.crossTenantPing',
    ]);

    // Even while the client stays connected (any open GET /mcp SSE stream), zero leases remain pinned
    await new Promise((r) => setTimeout(r, 20));
    expect(released).toBe(resolveCalls.length);
  });

  it('maps PlumbusError from resolveDependencies to HTTP status and sanitizes unknown errors', async () => {
    let mode: 'revoked' | 'boom' = 'revoked';
    const config: McpServerConfig = {
      registry: makeRegistry(),
      db: {} as McpServerConfig['db'],
      authAdapter: {
        authenticate: async (header) =>
          header === 'Bearer tok'
            ? { userId: 'u-1', roles: [], scopes: [], provider: 'mcp' }
            : null,
      },
      createDependencies: buildDeps,
      resolveDependencies: async () => {
        if (mode === 'revoked') {
          throw new PlumbusError('forbidden', 'this session is not usable', {
            reason: 'session-revoked',
          });
        }
        throw new Error('secret database password leaked');
      },
    };

    const { url } = await startServer(config, { stateless: true, requireDiscoveryAuth: true });

    // POST /mcp returns 403 for PlumbusError('forbidden')
    const mcpRes = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer tok',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(mcpRes.status).toBe(403);
    const mcpBody = (await mcpRes.json()) as { error: { code: string; metadata?: unknown } };
    expect(mcpBody.error.code).toBe('forbidden');

    // GET /mcp/discovery also returns 403
    const discRes = await fetch(`${url}/mcp/discovery`, {
      headers: { authorization: 'Bearer tok' },
    });
    expect(discRes.status).toBe(403);

    // Unknown error returns 500 without leaking raw message
    mode = 'boom';
    const errRes = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer tok',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(errRes.status).toBe(500);
    const errText = await errRes.text();
    expect(errText).not.toContain('secret database password');
  });

  it('immediately refuses a stateful session when resolveDependencies rejects a later request', async () => {
    let sessionLive = true;
    const config: McpServerConfig = {
      registry: makeRegistry(),
      db: {} as McpServerConfig['db'],
      authAdapter: {
        authenticate: async (header) =>
          header === 'Bearer live-tok'
            ? { userId: 'u-admin', roles: [], scopes: [], provider: 'mcp' }
            : null,
      },
      createDependencies: buildDeps,
      resolveDependencies: async (auth) => {
        if (!sessionLive) {
          throw new PlumbusError('forbidden', 'session revoked', { reason: 'session-revoked' });
        }
        return {
          dependencies: buildDeps({ ...auth, tenantId: 't-1', roles: ['tenant-admin'] }),
          db: config.db,
        };
      },
    };

    const { url } = await startServer(config, { stateless: false });
    const client = await connectHttpClient(url, 'live-tok');

    const ok = await client.callTool({ name: 'ops.adminReport', arguments: {} });
    expect(ok.isError).not.toBe(true);

    // Revoke session: next request on the established stateful session fails closed
    sessionLive = false;
    await expect(client.callTool({ name: 'ops.adminReport', arguments: {} })).rejects.toThrow();
  });

  it('works in-memory via createMcpServer and always releases even on not_found', async () => {
    const release = vi.fn();
    const config: McpServerConfig = {
      registry: makeRegistry(),
      db: {} as McpServerConfig['db'],
      authAdapter: {
        authenticate: async () => ({ userId: 'u-1', roles: [], scopes: [], provider: 'mcp' }),
      },
      createDependencies: buildDeps,
      resolveDependencies: async (auth) => ({
        dependencies: buildDeps({ ...auth, tenantId: 't-1', roles: ['tenant-admin'] }),
        db: config.db,
        release,
      }),
    };

    const server = createMcpServer(config);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'mem-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual([
      'ops.adminReport',
      'ops.crossTenantPing',
    ]);

    // Hidden tool resolves, denies as not_found, and still releases
    const denied = await client.callTool({ name: 'ops.secretTool', arguments: {} });
    expect(denied.isError).toBe(true);
    expect(JSON.parse((denied.content as Array<{ text: string }>)[0]?.text ?? '')).toMatchObject({
      code: 'not_found',
    });

    // Allowed tool succeeds and releases
    const ok = await client.callTool({ name: 'ops.adminReport', arguments: {} });
    expect(ok.isError).not.toBe(true);
    expect(release).toHaveBeenCalledTimes(3);
  });

  it('resolves fresh dependencies for each tool call in a JSON-RPC batch and releases all', async () => {
    let resolvedCount = 0;
    let releasedCount = 0;
    const config: McpServerConfig = {
      registry: makeRegistry(),
      db: {} as McpServerConfig['db'],
      authAdapter: {
        authenticate: async (header) =>
          header === 'Bearer batch-tok'
            ? { userId: 'u-1', roles: [], scopes: [], provider: 'mcp' }
            : null,
      },
      createDependencies: buildDeps,
      resolveDependencies: async (auth) => {
        resolvedCount += 1;
        return {
          dependencies: buildDeps({ ...auth, tenantId: 't-1', roles: ['tenant-admin'] }),
          db: config.db,
          release: () => {
            releasedCount += 1;
          },
        };
      },
    };

    const { url } = await startServer(config, { stateless: true });
    const res = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer batch-tok',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify([
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'ops.adminReport', arguments: {} },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'ops.adminReport', arguments: {} },
        },
      ]),
    });
    expect(res.status).toBe(200);
    await res.text();
    await new Promise((r) => setTimeout(r, 20));
    expect(resolvedCount).toBe(2);
    expect(releasedCount).toBe(2);
  });
});

describe('registerMcpOnFastify header flushing before reply.hijack()', () => {
  it.each([
    { label: 'stateless', stateless: true },
    { label: 'stateful', stateless: false },
  ])('preserves onRequest and preHandler reply headers and fires onResponse ($label)', async ({
    stateless,
  }) => {
    const onResponsePaths: string[] = [];
    const config: McpServerConfig = {
      registry: makeRegistry(),
      db: {} as McpServerConfig['db'],
      authAdapter: {
        authenticate: async (header) =>
          header === 'Bearer hdr-tok'
            ? {
                userId: 'u-1',
                tenantId: 't-1',
                roles: ['tenant-admin'],
                scopes: [],
                provider: 'mcp',
              }
            : null,
      },
      createDependencies: buildDeps,
    };

    const { url } = await startServer(config, { stateless }, (app) => {
      app.addHook('onRequest', async (_request, reply) => {
        reply.header('x-correlation-id', 'corr-123');
        reply.header('traceparent', '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01');
      });
      app.addHook('preHandler', async (_request, reply) => {
        reply.header('x-content-type-options', 'nosniff');
        reply.header('x-frame-options', 'DENY');
        reply.header('content-security-policy', "frame-ancestors 'none'");
      });
      app.addHook('onResponse', async (request) => {
        onResponsePaths.push(request.url);
      });
    });

    const initRes = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer hdr-tok',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'hdr-test', version: '1.0.0' },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get('x-correlation-id')).toBe('corr-123');
    expect(initRes.headers.get('traceparent')).toBe(
      '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    );
    expect(initRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(initRes.headers.get('x-frame-options')).toBe('DENY');
    expect(initRes.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    const sessionId = initRes.headers.get('mcp-session-id');
    await initRes.text();

    // Follow-up request (uses session hijack branch when stateful)
    const listRes = await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer hdr-tok',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('x-correlation-id')).toBe('corr-123');
    expect(listRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(listRes.headers.get('x-frame-options')).toBe('DENY');
    expect(listRes.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    await listRes.text();

    await new Promise((r) => setTimeout(r, 20));
    expect(onResponsePaths).toEqual(['/mcp', '/mcp']);
  });

  it('rejects GET and DELETE with 405 Allow: POST in stateless mode before resolveDependencies', async () => {
    let resolvedCalls = 0;
    const config: McpServerConfig = {
      registry: makeRegistry(),
      db: {} as McpServerConfig['db'],
      authAdapter: {
        authenticate: async (header) =>
          header === 'Bearer tok'
            ? { userId: 'u-1', roles: ['tenant-admin'], scopes: [], provider: 'mcp' }
            : null,
      },
      createDependencies: buildDeps,
      resolveDependencies: async (auth) => {
        resolvedCalls += 1;
        return { dependencies: buildDeps({ ...auth, tenantId: 't-1' }), db: config.db };
      },
    };
    const { url } = await startServer(config, { stateless: true });

    // Unauthenticated GET still returns 401
    const unauthGet = await fetch(`${url}/mcp`, { method: 'GET' });
    expect(unauthGet.status).toBe(401);

    // Authenticated GET and DELETE return 405 Allow: POST without calling resolveDependencies
    const getRes = await fetch(`${url}/mcp`, {
      method: 'GET',
      headers: { authorization: 'Bearer tok', accept: 'text/event-stream' },
    });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');

    const delRes = await fetch(`${url}/mcp`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer tok' },
    });
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get('allow')).toBe('POST');
    expect(resolvedCalls).toBe(0);
  });

  it('awaits onMcpToolCall with sessionId before releasing resolved dependencies', async () => {
    const events: string[] = [];
    let observedSessionId: string | undefined;
    const config: McpServerConfig = {
      registry: makeRegistry(),
      db: {} as McpServerConfig['db'],
      authAdapter: {
        authenticate: async (header) =>
          header === 'Bearer audit-tok'
            ? {
                userId: 'u-admin',
                sessionId: 'sess-42',
                roles: ['tenant-admin'],
                scopes: [],
                provider: 'mcp',
              }
            : null,
      },
      createDependencies: buildDeps,
      resolveDependencies: async (auth) => ({
        dependencies: buildDeps({ ...auth, tenantId: 't-1', roles: ['tenant-admin'] }),
        db: config.db,
        release: () => {
          events.push('release');
        },
      }),
      onMcpToolCall: async (info) => {
        await new Promise((r) => setTimeout(r, 15));
        observedSessionId = info.sessionId;
        events.push(`hook:${info.capabilityName}`);
      },
    };

    const { url } = await startServer(config, { stateless: true });
    const client = await connectHttpClient(url, 'audit-tok');
    const result = await client.callTool({ name: 'ops.adminReport', arguments: {} });
    expect(result.isError).not.toBe(true);
    await client.close();

    expect(observedSessionId).toBe('sess-42');
    const hookIndex = events.indexOf('hook:ops.adminReport');
    const lastReleaseIndex = events.lastIndexOf('release');
    expect(hookIndex).toBeGreaterThanOrEqual(0);
    expect(hookIndex).toBeLessThan(lastReleaseIndex);
  });
});
