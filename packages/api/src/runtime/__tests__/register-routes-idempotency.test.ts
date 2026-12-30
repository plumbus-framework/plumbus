import {
  type AuthContext,
  buildIdempotencyStoreKey,
  createInMemoryIdempotencyStore,
  defineCapability,
  type IdempotencyStore,
  type RouteGeneratorConfig,
} from '@plumbus/core';
import { mockAudit, mockEvents, mockFlows, mockLogger, mockAI } from '@plumbus/core/testing';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { registerApiRoutes } from '../register-routes.js';

const principals: Record<string, AuthContext> = {
  'Bearer ada': { userId: 'ada', tenantId: 't1', roles: ['admin'], scopes: [], provider: 'jwt' },
  'Bearer bob': { userId: 'bob', tenantId: 't1', roles: ['admin'], scopes: [], provider: 'jwt' },
  'Bearer ada-t2': {
    userId: 'ada',
    tenantId: 't2',
    roles: ['admin'],
    scopes: [],
    provider: 'jwt',
  },
};

function routeConfig(audit = mockAudit()): RouteGeneratorConfig {
  return {
    db: {} as RouteGeneratorConfig['db'],
    authAdapter: { authenticate: async (header) => (header ? (principals[header] ?? null) : null) },
    createDependencies: (auth) => ({
      auth,
      data: {} as never,
      events: mockEvents(),
      flows: mockFlows(),
      ai: mockAI(),
      audit,
      logger: mockLogger(),
      config: {},
    }),
  };
}

