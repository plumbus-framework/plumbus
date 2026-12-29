import { generateDrizzleSchema } from '@plumbus/core/sdk';
import { createTestContext } from '@plumbus/core/testing';
import { describe, expect, it } from 'vitest';
import { chatPendingActionRepo } from '../../internal/chat-repos.js';
import type {
  ChatPendingActionV2,
  ChatToolResumePayloadV1,
} from '../../session/pending-action-v2.js';
import { chatPendingActionEntity } from '../../session/pending-action-entity.js';
import { checkLivePending, rejectPending, terminalizeConfirmingRow } from '../pending-actions.js';
import { createSession } from '../../session/service.js';
import {
  assertChatStorageSupported,
  type ChatTurnWrite,
  createChatConversationStore,
} from '../chat-conversation-store.js';

function minimalResume(overrides: Partial<ChatToolResumePayloadV1> = {}): ChatToolResumePayloadV1 {
  return {
    version: 1,
    chatName: 'help',
    logicalTurnId: 'lt-1',
    proposalAssistantTurnId: 'lt-1',
    toolCallId: 'tc-1',
    toolName: 'orders.ship',
    messages: [{ role: 'user', content: 'ship it' }],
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
    ...overrides,
  };
}

function userTurn(logicalTurnId = 'lt-1'): ChatTurnWrite {
  return {
    role: 'user',
    content: 'ship it',
    inScope: true,
    sources: [],
    logicalTurnId,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    model: '',
    latencyMs: 0,
  };
}

function assistantTurn(logicalTurnId = 'lt-1'): ChatTurnWrite {
  return {
    role: 'assistant',
    content: 'Confirm ship?',
    inScope: true,
    sources: [],
    logicalTurnId,
    tokensIn: 1,
    tokensOut: 2,
    costUsd: 0.001,
    model: 'test',
    latencyMs: 0,
  };
}

function pendingRow(
  sessionId: string,
  overrides: Partial<ChatPendingActionV2> = {},
): ChatPendingActionV2 {
  return {
    version: 2,
    id: '00000000-0000-4000-8000-000000000101',
    sessionId,
    expectedSessionRevision: 0,
    capabilityName: 'orders.ship',
    input: { orderId: 'o-1' },
    inputSchemaHash: 'hash-a',
    toolBindingHash: 'bind-a',
    confirmationMessage: 'Ship?',
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    resumePayload: minimalResume(),
    ...overrides,
  };
}

