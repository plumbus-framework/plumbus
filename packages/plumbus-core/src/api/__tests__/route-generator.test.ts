import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { CapabilityContract } from '../../types/capability.js';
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
      name: 'create_install_enrollment',
      domain: 'identity',
    });

    registerCapabilityRoute(app as any, cap, config);

    expect(app.post).toHaveBeenCalledTimes(1);
    expect(app.post.mock.calls[0]?.[0]).toBe('/api/identity/create-install-enrollment');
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
      input: z.object({ reportId: z.string().transform((id) => id.toUpperCase()) }),
      output: z.object({ ok: z.boolean() }),
      access: { roles: ['admin'] },
      handler: async () => ({ ok: true }),
    });
    const app = makeMockApp();
    registerCapabilityRoute(app as any, cap, config as any);
    const handler = app.post.mock.calls[0]?.[1];
    return { handler, publish, cap };
  }

  it('returns 403 and does not publish when unauthorized', async () => {
    const { handler, publish } = makeJobSetup(['viewer']);
    const reply = makeMockReply();
    await handler(makeMockRequest({}, { reportId: 'r1' }), reply);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(publish).not.toHaveBeenCalled();
  });

  it('returns 403 and does not publish for unauthenticated callers', async () => {
    const { handler, publish } = makeJobSetup(['admin'], null);
    const reply = makeMockReply();
    await handler(makeMockRequest({}, { reportId: 'r1' }), reply);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(publish).not.toHaveBeenCalled();
  });

  it('returns 400 and does not publish when input is invalid', async () => {
    const { handler, publish } = makeJobSetup();
    const reply = makeMockReply();
    await handler(makeMockRequest({}, {}), reply);
    expect(reply.status).toHaveBeenCalledWith(400);
    expect(publish).not.toHaveBeenCalled();
  });

  it('isolates in-place preprocessing from the submitted and published input', async () => {
    const { handler, cap, publish } = makeJobSetup();
    cap.input = z.preprocess(
      (input) => {
        const value = input as { n: number };
        value.n += 1;
        return value;
      },
      z.object({ n: z.number() }),
    );
    const body = { n: 1, token: 'secret' };
    const reply = makeMockReply();
    await handler(makeMockRequest({}, body), reply);
    expect(reply.status).toHaveBeenCalledWith(202);
    expect(body.n).toBe(1);
    const stored = publish.mock.calls[0]?.[0].payload.input;
    expect(stored).toEqual({ n: 1 });
    expect(cap.input.parse(stored)).toEqual({ n: 2 });
  });

  it('returns 400 when restoring the transformed input would require a removed field', async () => {
    const { handler, cap, publish } = makeJobSetup();
    cap.input = z.object({ token: z.string() }).transform(() => ({ ok: true }));
    const reply = makeMockReply();
    await handler(makeMockRequest({}, { token: 'secret' }), reply);
    expect(reply.status).toHaveBeenCalledWith(400);
    expect(publish).not.toHaveBeenCalled();
  });

  it('returns 202 and publishes normalized input without stripped fields', async () => {
    const { handler, publish } = makeJobSetup();
    const reply = makeMockReply();
    await handler(makeMockRequest({}, { reportId: 'r1', token: 'secret' }), reply);
    expect(reply.status).toHaveBeenCalledWith(202);
    expect(publish).toHaveBeenCalledTimes(1);
    const envelope = publish.mock.calls[0]?.[0];
    expect(envelope?.payload?.input).toEqual({ reportId: 'R1' });
    expect(envelope?.payload?.jobExecutionId).toBeDefined();
    expect(envelope?.payload?.auth).toBeUndefined();
  });
});

describe('registerStreamingRoute', () => {
  function makeStreamingSetup(
    authRoles: string[] = ['admin'],
    auth: { userId?: string; roles: string[] } | null = { userId: 'u1', roles: authRoles },
  ) {
    const written: string[] = [];
    const reply = {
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
    const handler = app.post.mock.calls[0]?.[1];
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

    const registeredHandler = app.get.mock.calls[0]?.[1];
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
    const registeredHandler = app.get.mock.calls[0]?.[1];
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

    const registeredHandler = app.get.mock.calls[0]?.[1];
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

    const registeredHandler = app.get.mock.calls[0]?.[1];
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

    const registeredHandler = app.get.mock.calls[0]?.[1];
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
    const registeredHandler = app.get.mock.calls[0]?.[1];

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
    const registeredHandler = app.get.mock.calls[0]?.[1];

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

  it('copies null-prototype request.query into a plain object on coercion-capable GET routes whether or not coercion triggers', async () => {
    const app = makeMockApp();
    const config = makeMockConfig();
    const handlerSpy = vi.fn().mockResolvedValue({ ok: true });
    const cap = makeCapability({
      kind: 'query',
      name: 'coercedQueryPreprocess',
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
          limit: z.number().optional(),
          injected: z.string(),
        }),
      ),
      output: z.object({ ok: z.boolean() }),
      handler: handlerSpy,
    });

    registerCapabilityRoute(app as any, cap, config);
    const registeredHandler = app.get.mock.calls[0]?.[1];

    // Path A: coercion-capable schema, coercion triggers (limit: '10' -> 10)
    const coercedQuery = Object.assign(Object.create(null), { id: 'a', limit: '10' }) as Record<
      string,
      string
    >;
    const coercedReply = makeMockReply();
    await registeredHandler(makeMockRequest(coercedQuery), coercedReply);

    expect(coercedReply.status).toHaveBeenCalledWith(200);
    expect(handlerSpy).toHaveBeenLastCalledWith(expect.anything(), {
      id: 'a-normalized',
      limit: 10,
      injected: 'yes',
    });
    expect(Object.getPrototypeOf(coercedQuery)).toBeNull();
    expect(coercedQuery.id).toBe('a');
    expect(coercedQuery.limit).toBe('10');
    expect('injected' in coercedQuery).toBe(false);

    // Path B: coercion-capable schema, no coercion triggers (limit omitted)
    const uncoercedQuery = Object.assign(Object.create(null), { id: 'b' }) as Record<
      string,
      string
    >;
    const uncoercedReply = makeMockReply();
    await registeredHandler(makeMockRequest(uncoercedQuery), uncoercedReply);

    expect(uncoercedReply.status).toHaveBeenCalledWith(200);
    expect(handlerSpy).toHaveBeenLastCalledWith(expect.anything(), {
      id: 'b-normalized',
      injected: 'yes',
    });
    expect(Object.getPrototypeOf(uncoercedQuery)).toBeNull();
    expect(uncoercedQuery.id).toBe('b');
    expect('injected' in uncoercedQuery).toBe(false);
  });
});

describe('onCapabilityError', () => {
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
    await app.get.mock.calls[0]?.[1](makeMockRequest({ id: '1' }), reply);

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

    const registeredHandler = app.get.mock.calls[0]?.[1];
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

    const registeredHandler = app.get.mock.calls[0]?.[1];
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

    const registeredHandler = app.get.mock.calls[0]?.[1];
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
    return app.get.mock.calls[0]?.[1] as (request: any, reply: any) => Promise<void>;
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
