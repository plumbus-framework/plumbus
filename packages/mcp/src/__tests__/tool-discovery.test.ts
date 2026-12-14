import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  type AuthAdapter,
  type AuthContext,
  type CapabilityContract,
  CapabilityRegistry,
  type ContextDependencies,
  defineCapability,
} from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpAuthAdapter } from '../auth/mcp-auth-adapter.js';
import { createMcpServer } from '../server.js';
import { mcpTaskEntity } from '../tasks/mcp-task-entity.js';
import { type RegisterMcpOnFastifyOptions, registerMcpOnFastify } from '../transports/http.js';
import type { McpServerConfig } from '../types.js';

const effects = { data: [], events: [], external: [], ai: false };

const ping = defineCapability({
  name: 'ping',
  domain: 'ops',
  description: 'Public ping',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { public: true },
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  effects,
  handler: async () => ({ ok: true }),
});

const purge = defineCapability({
  name: 'purge',
  domain: 'ops',
  description: 'Admin-only purge',
  kind: 'action',
  exposeAs: ['mcp'],
  access: { roles: ['admin'], tenantScoped: false },
  input: z.object({}),
  output: z.object({ purged: z.boolean() }),
  effects,
  handler: async () => ({ purged: true }),
});

const tenantReport = defineCapability({
  name: 'tenantReport',
  domain: 'ops',
  description: 'Tenant-scoped report',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { roles: ['user'], tenantScoped: true },
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  effects,
  handler: async () => ({ ok: true }),
});

const globalReport = defineCapability({
  name: 'globalReport',
  domain: 'ops',
  description: 'Cross-tenant report',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { roles: ['user'], tenantScoped: false },
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  effects,
  handler: async () => ({ ok: true }),
});

const exportJob = defineCapability({
  name: 'exportJob',
  domain: 'ops',
  description: 'Background export',
  kind: 'job',
  exposeAs: ['mcp'],
  access: { roles: ['user'], tenantScoped: false },
  input: z.object({}),
  output: z.object({ done: z.boolean() }),
  effects,
  handler: async () => ({ done: true }),
});

const handlerRuns = vi.fn();
/** defineCapability refuses MCP-exposed event handlers; a hand-built contract can still be registered. */
const onRefund = {
  ...(ping as unknown as CapabilityContract),
  name: 'onRefund',
  kind: 'eventHandler',
  handler: async () => {
    handlerRuns();
    return { ok: true };
  },
} as CapabilityContract;

const ALL = [ping, purge, tenantReport, globalReport, exportJob].map(
  (cap) => cap as unknown as CapabilityContract,
);

/** Mutable principal table so a test can revoke a role between list and call. */
function principals(): Record<string, AuthContext> {
  return {
    'Bearer admin': {
      userId: 'ada',
      tenantId: 't1',
      roles: ['admin', 'user'],
      scopes: [],
      provider: 'jwt',
    },
    'Bearer user': { userId: 'bob', tenantId: 't1', roles: ['user'], scopes: [], provider: 'jwt' },
    'Bearer no-tenant': { userId: 'cy', roles: ['user'], scopes: [], provider: 'jwt' },
  };
}

function buildConfig(
  table: Record<string, AuthContext>,
  extra: Partial<McpServerConfig> = {},
): McpServerConfig {
  const registry = new CapabilityRegistry();
  registry.registerAll([...ALL, onRefund]);
  const shared = createTestContext({ entities: [mcpTaskEntity] });
  return {
    registry,
    db: {} as McpServerConfig['db'],
    authAdapter: {
      authenticate: async (header) => (header !== undefined && table[header]) || null,
    },
    createDependencies: (auth): ContextDependencies => ({
      auth,
      data: shared.data,
      events: shared.events,
      flows: shared.flows,
      audit: shared.audit,
      logger: shared.logger,
      time: shared.time,
      config: shared.config,
      translations: shared.translations,
      ai: shared.ai,
    }),
    ...extra,
  };
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function startHttp(
  config: McpServerConfig,
  options: RegisterMcpOnFastifyOptions = {},
): Promise<URL> {
  app = Fastify();
  await registerMcpOnFastify(app, config, options);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  return new URL(`http://127.0.0.1:${address.port}/mcp`);
}

async function httpClient(url: URL, token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: token } },
  });
  const client = new Client({ name: 'discovery-test', version: '0.0.0' });
  await client.connect(transport);
  return client;
}

