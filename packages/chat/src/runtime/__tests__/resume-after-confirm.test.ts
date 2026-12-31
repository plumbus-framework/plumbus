import type { ExecutionContext } from '@plumbus/core';
import { createTestContext, mockAI } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { orderAction } from '../../capabilities/__tests__/order-action.js';
import { defineChat } from '../../define/defineChat.js';
import { chatPendingActionRepo } from '../../internal/chat-repos.js';
import {
  pendingRow as makePendingRow,
  minimalResume,
} from '../../session/__tests__/pending-fixtures.js';
import type { ChatPendingActionV2 } from '../../session/pending-action-v2.js';
import type { ChatEvent } from '../../types/event.js';
import type { ChatConversationStore } from '../chat-conversation-store.js';
import { resumeAfterConfirm } from '../resume-after-confirm.js';

import * as runTurn from '../run-turn.js';

function resumeWithUsage() {
  return minimalResume({
    proposalAssistantTurnId: 'prop-1',
    messages: [{ role: 'user', content: 'ship it' }],
    counters: {
      toolRoundsUsed: 2,
      flowStartsUsed: 1,
      flowAwaitMsUsed: 100,
      inputTokensUsed: 50,
      outputTokensUsed: 25,
      costUsed: 0.01,
    },
  });
}

function pendingRow(overrides: Partial<ChatPendingActionV2> = {}) {
  return makePendingRow('00000000-0000-4000-8000-000000000100', {
    status: 'confirming',
    attemptId: 'attempt-1',
    resumePayload: resumeWithUsage(),
    ...overrides,
  });
}

function fakeStore(overrides: Partial<ChatConversationStore> = {}): ChatConversationStore {
  return {
    acquireSessionMutation: vi.fn(async () => ({
      acquired: true as const,
      lease: {
        sessionId: '00000000-0000-4000-8000-000000000100',
        leaseToken: 'lease-1',
        acquiredAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        sessionRevision: 0,
      },
    })),
    renewSessionMutation: vi.fn(async () => ({ renewed: true })),
    releaseSessionMutation: vi.fn(async () => {}),
    commitTurn: vi.fn(),
    commitProposal: vi.fn(),
    claimPending: vi.fn(),
    markExecutionStarted: vi.fn(async () => {}),
    completePending: vi.fn(async () => ({ committedRevision: 1 })),
    inspectSession: vi.fn(),
    peekPending: vi.fn(),
    rejectPending: vi.fn(),
    commitResumeProposal: vi.fn(),
    ...overrides,
  };
}

function ctxWithCap(
  handler: (ctx: ExecutionContext) => Promise<{ ok: boolean }> = async () => ({ ok: true }),
) {
  const cap = orderAction({
    name: 'ship',
    access: {},
    input: z.object({ orderId: z.string() }),
    handler,
  });
  return createTestContext({
    capabilities: [cap],
    ai: mockAI({
      generate: {
        inScope: true,
        answer: 'Shipped',
        refusalReason: null,
        citedSources: [],
        requestedAction: null,
      },
    }),
  });
}

