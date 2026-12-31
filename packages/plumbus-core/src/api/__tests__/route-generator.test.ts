import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { CapabilityContract } from '../../types/capability.js';
import type { IdempotencyStore } from '../idempotency.js';
import {
  registerAllRoutes,
  registerCapabilityRoute,
  registerStreamingRoute,
  resolveRequestLocale,
} from '../route-generator.js';

// ── Helpers ──

function makeCapability(overrides: Partial<CapabilityContract> = {}): CapabilityContract {
  return {
    name: 'getUser',
    kind: 'query',
    domain: 'users',
    input: z.object({ id: z.string() }),
    output: z.object({ id: z.string(), name: z.string() }),
    effects: { data: ['User'], events: [], external: [], ai: false },
    access: { roles: ['admin'] },
    handler: async (_ctx, input) => ({
      id: input.id,
      name: 'Test User',
    }),
    ...overrides,
  } as CapabilityContract;
}

function makeMockApp() {
  return {
    get: vi.fn(),
    post: vi.fn(),
  };
}

function makeMockConfig() {
  return {
    db: {
      execute: vi.fn(),
    } as unknown as PostgresJsDatabase,
    authAdapter: {
      authenticate: vi.fn().mockResolvedValue({
        userId: 'u1',
        roles: ['admin'],
        scopes: [],
        provider: 'test',
        tenantId: 'tenant-1',
      }),
    },
    createDependencies: vi.fn().mockReturnValue({
      auth: {
        userId: 'u1',
        roles: ['admin'],
        scopes: [],
        provider: 'test',
        tenantId: 'tenant-1',
      },
      data: {},
      audit: { record: vi.fn(async () => {}) },
    }),
  };
}

function makeMockRequest(query: Record<string, string> = {}, body?: Record<string, unknown>) {
  return {
    headers: { authorization: 'Bearer test-token' },
    query,
    body,
    ip: '127.0.0.1',
  };
}

function makeMockReply() {
  const reply = {
    status: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
    header: vi.fn().mockReturnThis(),
  };
  return reply;
}

// ── Tests ──

describe('registerCapabilityRoute', () => {
  it.each([
    'action',
    'job',
  ] as const)('refuses unauthorized %s input before schema parsing', async (kind) => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const input = z.object({ id: z.string() });
    const parse = vi.spyOn(input, 'safeParse');
    const cap = makeCapability({ kind, input, access: { roles: ['operator'] } });
    const publish = vi.fn();
    registerCapabilityRoute(app as any, cap, {
      ...config,
      ...(kind === 'job' ? { jobQueue: { publish } as any } : {}),
    });
    const handler = app.post.mock.calls[0]?.at(-1);
    const reply = makeMockReply();
    await handler(makeMockRequest({}, {}), reply);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(parse).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('registers a GET route for query capabilities', () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const cap = makeCapability({ kind: 'query' });

    registerCapabilityRoute(app as any, cap, config);

    expect(app.get).toHaveBeenCalledTimes(1);
    expect(app.post).not.toHaveBeenCalled();
    expect(app.get.mock.calls[0]?.[0]).toBe('/api/users/get-user');
  });

  it('registers a POST route for action capabilities', () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const cap = makeCapability({ kind: 'action', name: 'createUser' });

    registerCapabilityRoute(app as any, cap, config);

    expect(app.post).toHaveBeenCalledTimes(1);
    expect(app.get).not.toHaveBeenCalled();
    expect(app.post.mock.calls[0]?.[0]).toBe('/api/users/create-user');
  });

  it('registers a POST route for job capabilities', () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const cap = makeCapability({ kind: 'job', name: 'processReport' });

    registerCapabilityRoute(app as any, cap, config);

    expect(app.post).toHaveBeenCalledTimes(1);
    expect(app.post.mock.calls[0]?.[0]).toBe('/api/users/process-report');
  });

  it('registers snake_case capability names as kebab-case paths', () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const cap = makeCapability({
      kind: 'action',
      name: 'create_widget_order',
      domain: 'identity',
    });

    registerCapabilityRoute(app as any, cap, config);

    expect(app.post).toHaveBeenCalledTimes(1);
    expect(app.post.mock.calls[0]?.[0]).toBe('/api/identity/create-widget-order');
  });

  it('skips eventHandler capabilities', () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const cap = makeCapability({ kind: 'eventHandler', name: 'onUserCreated' });

    registerCapabilityRoute(app as any, cap, config);

    expect(app.get).not.toHaveBeenCalled();
    expect(app.post).not.toHaveBeenCalled();
  });
});

describe('job capability with jobQueue', () => {
  function makeJobSetup(
    authRoles: string[] = ['admin'],
    auth: { userId?: string; roles: string[] } | null = { userId: 'u1', roles: authRoles },
    capOverrides: Partial<CapabilityContract> = {},
  ) {
    const publish = vi.fn().mockResolvedValue(undefined);
    const authContext =
      auth === null
        ? { userId: undefined, roles: [], scopes: [], provider: 'anonymous' as const }
        : {
            userId: auth.userId ?? 'u1',
            roles: auth.roles,
            scopes: [],
            provider: 'test' as const,
            tenantId: 'tenant-1',
          };
    const config = {
      ...makeMockConfig(),
      db: {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([
              {
                id: 'job-test-id',
                capabilityDomain: 'users',
                capabilityName: 'processReport',
                status: 'queued',
              },
            ]),
          }),
        }),
      } as unknown as PostgresJsDatabase,
      authAdapter: {
        authenticate: vi.fn().mockResolvedValue(auth === null ? null : authContext),
      },
      jobQueue: { publish },
      createDependencies: vi.fn().mockReturnValue({
        auth: authContext,
        data: {},
        audit: { record: vi.fn(async () => {}) },
      }),
    };
    const cap = makeCapability({
      kind: 'job',
      name: 'processReport',
      input: z.object({ reportId: z.string() }),
      output: z.object({ ok: z.boolean() }),
      access: { roles: ['admin'] },
      handler: async () => ({ ok: true }),
      ...capOverrides,
    });
    const app = makeMockApp();
    registerCapabilityRoute(app as any, cap, config as any);
    const handler = app.post.mock.calls[0]?.at(-1);
    return { handler, publish, cap };
  }

  describe('declaring api.idempotency.required', () => {
    const idempotent = {
      api: { idempotency: { required: true, header: 'Idempotency-Key' } },
    } as Partial<CapabilityContract>;
    const keyed = (key: string, body: Record<string, unknown>) => ({
      ...makeMockRequest({}, body),
      headers: { authorization: 'Bearer test-token', 'idempotency-key': key },
    });

    it('queues the job once and replays the first job id for a retry with the same key', async () => {
      const { handler, publish } = makeJobSetup(['admin'], undefined, idempotent);
      const first = makeMockReply();
      await handler(keyed('k1', { reportId: 'r1' }), first);
      const retry = makeMockReply();
      await handler(keyed('k1', { reportId: 'r1' }), retry);
      expect(first.status).toHaveBeenCalledWith(202);
      expect(retry.status).toHaveBeenCalledWith(202);
      expect(publish).toHaveBeenCalledTimes(1);
      const firstBody = first.send.mock.calls[0]?.[0];
      expect(firstBody?.data?.status).toBe('accepted');
      expect(retry.send.mock.calls[0]?.[0]).toEqual(firstBody);
    });

    it('queues a second job for a different key', async () => {
      const { handler, publish } = makeJobSetup(['admin'], undefined, idempotent);
      await handler(keyed('k1', { reportId: 'r1' }), makeMockReply());
      await handler(keyed('k2', { reportId: 'r1' }), makeMockReply());
      expect(publish).toHaveBeenCalledTimes(2);
    });

    it('refuses a missing key without queueing the job', async () => {
      const { handler, publish } = makeJobSetup(['admin'], undefined, idempotent);
      const reply = makeMockReply();
      await handler(makeMockRequest({}, { reportId: 'r1' }), reply);
      expect(reply.status).toHaveBeenCalledWith(400);
      expect(reply.send.mock.calls[0]?.[0]?.error?.metadata?.reason).toBe(
        'idempotency-key-required',
      );
      expect(publish).not.toHaveBeenCalled();
    });

    it('answers 422 for the same key with different input and queues nothing new', async () => {
      const { handler, publish } = makeJobSetup(['admin'], undefined, idempotent);
      await handler(keyed('k1', { reportId: 'r1' }), makeMockReply());
      const reused = makeMockReply();
      await handler(keyed('k1', { reportId: 'r2' }), reused);
      expect(reused.status).toHaveBeenCalledWith(422);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('releases the key when queueing fails, so a retry queues the job', async () => {
      const { handler, publish } = makeJobSetup(['admin'], undefined, idempotent);
      publish.mockRejectedValueOnce(new Error('queue down'));
      // The dispatcher's own failure handling runs against the mocked db; any throw will do.
      await expect(handler(keyed('k1', { reportId: 'r1' }), makeMockReply())).rejects.toThrow();
      const retry = makeMockReply();
      await handler(keyed('k1', { reportId: 'r1' }), retry);
      expect(retry.status).toHaveBeenCalledWith(202);
      expect(publish).toHaveBeenCalledTimes(2);
    });
  });

  it('returns 403 and does not publish when unauthorized', async () => {
    const { handler, publish } = makeJobSetup(['viewer']);
    const reply = makeMockReply();
    await handler(makeMockRequest({}, { reportId: 'r1' }), reply);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(publish).not.toHaveBeenCalled();
  });

  it('returns 401 and does not publish for unauthenticated callers', async () => {
    const { handler, publish } = makeJobSetup(['admin'], null);
    const reply = makeMockReply();
    await handler(makeMockRequest({}, { reportId: 'r1' }), reply);
    expect(reply.status).toHaveBeenCalledWith(401);
    expect(publish).not.toHaveBeenCalled();
  });

  it('returns 400 and does not publish when input is invalid', async () => {
    const { handler, publish } = makeJobSetup();
    const reply = makeMockReply();
    await handler(makeMockRequest({}, {}), reply);
    expect(reply.status).toHaveBeenCalledWith(400);
    expect(publish).not.toHaveBeenCalled();
  });

  it('returns 202 and publishes when authorized with valid input', async () => {
    const { handler, publish } = makeJobSetup();
    const reply = makeMockReply();
    await handler(makeMockRequest({}, { reportId: 'r1' }), reply);
    expect(reply.status).toHaveBeenCalledWith(202);
    expect(publish).toHaveBeenCalledTimes(1);
    const envelope = publish.mock.calls[0]?.[0];
    expect(envelope?.payload?.input).toEqual({ reportId: 'r1' });
    expect(envelope?.payload?.jobExecutionId).toBeDefined();
    expect(envelope?.payload?.auth).toBeUndefined();
  });
});