async function toolNames(client: Client): Promise<string[]> {
  const { tools } = await client.listTools();
  return tools.map((t) => t.name).sort();
}

function errorCode(result: unknown): string | undefined {
  const { content, isError } = result as { content: Array<{ text: string }>; isError?: boolean };
  if (!isError) return undefined;
  return (JSON.parse(content[0]?.text ?? '{}') as { code?: string }).code;
}

describe('tools/list is filtered per caller (Streamable HTTP)', () => {
  it('shows two principals different tool lists', async () => {
    const url = await startHttp(buildConfig(principals()));
    const admin = await httpClient(url, 'Bearer admin');
    const user = await httpClient(url, 'Bearer user');
    expect(await toolNames(admin)).toEqual([
      'ops.exportJob',
      'ops.globalReport',
      'ops.ping',
      'ops.purge',
      'ops.tenantReport',
    ]);
    expect(await toolNames(user)).toEqual([
      'ops.exportJob',
      'ops.globalReport',
      'ops.ping',
      'ops.tenantReport',
    ]);
    await admin.close();
    await user.close();
  });

  it('hides a tenant-scoped tool from a caller without a tenant, but keeps tenantScoped: false tools', async () => {
    const url = await startHttp(buildConfig(principals()));
    const client = await httpClient(url, 'Bearer no-tenant');
    const names = await toolNames(client);
    expect(names).not.toContain('ops.tenantReport');
    expect(names).toContain('ops.globalReport');
    await client.close();
  });

  it('refuses a call after the permission was revoked between list and call', async () => {
    const table = principals();
    const url = await startHttp(buildConfig(table));
    const client = await httpClient(url, 'Bearer admin');
    expect(await toolNames(client)).toContain('ops.purge');
    const admin = table['Bearer admin'];
    if (!admin) throw new Error('fixture missing');
    admin.roles = ['user'];
    const result = await client.callTool({ name: 'ops.purge', arguments: {} });
    // Answers like an unknown tool: a revoked caller cannot tell it exists.
    expect(errorCode(result)).toBe('not_found');
    expect(await toolNames(client)).not.toContain('ops.purge');
    await client.close();
  });

  it('neither lists nor calls an event handler', async () => {
    const url = await startHttp(buildConfig(principals()));
    const client = await httpClient(url, 'Bearer admin');
    expect(await toolNames(client)).not.toContain('ops.onRefund');
    const result = await client.callTool({ name: 'ops.onRefund', arguments: {} });
    expect(errorCode(result)).toBe('not_found');
    expect(handlerRuns).not.toHaveBeenCalled();
    await client.close();
  });
});

describe('isToolAvailable', () => {
  it('hides a tool from tools/list and refuses it as not_found on call (inline and task paths)', async () => {
    const seen: Array<{ name: string; userId?: string }> = [];
    const config = buildConfig(principals(), {
      isToolAvailable: async (cap, auth) => {
        seen.push({ name: cap.name, userId: auth.userId });
        return cap.name !== 'globalReport' && cap.name !== 'exportJob';
      },
    });
    const url = await startHttp(config);
    const client = await httpClient(url, 'Bearer user');
    const names = await toolNames(client);
    expect(names).not.toContain('ops.globalReport');
    expect(names).not.toContain('ops.exportJob');
    expect(names).toContain('ops.ping');

    expect(errorCode(await client.callTool({ name: 'ops.globalReport', arguments: {} }))).toBe(
      'not_found',
    );
    const task = await client.callTool({
      name: 'ops.exportJob',
      arguments: {},
      _meta: { taskMetadata: {} },
    } as never);
    expect(errorCode(task)).toBe('not_found');
    expect(errorCode(await client.callTool({ name: 'ops.ping', arguments: {} }))).toBeUndefined();
    expect(seen.some((s) => s.userId === 'bob')).toBe(true);
    await client.close();
  });

  it('treats a throwing hook as unavailable', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const config = buildConfig(principals(), {
      isToolAvailable: (cap) => {
        if (cap.name === 'ping') throw new Error('health check down');
        return true;
      },
    });
    const url = await startHttp(config);
    const client = await httpClient(url, 'Bearer user');
    expect(await toolNames(client)).not.toContain('ops.ping');
    expect(errorCode(await client.callTool({ name: 'ops.ping', arguments: {} }))).toBe('not_found');
    await client.close();
  });
});