describe('createChatConversationStore', () => {
  it('encodes proposal, claim and completion with the PostgreSQL timestamp columns and returns ISO strings', async () => {
    const table = generateDrizzleSchema(chatPendingActionEntity);
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const store = createChatConversationStore(ctx);
    const attemptId = 'attempt';
    const acquired = await store.acquireSessionMutation({
      sessionId: session.id,
      ownerToken: attemptId,
      leaseMs: 30_000,
    });
    if (!acquired.acquired) return expect.fail('expected session lease');
    const { lease } = acquired;
    const pending = pendingRow(session.id, { expectedSessionRevision: 1 });
    const now = new Date().toISOString();
    const lookup = { actionId: pending.id, owner: ctx.auth, chatName: 'help', now };

    await store.commitProposal({
      lease,
      expectedRevision: 0,
      userTurn: userTurn(),
      assistantTurn: assistantTurn(),
      pending,
    });
    const raw = () => ctx.data.ChatPendingAction?.findById(pending.id);
    // Exercise the pinned Drizzle encoder on the actual repository values.
    expect(table.expiresAt.mapToDriverValue((await raw())?.expiresAt)).toBe(pending.expiresAt);
    expect(await store.peekPending(lookup)).toMatchObject({ found: true, pending });
    expect(await store.inspectSession(session.id, now)).toMatchObject({
      expiresAt: pending.expiresAt,
    });
    const claim = await store.claimPending({
      ...lookup,
      attemptId,
      inputSchemaHash: pending.inputSchemaHash,
      toolBindingHash: pending.toolBindingHash,
    });
    expect(claim).toMatchObject({
      outcome: 'claimed',
      pending: { expiresAt: pending.expiresAt, claimedAt: now },
    });
    const executionStartedAt = new Date(Date.parse(now) + 1).toISOString();
    const completedAt = new Date(Date.parse(now) + 2).toISOString();
    await store.markExecutionStarted({ actionId: pending.id, attemptId, executionStartedAt });
    await store.completePending({
      actionId: pending.id,
      attemptId,
      lease,
      expectedRevision: 1,
      terminalStatus: 'confirmed',
      completedAt,
    });
    const stored = await raw();
    expect(table.claimedAt.mapToDriverValue(stored?.claimedAt)).toBe(now);
    expect(table.executionStartedAt.mapToDriverValue(stored?.executionStartedAt)).toBe(
      executionStartedAt,
    );
    expect(table.completedAt.mapToDriverValue(stored?.completedAt)).toBe(completedAt);
    expect(await chatPendingActionRepo(ctx).findById(pending.id)).toMatchObject({
      status: 'confirmed',
      claimedAt: now,
      executionStartedAt,
      completedAt,
    });
  });

  it.each([
    'expired',
    'failed',
    'rejected',
  ] as const)('encodes completedAt when pending helpers mark an action %s', async (status) => {
    const ctx = createTestContext();
    const pending = pendingRow('session', {
      status: status === 'failed' ? 'confirming' : 'pending',
      expiresAt: new Date(Date.now() + (status === 'expired' ? -1000 : 60_000)).toISOString(),
    });
    await chatPendingActionRepo(ctx).create(pending);
    if (status === 'expired') {
      await checkLivePending(ctx, pending.sessionId);
    } else if (status === 'failed') {
      await terminalizeConfirmingRow(ctx, {
        actionId: pending.id,
        terminalStatus: status,
        completedAt: new Date().toISOString(),
      });
    } else {
      await rejectPending(ctx, { actionId: pending.id, ownerUserId: 'u1', sessionUserId: 'u1' });
    }
    const stored = await ctx.data.ChatPendingAction?.findById(pending.id);
    expect(stored?.status).toBe(status);
    const table = generateDrizzleSchema(chatPendingActionEntity);
    expect(table.completedAt.mapToDriverValue(stored?.completedAt)).toEqual(expect.any(String));
  });

  it('acquireSessionMutation returns session_busy for a live lease and single-winner otherwise', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const store = createChatConversationStore(ctx);

    const first = await store.acquireSessionMutation({
      sessionId: session.id,
      ownerToken: 'lease-1',
      leaseMs: 30_000,
    });
    expect(first.acquired).toBe(true);

    const busy = await store.acquireSessionMutation({
      sessionId: session.id,
      ownerToken: 'lease-2',
      leaseMs: 30_000,
    });
    expect(busy).toEqual({
      acquired: false,
      reason: 'session_busy',
      heldUntil: expect.any(String),
    });

    await store.releaseSessionMutation({ sessionId: session.id, leaseToken: 'lease-1' });
    const second = await store.acquireSessionMutation({
      sessionId: session.id,
      ownerToken: 'lease-3',
      leaseMs: 30_000,
    });
    expect(second.acquired).toBe(true);
  });

  it('commitProposal writes user+assistant turns + pending and bumps revision once', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const store = createChatConversationStore(ctx);
    const leaseRes = await store.acquireSessionMutation({
      sessionId: session.id,
      ownerToken: 'lease-a',
      leaseMs: 30_000,
    });
    if (!leaseRes.acquired) throw new Error('expected lease');

    const pending = pendingRow(session.id);
    const result = await store.commitProposal({
      lease: leaseRes.lease,
      expectedRevision: 0,
      userTurn: userTurn(),
      assistantTurn: assistantTurn(),
      pending,
    });

    expect(result.committedRevision).toBe(1);
    expect(result.ordinals).toEqual([0, 1]);
    const stored = await ctx.data.ChatPendingAction?.findById(pending.id);
    expect(stored?.status).toBe('pending');
    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: session.id });
    expect(turns?.length).toBe(2);
  });

  it('claimPending flips exactly one concurrent claimer to confirming; the other gets already_claimed', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const store = createChatConversationStore(ctx);
    const pending = pendingRow(session.id);
    await ctx.data.ChatPendingAction?.create(pending);

    const claim1 = store.claimPending({
      actionId: pending.id,
      owner: ctx.auth,
      chatName: 'help',
      inputSchemaHash: 'hash-a',
      toolBindingHash: 'bind-a',
      attemptId: 'attempt-1',
      now: new Date().toISOString(),
    });
    const claim2 = store.claimPending({
      actionId: pending.id,
      owner: ctx.auth,
      chatName: 'help',
      inputSchemaHash: 'hash-a',
      toolBindingHash: 'bind-a',
      attemptId: 'attempt-2',
      now: new Date().toISOString(),
    });
    const [a, b] = await Promise.all([claim1, claim2]);
    const outcomes = [a.outcome, b.outcome].sort();
    expect(outcomes).toEqual(['already_claimed', 'claimed']);
  });

  it('claimPending returns stale when session revision advanced since proposal', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    await ctx.data.ChatSession?.update(session.id, { revision: 2 });
    const store = createChatConversationStore(ctx);
    const pending = pendingRow(session.id, { expectedSessionRevision: 0 });
    await ctx.data.ChatPendingAction?.create(pending);

    const claim = await store.claimPending({
      actionId: pending.id,
      owner: ctx.auth,
      chatName: 'help',
      inputSchemaHash: 'hash-a',
      toolBindingHash: 'bind-a',
      attemptId: 'attempt-1',
      now: new Date().toISOString(),
    });
    expect(claim.outcome).toBe('stale');
  });

  it('claimPending returns binding_changed on inputSchemaHash/toolBindingHash mismatch', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const store = createChatConversationStore(ctx);
    const pending = pendingRow(session.id);
    await ctx.data.ChatPendingAction?.create(pending);

    const claim = await store.claimPending({
      actionId: pending.id,
      owner: ctx.auth,
      chatName: 'help',
      inputSchemaHash: 'wrong',
      toolBindingHash: 'bind-a',
      attemptId: 'attempt-1',
      now: new Date().toISOString(),
    });
    expect(claim.outcome).toBe('binding_changed');
  });

  it('claimPending returns expired and terminalizes an expired pending', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const store = createChatConversationStore(ctx);
    const pending = pendingRow(session.id, {
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    await ctx.data.ChatPendingAction?.create(pending);

    const claim = await store.claimPending({
      actionId: pending.id,
      owner: ctx.auth,
      chatName: 'help',
      inputSchemaHash: 'hash-a',
      toolBindingHash: 'bind-a',
      attemptId: 'attempt-1',
      now: new Date().toISOString(),
    });
    expect(claim.outcome).toBe('expired');
    const row = await ctx.data.ChatPendingAction?.findById(pending.id);
    expect(row?.status).toBe('expired');
  });

  it('completePending(confirmed, resumeTurn) appends the resume turn and bumps revision', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const store = createChatConversationStore(ctx);
    const leaseRes = await store.acquireSessionMutation({
      sessionId: session.id,
      ownerToken: 'lease-r',
      leaseMs: 30_000,
    });
    if (!leaseRes.acquired) throw new Error('expected lease');
    const pending = pendingRow(session.id, {
      status: 'confirming',
      attemptId: 'attempt-r',
    });
    await ctx.data.ChatPendingAction?.create(pending);

    const result = await store.completePending({
      actionId: pending.id,
      attemptId: 'attempt-r',
      lease: leaseRes.lease,
      expectedRevision: 0,
      terminalStatus: 'confirmed',
      completedAt: new Date().toISOString(),
      resumeTurn: assistantTurn('lt-resume'),
    });

    expect(result.committedRevision).toBe(1);
    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: session.id });
    expect(turns?.length).toBe(1);
  });

  it('assertChatStorageSupported throws chat.storage_unsupported when repos lack updateWhere', () => {
    const bareRepo = {
      findById: async () => null,
      create: async (d: unknown) => d,
      update: async (_id: string, d: unknown) => d,
      findMany: async () => [],
    };
    const ctx = createTestContext();
    (ctx.data as Record<string, unknown>).ChatSession = bareRepo;
    expect(() => assertChatStorageSupported(ctx)).toThrowError(
      expect.objectContaining({
        metadata: expect.objectContaining({ code: 'chat.storage_unsupported' }),
      }),
    );
  });

  it("inspectSession with a scope hides pending actions of sessions that are not the caller's", async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'owner',
      audience: 'user',
      locale: 'en',
    });
    await chatPendingActionRepo(ctx).create(pendingRow(session.id));
    const store = createChatConversationStore(ctx);
    const now = new Date().toISOString();
    const owner = { userId: 'owner', roles: [], scopes: [], provider: 'test' };
    const stranger = { userId: 'stranger', roles: [], scopes: [], provider: 'test' };

    // Owner + chat match: the live pending is reported.
    expect(await store.inspectSession(session.id, now, { owner, chatName: 'help' })).toMatchObject({
      pending: 'pending',
      actionId: pendingRow(session.id).id,
    });
    // Another user, or the same user from another chat: looks like no pending action.
    expect(
      await store.inspectSession(session.id, now, { owner: stranger, chatName: 'help' }),
    ).toEqual({ pending: 'none' });
    expect(await store.inspectSession(session.id, now, { owner, chatName: 'billing' })).toEqual({
      pending: 'none',
    });
    // Unknown session id.
    expect(
      await store.inspectSession('00000000-0000-4000-8000-0000000009ff', now, {
        owner,
        chatName: 'help',
      }),
    ).toEqual({ pending: 'none' });
  });

  it('prefers session.tenantId over ctx.auth.tenantId when writing turns', async () => {
    const ctx = createTestContext({
      auth: {
        userId: 'u1',
        tenantId: 'auth-tenant',
        roles: ['user'],
        scopes: [],
        provider: 'test',
      },
    });
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
      tenantId: 'session-tenant',
    });
    const store = createChatConversationStore(ctx);
    const leaseRes = await store.acquireSessionMutation({
      sessionId: session.id,
      ownerToken: 'lease-tenant',
      leaseMs: 30_000,
    });
    if (!leaseRes.acquired) throw new Error('expected lease');

    await store.commitTurn({
      lease: leaseRes.lease,
      expectedRevision: 0,
      turns: [userTurn('lt-tenant')],
    });

    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: session.id });
    expect(turns).toHaveLength(1);
    expect(turns?.[0]?.tenantId).toBe('session-tenant');
  });
});