describe('declared idempotency on the core /api surface', () => {
  function makeIdempotentSetup(
    options: {
      handler?: (input: { orderId: string }) => Promise<unknown>;
      authorize?: CapabilityContract['authorize'];
      ttl?: string;
      store?: IdempotencyStore;
    } = {},
  ) {
    const app = makeMockApp();
    const config = {
      ...makeMockConfig(),
      ...(options.store ? { idempotencyStore: options.store } : {}),
    };
    const handler = vi.fn(
      options.handler ??
        (async (input: { orderId: string }) => ({ orderId: input.orderId, created: true })),
    );
    const cap = makeCapability({
      kind: 'action',
      name: 'createOrder',
      input: z.object({ orderId: z.string() }),
      output: z.object({ orderId: z.string(), created: z.boolean() }),
      exposeAs: ['api'],
      api: {
        operationId: 'ordersCreate',
        method: 'POST',
        path: '/orders',
        idempotency: {
          required: true,
          header: 'Idempotency-Key',
          ...(options.ttl ? { ttl: options.ttl } : {}),
        },
      },
      authorize: options.authorize,
      handler: async (_ctx, input) => handler(input as { orderId: string }),
    } as Partial<CapabilityContract>);
    registerCapabilityRoute(app as any, cap, config as any);
    const route = app.post.mock.calls[0]?.at(-1);
    const request = (key: string | undefined, body: Record<string, unknown>) => ({
      headers: { authorization: 'Bearer test-token', ...(key ? { 'idempotency-key': key } : {}) },
      query: {},
      body,
      ip: '127.0.0.1',
    });
    return { route, handler, request, config };
  }

  it('answers 409 with Retry-After while another request holds the key', async () => {
    const store: IdempotencyStore = {
      kind: 'database',
      claim: vi.fn(async () => ({ status: 'in-progress' as const, retryAfterSeconds: 7 })),
      complete: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
    };
    const { route, handler, request, config } = makeIdempotentSetup({ store });
    const reply = makeMockReply();
    await route(request('busy', { orderId: 'o1' }), reply);
    expect(reply.status).toHaveBeenCalledWith(409);
    expect(reply.header).toHaveBeenCalledWith('retry-after', '7');
    expect(reply.send.mock.calls[0]?.[0]?.error?.metadata?.reason).toBe('idempotency-in-progress');
    expect(handler).not.toHaveBeenCalled();
    // The key is kept on the database the request's capability writes to.
    expect(vi.mocked(store.claim).mock.calls[0]?.[3]).toMatchObject({
      database: config.db,
      plane: 'spine',
    });
  });

  it('records a non-transactional success after the capability returns', async () => {
    const store: IdempotencyStore = {
      kind: 'database',
      claim: vi.fn(async () => ({ status: 'new' as const })),
      complete: vi.fn(async () => {}),
      completeInTransaction: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
    };
    const { route, request } = makeIdempotentSetup({ store });
    const reply = makeMockReply();
    await route(request('k-plain', { orderId: 'o1' }), reply);
    expect(reply.status).toHaveBeenCalledWith(200);
    // The mock context has no transaction runner: the completion cannot share one.
    expect(store.completeInTransaction).not.toHaveBeenCalled();
    expect(store.complete).toHaveBeenCalledWith(
      expect.any(String),
      { orderId: 'o1', created: true },
      expect.objectContaining({ plane: 'spine' }),
    );
  });

  it('refuses a state-changing call that carries no key', async () => {
    const { route, handler, request } = makeIdempotentSetup();
    const reply = makeMockReply();
    await route(request(undefined, { orderId: 'o1' }), reply);
    expect(reply.status).toHaveBeenCalledWith(400);
    expect(reply.send.mock.calls[0]?.[0]?.error?.metadata?.reason).toBe('idempotency-key-required');
    expect(handler).not.toHaveBeenCalled();
  });

  it('executes once and replays the stored answer for the same key and input', async () => {
    const { route, handler, request } = makeIdempotentSetup();
    const first = makeMockReply();
    await route(request('k1', { orderId: 'o1' }), first);
    const second = makeMockReply();
    await route(request('k1', { orderId: 'o1' }), second);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(first.status).toHaveBeenCalledWith(200);
    expect(second.status).toHaveBeenCalledWith(200);
    expect(second.send.mock.calls[0]?.[0]).toEqual(first.send.mock.calls[0]?.[0]);
  });

  it('rechecks input authorization on replay without executing the mutation again', async () => {
    let held = true;
    const authorize = vi.fn(async (ctx) => {
      if (!held) throw ctx.errors.forbidden('scope lost');
    });
    const { route, handler, request } = makeIdempotentSetup({ authorize });
    await route(request('resource-key', { orderId: 'o1' }), makeMockReply());
    held = false;
    const revoked = makeMockReply();
    await route(request('resource-key', { orderId: 'o1' }), revoked);
    expect(revoked.status).toHaveBeenCalledWith(403);
    expect(handler).toHaveBeenCalledTimes(1);
    held = true;
    const restored = makeMockReply();
    await route(request('resource-key', { orderId: 'o1' }), restored);
    expect(restored.status).toHaveBeenCalledWith(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(authorize).toHaveBeenCalledTimes(3);
  });

  it('rechecks current resource authority after waiting for an in-flight mutation', async () => {
    let held = true;
    let complete = () => {};
    let entered = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const { route, handler, request } = makeIdempotentSetup({
      authorize: async (ctx) => {
        if (!held) throw ctx.errors.forbidden('scope lost');
      },
      handler: async (input) => {
        entered();
        await pending;
        return { ...input, created: true };
      },
    });
    const first = route(request('wait-key', { orderId: 'o1' }), makeMockReply());
    await started;
    const duplicateReply = makeMockReply();
    const duplicate = route(request('wait-key', { orderId: 'o1' }), duplicateReply);
    // Let the duplicate enter its wait; the first execution is still deliberately blocked.
    await new Promise((resolve) => setTimeout(resolve, 0));
    held = false;
    complete();
    await Promise.all([first, duplicate]);
    expect(duplicateReply.status).toHaveBeenCalledWith(403);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('refuses a cached result when the same person now has different roles', async () => {
    const { route, handler, request, config } = makeIdempotentSetup();
    await route(request('role-key', { orderId: 'o1' }), makeMockReply());
    // Both authorities still pass the broad role gate; their result visibility can differ.
    const changed = {
      userId: 'u1',
      roles: ['admin', 'reviewer'],
      scopes: [],
      provider: 'test',
      tenantId: 'tenant-1',
    };
    config.authAdapter.authenticate.mockResolvedValue(changed);
    config.createDependencies.mockReturnValue({
      auth: changed,
      data: {},
      audit: { record: vi.fn(async () => {}) },
    });
    const reply = makeMockReply();
    await route(request('role-key', { orderId: 'o1' }), reply);
    // The authority is part of the request fingerprint: a different one is another payload.
    expect(reply.status).toHaveBeenCalledWith(422);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('refuses the same key with different input as unprocessable (422)', async () => {
    const { route, handler, request } = makeIdempotentSetup();
    await route(request('k2', { orderId: 'o1' }), makeMockReply());
    const reply = makeMockReply();
    await route(request('k2', { orderId: 'o2' }), reply);
    expect(reply.status).toHaveBeenCalledWith(422);
    expect(reply.send.mock.calls[0]?.[0]?.error?.metadata?.reason).toBe('idempotency-conflict');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('keys claims by principal, so another principal cannot replay or collide', async () => {
    const { route, handler, request, config } = makeIdempotentSetup();
    await route(request('k3', { orderId: 'o1' }), makeMockReply());
    const other = {
      userId: 'u2',
      roles: ['admin'],
      scopes: [],
      provider: 'test',
      tenantId: 'tenant-1',
    };
    config.authAdapter.authenticate.mockResolvedValueOnce(other);
    config.createDependencies.mockReturnValueOnce({
      auth: other,
      data: {},
      audit: { record: vi.fn(async () => {}) },
    });
    const reply = makeMockReply();
    await route(request('k3', { orderId: 'o1' }), reply);
    // A different principal with the same key is a different claim: executed, not replayed.
    expect(reply.status).toHaveBeenCalledWith(200);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('releases the key when execution fails, so a retry executes again', async () => {
    let attempts = 0;
    const { route, handler, request } = makeIdempotentSetup({
      handler: async (input) => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient');
        return { orderId: input.orderId, created: true };
      },
    });
    const failed = makeMockReply();
    await route(request('k4', { orderId: 'o1' }), failed);
    expect(failed.status).toHaveBeenCalledWith(500);
    const retried = makeMockReply();
    await route(request('k4', { orderId: 'o1' }), retried);
    expect(retried.status).toHaveBeenCalledWith(200);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('refuses an unauthorized caller as the executor does, before looking for a key', async () => {
    const { route, handler, request, config } = makeIdempotentSetup();
    const viewer = {
      userId: 'u9',
      roles: ['viewer'],
      scopes: [],
      provider: 'test',
      tenantId: 'tenant-1',
    };
    config.authAdapter.authenticate.mockResolvedValueOnce(viewer);
    config.createDependencies.mockReturnValueOnce({
      auth: viewer,
      data: {},
      audit: { record: vi.fn(async () => {}) },
    });
    const reply = makeMockReply();
    await route(request(undefined, { orderId: 'o1' }), reply);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it('answers invalid input with the executor’s own refusal and claims nothing', async () => {
    const { route, handler, request } = makeIdempotentSetup();
    const invalid = makeMockReply();
    await route(request('k5', {}), invalid);
    expect(invalid.status).toHaveBeenCalledWith(400);
    const valid = makeMockReply();
    await route(request('k5', { orderId: 'o1' }), valid);
    expect(valid.status).toHaveBeenCalledWith(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('refuses a body nested past the fingerprint depth cap as validation, not a RangeError', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const handler = vi.fn(async () => ({ ok: true }));
    const cap = makeCapability({
      kind: 'action',
      name: 'invokeAnything',
      input: z.object({ input: z.unknown() }),
      output: z.object({ ok: z.boolean() }),
      exposeAs: ['api'],
      api: {
        operationId: 'invokeAnything',
        method: 'POST',
        path: '/invoke',
        idempotency: { required: true, header: 'Idempotency-Key' },
      },
      handler: async () => handler(),
    } as Partial<CapabilityContract>);
    registerCapabilityRoute(app as any, cap, config as any);
    const route = app.post.mock.calls[0]?.at(-1);
    let deep: unknown = { leaf: true };
    for (let level = 0; level < 20_000; level += 1) deep = { a: [deep] };
    const reply = makeMockReply();
    await route(
      {
        headers: { authorization: 'Bearer test-token', 'idempotency-key': 'deep-1' },
        query: {},
        body: { input: deep },
        ip: '127.0.0.1',
      },
      reply,
    );
    expect(reply.status).toHaveBeenCalledWith(400);
    expect(reply.send.mock.calls[0]?.[0]?.error?.metadata?.reason).toBe('payload-too-deep');
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    ['anonymous', undefined],
    ['tenant-only (no user id)', 'tenant-1'],
  ])('refuses %s callers of a public idempotent capability instead of running unclaimed', async (_label, tenantId) => {
    const app = makeMockApp();
    const anonymous = {
      userId: undefined,
      roles: [],
      scopes: [],
      provider: 'anonymous',
      ...(tenantId ? { tenantId } : {}),
    };
    const store: IdempotencyStore = {
      kind: 'database',
      claim: vi.fn(async () => ({ status: 'new' as const })),
      complete: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
    };
    const config = {
      ...makeMockConfig(),
      idempotencyStore: store,
      authAdapter: { authenticate: vi.fn().mockResolvedValue(null) },
      createDependencies: vi.fn().mockReturnValue({
        auth: anonymous,
        data: {},
        audit: { record: vi.fn(async () => {}) },
      }),
    };
    const handler = vi.fn(async (input: { orderId: string }) => ({ ...input, created: true }));
    const cap = makeCapability({
      kind: 'action',
      name: 'createOrder',
      input: z.object({ orderId: z.string() }),
      output: z.object({ orderId: z.string(), created: z.boolean() }),
      access: { public: true },
      exposeAs: ['api'],
      api: {
        operationId: 'ordersCreate',
        method: 'POST',
        path: '/orders',
        idempotency: { required: true, header: 'Idempotency-Key' },
      },
      handler: async (_ctx, input) => handler(input as { orderId: string }),
    } as Partial<CapabilityContract>);
    registerCapabilityRoute(app as any, cap, config as any);
    const route = app.post.mock.calls[0]?.at(-1);
    for (const visitor of ['a', 'b']) {
      const reply = makeMockReply();
      await route(
        { headers: { 'idempotency-key': 'shared-key' }, query: {}, body: { orderId: visitor } },
        reply,
      );
      expect(reply.status).toHaveBeenCalledWith(401);
      expect(reply.header).toHaveBeenCalledWith('www-authenticate', 'Bearer');
      expect(reply.send.mock.calls[0]?.[0]?.error?.metadata?.reason).toBe(
        'idempotency-principal-required',
      );
    }
    // Neither executed nor claimed: no visitor can replay another's stored result.
    expect(handler).not.toHaveBeenCalled();
    expect(store.claim).not.toHaveBeenCalled();
  });

  it('leaves a capability that declares no idempotency exactly as it was', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const cap = makeCapability({
      kind: 'action',
      name: 'touch',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      handler: async () => ({ ok: true }),
    });
    registerCapabilityRoute(app as any, cap, config as any);
    const route = app.post.mock.calls[0]?.at(-1);
    const reply = makeMockReply();
    await route(makeMockRequest({}, {}), reply);
    expect(reply.status).toHaveBeenCalledWith(200);
  });
});

describe('registerStreamingRoute', () => {
  function makeStreamingSetup(
    authRoles: string[] = ['admin'],
    auth: { userId?: string; roles: string[] } | null = { userId: 'u1', roles: authRoles },
    extra: Record<string, unknown> = {},
  ) {
    const written: string[] = [];
    const reply = {
      header: vi.fn().mockReturnThis(),
      raw: {
        writeHead: vi.fn(),
        write: vi.fn((chunk: string) => {
          written.push(chunk);
        }),
        end: vi.fn(),
      },
    };
    const authContext =
      auth === null
        ? { userId: undefined, roles: [], scopes: [], provider: 'anonymous' as const }
        : {
            userId: auth.userId ?? 'u1',
            roles: auth.roles,
            scopes: [],
            provider: 'test' as const,
            tenantId: 'tenant-1',
          };
    const config = {
      ...makeMockConfig(),
      ...extra,
      authAdapter: {
        authenticate: vi.fn().mockResolvedValue(auth === null ? null : authContext),
      },
      createDependencies: vi.fn().mockReturnValue({
        auth: authContext,
        data: {},
        audit: { record: vi.fn(async () => {}) },
      }),
    };
    const cap = makeCapability({
      kind: 'action',
      name: 'streamChat',
      input: z.object({ prompt: z.string() }),
      output: z.object({ text: z.string() }),
      access: { roles: ['admin'] },
      handler: async () => ({ text: 'ok' }),
    });
    const streamHandler = vi.fn(async function* () {
      yield { type: 'token', content: 'hello' };
    });
    const app = makeMockApp();
    registerStreamingRoute(app as any, cap, config as any, streamHandler);
    const handler = app.post.mock.calls[0]?.at(-1);
    return { handler, reply, written, streamHandler };
  }

  it('emits a single error SSE event when unauthorized', async () => {
    const { handler, reply, written, streamHandler } = makeStreamingSetup(['viewer']);
    await handler(
      { headers: { authorization: 'Bearer t' }, body: { prompt: 'hi' }, ip: '127.0.0.1' },
      reply,
    );
    expect(streamHandler).not.toHaveBeenCalled();
    expect(written).toHaveLength(1);
    const payload = JSON.parse(written[0]?.replace(/^data: /, '').trim() ?? '{}');
    expect(payload.type).toBe('error');
    expect(reply.raw.end).toHaveBeenCalled();
  });

  it('emits a single error SSE event when unauthenticated', async () => {
    const { handler, reply, written, streamHandler } = makeStreamingSetup(['admin'], null);
    await handler({ headers: {}, body: { prompt: 'hi' }, ip: '127.0.0.1' }, reply);
    expect(streamHandler).not.toHaveBeenCalled();
    expect(written).toHaveLength(1);
    const payload = JSON.parse(written[0]?.replace(/^data: /, '').trim() ?? '{}');
    expect(payload.type).toBe('error');
    expect(reply.raw.end).toHaveBeenCalled();
  });

  it('emits a single error SSE event when input is invalid', async () => {
    const { handler, reply, written, streamHandler } = makeStreamingSetup();
    await handler({ headers: { authorization: 'Bearer t' }, body: {}, ip: '127.0.0.1' }, reply);
    expect(streamHandler).not.toHaveBeenCalled();
    expect(written).toHaveLength(1);
    const payload = JSON.parse(written[0]?.replace(/^data: /, '').trim() ?? '{}');
    expect(payload.type).toBe('error');
    expect(payload.error?.code).toBe('validation');
    expect(reply.raw.end).toHaveBeenCalled();
  });

  it('leaves the SSE error event and headers without a request id by default', async () => {
    const { handler, reply, written } = makeStreamingSetup(['viewer']);
    await handler(
      {
        headers: { authorization: 'Bearer t', 'x-request-id': 'edge-req-0006' },
        body: { prompt: 'hi' },
        ip: '127.0.0.1',
      },
      reply,
    );
    const payload = JSON.parse(written[0]?.replace(/^data: /, '').trim() ?? '{}');
    expect(payload.error).not.toHaveProperty('requestId');
    expect(reply.header).not.toHaveBeenCalled();
    expect(reply.raw.writeHead.mock.calls[0]?.[1]).not.toHaveProperty('x-request-id');
  });

  it('names the request id in SSE headers and error events under requestIds.expose', async () => {
    const { handler, reply, written } = makeStreamingSetup(['viewer'], undefined, {
      requestIds: { expose: true },
    });
    await handler(
      {
        headers: { authorization: 'Bearer t', 'x-request-id': 'edge-req-0006' },
        body: { prompt: 'hi' },
        ip: '127.0.0.1',
      },
      reply,
    );
    const payload = JSON.parse(written[0]?.replace(/^data: /, '').trim() ?? '{}');
    expect(payload.error.requestId).toBe('edge-req-0006');
    expect(reply.header).toHaveBeenCalledWith('x-request-id', 'edge-req-0006');
    expect(reply.raw.writeHead.mock.calls[0]?.[1]).toMatchObject({
      'x-request-id': 'edge-req-0006',
    });
  });

  it('runs streaming handler to completion with undefined ctx.signal by default on client disconnect', async () => {
    const written: string[] = [];
    let observedSignal: AbortSignal | undefined = new AbortController().signal;
    let completedAfterYield = false;

    const reply = {
      raw: {
        destroyed: false,
        writableEnded: false,
        writableFinished: false,
        writeHead: vi.fn(),
        write: vi.fn((chunk: string) => {
          written.push(chunk);
          // Simulate client disconnect right after first chunk
          reply.raw.destroyed = true;
          return true;
        }),
        end: vi.fn(),
        once: vi.fn(),
        off: vi.fn(),
      },
    };
    const authContext = {
      userId: 'u1',
      roles: ['admin'],
      scopes: [],
      provider: 'test' as const,
      tenantId: 'tenant-1',
    };
    const config = {
      ...makeMockConfig(),
      authAdapter: { authenticate: vi.fn().mockResolvedValue(authContext) },
      createDependencies: vi.fn().mockReturnValue({
        auth: authContext,
        data: {},
        audit: { record: vi.fn(async () => {}) },
      }),
    };
    const cap = makeCapability({
      kind: 'action',
      name: 'streamDefaultComplete',
      input: z.object({ prompt: z.string() }),
      output: z.object({ text: z.string() }),
      access: { roles: ['admin'] },
      handler: async () => ({ text: 'ok' }),
    });
    const streamHandler = vi.fn(async function* (ctx: { signal?: AbortSignal }) {
      observedSignal = ctx.signal;
      yield { type: 'token', content: 'first' };
      yield { type: 'token', content: 'second-skipped-write' };
      completedAfterYield = true;
    });
    const app = makeMockApp();
    registerStreamingRoute(app as any, cap, config as any, streamHandler as any);
    const handler = app.post.mock.calls[0]?.[1];

    await handler(
      { headers: { authorization: 'Bearer t' }, body: { prompt: 'hi' }, ip: '127.0.0.1' },
      reply,
    );

    expect(written).toHaveLength(1);
    expect(observedSignal).toBeUndefined();
    expect(completedAfterYield).toBe(true);
  });

  it('aborts ctx.signal and closes upstream async iterator on disconnect when abortOnDisconnect is true', async () => {
    const closeListeners: Array<() => void> = [];
    const written: string[] = [];
    let observedSignal: AbortSignal | undefined;
    let cleanedUp = false;
    let ranSecondYield = false;

    const reply = {
      raw: {
        destroyed: false,
        writableEnded: false,
        writableFinished: false,
        writeHead: vi.fn(),
        write: vi.fn((chunk: string) => {
          written.push(chunk);
          // Simulate client disconnect right after first chunk
          reply.raw.destroyed = true;
          for (const fn of [...closeListeners]) fn();
          return true;
        }),
        end: vi.fn(),
        once: vi.fn((evt: string, fn: () => void) => {
          if (evt === 'close') closeListeners.push(fn);
        }),
        off: vi.fn(),
      },
    };
    const authContext = {
      userId: 'u1',
      roles: ['admin'],
      scopes: [],
      provider: 'test' as const,
      tenantId: 'tenant-1',
    };
    const config = {
      ...makeMockConfig(),
      authAdapter: { authenticate: vi.fn().mockResolvedValue(authContext) },
      createDependencies: vi.fn().mockReturnValue({
        auth: authContext,
        data: {},
        audit: { record: vi.fn(async () => {}) },
      }),
    };
    const cap = makeCapability({
      kind: 'action',
      name: 'streamDisconnect',
      input: z.object({ prompt: z.string() }),
      output: z.object({ text: z.string() }),
      access: { roles: ['admin'] },
      handler: async () => ({ text: 'ok' }),
    });
    const streamHandler = vi.fn(async function* (ctx: { signal?: AbortSignal }) {
      observedSignal = ctx.signal;
      try {
        yield { type: 'token', content: 'first' };
        ranSecondYield = true;
        yield { type: 'token', content: 'second-should-not-write' };
      } finally {
        cleanedUp = true;
      }
    });
    const app = makeMockApp();
    registerStreamingRoute(app as any, cap, config as any, streamHandler as any, {
      abortOnDisconnect: true,
    });
    const handler = app.post.mock.calls[0]?.[1];

    await handler(
      { headers: { authorization: 'Bearer t' }, body: { prompt: 'hi' }, ip: '127.0.0.1' },
      reply,
    );

    expect(written).toHaveLength(1);
    expect(observedSignal?.aborted).toBe(true);
    expect(ranSecondYield).toBe(false);
    expect(cleanedUp).toBe(true);
  });

  it('runs upstream generator finally cleanup when a mid-stream write throws under default abortOnDisconnect', async () => {
    let cleanedUp = false;
    const reply = {
      raw: {
        destroyed: false,
        writableEnded: false,
        writableFinished: false,
        writeHead: vi.fn(),
        write: vi.fn(() => {
          throw new Error('socket write failed');
        }),
        end: vi.fn(),
        once: vi.fn(),
        off: vi.fn(),
      },
    };
    const authContext = {
      userId: 'u1',
      roles: ['admin'],
      scopes: [],
      provider: 'test' as const,
      tenantId: 'tenant-1',
    };
    const config = {
      ...makeMockConfig(),
      authAdapter: { authenticate: vi.fn().mockResolvedValue(authContext) },
      createDependencies: vi.fn().mockReturnValue({
        auth: authContext,
        data: {},
        audit: { record: vi.fn(async () => {}) },
      }),
    };
    const cap = makeCapability({
      kind: 'action',
      name: 'streamWriteThrow',
      input: z.object({ prompt: z.string() }),
      output: z.object({ text: z.string() }),
      access: { roles: ['admin'] },
      handler: async () => ({ text: 'ok' }),
    });
    const streamHandler = vi.fn(async function* () {
      try {
        yield { type: 'token', content: 'first' };
        yield { type: 'token', content: 'second' };
      } finally {
        cleanedUp = true;
      }
    });
    const app = makeMockApp();
    registerStreamingRoute(app as any, cap, config as any, streamHandler as any);
    const handler = app.post.mock.calls[0]?.[1];

    await expect(
      handler(
        { headers: { authorization: 'Bearer t' }, body: { prompt: 'hi' }, ip: '127.0.0.1' },
        reply,
      ),
    ).rejects.toThrow('socket write failed');

    expect(cleanedUp).toBe(true);
  });

  function makeSyncThrowSetup(streamHandler: unknown) {
    const written: string[] = [];
    const listeners = { on: 0, off: 0 };
    const reply = {
      raw: {
        destroyed: false,
        writableEnded: false,
        writableFinished: false,
        writeHead: vi.fn(),
        write: vi.fn((chunk: string) => {
          written.push(chunk);
          return true;
        }),
        end: vi.fn(() => {
          reply.raw.writableEnded = true;
        }),
        once: vi.fn(() => {
          listeners.on += 1;
        }),
        off: vi.fn(() => {
          listeners.off += 1;
        }),
      },
    };
    const authContext = {
      userId: 'u1',
      roles: ['admin'],
      scopes: [],
      provider: 'test' as const,
      tenantId: 'tenant-1',
    };
    const config = {
      ...makeMockConfig(),
      authAdapter: { authenticate: vi.fn().mockResolvedValue(authContext) },
      createDependencies: vi.fn().mockReturnValue({
        auth: authContext,
        data: {},
        audit: { record: vi.fn(async () => {}) },
      }),
    };
    const cap = makeCapability({
      kind: 'action',
      name: 'streamSyncThrow',
      input: z.object({ prompt: z.string() }),
      output: z.object({ text: z.string() }),
      access: { roles: ['admin'] },
      handler: async () => ({ text: 'ok' }),
    });
    const app = makeMockApp();
    registerStreamingRoute(app as any, cap, config as any, streamHandler as any, {
      abortOnDisconnect: true,
    });
    const handler = app.post.mock.calls[0]?.[1];
    const request = {
      headers: { authorization: 'Bearer t' },
      body: { prompt: 'hi' },
      ip: '127.0.0.1',
      raw: { once: vi.fn(), off: vi.fn() },
    };
    return { handler, reply, request, written, listeners };
  }

  it('turns a synchronous throw in the stream handler into a sanitized SSE error and ends the stream', async () => {
    const streamHandler = vi.fn(() => {
      throw new Error('db password=hunter2 leaked');
    });
    const { handler, reply, request, written } = makeSyncThrowSetup(streamHandler);

    await expect(handler(request, reply)).resolves.toBeUndefined();

    expect(streamHandler).toHaveBeenCalledTimes(1);
    expect(reply.raw.writeHead).toHaveBeenCalledWith(200, expect.anything());
    expect(written).toHaveLength(1);
    const payload = JSON.parse(written[0]?.replace(/^data: /, '').trim() ?? '{}');
    expect(payload).toMatchObject({ type: 'error', error: { code: 'internal' } });
    expect(written.join('')).not.toContain('hunter2');
    expect(reply.raw.end).toHaveBeenCalledTimes(1);
    // Disconnect listeners are removed.
    expect(request.raw.off).toHaveBeenCalledWith('aborted', expect.any(Function));
    expect(reply.raw.off).toHaveBeenCalledWith('close', expect.any(Function));
  });

  it('turns a synchronous throw while creating the iterator into a sanitized SSE error and ends the stream', async () => {
    const streamHandler = vi.fn(() => ({
      [Symbol.asyncIterator]() {
        throw new Error('iterator secret=s3cr3t');
      },
    }));
    const { handler, reply, request, written } = makeSyncThrowSetup(streamHandler);

    await expect(handler(request, reply)).resolves.toBeUndefined();

    expect(written).toHaveLength(1);
    const payload = JSON.parse(written[0]?.replace(/^data: /, '').trim() ?? '{}');
    expect(payload).toMatchObject({ type: 'error', error: { code: 'internal' } });
    expect(written.join('')).not.toContain('s3cr3t');
    expect(reply.raw.end).toHaveBeenCalledTimes(1);
    expect(reply.raw.off).toHaveBeenCalledWith('close', expect.any(Function));
  });

  it('handles a stream handler that returns a non-iterable without leaking the TypeError', async () => {
    const streamHandler = vi.fn(() => ({}));
    const { handler, reply, request, written } = makeSyncThrowSetup(streamHandler);
    await expect(handler(request, reply)).resolves.toBeUndefined();
    const payload = JSON.parse(written[0]?.replace(/^data: /, '').trim() ?? '{}');
    expect(payload).toMatchObject({ type: 'error', error: { code: 'internal' } });
    expect(reply.raw.end).toHaveBeenCalledTimes(1);
  });

  it('still calls iterator.return and ends the stream when next() rejects', async () => {
    const returned = vi.fn(async () => ({ done: true as const, value: undefined }));
    const streamHandler = vi.fn(() => ({
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            throw new Error('upstream secret=abc');
          },
          return: returned,
        };
      },
    }));
    const { handler, reply, request, written } = makeSyncThrowSetup(streamHandler);
    await expect(handler(request, reply)).resolves.toBeUndefined();
    expect(written.join('')).not.toContain('abc');
    expect(returned).toHaveBeenCalledTimes(1);
    expect(reply.raw.end).toHaveBeenCalledTimes(1);
  });
});

describe('registerAllRoutes', () => {
  it('registers routes for multiple capabilities', () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const caps = [
      makeCapability({ kind: 'query', name: 'getUser' }),
      makeCapability({ kind: 'action', name: 'createUser' }),
      makeCapability({ kind: 'eventHandler', name: 'onUserCreated' }),
    ];

    registerAllRoutes(app as any, caps, config);

    expect(app.get).toHaveBeenCalledTimes(1);
    expect(app.post).toHaveBeenCalledTimes(1);
  });
});

describe('action and job capabilities declared GET', () => {
  const getAction = (name: string, kind: CapabilityContract['kind'] = 'action') =>
    makeCapability({
      kind,
      name,
      input: z.object({ orderId: z.string() }),
      output: z.object({ orderId: z.string() }),
      handler: async (_ctx, input) => ({ orderId: (input as { orderId: string }).orderId }),
      api: { method: 'GET', idempotency: { required: true, header: 'Idempotency-Key' } },
    } as Partial<CapabilityContract>);
  const appWithLog = () => ({ ...makeMockApp(), log: { warn: vi.fn() } });

  it('registers them and warns, naming each one (the default)', () => {
    const app = appWithLog();
    registerAllRoutes(
      app as any,
      [
        getAction('cancelOrder'),
        getAction('rebuildIndex', 'job'),
        makeCapability({ kind: 'query', name: 'getUser', api: { method: 'GET' } }),
        makeCapability({ kind: 'action', name: 'createUser' }),
      ],
      makeMockConfig(),
    );
    expect(app.get).toHaveBeenCalledTimes(3);
    expect(app.log.warn).toHaveBeenCalledTimes(1);
    const [details, message] = app.log.warn.mock.calls[0] ?? [];
    expect(details.routes).toEqual([
      'GET /api/users/cancel-order (users.cancelOrder)',
      'GET /api/users/rebuild-index (users.rebuildIndex)',
    ]);
    expect(message).toContain('rejectActionsOverGet');
  });

  it('does not warn when no action or job is declared GET', () => {
    const app = appWithLog();
    registerAllRoutes(
      app as any,
      [
        makeCapability({ kind: 'query', name: 'getUser' }),
        makeCapability({ kind: 'action', name: 'createUser' }),
      ],
      makeMockConfig(),
    );
    expect(app.log.warn).not.toHaveBeenCalled();
  });

  it('refuses them under rejectActionsOverGet, registering nothing', () => {
    const app = appWithLog();
    let thrown: unknown;
    try {
      registerAllRoutes(
        app as any,
        [makeCapability({ kind: 'query', name: 'getUser' }), getAction('cancelOrder')],
        { ...makeMockConfig(), rejectActionsOverGet: true },
      );
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toMatchObject({
      code: 'validation',
      metadata: {
        reason: 'action-over-get',
        routes: ['GET /api/users/cancel-order (users.cancelOrder)'],
      },
    });
    expect(app.get).not.toHaveBeenCalled();
    expect(app.post).not.toHaveBeenCalled();
    expect(app.log.warn).not.toHaveBeenCalled();
  });

  it('applies declared idempotency to an action served as GET', async () => {
    const app = makeMockApp();
    registerCapabilityRoute(app as any, getAction('cancelOrder'), makeMockConfig() as any);
    const route = app.get.mock.calls[0]?.at(-1);
    const request = (key?: string) => ({
      headers: { authorization: 'Bearer test-token', ...(key ? { 'idempotency-key': key } : {}) },
      query: { orderId: 'o1' },
      ip: '127.0.0.1',
    });

    const refused = makeMockReply();
    await route(request(), refused);
    expect(refused.status).toHaveBeenCalledWith(400);
    expect(refused.send.mock.calls[0]?.[0]?.error?.metadata?.reason).toBe(
      'idempotency-key-required',
    );

    const accepted = makeMockReply();
    await route(request('k1'), accepted);
    expect(accepted.status).toHaveBeenCalledWith(200);
  });

  it('still serves a query declared GET without demanding the key', async () => {
    const app = makeMockApp();
    const query = makeCapability({
      kind: 'query',
      name: 'getUser',
      api: { method: 'GET', idempotency: { required: true, header: 'Idempotency-Key' } },
    } as Partial<CapabilityContract>);
    registerCapabilityRoute(app as any, query, makeMockConfig() as any);
    const route = app.get.mock.calls[0]?.at(-1);
    const reply = makeMockReply();
    await route(makeMockRequest({ id: '1' }), reply);
    expect(reply.status).toHaveBeenCalledWith(200);
  });
});

describe('HTTP correlation ID propagation', () => {
  it('sets correlationId on createDependencies deps from x-correlation-id', async () => {
    const app = makeMockApp();
    const deps = {
      auth: {
        userId: 'u1',
        roles: ['admin'],
        scopes: [],
        provider: 'test',
        tenantId: 'tenant-1',
      },
      data: {},
      audit: { record: vi.fn(async () => {}) },
    };
    const createDependencies = vi.fn().mockReturnValue(deps);
    const config = { ...makeMockConfig(), createDependencies };
    const cap = makeCapability({ kind: 'query' });

    registerCapabilityRoute(app as any, cap, config);

    const registeredHandler = app.get.mock.calls[0]?.at(-1);
    const request = {
      headers: {
        authorization: 'Bearer test-token',
        'x-correlation-id': 'corr-from-client',
      },
      query: { id: '1' },
      ip: '127.0.0.1',
    };
    const reply = makeMockReply();

    await registeredHandler(request, reply);

    expect(deps.correlationId).toBe('corr-from-client');
  });
});

describe('request ids off (the default)', () => {
  it('adds no header and no error.requestId to a refusal', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const cap = makeCapability({ kind: 'query', access: { roles: ['operator'] } });
    registerCapabilityRoute(app as any, cap, config);

    const handler = app.get.mock.calls[0]?.at(-1);
    const request = {
      ...makeMockRequest({ id: '1' }),
      headers: { authorization: 'Bearer t', 'x-request-id': 'edge-req-0001' },
    };
    const reply = makeMockReply();
    await handler(request, reply);

    expect(reply.header).not.toHaveBeenCalledWith('x-request-id', expect.anything());
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(reply.send.mock.calls[0]?.[0].error).not.toHaveProperty('requestId');
  });

  it('does not write a malformed proposed correlation id to the audit context', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const deps = config.createDependencies() as Record<string, unknown>;
    config.createDependencies.mockReturnValue(deps);
    const cap = makeCapability({ kind: 'query' });
    registerCapabilityRoute(app as any, cap, config);

    const handler = app.get.mock.calls[0]?.at(-1);
    const request = {
      ...makeMockRequest({ id: '1' }),
      headers: { authorization: 'Bearer t', 'x-correlation-id': 'bad id\nforged line' },
    };
    await handler(request, makeMockReply());

    expect(deps.correlationId).toBeUndefined();
  });

  it('passes no requestId to onCapabilityError', async () => {
    const app = makeMockApp();
    const onCapabilityError = vi.fn();
    const config = { ...makeMockConfig(), onCapabilityError };
    const cap = makeCapability({
      kind: 'query',
      handler: async () => {
        throw new Error('boom');
      },
    });
    registerCapabilityRoute(app as any, cap, config);

    const handler = app.get.mock.calls[0]?.at(-1);
    await handler(makeMockRequest({ id: '1' }), makeMockReply());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onCapabilityError.mock.calls[0]?.[0]).not.toHaveProperty('requestId');
  });
});

describe('request id on refusals and errors (requestIds.expose)', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const makeExposingConfig = () => ({ ...makeMockConfig(), requestIds: { expose: true } });

  it('names the request id in the header and the refusal body, and audits with it', async () => {
    const app = makeMockApp();
    const config = makeExposingConfig();
    const deps = config.createDependencies() as Record<string, unknown>;
    config.createDependencies.mockReturnValue(deps);
    const cap = makeCapability({ kind: 'query', access: { roles: ['operator'] } });
    registerCapabilityRoute(app as any, cap, config);

    const handler = app.get.mock.calls[0]?.at(-1);
    const request = {
      ...makeMockRequest({ id: '1' }),
      headers: { 'x-request-id': 'edge-req-0001' },
    };
    const reply = makeMockReply();
    await handler(request, reply);

    expect(reply.header).toHaveBeenCalledWith('x-request-id', 'edge-req-0001');
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(reply.send.mock.calls[0]?.[0].error.requestId).toBe('edge-req-0001');
    expect(deps.correlationId).toBe('edge-req-0001');
  });

  it('issues a UUID when the proposed id is malformed, and uses it everywhere', async () => {
    const app = makeMockApp();
    const config = makeExposingConfig();
    const cap = makeCapability({ kind: 'query' });
    registerCapabilityRoute(app as any, cap, config);

    const handler = app.get.mock.calls[0]?.at(-1);
    const request = {
      ...makeMockRequest({}),
      headers: { authorization: 'Bearer t', 'x-request-id': 'bad id\nforged' },
    };
    const reply = makeMockReply();
    await handler(request, reply);

    const header = reply.header.mock.calls.find(([name]) => name === 'x-request-id')?.[1];
    expect(header).toMatch(UUID);
    expect(reply.status).toHaveBeenCalledWith(400);
    expect(reply.send.mock.calls[0]?.[0].error.requestId).toBe(header);
  });

  it('passes the request id to onCapabilityError', async () => {
    const app = makeMockApp();
    const onCapabilityError = vi.fn();
    const config = { ...makeExposingConfig(), onCapabilityError };
    const cap = makeCapability({
      kind: 'query',
      handler: async () => {
        throw new Error('boom');
      },
    });
    registerCapabilityRoute(app as any, cap, config);

    const handler = app.get.mock.calls[0]?.at(-1);
    const request = {
      ...makeMockRequest({ id: '1' }),
      headers: { 'x-request-id': 'edge-req-0002' },
    };
    const reply = makeMockReply();
    await handler(request, reply);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(reply.status).toHaveBeenCalledWith(500);
    expect(reply.send.mock.calls[0]?.[0].error).toMatchObject({
      code: 'internal',
      requestId: 'edge-req-0002',
    });
    expect(onCapabilityError.mock.calls[0]?.[0].requestId).toBe('edge-req-0002');
  });
});

describe('GET query param coercion', () => {
  it('coerces numeric query params from strings to numbers', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const handlerSpy = vi.fn().mockResolvedValue({ items: [], total: 0 });
    const cap = makeCapability({
      kind: 'query',
      name: 'listItems',
      input: z.object({
        search: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      }),
      output: z.object({
        items: z.array(z.unknown()),
        total: z.number(),
      }),
      handler: handlerSpy,
    });

    registerCapabilityRoute(app as any, cap, config);

    // Simulate Fastify calling the registered GET handler
    const registeredHandler = app.get.mock.calls[0]?.at(-1);
    const request = makeMockRequest({ search: 'hello', limit: '25', offset: '0' });
    const reply = makeMockReply();

    await registeredHandler(request, reply);

    // Should succeed (200), not fail with 400 validation error
    expect(reply.status).toHaveBeenCalledWith(200);
    expect(handlerSpy).toHaveBeenCalled();
    const passedInput = handlerSpy.mock.calls[0]?.[1];
    expect(passedInput.limit).toBe(25);
    expect(passedInput.offset).toBe(0);
    expect(passedInput.search).toBe('hello');
  });

  it('coerces boolean query params from strings to booleans', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const handlerSpy = vi.fn().mockResolvedValue({ ok: true });
    const cap = makeCapability({
      kind: 'query',
      name: 'checkStatus',
      input: z.object({
        active: z.boolean().optional(),
        verbose: z.boolean().optional(),
      }),
      output: z.object({ ok: z.boolean() }),
      handler: handlerSpy,
    });

    registerCapabilityRoute(app as any, cap, config);

    const registeredHandler = app.get.mock.calls[0]?.at(-1);
    const request = makeMockRequest({ active: 'true', verbose: 'false' });
    const reply = makeMockReply();

    await registeredHandler(request, reply);

    expect(reply.status).toHaveBeenCalledWith(200);
    const passedInput = handlerSpy.mock.calls[0]?.[1];
    expect(passedInput.active).toBe(true);
    expect(passedInput.verbose).toBe(false);
  });

  it('leaves string query params as strings', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const handlerSpy = vi.fn().mockResolvedValue({ id: '1', name: 'Test' });
    const cap = makeCapability({
      kind: 'query',
      name: 'getUser',
      input: z.object({ id: z.string() }),
      output: z.object({ id: z.string(), name: z.string() }),
      handler: handlerSpy,
    });

    registerCapabilityRoute(app as any, cap, config);

    const registeredHandler = app.get.mock.calls[0]?.at(-1);
    const request = makeMockRequest({ id: 'abc-123' });
    const reply = makeMockReply();

    await registeredHandler(request, reply);

    expect(reply.status).toHaveBeenCalledWith(200);
    const passedInput = handlerSpy.mock.calls[0]?.[1];
    expect(passedInput.id).toBe('abc-123');
  });

  it('returns 400 for invalid non-numeric string in number field', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const cap = makeCapability({
      kind: 'query',
      name: 'listItems',
      input: z.object({
        limit: z.number().int().min(1).max(100),
      }),
      output: z.object({ items: z.array(z.unknown()) }),
      handler: vi.fn(),
    });

    registerCapabilityRoute(app as any, cap, config);

    const registeredHandler = app.get.mock.calls[0]?.at(-1);
    const request = makeMockRequest({ limit: 'notanumber' });
    const reply = makeMockReply();

    await registeredHandler(request, reply);

    // NaN stays as string "notanumber", Zod rejects it
    expect(reply.status).toHaveBeenCalledWith(400);
  });

  it('coerces default/nullable/refined query fields and rejects invalid booleans', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const handlerSpy = vi.fn().mockResolvedValue({ ok: true });
    const cap = makeCapability({
      kind: 'query',
      name: 'filteredSearch',
      input: z
        .object({
          page: z.number().int().default(1),
          count: z.number().nullable().optional(),
          includeArchived: z.boolean().default(false),
        })
        .refine((v) => v.page >= 1),
      output: z.object({ ok: z.boolean() }),
      handler: handlerSpy,
    });

    registerCapabilityRoute(app as any, cap, config);
    const registeredHandler = app.get.mock.calls[0]?.at(-1);

    const okReply = makeMockReply();
    await registeredHandler(
      makeMockRequest({ page: '3', count: '10', includeArchived: 'true' }),
      okReply,
    );
    expect(okReply.status).toHaveBeenCalledWith(200);
    expect(handlerSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ page: 3, count: 10, includeArchived: true }),
    );

    const badBoolReply = makeMockReply();
    await registeredHandler(makeMockRequest({ includeArchived: 'maybe' }), badBoolReply);
    expect(badBoolReply.status).toHaveBeenCalledWith(400);
  });

  it.each([
    {
      name: 'fields behind z.preprocess',
      input: z.object({
        page: z.preprocess((v) => v, z.number()),
        archived: z.preprocess((v) => v, z.boolean()).optional(),
      }),
      query: { page: '3', archived: 'false' },
      expected: { page: 3, archived: false },
    },
    {
      name: 'an object behind z.preprocess',
      input: z.preprocess((v) => v, z.object({ page: z.number(), archived: z.boolean() })),
      query: { page: '3', archived: 'true' },
      expected: { page: 3, archived: true },
    },
    {
      name: 'a number that is transformed',
      input: z.object({ page: z.number().transform((n) => n * 2) }),
      query: { page: '3' },
      expected: { page: 6 },
    },
    {
      name: 'a step that converts the string itself, next to a plain number',
      input: z.preprocess(
        (v) => ({ ...(v as object), on: (v as { on: unknown }).on === 'true' }),
        z.object({ on: z.boolean(), page: z.number() }),
      ),
      query: { on: 'true', page: '3' },
      expected: { on: true, page: 3 },
    },
    {
      name: 'a field that converts the string itself',
      input: z.object({ on: z.preprocess((v) => v === 'true', z.boolean()) }),
      query: { on: 'true' },
      expected: { on: true },
    },
  ])('converts query strings only where the schema refuses them: $name', async (entry) => {
    const app = makeMockApp();
    const handlerSpy = vi.fn().mockResolvedValue({ ok: true });
    const cap = makeCapability({
      kind: 'query',
      name: 'piped',
      input: entry.input,
      output: z.object({ ok: z.boolean() }),
      handler: handlerSpy,
    });
    registerCapabilityRoute(app as any, cap, makeMockConfig());
    const reply = makeMockReply();
    await app.get.mock.calls[0]?.at(-1)(makeMockRequest(entry.query), reply);
    expect(reply.status).toHaveBeenCalledWith(200);
    expect(handlerSpy).toHaveBeenCalledWith(expect.anything(), entry.expected);
  });

  it('copies null-prototype request.query into a plain object on no-coercion GET routes', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const handlerSpy = vi.fn().mockResolvedValue({ ok: true });
    const cap = makeCapability({
      kind: 'query',
      name: 'plainQueryPreprocess',
      input: z.preprocess(
        (value) => {
          if (!(value instanceof Object)) return null;
          const record = value as Record<string, unknown>;
          record.id = `${String(record.id)}-normalized`;
          record.injected = 'yes';
          return record;
        },
        z.object({
          id: z.string(),
          injected: z.string(),
        }),
      ),
      output: z.object({ ok: z.boolean() }),
      handler: handlerSpy,
    });

    registerCapabilityRoute(app as any, cap, config);
    const registeredHandler = app.get.mock.calls[0]?.at(-1);

    const nullProtoQuery = Object.assign(Object.create(null), { id: 'abc' }) as Record<
      string,
      string
    >;
    const reply = makeMockReply();
    await registeredHandler(makeMockRequest(nullProtoQuery), reply);

    expect(reply.status).toHaveBeenCalledWith(200);
    expect(handlerSpy).toHaveBeenCalledWith(expect.anything(), {
      id: 'abc-normalized',
      injected: 'yes',
    });
    expect(Object.getPrototypeOf(nullProtoQuery)).toBeNull();
    expect(nullProtoQuery.id).toBe('abc');
    expect('injected' in nullProtoQuery).toBe(false);
  });

  it('coerces a null-prototype request.query without changing it', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const handlerSpy = vi.fn().mockResolvedValue({ ok: true });
    const cap = makeCapability({
      kind: 'query',
      name: 'coercedQueryCopy',
      input: z.object({ id: z.string(), limit: z.number().optional() }),
      output: z.object({ ok: z.boolean() }),
      handler: handlerSpy,
    });

    registerCapabilityRoute(app as any, cap, config);
    const registeredHandler = app.get.mock.calls[0]?.at(-1);

    const coercedQuery = Object.assign(Object.create(null), { id: 'a', limit: '10' }) as Record<
      string,
      string
    >;
    const coercedReply = makeMockReply();
    await registeredHandler(makeMockRequest(coercedQuery), coercedReply);

    expect(coercedReply.status).toHaveBeenCalledWith(200);
    expect(handlerSpy).toHaveBeenLastCalledWith(expect.anything(), { id: 'a', limit: 10 });
    expect(Object.getPrototypeOf(coercedQuery)).toBeNull();
    expect(coercedQuery.limit).toBe('10');
  });
});

