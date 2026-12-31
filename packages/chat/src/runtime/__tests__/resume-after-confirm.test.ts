import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from '@plumbus/core/zod';
import {
  CapabilityRegistry,
  buildCapabilityRuntimeDeps,
  createExecutionContext,
  defineCapability,
} from '@plumbus/core';
import { createTestContext, mockAI } from '@plumbus/core/testing';
import { defineChat } from '../../define/defineChat.js';
import type {
  ChatPendingActionV2,
  ChatToolResumePayloadV1,
} from '../../session/pending-action-v2.js';
import type { ChatConversationStore } from '../chat-conversation-store.js';
import type { ChatEvent } from '../../types/event.js';
import { chatPendingActionRepo } from '../../internal/chat-repos.js';
import { resumeAfterConfirm } from '../resume-after-confirm.js';

import * as runTurn from '../run-turn.js';

vi.mock('../run-turn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof runTurn>();
  return { ...actual, resumeToolLoop: vi.fn() };
});

const resumeToolLoopMock = vi.mocked(runTurn.resumeToolLoop);

function minimalResume(overrides: Partial<ChatToolResumePayloadV1> = {}): ChatToolResumePayloadV1 {
  return {
    version: 1,
    chatName: 'help',
    logicalTurnId: 'lt-1',
    proposalAssistantTurnId: 'prop-1',
    toolCallId: 'tc-1',
    toolName: 'orders.ship',
    messages: [{ role: 'user', content: 'ship it' }],
    counters: {
      toolRoundsUsed: 2,
      flowStartsUsed: 1,
      flowAwaitMsUsed: 100,
      inputTokensUsed: 50,
      outputTokensUsed: 25,
      costUsed: 0.01,
    },
    toolsExecuted: [],
    sourceRefs: [],
    ...overrides,
  };
}

function pendingRow(overrides: Partial<ChatPendingActionV2> = {}): ChatPendingActionV2 {
  return {
    version: 2,
    id: '00000000-0000-4000-8000-000000000101',
    sessionId: '00000000-0000-4000-8000-000000000100',
    expectedSessionRevision: 0,
    capabilityName: 'orders.ship',
    input: { orderId: 'o-1' },
    inputSchemaHash: 'hash-a',
    toolBindingHash: 'bind-a',
    confirmationMessage: 'Ship?',
    status: 'confirming',
    attemptId: 'attempt-1',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    resumePayload: minimalResume(),
    ...overrides,
  };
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
    commitResumeProposal: vi.fn(async () => ({
      committedRevision: 1,
      ordinals: [2],
      actionId: 'new-action',
    })),
    ...overrides,
  };
}

function ctxWithCap() {
  const cap = defineCapability({
    name: 'ship',
    kind: 'action',
    domain: 'orders',
    access: {},
    input: z.object({ orderId: z.string() }),
    output: z.object({ ok: z.boolean() }),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => ({ ok: true }),
  });
  const registry = new CapabilityRegistry();
  registry.register(cap);
  const base = createTestContext({ ai: mockAI({ generate: { ok: true } }) });
  return createExecutionContext({
    auth: base.auth,
    data: base.data,
    events: base.events,
    audit: base.audit,
    logger: base.logger,
    time: base.time,
    ai: base.ai,
    ...buildCapabilityRuntimeDeps(registry),
  });
}

