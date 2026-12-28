import { registerApiRoutes } from '@plumbus/api';
import {
  type AuthContext,
  CapabilityRegistry,
  createInMemoryIdempotencyStore,
  defineCapability,
  IdempotencyConfigError,
  type IdempotencyStore,
  type RouteGeneratorConfig,
} from '@plumbus/core';
import { mockAI, mockAudit, mockEvents, mockFlows, mockLogger } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpServer, resetMcpIdempotencyWarningForTests } from '../server.js';
import { createTestMcpServer, type TestMcpServer } from '../testing/create-test-mcp-server.js';
import type { McpServerConfig } from '../types.js';

const effects = { data: [], events: [], external: [], ai: false };

function chargeCapability(
  sideEffects: string[],
  options: {
    mode?: 'required' | 'optional';
    delayMs?: number;
    strict?: boolean;
    commit?: 'transactional';
  } = {},
) {
  const input = z.object({ amount: z.number() });
  return defineCapability({
    name: 'charge',
    domain: 'billing',
    description: 'Charge a card',
    kind: 'action',
    exposeAs: ['mcp', 'api'],
    api: { operationId: 'charge', method: 'POST', path: '/charges' },
    access: { roles: ['admin'] },
    idempotency: {
      mode: options.mode ?? 'required',
      ...(options.commit ? { commit: options.commit } : {}),
    },
    input: options.strict ? input.strict() : input,
    output: z.object({ chargeId: z.string(), amount: z.number() }),
    effects,
    handler: async (_ctx, args) => {
      sideEffects.push(`charge-${sideEffects.length + 1}`);
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      return { chargeId: `ch_${sideEffects.length}`, amount: args.amount };
    },
  });
}

const ping = defineCapability({
  name: 'ping',
  domain: 'ops',
  description: 'Ping',
  kind: 'query',
  exposeAs: ['mcp'],
  access: { public: true },
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
  effects,
  handler: async () => ({ ok: true }),
});

const admin = { userId: 'ada', tenantId: 't1', roles: ['admin'] };

function payload(result: Awaited<ReturnType<TestMcpServer['client']['callTool']>>): any {
  const content = result.content as Array<{ type: string; text: string }>;
  return JSON.parse(content[0]?.text ?? 'null');
}