describe('onCapabilityError', () => {
  it.each([
    false,
    true,
  ])('reports the resolved request database for failures (idempotency: %s)', async (idempotent) => {
    const app = makeMockApp();
    const baseConfig = makeMockConfig();
    const tenantDb = { execute: vi.fn() } as unknown as PostgresJsDatabase;
    const onCapabilityError = vi.fn();
    const config = {
      ...baseConfig,
      onCapabilityError,
      resolveDependencies: async () => ({
        dependencies: baseConfig.createDependencies(),
        db: tenantDb,
      }),
    };
    const cap = makeCapability({
      kind: 'action',
      ...(idempotent && { api: { idempotency: { required: true } } }),
      handler: async (ctx) => {
        throw ctx.errors.conflict('Already taken');
      },
    });
    registerCapabilityRoute(app as any, cap, config);
    const request = makeMockRequest({}, { id: '1' });
    const reply = makeMockReply();
    await app.post.mock.calls[0]?.at(-1)(
      { ...request, headers: { ...request.headers, 'idempotency-key': 'attempt-1' } },
      reply,
    );

    expect(reply.status).toHaveBeenCalledWith(409);
    expect(onCapabilityError).toHaveBeenCalledTimes(1);
    expect(onCapabilityError).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'http', db: tenantDb, errorCode: 'conflict' }),
    );
  });

  it('fires with source http after the error response is sent', async () => {
    const app = makeMockApp();
    const onCapabilityError = vi.fn();
    const config = { ...makeMockConfig(), onCapabilityError };
    const cap = makeCapability({
      handler: async (ctx) => {
        throw ctx.errors.conflict('Already taken', { key: 'k1' });
      },
    });

    registerCapabilityRoute(app as any, cap, config);
    const reply = makeMockReply();
    await app.get.mock.calls[0]?.at(-1)(makeMockRequest({ id: '1' }), reply);

    expect(reply.status).toHaveBeenCalledWith(409);
    expect(onCapabilityError).toHaveBeenCalledTimes(1);
    expect(onCapabilityError).toHaveBeenCalledWith({
      capabilityName: 'getUser',
      domain: 'users',
      errorCode: 'conflict',
      errorMessage: 'Already taken',
      metadata: { key: 'k1' },
      userId: 'u1',
      tenantId: 'tenant-1',
      sourceIp: '127.0.0.1',
      userAgent: undefined,
      db: config.db,
      source: 'http',
    });
  });
});

