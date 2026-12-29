import { writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  defineCapability,
  type ApiTestConfig,
  type ExecutionContext,
  type RouteGeneratorConfig,
} from '@plumbus/core';
import { createTestAuth, mockAudit } from '@plumbus/core/testing';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type ApiManifest,
  type ApiManifestEntry,
  buildDefaultManifest,
} from '../../manifest/index.js';
import { createInMemoryIdempotencyStore } from '../idempotency.js';
import { registerApiRoutes } from '../register-routes.js';
import { testRouteConfig } from './route-config.js';

function buildRouteConfig(): RouteGeneratorConfig {
  return testRouteConfig(
    async (header) =>
      header ? createTestAuth({ roles: ['admin'], scopes: ['refunds:read'] }) : null,
    mockAudit(),
  );
}

const approveEntry: ApiManifestEntry = {
  capability: 'billing.approveRefund',
  operationId: 'approveRefund',
  method: 'POST',
  path: '/refunds/{refundId}/approve',
  idempotency: { required: true, header: 'Idempotency-Key' },
  test: { enabled: true, modes: ['validate-only', 'safe-reply'], defaultMode: 'safe-reply' },
};

const manifest: ApiManifest = {
  apiVersion: 'plumbus.dev/v1',
  name: 'test-api',
  basePath: '/api/v1',
  expose: [
    {
      capability: 'billing.getRefund',
      operationId: 'getRefund',
      method: 'GET',
      path: '/refunds/{refundId}',
    },
    approveEntry,
  ],
};