describe('MCP idempotent tools', () => {
  const servers: TestMcpServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetMcpIdempotencyWarningForTests();
  });

  async function start(
    capabilities: any[],
    options: { auth?: typeof admin; store?: IdempotencyStore; audit?: any } = {},
  ): Promise<TestMcpServer> {
    const server = await createTestMcpServer({
      capabilities,
      auth: options.auth ?? admin,
      idempotencyStore: options.store,
      ...(options.audit ? { audit: options.audit } : {}),
    });
    servers.push(server);
    return server;
  }

  it('injects an optional idempotencyKey argument with retry guidance into idempotent tools only', async () => {
    const { client } = await start([chargeCapability([]), ping]);
    const { tools } = await client.listTools();
    const charge = tools.find((t) => t.name === 'billing.charge');
    const props = charge?.inputSchema.properties as Record<string, { description?: string }>;
    expect(props.idempotencyKey?.description).toMatch(/unique/i);
    expect(props.idempotencyKey?.description).toMatch(/retry/i);
    expect(charge?.inputSchema.required ?? []).not.toContain('idempotencyKey');
    const pingTool = tools.find((t) => t.name === 'ops.ping');
    expect(pingTool?.inputSchema.properties ?? {}).not.toHaveProperty('idempotencyKey');
  });

  it('lost response then retry: one side effect, the same result, original + replay audit', async () => {
    const sideEffects: string[] = [];
    const audit = mockAudit();
    const { client } = await start([chargeCapability(sideEffects, { delayMs: 150 })], { audit });
    const call = { name: 'billing.charge', arguments: { amount: 10, idempotencyKey: 'op-1' } };

    // The client gives up before the server answers (the response is lost).
    await expect(client.callTool(call, undefined, { timeout: 20 })).rejects.toThrow();
    const retry = await client.callTool(call);

    expect(retry.isError).toBeFalsy();
    expect(payload(retry)).toEqual({ chargeId: 'ch_1', amount: 10 });
    expect(sideEffects).toEqual(['charge-1']);

    const rows = audit.records.filter((r) => r.eventType === 'capability.billing.charge');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.metadata?.idempotentReplay).toBeUndefined();
    expect(rows[1]?.metadata).toMatchObject({
      capability: 'billing.charge',
      outcome: 'success',
      idempotentReplay: true,
    });
    expect(rows[1]?.metadata?.correlationId).toBe(rows[0]?.metadata?.correlationId);
  });

  it('hands the store the request database and the caller, as the core /api routes do', async () => {
    // A database store (createDatabaseIdempotencyStore) refuses a claim without the request's
    // database, and one that picks the database per caller reads `auth`.
    const memory = createInMemoryIdempotencyStore();
    const seen: Array<Record<string, unknown> | undefined> = [];
    const db = { name: 'request-db' } as unknown as McpServerConfig['db'];
    const store: IdempotencyStore = {
      ...memory,
      claim: (key, payloadHash, principal, options) => {
        seen.push(options as Record<string, unknown> | undefined);
        if (options?.database === undefined) throw new Error('needs the request database');
        return memory.claim(key, payloadHash, principal, options);
      },
      complete: (...args) => memory.complete(...args),
      abort: (...args) => memory.abort(...args),
    };
    const sideEffects: string[] = [];
    const server = await createTestMcpServer({
      capabilities: [chargeCapability(sideEffects)],
      auth: admin,
      idempotencyStore: store,
      db,
    });
    servers.push(server);
    const call = { name: 'billing.charge', arguments: { amount: 7, idempotencyKey: 'db-1' } };
    const first = await server.client.callTool(call);
    const again = await server.client.callTool(call);

    expect(first.isError).toBeFalsy();
    expect(payload(again)).toEqual(payload(first));
    expect(sideEffects).toEqual(['charge-1']);
    expect(seen[0]).toMatchObject({
      database: db,
      plane: 'spine',
      auth: { userId: 'ada', tenantId: 't1' },
    });
  });

  it('runs two concurrent calls with the same key once', async () => {
    const sideEffects: string[] = [];
    const { client } = await start([chargeCapability(sideEffects, { delayMs: 50 })]);
    const call = { name: 'billing.charge', arguments: { amount: 5, idempotencyKey: 'same' } };
    const [a, b] = await Promise.all([client.callTool(call), client.callTool(call)]);
    expect(payload(a)).toEqual(payload(b));
    expect(sideEffects).toHaveLength(1);
  });

  it('returns an isError idempotency_conflict for the same key with different input', async () => {
    const sideEffects: string[] = [];
    const { client } = await start([chargeCapability(sideEffects)]);
    await client.callTool({
      name: 'billing.charge',
      arguments: { amount: 1, idempotencyKey: 'k' },
    });
    const res = await client.callTool({
      name: 'billing.charge',
      arguments: { amount: 2, idempotencyKey: 'k' },
    });
    expect(res.isError).toBe(true);
    expect(payload(res).code).toBe('idempotency_conflict');
    expect(sideEffects).toHaveLength(1);
  });

  it('runs the same key independently for another user or tenant', async () => {
    const sideEffects: string[] = [];
    const store = createInMemoryIdempotencyStore();
    const cap = chargeCapability(sideEffects);
    const call = { name: 'billing.charge', arguments: { amount: 1, idempotencyKey: 'shared' } };
    await (await start([cap], { store })).client.callTool(call);
    await (await start([cap], { store, auth: { ...admin, userId: 'bob' } })).client.callTool(call);
    await (await start([cap], { store, auth: { ...admin, tenantId: 't2' } })).client.callTool(call);
    expect(sideEffects).toHaveLength(3);
  });

  it('_meta key wins over the argument', async () => {
    const sideEffects: string[] = [];
    const { client } = await start([chargeCapability(sideEffects)]);
    await client.callTool({
      name: 'billing.charge',
      arguments: { amount: 3, idempotencyKey: 'from-arg' },
      _meta: { 'dev.plumbus/idempotency-key': 'from-meta' },
    });
    // Same key as the _meta value, sent as the argument: replays.
    const replay = await client.callTool({
      name: 'billing.charge',
      arguments: { amount: 3, idempotencyKey: 'from-meta' },
    });
    expect(payload(replay)).toEqual({ chargeId: 'ch_1', amount: 3 });
    expect(sideEffects).toHaveLength(1);
    // The argument value was ignored, so it is still unused.
    await client.callTool({
      name: 'billing.charge',
      arguments: { amount: 3, idempotencyKey: 'from-arg' },
    });
    expect(sideEffects).toHaveLength(2);
  });

  describe("commit: 'transactional'", () => {
    /** Accepted at startup; the refusals below happen before anything is stored. */
    const durable = (): IdempotencyStore => ({
      claim: () => Promise.reject(new Error('claimed')),
      complete: async () => {},
      abort: async () => {},
      completeInTransaction: async () => true,
    });

    it('refuses to start with the default or another in-memory store', async () => {
      const strict = [chargeCapability([], { commit: 'transactional' })];
      await expect(start(strict)).rejects.toThrow(/billing\.charge.*in-memory/);
      await expect(start(strict, { store: createInMemoryIdempotencyStore() })).rejects.toThrow(
        IdempotencyConfigError,
      );
      await expect(start(strict, { store: durable() })).resolves.toBeDefined();
    });

    it('refuses a call whose two keys differ, and accepts equal ones', async () => {
      const { client } = await start([chargeCapability([], { commit: 'transactional' })], {
        store: durable(),
      });
      const call = (argument: string) =>
        client.callTool({
          name: 'billing.charge',
          arguments: { amount: 1, idempotencyKey: argument },
          _meta: { 'dev.plumbus/idempotency-key': 'meta' },
        });
      const different = await call('argument');
      expect(different.isError).toBe(true);
      expect(payload(different)).toMatchObject({ code: 'validation' });
      expect(payload(different).message).toContain('different keys');
      // Equal keys get past that check: this test server has no database transaction.
      expect(payload(await call('meta'))).toMatchObject({ code: 'internal' });
    });
  });

  it('strips the argument before validation (strict input schemas still accept it)', async () => {
    const sideEffects: string[] = [];
    const { client } = await start([chargeCapability(sideEffects, { strict: true })]);
    const res = await client.callTool({
      name: 'billing.charge',
      arguments: { amount: 4, idempotencyKey: 'strict' },
    });
    expect(res.isError).toBeFalsy();
    expect(sideEffects).toHaveLength(1);
  });

  it('mode: required without a key returns an isError validation result', async () => {
    const sideEffects: string[] = [];
    const { client } = await start([chargeCapability(sideEffects)]);
    const res = await client.callTool({ name: 'billing.charge', arguments: { amount: 1 } });
    expect(res.isError).toBe(true);
    expect(payload(res).code).toBe('validation');
    expect(payload(res).message).toContain('idempotencyKey');
    expect(sideEffects).toHaveLength(0);
  });

  it('mode: optional runs every call without a key (keys are never derived from input)', async () => {
    const sideEffects: string[] = [];
    const { client } = await start([chargeCapability(sideEffects, { mode: 'optional' })]);
    await client.callTool({ name: 'billing.charge', arguments: { amount: 1 } });
    await client.callTool({ name: 'billing.charge', arguments: { amount: 1 } });
    expect(sideEffects).toHaveLength(2);
  });

  it('rejects a non-string key', async () => {
    const { client } = await start([chargeCapability([])]);
    const res = await client.callTool({
      name: 'billing.charge',
      arguments: { amount: 1, idempotencyKey: 42 },
    });
    expect(res.isError).toBe(true);
    expect(payload(res).code).toBe('validation');
  });

  it('refuses to start when an idempotent tool already has an idempotencyKey field', () => {
    const colliding = defineCapability({
      name: 'collide',
      domain: 'billing',
      description: 'Collides',
      kind: 'action',
      exposeAs: ['mcp'],
      access: { roles: ['admin'] },
      idempotency: { mode: 'optional' },
      input: z.object({ idempotencyKey: z.string() }),
      output: z.object({ ok: z.boolean() }),
      effects,
      handler: async () => ({ ok: true }),
    });
    const registry = new CapabilityRegistry();
    registry.register(colliding);
    const config = {
      registry,
      db: {} as McpServerConfig['db'],
      authAdapter: { authenticate: async () => null },
      createDependencies: (auth: AuthContext) => ({ auth, data: {} as never }),
    } satisfies McpServerConfig;
    expect(() => createMcpServer(config)).toThrow(IdempotencyConfigError);
    expect(() => createMcpServer(config)).toThrow(/idempotencyKey/);
  });

  it('warns once in production when idempotent tools use the in-memory store', () => {
    vi.stubEnv('PLUMBUS_ENV', '');
    vi.stubEnv('NODE_ENV', 'production');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const registry = new CapabilityRegistry();
    registry.register(chargeCapability([]));
    const base = {
      registry,
      db: {} as McpServerConfig['db'],
      authAdapter: { authenticate: async () => null },
      createDependencies: (auth: AuthContext) => ({ auth, data: {} as never }),
    } satisfies McpServerConfig;
    const durable: IdempotencyStore = {
      claim: async () => ({ status: 'new' }),
      complete: async () => {},
      abort: async () => {},
    };
    createMcpServer({ ...base, idempotencyStore: durable });
    expect(warn).not.toHaveBeenCalled();
    createMcpServer(base);
    createMcpServer({ ...base, idempotencyStore: createInMemoryIdempotencyStore() });
    const warnings = warn.mock.calls.filter((c) => String(c[0]).includes('in-memory idempotency'));
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.[0])).toContain('billing.charge');
  });

  it('refuses keys from anonymous callers when the policy is required', async () => {
    const sideEffects: string[] = [];
    const publicCharge = defineCapability({
      ...chargeCapability(sideEffects),
      access: { public: true },
    });
    const server = await createTestMcpServer({ capabilities: [publicCharge] });
    servers.push(server);
    const { client } = server;
    const res = await client.callTool({
      name: 'billing.charge',
      arguments: { amount: 1, idempotencyKey: 'anon' },
    });
    expect(res.isError).toBe(true);
    expect(payload(res).code).toBe('unauthorized');
    expect(sideEffects).toHaveLength(0);
  });

  it('ignores the key of an anonymous caller when the policy is optional, as HTTP does', async () => {
    const sideEffects: string[] = [];
    const publicCharge = defineCapability({
      ...chargeCapability(sideEffects, { mode: 'optional', strict: true }),
      access: { public: true },
    });
    const store = createInMemoryIdempotencyStore();
    const claim = vi.spyOn(store, 'claim');
    const server = await createTestMcpServer({
      capabilities: [publicCharge],
      idempotencyStore: store,
    });
    servers.push(server);
    const call = { name: 'billing.charge', arguments: { amount: 1, idempotencyKey: 'anon' } };
    const first = await server.client.callTool(call);
    const second = await server.client.callTool(call);
    // Runs every time (no deduplication), and the key is stripped before strict validation.
    expect(first.isError).toBeFalsy();
    expect(second.isError).toBeFalsy();
    expect(payload(first)).toEqual({ chargeId: 'ch_1', amount: 1 });
    expect(payload(second)).toEqual({ chargeId: 'ch_2', amount: 1 });
    expect(sideEffects).toHaveLength(2);
    expect(claim).not.toHaveBeenCalled();
  });

  it('a key used over HTTP first replays the stored result over MCP (shared store)', async () => {
    const sideEffects: string[] = [];
    const store = createInMemoryIdempotencyStore();
    const cap = chargeCapability(sideEffects);
    const auth: AuthContext = { ...admin, scopes: [], provider: 'jwt' };
    const routeConfig: RouteGeneratorConfig = {
      db: {} as RouteGeneratorConfig['db'],
      authAdapter: { authenticate: async (header) => (header ? auth : null) },
      createDependencies: (a) => ({
        auth: a,
        data: {} as never,
        events: mockEvents(),
        flows: mockFlows(),
        ai: mockAI(),
        audit: mockAudit(),
        logger: mockLogger(),
        config: {},
      }),
    };
    const app = Fastify();
    registerApiRoutes(app, routeConfig, [cap], { idempotencyStore: store });
    await app.ready();
    const http = await app.inject({
      method: 'POST',
      url: '/api/v1/charges',
      headers: { authorization: 'Bearer ada', 'idempotency-key': 'cross-transport' },
      payload: { amount: 7 },
    });
    await app.close();
    expect(http.statusCode).toBe(200);

    const { client } = await start([cap], { store });
    const res = await client.callTool({
      name: 'billing.charge',
      arguments: { amount: 7, idempotencyKey: 'cross-transport' },
    });
    expect(payload(res)).toEqual(http.json().data);
    expect(sideEffects).toHaveLength(1);
  });

  it('hashes the input as received on both transports when the schema transforms it', async () => {
    const store = createInMemoryIdempotencyStore();
    const seen: number[] = [];
    const cap = defineCapability({
      name: 'charge',
      domain: 'billing',
      description: 'Charge a card',
      kind: 'action',
      exposeAs: ['mcp', 'api'],
      api: { operationId: 'charge', method: 'POST', path: '/charges' },
      access: { roles: ['admin'] },
      idempotency: { mode: 'optional' },
      input: z.object({ amount: z.number().transform((n) => n + 1) }),
      output: z.object({ chargeId: z.string(), amount: z.number() }),
      effects,
      handler: async (_ctx, args) => {
        seen.push(args.amount);
        return { chargeId: `ch_${seen.length}`, amount: args.amount };
      },
    });
    const auth: AuthContext = { ...admin, scopes: [], provider: 'jwt' };
    const routeConfig: RouteGeneratorConfig = {
      db: {} as RouteGeneratorConfig['db'],
      authAdapter: { authenticate: async (header) => (header ? auth : null) },
      createDependencies: (a) => ({
        auth: a,
        data: {} as never,
        events: mockEvents(),
        flows: mockFlows(),
        ai: mockAI(),
        audit: mockAudit(),
        logger: mockLogger(),
        config: {},
      }),
    };
    const app = Fastify();
    registerApiRoutes(app, routeConfig, [cap], { idempotencyStore: store });
    await app.ready();
    const post = (headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url: '/api/v1/charges',
        headers: { authorization: 'Bearer ada', ...headers },
        payload: { amount: 7 },
      });
    const plain = await post({});
    const keyed = await post({ 'idempotency-key': 'transformed' });
    await app.close();
    expect(plain.statusCode).toBe(200);
    expect(keyed.statusCode).toBe(200);
    // The keyed HTTP call hands the handler exactly what an unkeyed one does.
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(seen[0]);

    const { client } = await start([cap], { store });
    const res = await client.callTool({
      name: 'billing.charge',
      arguments: { amount: 7, idempotencyKey: 'transformed' },
    });
    expect(res.isError).toBeFalsy();
    expect(payload(res)).toEqual(keyed.json().data);
    expect(seen).toHaveLength(2);
  });
});