function chargeCapability(
  mode: 'required' | 'optional',
  sideEffects: string[],
  api: { header?: string; required?: boolean } = {},
) {
  return defineCapability({
    name: 'charge',
    kind: 'action',
    domain: 'billing',
    description: 'Charge a card',
    input: z.object({ amount: z.number() }),
    output: z.object({ chargeId: z.string(), amount: z.number() }),
    effects: { data: [], events: [], external: [], ai: false },
    access: { roles: ['admin'] },
    idempotency: { mode, ttl: '1h' },
    exposeAs: ['api'],
    api: {
      operationId: 'charge',
      method: 'POST',
      path: '/charges',
      ...(api.header !== undefined
        ? { idempotency: { required: api.required ?? false, header: api.header } }
        : {}),
    },
    handler: async (_ctx, input) => {
      sideEffects.push(`charge-${sideEffects.length + 1}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { chargeId: `ch_${sideEffects.length}`, amount: input.amount };
    },
  });
}

describe('registerApiRoutes — capability idempotency policy', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  async function setup(
    mode: 'required' | 'optional',
    options: {
      store?: IdempotencyStore;
      api?: { header?: string; required?: boolean };
      audit?: ReturnType<typeof mockAudit>;
    } = {},
  ) {
    const sideEffects: string[] = [];
    app = Fastify();
    registerApiRoutes(
      app,
      routeConfig(options.audit),
      [chargeCapability(mode, sideEffects, options.api)],
      { idempotencyStore: options.store ?? createInMemoryIdempotencyStore() },
    );
    await app.ready();
    return sideEffects;
  }

  function charge(headers: Record<string, string>, amount = 10) {
    return app.inject({ method: 'POST', url: '/api/v1/charges', headers, payload: { amount } });
  }

  it('requires the default Idempotency-Key header for mode: required', async () => {
    const sideEffects = await setup('required');
    const res = await charge({ authorization: 'Bearer ada' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('Idempotency-Key');
    expect(sideEffects).toHaveLength(0);
  });

  it('lost response then retry: one side effect, same result, original + replay audit', async () => {
    const audit = mockAudit();
    const sideEffects = await setup('required', { audit });
    const headers = { authorization: 'Bearer ada', 'idempotency-key': 'retry-1' };

    // First response is "lost": the client never reads it and retries with the same key.
    await charge(headers);
    const retry = await charge(headers);

    expect(retry.statusCode).toBe(200);
    expect(retry.json().data).toEqual({ chargeId: 'ch_1', amount: 10 });
    expect(sideEffects).toEqual(['charge-1']);

    const capabilityRows = audit.records.filter((r) => r.eventType === 'capability.billing.charge');
    expect(capabilityRows).toHaveLength(2);
    expect(capabilityRows[0]?.metadata?.idempotentReplay).toBeUndefined();
    expect(capabilityRows[1]?.metadata).toMatchObject({
      capability: 'billing.charge',
      outcome: 'success',
      idempotentReplay: true,
    });
    expect(capabilityRows[1]?.metadata?.correlationId).toBe(
      capabilityRows[0]?.metadata?.correlationId,
    );
    // The API-level audit row is written once, for the call that actually ran.
    expect(audit.records.filter((r) => r.eventType === 'api.charge')).toHaveLength(1);
  });

  it('runs concurrent duplicates once', async () => {
    const sideEffects = await setup('required');
    const headers = { authorization: 'Bearer ada', 'idempotency-key': 'concurrent' };
    const [a, b] = await Promise.all([charge(headers), charge(headers)]);
    expect(a.json().data).toEqual(b.json().data);
    expect(sideEffects).toHaveLength(1);
  });

  it('returns 409 idempotency_conflict for the same key with a different body', async () => {
    const sideEffects = await setup('required');
    const headers = { authorization: 'Bearer ada', 'idempotency-key': 'conflict' };
    expect((await charge(headers, 10)).statusCode).toBe(200);
    const res = await charge(headers, 99);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('idempotency_conflict');
    expect(sideEffects).toHaveLength(1);
  });

  it('runs the same key independently for another user or tenant', async () => {
    const sideEffects = await setup('required');
    await charge({ authorization: 'Bearer ada', 'idempotency-key': 'shared' });
    await charge({ authorization: 'Bearer bob', 'idempotency-key': 'shared' });
    await charge({ authorization: 'Bearer ada-t2', 'idempotency-key': 'shared' });
    expect(sideEffects).toHaveLength(3);
  });

  it('mode: optional runs every call without a key and deduplicates with one', async () => {
    const sideEffects = await setup('optional');
    await charge({ authorization: 'Bearer ada' });
    await charge({ authorization: 'Bearer ada' });
    expect(sideEffects).toHaveLength(2);
    await charge({ authorization: 'Bearer ada', 'idempotency-key': 'opt' });
    await charge({ authorization: 'Bearer ada', 'idempotency-key': 'opt' });
    expect(sideEffects).toHaveLength(3);
  });

  it('api.idempotency decides the header and requiredness over the policy', async () => {
    const sideEffects = await setup('required', {
      api: { header: 'X-Request-Key', required: false },
    });
    // Not required over HTTP even though the capability policy says required.
    expect((await charge({ authorization: 'Bearer ada' })).statusCode).toBe(200);
    // The default header is not read; the custom one is.
    await charge({ authorization: 'Bearer ada', 'idempotency-key': 'k' });
    expect(sideEffects).toHaveLength(2);
    await charge({ authorization: 'Bearer ada', 'x-request-key': 'k' });
    await charge({ authorization: 'Bearer ada', 'x-request-key': 'k' });
    expect(sideEffects).toHaveLength(3);
  });

  it('a required: false route without a capability policy ignores the key for a signed-in caller', async () => {
    const sideEffects: string[] = [];
    app = Fastify();
    const plain = defineCapability({
      ...chargeCapability('optional', sideEffects, {
        header: 'Idempotency-Key',
        required: false,
      }),
      idempotency: undefined,
    });
    registerApiRoutes(app, routeConfig(), [plain], {
      idempotencyStore: createInMemoryIdempotencyStore(),
    });
    await app.ready();
    const headers = { authorization: 'Bearer ada', 'idempotency-key': 'repeat' };
    const first = await charge(headers);
    const second = await charge(headers);
    // As in 0.3.1: the handler runs every time.
    expect(first.json().data).toEqual({ chargeId: 'ch_1', amount: 10 });
    expect(second.json().data).toEqual({ chargeId: 'ch_2', amount: 10 });
    expect(sideEffects).toHaveLength(2);
  });

  it('a required: false route with a capability policy replays a repeated key', async () => {
    const sideEffects = await setup('optional', {
      api: { header: 'Idempotency-Key', required: false },
    });
    const headers = { authorization: 'Bearer ada', 'idempotency-key': 'repeat' };
    const first = await charge(headers);
    const second = await charge(headers);
    expect(second.json().data).toEqual(first.json().data);
    expect(sideEffects).toHaveLength(1);
  });

  it('stores results under the canonical capability name, shared with other transports', async () => {
    const store = createInMemoryIdempotencyStore();
    const sideEffects = await setup('required', { store });
    await charge({ authorization: 'Bearer ada', 'idempotency-key': 'shared-store' });
    const claim = await store.claim(
      buildIdempotencyStoreKey('billing.charge', { userId: 'ada', tenantId: 't1' }, 'shared-store'),
      // Any hash: we only check the key exists (conflict means a record is there).
      'other-hash',
      { userId: 'ada', tenantId: 't1' },
    );
    expect(claim.status).toBe('conflict');
    expect(sideEffects).toHaveLength(1);
  });
});

describe('registerApiRoutes — anonymous callers on public idempotent routes', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  async function setupPublic(apiRequired: boolean | undefined) {
    const sideEffects: string[] = [];
    app = Fastify();
    const cap = defineCapability({
      name: 'subscribe',
      kind: 'action',
      domain: 'newsletter',
      description: 'Subscribe to the newsletter',
      input: z.object({ email: z.string() }),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { public: true },
      exposeAs: ['api'],
      api: {
        operationId: 'subscribe',
        method: 'POST',
        path: '/subscribe',
        ...(apiRequired !== undefined
          ? { idempotency: { required: apiRequired, header: 'Idempotency-Key' } }
          : {}),
      },
      handler: async () => {
        sideEffects.push('subscribed');
        return { ok: true };
      },
    });
    registerApiRoutes(app, routeConfig(), [cap], {
      idempotencyStore: createInMemoryIdempotencyStore(),
    });
    await app.ready();
    return sideEffects;
  }

  function subscribe(headers: Record<string, string>) {
    return app.inject({
      method: 'POST',
      url: '/api/v1/subscribe',
      headers,
      payload: { email: 'a@example.com' },
    });
  }

  it('ignores Idempotency-Key from an anonymous caller on a required: false route and runs', async () => {
    const sideEffects = await setupPublic(false);
    const first = await subscribe({ 'idempotency-key': 'anon-1' });
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toEqual({ ok: true });
    // No dedup for anonymous callers: the key is ignored, as in 0.3.1.
    expect((await subscribe({ 'idempotency-key': 'anon-1' })).statusCode).toBe(200);
    expect(sideEffects).toEqual(['subscribed', 'subscribed']);
  });

  it('keeps 0.3.1 behavior on a required route: missing key 400, anonymous with key 401', async () => {
    const sideEffects = await setupPublic(true);
    expect((await subscribe({})).statusCode).toBe(400);
    const res = await subscribe({ 'idempotency-key': 'anon-2' });
    expect(res.statusCode).toBe(401);
    expect(sideEffects).toHaveLength(0);
  });
});

describe('registerApiRoutes — single-pass input validation', () => {
  let app: FastifyInstance;

  afterEach(async () => {
    await app?.close();
  });

  it('calls input.safeParse exactly once for idempotent NEW, REPLAY, invalid input, and non-idempotent POSTs', async () => {
    let parseCount = 0;
    const baseSchema = z.object({ amount: z.number().positive(), note: z.string() });
    const origSafeParse = baseSchema.safeParse.bind(baseSchema);
    const trackedSchema = Object.create(baseSchema) as typeof baseSchema;
    trackedSchema.safeParse = ((...args: Parameters<typeof origSafeParse>) => {
      parseCount += 1;
      return origSafeParse(...args);
    }) as typeof baseSchema.safeParse;

    const cap = defineCapability({
      name: 'payOnce',
      kind: 'action',
      domain: 'billing',
      input: trackedSchema,
      output: z.object({ ok: z.boolean(), amount: z.number() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      idempotency: { mode: 'optional', ttl: '1h' },
      exposeAs: ['api'],
      api: { operationId: 'payOnce', method: 'POST', path: '/pay-once' },
      handler: async (_ctx, input) => ({ ok: true, amount: input.amount }),
    });

    app = Fastify();
    registerApiRoutes(app, routeConfig(), [cap], {
      idempotencyStore: createInMemoryIdempotencyStore(),
    });
    await app.ready();

    // Idempotent NEW: 1 parse
    parseCount = 0;
    const resNew = await app.inject({
      method: 'POST',
      url: '/api/v1/pay-once',
      headers: { authorization: 'Bearer ada', 'idempotency-key': 'k-1' },
      payload: { amount: 25, note: 'first' },
    });
    expect(resNew.statusCode).toBe(200);
    expect(parseCount).toBe(1);

    // Idempotent REPLAY: 1 parse
    parseCount = 0;
    const resReplay = await app.inject({
      method: 'POST',
      url: '/api/v1/pay-once',
      headers: { authorization: 'Bearer ada', 'idempotency-key': 'k-1' },
      payload: { amount: 25, note: 'first' },
    });
    expect(resReplay.statusCode).toBe(200);
    expect(parseCount).toBe(1);

    // Non-idempotent POST: 1 parse
    parseCount = 0;
    const resPlain = await app.inject({
      method: 'POST',
      url: '/api/v1/pay-once',
      headers: { authorization: 'Bearer ada' },
      payload: { amount: 30, note: 'plain' },
    });
    expect(resPlain.statusCode).toBe(200);
    expect(parseCount).toBe(1);

    // Invalid input: 1 parse and exact Zod validation details
    parseCount = 0;
    const resBad = await app.inject({
      method: 'POST',
      url: '/api/v1/pay-once',
      headers: { authorization: 'Bearer ada', 'idempotency-key': 'k-bad' },
      payload: { amount: -1, note: 123 },
    });
    expect(resBad.statusCode).toBe(400);
    expect(resBad.json().error.code).toBe('validation_failed');
    expect(resBad.json().error.details).toHaveLength(2);
    expect(parseCount).toBe(1);
  });

  it('runs transforming input schemas exactly once on both idempotent and non-idempotent routes', async () => {
    let transformRuns = 0;
    const cap = defineCapability({
      name: 'chargeDollars',
      kind: 'action',
      domain: 'billing',
      input: z.object({
        amount: z.number().transform((n) => {
          transformRuns += 1;
          return n * 100;
        }),
      }),
      output: z.object({ cents: z.number() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      idempotency: { mode: 'optional', ttl: '1h' },
      exposeAs: ['api'],
      api: { operationId: 'chargeDollars', method: 'POST', path: '/charge-dollars' },
      handler: async (_ctx, input) => ({ cents: input.amount }),
    });

    app = Fastify();
    registerApiRoutes(app, routeConfig(), [cap], {
      idempotencyStore: createInMemoryIdempotencyStore(),
    });
    await app.ready();

    // Non-idempotent POST: transform runs once (5 -> 500, not 50000).
    transformRuns = 0;
    const plain = await app.inject({
      method: 'POST',
      url: '/api/v1/charge-dollars',
      headers: { authorization: 'Bearer ada' },
      payload: { amount: 5 },
    });
    expect(plain.statusCode).toBe(200);
    expect(plain.json().data).toEqual({ cents: 500 });
    expect(transformRuns).toBe(1);

    // Idempotent NEW: transform runs once (7 -> 700, not 70000).
    transformRuns = 0;
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/charge-dollars',
      headers: { authorization: 'Bearer ada', 'idempotency-key': 'tx-1' },
      payload: { amount: 7 },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toEqual({ cents: 700 });
    expect(transformRuns).toBe(1);

    // Idempotent REPLAY: transform runs once to hash and replays 700.
    transformRuns = 0;
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/charge-dollars',
      headers: { authorization: 'Bearer ada', 'idempotency-key': 'tx-1' },
      payload: { amount: 7 },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toEqual({ cents: 700 });
    expect(transformRuns).toBe(1);
  });

  it('records a capability failure audit row on malformed live partner API requests (matching MCP/in-process)', async () => {
    const audit = mockAudit();
    const store = createInMemoryIdempotencyStore();
    const sideEffects: string[] = [];
    app = Fastify();
    registerApiRoutes(app, routeConfig(audit), [chargeCapability('optional', sideEffects)], {
      idempotencyStore: store,
    });
    await app.ready();

    // Non-idempotent malformed live request
    const plainBad = await app.inject({
      method: 'POST',
      url: '/api/v1/charges',
      headers: { authorization: 'Bearer ada' },
      payload: { amount: 'not-a-number' },
    });
    expect(plainBad.statusCode).toBe(400);
    expect(plainBad.json().error.code).toBe('validation_failed');

    // Idempotent malformed live request
    const idemBad = await app.inject({
      method: 'POST',
      url: '/api/v1/charges',
      headers: { authorization: 'Bearer ada', 'idempotency-key': 'bad-payload-key' },
      payload: { amount: 'still-not-a-number' },
    });
    expect(idemBad.statusCode).toBe(400);
    expect(idemBad.json().error.code).toBe('validation_failed');

    expect(sideEffects).toEqual([]);
    const failureAudits = audit.records.filter(
      (r) => r.eventType === 'capability.billing.charge' && r.metadata?.outcome === 'failure',
    );
    expect(failureAudits).toHaveLength(2);
    expect(
      failureAudits.every(
        (r) => (r.metadata?.error as { code?: string } | undefined)?.code === 'validation',
      ),
    ).toBe(true);
  });
});