describe('resolveRequestLocale', () => {
  it('prefers plumbus-ui-locale cookie over Accept-Language', () => {
    const locale = resolveRequestLocale(
      {
        cookie: 'plumbus-ui-locale=he; other=x',
        'accept-language': 'en-US,en;q=0.9',
      },
      { defaultLocale: 'en', supportedLocales: ['en', 'he'] },
    );
    expect(locale).toBe('he');
  });

  it('falls back to Accept-Language when cookie is absent', () => {
    const locale = resolveRequestLocale(
      { 'accept-language': 'he-IL,he;q=0.9,en;q=0.8' },
      { defaultLocale: 'en', supportedLocales: ['en', 'he'] },
    );
    expect(locale).toBe('he');
  });

  it('returns defaultLocale when no header matches', () => {
    const locale = resolveRequestLocale(
      { 'accept-language': 'fr-FR' },
      { defaultLocale: 'en', supportedLocales: ['en', 'he'] },
    );
    expect(locale).toBe('en');
  });

  it('prefers higher q-value when later in Accept-Language header', () => {
    const locale = resolveRequestLocale(
      { 'accept-language': 'en;q=0.8, he;q=0.9' },
      { defaultLocale: 'en', supportedLocales: ['en', 'he'] },
    );
    expect(locale).toBe('he');
  });

  it('preserves tie-breaking, invalid q handling, custom cookieName, and >8 locales', () => {
    // Equal q-values preserve left-to-right header order
    expect(
      resolveRequestLocale(
        { 'accept-language': 'he;q=0.9, en;q=0.9' },
        { defaultLocale: 'en', supportedLocales: ['en', 'he'] },
      ),
    ).toBe('he');

    // Invalid q parses as 0, losing to a valid lower positive q
    expect(
      resolveRequestLocale(
        { 'accept-language': 'en;q=bad, he;q=0.2' },
        { defaultLocale: 'en', supportedLocales: ['en', 'he'] },
      ),
    ).toBe('he');

    // Custom cookie name + unsupported cookie falls back to Accept-Language
    expect(
      resolveRequestLocale(
        { cookie: 'my-locale=es', 'accept-language': 'en' },
        { defaultLocale: 'en', supportedLocales: ['en', 'es'], cookieName: 'my-locale' },
      ),
    ).toBe('es');
    expect(
      resolveRequestLocale(
        { cookie: 'my-locale=zz', 'accept-language': 'es-MX;q=0.7' },
        { defaultLocale: 'en', supportedLocales: ['en', 'es'], cookieName: 'my-locale' },
      ),
    ).toBe('es');

    // >8 supported locales exercises compiled Set + prefixMap path
    const manyLocales = ['en', 'he', 'es', 'fr', 'de', 'it', 'pt', 'ja', 'ko', 'zh-hans'];
    expect(
      resolveRequestLocale(
        { 'accept-language': 'zh-TW;q=0.9, fr;q=0.5' },
        { defaultLocale: 'en', supportedLocales: manyLocales },
      ),
    ).toBe('zh-hans');
  });
});

