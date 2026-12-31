import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  type AuthContext,
  buildIdempotencyStoreKey,
  type CapabilityContract,
  CapabilityRegistry,
  type ContextDependencies,
  createInMemoryIdempotencyStore,
  defineCapability,
  type IdempotencyStore,
  McpToolNameConflictError,
} from '@plumbus/core';
import { createTestContext, mockAudit } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpAuthAdapter } from '../auth/mcp-auth-adapter.js';
import { createMcpServer } from '../server.js';
import { mcpTaskEntity } from '../tasks/mcp-task-entity.js';
import { createTestMcpServer } from '../testing/create-test-mcp-server.js';
import { type RegisterMcpOnFastifyOptions, registerMcpOnFastify } from '../transports/http.js';
import { missingScopeRequirement, resolveMcpOAuth } from '../transports/oauth.js';
import { startStdioServer } from '../transports/stdio.js';
import type { McpServerConfig, McpToolCallInfo } from '../types.js';

const effects = { data: [], events: [], external: [], ai: false };

const charges: number[] = [];
const aborts: string[] = [];

const charge = defineCapability({
  name: 'charge',
  domain: 'billing',
  description: 'Charge a card',
  kind: 'action',
  exposeAs: ['mcp'],
  access: { roles: ['user'], tenantScoped: false },
  mcp: {
    name: 'charge_card',
    title: 'Charge a card',
    annotations: { idempotentHint: true, destructiveHint: true, openWorldHint: true },
  },
  idempotency: { mode: 'optional' },
  input: z
    .object({
      amount: z.number().int().positive(),
      items: z.array(z.number()).optional(),
      card: z.object({ last4: z.string().length(4) }).optional(),
    })
    .strict(),
  output: z.object({ chargeId: z.string() }),
  effects,
  handler: async (_ctx, input) => {
    charges.push(input.amount);
    return { chargeId: `ch_${charges.length}` };
  },
});

const slow = defineCapability({
  name: 'slowWait',
  domain: 'ops',
  description: 'Waits until cancelled',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { roles: ['user'], tenantScoped: false },
  mcp: { name: 'slow_wait', title: 'Slow wait' },
  input: z.object({}),
  output: z.object({ done: z.boolean() }),
  effects,
  handler: async (ctx) => {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000);
      ctx.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          aborts.push('slowWait');
          resolve();
        },
        { once: true },
      );
    });
    return { done: true };
  },
});

const purge = defineCapability({
  name: 'purge',
  domain: 'ops',
  description: 'Admin-only purge',
  kind: 'action',
  exposeAs: ['mcp'],
  access: { roles: ['admin'], tenantScoped: false, scopes: ['ops:purge'] },
  mcp: { name: 'purge_all' },
  input: z.object({}),
  output: z.object({ purged: z.boolean() }),
  effects,
  handler: async () => ({ purged: true }),
});

const exportJob = defineCapability({
  name: 'exportReport',
  domain: 'ops',
  description: 'Background export',
  kind: 'job',
  exposeAs: ['mcp'],
  access: { roles: ['user'], tenantScoped: false },
  mcp: { name: 'export_report' },
  input: z.object({ format: z.enum(['csv', 'pdf']) }),
  output: z.object({ done: z.boolean() }),
  effects,
  handler: async () => ({ done: true }),
});

/** A handler-raised validation error carrying its own (internal) issues. */
const internalCheck = defineCapability({
  name: 'internalCheck',
  domain: 'ops',
  description: 'Raises a validation error from inside the handler',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { roles: ['user'], tenantScoped: false },
  mcp: { name: 'internal_check' },
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  effects,
  handler: async (ctx) => {
    throw ctx.errors.validation('Upstream payload rejected', {
      issues: [{ path: ['vendorSecretField'], code: 'custom', message: 'db=prod-7' }],
    });
  },
});

const ALL = [charge, slow, purge, exportJob, internalCheck].map(
  (cap) => cap as unknown as CapabilityContract,
);

const PRINCIPALS: Record<string, AuthContext> = {
  'Bearer alice': { userId: 'alice', tenantId: 't1', roles: ['user'], scopes: [], provider: 'jwt' },
  'Bearer root': {
    userId: 'root',
    tenantId: 't1',
    roles: ['admin', 'user'],
    scopes: ['ops:purge'],
    provider: 'jwt',
  },
  'Bearer guest': { userId: 'gus', tenantId: 't1', roles: ['guest'], scopes: [], provider: 'jwt' },
};