describe('resumeAfterConfirm', () => {
  afterEach(() => vi.restoreAllMocks());

  function spyOnResume() {
    return vi.spyOn(runTurn, 'resumeToolLoop');
  }

  it('restores cumulative counters without resetting them', async () => {
    const payload = resumeWithUsage();
    const resumeToolLoopMock = spyOnResume().mockResolvedValue({
      kind: 'answer',
      answer: 'done',
      inScope: true,
      refusalReason: null,
      model: 'test',
      provider: 'mock',
      usage: { tokensIn: 1, tokensOut: 2 },
      cost: 0,
      sourceRefs: [],
      toolsExecuted: [],
    });
    const store = fakeStore();
    let result: unknown;
    await resumeAfterConfirm(ctxWithCap(), {
      chat: defineChat({ name: 'help', access: {}, instructions: ['x'] }),
      store,
      pending: pendingRow({ resumePayload: payload }),
      owner: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
      emit: () => {},
      onResult: (r) => {
        result = r;
      },
    });
    expect(resumeToolLoopMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        counters: payload.counters,
      }),
    );
    expect(result).toMatchObject({ resume: { status: 'completed' } });
  });

  it('executes the confirmed capability then emits tool.completed + turn.completed', async () => {
    const store = fakeStore();
    const events: Array<{ type: string }> = [];
    let result: unknown;
    await resumeAfterConfirm(ctxWithCap(), {
      chat: defineChat({ name: 'help', access: {}, instructions: ['x'] }),
      store,
      pending: pendingRow(),
      owner: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
      emit: (evt) => {
        events.push(evt);
      },
      onResult: (r) => {
        result = r;
      },
    });
    expect(events.some((e) => e.type === 'tool.completed')).toBe(true);
    expect(events.some((e) => e.type === 'turn.completed')).toBe(true);
    expect(events.some((e) => e.type === 'confirmation.resolved')).toBe(true);
    expect(store.completePending).toHaveBeenCalledWith(
      expect.objectContaining({ terminalStatus: 'confirmed', resumeTurn: expect.any(Object) }),
    );
    expect(result).toMatchObject({
      pendingStatus: 'confirmed',
      execution: { status: 'succeeded' },
      resume: { status: 'completed' },
    });
  });

  it('returns a legacy client-mode continuation to the caller without persisting its prose or argument previews', async () => {
    spyOnResume().mockResolvedValue({
      kind: 'answer',
      answer: 'private-answer',
      inScope: true,
      refusalReason: null,
      model: 'test',
      provider: 'mock',
      usage: { tokensIn: 1, tokensOut: 2 },
      cost: 0.001,
      sourceRefs: [],
      toolsExecuted: [
        {
          toolCallId: 'tc-1',
          name: 'orders.ship',
          kind: 'capability',
          mode: 'confirm',
          status: 'completed',
          argsPreview: { value: 'private-input' },
        },
      ],
    });
    const store = fakeStore();
    const events: ChatEvent[] = [];
    await resumeAfterConfirm(ctxWithCap(), {
      chat: defineChat({ name: 'help', access: {}, persistence: { messageContent: 'client' } }),
      store,
      pending: pendingRow(),
      owner: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
      emit: (event) => events.push(event),
      onResult: () => {},
    });
    expect(events).toContainEqual({ type: 'message.delta', text: 'private-answer' });
    const write = vi.mocked(store.completePending).mock.calls[0]?.[0];
    expect(write).toMatchObject({
      terminalStatus: 'confirmed',
      resumeTurn: {
        content: '',
        tokensIn: 1,
        tokensOut: 2,
        toolsExecuted: [{ status: 'completed' }],
      },
    });
    expect(JSON.stringify(write)).not.toContain('private-');
  });

  it('blocks a live schema transform that changes the stored input during resume', async () => {
    const resumeToolLoopMock = spyOnResume();
    const handler = vi.fn(async () => ({ ok: true }));
    const cap = orderAction({
      name: 'ship',
      access: {},
      input: z.object({ amount: z.number().transform((n) => n * 100) }),
      effects: { data: ['orders:write'], events: [], external: [], ai: false },
      handler,
    });
    const ctx = createTestContext({ capabilities: [cap] });
    const store = fakeStore();
    const onResult = vi.fn();
    await resumeAfterConfirm(ctx, {
      chat: defineChat({ name: 'help', access: {}, instructions: ['x'] }),
      store,
      pending: pendingRow({ input: { amount: 500 } }),
      owner: ctx.auth,
      emit: () => {},
      onResult,
    });
    expect(handler).not.toHaveBeenCalled();
    expect(resumeToolLoopMock).not.toHaveBeenCalled();
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({
        pendingStatus: 'failed',
        execution: { status: 'failed' },
      }),
    );
  });

  it.each([
    ['plain', 'chat.tool_failed', 'The chat turn could not be completed'],
    ['internal', 'chat.tool_failed', 'The chat turn could not be completed'],
    ['forbidden', 'chat.tool_access_denied', 'Access denied'],
    ['validation', 'chat.tool_failed', 'caller-facing detail'],
  ] as const)('maps %s to a client-safe tool.failed event', async (error, code, message) => {
    const ctx = ctxWithCap(async (ctx) => {
      if (error === 'plain') throw new TypeError('private detail');
      throw ctx.errors[error](error === 'validation' ? 'caller-facing detail' : 'private detail');
    });
    const store = fakeStore();
    const events: Array<{ type: string; code?: string }> = [];
    await resumeAfterConfirm(ctx, {
      chat: defineChat({ name: 'help', access: {}, instructions: ['x'] }),
      store,
      pending: pendingRow(),
      owner: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
      emit: (evt) => {
        events.push(evt);
      },
      onResult: () => {},
    });
    expect(events.find((evt) => evt.type === 'tool.failed')).toMatchObject({ code, message });
    expect(JSON.stringify(events)).not.toContain('private detail');
    expect(events.some((e) => e.type === 'turn.failed' && e.code === 'chat.tool_failed')).toBe(
      true,
    );
    expect(store.completePending).toHaveBeenCalledWith(
      expect.objectContaining({ terminalStatus: 'failed' }),
    );
    expect(store.completePending).not.toHaveBeenCalledWith(
      expect.objectContaining({ resumeTurn: expect.anything() }),
    );
  });

  it('resume-fail-after-invoke keeps execution succeeded and emits turn.failed chat.resume_failed without rollback', async () => {
    const resumeToolLoopMock = spyOnResume().mockRejectedValue(new Error('resume blew up'));
    const store = fakeStore();
    const events: Array<{ type: string; code?: string }> = [];
    let result: unknown;
    await resumeAfterConfirm(ctxWithCap(), {
      chat: defineChat({ name: 'help', access: {}, instructions: ['x'] }),
      store,
      pending: pendingRow(),
      owner: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
      emit: (evt) => {
        events.push(evt);
      },
      onResult: (r) => {
        result = r;
      },
    });
    expect(result).toMatchObject({
      execution: { status: 'succeeded' },
      resume: { status: 'failed' },
    });
    expect(store.completePending).toHaveBeenCalledWith(
      expect.objectContaining({ terminalStatus: 'confirmed' }),
    );
    expect(events.some((e) => e.type === 'turn.failed' && e.code === 'chat.resume_failed')).toBe(
      true,
    );
    expect(resumeToolLoopMock).toHaveBeenCalledTimes(1);
  });

  it('preserves successful tool execution when resume returns a structured compatibility failure', async () => {
    spyOnResume().mockResolvedValue({
      kind: 'failed',
      failure: {
        type: 'turn.failed',
        code: 'chat.core_version_unsupported',
        message: 'tool AI overrides require a newer core',
      },
    });
    const store = fakeStore();
    const events: ChatEvent[] = [];
    let result: unknown;

    await resumeAfterConfirm(ctxWithCap(), {
      chat: defineChat({ name: 'help', access: {}, instructions: ['x'] }),
      store,
      pending: pendingRow(),
      owner: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
      emit: (event) => events.push(event),
      onResult: (value) => {
        result = value;
      },
    });

    expect(result).toMatchObject({
      pendingStatus: 'confirmed',
      execution: { status: 'succeeded' },
      resume: { status: 'failed' },
    });
    expect(store.completePending).toHaveBeenCalledWith(
      expect.objectContaining({ terminalStatus: 'confirmed' }),
    );
    expect(store.completePending).not.toHaveBeenCalledWith(
      expect.objectContaining({ resumeTurn: expect.anything() }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'turn.failed',
        code: 'chat.core_version_unsupported',
      }),
    );
  });

  it.each([
    'server',
    'client',
  ] as const)('resumes with one answer-only completion in %s mode', async (messageContent) => {
    const ctx = ctxWithCap();
    const generation = vi.spyOn(ctx.ai, 'generateWithUsage');
    const store = fakeStore();
    const events: ChatEvent[] = [];
    await resumeAfterConfirm(ctx, {
      chat: defineChat({
        name: 'help',
        access: {},
        instructions: ['x'],
        persistence: { messageContent },
        policy: { toolCalling: { enabled: true, capabilities: ['orders.ship'] } },
      }),
      store,
      pending: pendingRow(),
      owner: ctx.auth,
      emit: (event) => events.push(event),
      onResult: () => {},
    });
    expect(events).toContainEqual({ type: 'message.delta', text: 'Shipped' });
    expect(generation).toHaveBeenCalledTimes(1);
    const request = generation.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      prompt: 'chat.turn',
      messages: expect.arrayContaining([
        expect.objectContaining({ role: 'tool', toolCallId: 'tc-1' }),
      ]),
    });
    expect(request).not.toHaveProperty('tools');
    expect(request).not.toHaveProperty('toolChoice');
    expect(events.at(-1)?.type).toBe('turn.completed');
    expect(events.some((event) => event.type === 'confirmation_required')).toBe(false);
    expect(store.commitResumeProposal).not.toHaveBeenCalled();
    expect(store.completePending).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        terminalStatus: 'confirmed',
        resumeTurn: expect.objectContaining({
          content: messageContent === 'server' ? 'Shipped' : '',
        }),
      }),
    );
  });

  it('terminalizes confirming when markExecutionStarted throws', async () => {
    const ctx = ctxWithCap();
    const row = pendingRow();
    await chatPendingActionRepo(ctx).create(row);
    const store = fakeStore({
      markExecutionStarted: vi.fn(async () => {
        throw new Error('storage unavailable');
      }),
    });
    const events: ChatEvent[] = [];
    await resumeAfterConfirm(ctx, {
      chat: defineChat({ name: 'help', access: {}, instructions: ['x'] }),
      store,
      pending: row,
      owner: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
      emit: (evt) => {
        events.push(evt);
      },
      onResult: () => {},
    });
    const updated = await chatPendingActionRepo(ctx).findById(row.id);
    expect(updated?.status).toBe('failed');
    expect(events.some((e) => e.type === 'turn.failed')).toBe(true);
  });
});