describe('registerCapabilityRoute locale wiring', () => {
  it('passes resolved locale to createDependencies', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    config.defaultLocale = 'en';
    config.supportedLocales = ['en', 'he'];
    const cap = makeCapability({ kind: 'query' });

    registerCapabilityRoute(app as any, cap, config);

    const registeredHandler = app.get.mock.calls[0]?.at(-1);
    const request = {
      ...makeMockRequest({ id: '1' }),
      headers: {
        authorization: 'Bearer test-token',
        cookie: 'plumbus-ui-locale=he',
      },
    };
    const reply = makeMockReply();

    await registeredHandler(request, reply);

    expect(config.createDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-1' }),
      expect.objectContaining({ locale: 'he' }),
    );
  });

  it('observes in-place mutations to supportedLocales on regular capability routes', async () => {
    const app = makeMockApp();
    const supportedLocales = ['en', 'he'];
    const config = {
      ...makeMockConfig(),
      defaultLocale: 'en',
      supportedLocales,
    };
    const cap = makeCapability({ kind: 'query' });

    registerCapabilityRoute(app as any, cap, config);

    const registeredHandler = app.get.mock.calls[0]?.at(-1);
    const callWithAcceptLang = async (acceptLang: string) => {
      config.createDependencies.mockClear();
      await registeredHandler(
        {
          ...makeMockRequest({ id: '1' }),
          headers: {
            authorization: 'Bearer test-token',
            'accept-language': acceptLang,
          },
        },
        makeMockReply(),
      );
      return config.createDependencies.mock.calls[0]?.[1]?.locale;
    };

    // Initially 'fr' is unsupported → falls back to 'en'
    expect(await callWithAcceptLang('fr-CA, en;q=0.5')).toBe('en');

    // Add 'fr' in place → immediately recognized
    supportedLocales.push('fr');
    expect(await callWithAcceptLang('fr-CA, en;q=0.5')).toBe('fr');

    // Replace 'he' with 'de' in place (same length!) → immediately updated
    supportedLocales[1] = 'de';
    expect(await callWithAcceptLang('he')).toBe('en');
    expect(await callWithAcceptLang('de-AT')).toBe('de');

    // Remove 'fr' in place → falls back to 'en' again
    supportedLocales.pop();
    expect(await callWithAcceptLang('fr-CA')).toBe('en');
  });

  it('re-evaluates frozen supportedLocales arrays backed by an indexed getter', async () => {
    const app = makeMockApp();
    let secondLocale = 'fr';
    const supportedLocales: string[] = ['en'];
    Object.defineProperty(supportedLocales, 1, {
      enumerable: true,
      configurable: false,
      get: () => secondLocale,
    });
    Object.freeze(supportedLocales);
    expect(Object.isFrozen(supportedLocales)).toBe(true);

    const config = {
      ...makeMockConfig(),
      defaultLocale: 'en',
      supportedLocales,
    };
    const cap = makeCapability({ kind: 'query' });

    registerCapabilityRoute(app as any, cap, config);

    const registeredHandler = app.get.mock.calls[0]?.at(-1);
    const callWithAcceptLang = async (acceptLang: string) => {
      config.createDependencies.mockClear();
      await registeredHandler(
        {
          ...makeMockRequest({ id: '1' }),
          headers: {
            authorization: 'Bearer test-token',
            'accept-language': acceptLang,
          },
        },
        makeMockReply(),
      );
      return config.createDependencies.mock.calls[0]?.[1]?.locale;
    };

    // Initial getter returns ['en', 'fr']
    expect(await callWithAcceptLang('fr-CA, en;q=0.5')).toBe('fr');
    expect(await callWithAcceptLang('de-AT')).toBe('en');

    // Getter switches to ['en', 'de']
    secondLocale = 'de';
    expect(await callWithAcceptLang('fr-CA')).toBe('en');
    expect(await callWithAcceptLang('de-AT, en;q=0.5')).toBe('de');
  });

  it('observes in-place mutations to supportedLocales on streaming routes', async () => {
    const app = makeMockApp();
    const supportedLocales = ['en'];
    const config = {
      ...makeMockConfig(),
      defaultLocale: 'en',
      supportedLocales,
    };
    const cap = makeCapability({
      kind: 'action',
      name: 'streamLocaleTest',
      input: z.object({ prompt: z.string() }),
      output: z.object({ text: z.string() }),
    });
    const streamHandler = vi.fn(async function* () {
      yield { type: 'token' as const, content: 'ok' };
    });

    registerStreamingRoute(app as any, cap, config as any, streamHandler);
    const handler = app.post.mock.calls[0]?.[1];

    const callStreamWithCookie = async (cookieLocale: string) => {
      config.createDependencies.mockClear();
      const reply = {
        raw: {
          writeHead: vi.fn(),
          write: vi.fn(() => true),
          end: vi.fn(),
        },
      };
      await handler(
        {
          headers: {
            authorization: 'Bearer test-token',
            cookie: `plumbus-ui-locale=${cookieLocale}`,
          },
          body: { prompt: 'hi' },
          ip: '127.0.0.1',
        },
        reply,
      );
      return config.createDependencies.mock.calls[0]?.[1]?.locale;
    };

    expect(await callStreamWithCookie('es')).toBe('en');

    // Mutate supportedLocales in place to add 'es'
    supportedLocales.push('es');
    expect(await callStreamWithCookie('es')).toBe('es');

    // Mutate supportedLocales in place to remove 'es'
    supportedLocales.pop();
    expect(await callStreamWithCookie('es')).toBe('en');
  });
});