describe('resumeAfterConfirm', () => {
  beforeEach(() => {
    resumeToolLoopMock.mockReset();
  });

  it('restores cumulative counters without resetting them', async () => {
    const payload = minimalResume();
    resumeToolLoopMock.mockResolvedValue({
      kind: 'answer',
      answer: 'done',
      inScope: true,
      refusalReason: null,
      model: 'test',
      usage: { tokensIn: 1, tokensOut: 2 },
      cost: 0,
      sourceRefs: [],
      toolsExecuted: [],
    });
    const store = fakeStore();
    const events: ChatEvent[] = [];
    let result: unknown;
    await resumeAfterConfirm(ctxWithCap(), {
      chat: defineChat({ name: 'help', access: {}, instructions: ['x'] }),
      store,
      pending: pendingRow({ resumePayload: payload }),
      owner: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
      emit: (evt) => {
        events.push(evt);
      },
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
    expect((result as { resume: { status: string } }).resume.status).toBe('completed');
  });

  it('executes the confirmed capability then emits tool.completed + turn.completed', async () => {
    resumeToolLoopMock.mockResolvedValue({
      kind: 'answer',
      answer: 'Shipped',
      inScope: true,
      refusalReason: null,
      model: 'test',
      usage: { tokensIn: 1, tokensOut: 2 },
      cost: 0.001,
      sourceRefs: [],
      toolsExecuted: [],
    });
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
    resumeToolLoopMock.mockResolvedValue({
      kind: 'answer',
      answer: 'private-answer',
      inScope: true,
      refusalReason: null,
      model: 'test',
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
    const handler = vi.fn(async () => ({ ok: true }));
    const cap = defineCapability({
      name: 'ship',
      domain: 'orders',
      kind: 'action',
      access: {},
      input: z.object({ amount: z.number().transform((n) => n * 100) }),
      output: z.object({ ok: z.boolean() }),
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
    const cap = defineCapability({
      name: 'ship',
      kind: 'action',
      domain: 'orders',
      access: {},
      input: z.object({ orderId: z.string() }),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async (ctx) => {
        if (error === 'plain') throw new TypeError('private detail');
        throw ctx.errors[error](error === 'validation' ? 'caller-facing detail' : 'private detail');
      },
    });
    const registry = new CapabilityRegistry();
    registry.register(cap);
    const base = createTestContext();
    const ctx = createExecutionContext({
      auth: base.auth,
      data: base.data,
      events: base.events,
      audit: base.audit,
      logger: base.logger,
      time: base.time,
      ai: base.ai,
      ...buildCapabilityRuntimeDeps(registry),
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
    resumeToolLoopMock.mockRejectedValue(new Error('resume blew up'));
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
    resumeToolLoopMock.mockResolvedValue({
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

  it.each(['server', 'client'] as const)('nested confirm in %s mode', async (messageContent) => {
    resumeToolLoopMock.mockResolvedValue({
      kind: 'paused',
      newPending: pendingRow({ id: '00000000-0000-4000-8000-000000000202', status: 'pending' }),
      assistantTurn: {
        role: 'assistant',
        content: 'Need another confirm',
        inScope: true,
        sources: [],
        logicalTurnId: 'lt-1',
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        model: '',
        latencyMs: 0,
      },
      confirmation: {
        actionId: '00000000-0000-4000-8000-000000000202',
        capabilityName: 'orders.ship',
        confirmationMessage: 'Again?',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        inputSchemaHash: 'hash-b',
      },
      sourceRefs: [],
      toolsExecuted: [],
    });
    const store = fakeStore();
    const events: ChatEvent[] = [];
    await resumeAfterConfirm(ctxWithCap(), {
      chat: defineChat({
        name: 'help',
        access: {},
        instructions: ['x'],
        persistence: { messageContent },
      }),
      store,
      pending: pendingRow(),
      owner: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
      emit: (evt) => {
        events.push(evt);
      },
      onResult: () => {},
    });
    if (messageContent === 'client') {
      expect(store.commitResumeProposal).not.toHaveBeenCalled();
      expect(store.completePending).toHaveBeenCalledWith(
        expect.objectContaining({ terminalStatus: 'confirmed' }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'turn.failed', code: 'chat.storage_unsupported' }),
      );
      expect(events.some((event) => event.type === 'confirmation_required')).toBe(false);
      return;
    }
    expect(store.commitResumeProposal).toHaveBeenCalled();
    const nested = events.find((e) => e.type === 'confirmation_required');
    expect(nested?.actionId).toBe('00000000-0000-4000-8000-000000000202');
    expect(nested?.inputSchemaHash).toBe('hash-b');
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