function buildConfig(
  extra: Partial<McpServerConfig> = {},
  caps: CapabilityContract[] = ALL,
): McpServerConfig & { audit: ReturnType<typeof mockAudit> } {
  const registry = new CapabilityRegistry();
  registry.registerAll(caps);
  const shared = createTestContext({ entities: [mcpTaskEntity] });
  const audit = mockAudit();
  return {
    registry,
    db: {} as McpServerConfig['db'],
    authAdapter: { authenticate: async (header) => (header && PRINCIPALS[header]) || null },
    createDependencies: (auth): ContextDependencies => ({
      auth,
      data: shared.data,
      events: shared.events,
      flows: shared.flows,
      audit,
      logger: shared.logger,
      time: shared.time,
      config: shared.config,
      translations: shared.translations,
      ai: shared.ai,
    }),
    audit,
    ...extra,
  };
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  charges.length = 0;
  aborts.length = 0;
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
  const client = new Client({ name: 'customization-test', version: '0.0.0' });
  await client.connect(transport);
  return client;
}

function body(result: unknown): Record<string, any> {
  const { content } = result as { content: Array<{ text: string }> };
  return JSON.parse(content[0]?.text ?? '{}') as Record<string, any>;
}

function text(result: unknown): string {
  const { content } = result as { content: Array<{ text: string }> };
  return content[0]?.text ?? '';
}

const IDENTITY: NonNullable<McpServerConfig['server']> = {
  name: 'acme-mcp',
  version: '2.1.0',
  title: 'Acme Billing',
  websiteUrl: 'https://acme.example/mcp',
  icons: [{ src: 'https://acme.example/icon.png', mimeType: 'image/png', sizes: ['48x48'] }],
  instructions: (auth) => `Tools for ${auth.userId ?? 'anonymous'}.`,
};