describe('requestAuthenticator path', () => {
  function registerHandler(config: ReturnType<typeof makeMockConfig>, cap = makeCapability()) {
    const app = makeMockApp();
    registerCapabilityRoute(app as any, cap, config);
    return app.get.mock.calls[0]?.at(-1) as (request: any, reply: any) => Promise<void>;
  }

  it('uses legacy authAdapter path when requestAuthenticator is undefined', async () => {
    const config = makeMockConfig();
    const handler = registerHandler(config);
    const reply = makeMockReply();

    await handler(makeMockRequest({ id: '1' }), reply);

    expect(config.authAdapter.authenticate).toHaveBeenCalledWith('Bearer test-token');
    expect(config.createDependencies).toHaveBeenCalled();
  });

  it('returns authenticated context from requestAuthenticator', async () => {
    const config = makeMockConfig();
    config.requestAuthenticator = {
      authenticate: vi.fn().mockResolvedValue({
        status: 'authenticated',
        auth: {
          userId: 'session-user',
          roles: ['admin'],
          scopes: [],
          provider: 'oidc',
        },
      }),
    };
    const handler = registerHandler(config);
    const reply = makeMockReply();

    await handler(
      {
        headers: { cookie: 'session=abc' },
        query: { id: '1' },
        url: '/api/users/get-user',
        ip: '127.0.0.1',
      },
      reply,
    );

    expect(config.authAdapter.authenticate).not.toHaveBeenCalled();
    expect(config.createDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'session-user', provider: 'oidc' }),
      expect.anything(),
    );
  });

  it('returns 401 for anonymous access to protected capability', async () => {
    const config = makeMockConfig();
    config.requestAuthenticator = {
      authenticate: vi.fn().mockResolvedValue({ status: 'anonymous' }),
    };
    const handler = registerHandler(config);
    const reply = makeMockReply();

    await handler(
      { headers: {}, query: { id: '1' }, url: '/api/users/get-user', ip: '127.0.0.1' },
      reply,
    );

    expect(reply.status).toHaveBeenCalledWith(401);
    expect(reply.send).toHaveBeenCalledWith({
      error: { code: 'unauthorized', message: 'Authentication required' },
    });
  });

  it('allows anonymous access to public capability', async () => {
    const config = makeMockConfig();
    config.requestAuthenticator = {
      authenticate: vi.fn().mockResolvedValue({ status: 'anonymous' }),
    };
    const cap = makeCapability({ access: { public: true } });
    const handler = registerHandler(config, cap);
    const reply = makeMockReply();

    await handler(
      { headers: {}, query: { id: '1' }, url: '/api/users/get-user', ip: '127.0.0.1' },
      reply,
    );

    expect(config.createDependencies).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'anonymous' }),
      expect.anything(),
    );
  });

  it('clears stale session cookie for anonymous result', async () => {
    const config = makeMockConfig();
    config.requestAuthenticator = {
      authenticate: vi.fn().mockResolvedValue({
        status: 'anonymous',
        clearCookieHeader: 'session=; Max-Age=0; Path=/',
      }),
    };
    const cap = makeCapability({ access: { public: true } });
    const handler = registerHandler(config, cap);
    const reply = { ...makeMockReply(), header: vi.fn().mockReturnThis() };

    await handler(
      { headers: {}, query: { id: '1' }, url: '/api/users/get-user', ip: '127.0.0.1' },
      reply,
    );

    expect(reply.header).toHaveBeenCalledWith('set-cookie', 'session=; Max-Age=0; Path=/');
  });

  it('maps invalid authorization to 401 response', async () => {
    const config = makeMockConfig();
    config.requestAuthenticator = {
      authenticate: vi.fn().mockResolvedValue({
        status: 'invalid',
        code: 'invalid_authorization',
      }),
    };
    const handler = registerHandler(config);
    const reply = { ...makeMockReply(), header: vi.fn().mockReturnThis() };

    await handler(
      {
        headers: { authorization: 'Bearer bad' },
        query: { id: '1' },
        url: '/api/users/get-user',
        ip: '127.0.0.1',
      },
      reply,
    );

    expect(reply.status).toHaveBeenCalledWith(401);
    expect(reply.header).toHaveBeenCalledWith('www-authenticate', 'Bearer error="invalid_token"');
  });

  it('maps unavailable authentication to 503 response', async () => {
    const config = makeMockConfig();
    config.requestAuthenticator = {
      authenticate: vi.fn().mockResolvedValue({
        status: 'unavailable',
        code: 'authentication_unavailable',
      }),
    };
    const handler = registerHandler(config);
    const reply = makeMockReply();

    await handler(
      { headers: {}, query: { id: '1' }, url: '/api/users/get-user', ip: '127.0.0.1' },
      reply,
    );

    expect(reply.status).toHaveBeenCalledWith(503);
    expect(reply.send).toHaveBeenCalledWith({
      error: {
        code: 'authentication_unavailable',
        message: 'Authentication temporarily unavailable',
      },
    });
  });
});

