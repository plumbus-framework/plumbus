import { request as httpRequest } from 'node:http';
import { networkInterfaces } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  CancelTaskResultSchema,
  GetTaskPayloadResultSchema,
  GetTaskResultSchema,
  ListTasksResultSchema,
  TaskStatusNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  type AuthContext,
  CapabilityRegistry,
  type ContextDependencies,
  createRepository,
  defineCapability,
  generateDrizzleSchema,
} from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getMcpTaskRegistryStats,
  mcpSessionBinding,
  setMcpMaxLiveTasksPerSessionForTests,
} from '../server.js';
import { mcpTaskEntity, mcpTaskEntityWithSessionBinding } from '../tasks/mcp-task-entity.js';
import { configureTaskSessionBindingsForTests } from '../tasks/session-binding.js';
import {
  MAX_SESSION_IDLE_TIMEOUT_MS,
  type RegisterMcpOnFastifyOptions,
  readMcpHttpEnv,
  registerMcpOnFastify,
  resetMcpIdleTimeoutClampWarningForTests,
} from '../transports/http.js';
import type { McpServerConfig } from '../types.js';

const echo = defineCapability({
  name: 'echo',
  domain: 'test',
  description: 'Echo fixture',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { public: true },
  input: z.object({ items: z.array(z.number()).optional(), n: z.number().optional() }),
  output: z.object({ n: z.number() }),
  effects: { data: [], events: [], external: [], ai: false },
  handler: async (_ctx, input) => ({ n: input.n ?? input.items?.length ?? 0 }),
});

const quickJob = defineCapability({
  name: 'quickJob',
  domain: 'test',
  description: 'Job fixture',
  kind: 'job',
  exposeAs: ['mcp'],
  access: { roles: ['user'] },
  input: z.object({}),
  output: z.object({ done: z.boolean() }),
  effects: { data: [], events: [], external: [], ai: false },
  handler: async () => ({ done: true }),
});

/** Opened by tests to let `test.gatedJob` finish. */
const gates: Array<() => void> = [];
function openGates(): void {
  for (const open of gates.splice(0)) open();
}

const gatedJob = defineCapability({
  name: 'gatedJob',
  domain: 'test',
  description: 'Job that runs until the test opens its gate',
  kind: 'job',
  exposeAs: ['mcp'],
  access: { roles: ['user'] },
  input: z.object({}),
  output: z.object({ done: z.boolean() }),
  effects: { data: [], events: [], external: [], ai: false },
  handler: async () => {
    await new Promise<void>((resolve) => gates.push(resolve));
    return { done: true };
  },
});

/** Side effects of `test.charge`, an idempotent action. */
let charges = 0;
const charge = defineCapability({
  name: 'charge',
  domain: 'test',
  description: 'Idempotent charge fixture',
  kind: 'action',
  exposeAs: ['mcp'],
  access: { roles: ['user'] },
  idempotency: { mode: 'required' },
  input: z.object({ amount: z.number() }),
  output: z.object({ chargeId: z.string() }),
  effects: { data: [], events: [], external: [], ai: false },
  handler: async () => {
    charges++;
    return { chargeId: `ch_${charges}` };
  },
});

/**
 * Tokens map to principals: same user+tenant for `a1`/`a2`/`a3`, other users for `b`/`c`;
 * `Bearer u-<name>` is user `<name>` (many distinct principals).
 */
const PRINCIPALS: Record<string, AuthContext> = {
  'Bearer tenantless': { userId: 'alice', roles: ['user'], scopes: [], provider: 'mcp' },
  'Bearer a1': { userId: 'alice', tenantId: 't1', roles: ['user'], scopes: [], provider: 'mcp' },
  'Bearer a2': { userId: 'alice', tenantId: 't1', roles: ['user'], scopes: [], provider: 'mcp' },
  'Bearer a3': { userId: 'alice', tenantId: 't1', roles: ['user'], scopes: [], provider: 'mcp' },
  'Bearer b': { userId: 'bob', tenantId: 't1', roles: ['user'], scopes: [], provider: 'mcp' },
  'Bearer c': { userId: 'carol', tenantId: 't1', roles: ['user'], scopes: [], provider: 'mcp' },
  // An adapter that admits unauthenticated callers as anonymous (no userId).
  'Bearer anon': { roles: [], scopes: [], provider: 'anonymous' },
};

function principalFor(header: string | undefined): AuthContext | null {
  if (!header) return null;
  const known = PRINCIPALS[header];
  if (known) return known;
  if (header.startsWith('Bearer u-')) {
    return {
      userId: header.slice(9),
      tenantId: 't1',
      roles: ['user'],
      scopes: [],
      provider: 'mcp',
    };
  }
  return null;
}

const apps: FastifyInstance[] = [];
/** Test context backing the most recently started server (task rows live here). */
let shared: ReturnType<typeof createTestContext> | undefined;

afterEach(async () => {
  openGates();
  vi.restoreAllMocks();
  setMcpMaxLiveTasksPerSessionForTests(undefined);
  vi.unstubAllEnvs();
  await Promise.all(apps.splice(0).map((a) => a.close()));
  configureTaskSessionBindingsForTests({ reset: true });
  shared = undefined;
});

/**
 * Start one MCP server. Pass `store` to start another replica over the same task rows
 * (simulated multi-instance deployment).
 */
async function startServer(
  options: RegisterMcpOnFastifyOptions,
  extra: Partial<McpServerConfig> = {},
  store?: ReturnType<typeof createTestContext>,
): Promise<URL> {
  const registry = new CapabilityRegistry();
  registry.register(echo);
  registry.register(quickJob);
  registry.register(gatedJob);
  registry.register(charge);
  const ctx = store ?? createTestContext({ entities: [mcpTaskEntity] });
  shared = ctx;
  const config: McpServerConfig = {
    registry,
    db: {} as McpServerConfig['db'],
    authAdapter: { authenticate: async (header) => principalFor(header) },
    createDependencies: (auth): ContextDependencies => ({
      auth,
      data: ctx.data,
      events: ctx.events,
      flows: ctx.flows,
      audit: ctx.audit,
      logger: ctx.logger,
      time: ctx.time,
      config: ctx.config,
      translations: ctx.translations,
      ai: ctx.ai,
    }),
    ...extra,
  };
  const app = Fastify();
  apps.push(app);
  await registerMcpOnFastify(app, config, options);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  return new URL(`http://127.0.0.1:${address.port}/mcp`);
}

async function connect(
  url: URL,
  token: string,
): Promise<{
  client: Client;
  transport: StreamableHTTPClientTransport;
}> {
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: token } },
  });
  const client = new Client({ name: 'http-test', version: '0.0.0' });
  await client.connect(transport);
  return { client, transport };
}

async function startTask(client: Client): Promise<string> {
  const created = (await client.callTool({
    name: 'test.quickJob',
    arguments: {},
    _meta: { taskMetadata: {} },
  } as never)) as { task: { taskId: string } };
  return created.task.taskId;
}

async function waitCompleted(client: Client, taskId: string): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const got = await client.request(
      { method: 'tasks/get', params: { taskId } },
      GetTaskResultSchema,
    );
    if (got.status === 'completed') return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('task did not complete');
}

describe('stateless HTTP transport', () => {
  it('serves many sequential requests and clients', async () => {
    const url = await startServer({});
    const { client } = await connect(url, 'Bearer a1');
    for (let i = 0; i < 20; i++) {
      const result = (await client.callTool({ name: 'test.echo', arguments: { n: i } })) as {
        content: Array<{ text: string }>;
      };
      expect(JSON.parse(result.content[0]?.text ?? '{}')).toEqual({ n: i });
    }
    await client.close();
    const second = await connect(url, 'Bearer b');
    expect((await second.client.listTools()).tools.map((t) => t.name)).toContain('test.echo');
    await second.client.close();
  });

  it('refuses tool arguments over maxToolInputElements', async () => {
    const url = await startServer({}, { maxToolInputElements: 10 });
    const { client } = await connect(url, 'Bearer a1');
    await expect(
      client.callTool({ name: 'test.echo', arguments: { items: Array(20).fill(1) } }),
    ).rejects.toThrow(/maximum of 10 elements/);
    const ok = (await client.callTool({ name: 'test.echo', arguments: { items: [1, 2] } })) as {
      isError?: boolean;
    };
    expect(ok.isError).toBeUndefined();
    await client.close();
  });

  it('refuses request bodies over maxRequestBodySize with 413', async () => {
    const url = await startServer({ maxRequestBodySize: 1024 });
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer a1',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'test.echo', arguments: { pad: 'x'.repeat(4096) } },
      }),
    });
    expect(response.status).toBe(413);
  });
});

