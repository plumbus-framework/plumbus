import { createTestContext, mockAI } from '@plumbus/core/testing';
import { createKnowledgeRegistry, defineKnowledgeSource } from '@plumbus/knowledge-base';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { knowledgeContext } from '../../context/knowledge-context.js';
import { defineChat } from '../../define/defineChat.js';
import { chatPendingActionRepo, chatSessionRepo } from '../../internal/chat-repos.js';
import { minimalResume } from '../../session/__tests__/pending-fixtures.js';
import type { ChatPendingActionV2 } from '../../session/pending-action-v2.js';
import type { ChatSessionRow } from '../../types/session.js';
import { registerChatRoutes } from '../http.js';
import { routeConfig } from './http-fixtures.js';

const inScopeResponse = {
  inScope: true,
  answer: 'ok',
  refusalReason: null,
  citedSources: [],
  requestedAction: null,
};

function seedHttpSession(
  ctx: ReturnType<typeof createTestContext>,
  id: string,
  chatName: string,
  lease: Pick<ChatSessionRow, 'leaseToken' | 'leaseExpiresAt'> = {},
) {
  const now = ctx.time.now();
  return chatSessionRepo(ctx).create({
    id,
    chatName,
    userId: ctx.auth.userId ?? 'u1',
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
    ...lease,
  });
}

function seedHttpPending(
  ctx: ReturnType<typeof createTestContext>,
  sessionId: string,
  chatName: string,
  pending: Pick<
    ChatPendingActionV2,
    'id' | 'status' | 'expiresAt' | 'attemptId' | 'claimedAt' | 'executionStartedAt'
  >,
) {
  return chatPendingActionRepo(ctx).create({
    version: 2,
    sessionId,
    expectedSessionRevision: 0,
    capabilityName: 'test.cap',
    input: {},
    inputSchemaHash: 'h',
    toolBindingHash: 'h',
    confirmationMessage: 'Confirm?',
    resumePayload: minimalResume({
      chatName,
      logicalTurnId: 'lt',
      proposalAssistantTurnId: 'lt',
      toolCallId: 'tc',
      toolName: 'test.cap',
      messages: [{ role: 'user', content: 'hi' }],
    }),
    ...pending,
  });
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
    await seedHttpSession(sharedCtx, sessionId, chat.name);

    registerChatRoutes(app, routeConfig(sharedCtx), [chat]);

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
    const getBlock = vi.fn(async () => 'ok');
    const registry = createKnowledgeRegistry({
      sources: [defineKnowledgeSource({ name: 'query-kb', provider: { getBlock } })],
    });
    const chat = defineChat({
      name: 'hookChat',
      context: [
        knowledgeContext({
          registry,
          source: 'query-kb',
          queryFromTurn: (turn) => turn.userMessage ?? '',
        }),
      ],
      access: {},
      streaming: false,
      instructions: ['help'],
    });

    registerChatRoutes(
      app,
      routeConfig(
        createTestContext({ auth: { userId: 'u1' }, ai: mockAI({ generate: inScopeResponse }) }),
      ),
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
    expect(getBlock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ query: 'PREFIX:hi' }),
    );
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
        createDependencies: () => ({
          ...createTestContext(),
          auth: { userId: 'admin', roles: ['admin'], scopes: [], provider: 'test' },
        }),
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
        createDependencies: () => createTestContext(),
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
    await seedHttpSession(sharedCtx, sessionId, chat.name);

    registerChatRoutes(app, routeConfig(sharedCtx), [chat]);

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
        createDependencies: () => createTestContext(),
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
    await seedHttpSession(sharedCtx, sessionId, chat.name);
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await seedHttpPending(sharedCtx, sessionId, chat.name, {
      id: '00000000-0000-4000-8000-000000000051',
      status: 'pending',
      expiresAt,
    });

    registerChatRoutes(app, routeConfig(sharedCtx), [chat]);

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
    await seedHttpSession(sharedCtx, sessionId, chat.name, {
      leaseToken: 'attempt-1',
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    await seedHttpPending(sharedCtx, sessionId, chat.name, {
      id: '00000000-0000-4000-8000-000000000061',
      status: 'confirming',
      attemptId: 'attempt-1',
      claimedAt: new Date().toISOString(),
      executionStartedAt: new Date().toISOString(),
      expiresAt,
    });

    registerChatRoutes(app, routeConfig(sharedCtx), [chat]);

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
    await seedHttpSession(sharedCtx, sessionId, chat.name);
    await seedHttpPending(sharedCtx, sessionId, chat.name, {
      id: '00000000-0000-4000-8000-000000000071',
      status: 'pending',
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });

    registerChatRoutes(app, routeConfig(sharedCtx), [chat]);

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
      await seedHttpSession(sharedCtx, sessionId, chat.name);

      registerChatRoutes(
        app,
        routeConfig(sharedCtx),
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
});