describe('server identity over Streamable HTTP', () => {
  for (const stateless of [true, false]) {
    it(`initialize returns the configured identity and per-caller instructions (stateless: ${stateless})`, async () => {
      const url = await startHttp(buildConfig({ server: IDENTITY }), { stateless });
      const alice = await httpClient(url, 'Bearer alice');
      const root = await httpClient(url, 'Bearer root');
      expect(alice.getServerVersion()).toEqual({
        name: 'acme-mcp',
        version: '2.1.0',
        title: 'Acme Billing',
        websiteUrl: 'https://acme.example/mcp',
        icons: [{ src: 'https://acme.example/icon.png', mimeType: 'image/png', sizes: ['48x48'] }],
      });
      expect(alice.getInstructions()).toBe('Tools for alice.');
      expect(root.getInstructions()).toBe('Tools for root.');
      await alice.close();
      await root.close();
    });
  }

  it('a throwing instructions hook does not break initialize', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const stateless of [true, false]) {
      await app?.close();
      const url = await startHttp(
        buildConfig({
          server: {
            name: 'acme-mcp',
            instructions: () => {
              throw new Error('instructions store down');
            },
          },
        }),
        { stateless },
      );
      const client = await httpClient(url, 'Bearer alice');
      expect(client.getServerVersion()?.name).toBe('acme-mcp');
      expect(client.getInstructions()).toBeUndefined();
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      await client.close();
    }
    expect(error).toHaveBeenCalledWith(expect.stringContaining('server.instructions threw'));
  });

  it('sends static string instructions and defaults name/version without config', async () => {
    const url = await startHttp(buildConfig({ server: { instructions: 'Use charge_card.' } }));
    const client = await httpClient(url, 'Bearer alice');
    expect(client.getInstructions()).toBe('Use charge_card.');
    expect(client.getServerVersion()?.name).toBe('plumbus-mcp');
    await client.close();
  });

  it('createMcpServer options name/version win over config.server', async () => {
    const server = createMcpServer(buildConfig({ server: IDENTITY }), {
      name: 'legacy-name',
      version: '9.9.9',
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'c', version: '0' });
    await client.connect(clientTransport);
    expect(client.getServerVersion()).toMatchObject({
      name: 'legacy-name',
      version: '9.9.9',
      title: 'Acme Billing',
    });
    // A per-caller function is not resolved by the synchronous factory.
    expect(client.getInstructions()).toBeUndefined();
    await client.close();
    await server.close();
  });

  it('refuses an invalid identity with a structured validation error', async () => {
    expect(() =>
      createMcpServer(buildConfig({ server: { websiteUrl: 'javascript:alert(1)' } })),
    ).toThrow(expect.objectContaining({ code: 'validation' }));
    expect(() =>
      createMcpServer(buildConfig({ server: { icons: [{ src: '' }] } as never })),
    ).toThrow(expect.objectContaining({ code: 'validation' }));
    app = Fastify();
    await expect(
      registerMcpOnFastify(app, buildConfig({ server: { name: '' } })),
    ).rejects.toMatchObject({ code: 'validation' });
  });

  it('createTestMcpServer sends the identity with instructions for its principal', async () => {
    const test = await createTestMcpServer({
      capabilities: ALL,
      auth: { userId: 'tess', roles: ['user'] },
      server: IDENTITY,
    });
    expect(test.client.getServerVersion()?.title).toBe('Acme Billing');
    expect(test.client.getInstructions()).toBe('Tools for tess.');
    await test.close();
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

describe('server identity over stdio', () => {
  it('startStdioServer({ config }) sends the identity and instructions for the env-token principal', async () => {
    const config = buildConfig({
      server: IDENTITY,
      authAdapter: createMcpAuthAdapter({
        agents: { 'agent-key': { serviceAccountId: 'report-bot', scopes: [], tenantId: 't1' } },
        envToken: 'agent-key',
      }),
    });
    const toServer = new PassThrough();
    const fromServer = new PassThrough();
    const transport = await startStdioServer({ config, stdin: toServer, stdout: fromServer });
    const client = new Client({ name: 'stdio-test', version: '0.0.0' });
    await client.connect(new StreamClientTransport(toServer, fromServer));
    expect(client.getServerVersion()).toMatchObject({
      name: 'acme-mcp',
      version: '2.1.0',
      title: 'Acme Billing',
    });
    expect(client.getInstructions()).toBe('Tools for report-bot.');
    await client.close();
    await transport.close();
  });
});

describe('titled tool with a public name', () => {
  it('tools/list shows the public name, title and merged annotations, never the canonical name', async () => {
    const url = await startHttp(buildConfig());
    const client = await httpClient(url, 'Bearer alice');
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('charge_card');
    expect(names).not.toContain('billing.charge');
    const tool = tools.find((t) => t.name === 'charge_card');
    expect(tool?.title).toBe('Charge a card');
    expect(tool?.annotations).toEqual({
      destructiveHint: true,
      readOnlyHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    await client.close();
  });

  it('still enforces maxToolInputElements when called by its public name', async () => {
    const url = await startHttp(buildConfig({ maxToolInputElements: 10 }));
    const client = await httpClient(url, 'Bearer alice');
    await expect(
      client.callTool({ name: 'charge_card', arguments: { amount: 1, items: Array(20).fill(1) } }),
    ).rejects.toThrow(/maximum of 10 elements/);
    expect(charges).toEqual([]);
    await client.close();
  });

  it('aborts on client cancellation', async () => {
    const url = await startHttp(buildConfig(), { stateless: false });
    const client = await httpClient(url, 'Bearer alice');
    const controller = new AbortController();
    const call = client.callTool({ name: 'slow_wait', arguments: {} }, undefined, {
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(aborts).toEqual(['slowWait']), { timeout: 2_000 });
    await client.close();
  });

  it('aborts on requestTimeoutMs', async () => {
    const url = await startHttp(buildConfig({ requestTimeoutMs: 50 }));
    const client = await httpClient(url, 'Bearer alice');
    const started = Date.now();
    await client.callTool({ name: 'slow_wait', arguments: {} });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(aborts).toEqual(['slowWait']);
    await client.close();
  });

  it('audits and reports onMcpToolCall / onCapabilityError under the canonical name', async () => {
    const calls: McpToolCallInfo[] = [];
    const errors: Array<{ capabilityName: string }> = [];
    const config = buildConfig({
      onMcpToolCall: (info) => {
        calls.push(info);
      },
      onCapabilityError: (info) => {
        errors.push(info);
      },
    });
    const url = await startHttp(config);
    const client = await httpClient(url, 'Bearer alice');
    const ok = await client.callTool({ name: 'charge_card', arguments: { amount: 7 } });
    expect(ok.isError).toBeFalsy();
    await client.callTool({ name: 'charge_card', arguments: { amount: -1 } });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(calls.map((c) => c.capabilityName)).toEqual(['billing.charge', 'billing.charge']);
    expect(errors[0]?.capabilityName).toBe('billing.charge');
    const events = config.audit.records.map((r) => r.eventType);
    expect(events).toEqual(['capability.billing.charge', 'capability.billing.charge']);
    expect(config.audit.records[0]?.metadata).toMatchObject({ capability: 'billing.charge' });
    await client.close();
  });

  it('works with an idempotency key; the store key uses the canonical name', async () => {
    const inner = createInMemoryIdempotencyStore();
    const keys: string[] = [];
    const store: IdempotencyStore = {
      claim: (key, ...rest) => {
        keys.push(key);
        return inner.claim(key, ...rest);
      },
      complete: (key, ...rest) => inner.complete(key, ...rest),
      abort: (key, ...rest) => inner.abort(key, ...rest),
    };
    const url = await startHttp(buildConfig({ idempotencyStore: store }));
    const client = await httpClient(url, 'Bearer alice');
    const call = { name: 'charge_card', arguments: { amount: 3, idempotencyKey: 'op-1' } };
    const first = await client.callTool(call);
    const replay = await client.callTool(call);
    expect(body(replay)).toEqual(body(first));
    expect(charges).toEqual([3]);
    const expected = buildIdempotencyStoreKey(
      'billing.charge',
      { userId: 'alice', tenantId: 't1' },
      'op-1',
    );
    expect(keys).toEqual([expected, expected]);
    await client.close();
  });

  it('still accepts the canonical name for calls', async () => {
    const url = await startHttp(buildConfig());
    const client = await httpClient(url, 'Bearer alice');
    const result = await client.callTool({ name: 'billing.charge', arguments: { amount: 2 } });
    expect(result.isError).toBeFalsy();
    expect(body(result)).toEqual({ chargeId: 'ch_1' });
    await client.close();
  });

  it('a tool the caller cannot see answers exactly like an unknown tool, without validation issues', async () => {
    const url = await startHttp(buildConfig());
    const guest = await httpClient(url, 'Bearer guest');
    const unknown = await guest.callTool({ name: 'no_such_tool', arguments: {} });
    expect(unknown.isError).toBe(true);
    expect(body(unknown)).toEqual({ code: 'not_found', message: 'Tool not found' });
    // Denied by the access policy: public name, canonical name, inline and task paths.
    for (const name of ['charge_card', 'billing.charge', 'purge_all', 'ops.purge']) {
      const result = await guest.callTool({ name, arguments: {} });
      expect(result).toEqual(unknown);
      expect(body(result).issues).toBeUndefined();
    }
    const task = await guest.callTool({
      name: 'export_report',
      arguments: {},
      _meta: { taskMetadata: {} },
    } as never);
    expect(task).toEqual(unknown);
    await guest.close();

    // Hidden by isToolAvailable: same answer for a caller the policy allows.
    await app?.close();
    const hiddenUrl = await startHttp(
      buildConfig({ isToolAvailable: (cap) => cap.name !== 'charge' }),
    );
    const alice = await httpClient(hiddenUrl, 'Bearer alice');
    for (const name of ['charge_card', 'billing.charge']) {
      expect(await alice.callTool({ name, arguments: {} })).toEqual(unknown);
    }
    expect(charges).toEqual([]);
    await alice.close();
  });

  it('applies permission filtering and isToolAvailable to renamed tools', async () => {
    const url = await startHttp(buildConfig());
    const alice = await httpClient(url, 'Bearer alice');
    const root = await httpClient(url, 'Bearer root');
    expect((await alice.listTools()).tools.map((t) => t.name)).not.toContain('purge_all');
    expect((await root.listTools()).tools.map((t) => t.name)).toContain('purge_all');
    expect(body(await alice.callTool({ name: 'purge_all', arguments: {} })).code).toBe('not_found');
    expect(body(await root.callTool({ name: 'purge_all', arguments: {} }))).toEqual({
      purged: true,
    });
    await alice.close();
    await root.close();

    await app?.close();
    const hidden = await startHttp(
      buildConfig({ isToolAvailable: (cap) => cap.name !== 'charge' }),
    );
    const client = await httpClient(hidden, 'Bearer alice');
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('charge_card');
    for (const name of ['charge_card', 'billing.charge']) {
      expect(body(await client.callTool({ name, arguments: { amount: 1 } })).code).toBe(
        'not_found',
      );
    }
    expect(charges).toEqual([]);
    await client.close();
  });

  it('checks OAuth scopes for a tool called by its public name', async () => {
    const config = buildConfig();
    const oauth = resolveMcpOAuth(
      { resource: 'https://mcp.example/mcp', authorizationServers: ['https://as.example'] },
      { ...config.authAdapter, verifiesAudience: 'https://mcp.example/mcp' },
      '/mcp',
    );
    const callBy = (name: string) => ({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: {} },
    });
    // An admin without the scope is asked for it under either name.
    const admin = { ...(PRINCIPALS['Bearer root'] as AuthContext), scopes: [] };
    expect(await missingScopeRequirement(oauth, config, callBy('purge_all'), admin)).toEqual([
      'ops:purge',
    ]);
    expect(await missingScopeRequirement(oauth, config, callBy('ops.purge'), admin)).toEqual([
      'ops:purge',
    ]);
    // alice lacks the admin role: the tool is hidden from her, so its scope is not revealed.
    const alice = PRINCIPALS['Bearer alice'] as AuthContext;
    expect(
      await missingScopeRequirement(oauth, config, callBy('purge_all'), alice),
    ).toBeUndefined();
  });
});

describe('field-level validation errors', () => {
  it('returns issue paths and codes without echoing values or messages (inline path)', async () => {
    const url = await startHttp(buildConfig());
    const client = await httpClient(url, 'Bearer alice');
    const result = await client.callTool({
      name: 'charge_card',
      arguments: { amount: -5, card: { last4: 'secret-value-123' }, extra: 'leak-me' },
    });
    expect(result.isError).toBe(true);
    const payload = body(result);
    expect(payload.code).toBe('validation');
    expect(payload.issues).toEqual(
      expect.arrayContaining([
        { path: ['amount'], code: 'too_small' },
        { path: ['card', 'last4'], code: 'too_big' },
        { path: [], code: 'unrecognized_keys' },
      ]),
    );
    for (const issue of payload.issues as Record<string, unknown>[]) {
      expect(Object.keys(issue).sort()).toEqual(['code', 'path']);
    }
    const raw = text(result);
    expect(raw).not.toContain('secret-value-123');
    expect(raw).not.toContain('leak-me');
    expect(raw).not.toMatch(/stack|received|minimum/i);
    expect(charges).toEqual([]);
    await client.close();
  });

  it('returns issue paths and codes on the task path', async () => {
    const url = await startHttp(buildConfig());
    const client = await httpClient(url, 'Bearer alice');
    const result = await client.callTool({
      name: 'export_report',
      arguments: { format: 'docx' },
      _meta: { taskMetadata: {} },
    } as never);
    const payload = body(result);
    expect(payload.code).toBe('validation');
    expect(payload.issues).toEqual([{ path: ['format'], code: 'invalid_enum_value' }]);
    expect(text(result)).not.toContain('docx');
    await client.close();
  });

  it('does not expose issues from a validation error raised inside the handler', async () => {
    const url = await startHttp(buildConfig());
    const client = await httpClient(url, 'Bearer alice');
    const result = await client.callTool({ name: 'internal_check', arguments: {} });
    const payload = body(result);
    expect(payload.code).toBe('validation');
    expect(payload.issues).toBeUndefined();
    expect(text(result)).not.toContain('vendorSecretField');
    expect(text(result)).not.toContain('prod-7');
    await client.close();
  });
});

describe('public name uniqueness', () => {
  const clash = (name: string, mcpName: string) =>
    defineCapability({
      name,
      domain: 'ops',
      description: 'Clashing tool',
      kind: 'query',
      exposeAs: ['mcp'],
      access: { public: true },
      mcp: { name: mcpName },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      effects,
      handler: async () => ({ ok: true }),
    }) as unknown as CapabilityContract;

  it('fails at startup when a public name equals another tool’s canonical name', async () => {
    const config = buildConfig({}, [...ALL, clash('other', 'billing.charge')]);
    expect(() => createMcpServer(config)).toThrow(McpToolNameConflictError);
    app = Fastify();
    await expect(registerMcpOnFastify(app, config)).rejects.toMatchObject({
      code: 'validation',
      metadata: { reason: 'mcp_tool_name_conflict', toolName: 'billing.charge' },
    });
  });

  it('fails at startup when two tools share a public name', async () => {
    const config = buildConfig({}, [...ALL, clash('other', 'charge_card')]);
    expect(() => createMcpServer(config)).toThrow(/charge_card/);
    await expect(
      createTestMcpServer({ capabilities: [...ALL, clash('other', 'charge_card')] }),
    ).rejects.toBeInstanceOf(McpToolNameConflictError);
  });
});