describe('stateful HTTP transport', () => {
  it('gives each client its own session', async () => {
    const url = await startServer({ stateless: false });
    const one = await connect(url, 'Bearer a1');
    const two = await connect(url, 'Bearer a2');
    expect(one.transport.sessionId).toBeDefined();
    expect(two.transport.sessionId).toBeDefined();
    expect(one.transport.sessionId).not.toBe(two.transport.sessionId);
    expect((await one.client.listTools()).tools.length).toBeGreaterThan(0);
    expect((await two.client.listTools()).tools.length).toBeGreaterThan(0);
    await one.client.close();
    await two.client.close();
  });

  it('answers 404 when another principal presents a session id, and keeps the session', async () => {
    const url = await startServer({ stateless: false });
    const owner = await connect(url, 'Bearer a1');
    const sessionId = owner.transport.sessionId as string;
    const headers = {
      authorization: 'Bearer b',
      'mcp-session-id': sessionId,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const post = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' }),
    });
    expect(post.status).toBe(404);
    const { 'content-type': _ct, ...bodyless } = headers;
    const sse = await fetch(url, { method: 'GET', headers: bodyless });
    expect(sse.status).toBe(404);
    const del = await fetch(url, { method: 'DELETE', headers: bodyless });
    expect(del.status).toBe(404);
    // The owner's session survived the attempts.
    expect((await owner.client.listTools()).tools.length).toBeGreaterThan(0);
    await owner.client.close();
  });

  it('closes the session on DELETE', async () => {
    const url = await startServer({ stateless: false });
    const { client, transport } = await connect(url, 'Bearer a1');
    const sessionId = transport.sessionId as string;
    await transport.terminateSession();
    const after = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer a1',
        'mcp-session-id': sessionId,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    });
    expect(after.status).toBe(404);
    await client.close();
  });

  it('closes idle sessions when sessionIdleTimeoutMs is set', async () => {
    const url = await startServer({ stateless: false, sessionIdleTimeoutMs: 50 });
    // Initialize by hand: the SDK client would hold a GET stream open, which keeps a session active.
    const init = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer a1',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'idle-test', version: '0.0.0' },
        },
      }),
    });
    expect(init.status).toBe(200);
    await init.text();
    const sessionId = init.headers.get('mcp-session-id') as string;
    expect(sessionId).toBeTruthy();
    await new Promise((r) => setTimeout(r, 150));
    const after = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer a1',
        'mcp-session-id': sessionId,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    });
    expect(after.status).toBe(404);
  });

  it('enforces maxSessions in stateful mode', async () => {
    const url = await startServer({ stateless: false, maxSessions: 1 });
    const first = await connect(url, 'Bearer a1');
    try {
      const overflow = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: 'Bearer a2',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'overflow', version: '0.0.0' },
          },
        }),
      });
      expect(overflow.status).toBe(503);
      await overflow.text();
    } finally {
      await first.client.close();
    }
  });

  it('evicts the oldest idle session at maxSessions instead of locking out new clients', async () => {
    const url = await startServer({ stateless: false, maxSessions: 1 });
    const initBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'idle-client', version: '0.0.0' },
      },
    });
    const headers = (auth: string) => ({
      authorization: auth,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    });

    // Session 1 initializes via POST and walks away without opening a GET stream or sending DELETE
    const first = await fetch(url, {
      method: 'POST',
      headers: headers('Bearer a1'),
      body: initBody,
    });
    expect(first.status).toBe(200);
    const firstSessionId = first.headers.get('mcp-session-id');
    expect(firstSessionId).toBeTruthy();
    await first.text();

    // Wait a tick for reply.raw 'close' to decrement inFlight back to 0
    await new Promise((r) => setTimeout(r, 20));

    // Session 2 arrives at capacity: should evict idle session 1 and succeed (200)
    const second = await fetch(url, {
      method: 'POST',
      headers: headers('Bearer a2'),
      body: initBody,
    });
    expect(second.status).toBe(200);
    await second.text();

    // Evicted session 1 now returns 404
    const stale = await fetch(url, {
      method: 'POST',
      headers: { ...headers('Bearer a1'), 'mcp-session-id': firstSessionId ?? '' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(stale.status).toBe(404);
    await stale.text();
  });
});

// ── Helpers for raw (non-SDK-client) requests ──

const JSON_HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

const INIT_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw-client', version: '0.0.0' },
  },
});

const LIST_REQUEST = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };

/** Initialize a session over raw POST and walk away (no GET stream): the session goes idle. */
async function openIdleSession(url: URL, token: string): Promise<Response> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...JSON_HEADERS, authorization: token },
    body: INIT_BODY,
  });
  await res.text();
  // Let reply.raw 'close' drop inFlight back to 0.
  await new Promise((r) => setTimeout(r, 20));
  return res;
}

async function sessionRequest(
  url: URL,
  token: string,
  sessionId: string,
  body: Record<string, unknown>,
): Promise<{ status: number; text: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      ...JSON_HEADERS,
      authorization: token,
      'mcp-session-id': sessionId,
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  await new Promise((r) => setTimeout(r, 20));
  return { status: res.status, text };
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition not reached');
}

async function startGatedTask(client: Client): Promise<string> {
  const created = (await client.callTool({
    name: 'test.gatedJob',
    arguments: {},
    _meta: { taskMetadata: {} },
  } as never)) as unknown as { task: { taskId: string } };
  return created.task.taskId;
}

describe('default stateless idempotency over HTTP', () => {
  it('replays a retried key instead of running the handler again', async () => {
    charges = 0;
    const url = await startServer({});
    // Two independent clients model a retry after a lost response: every request gets
    // its own per-request server + config in stateless mode.
    for (const token of ['Bearer a1', 'Bearer a2']) {
      const { client } = await connect(url, token);
      const result = (await client.callTool({
        name: 'test.charge',
        arguments: { amount: 10, idempotencyKey: 'retry-key-1' },
      })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(result.content[0]?.text ?? '{}')).toEqual({ chargeId: 'ch_1' });
      await client.close();
    }
    expect(charges).toBe(1);

    // A different key is a different operation.
    const { client } = await connect(url, 'Bearer a1');
    await client.callTool({
      name: 'test.charge',
      arguments: { amount: 10, idempotencyKey: 'retry-key-2' },
    });
    await client.close();
    expect(charges).toBe(2);
  });
});

describe('live config after registration (as in 0.7.3)', () => {
  it('reads fields set on the config object after registration; the default store stays shared', async () => {
    charges = 0;
    const registry = new CapabilityRegistry();
    registry.register(echo);
    registry.register(charge);
    const ctx = createTestContext({ entities: [mcpTaskEntity] });
    const config: McpServerConfig = {
      registry,
      db: {} as McpServerConfig['db'],
      authAdapter: { authenticate: async (header) => principalFor(header) },
      createDependencies: (auth): ContextDependencies => ({
        auth,
        data: ctx.data,
        events: ctx.events,
        flows: ctx.flows,
        audit: ctx.audit,
        logger: ctx.logger,
        time: ctx.time,
        config: ctx.config,
        translations: ctx.translations,
        ai: ctx.ai,
      }),
    };
    const app = Fastify();
    apps.push(app);
    await registerMcpOnFastify(app, config, {});
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no address');
    const url = new URL(`http://127.0.0.1:${address.port}/mcp`);

    // Mutated after registration: stateless requests must see it.
    const calls: string[] = [];
    config.onMcpToolCall = (info) => {
      calls.push(info.capabilityName);
    };
    config.isToolAvailable = (cap) => cap.name !== 'echo';
    for (const token of ['Bearer a1', 'Bearer a2']) {
      const { client } = await connect(url, token);
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).not.toContain('test.echo');
      await client.callTool({
        name: 'test.charge',
        arguments: { amount: 1, idempotencyKey: 'live-config' },
      });
      await client.close();
    }
    await waitFor(() => calls.length >= 1);
    expect(calls).toContain('test.charge');
    // The retry replayed from the one default store resolved for this config object.
    expect(charges).toBe(1);
    expect(config.idempotencyStore).toBeUndefined();
  });
});