describe('discovery route', () => {
  it('filters the manifest by a valid bearer token', async () => {
    await startHttp(buildConfig(principals()));
    const res = await app?.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer user' },
    });
    const names = (res?.json() as { manifest: { tools: Array<{ name: string }> } }).manifest.tools
      .map((t) => t.name)
      .sort();
    expect(names).toEqual(['ops.exportJob', 'ops.globalReport', 'ops.ping', 'ops.tenantReport']);
  });

  it('applies isToolAvailable to an authenticated discovery request', async () => {
    await startHttp(buildConfig(principals(), { isToolAvailable: (cap) => cap.name !== 'ping' }));
    const res = await app?.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer user' },
    });
    const names = (
      res?.json() as { manifest: { tools: Array<{ name: string }> } }
    ).manifest.tools.map((t) => t.name);
    expect(names).not.toContain('ops.ping');
  });

  it('returns the full list without a token and warns once in production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await startHttp(buildConfig(principals()));
    for (const headers of [{}, { authorization: 'Bearer unknown' }]) {
      const res = await app?.inject({ method: 'GET', url: '/mcp/discovery', headers });
      expect(res?.statusCode).toBe(200);
      const body = res?.json() as {
        manifest: { tools: Array<{ name: string }> };
        auth: Record<string, string>;
      };
      expect(body.manifest.tools).toHaveLength(5);
      expect(body.auth).toEqual({ tokenHeader: 'Authorization', tokenScheme: 'Bearer' });
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not warn outside production', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await startHttp(buildConfig(principals()));
    await app?.inject({ method: 'GET', url: '/mcp/discovery' });
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers 401, not 500, when the auth adapter throws', async () => {
    const throwing: AuthAdapter = {
      authenticate: async () => {
        throw new Error('identity provider unreachable');
      },
    };
    for (const requireDiscoveryAuth of [true, false]) {
      await app?.close();
      await startHttp(buildConfig(principals(), { authAdapter: throwing }), {
        requireDiscoveryAuth,
      });
      const res = await app?.inject({
        method: 'GET',
        url: '/mcp/discovery',
        headers: { authorization: 'Bearer anything' },
      });
      expect(res?.statusCode).toBe(401);
      expect(res?.json()).toEqual({ error: 'unauthorized' });
    }
  });

  it('lists only the tools an anonymous caller may invoke with filterAnonymousDiscovery', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await startHttp(buildConfig(principals()), { filterAnonymousDiscovery: true });
    for (const headers of [{}, { authorization: 'Bearer unknown' }]) {
      const res = await app?.inject({ method: 'GET', url: '/mcp/discovery', headers });
      expect(res?.statusCode).toBe(200);
      const names = (
        res?.json() as { manifest: { tools: Array<{ name: string }> } }
      ).manifest.tools.map((t) => t.name);
      expect(names).toEqual(['ops.ping']);
    }
    // An authenticated caller still sees its own list; no legacy full-list warning.
    const res = await app?.inject({
      method: 'GET',
      url: '/mcp/discovery',
      headers: { authorization: 'Bearer admin' },
    });
    expect(
      (res?.json() as { manifest: { tools: unknown[] } }).manifest.tools.length,
    ).toBeGreaterThan(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('applies isToolAvailable to filtered anonymous discovery', async () => {
    await startHttp(buildConfig(principals(), { isToolAvailable: (cap) => cap.name !== 'ping' }), {
      filterAnonymousDiscovery: true,
    });
    const res = await app?.inject({ method: 'GET', url: '/mcp/discovery' });
    expect((res?.json() as { manifest: { tools: unknown[] } }).manifest.tools).toEqual([]);
  });

  it('reads filterAnonymousDiscovery from PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY', async () => {
    vi.stubEnv('PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY', 'true');
    await startHttp(buildConfig(principals()));
    const res = await app?.inject({ method: 'GET', url: '/mcp/discovery' });
    expect((res?.json() as { manifest: { tools: unknown[] } }).manifest.tools).toHaveLength(1);
    await app?.close();
    // An explicit option wins over the environment.
    await startHttp(buildConfig(principals()), { filterAnonymousDiscovery: false });
    const full = await app?.inject({ method: 'GET', url: '/mcp/discovery' });
    expect((full?.json() as { manifest: { tools: unknown[] } }).manifest.tools).toHaveLength(5);
  });

  it('rejects an invalid PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY value', async () => {
    vi.stubEnv('PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY', 'yes');
    await expect(startHttp(buildConfig(principals()))).rejects.toThrow(
      'Invalid MCP HTTP environment variables',
    );
  });

  describe('startup warning on a non-loopback listen address', () => {
    async function listenOn(host: string, options: RegisterMcpOnFastifyOptions = {}) {
      app = Fastify();
      await registerMcpOnFastify(app, buildConfig(principals()), options);
      await app.listen({ host, port: 0 });
    }
    const discoveryWarnings = (warn: { mock: { calls: unknown[][] } }) =>
      warn.mock.calls.filter((c) => String(c[0]).includes('non-loopback address'));

    it('warns once, naming filterAnonymousDiscovery, when anonymous discovery lists everything', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await listenOn('0.0.0.0');
      const warnings = discoveryWarnings(warn);
      expect(warnings).toHaveLength(1);
      expect(String(warnings[0]?.[0])).toContain('filterAnonymousDiscovery: true');
    });

    it('does not warn on loopback, or when discovery is filtered or authenticated', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      await listenOn('127.0.0.1');
      for (const options of [
        { filterAnonymousDiscovery: true },
        { requireDiscoveryAuth: true },
      ] satisfies RegisterMcpOnFastifyOptions[]) {
        await app?.close();
        await listenOn('0.0.0.0', options);
      }
      expect(discoveryWarnings(warn)).toHaveLength(0);
    });
  });

  it('still refuses missing and invalid tokens when requireDiscoveryAuth is set', async () => {
    await startHttp(buildConfig(principals()), { requireDiscoveryAuth: true });
    for (const headers of [{}, { authorization: 'Bearer unknown' }]) {
      const res = await app?.inject({ method: 'GET', url: '/mcp/discovery', headers });
      expect(res?.statusCode).toBe(401);
    }
  });
});

