import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { createTestContext, mockAI } from '@plumbus/core/testing';
import { defineChat } from '../../define/defineChat.js';
import { chatPendingActionRepo, chatSessionRepo } from '../../internal/chat-repos.js';
import { registerChatRoutes } from '../http.js';

const inScopeResponse = {
  inScope: true,
  answer: 'ok',
  refusalReason: null,
  citedSources: [],
  requestedAction: null,
};

function depsFromContext(ctx: ReturnType<typeof createTestContext>) {
  return {
    auth: ctx.auth,
    data: ctx.data,
    events: ctx.events,
    flows: ctx.flows,
    ai: ctx.ai,
    audit: ctx.audit,
    logger: ctx.logger,
    time: ctx.time,
    config: ctx.config,
    security: ctx.security,
    translations: ctx.translations,
  };
}

describe('registerChatRoutes', () => {
  it('returns JSON events when streaming is false', async () => {
    const app = Fastify();
    const chat = defineChat({
      name: 'jsonChat',
      access: {},
      streaming: false,
      instructions: ['help'],
    });

    const sharedCtx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
      ai: mockAI({ generate: inScopeResponse }),
    });
    const sessionId = '00000000-0000-4000-8000-000000000001';
    const now = sharedCtx.time.now();
    await chatSessionRepo(sharedCtx).create({
      id: sessionId,
      chatName: 'jsonChat',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
      startedAt: now,
      lastTurnAt: now,
      status: 'active',
      behavioralState: {},
      summaryTurnCount: 0,
    });

    registerChatRoutes(
      app,
      {
        authAdapter: {
          authenticate: async () => ({
            userId: 'u1',
            roles: ['user'],
            scopes: [],
            provider: 'test',
          }),
        },
        createDependencies: () => depsFromContext(sharedCtx),
      } as never,
      [chat],
    );

    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/jsonChat/turn',
      headers: { authorization: 'Bearer test' },
      payload: {
        sessionId,
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
        projectId: 'proj-1',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    const body = res.json() as { events: Array<{ type: string }> };
    expect(body.events.some((e) => e.type === 'turn.completed')).toBe(true);

    await app.close();
  });

  it('runs beforeTurn prefix and afterTurn side effect', async () => {
    const app = Fastify();
    let counter = 0;
    const chat = defineChat({
      name: 'hookChat',
      access: {},
      streaming: false,
      instructions: ['help'],
    });

    registerChatRoutes(
      app,
      {
        authAdapter: {
          authenticate: async () => ({
            userId: 'u1',
            roles: ['user'],
            scopes: [],
            provider: 'test',
          }),
        },
        createDependencies: () => {
          const ctx = createTestContext();
          return {
            auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
            data: ctx.data,
            events: ctx.events,
            flows: ctx.flows,
            ai: ctx.ai,
            audit: ctx.audit,
            logger: ctx.logger,
            time: ctx.time,
            config: ctx.config,
            security: ctx.security,
            translations: ctx.translations,
          };
        },
      } as never,
      [chat],
      {
        beforeTurn: async (_ctx, parsed) => ({
          userMessage: `PREFIX:${parsed.userMessage}`,
        }),
        afterTurn: async () => {
          counter++;
        },
      },
    );

    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/hookChat/turn',
      headers: { authorization: 'Bearer test' },
      payload: {
        sessionId: '00000000-0000-4000-8000-000000000002',
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(counter).toBe(1);
    await app.close();
  });

  it('authenticates via cookie when Authorization header is absent', async () => {
    const app = Fastify();
    const authenticate = vi.fn(async (token?: string) => {
      if (token === 'Bearer cookie-token') {
        return { userId: 'admin', roles: ['admin'], scopes: [], provider: 'test' };
      }
      return null;
    });

    const chat = defineChat({ name: 'cookieChat', access: {}, streaming: false });

    registerChatRoutes(
      app,
      {
        authAdapter: { authenticate },
        createDependencies: () => {
          const ctx = createTestContext();
          return {
            auth: { userId: 'admin', roles: ['admin'], scopes: [], provider: 'test' },
            data: ctx.data,
            events: ctx.events,
            flows: ctx.flows,
            ai: ctx.ai,
            audit: ctx.audit,
            logger: ctx.logger,
            time: ctx.time,
            config: ctx.config,
            security: ctx.security,
            translations: ctx.translations,
          };
        },
      } as never,
      [chat],
      { authCookieNames: ['admin_auth_token'] },
    );

    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/cookieChat/turn',
      headers: { cookie: 'admin_auth_token=cookie-token' },
      payload: {
        sessionId: '00000000-0000-4000-8000-000000000003',
        userMessage: 'hi',
        audience: 'admin',
        locale: 'en',
      },
    });

    expect(res.statusCode).toBe(200);
    expect(authenticate).toHaveBeenCalledWith('Bearer cookie-token');
    await app.close();
  });

  it('returns 403 when chat access policy denies the caller', async () => {
    const app = Fastify();
    const chat = defineChat({
      name: 'adminOnly',
      access: { roles: ['admin'] },
      streaming: false,
      instructions: ['help'],
    });

    registerChatRoutes(
      app,
      {
        authAdapter: {
          authenticate: async () => ({
            userId: 'u1',
            roles: ['user'],
            scopes: [],
            provider: 'test',
          }),
        },
        createDependencies: () => depsFromContext(createTestContext()),
      } as never,
      [chat],
    );

    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/adminOnly/turn',
      headers: { authorization: 'Bearer test' },
      payload: {
        sessionId: '00000000-0000-4000-8000-000000000010',
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
      },
    });

    expect(res.statusCode).toBe(403);
    await app.close();
  });

  it('allows admin when chat access policy requires admin role', async () => {
    const app = Fastify();
    const chat = defineChat({
      name: 'adminOnlyOk',
      access: { roles: ['admin'] },
      streaming: false,
      instructions: ['help'],
    });
    const sharedCtx = createTestContext({
      auth: { userId: 'admin-1', roles: ['admin'], scopes: [], provider: 'test' },
      ai: mockAI({ generate: inScopeResponse }),
    });
    const sessionId = '00000000-0000-4000-8000-000000000011';
    const now = sharedCtx.time.now();
    await chatSessionRepo(sharedCtx).create({
      id: sessionId,
      chatName: 'adminOnlyOk',
      userId: 'admin-1',
      audience: 'user',
      locale: 'en',
      startedAt: now,
      lastTurnAt: now,
      status: 'active',
      behavioralState: {},
      summaryTurnCount: 0,
    });

    registerChatRoutes(
      app,
      {
        authAdapter: {
          authenticate: async () => ({
            userId: 'admin-1',
            roles: ['admin'],
            scopes: [],
            provider: 'test',
          }),
        },
        createDependencies: () => depsFromContext(sharedCtx),
      } as never,
      [chat],
    );

    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/adminOnlyOk/turn',
      headers: { authorization: 'Bearer test' },
      payload: {
        sessionId,
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
      },
    });

    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('returns 401 when authentication fails', async () => {
    const app = Fastify();
    const chat = defineChat({ name: 'help', access: {}, streaming: false, instructions: ['x'] });

    registerChatRoutes(
      app,
      {
        authAdapter: { authenticate: async () => null },
        createDependencies: () => depsFromContext(createTestContext()),
      } as never,
      [chat],
    );

    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/help/turn',
      payload: {
        sessionId: '00000000-0000-4000-8000-000000000099',
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
      },
    });

    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('/turn returns 409 chat.pending_action_exists with { code, actionId, expiresAt } when a live pending exists', async () => {
    const app = Fastify();
    const chat = defineChat({
      name: 'pendingChat',
      access: {},
      streaming: false,
      instructions: ['help'],
    });
    const sharedCtx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
      ai: mockAI({ generate: inScopeResponse }),
    });
    const sessionId = '00000000-0000-4000-8000-000000000050';
    const now = sharedCtx.time.now();
    await chatSessionRepo(sharedCtx).create({
      id: sessionId,
      chatName: 'pendingChat',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
      startedAt: now,
      lastTurnAt: now,
      status: 'active',
      behavioralState: {},
      summaryTurnCount: 0,
      revision: 0,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await chatPendingActionRepo(sharedCtx).create({
      version: 2,
      id: '00000000-0000-4000-8000-000000000051',
      sessionId,
      expectedSessionRevision: 0,
      capabilityName: 'test.cap',
      input: {},
      inputSchemaHash: 'h',
      toolBindingHash: 'h',
      confirmationMessage: 'Confirm?',
      status: 'pending',
      expiresAt,
      resumePayload: {
        version: 1,
        chatName: 'pendingChat',
        logicalTurnId: 'lt',
        proposalAssistantTurnId: 'lt',
        toolCallId: 'tc',
        toolName: 'test.cap',
        messages: [{ role: 'user', content: 'hi' }],
        counters: {
          toolRoundsUsed: 0,
          flowStartsUsed: 0,
          flowAwaitMsUsed: 0,
          inputTokensUsed: 0,
          outputTokensUsed: 0,
          costUsed: 0,
        },
        toolsExecuted: [],
        sourceRefs: [],
      },
    });

    registerChatRoutes(
      app,
      {
        authAdapter: {
          authenticate: async () => ({
            userId: 'u1',
            roles: ['user'],
            scopes: [],
            provider: 'test',
          }),
        },
        createDependencies: () => depsFromContext(sharedCtx),
      } as never,
      [chat],
    );

    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/pendingChat/turn',
      headers: { authorization: 'Bearer test' },
      payload: {
        sessionId,
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
      },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      code: 'chat.pending_action_exists',
      actionId: '00000000-0000-4000-8000-000000000051',
      expiresAt,
    });
    await app.close();
  });

  it('/turn returns 409 chat.session_busy when an action is confirming', async () => {
    const app = Fastify();
    const chat = defineChat({
      name: 'busyChat',
      access: {},
      streaming: false,
      instructions: ['help'],
    });
    const sharedCtx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
    });
    const sessionId = '00000000-0000-4000-8000-000000000060';
    const now = sharedCtx.time.now();
    await chatSessionRepo(sharedCtx).create({
      id: sessionId,
      chatName: 'busyChat',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
      startedAt: now,
      lastTurnAt: now,
      status: 'active',
      behavioralState: {},
      summaryTurnCount: 0,
      revision: 0,
      leaseToken: 'attempt-1',
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await chatPendingActionRepo(sharedCtx).create({
      version: 2,
      id: '00000000-0000-4000-8000-000000000061',
      sessionId,
      expectedSessionRevision: 0,
      capabilityName: 'test.cap',
      input: {},
      inputSchemaHash: 'h',
      toolBindingHash: 'h',
      confirmationMessage: 'Confirm?',
      status: 'confirming',
      attemptId: 'attempt-1',
      claimedAt: new Date().toISOString(),
      executionStartedAt: new Date().toISOString(),
      expiresAt,
      resumePayload: {
        version: 1,
        chatName: 'busyChat',
        logicalTurnId: 'lt',
        proposalAssistantTurnId: 'lt',
        toolCallId: 'tc',
        toolName: 'test.cap',
        messages: [{ role: 'user', content: 'hi' }],
        counters: {
          toolRoundsUsed: 0,
          flowStartsUsed: 0,
          flowAwaitMsUsed: 0,
          inputTokensUsed: 0,
          outputTokensUsed: 0,
          costUsed: 0,
        },
        toolsExecuted: [],
        sourceRefs: [],
      },
    });

    registerChatRoutes(
      app,
      {
        authAdapter: {
          authenticate: async () => ({
            userId: 'u1',
            roles: ['user'],
            scopes: [],
            provider: 'test',
          }),
        },
        createDependencies: () => depsFromContext(sharedCtx),
      } as never,
      [chat],
    );

    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/busyChat/turn',
      headers: { authorization: 'Bearer test' },
      payload: {
        sessionId,
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
      },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'chat.session_busy' });
    await app.close();
  });

  it('/turn terminalizes an expired pending and proceeds', async () => {
    const app = Fastify();
    const chat = defineChat({
      name: 'expireChat',
      access: {},
      streaming: false,
      instructions: ['help'],
    });
    const sharedCtx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
      ai: mockAI({ generate: inScopeResponse }),
    });
    const sessionId = '00000000-0000-4000-8000-000000000070';
    const now = sharedCtx.time.now();
    await chatSessionRepo(sharedCtx).create({
      id: sessionId,
      chatName: 'expireChat',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
      startedAt: now,
      lastTurnAt: now,
      status: 'active',
      behavioralState: {},
      summaryTurnCount: 0,
      revision: 0,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    await chatPendingActionRepo(sharedCtx).create({
      version: 2,
      id: '00000000-0000-4000-8000-000000000071',
      sessionId,
      expectedSessionRevision: 0,
      capabilityName: 'test.cap',
      input: {},
      inputSchemaHash: 'h',
      toolBindingHash: 'h',
      confirmationMessage: 'Confirm?',
      status: 'pending',
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      resumePayload: {
        version: 1,
        chatName: 'expireChat',
        logicalTurnId: 'lt',
        proposalAssistantTurnId: 'lt',
        toolCallId: 'tc',
        toolName: 'test.cap',
        messages: [{ role: 'user', content: 'hi' }],
        counters: {
          toolRoundsUsed: 0,
          flowStartsUsed: 0,
          flowAwaitMsUsed: 0,
          inputTokensUsed: 0,
          outputTokensUsed: 0,
          costUsed: 0,
        },
        toolsExecuted: [],
        sourceRefs: [],
      },
    });

    registerChatRoutes(
      app,
      {
        authAdapter: {
          authenticate: async () => ({
            userId: 'u1',
            roles: ['user'],
            scopes: [],
            provider: 'test',
          }),
        },
        createDependencies: () => depsFromContext(sharedCtx),
      } as never,
      [chat],
    );

    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/expireChat/turn',
      headers: { authorization: 'Bearer test' },
      payload: {
        sessionId,
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
      },
    });

    expect(res.statusCode).toBe(200);
    const row = await chatPendingActionRepo(sharedCtx).findById(
      '00000000-0000-4000-8000-000000000071',
    );
    expect(row?.status).toBe('expired');
    await app.close();
  });

  it('keeps SSE turns running on client disconnect by default and aborts when abortOnDisconnect is true', async () => {
    const http = await import('node:http');

    async function runDisconnectCase(abortOnDisconnect?: boolean): Promise<boolean> {
      const app = Fastify();
      let signalAborted = false;
      let streamStartedResolve!: () => void;
      const streamStarted = new Promise<void>((resolve) => {
        streamStartedResolve = resolve;
      });
      let releaseStream!: () => void;
      const streamDone = new Promise<void>((resolve) => {
        releaseStream = resolve;
      });

      const chat = defineChat({
        name: 'streamDisconnect',
        access: {},
        streaming: true,
        instructions: ['help'],
      });
      const sharedCtx = createTestContext({
        auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
        ai: {
          ...mockAI({ generate: inScopeResponse }),
          async *streamGenerate(params: { signal?: AbortSignal }) {
            params.signal?.addEventListener('abort', () => {
              signalAborted = true;
              releaseStream();
            });
            yield { type: 'delta' as const, text: 'hello' };
            streamStartedResolve();
            await streamDone;
            yield {
              type: 'done' as const,
              data: inScopeResponse,
              usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            };
          },
        } as never,
      });
      const sessionId = '00000000-0000-4000-8000-000000000080';
      const now = sharedCtx.time.now();
      await chatSessionRepo(sharedCtx).create({
        id: sessionId,
        chatName: 'streamDisconnect',
        userId: 'u1',
        audience: 'user',
        locale: 'en',
        startedAt: now,
        lastTurnAt: now,
        status: 'active',
        behavioralState: {},
        summaryTurnCount: 0,
      });

      registerChatRoutes(
        app,
        {
          authAdapter: {
            authenticate: async () => ({
              userId: 'u1',
              roles: ['user'],
              scopes: [],
              provider: 'test',
            }),
          },
          createDependencies: () => depsFromContext(sharedCtx),
        } as never,
        [chat],
        abortOnDisconnect !== undefined ? { abortOnDisconnect } : undefined,
      );

      const address = await app.listen({ port: 0, host: '127.0.0.1' });
      const url = new URL('/chat/streamDisconnect/turn', address);
      try {
        const req = http.request({
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            authorization: 'Bearer test',
            'content-type': 'application/json',
          },
        });
        req.on('error', () => {
          // Expected when client destroys the socket
        });
        req.write(
          JSON.stringify({
            sessionId,
            userMessage: 'hi',
            audience: 'user',
            locale: 'en',
          }),
        );
        req.end();

        await streamStarted;
        req.destroy();
        await new Promise((r) => setTimeout(r, 40));
        return signalAborted;
      } finally {
        releaseStream();
        await app.close();
      }
    }

    expect(await runDisconnectCase(undefined)).toBe(false);
    expect(await runDisconnectCase(true)).toBe(true);
  });

  it('applies SSE backpressure when client socket is paused so writableLength stays bounded', async () => {
    const net = await import('node:net');
    const app = Fastify();
    let peakWritableLength = 0;
    app.addHook('onRequest', async (_req, reply) => {
      const origWrite = reply.raw.write.bind(reply.raw);
      reply.raw.write = ((...args: Parameters<typeof origWrite>) => {
        const ok = origWrite(...args);
        if (reply.raw.writableLength > peakWritableLength) {
          peakWritableLength = reply.raw.writableLength;
        }
        return ok;
      }) as typeof reply.raw.write;
    });

    // ~4 MiB burst across 500 context sources
    const manySources = Array.from({ length: 500 }, (_, i) => ({
      kind: 'static' as const,
      id: `src-${i}-${'S'.repeat(4000)}`,
      resolve: async () => ({
        items: [{ id: `item-${i}`, kind: 'text' as const, content: 'ok' }],
        sources: [{ id: `src-${i}`, title: 'T'.repeat(4000) }],
        estimatedTokens: 1,
      }),
    }));
    const chat = defineChat({
      name: 'bpChat',
      access: {},
      streaming: true,
      persistence: { saveToDb: false, messageContent: 'client' },
      context: manySources,
    });

    registerChatRoutes(
      app,
      {
        authAdapter: {
          authenticate: async () => ({
            userId: 'u1',
            roles: ['user'],
            scopes: [],
            provider: 'test',
          }),
        },
        createDependencies: () =>
          depsFromContext(
            createTestContext({
              auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
              ai: mockAI({ generate: inScopeResponse }),
            }),
          ),
      } as never,
      [chat],
    );

    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const body = JSON.stringify({
      sessionId: '00000000-0000-4000-8000-000000000091',
      userMessage: 'hi',
      audience: 'user',
      locale: 'en',
    });

    let totalBytes = 0;
    let tail = '';
    await new Promise<void>((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(
          `POST /chat/bpChat/turn HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ok\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
        sock.pause();
        setTimeout(() => sock.resume(), 150);
      });
      sock.on('data', (chunk) => {
        totalBytes += chunk.length;
        tail = (tail + chunk.toString('utf8')).slice(-4096);
        if (tail.includes('\r\n0\r\n\r\n')) {
          sock.end();
          resolve();
        }
      });
      sock.on('end', resolve);
      sock.on('error', reject);
    });

    await app.close();
    // Entire ~2+ MiB stream arrived intact, while peak server buffer stayed well under 256 KiB.
    expect(totalBytes).toBeGreaterThan(2_000_000);
    expect(tail).toContain('"type":"turn.completed"');
    expect(peakWritableLength).toBeLessThan(256 * 1024);
  });

  it('resolves cleanly without hanging or leaking listeners when client drops mid-SSE during backpressure drain wait', async () => {
    const net = await import('node:net');
    const app = Fastify();
    let hitBackpressure = false;
    let backpressureResolve!: () => void;
    const backpressureHit = new Promise<void>((resolve) => {
      backpressureResolve = resolve;
    });
    let capturedRaw: { listenerCount(event: string): number } | undefined;

    app.addHook('onRequest', async (_req, reply) => {
      capturedRaw = reply.raw;
      const origWrite = reply.raw.write.bind(reply.raw);
      reply.raw.write = ((...args: Parameters<typeof origWrite>) => {
        const ok = origWrite(...args);
        if (ok === false && !hitBackpressure) {
          hitBackpressure = true;
          backpressureResolve();
        }
        return ok;
      }) as typeof reply.raw.write;
    });

    const manySources = Array.from({ length: 600 }, (_, i) => ({
      kind: 'static' as const,
      id: `drop-${i}-${'X'.repeat(4000)}`,
      resolve: async () => ({
        items: [{ id: `item-${i}`, kind: 'text' as const, content: 'ok' }],
        sources: [],
        estimatedTokens: 1,
      }),
    }));
    const chat = defineChat({
      name: 'dropBpChat',
      access: {},
      streaming: true,
      persistence: { saveToDb: false, messageContent: 'client' },
      context: manySources,
    });

    let afterTurnDoneResolve!: () => void;
    const afterTurnDone = new Promise<void>((resolve) => {
      afterTurnDoneResolve = resolve;
    });

    registerChatRoutes(
      app,
      {
        authAdapter: {
          authenticate: async () => ({
            userId: 'u1',
            roles: ['user'],
            scopes: [],
            provider: 'test',
          }),
        },
        createDependencies: () =>
          depsFromContext(
            createTestContext({
              auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
              ai: mockAI({ generate: inScopeResponse }),
            }),
          ),
      } as never,
      [chat],
      {
        abortOnDisconnect: true,
        afterTurn: async () => {
          afterTurnDoneResolve();
        },
      },
    );

    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    const body = JSON.stringify({
      sessionId: '00000000-0000-4000-8000-000000000092',
      userMessage: 'hi',
      audience: 'user',
      locale: 'en',
    });

    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(
        `POST /chat/dropBpChat/turn HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ok\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
      sock.pause();
    });
    sock.on('error', () => {
      // Expected on abrupt client reset
    });

    // Wait until the server is actively stalled in waitForSseDrain(), then drop the socket.
    await backpressureHit;
    sock.destroy();

    // Server handler must resolve promptly (not hang waiting on drain).
    await Promise.race([
      afterTurnDone,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error('SSE handler hung after client drop during drain')),
          3000,
        ),
      ),
    ]);

    expect(hitBackpressure).toBe(true);
    // Drain listeners must all be cleaned up (zero drain listener leaks).
    expect(capturedRaw?.listenerCount('drain')).toBe(0);
    await app.close();
  });
});