describe('registerApiRoutes', () => {
  let app: ReturnType<typeof Fastify>;
  let handlerExecuted = false;
  let tmpDir: string | undefined;

  afterEach(async () => {
    handlerExecuted = false;
    if (app) {
      await app.close();
    }
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  async function setupCaps({
    routeConfig = buildRouteConfig(),
    scopes,
    fixturePath,
    fixtureData,
    testOverride,
  }: {
    routeConfig?: RouteGeneratorConfig;
    scopes?: string[];
    fixturePath?: string;
    fixtureData?: unknown;
    testOverride?: ApiTestConfig;
  } = {}) {
    if (fixturePath) {
      tmpDir = await mkdtemp(join(tmpdir(), 'plumbus-api-test-'));
      if (fixtureData !== undefined) {
        await mkdir(join(tmpDir, 'fixtures'));
        await writeFile(join(tmpDir, fixturePath), JSON.stringify(fixtureData));
      }
    }

    const getRefund = defineCapability({
      name: 'getRefund',
      kind: 'query',
      domain: 'billing',
      input: z.object({ refundId: z.string() }),
      output: z.object({ refundId: z.string(), status: z.string() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      exposeAs: ['api'],
      api: {
        operationId: 'getRefund',
        method: 'GET',
        path: '/refunds/{refundId}',
        auth: scopes ? { scopes } : undefined,
      },
      handler: async (_ctx, input) => {
        handlerExecuted = true;
        return { refundId: input.refundId, status: 'live' };
      },
    });

    const approveRefund = defineCapability({
      name: 'approveRefund',
      kind: 'action',
      domain: 'billing',
      input: z.object({ refundId: z.string() }),
      output: z.object({ refundId: z.string(), status: z.string() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      exposeAs: ['api'],
      api: {
        operationId: 'approveRefund',
        method: 'POST',
        path: '/refunds/{refundId}/approve',
        test: {
          enabled: true,
          modes: ['validate-only', 'safe-reply'],
          defaultMode: 'safe-reply',
          safeReply: fixturePath ? { fixture: fixturePath } : undefined,
        },
      },
      handler: async (_ctx, input) => {
        handlerExecuted = true;
        return { refundId: input.refundId, status: 'approved-live' };
      },
    });

    app = Fastify();
    registerApiRoutes(app, routeConfig, [getRefund, approveRefund], {
      manifest: testOverride
        ? { ...manifest, expose: [{ ...approveEntry, test: testOverride }] }
        : manifest,
      appRoot: tmpDir,
      idempotencyStore: createInMemoryIdempotencyStore(),
    });
    await app.ready();
  }

  it('live request returns success envelope', async () => {
    await setupCaps();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds/r1',
      headers: { authorization: 'Bearer test' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.data.status).toBe('live');
    expect(body.data.refundId).toBe('r1');
    expect(body.meta.requestId).toBeDefined();
    expect(handlerExecuted).toBe(true);
  });

  it('coerces numeric GET query parameters', async () => {
    let receivedLimit: number | undefined;
    const listRefunds = defineCapability({
      name: 'listRefunds',
      kind: 'query',
      domain: 'billing',
      input: z.object({ limit: z.number() }),
      output: z.object({ items: z.array(z.string()) }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      exposeAs: ['api'],
      api: { operationId: 'listRefunds', method: 'GET', path: '/refunds' },
      handler: async (_ctx, input) => {
        receivedLimit = input.limit;
        return { items: ['a'] };
      },
    });

    app = Fastify();
    registerApiRoutes(app, buildRouteConfig(), [listRefunds]);
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds?limit=25',
      headers: { authorization: 'Bearer test' },
    });
    expect(res.statusCode).toBe(200);
    expect(receivedLimit).toBe(25);
  });

  it('missing auth returns 401 unauthenticated envelope', async () => {
    await setupCaps();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds/r1',
    });
    expect(res.statusCode).toBe(401);
    const body = res.json();
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('unauthenticated');
  });

  it('invalid auth header returns 401 unauthenticated', async () => {
    await setupCaps({ routeConfig: testRouteConfig(async () => null) });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds/r1',
      headers: { authorization: 'Bearer bad' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthenticated');
  });

  it('authenticated but forbidden role returns 403', async () => {
    await setupCaps({
      routeConfig: testRouteConfig(async () => createTestAuth({ roles: ['guest'], scopes: [] })),
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds/r1',
      headers: { authorization: 'Bearer test' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('forbidden');
  });

  it('test intent disabled returns test_intent_not_supported', async () => {
    await setupCaps();
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds/r1',
      headers: {
        authorization: 'Bearer test',
        'x-plumbus-intent': 'test',
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('test_intent_not_supported');
  });

  it('reports a missing test mode before enforcing idempotency', async () => {
    await setupCaps({ testOverride: { enabled: true, modes: [] } });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/refunds/r1/approve',
      headers: { authorization: 'Bearer test', 'x-plumbus-intent': 'test' },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      ok: false,
      error: {
        code: 'test_intent_not_supported',
        message: 'No test mode configured',
        requestId: expect.any(String),
      },
      meta: { apiVersion: 'v1' },
    });
    expect(handlerExecuted).toBe(false);
  });

  it('validate-only does not execute handler', async () => {
    await setupCaps();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/refunds/r1/approve',
      headers: {
        authorization: 'Bearer test',
        'x-plumbus-intent': 'test',
        'x-plumbus-test-mode': 'validate-only',
      },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().mode).toBe('validate-only');
    expect(res.json().data.valid).toBe(true);
    expect(handlerExecuted).toBe(false);
  });

  it('safe-reply returns fixture without executing handler', async () => {
    await setupCaps({
      fixturePath: 'fixtures/approve.json',
      fixtureData: { refundId: '123', status: 'approved' },
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/refunds/r1/approve',
      headers: {
        authorization: 'Bearer test',
        'x-plumbus-intent': 'test',
      },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('approved');
    expect(handlerExecuted).toBe(false);
  });

  it('safe-reply rejects schema-mismatched fixture', async () => {
    await setupCaps({ fixturePath: 'fixtures/bad.json', fixtureData: { wrong: true } });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/refunds/r1/approve',
      headers: {
        authorization: 'Bearer test',
        'x-plumbus-intent': 'test',
      },
      payload: {},
    });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      ok: false,
      error: {
        code: 'internal_error',
        message: 'An internal error occurred',
        requestId: expect.any(String),
      },
      meta: { apiVersion: 'v1' },
    });
  });

  it('missing required idempotency header → validation_failed', async () => {
    await setupCaps();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/refunds/r1/approve',
      headers: { authorization: 'Bearer test' },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('validation_failed');
  });

  it('missing api scope returns 403 missing_scope', async () => {
    await setupCaps({
      routeConfig: testRouteConfig(async () => createTestAuth({ roles: ['admin'], scopes: [] })),
      scopes: ['refunds:read'],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds/r1',
      headers: { authorization: 'Bearer test' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toEqual({
      code: 'missing_scope',
      message: 'Access denied',
      requestId: expect.any(String),
    });
  });

  it('explicit tenantId in query returns tenant_boundary_violation', async () => {
    const cap = defineCapability({
      name: 'listRefunds',
      kind: 'query',
      domain: 'billing',
      input: z.object({ tenantId: z.string().optional(), limit: z.number().optional() }),
      output: z.object({ items: z.array(z.string()) }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'] },
      exposeAs: ['api'],
      api: { operationId: 'listRefunds', method: 'GET', path: '/refunds' },
      handler: async () => ({ items: [] }),
    });

    app = Fastify();
    registerApiRoutes(app, buildRouteConfig(), [cap], {
      manifest: {
        ...buildDefaultManifest([cap]),
        policy: { tenantRouting: { mode: 'auth-context', forbidExplicitTenantInput: true } },
      },
    });
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds?tenantId=explicit',
      headers: { authorization: 'Bearer test' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('tenant_boundary_violation');
  });

  it('test intent without auth returns 401', async () => {
    await setupCaps();
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/refunds/r1/approve',
      headers: { 'x-plumbus-intent': 'test' },
      payload: {},
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthenticated');
  });

  it('manifest test override disables inline test', async () => {
    await setupCaps({
      fixturePath: 'fixtures/approve.json',
      fixtureData: { refundId: '123', status: 'approved' },
      testOverride: { enabled: false, modes: ['validate-only'] },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/refunds/r1/approve',
      headers: { authorization: 'Bearer test', 'x-plumbus-intent': 'test' },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('test_intent_not_supported');
  });

  it('missing fixture returns structured envelope not raw 500', async () => {
    const fixturePath = 'fixtures/missing.json';
    await setupCaps({
      fixturePath,
      testOverride: { enabled: true, modes: ['safe-reply'], safeReply: { fixture: fixturePath } },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/refunds/r1/approve',
      headers: { authorization: 'Bearer test', 'x-plumbus-intent': 'test' },
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().ok).toBe(false);
    expect(res.json().error.code).toBe('not_found');
    expect(res.json().error.message).toBe('Test fixture not found');
  });

  async function setupIdempotentRefunds(
    key: string,
    approve: () => Promise<string>,
    domains = ['billing'],
  ) {
    const caps = domains.map((domain) =>
      defineCapability({
        name: 'approveRefund',
        kind: 'action',
        domain,
        input: z.object({ refundId: z.string() }),
        output: z.object({ refundId: z.string(), status: z.string() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['admin'] },
        exposeAs: ['api'],
        api: {
          operationId: `${domain}ApproveRefund`,
          method: 'POST',
          path: `/${domain}/refunds/{refundId}/approve`,
        },
        handler: async (_ctx, { refundId }) => ({ refundId, status: await approve() }),
      }),
    );
    const refundManifest = buildDefaultManifest(caps);
    for (const entry of refundManifest.expose) {
      entry.idempotency = { required: true, header: 'Idempotency-Key' };
    }
    app = Fastify();
    registerApiRoutes(app, buildRouteConfig(), caps, {
      manifest: refundManifest,
      idempotencyStore: createInMemoryIdempotencyStore(),
    });
    await app.ready();

    return (domain = 'billing') =>
      app.inject({
        method: 'POST',
        url: `/api/v1/${domain}/refunds/r1/approve`,
        headers: { authorization: 'Bearer test', 'idempotency-key': key },
        payload: {},
      });
  }

  it('isolates the same principal and key by canonical capability name', async () => {
    let callCount = 0;
    const send = await setupIdempotentRefunds('shared-key', async () => `call-${++callCount}`, [
      'billing',
      'orders',
    ]);
    expect((await send('billing')).json().data.status).toBe('call-1');
    expect((await send('orders')).json().data.status).toBe('call-2');
    expect((await send('billing')).json().data.status).toBe('call-1');
    expect(callCount).toBe(2);
  });

  it('replays the first result when only the manifest requires idempotency', async () => {
    let callCount = 0;
    const send = await setupIdempotentRefunds('key-1', async () => `call-${++callCount}`);
    const first = await send();
    const retry = await send();
    expect(first.statusCode).toBe(200);
    expect(retry.statusCode).toBe(200);
    expect(first.json().data).toEqual({ refundId: 'r1', status: 'call-1' });
    expect(retry.json().data).toEqual(first.json().data);
    expect(callCount).toBe(1);
  });

  it('rejects escaped safe-reply fixture paths at runtime', async () => {
    const fixturePath = '../outside.json';
    await setupCaps({
      fixturePath,
      testOverride: { enabled: true, modes: ['safe-reply'], safeReply: { fixture: fixturePath } },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/refunds/r1/approve',
      headers: { authorization: 'Bearer test', 'x-plumbus-intent': 'test' },
      payload: {},
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.message).toBe(
      'Test fixture path must be relative and stay within the application root',
    );
  });

  it('concurrent duplicate gets a retryable 409 when the first idempotent request fails', async () => {
    let callCount = 0;
    const send = await setupIdempotentRefunds('fail-key', async () => {
      callCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      throw new Error('handler failed');
    });
    const [first, second] = await Promise.all([send(), send()]);

    const statuses = [first.statusCode, second.statusCode].sort();
    // The first request fails (500); the duplicate waiting on it gets a retryable conflict
    // instead of silently running the handler a second time.
    expect(statuses).toEqual([409, 500]);
    expect(first.json().ok).toBe(false);
    expect(second.json().ok).toBe(false);
    expect(callCount).toBe(1);

    // A retry after the failure runs again: failed results are never stored.
    const retry = await send();
    expect(retry.statusCode).toBe(500);
    expect(callCount).toBe(2);
  });

  it('public endpoint with required idempotency rejects anonymous principal', async () => {
    const store = createInMemoryIdempotencyStore();
    let callCount = 0;
    const cap = defineCapability({
      name: 'publicApprove',
      kind: 'action',
      domain: 'billing',
      input: z.object({ refundId: z.string() }),
      output: z.object({ refundId: z.string(), status: z.string() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { public: true },
      exposeAs: ['api'],
      api: {
        operationId: 'publicApprove',
        method: 'POST',
        path: '/refunds/{refundId}/public-approve',
      },
      handler: async (_ctx, input) => {
        callCount += 1;
        return { refundId: input.refundId, status: `call-${callCount}` };
      },
    });

    app = Fastify();
    registerApiRoutes(app, buildRouteConfig(), [cap], {
      manifest: {
        ...manifest,
        expose: [
          {
            capability: 'billing.publicApprove',
            operationId: 'publicApprove',
            method: 'POST',
            path: '/refunds/{refundId}/public-approve',
            idempotency: { required: true, header: 'Idempotency-Key' },
          },
        ],
      },
      idempotencyStore: store,
    });
    await app.ready();

    const headers = { 'idempotency-key': 'anon-key' };
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/refunds/r1/public-approve',
      headers,
      payload: {},
    });
    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/refunds/r1/public-approve',
      headers,
      payload: {},
    });

    expect(first.statusCode).toBe(401);
    expect(first.json().error.code).toBe('unauthenticated');
    expect(second.statusCode).toBe(401);
    expect(second.json().error.code).toBe('unauthenticated');
    expect(callCount).toBe(0);
  });

  it('public capability with test enabled rejects test intent at runtime', async () => {
    const cap = defineCapability({
      name: 'publicPing',
      kind: 'query',
      domain: 'billing',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { public: true },
      exposeAs: ['api'],
      api: {
        operationId: 'publicPing',
        method: 'GET',
        path: '/public-ping',
        test: { enabled: true, modes: ['validate-only'] },
      },
      handler: async () => ({ ok: true }),
    });

    const routeConfig = testRouteConfig(async () =>
      createTestAuth({ userId: 'synthetic-user', roles: [], scopes: [] }),
    );
    app = Fastify();
    registerApiRoutes(app, routeConfig, [cap]);
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/public-ping',
      headers: {
        authorization: 'Bearer test',
        'x-plumbus-intent': 'test',
        'x-plumbus-test-mode': 'validate-only',
      },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('test_intent_not_supported');
    expect(res.json().error.message).toContain('public');
  });

  it('concurrent idempotent POSTs execute handler only once', async () => {
    let callCount = 0;
    const send = await setupIdempotentRefunds('concurrent-key', async () => {
      callCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return `call-${callCount}`;
    });
    const [first, second] = await Promise.all([send(), send()]);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(first.json().data).toEqual(second.json().data);
    expect(callCount).toBe(1);
  });
});

describe('registerApiRoutes requestAuthenticator', () => {
  let app: ReturnType<typeof Fastify>;

  afterEach(async () => {
    if (app) {
      await app.close();
    }
  });

  function buildSessionRouteConfig(
    authenticator: NonNullable<RouteGeneratorConfig['requestAuthenticator']>,
  ): RouteGeneratorConfig {
    return {
      ...testRouteConfig(async () => {
        throw new Error('authAdapter should not be called when requestAuthenticator is set');
      }),
      requestAuthenticator: authenticator,
    };
  }

  async function mountGetRefund(routeConfig: RouteGeneratorConfig) {
    const getRefund = defineCapability({
      name: 'getRefund',
      kind: 'query',
      domain: 'billing',
      input: z.object({ refundId: z.string() }),
      output: z.object({
        refundId: z.string(),
        userId: z.string().optional(),
        tenantId: z.string().optional(),
      }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { roles: ['admin'], scopes: ['refunds:read'], tenantScoped: true },
      exposeAs: ['api'],
      api: {
        operationId: 'getRefund',
        method: 'GET',
        path: '/refunds/{refundId}',
      },
      handler: async (ctx, input) => ({
        refundId: input.refundId,
        userId: ctx.auth.userId,
        tenantId: ctx.auth.tenantId,
      }),
    });

    app = Fastify();
    registerApiRoutes(app, routeConfig, [getRefund]);
    await app.ready();
  }

  it('authenticates cookie session via requestAuthenticator into ctx.auth', async () => {
    await mountGetRefund(
      buildSessionRouteConfig({
        authenticate: async () => ({
          status: 'authenticated',
          auth: createTestAuth({
            userId: 'session-user',
            roles: ['admin'],
            scopes: ['refunds:read'],
            tenantId: 'tenant-42',
            provider: 'oidc',
          }),
        }),
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds/r1',
      headers: { cookie: 'session=abc', 'x-csrf-token': 'csrf' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({
      refundId: 'r1',
      userId: 'session-user',
      tenantId: 'tenant-42',
    });
  });

  it('returns 401 unauthenticated for anonymous session on protected partner route', async () => {
    await mountGetRefund(
      buildSessionRouteConfig({
        authenticate: async () => ({ status: 'anonymous' }),
      }),
    );

    const res = await app.inject({ method: 'GET', url: '/api/v1/refunds/r1' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthenticated');
  });

  it('returns 403 csrf_failed from requestAuthenticator', async () => {
    await mountGetRefund(
      buildSessionRouteConfig({
        authenticate: async () => ({ status: 'invalid', code: 'csrf_failed' }),
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds/r1',
      headers: { cookie: 'session=abc' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('csrf_failed');
  });

  it('returns 503 authentication_unavailable from requestAuthenticator', async () => {
    await mountGetRefund(
      buildSessionRouteConfig({
        authenticate: async () => ({
          status: 'unavailable',
          code: 'authentication_unavailable',
        }),
      }),
    );

    const res = await app.inject({ method: 'GET', url: '/api/v1/refunds/r1' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('authentication_unavailable');
  });

  it('keeps JWT authAdapter path when requestAuthenticator is undefined', async () => {
    await mountGetRefund(buildRouteConfig());
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds/r1',
      headers: { authorization: 'Bearer test' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().ok).toBe(true);
  });

  function publicPing(handler: (ctx: ExecutionContext) => Promise<{ ok: boolean }>) {
    return defineCapability({
      name: 'ping',
      kind: 'query',
      domain: 'billing',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { public: true },
      exposeAs: ['api'],
      api: { operationId: 'ping', method: 'GET', path: '/ping' },
      handler,
    });
  }

  it('does not share anonymous auth arrays across public requests', async () => {
    const seen: Array<{ auth: { roles: string[] }; rolesAtEntry: string[] }> = [];
    const publicCap = publicPing(async (ctx) => {
      seen.push({ auth: ctx.auth, rolesAtEntry: [...ctx.auth.roles] });
      ctx.auth.roles.push('mutated');
      return { ok: true };
    });

    app = Fastify();
    registerApiRoutes(
      app,
      buildSessionRouteConfig({
        authenticate: async () => ({ status: 'anonymous' }),
      }),
      [publicCap],
    );
    await app.ready();

    const first = await app.inject({ method: 'GET', url: '/api/v1/ping' });
    const second = await app.inject({ method: 'GET', url: '/api/v1/ping' });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.auth).not.toBe(seen[1]?.auth);
    expect(seen[0]?.rolesAtEntry).toEqual([]);
    expect(seen[1]?.rolesAtEntry).toEqual([]);
    expect(seen[0]?.auth.roles).toEqual(['mutated']);
  });

  it('returns 401 for invalid bearer under requestAuthenticator (Bearer fails closed)', async () => {
    await mountGetRefund(
      buildSessionRouteConfig({
        authenticate: async () => ({ status: 'invalid', code: 'invalid_authorization' }),
      }),
    );

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/refunds/r1',
      headers: { authorization: 'Bearer bad-token' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthenticated');
  });

  it('sets Set-Cookie clear header on anonymous result that carries clearCookieHeader', async () => {
    await mountGetRefund(
      buildSessionRouteConfig({
        authenticate: async () => ({
          status: 'anonymous',
          clearCookieHeader: 'plumbus_session=; HttpOnly; Path=/; Max-Age=0',
        }),
      }),
    );

    const res = await app.inject({ method: 'GET', url: '/api/v1/refunds/r1' });
    expect(res.statusCode).toBe(401);
    expect(res.headers['set-cookie']).toBe('plumbus_session=; HttpOnly; Path=/; Max-Age=0');
  });

  it('public route with requestAuthenticator returning invalid credentials returns 401', async () => {
    const publicCap = publicPing(async () => ({ ok: true }));

    app = Fastify();
    registerApiRoutes(
      app,
      buildSessionRouteConfig({
        authenticate: async () => ({ status: 'invalid', code: 'invalid_authorization' }),
      }),
      [publicCap],
    );
    await app.ready();

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/ping',
      headers: { authorization: 'Bearer bad-token' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('unauthenticated');
  });

  it('indexes manifest entries with first-match semantics across multiple capabilities', async () => {
    const capA = defineCapability({
      name: 'alpha',
      kind: 'query',
      domain: 'items',
      input: z.object({}),
      output: z.object({ which: z.string() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { public: true },
      exposeAs: ['api'],
      api: { operationId: 'getAlpha', method: 'GET', path: '/alpha' },
      handler: async () => ({ which: 'alpha' }),
    });
    const capB = defineCapability({
      name: 'beta',
      kind: 'query',
      domain: 'items',
      input: z.object({}),
      output: z.object({ which: z.string() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { public: true },
      exposeAs: ['api'],
      api: { operationId: 'getBeta', method: 'GET', path: '/beta' },
      handler: async () => ({ which: 'beta' }),
    });

    app = Fastify();
    registerApiRoutes(app, buildRouteConfig(), [capA, capB], {
      manifest: {
        apiVersion: 'plumbus.dev/v1',
        name: 'test-api',
        basePath: '/api/v1',
        expose: [
          {
            capability: 'items.alpha',
            operationId: 'getAlpha',
            method: 'GET',
            path: '/alpha-first',
          },
          {
            capability: 'items.alpha',
            operationId: 'getAlphaDup',
            method: 'GET',
            path: '/alpha-dup',
          },
          { capability: 'items.beta', operationId: 'getBeta', method: 'GET', path: '/beta' },
        ],
      },
    });
    await app.ready();

    const firstRes = await app.inject({ method: 'GET', url: '/api/v1/alpha-first' });
    expect(firstRes.statusCode).toBe(200);
    expect(firstRes.json().data).toEqual({ which: 'alpha' });

    const dupRes = await app.inject({ method: 'GET', url: '/api/v1/alpha-dup' });
    expect(dupRes.statusCode).toBe(404);

    const betaRes = await app.inject({ method: 'GET', url: '/api/v1/beta' });
    expect(betaRes.statusCode).toBe(200);
    expect(betaRes.json().data).toEqual({ which: 'beta' });
  });
});