describe('missing credentials on a real route', () => {
  async function serve(identity: { userId: string; roles: string[] } | null) {
    const { default: Fastify } = await import('fastify');
    const app = Fastify();
    const config = makeMockConfig();
    config.authAdapter.authenticate.mockResolvedValue(
      identity === null
        ? null
        : { ...identity, scopes: [], provider: 'test', tenantId: 'tenant-1' },
    );
    config.createDependencies.mockImplementation((auth: unknown) => ({
      auth,
      data: {},
      audit: { record: vi.fn(async () => {}) },
    }));
    registerCapabilityRoute(app as any, makeCapability(), config);
    await app.ready();
    return app;
  }

  it('answers 401 with a Bearer challenge when nobody is signed in, without an authenticator', async () => {
    const app = await serve(null);
    const res = await app.inject({ method: 'GET', url: '/api/users/get-user?id=1' });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(res.json()).toMatchObject({ error: { code: 'unauthorized' } });
    await app.close();
  });

  it('keeps 403 without a challenge for a signed-in caller who lacks the role', async () => {
    const app = await serve({ userId: 'u2', roles: ['viewer'] });
    const res = await app.inject({ method: 'GET', url: '/api/users/get-user?id=1' });
    expect(res.statusCode).toBe(403);
    expect(res.headers['www-authenticate']).toBeUndefined();
    await app.close();
  });
});