/** Minimal newline-delimited JSON-RPC client transport over in-process streams. */
class StreamClientTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private readonly buffer = new ReadBuffer();

  constructor(
    private readonly toServer: PassThrough,
    private readonly fromServer: PassThrough,
  ) {}

  async start(): Promise<void> {
    this.fromServer.on('data', (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (let message = this.buffer.readMessage(); message; message = this.buffer.readMessage()) {
        this.onmessage?.(message);
      }
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    this.toServer.write(serializeMessage(message));
  }

  async close(): Promise<void> {
    this.onclose?.();
  }
}

describe('stdio transport', () => {
  it('filters tools/list by the identity resolved from the env token', async () => {
    const config = buildConfig(principals(), {
      authAdapter: createMcpAuthAdapter({
        agents: {
          'agent-key': { serviceAccountId: 'report-bot', scopes: [], tenantId: 't1' },
        },
        envToken: 'agent-key',
      }),
    });
    const listFor = async (cfg: McpServerConfig): Promise<string[]> => {
      const toServer = new PassThrough();
      const fromServer = new PassThrough();
      const server = createMcpServer(cfg);
      await server.connect(new StdioServerTransport(toServer, fromServer));
      const client = new Client({ name: 'stdio-test', version: '0.0.0' });
      await client.connect(new StreamClientTransport(toServer, fromServer));
      try {
        return await toolNames(client);
      } finally {
        await client.close();
        await server.close();
      }
    };

    // The agent has no roles: only the public tool passes its policy.
    expect(await listFor(config)).toEqual(['ops.ping']);

    const withServiceAccount = buildConfig(principals(), {
      authAdapter: config.authAdapter,
    });
    const purgeCap = withServiceAccount.registry.get('ops.purge');
    if (!purgeCap) throw new Error('fixture missing');
    withServiceAccount.registry = new CapabilityRegistry();
    withServiceAccount.registry.registerAll([
      ping as unknown as CapabilityContract,
      { ...purgeCap, access: { serviceAccounts: ['report-bot'] } } as CapabilityContract,
    ]);
    expect(await listFor(withServiceAccount)).toEqual(['ops.ping', 'ops.purge']);
  });
});