describe('stateful session capacity (fair share applies only at capacity)', () => {
  it('admits a principal with 100 sessions below capacity (no per-principal refusal)', async () => {
    const url = await startServer({ stateless: false, maxSessionsPerPrincipal: 2 });
    const ids: string[] = [];
    for (let batch = 0; batch < 4; batch++) {
      const opened = await Promise.all(
        Array.from({ length: 25 }, () => openIdleSession(url, 'Bearer a1')),
      );
      for (const res of opened) {
        expect(res.status).toBe(200);
        ids.push(res.headers.get('mcp-session-id') ?? '');
      }
    }
    expect(new Set(ids).size).toBe(100);
    // None of them was evicted to make room.
    expect((await sessionRequest(url, 'Bearer a1', ids[0] ?? '', LIST_REQUEST)).status).toBe(200);
  });

  it('admits a new principal when every holder is at its fair share (LRU idle fallback, as before)', async () => {
    // Five distinct principals each hold one idle session and the server is full.
    const url = await startServer({ stateless: false, maxSessions: 5 });
    const held: Array<{ token: string; id: string }> = [];
    for (let i = 0; i < 5; i++) {
      const token = `Bearer u-idle${i}`;
      const res = await openIdleSession(url, token);
      expect(res.status).toBe(200);
      held.push({ token, id: res.headers.get('mcp-session-id') ?? '' });
    }
    // The sixth is admitted (0.7.4 drafts answered 503 forever): the LRU idle session goes.
    const sixth = await openIdleSession(url, 'Bearer u-newcomer');
    expect(sixth.status).toBe(200);
    const [oldest, ...rest] = held;
    expect(
      (await sessionRequest(url, oldest?.token ?? '', oldest?.id ?? '', LIST_REQUEST)).status,
    ).toBe(404);
    for (const s of rest) {
      expect((await sessionRequest(url, s.token, s.id, LIST_REQUEST)).status).toBe(200);
    }
  });

  it('prefers a heavier principal over the globally least-recently-used idle session', async () => {
    const url = await startServer({ stateless: false, maxSessions: 4 });
    // Bob's session is the oldest (the 0.7.3 LRU victim)...
    const bob = (await openIdleSession(url, 'Bearer b')).headers.get('mcp-session-id') ?? '';
    const alice: string[] = [];
    for (const token of ['Bearer a1', 'Bearer a2', 'Bearer a3']) {
      alice.push((await openIdleSession(url, token)).headers.get('mcp-session-id') ?? '');
    }
    // ...but Alice holds 3 (> Carol's 1): her LRU idle session goes, Bob keeps his.
    expect((await openIdleSession(url, 'Bearer c')).status).toBe(200);
    expect((await sessionRequest(url, 'Bearer b', bob, LIST_REQUEST)).status).toBe(200);
    expect((await sessionRequest(url, 'Bearer a1', alice[0] ?? '', LIST_REQUEST)).status).toBe(404);
  });

  it('answers 503 only when no session is idle', async () => {
    const url = await startServer({ stateless: false, maxSessions: 2 });
    const busy = [await connect(url, 'Bearer a1'), await connect(url, 'Bearer b')];
    try {
      const carol = await fetch(url, {
        method: 'POST',
        headers: { ...JSON_HEADERS, authorization: 'Bearer c' },
        body: INIT_BODY,
      });
      expect(carol.status).toBe(503);
      expect(((await carol.json()) as { error: { code: number } }).error.code).toBe(-32000);
    } finally {
      for (const c of busy) await c.client.close();
    }
  });

  it("evicts the heaviest principal's least-recently-used idle session at global capacity", async () => {
    const url = await startServer({ stateless: false, maxSessions: 4 });
    const alice: string[] = [];
    for (const token of ['Bearer a1', 'Bearer a2', 'Bearer a3']) {
      alice.push((await openIdleSession(url, token)).headers.get('mcp-session-id') ?? '');
    }
    const bob = (await openIdleSession(url, 'Bearer b')).headers.get('mcp-session-id') ?? '';

    // Full. Carol would hold 1; Alice holds 3 (> 1): her LRU idle session goes.
    const carol = await openIdleSession(url, 'Bearer c');
    expect(carol.status).toBe(200);
    expect((await sessionRequest(url, 'Bearer a1', alice[0] ?? '', LIST_REQUEST)).status).toBe(404);
    expect((await sessionRequest(url, 'Bearer a2', alice[1] ?? '', LIST_REQUEST)).status).toBe(200);
    expect((await sessionRequest(url, 'Bearer b', bob, LIST_REQUEST)).status).toBe(200);
  });

  it('below its fair share, a caller falls back to the LRU idle session of anyone (as before)', async () => {
    const url = await startServer({ stateless: false, maxSessions: 2 });
    const bob = (await openIdleSession(url, 'Bearer b')).headers.get('mcp-session-id') ?? '';
    // Alice's SDK session keeps a GET stream open: never idle, so it cannot be evicted.
    const busy = await connect(url, 'Bearer a1');
    try {
      // Alice (1 of 32) is below her fair share and nobody is heavier: Bob's idle session
      // is the only evictable one and goes, as in 0.7.3, instead of a permanent 503.
      const second = await openIdleSession(url, 'Bearer a2');
      expect(second.status).toBe(200);
      expect((await sessionRequest(url, 'Bearer b', bob, LIST_REQUEST)).status).toBe(404);
    } finally {
      await busy.client.close();
    }
  });

  it('at capacity, a principal at maxSessionsPerPrincipal may only evict its own idle session', async () => {
    const url = await startServer({ stateless: false, maxSessions: 4, maxSessionsPerPrincipal: 2 });
    // Alice holds 2 (her quota) and both are busy; Bob holds 2 idle (more than Alice's next).
    const busy = [await connect(url, 'Bearer a1'), await connect(url, 'Bearer a2')];
    const bob = [
      (await openIdleSession(url, 'Bearer b')).headers.get('mcp-session-id') ?? '',
      (await openIdleSession(url, 'Bearer b')).headers.get('mcp-session-id') ?? '',
    ];
    try {
      const third = await fetch(url, {
        method: 'POST',
        headers: { ...JSON_HEADERS, authorization: 'Bearer a3' },
        body: INIT_BODY,
      });
      expect(third.status).toBe(503);
      await third.text();
      for (const id of bob) {
        expect((await sessionRequest(url, 'Bearer b', id, LIST_REQUEST)).status).toBe(200);
      }
    } finally {
      for (const c of busy) await c.client.close();
    }
  });

  it("at capacity, evicts the principal's own idle session when it is at its quota", async () => {
    const url = await startServer({ stateless: false, maxSessions: 2, maxSessionsPerPrincipal: 1 });
    const first = (await openIdleSession(url, 'Bearer a1')).headers.get('mcp-session-id') ?? '';
    const bob = (await openIdleSession(url, 'Bearer b')).headers.get('mcp-session-id') ?? '';
    const second = await openIdleSession(url, 'Bearer a2');
    expect(second.status).toBe(200);
    expect((await sessionRequest(url, 'Bearer a1', first, LIST_REQUEST)).status).toBe(404);
    expect((await sessionRequest(url, 'Bearer b', bob, LIST_REQUEST)).status).toBe(200);
  });

  it('counts every anonymous session as its own principal (not pooled)', async () => {
    const url = await startServer({ stateless: false, maxSessions: 3, maxSessionsPerPrincipal: 1 });
    const alice = (await openIdleSession(url, 'Bearer a1')).headers.get('mcp-session-id') ?? '';
    const anon = [
      (await openIdleSession(url, 'Bearer anon')).headers.get('mcp-session-id') ?? '',
      (await openIdleSession(url, 'Bearer anon')).headers.get('mcp-session-id') ?? '',
    ];
    // Pooled, the anonymous newcomer would already hold 2 (over its share of 1) and could
    // only evict an anonymous session. Not pooled, it holds 0: the LRU idle session goes.
    expect((await openIdleSession(url, 'Bearer anon')).status).toBe(200);
    expect((await sessionRequest(url, 'Bearer a1', alice, LIST_REQUEST)).status).toBe(404);
    for (const id of anon) {
      expect((await sessionRequest(url, 'Bearer anon', id, LIST_REQUEST)).status).toBe(200);
    }
  });

  it('admits a newcomer when 1,000 anonymous principals each hold one idle session', async () => {
    const url = await startServer({ stateless: false, maxSessions: 1_000 });
    for (let batch = 0; batch < 10; batch++) {
      const opened = await Promise.all(
        Array.from({ length: 100 }, () => openIdleSession(url, 'Bearer anon')),
      );
      expect(opened.every((r) => r.status === 200)).toBe(true);
    }
    expect((await openIdleSession(url, 'Bearer anon')).status).toBe(200);
    expect((await openIdleSession(url, 'Bearer a1')).status).toBe(200);
  });

  it('protects sessions active within sessionEvictionMinIdleMs when set', async () => {
    const url = await startServer({
      stateless: false,
      maxSessions: 1,
      sessionEvictionMinIdleMs: 60_000,
    });
    const first = (await openIdleSession(url, 'Bearer a1')).headers.get('mcp-session-id') ?? '';
    const second = await fetch(url, {
      method: 'POST',
      headers: { ...JSON_HEADERS, authorization: 'Bearer a2' },
      body: INIT_BODY,
    });
    expect(second.status).toBe(503);
    await second.text();
    expect((await sessionRequest(url, 'Bearer a1', first, LIST_REQUEST)).status).toBe(200);
  });

  it('with sessionEvictionMinIdleMs, refuses until an idle session is old enough, then admits', async () => {
    const url = await startServer({
      stateless: false,
      maxSessions: 8,
      sessionEvictionMinIdleMs: 300,
    });
    const walkers = await Promise.all(
      Array.from({ length: 8 }, (_, i) => openIdleSession(url, `Bearer u-walker${i}`)),
    );
    expect(walkers.map((r) => r.status)).toEqual(Array(8).fill(200));
    const tryInit = async (): Promise<number> => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { ...JSON_HEADERS, authorization: 'Bearer u-newcomer' },
        body: INIT_BODY,
      });
      await res.text();
      return res.status;
    };
    // Every session was active moments ago: protected for now...
    expect(await tryInit()).toBe(503);
    // ...but not permanently: once idle long enough the LRU one is evicted.
    let status = 503;
    for (let i = 0; i < 60 && status !== 200; i++) {
      await new Promise((r) => setTimeout(r, 50));
      status = await tryInit();
    }
    expect(status).toBe(200);
  });

  it('clamps sessionIdleTimeoutMs above 2^31-1 with one warning instead of throwing', async () => {
    resetMcpIdleTimeoutClampWarningForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const spy = vi.spyOn(globalThis, 'setTimeout');
    for (let i = 0; i < 2; i++) {
      const url = await startServer({ stateless: false, sessionIdleTimeoutMs: 2 ** 31 });
      const id = (await openIdleSession(url, 'Bearer a1')).headers.get('mcp-session-id') ?? '';
      // Node would fire an overflowing timer after 1 ms; the clamped one keeps the session.
      expect(spy.mock.calls.some(([, ms]) => ms === MAX_SESSION_IDLE_TIMEOUT_MS)).toBe(true);
      expect(spy.mock.calls.some(([, ms]) => (ms ?? 0) > MAX_SESSION_IDLE_TIMEOUT_MS)).toBe(false);
      expect((await sessionRequest(url, 'Bearer a1', id, LIST_REQUEST)).status).toBe(200);
    }
    expect(warn.mock.calls.filter(([m]) => /sessionIdleTimeoutMs/.test(String(m)))).toHaveLength(1);
  });

  it('arms no idle timer by default (sessions live until DELETE, as before); 0 or false too', async () => {
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const longTimers = () => spy.mock.calls.filter(([, ms]) => (ms ?? 0) >= 60_000);
    for (const option of [undefined, false, 0] as const) {
      spy.mockClear();
      const url = await startServer({ stateless: false, sessionIdleTimeoutMs: option });
      const id = (await openIdleSession(url, 'Bearer a1')).headers.get('mcp-session-id') ?? '';
      expect(longTimers()).toEqual([]);
      expect((await sessionRequest(url, 'Bearer a1', id, LIST_REQUEST)).status).toBe(200);
    }
  });

  it('validates the session options', async () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(startServer({ stateless: false, sessionIdleTimeoutMs: bad })).rejects.toThrow(
        /sessionIdleTimeoutMs/,
      );
      await expect(
        startServer({ stateless: false, sessionEvictionMinIdleMs: bad }),
      ).rejects.toThrow(/sessionEvictionMinIdleMs/);
      await expect(startServer({ stateless: false, evictedTaskRetentionMs: bad })).rejects.toThrow(
        /evictedTaskRetentionMs/,
      );
    }
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(
        startServer({ stateless: false }, { maxLiveTasksPerSession: bad }),
      ).rejects.toThrow(/maxLiveTasksPerSession/);
    }
    await expect(startServer({ stateless: false, maxSessionsPerPrincipal: 0 })).rejects.toThrow(
      /maxSessionsPerPrincipal/,
    );
  });
});