describe('oversized arrays on a real route (GHSA-mrhx-c7xc-m3w5)', () => {
  it('answers 400 for an array over its .max() without validating every element', async () => {
    const { default: Fastify } = await import('fastify');
    const app = Fastify({ bodyLimit: 32 * 1024 * 1024 });
    const config = makeMockConfig();
    config.createDependencies.mockImplementation((auth: unknown) => ({
      auth,
      data: {},
      audit: { record: vi.fn(async () => {}) },
    }));
    registerCapabilityRoute(
      app as any,
      makeCapability({
        name: 'tagUsers',
        kind: 'action',
        input: z.object({ ids: z.array(z.string().guid()).max(100) }),
        output: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true }),
      }),
      config,
    );
    await app.ready();
    const started = performance.now();
    const res = await app.inject({
      method: 'POST',
      url: '/api/users/tag-users',
      payload: { ids: Array(1_000_000).fill(0) },
    });
    const elapsed = performance.now() - started;
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'validation', metadata: { field: 'ids' } } });
    expect(elapsed).toBeLessThan(2_000);
    await app.close();
  });
});

describe('original error diagnostics', () => {
  it.each([
    false,
    true,
  ])('keeps the throw-site error out of HTTP/JSON (idempotency: %s)', async (idempotent) => {
    const app = makeMockApp();
    const onCapabilityError = vi.fn();
    const original = new TypeError('native failure', { cause: new Error('private cause') });
    original.stack =
      'TypeError: native failure\n at originalHandler (/private/handler.ts:17:3)\nPRIVATE_STACK_SENTINEL';
    const cap = makeCapability({
      kind: 'action',
      ...(idempotent ? { api: { idempotency: { required: true } } } : {}),
      handler: async () => {
        throw original;
      },
    });
    registerCapabilityRoute(app as any, cap, { ...makeMockConfig(), onCapabilityError });
    const request = makeMockRequest({}, { id: '1' });
    const reply = makeMockReply();
    await app.post.mock.calls[0]?.at(-1)(
      { ...request, headers: { ...request.headers, 'idempotency-key': 'diagnostic-attempt' } },
      reply,
    );
    const info = onCapabilityError.mock.calls[0]?.[0];
    expect(info?.originalError).toBe(original);
    expect(info?.originalError.cause).toBe(original.cause);
    expect(info?.diagnostics.capabilityStack).toEqual(['users.getUser']);
    expect(info?.diagnostics).toMatchObject({
      httpMethod: 'POST',
      httpRoute: '/api/users/get-user',
      httpStatus: 500,
    });
    expect(Object.keys(info ?? {})).not.toContain('originalError');
    expect(JSON.stringify(info)).not.toContain('PRIVATE_STACK_SENTINEL');
    expect(JSON.stringify(reply.send.mock.calls)).not.toContain('PRIVATE_STACK_SENTINEL');
    expect(JSON.stringify(reply.send.mock.calls)).not.toContain('private cause');
    expect(reply.status).toHaveBeenCalledWith(500);
  });

  it('does not invent an original exception for a validation result', async () => {
    const app = makeMockApp(),
      hook = vi.fn();
    registerCapabilityRoute(app as any, makeCapability(), {
      ...makeMockConfig(),
      onCapabilityError: hook,
    });
    await app.get.mock.calls[0]?.at(-1)(makeMockRequest({}), makeMockReply());
    expect(hook.mock.calls[0]?.[0].originalError).toBeUndefined();
  });
});

describe('HTTP telemetry data boundary', () => {
  it.each([
    '00',
    '01',
  ])('keeps %s sampling and excludes observed URL/headers/body', async (flags) => {
    const app = makeMockApp();
    const seen: any[] = [];
    const secret = 'PRIVATE-url-cookie-token-input';
    const config = {
      ...makeMockConfig(),
      onTelemetrySpan: (span: unknown) => {
        seen.push(span);
      },
    };
    registerCapabilityRoute(app as any, makeCapability(), config);
    const handler = app.get.mock.calls[0]?.[2];
    await handler(
      {
        ...makeMockRequest({ id: secret }),
        url: `/users/${secret}`,
        headers: {
          authorization: secret,
          cookie: secret,
          traceparent: `00-${'a'.repeat(32)}-${'b'.repeat(16)}-${flags}`,
        },
      },
      { ...makeMockReply(), statusCode: 200 },
    );
    expect(seen).toHaveLength(flags === '01' ? 2 : 0);
    if (flags === '01') {
      const request = seen.find((span) => span.kind === 'request');
      const capability = seen.find((span) => span.kind === 'capability');
      expect(capability.parentSpanId).toBe(request.traceparent.split('-')[2]);
      expect(request.name).toBe('users.getUser');
    }
    expect(JSON.stringify(seen)).not.toContain(secret);
  });
});

describe('idempotency immediate replay dependency reuse', () => {
  it('calls resolveDependencies only once per request on immediate replay', async () => {
    const app = makeMockApp();
    const baseDeps = makeMockConfig().createDependencies();
    const resolveDependencies = vi.fn(async () => ({
      dependencies: baseDeps,
      release: vi.fn(),
    }));
    const cap = makeCapability({
      kind: 'action',
      api: { idempotency: { required: true } },
      handler: async (_ctx, input) => ({ id: input.id, name: 'ok' }),
    });
    registerCapabilityRoute(app as any, cap, {
      ...makeMockConfig(),
      resolveDependencies,
    });
    const routeHandler = app.post.mock.calls[0]?.at(-1);

    // First call executes capability (resolves dependencies once)
    const reply1 = makeMockReply();
    await routeHandler(
      {
        ...makeMockRequest({}, { id: '42' }),
        headers: { 'idempotency-key': 'replay-once-key' },
      },
      reply1,
    );
    expect(reply1.send).toHaveBeenCalledWith({ data: { id: '42', name: 'ok' } });
    expect(resolveDependencies).toHaveBeenCalledTimes(1);

    // Second call is an immediate replay: must resolve dependencies at most once (never twice)
    const reply2 = makeMockReply();
    await routeHandler(
      {
        ...makeMockRequest({}, { id: '42' }),
        headers: { 'idempotency-key': 'replay-once-key' },
      },
      reply2,
    );
    expect(reply2.send).toHaveBeenCalledWith({ data: { id: '42', name: 'ok' } });
    expect(resolveDependencies).toHaveBeenCalledTimes(2);
  });
});
