import {
  buildCapabilityRuntimeDeps,
  CapabilityRegistry,
  defineCapability,
  zodToProviderJsonSchema,
} from '@plumbus/core';
import { createTestContext, mockAI, mockEvents } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { defineChat } from '../../define/defineChat.js';
import { capabilityInputSchemaHashV2 } from '../../policy/action-schema-hash.js';
import type { ChatPendingActionV2 } from '../../session/pending-action-v2.js';
import { createInMemoryChatConversationStore } from '../in-memory-conversation-store.js';
import { bindChatCapabilityTools } from '../bind-tools.js';
import type { ChatConversationStore } from '../chat-conversation-store.js';
import { CHAT_CSRF_HEADER_NAME, csrfBindingFromAuth, issueCsrfToken } from '../csrf.js';
import { registerChatRoutes } from '../http.js';

const shipInput = z.object({ orderId: z.string() });
const { schema: shipSchema } = zodToProviderJsonSchema(shipInput, { promptName: 'orders.ship' });
const inputSchemaHash = capabilityInputSchemaHashV2(shipSchema);

const actionId = '00000000-0000-4000-8000-000000000201';
const expiresAt = new Date(Date.now() + 60_000).toISOString();

function pendingRow(overrides: Partial<ChatPendingActionV2> = {}): ChatPendingActionV2 {
  return {
    version: 2,
    id: actionId,
    sessionId: '00000000-0000-4000-8000-000000000200',
    expectedSessionRevision: 0,
    capabilityName: 'orders.ship',
    input: { orderId: 'o-1' },
    inputSchemaHash,
    toolBindingHash: 'bind-a',
    confirmationMessage: 'Ship?',
    status: 'pending',
    expiresAt,
    resumePayload: {
      version: 1,
      chatName: 'confirmChat',
      logicalTurnId: 'lt-1',
      proposalAssistantTurnId: 'lt-1',
      toolCallId: 'tc-1',
      toolName: 'orders.ship',
      messages: [{ role: 'user', content: 'go' }],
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
    ...overrides,
  };
}

function fakeStore(overrides: Partial<ChatConversationStore> = {}): ChatConversationStore {
  return {
    acquireSessionMutation: vi.fn(),
    renewSessionMutation: vi.fn(),
    releaseSessionMutation: vi.fn(),
    commitTurn: vi.fn(),
    commitProposal: vi.fn(),
    claimPending: vi.fn(),
    markExecutionStarted: vi.fn(),
    completePending: vi.fn(),
    inspectSession: vi.fn(async () => ({ pending: 'none' as const })),
    peekPending: vi.fn(async () => ({ found: false as const })),
    rejectPending: vi.fn(async () => ({ outcome: 'not_found' as const })),
    commitResumeProposal: vi.fn(),
    ...overrides,
  };
}

function routeConfig(
  sharedCtx: ReturnType<typeof createTestContext>,
  handler = async () => ({ ok: true }),
) {
  const cap = defineCapability({
    name: 'ship',
    kind: 'action',
    domain: 'orders',
    access: {},
    input: z.object({ orderId: z.string() }),
    output: z.object({ ok: z.boolean() }),
    effects: { data: [], events: [], external: [], ai: false },
    handler,
  });
  const registry = new CapabilityRegistry();
  registry.register(cap);
  const runtimeDeps = buildCapabilityRuntimeDeps(registry);
  return {
    authAdapter: {
      authenticate: async (token?: string) => {
        if (token === 'Bearer good' || token === 'good') {
          return { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' };
        }
        return null;
      },
    },
    createDependencies: () => ({
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
      data: sharedCtx.data,
      events: sharedCtx.events,
      flows: sharedCtx.flows,
      ai: sharedCtx.ai,
      audit: sharedCtx.audit,
      logger: sharedCtx.logger,
      time: sharedCtx.time,
      config: sharedCtx.config,
      security: sharedCtx.security,
      translations: sharedCtx.translations,
      ...runtimeDeps,
    }),
  } as never;
}

describe('POST /chat/:name/confirm', () => {
  const chat = defineChat({
    name: 'confirmChat',
    access: {},
    streaming: false,
    instructions: ['help'],
  });

  it.each([
    false,
    true,
  ])('confirms a requestedAction without executing or resuming (streaming=%s)', async (streaming) => {
    const app = Fastify();
    const sessionId = pendingRow().sessionId;
    const store = createInMemoryChatConversationStore({
      sessions: [{ id: sessionId, userId: 'u1', chatName: chat.name }],
    });
    const handler = vi.fn(async () => ({ ok: true }));
    const events = mockEvents();
    const ai = mockAI({
      generate: {
        answer: 'Ready.',
        inScope: true,
        citedSources: [],
        requestedAction: {
          capabilityName: 'orders.ship',
          input: { orderId: 'o-1' },
          confirmationMessage: 'Ship?',
        },
      },
    });
    const generate = vi.spyOn(ai, 'generateWithUsage');
    const ctx = createTestContext({ ai, events });
    registerChatRoutes(
      app,
      routeConfig(ctx, handler),
      [
        defineChat({
          name: chat.name,
          access: {},
          streaming,
          instructions: ['help'],
          actions: ['orders.ship'],
        }),
      ],
      { store },
    );
    const headers = { authorization: 'Bearer good' };
    const turn = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/turn',
      headers,
      payload: { sessionId, userMessage: 'Ship it', audience: 'user', locale: 'en' },
    });
    expect(turn.body).toContain('confirmation_required');
    const [pending] = store.__pending.values();
    if (!pending) throw ctx.errors.internal('Expected pending action');
    generate.mockClear();
    const confirmed = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers,
      payload: {
        actionId: pending.id,
        inputSchemaHash: pending.inputSchemaHash,
        decision: 'confirm',
        execute: true,
        proposalKind: 'tool',
      },
    });
    expect(confirmed.statusCode).toBe(200);
    expect(handler).not.toHaveBeenCalled();
    expect(generate).not.toHaveBeenCalled();
    expect(confirmed.body).toContain('confirmation.resolved');
    expect(confirmed.body).toContain('"executionStatus":"not_requested"');
    if (!streaming) expect(confirmed.json().result.resume.status).toBe('not_requested');
    expect(store.__turns).toHaveLength(2);
    expect(store.__pending.get(pending.id)).toMatchObject({
      status: 'confirmed',
      resumePayload: { proposalKind: 'action' },
    });
    expect(store.__pending.get(pending.id)?.executionStartedAt).toBeUndefined();
    expect(events.emitted.filter((evt) => evt.eventName === 'chat.action.confirmed')).toHaveLength(
      1,
    );
    await app.close();
  });

  it('refuses an older tool proposal if the chat no longer exposes the tool', async () => {
    const app = Fastify();
    const row = pendingRow();
    row.resumePayload.counters.toolRoundsUsed = 1;
    const store = fakeStore({
      peekPending: vi.fn(async () => ({ found: true as const, pending: row })),
    });
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], { store });
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { authorization: 'Bearer good' },
      payload: { actionId, inputSchemaHash, decision: 'confirm' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('chat.binding_changed');
    expect(store.claimPending).not.toHaveBeenCalled();
    await app.close();
  });

  it('returns 401 when authentication fails', async () => {
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore(),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      payload: { actionId, inputSchemaHash, decision: 'confirm' },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('returns 400 on an invalid confirm body', async () => {
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore(),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { authorization: 'Bearer good' },
      payload: { actionId, decision: 'confirm' },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('returns 404 chat.action_not_found when peek reports owner-miss', async () => {
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore({ peekPending: vi.fn(async () => ({ found: false as const })) }),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { authorization: 'Bearer good' },
      payload: { actionId, inputSchemaHash, decision: 'confirm' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'chat.action_not_found', actionId });
    await app.close();
  });

  it('returns 409 chat.action_already_claimed with {code,actionId,expiresAt} when claim loses', async () => {
    const row = pendingRow();
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore({
        peekPending: vi.fn(async () => ({ found: true as const, pending: row })),
        claimPending: vi.fn(async () => ({ outcome: 'already_claimed' as const })),
      }),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { authorization: 'Bearer good' },
      payload: { actionId, inputSchemaHash, decision: 'confirm' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      code: 'chat.action_already_claimed',
      actionId,
      expiresAt,
    });
    await app.close();
  });

  it('returns 409 chat.confirm_stale on revision drift', async () => {
    const row = pendingRow();
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore({
        peekPending: vi.fn(async () => ({ found: true as const, pending: row })),
        claimPending: vi.fn(async () => ({ outcome: 'stale' as const })),
      }),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { authorization: 'Bearer good' },
      payload: { actionId, inputSchemaHash, decision: 'confirm' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'chat.confirm_stale', actionId, expiresAt });
    await app.close();
  });

  it('returns 409 chat.binding_changed on hash mismatch', async () => {
    const row = pendingRow();
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore({
        peekPending: vi.fn(async () => ({ found: true as const, pending: row })),
      }),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { authorization: 'Bearer good' },
      payload: { actionId, inputSchemaHash: 'wrong-hash', decision: 'confirm' },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'chat.binding_changed', actionId, expiresAt });
    await app.close();
  });

  it('returns 409 chat.binding_changed when a frozen defineCapability Zod input shape is mutated in-place after caching', async () => {
    const liveInput = z.object({ orderId: z.string() });
    const liveCap = defineCapability({
      name: 'ship',
      kind: 'action',
      domain: 'orders',
      access: {},
      input: liveInput,
      output: z.object({ ok: z.boolean() }),
      effects: { data: ['Order'], events: [], external: [], ai: false },
      handler: async () => ({ ok: true }),
    });
    const registry = new CapabilityRegistry();
    registry.register(liveCap);
    const runtimeDeps = buildCapabilityRuntimeDeps(registry);
    const sharedCtx = createTestContext();

    // Prime the tool-binding cache with the original frozen capability contract.
    const primeCtx = createTestContext({ capabilities: [liveCap] });
    const [primed] = bindChatCapabilityTools(primeCtx, ['orders.ship'], { maxTools: 32 });
    if (!primed) throw new Error('expected primed binding');

    const row = pendingRow({
      inputSchemaHash: primed.inputSchemaHash,
      toolBindingHash: primed.toolBindingHash,
    });

    // Mutate the frozen capability's Zod input shape in-place (deepFreeze skips Zod schemas).
    (liveInput.shape as Record<string, z.ZodTypeAny>).priority = z.enum(['standard', 'rush']);

    const customRouteConfig = {
      authAdapter: {
        authenticate: async (token?: string) => {
          if (token === 'Bearer good' || token === 'good') {
            return { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' };
          }
          return null;
        },
      },
      createDependencies: () => ({
        auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
        data: sharedCtx.data,
        events: sharedCtx.events,
        flows: sharedCtx.flows,
        ai: sharedCtx.ai,
        audit: sharedCtx.audit,
        logger: sharedCtx.logger,
        time: sharedCtx.time,
        config: sharedCtx.config,
        security: sharedCtx.security,
        translations: sharedCtx.translations,
        ...runtimeDeps,
      }),
    } as never;

    const claimPending = vi.fn();
    const app = Fastify();
    registerChatRoutes(app, customRouteConfig, [chat], {
      store: fakeStore({
        peekPending: vi.fn(async () => ({ found: true as const, pending: row })),
        claimPending,
      }),
    });
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { authorization: 'Bearer good' },
      payload: {
        actionId,
        inputSchemaHash: primed.inputSchemaHash,
        decision: 'confirm',
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'chat.binding_changed', actionId, expiresAt });
    expect(claimPending).not.toHaveBeenCalled();
    await app.close();
  });

  it('does not falsely return 409 chat.binding_changed on /confirm when a dynamic ZodDefault changes before proposal', async () => {
    let region = 'EU';
    const dynamicCap = defineCapability({
      name: 'ship',
      kind: 'action',
      domain: 'orders',
      access: {},
      input: z.object({
        orderId: z.string(),
        region: z.string().default(() => region),
      }),
      output: z.object({ ok: z.boolean() }),
      effects: { data: ['Order'], events: [], external: [], ai: false },
      handler: async () => ({ ok: true }),
    });
    const registry = new CapabilityRegistry();
    registry.register(dynamicCap);
    const runtimeDeps = buildCapabilityRuntimeDeps(registry);
    const sharedCtx = createTestContext();
    const primeCtx = createTestContext({ capabilities: [dynamicCap] });

    // Prime binding while region === 'EU', then switch to 'US' before proposing.
    bindChatCapabilityTools(primeCtx, ['orders.ship'], { maxTools: 32 });
    region = 'US';
    const [proposedBinding] = bindChatCapabilityTools(primeCtx, ['orders.ship'], { maxTools: 32 });
    if (!proposedBinding) throw new Error('expected US binding');

    const row = pendingRow({
      inputSchemaHash: proposedBinding.inputSchemaHash,
      toolBindingHash: proposedBinding.toolBindingHash,
    });

    const customRouteConfig = {
      authAdapter: {
        authenticate: async (token?: string) => {
          if (token === 'Bearer good' || token === 'good') {
            return { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' };
          }
          return null;
        },
      },
      createDependencies: () => ({
        auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
        data: sharedCtx.data,
        events: sharedCtx.events,
        flows: sharedCtx.flows,
        ai: sharedCtx.ai,
        audit: sharedCtx.audit,
        logger: sharedCtx.logger,
        time: sharedCtx.time,
        config: sharedCtx.config,
        security: sharedCtx.security,
        translations: sharedCtx.translations,
        ...runtimeDeps,
      }),
    } as never;

    const claimPending = vi.fn(async () => ({ outcome: 'already_claimed' as const }));
    const app = Fastify();
    registerChatRoutes(app, customRouteConfig, [chat], {
      store: fakeStore({
        peekPending: vi.fn(async () => ({ found: true as const, pending: row })),
        claimPending,
      }),
    });
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { authorization: 'Bearer good' },
      payload: {
        actionId,
        inputSchemaHash: proposedBinding.inputSchemaHash,
        decision: 'confirm',
      },
    });
    // Binding verification must pass and proceed to claimPending (not 409 chat.binding_changed).
    expect(claimPending).toHaveBeenCalledTimes(1);
    expect(res.json()).not.toMatchObject({ code: 'chat.binding_changed' });
    await app.close();
  });

  it('returns 410 chat.action_expired when peek reports expiry', async () => {
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore({
        peekPending: vi.fn(async () => ({ found: false as const, reason: 'expired' as const })),
      }),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { authorization: 'Bearer good' },
      payload: { actionId, inputSchemaHash, decision: 'confirm' },
    });
    expect(res.statusCode).toBe(410);
    expect(res.json()).toMatchObject({ code: 'chat.action_expired', actionId });
    await app.close();
  });

  it('returns 410 chat.action_expired when claim reports expired', async () => {
    const row = pendingRow();
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore({
        peekPending: vi.fn(async () => ({ found: true as const, pending: row })),
        claimPending: vi.fn(async () => ({ outcome: 'expired' as const })),
      }),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { authorization: 'Bearer good' },
      payload: { actionId, inputSchemaHash, decision: 'confirm' },
    });
    expect(res.statusCode).toBe(410);
    expect(res.json()).toMatchObject({ code: 'chat.action_expired', actionId });
    await app.close();
  });

  it('rejects a cookie-auth confirm with 403 chat.origin_invalid when Origin/CSRF are missing', async () => {
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore(),
      authCookieNames: ['session'],
      csrfSecret: 'csrf-secret',
      externalBaseUrl: 'https://app.example.com',
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { cookie: 'session=good' },
      payload: { actionId, inputSchemaHash, decision: 'confirm' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({ error: { code: 'chat.origin_invalid' } });
    await app.close();
  });

  it('reject decision terminalizes and returns confirmation.resolved rejected', async () => {
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore({
        rejectPending: vi.fn(async () => ({
          outcome: 'rejected' as const,
          capabilityName: 'orders.ship',
        })),
      }),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: { authorization: 'Bearer good' },
      payload: { actionId, inputSchemaHash, decision: 'reject' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      events: Array<{ type: string; pendingStatus?: string }>;
      result: { pendingStatus: string };
    };
    expect(body.events[0]).toMatchObject({
      type: 'confirmation.resolved',
      pendingStatus: 'rejected',
    });
    expect(body.result.pendingStatus).toBe('rejected');
    await app.close();
  });

  it('/turn returns 409 chat.pending_action_exists when store.inspectSession reports a live pending', async () => {
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore({
        inspectSession: vi.fn(async () => ({
          pending: 'pending' as const,
          actionId,
          expiresAt,
        })),
      }),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/turn',
      headers: { authorization: 'Bearer good' },
      payload: {
        sessionId: '00000000-0000-4000-8000-000000000200',
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ code: 'chat.pending_action_exists', actionId, expiresAt });
    await app.close();
  });

  it('/turn passes owner + chat to inspectSession and hides a pending action the caller does not own', async () => {
    const inspectSession = vi.fn(async () => ({
      pending: 'pending' as const,
      actionId,
      expiresAt,
    }));
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      // A custom store that ignores the scope argument; the ownership-enforced
      // peek is what keeps the action id and expiry from leaking.
      store: fakeStore({
        inspectSession,
        peekPending: vi.fn(async () => ({ found: false as const, reason: 'wrong_owner' as const })),
      }),
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/turn',
      headers: { authorization: 'Bearer good' },
      payload: {
        sessionId: '00000000-0000-4000-8000-000000000200',
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
      },
    });
    expect(inspectSession).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-000000000200',
      expect.any(String),
      { owner: expect.objectContaining({ userId: 'u1' }), chatName: 'confirmChat' },
    );
    expect(res.statusCode).not.toBe(409);
    expect(res.body).not.toContain(actionId);
    expect(res.body).not.toContain('chat.pending_action_exists');
    await app.close();
  });

  it('accepts cookie auth with valid Origin and CSRF header', async () => {
    const secret = 'csrf-secret';
    const auth = { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' };
    const token = issueCsrfToken(secret, csrfBindingFromAuth(auth));
    const app = Fastify();
    registerChatRoutes(app, routeConfig(createTestContext()), [chat], {
      store: fakeStore({
        rejectPending: vi.fn(async () => ({
          outcome: 'rejected' as const,
          capabilityName: 'orders.ship',
        })),
      }),
      authCookieNames: ['session'],
      csrfSecret: secret,
      externalBaseUrl: 'https://app.example.com',
    });
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/chat/confirmChat/confirm',
      headers: {
        cookie: 'session=good',
        origin: 'https://app.example.com',
        [CHAT_CSRF_HEADER_NAME]: token,
      },
      payload: { actionId, inputSchemaHash, decision: 'reject' },
    });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});