describe('PLUMBUS_MCP_* environment fallback', () => {
  it('reads the options from the environment when they are not passed', async () => {
    vi.stubEnv('PLUMBUS_MCP_ALLOWED_HOSTS', 'mcp.example.com, *.internal.example');
    vi.stubEnv('PLUMBUS_MCP_ALLOWED_ORIGINS', 'https://inspector.example.com');
    vi.stubEnv('PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL', '7');
    vi.stubEnv('PLUMBUS_MCP_HOST_CHECK', 'strict');
    expect(readMcpHttpEnv()).toEqual({
      allowedHosts: ['mcp.example.com', '*.internal.example'],
      allowedOrigins: ['https://inspector.example.com'],
      maxSessionsPerPrincipal: 7,
      hostCheck: 'strict',
    });
    const url = await startServer({});
    const send = (host: string) =>
      rawRequest(url, {
        method: 'POST',
        headers: { ...JSON_HEADERS, host, authorization: 'Bearer a1' },
        body: LIST_BODY,
      });
    expect((await send('mcp.example.com')).status).toBe(200);
    expect((await send('a.internal.example')).status).toBe(200);
    expect((await send(`localhost:${url.port}`)).status).toBe(403);
  });

  it('lets passed options win over the environment', async () => {
    vi.stubEnv('PLUMBUS_MCP_ALLOWED_HOSTS', 'env.example.com');
    const url = await startServer({ allowedHosts: ['opt.example.com'] });
    const send = (host: string) =>
      rawRequest(url, {
        method: 'POST',
        headers: { ...JSON_HEADERS, host, authorization: 'Bearer a1' },
        body: LIST_BODY,
      });
    expect((await send('opt.example.com')).status).toBe(200);
    expect((await send('env.example.com')).status).toBe(403);
  });

  it('fails registration for a set-but-empty or invalid variable', async () => {
    for (const [name, value] of [
      ['PLUMBUS_MCP_ALLOWED_HOSTS', ' , '],
      ['PLUMBUS_MCP_ALLOWED_HOSTS', '*'],
      ['PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL', '0'],
      ['PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL', 'abc'],
      ['PLUMBUS_MCP_HOST_CHECK', 'loose'],
    ] as const) {
      vi.unstubAllEnvs();
      vi.stubEnv(name, value);
      await expect(startServer({})).rejects.toThrow(/Invalid MCP/);
    }
  });

  it('ignores the environment when no variable is set', () => {
    expect(readMcpHttpEnv({})).toEqual({});
  });
});

// ── Task session binding ──

/** Initialize a raw session (no GET stream), finish the handshake and return its id. */
async function initRawSession(url: URL, token: string): Promise<string> {
  const init = await openIdleSession(url, token);
  const id = init.headers.get('mcp-session-id') ?? '';
  await sessionRequest(url, token, id, { jsonrpc: '2.0', method: 'notifications/initialized' });
  return id;
}

async function rawStartTask(url: URL, token: string, sessionId: string): Promise<string> {
  const created = await sessionRequest(url, token, sessionId, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'test.gatedJob', arguments: {}, _meta: { taskMetadata: {} } },
  });
  return /"taskId":"([^"]+)"/.exec(created.text)?.[1] ?? '';
}

function taskRepo(store = shared): Record<string, any> {
  return (store?.data as Record<string, any>).McpTask;
}

async function expectTaskHidden(client: Client, taskId: string): Promise<void> {
  for (const method of ['tasks/get', 'tasks/result', 'tasks/cancel'] as const) {
    await expect(
      client.request({ method, params: { taskId } }, GetTaskResultSchema),
    ).rejects.toThrow(/task\.not_found/);
  }
  const listed = await client.request({ method: 'tasks/list', params: {} }, ListTasksResultSchema);
  expect(listed.tasks.map((t) => t.taskId)).not.toContain(taskId);
}

async function expectTaskReadable(client: Client, taskId: string): Promise<void> {
  const got = await client.request(
    { method: 'tasks/get', params: { taskId } },
    GetTaskResultSchema,
  );
  expect(got.status).toBe('completed');
  const payload = await client.request(
    { method: 'tasks/result', params: { taskId } },
    GetTaskPayloadResultSchema,
  );
  expect(payload.done).toBe(true);
  const listed = await client.request({ method: 'tasks/list', params: {} }, ListTasksResultSchema);
  expect(listed.tasks.map((t) => t.taskId)).toContain(taskId);
}

async function insertLegacyRow(store = shared): Promise<void> {
  const now = new Date();
  await taskRepo(store).create({
    id: 'legacy-task',
    userId: 'alice',
    tenantId: 't1',
    capabilityName: 'test.quickJob',
    capabilityDomain: 'test',
    status: 'completed',
    payloadJson: { done: true },
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * The `McpTask` table of an app that did not migrate: wraps the in-memory repository so any
 * `sessionBinding` key in a write, filter or `in` clause fails like a missing column would,
 * and replays every call through the real Plumbus repository over a SQL-recording Drizzle
 * mock, so the test can assert on the exact SQL a Postgres table would receive.
 */
function unmigratedTaskStore(): {
  store: ReturnType<typeof createTestContext>;
  sql: string[];
  createDependencies: (auth: AuthContext) => ContextDependencies;
} {
  const store = createTestContext({ entities: [mcpTaskEntity] });
  const sql: string[] = [];
  const table = generateDrizzleSchema(mcpTaskEntity);
  const db = drizzle.mock({ logger: { logQuery: (query: string) => sql.push(query) } });
  const inner = taskRepo(store);
  const assertNoColumn = (value: unknown): void => {
    if (value && typeof value === 'object' && 'sessionBinding' in value) {
      throw new Error('column "session_binding" of relation "mcp_task" does not exist');
    }
  };
  const repoFor = (auth: AuthContext) => {
    const shadow = createRepository({
      entity: mcpTaskEntity,
      table,
      db: db as never,
      auth,
      bypassTenantScope: !auth.tenantId,
    }) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const call =
      (method: string) =>
      async (...args: unknown[]): Promise<unknown> => {
        for (const arg of args) {
          assertNoColumn(arg);
          assertNoColumn((arg as { in?: unknown } | undefined)?.in);
        }
        await shadow[method]?.(...args).catch(() => {});
        return inner[method](...args);
      };
    return {
      create: call('create'),
      update: call('update'),
      updateWhere: call('updateWhere'),
      findById: call('findById'),
      findMany: call('findMany'),
    };
  };
  return {
    store,
    sql,
    createDependencies: (auth) => ({
      auth,
      data: { ...store.data, McpTask: repoFor(auth) } as never,
      events: store.events,
      flows: store.flows,
      audit: store.audit,
      logger: store.logger,
      time: store.time,
      config: store.config,
      translations: store.translations,
      ai: store.ai,
    }),
  };
}

describe('task session binding (default: in process memory, no migration)', () => {
  it.each([
    mcpTaskEntity,
    mcpTaskEntityWithSessionBinding,
  ])('keeps tenant scoping with a nullable tenant_id for authenticated tenantless jobs', (entity) => {
    expect(entity.tenantScoped).toBe(true);
    const columns = getTableConfig(generateDrizzleSchema(entity)).columns;
    expect(columns.find((c) => c.name === 'tenant_id')?.notNull).toBe(false);
  });

  it('refuses task creation before writing to a repository without atomic updates', async () => {
    const url = await startServer({ stateless: false });
    const { client } = await connect(url, 'Bearer a1');
    try {
      const repo = taskRepo();
      repo.updateWhere = undefined;
      const create = vi.spyOn(repo, 'create');
      await expect(startTask(client)).rejects.toThrow(/atomic updateWhere/);
      expect(create).not.toHaveBeenCalled();
      expect(getMcpTaskRegistryStats().boundTasks).toBe(0);
    } finally {
      await client.close();
    }
  });

  it('validates task notifications and reads with a database-null status message', async () => {
    const url = await startServer({ stateless: false });
    const { client } = await connect(url, 'Bearer a1');
    try {
      const received = vi.fn();
      client.setNotificationHandler(TaskStatusNotificationSchema, received);
      const taskId = await startGatedTask(client);
      await taskRepo().update(taskId, { statusMessage: null });
      const get = await client.request(
        { method: 'tasks/get', params: { taskId } },
        GetTaskResultSchema,
      );
      expect(get).not.toHaveProperty('statusMessage');
      openGates();
      await waitFor(() => received.mock.calls.length > 0);
      expect(received.mock.calls[0]?.[0].params).toMatchObject({ taskId, status: 'completed' });
      await taskRepo().update(taskId, { statusMessage: 'Ready' });
      const list = await client.request(
        { method: 'tasks/list', params: {} },
        ListTasksResultSchema,
      );
      expect(list.tasks[0]?.statusMessage).toBe('Ready');
    } finally {
      await client.close();
    }
  });

  it('lists SQL-null tasks only for their tenantless owner and omits null status messages', async () => {
    const { store, sql, createDependencies } = unmigratedTaskStore();
    const url = await startServer({ stateless: true }, { createDependencies }, store);
    await insertLegacyRow(store);
    const { client } = await connect(url, 'Bearer tenantless');
    const tenant = await connect(url, 'Bearer a1');
    try {
      const taskId = await startGatedTask(client);
      const repo = taskRepo(store);
      const row = await repo.findById(taskId);
      expect(row.tenantId).toBeNull();
      await repo.update(taskId, { statusMessage: null, ttlMs: null });
      const get = await client.request(
        { method: 'tasks/get', params: { taskId } },
        GetTaskResultSchema,
      );
      expect(get).not.toHaveProperty('statusMessage');
      expect(get.ttl).toBeNull();
      const list = await client.request(
        { method: 'tasks/list', params: {} },
        ListTasksResultSchema,
      );
      expect(list.tasks).toEqual([get]);
      // Keep this query compatible with core 0.8.12, which binds null with equality.
      const listing = sql.find((q) => q.includes('where') && q.includes('"user_id" ='));
      expect(listing).toMatch(/order by .*"tenant_id" desc/);
      expect(listing).not.toMatch(/"tenant_id" =/);
      await expectTaskReadable(tenant.client, 'legacy-task');
      for (const [caller, id] of [
        [tenant.client, taskId],
        [client, 'legacy-task'],
      ] as const) {
        await expect(
          caller.request(
            { method: 'tasks/cancel', params: { taskId: id } },
            CancelTaskResultSchema,
          ),
        ).rejects.toThrow(/task\.forbidden/);
        const listed = await caller.request(
          { method: 'tasks/list', params: {} },
          ListTasksResultSchema,
        );
        expect(listed.tasks.map((t) => t.taskId)).not.toContain(id);
      }
      const cancelled = await client.request(
        { method: 'tasks/cancel', params: { taskId } },
        CancelTaskResultSchema,
      );
      expect(cancelled.status).toBe('cancelled');
      expect(
        sql.some(
          (q) =>
            q.includes('update "mcp_task"') && /where .*"status" = .*"tenant_id" is null/.test(q),
        ),
      ).toBe(true);
    } finally {
      await client.close();
      await tenant.client.close();
    }
  });

  it.each([
    true,
    false,
  ])('reuses the cancellation claim when a row is returned (%s)', async (returnsRow) => {
    const url = await startServer({ stateless: false });
    const { client } = await connect(url, 'Bearer a1');
    try {
      const taskId = await startGatedTask(client);
      const repo = taskRepo();
      const read = vi.spyOn(repo, 'findById');
      const updateWhere = repo.updateWhere.bind(repo);
      const claim = vi.spyOn(repo, 'updateWhere').mockImplementation(async (...args: any[]) => {
        const result = await updateWhere(...args);
        return returnsRow ? result : { matched: result.matched };
      });
      const cancel = () =>
        client.request({ method: 'tasks/cancel', params: { taskId } }, CancelTaskResultSchema);
      expect((await cancel()).status).toBe('cancelled');
      expect(read).toHaveBeenCalledTimes(returnsRow ? 1 : 2);
      read.mockClear();
      expect((await cancel()).status).toBe('cancelled');
      expect(read).toHaveBeenCalledTimes(1);
      expect(claim).toHaveBeenCalledTimes(1);
    } finally {
      openGates();
      await client.close();
    }
  });

  it.each([
    'completed',
    'cancelled',
  ])('preserves the first terminal write when %s loses a race', async (loser) => {
    const onMcpToolCall = vi.fn();
    const url = await startServer({ stateless: false }, { onMcpToolCall });
    const { client } = await connect(url, 'Bearer a1');
    const repo = taskRepo();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    // Pause the losing write after its caller has already observed "working".
    for (const method of ['update', 'updateWhere']) {
      const write = repo[method].bind(repo);
      vi.spyOn(repo, method).mockImplementation(async (...args: any[]) => {
        if (args.at(-1).status !== loser) return write(...args);
        entered.resolve();
        await resume.promise;
        try {
          return await write(...args);
        } finally {
          done.resolve();
        }
      });
    }
    try {
      const taskId = await startGatedTask(client);
      const cancel = () =>
        client.request({ method: 'tasks/cancel', params: { taskId } }, CancelTaskResultSchema);
      if (loser === 'completed') {
        openGates();
        await entered.promise;
        expect((await cancel()).status).toBe('cancelled');
      } else {
        const pending = cancel();
        await entered.promise;
        openGates();
        await waitCompleted(client, taskId);
        resume.resolve();
        expect((await pending).status).toBe('completed');
      }
      resume.resolve();
      await done.promise;
      await waitFor(() => onMcpToolCall.mock.calls.length > 0);
      const row = await repo.findById(taskId);
      if (loser === 'completed') {
        expect(row.status).toBe('cancelled');
        expect(row.payloadJson).toBeUndefined();
        expect(onMcpToolCall.mock.calls[0]?.[0]).toMatchObject({
          status: 'error',
          errorCode: 'cancelled',
        });
      } else {
        expect(row.status).toBe('completed');
        expect(row.payloadJson).toEqual({ done: true });
      }
    } finally {
      resume.resolve();
      await client.close();
    }
  });

  it('generates no session_binding column for the default entity', () => {
    const columns = getTableConfig(generateDrizzleSchema(mcpTaskEntity)).columns.map((c) => c.name);
    expect(columns).not.toContain('session_binding');
    expect(columns).toEqual(
      expect.arrayContaining(['id', 'user_id', 'status', 'payload_json', 'tenant_id']),
    );
    const durable = getTableConfig(generateDrizzleSchema(mcpTaskEntityWithSessionBinding));
    expect(durable.columns.map((c) => c.name)).toContain('session_binding');
  });

  it('serves every task operation over stateful HTTP against a table without the column', async () => {
    const { store, sql, createDependencies } = unmigratedTaskStore();
    const url = await startServer({ stateless: false }, { createDependencies }, store);
    await insertLegacyRow(store);
    const one = await connect(url, 'Bearer a1');
    const two = await connect(url, 'Bearer a2');
    try {
      const taskId = await startTask(one.client);
      await waitCompleted(one.client, taskId);
      await expectTaskReadable(one.client, taskId);
      await expectTaskHidden(two.client, taskId);
      const gated = await startGatedTask(one.client);
      const cancelled = await one.client.request(
        { method: 'tasks/cancel', params: { taskId: gated } },
        GetTaskResultSchema,
      );
      expect(cancelled.status).toBe('cancelled');
      // Unbound (legacy) rows are listed in a stateful session, like tasks/get returns them.
      const listed = await two.client.request(
        { method: 'tasks/list', params: {} },
        ListTasksResultSchema,
      );
      expect(listed.tasks.map((t) => t.taskId)).toContain('legacy-task');
      // A clean end releases the task to the principal; still no column involved.
      await one.transport.terminateSession();
      await expectTaskReadable(two.client, taskId);
    } finally {
      await one.client.close();
      await two.client.close();
    }
    expect(sql.length).toBeGreaterThan(0);
    expect(sql.some((q) => q.startsWith('insert into "mcp_task"'))).toBe(true);
    expect(sql.filter((q) => q.includes('session_binding'))).toEqual([]);
  });

  it('keeps tasks inside the session that created them, even after collection', async () => {
    const url = await startServer({ stateless: false });
    const one = await connect(url, 'Bearer a1');
    const two = await connect(url, 'Bearer a2');
    try {
      const taskId = await startTask(one.client);
      await waitCompleted(one.client, taskId);
      await expectTaskReadable(one.client, taskId);
      await expectTaskHidden(two.client, taskId);
    } finally {
      await one.client.close();
      await two.client.close();
    }
  });

  it('releases tasks to the user + tenant check when the client DELETEs its session', async () => {
    const url = await startServer({ stateless: false });
    const one = await connect(url, 'Bearer a1');
    const two = await connect(url, 'Bearer a2');
    try {
      const taskId = await startTask(one.client);
      await waitCompleted(one.client, taskId);
      await expectTaskHidden(two.client, taskId);
      await one.transport.terminateSession();
      await expectTaskReadable(two.client, taskId);
      // Another user still cannot read it.
      const bob = await connect(url, 'Bearer b');
      await expect(
        bob.client.request({ method: 'tasks/get', params: { taskId } }, GetTaskResultSchema),
      ).rejects.toThrow(/task\.forbidden/);
      await bob.client.close();
    } finally {
      await one.client.close();
      await two.client.close();
    }
  });

  it('releases tasks when the session idles out', async () => {
    const url = await startServer({ stateless: false, sessionIdleTimeoutMs: 50 });
    const sessionA = await initRawSession(url, 'Bearer a1');
    const taskId = await rawStartTask(url, 'Bearer a1', sessionA);
    expect(taskId).not.toBe('');
    openGates();
    await waitFor(async () => (await taskRepo().findById(taskId))?.status === 'completed');
    // Polling the session would keep it alive: wait past the timeout, then probe once.
    await new Promise((r) => setTimeout(r, 200));
    expect((await sessionRequest(url, 'Bearer a1', sessionA, LIST_REQUEST)).status).toBe(404);
    const b = await connect(url, 'Bearer a2');
    try {
      await expectTaskReadable(b.client, taskId);
    } finally {
      await b.client.close();
    }
  });

  it("keeps a force-evicted session's tasks hidden from the sibling that evicted it", async () => {
    const url = await startServer({ stateless: false, maxSessions: 1 });
    // Victim session A (same user + tenant as the attacker) starts a task and goes idle.
    const sessionA = await initRawSession(url, 'Bearer a1');
    const taskId = await rawStartTask(url, 'Bearer a1', sessionA);
    expect(taskId).not.toBe('');

    // Sibling B arrives at capacity and force-evicts A ...
    const b = await connect(url, 'Bearer a2');
    try {
      expect((await sessionRequest(url, 'Bearer a1', sessionA, LIST_REQUEST)).status).toBe(404);
      await expectTaskHidden(b.client, taskId);
      // ... and waits for the task to finish: it still cannot read it.
      openGates();
      await waitFor(async () => (await taskRepo().findById(taskId))?.status === 'completed');
      await expectTaskHidden(b.client, taskId);
    } finally {
      await b.client.close();
    }
  });

  it('releases a force-evicted binding after its TTL (no leak)', async () => {
    configureTaskSessionBindingsForTests({ ttlMs: 50 });
    const url = await startServer({ stateless: false, maxSessions: 1 });
    const sessionA = await initRawSession(url, 'Bearer a1');
    const taskId = await rawStartTask(url, 'Bearer a1', sessionA);
    openGates();
    await waitFor(async () => (await taskRepo().findById(taskId))?.status === 'completed');
    // Pin only the binding clock. Network requests and SDK timers still run normally.
    const evictedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(evictedAt);
    const b = await connect(url, 'Bearer a2');
    try {
      clock.mockReturnValue(evictedAt + 49);
      await expectTaskHidden(b.client, taskId);
      clock.mockReturnValue(evictedAt + 50);
      await expectTaskReadable(b.client, taskId);
      expect(getMcpTaskRegistryStats().boundTasks).toBe(0);
    } finally {
      clock.mockRestore();
      await b.client.close();
    }
  });

  it('honours evictedTaskRetentionMs for a same-principal eviction', async () => {
    const url = await startServer({ stateless: false, maxSessions: 1, evictedTaskRetentionMs: 50 });
    const sessionA = await initRawSession(url, 'Bearer a1');
    const taskId = await rawStartTask(url, 'Bearer a1', sessionA);
    openGates();
    await waitFor(async () => (await taskRepo().findById(taskId))?.status === 'completed');
    // Pin only the binding clock. Network requests and SDK timers still run normally.
    const evictedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(evictedAt);
    const b = await connect(url, 'Bearer a2');
    try {
      clock.mockReturnValue(evictedAt + 49);
      await expectTaskHidden(b.client, taskId);
      clock.mockReturnValue(evictedAt + 50);
      await expectTaskReadable(b.client, taskId);
    } finally {
      clock.mockRestore();
      await b.client.close();
    }
  });

  it('evictedTaskRetentionMs: 0 releases a force-evicted session at once (0.7.3 behaviour)', async () => {
    const url = await startServer({ stateless: false, maxSessions: 1, evictedTaskRetentionMs: 0 });
    const sessionA = await initRawSession(url, 'Bearer a1');
    const taskId = await rawStartTask(url, 'Bearer a1', sessionA);
    openGates();
    await waitFor(async () => (await taskRepo().findById(taskId))?.status === 'completed');
    const b = await connect(url, 'Bearer a2');
    try {
      expect((await sessionRequest(url, 'Bearer a1', sessionA, LIST_REQUEST)).status).toBe(404);
      await expectTaskReadable(b.client, taskId);
      expect(getMcpTaskRegistryStats().boundTasks).toBe(0);
    } finally {
      await b.client.close();
    }
  });

  it('releases tasks at once when another principal evicts the session (owner can collect them)', async () => {
    const url = await startServer({ stateless: false, maxSessions: 1 });
    const sessionA = await initRawSession(url, 'Bearer a1');
    const taskId = await rawStartTask(url, 'Bearer a1', sessionA);
    openGates();
    await waitFor(async () => (await taskRepo().findById(taskId))?.status === 'completed');
    // Bob arrives at capacity and evicts Alice's idle session (LRU fallback).
    const bob = await connect(url, 'Bearer b');
    try {
      expect((await sessionRequest(url, 'Bearer a1', sessionA, LIST_REQUEST)).status).toBe(404);
      // Bob never had access ...
      await expect(
        bob.client.request({ method: 'tasks/get', params: { taskId } }, GetTaskResultSchema),
      ).rejects.toThrow(/task\.forbidden/);
      await bob.transport.terminateSession();
    } finally {
      await bob.client.close();
    }
    // ... and Alice reconnects and collects her result (as in 0.7.3).
    const alice = await connect(url, 'Bearer a1');
    try {
      await expectTaskReadable(alice.client, taskId);
    } finally {
      await alice.client.close();
    }
  });

  it('keeps no bindings after sessions end cleanly', async () => {
    const url = await startServer({ stateless: false });
    for (let i = 0; i < 5; i++) {
      const { client, transport } = await connect(url, 'Bearer a1');
      const taskId = await startTask(client);
      await waitCompleted(client, taskId);
      await transport.terminateSession();
      await client.close();
    }
    expect(getMcpTaskRegistryStats()).toMatchObject({ boundTasks: 0, trackedSessions: 0 });
  });

  it('keeps rows without a binding (older rows, no session) principal-scoped', async () => {
    const url = await startServer({ stateless: false });
    await insertLegacyRow();
    const alice = await connect(url, 'Bearer a1');
    const bob = await connect(url, 'Bearer b');
    try {
      const got = await alice.client.request(
        { method: 'tasks/get', params: { taskId: 'legacy-task' } },
        GetTaskResultSchema,
      );
      expect(got.status).toBe('completed');
      const listed = await alice.client.request(
        { method: 'tasks/list', params: {} },
        ListTasksResultSchema,
      );
      expect(listed.tasks.map((t) => t.taskId)).toContain('legacy-task');
      await expect(
        bob.client.request(
          { method: 'tasks/get', params: { taskId: 'legacy-task' } },
          GetTaskResultSchema,
        ),
      ).rejects.toThrow(/task\.forbidden/);
    } finally {
      await alice.client.close();
      await bob.client.close();
    }
  });
});

describe('durable task session binding (opt-in: durableTaskSessionBinding)', () => {
  const DURABLE = { durableTaskSessionBinding: true };
  const durableStore = () => createTestContext({ entities: [mcpTaskEntityWithSessionBinding] });

  it('persists a hashed binding of the creating session on the task row', async () => {
    const url = await startServer({ stateless: false }, DURABLE, durableStore());
    const { client, transport } = await connect(url, 'Bearer a1');
    try {
      const taskId = await startTask(client);
      const row = await taskRepo().findById(taskId);
      const sessionId = transport.sessionId ?? '';
      expect(sessionId).not.toBe('');
      expect(row.sessionBinding).toBe(mcpSessionBinding(sessionId));
      expect(row.sessionBinding).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(String(row.sessionBinding)).not.toContain(sessionId);
    } finally {
      await client.close();
    }
  });

  it('denies a task to every other replica and session sharing the task store', async () => {
    const store = durableStore();
    const replica1 = await startServer({ stateless: false }, DURABLE, store);
    const replica2 = await startServer({ stateless: false }, DURABLE, store);
    const statelessReplica = await startServer({}, DURABLE, store);
    const owner = await connect(replica1, 'Bearer a1');
    const sibling = await connect(replica2, 'Bearer a2');
    const stateless = await connect(statelessReplica, 'Bearer a1');
    try {
      const taskId = await startTask(owner.client);
      await waitCompleted(owner.client, taskId);

      await expectTaskHidden(sibling.client, taskId);
      await expectTaskHidden(stateless.client, taskId);
      // Presenting the owner's session id to another replica does not resurrect it.
      const forged = await sessionRequest(replica2, 'Bearer a1', owner.transport.sessionId ?? '', {
        jsonrpc: '2.0',
        id: 5,
        method: 'tasks/get',
        params: { taskId },
      });
      expect(forged.status).toBe(404);
      await expectTaskReadable(owner.client, taskId);
    } finally {
      await owner.client.close();
      await sibling.client.close();
      await stateless.client.close();
    }
  });

  it('clears the row binding on a clean session end and keeps it after forced eviction', async () => {
    const store = durableStore();
    const url = await startServer({ stateless: false, maxSessions: 2 }, DURABLE, store);
    const clean = await connect(url, 'Bearer a1');
    const cleanTask = await startTask(clean.client);
    await waitCompleted(clean.client, cleanTask);
    await clean.transport.terminateSession();
    await clean.client.close();
    await waitFor(async () => (await taskRepo(store).findById(cleanTask))?.sessionBinding == null);

    const victim = await initRawSession(url, 'Bearer a1');
    const evictedTask = await rawStartTask(url, 'Bearer a1', victim);
    openGates();
    await waitFor(
      async () => (await taskRepo(store).findById(evictedTask))?.status === 'completed',
    );
    // Fill capacity: the next initialize force-evicts the idle victim.
    const filler = await initRawSession(url, 'Bearer a2');
    const sibling = await connect(url, 'Bearer a3');
    try {
      expect((await sessionRequest(url, 'Bearer a1', victim, LIST_REQUEST)).status).toBe(404);
      expect(filler).not.toBe('');
      await expectTaskReadable(sibling.client, cleanTask);
      await expectTaskHidden(sibling.client, evictedTask);
      expect((await taskRepo(store).findById(evictedTask))?.sessionBinding).toMatch(/^sha256:/);
    } finally {
      await sibling.client.close();
    }
  });

  it("lists the session's own rows and unbound rows of the same principal", async () => {
    const store = durableStore();
    const url = await startServer({ stateless: false }, DURABLE, store);
    await insertLegacyRow(store);
    const one = await connect(url, 'Bearer a1');
    const two = await connect(url, 'Bearer a2');
    try {
      const own = await startTask(one.client);
      const others = await startTask(two.client);
      const listed = await one.client.request(
        { method: 'tasks/list', params: {} },
        ListTasksResultSchema,
      );
      const ids = listed.tasks.map((t) => t.taskId);
      expect(ids).toContain(own);
      expect(ids).toContain('legacy-task');
      expect(ids).not.toContain(others);
      const got = await one.client.request(
        { method: 'tasks/get', params: { taskId: 'legacy-task' } },
        GetTaskResultSchema,
      );
      expect(got.status).toBe('completed');
    } finally {
      await one.client.close();
      await two.client.close();
    }
  });
});

describe('session live-task cap (maxLiveTasksPerSession)', () => {
  it('reads the cap from McpServerConfig.maxLiveTasksPerSession', async () => {
    const url = await startServer({ stateless: false }, { maxLiveTasksPerSession: 2 });
    const { client } = await connect(url, 'Bearer a1');
    try {
      await startGatedTask(client);
      await startGatedTask(client);
      await expect(startGatedTask(client)).rejects.toThrow(/holds 2 unfinished tasks/);
    } finally {
      await client.close();
    }
  });

  it('can be raised above the default 1,000', async () => {
    setMcpMaxLiveTasksPerSessionForTests(1);
    const url = await startServer({ stateless: false }, { maxLiveTasksPerSession: 3 });
    const { client } = await connect(url, 'Bearer a1');
    try {
      for (let i = 0; i < 3; i++) expect(await startGatedTask(client)).not.toBe('');
      await expect(startGatedTask(client)).rejects.toThrow(/task\.session_capacity/);
    } finally {
      await client.close();
    }
  });
});

describe('session live-task cap', () => {
  const jobQueue = {
    async publish() {},
    subscribe() {
      return () => {};
    },
    async close() {},
  };
  const fakeDb = {
    insert: () => ({ values: () => ({ returning: async () => [{ id: 'job-1' }] }) }),
    update: () => ({ set: () => ({ where: async () => [] }) }),
  };

  it('rejects new tasks with task.session_capacity when the session is full of running tasks', async () => {
    setMcpMaxLiveTasksPerSessionForTests(2);
    const url = await startServer({ stateless: false });
    const one = await connect(url, 'Bearer a1');
    const two = await connect(url, 'Bearer a2');
    try {
      const running = [await startGatedTask(one.client), await startGatedTask(one.client)];
      await expect(startGatedTask(one.client)).rejects.toThrow(/task\.session_capacity/);
      // Still invisible to a sibling session of the same user.
      for (const taskId of running) {
        await expect(
          two.client.request({ method: 'tasks/get', params: { taskId } }, GetTaskResultSchema),
        ).rejects.toThrow(/task\.not_found/);
      }
      // The cap is per session.
      await startGatedTask(two.client);

      // Finished tasks never pin capacity.
      openGates();
      await waitFor(async () => {
        const rows = await Promise.all(running.map((id) => taskRepo().findById(id)));
        return rows.every((row) => row?.status === 'completed');
      });
      expect(await startGatedTask(one.client)).not.toBe('');
    } finally {
      await one.client.close();
      await two.client.close();
    }
  });

  it('admits exactly the cap under concurrent creates', async () => {
    setMcpMaxLiveTasksPerSessionForTests(1);
    const url = await startServer({ stateless: false });
    const { client } = await connect(url, 'Bearer a1');
    try {
      const results = await Promise.allSettled([
        startGatedTask(client),
        startGatedTask(client),
        startGatedTask(client),
      ]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      const refused = results.filter(
        (r) => r.status === 'rejected' && /task\.session_capacity/.test(String(r.reason)),
      );
      expect(ok).toHaveLength(1);
      expect(refused).toHaveLength(2);
    } finally {
      await client.close();
    }
  });

  it('counts queued (worker) tasks until their row is terminal', async () => {
    setMcpMaxLiveTasksPerSessionForTests(1);
    const url = await startServer(
      { stateless: false },
      { jobQueue: jobQueue as never, db: fakeDb as never },
    );
    const one = await connect(url, 'Bearer a1');
    const two = await connect(url, 'Bearer a2');
    try {
      const queuedId = await startTask(one.client);
      expect(queuedId).not.toBe('');
      await expect(startTask(one.client)).rejects.toThrow(/task\.session_capacity/);
      await expect(
        two.client.request(
          { method: 'tasks/get', params: { taskId: queuedId } },
          GetTaskResultSchema,
        ),
      ).rejects.toThrow(/task\.not_found/);

      // A worker completes the job (row becomes terminal): the slot is reclaimed.
      await taskRepo().update(queuedId, { status: 'completed', updatedAt: new Date() });
      expect(await startTask(one.client)).not.toBe('');
    } finally {
      await one.client.close();
      await two.client.close();
    }
  });

  it('reclaims every finished queued task, not only the first 100 in creation order', async () => {
    setMcpMaxLiveTasksPerSessionForTests(120);
    const url = await startServer(
      { stateless: false },
      { jobQueue: jobQueue as never, db: fakeDb as never },
    );
    const { client } = await connect(url, 'Bearer a1');
    try {
      const ids: string[] = [];
      for (let i = 0; i < 120; i++) ids.push(await startTask(client));
      await expect(startTask(client)).rejects.toThrow(/task\.session_capacity/);
      // The first 100 are long-running; the 20 created after them finish in a worker.
      for (const id of ids.slice(100)) {
        await taskRepo().update(id, { status: 'completed', updatedAt: new Date() });
      }
      // All 20 slots come back.
      for (let i = 0; i < 20; i++) expect(await startTask(client)).not.toBe('');
      await expect(startTask(client)).rejects.toThrow(/task\.session_capacity/);
    } finally {
      await client.close();
    }
  });
});

// ── Host / Origin validation (DNS rebinding) ──

/** Raw HTTP request so tests control the Host header (fetch does not allow it). */
function rawRequest(
  url: URL,
  options: { method: string; path?: string; headers: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: url.port,
        method: options.method,
        path: options.path ?? url.pathname,
        headers: options.headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/** First non-internal IPv4 address of this machine, if any (non-loopback socket tests). */
const LAN_ADDRESS = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry !== undefined && entry.family === 'IPv4' && !entry.internal)?.address;

const LIST_BODY = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

describe('Host and Origin validation', () => {
  it('refuses a localhost DNS-rebinding page on a loopback server (MCP path and discovery)', async () => {
    const url = await startServer({});
    const host = `rebind.attacker.example:${url.port}`;
    const browser = { host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin' };
    const mcp = await rawRequest(url, {
      method: 'POST',
      headers: { ...JSON_HEADERS, ...browser, authorization: 'Bearer a1' },
      body: LIST_BODY,
    });
    expect(mcp.status).toBe(403);
    expect(JSON.parse(mcp.body).error.message).toMatch(/Host not allowed/);
    const discovery = await rawRequest(url, {
      method: 'GET',
      path: '/mcp/discovery',
      headers: { host, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' },
    });
    expect(discovery.status).toBe(403);
  });

  it('serves non-browser clients on any Host, as before the guard (upgrade parity)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const url = await startServer({});
    for (const host of [
      `localhost:${url.port}`,
      `127.0.0.1:${url.port}`,
      'localhost',
      'mcp.example.com',
      'my-svc.default.svc.cluster.local:3001',
    ]) {
      const res = await rawRequest(url, {
        method: 'POST',
        headers: { ...JSON_HEADERS, host, authorization: 'Bearer a1' },
        body: LIST_BODY,
      });
      expect(res.status).toBe(200);
      const discovery = await rawRequest(url, {
        method: 'GET',
        path: '/mcp/discovery',
        headers: { host },
      });
      expect(discovery.status).toBe(200);
    }
    // One warning for the unrecognized names, not one per request.
    expect(warn.mock.calls.filter(([m]) => /allowedHosts/.test(String(m)))).toHaveLength(1);
  });

  it('serves cross-origin browser clients without allowedOrigins, as before', async () => {
    const url = await startServer({});
    const res = await rawRequest(url, {
      method: 'POST',
      headers: {
        ...JSON_HEADERS,
        host: `127.0.0.1:${url.port}`,
        origin: 'https://inspector.example.com',
        authorization: 'Bearer a1',
      },
      body: LIST_BODY,
    });
    expect(res.status).toBe(200);
  });

  it('rejects a cross-origin browser Origin when allowedOrigins is set', async () => {
    const url = await startServer({ allowedOrigins: ['https://inspector.example.com'] });
    const host = `127.0.0.1:${url.port}`;
    const send = (origin: string) =>
      rawRequest(url, {
        method: 'POST',
        headers: { ...JSON_HEADERS, host, origin, authorization: 'Bearer a1' },
        body: LIST_BODY,
      });
    expect((await send('https://evil.example')).status).toBe(403);
    expect((await send('null')).status).toBe(403);
    expect((await send(`http://localhost:${url.port}`)).status).toBe(403);
    expect((await send(`http://127.0.0.1:${url.port}`)).status).toBe(200);
    expect((await send('https://inspector.example.com')).status).toBe(200);
    const discovery = await rawRequest(url, {
      method: 'GET',
      path: '/mcp/discovery',
      headers: { host, origin: 'https://evil.example' },
    });
    expect(discovery.status).toBe(403);
  });

  it('serves a null Origin on a loopback server by default; allowedOrigins controls it', async () => {
    const send = (url: URL) =>
      rawRequest(url, {
        method: 'POST',
        headers: {
          ...JSON_HEADERS,
          host: `127.0.0.1:${url.port}`,
          origin: 'null',
          authorization: 'Bearer a1',
        },
        body: LIST_BODY,
      });
    expect((await send(await startServer({}))).status).toBe(200);
    expect(
      (await send(await startServer({ allowedOrigins: ['https://inspector.example.com'] }))).status,
    ).toBe(403);
    expect((await send(await startServer({ allowedOrigins: ['null'] }))).status).toBe(200);
  });

  it('serves *.localhost names on a loopback server (RFC 6761), refuses lookalikes', async () => {
    const url = await startServer({});
    for (const [name, status] of [
      ['app.localhost', 200],
      ['localhost.', 200],
      ['localhost.attacker.example', 403],
    ] as const) {
      const host = `${name}:${url.port}`;
      const res = await rawRequest(url, {
        method: 'POST',
        headers: {
          ...JSON_HEADERS,
          host,
          origin: `http://${host}`,
          'sec-fetch-site': 'same-origin',
          authorization: 'Bearer a1',
        },
        body: LIST_BODY,
      });
      expect(res.status).toBe(status);
    }
  });

  it('serves a remote deployment through allowedHosts and refuses other hosts', async () => {
    const url = await startServer({
      allowedHosts: ['mcp.example.com', 'api.example.com:8443', '*.internal.example'],
    });
    const send = (host: string, origin?: string) =>
      rawRequest(url, {
        method: 'POST',
        headers: {
          ...JSON_HEADERS,
          host,
          ...(origin !== undefined && { origin }),
          authorization: 'Bearer a1',
        },
        body: LIST_BODY,
      });
    expect((await send('mcp.example.com')).status).toBe(200);
    // Host names compare case-insensitively; a default port matches the same origin.
    expect((await send('MCP.example.com', 'https://mcp.example.com')).status).toBe(200);
    expect((await send('mcp.example.com:443', 'https://mcp.example.com')).status).toBe(200);
    expect((await send('api.example.com:8443')).status).toBe(200);
    expect((await send('svc.internal.example')).status).toBe(200);
    expect((await send('internal.example')).status).toBe(403);
    expect((await send('api.example.com:9000')).status).toBe(403);
    // An explicit allowlist replaces the loopback default and applies to non-browsers.
    expect((await send(`localhost:${url.port}`)).status).toBe(403);
    // Malformed Host values are refused under an allowlist.
    expect((await send(`evil.example@mcp.example.com`)).status).toBe(403);
  });

  it("hostCheck 'strict' refuses unrecognized names for every client", async () => {
    const url = await startServer({ hostCheck: 'strict' });
    const send = (host: string) =>
      rawRequest(url, {
        method: 'POST',
        headers: { ...JSON_HEADERS, host, authorization: 'Bearer a1' },
        body: LIST_BODY,
      });
    expect((await send(`localhost:${url.port}`)).status).toBe(200);
    expect((await send('mcp.example.com')).status).toBe(403);
    expect((await send('localhost:notaport')).status).toBe(403);
  });

  // Skipped on machines without a non-loopback IPv4 interface (request-guard.test.ts covers it).
  it.skipIf(!LAN_ADDRESS)(
    'serves an unrecognized name on a non-loopback interface by default (warns), refuses it when strict',
    async () => {
      if (!LAN_ADDRESS) return;
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const startLan = async (options: RegisterMcpOnFastifyOptions): Promise<URL> => {
        const registry = new CapabilityRegistry();
        registry.register(echo);
        const ctx = createTestContext({ entities: [mcpTaskEntity] });
        const lan = Fastify();
        apps.push(lan);
        await registerMcpOnFastify(
          lan,
          {
            registry,
            db: {} as McpServerConfig['db'],
            authAdapter: { authenticate: async (header) => principalFor(header) },
            createDependencies: (auth): ContextDependencies => ({
              auth,
              data: ctx.data,
              events: ctx.events,
              flows: ctx.flows,
              audit: ctx.audit,
              logger: ctx.logger,
              time: ctx.time,
              config: ctx.config,
              translations: ctx.translations,
              ai: ctx.ai,
            }),
          },
          options,
        );
        await lan.listen({ host: LAN_ADDRESS, port: 0 });
        const address = lan.server.address();
        if (!address || typeof address === 'string') throw new Error('no address');
        return new URL(`http://${LAN_ADDRESS}:${address.port}/mcp`);
      };
      const send = (url: URL, host: string, origin?: string) =>
        rawRequest(url, {
          method: 'POST',
          headers: {
            ...JSON_HEADERS,
            host,
            ...(origin !== undefined && { origin }),
            authorization: 'Bearer a1',
          },
          body: LIST_BODY,
        });
      const lenient = await startLan({});
      const name = `mcp.lan.example:${lenient.port}`;
      expect((await send(lenient, name, `http://${name}`)).status).toBe(200);
      expect(warn).toHaveBeenCalled();

      const strict = await startLan({ hostCheck: 'strict' });
      const strictName = `attacker.example:${strict.port}`;
      const rebound = await send(strict, strictName, `http://${strictName}`);
      expect(rebound.status).toBe(403);
      expect(JSON.parse(rebound.body).error.message).toMatch(/allowedHosts/);
      // Loopback names are not recognized on a LAN socket; the socket's own IP is.
      expect((await send(strict, `localhost:${strict.port}`)).status).toBe(403);
      expect((await send(strict, `${LAN_ADDRESS}:${strict.port}`)).status).toBe(200);
    },
  );

  it('refuses an empty allowedHosts list instead of treating it as unset', async () => {
    await expect(startServer({ allowedHosts: [] })).rejects.toThrow(
      /Invalid MCP host\/origin options/,
    );
  });

  it('rejects invalid host/origin options at registration', async () => {
    for (const options of [
      { allowedHosts: ['bad host/path'] },
      { allowedHosts: ['*'] },
      { allowedOrigins: ['https://ok.example/path'] },
    ]) {
      await expect(startServer(options)).rejects.toThrow(/Invalid MCP host\/origin options/);
    }
  });
});