describe('registerChatRoutes browser-security configuration', () => {
  const chat = defineChat({ name: 'cfgChat', access: {}, streaming: false, instructions: ['x'] });

  it('warns at registration when cookie auth is on without csrfSecret/externalBaseUrl', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      registerChatRoutes(Fastify(), routeConfig(createTestContext()), [chat], {
        authCookieNames: ['session'],
        csrfSecret: 'secret',
      });
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]?.[0]);
      expect(message).toContain('externalBaseUrl');
      expect(message).toContain('requireBrowserSecurity');
    } finally {
      warn.mockRestore();
    }
  });

  it('throws at registration with requireBrowserSecurity: true and incomplete settings', () => {
    expect(() =>
      registerChatRoutes(Fastify(), routeConfig(createTestContext()), [chat], {
        authCookieNames: ['session'],
        requireBrowserSecurity: true,
      }),
    ).toThrow(/csrfSecret and externalBaseUrl/);
  });

  it('stays silent when the settings are complete or cookie auth is off', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      registerChatRoutes(Fastify(), routeConfig(createTestContext()), [chat], {
        authCookieNames: ['session'],
        csrfSecret: 'secret',
        externalBaseUrl: 'https://app.example.com',
        requireBrowserSecurity: true,
      });
      registerChatRoutes(Fastify(), routeConfig(createTestContext()), [chat], {
        requireBrowserSecurity: true,
      });
      registerChatRoutes(Fastify(), routeConfig(createTestContext()), [chat]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
