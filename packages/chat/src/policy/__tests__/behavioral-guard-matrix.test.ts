import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestContext, mockAI } from '@plumbus/core/testing';
import { defineChat } from '../../define/defineChat.js';
import { runChatTurn } from '../../runtime/run-turn.js';
import { createInMemoryChatSessionStore } from '../../session/in-memory-session-store.js';
import * as sessionService from '../../session/service.js';
import type { GuardState } from '../../types/policy.js';
import type { ChatSessionRow } from '../../types/session.js';
import { behavioralPostGuard, behavioralPreGuard } from '../behavioral-guard.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('C8 behavioral cooldown matrix', () => {
  it('budget trigger records cooldown after post-guard', async () => {
    const updateSpy = vi.spyOn(sessionService, 'updateSessionBehavioralState').mockResolvedValue();
    vi.spyOn(sessionService, 'loadSession').mockResolvedValue({
      id: 'sess-1',
      behavioralState: {},
    } as ChatSessionRow);
    vi.spyOn(sessionService, 'loadMergedUserBehavioralState').mockResolvedValue({});

    const turnCtx = {
      sessionId: 'sess-1',
      ordinal: 1,
      userId: 'user-1',
      audience: 'user',
      locale: 'en',
    };

    await behavioralPostGuard(turnCtx, {
      ctx: createTestContext(),
      chatName: 'help',
      policy: {
        behavioral: {
          cooldowns: [{ trigger: 'budget', count: 1, durationSeconds: 60, scope: 'session' }],
        },
      },
      resolvedSources: new Set(),
      saveToDb: true,
      lastBudgetOrGuardSignal: 'budget',
      modelOutput: { inScope: true, answer: 'ok' },
    });

    expect(updateSpy).toHaveBeenCalledWith(
      expect.anything(),
      'sess-1',
      expect.objectContaining({
        'cooldown:budget:session:sess-1': expect.objectContaining({
          until: expect.any(Number),
        }),
      }),
    );

    updateSpy.mockRestore();
  });

  it('user scope pre-guard merges behavioral state across sessions', async () => {
    vi.spyOn(sessionService, 'loadSession').mockResolvedValue({
      id: 'sess-2',
      behavioralState: {},
    } as ChatSessionRow);
    vi.spyOn(sessionService, 'loadMergedUserBehavioralState').mockResolvedValue({
      'cooldown:budget:user:user-1': { until: Date.now() + 60_000 },
    });

    const verdict = await behavioralPreGuard(
      {
        sessionId: 'sess-2',
        ordinal: 0,
        userId: 'user-1',
        audience: 'user',
        locale: 'en',
      },
      {
        ctx: createTestContext(),
        chatName: 'help',
        policy: {
          behavioral: {
            cooldowns: [{ trigger: 'budget', count: 1, durationSeconds: 60, scope: 'user' }],
          },
        },
        resolvedSources: new Set(),
        saveToDb: true,
      },
    );

    expect(verdict.decision).toBe('block');
    expect(verdict.reason).toBe('cooldown_active');
  });

  it('session-scoped cooldown from another session does not block the current session', async () => {
    vi.spyOn(sessionService, 'loadSession').mockResolvedValue({
      id: 'sess-b',
      behavioralState: {},
    } as ChatSessionRow);
    vi.spyOn(sessionService, 'loadMergedUserBehavioralState').mockResolvedValue({
      'cooldown:budget:session:sess-a': { until: Date.now() + 60_000 },
    });

    const verdict = await behavioralPreGuard(
      {
        sessionId: 'sess-b',
        ordinal: 0,
        userId: 'user-1',
        audience: 'user',
        locale: 'en',
      },
      {
        ctx: createTestContext(),
        chatName: 'help',
        policy: {
          behavioral: {
            cooldowns: [{ trigger: 'budget', count: 1, durationSeconds: 60, scope: 'user' }],
          },
        },
        resolvedSources: new Set(),
        saveToDb: true,
      },
    );

    expect(verdict.decision).toBe('allow');
  });

  it('fresher cross-session user cooldown overrides stale local copy', async () => {
    vi.spyOn(sessionService, 'loadSession').mockResolvedValue({
      id: 'sess-b',
      behavioralState: {
        'cooldown:budget:user:user-1': { until: Date.now() - 60_000 },
      },
    } as ChatSessionRow);
    vi.spyOn(sessionService, 'loadMergedUserBehavioralState').mockResolvedValue({
      'cooldown:budget:user:user-1': { until: Date.now() + 60_000 },
    });

    const verdict = await behavioralPreGuard(
      {
        sessionId: 'sess-b',
        ordinal: 0,
        userId: 'user-1',
        audience: 'user',
        locale: 'en',
      },
      {
        ctx: createTestContext(),
        chatName: 'help',
        policy: {
          behavioral: {
            cooldowns: [{ trigger: 'budget', count: 1, durationSeconds: 60, scope: 'user' }],
          },
        },
        resolvedSources: new Set(),
        saveToDb: true,
      },
    );

    expect(verdict.decision).toBe('block');
    expect(verdict.reason).toBe('cooldown_active');
  });

  it('guardFailure trigger records cooldown after post-guard', async () => {
    const updateSpy = vi.spyOn(sessionService, 'updateSessionBehavioralState').mockResolvedValue();
    vi.spyOn(sessionService, 'loadSession').mockResolvedValue({
      id: 'sess-1',
      behavioralState: {},
    } as ChatSessionRow);
    vi.spyOn(sessionService, 'loadMergedUserBehavioralState').mockResolvedValue({});

    await behavioralPostGuard(
      {
        sessionId: 'sess-1',
        ordinal: 1,
        userId: 'user-1',
        audience: 'user',
        locale: 'en',
      },
      {
        ctx: createTestContext(),
        chatName: 'help',
        policy: {
          behavioral: {
            cooldowns: [
              { trigger: 'guardFailure', count: 1, durationSeconds: 60, scope: 'session' },
            ],
          },
        },
        resolvedSources: new Set(),
        saveToDb: true,
        lastBudgetOrGuardSignal: 'guardFailure',
        modelOutput: { inScope: true, answer: 'ok' },
      },
    );

    expect(updateSpy).toHaveBeenCalledWith(
      expect.anything(),
      'sess-1',
      expect.objectContaining({
        'cooldown:guardFailure:session:sess-1': expect.objectContaining({
          until: expect.any(Number),
        }),
      }),
    );

    updateSpy.mockRestore();
  });

  it('windowSeconds resets trigger count after the sliding window elapses', async () => {
    const updateSpy = vi.spyOn(sessionService, 'updateSessionBehavioralState').mockResolvedValue();
    vi.spyOn(sessionService, 'loadSession').mockResolvedValue({
      id: 'sess-1',
      behavioralState: {
        'budget:session:sess-1': { count: 1, windowStart: Date.now() - 120_000 },
      },
    } as ChatSessionRow);
    vi.spyOn(sessionService, 'loadMergedUserBehavioralState').mockResolvedValue({});

    await behavioralPostGuard(
      {
        sessionId: 'sess-1',
        ordinal: 2,
        userId: 'user-1',
        audience: 'user',
        locale: 'en',
      },
      {
        ctx: createTestContext(),
        chatName: 'help',
        policy: {
          behavioral: {
            cooldowns: [
              {
                trigger: 'budget',
                count: 2,
                windowSeconds: 60,
                durationSeconds: 30,
                scope: 'session',
              },
            ],
          },
        },
        resolvedSources: new Set(),
        saveToDb: true,
        lastBudgetOrGuardSignal: 'budget',
        modelOutput: { inScope: true, answer: 'ok' },
      },
    );

    const saved = updateSpy.mock.calls[0]?.[2] as Record<string, { count?: number }>;
    expect(saved['budget:session:sess-1']?.count).toBe(1);
    expect(saved['cooldown:budget:session:sess-1']).toBeUndefined();

    updateSpy.mockRestore();
  });

  it('reads fresh session in pre-guard and skips redundant post-guard DB reads on normal no-trigger turns', async () => {
    const store = createInMemoryChatSessionStore();
    const ctx = createTestContext();
    const session = await store.createSession?.(ctx, {
      chatName: 'help',
      userId: 'user-1',
      audience: 'user',
      locale: 'en',
    });
    if (!session) throw new Error('expected session');
    const loadSessionSpy = vi.spyOn(store, 'loadSession');
    const loadMergedSpy = vi.spyOn(store, 'loadMergedUserBehavioralState');
    const updateSpy = vi.spyOn(store, 'updateSessionBehavioralState');

    const turnCtx = {
      sessionId: session.id,
      ordinal: 0,
      userId: 'user-1',
      audience: 'user',
      locale: 'en',
    };

    // Session-scoped normal turn: 1 fresh loadSession in pre-guard, 0 in post-guard
    const sessionState: GuardState = {
      ctx,
      chatName: 'help',
      policy: {
        behavioral: {
          cooldowns: [{ trigger: 'refusal', count: 2, durationSeconds: 60, scope: 'session' }],
        },
      },
      saveToDb: true,
      sessionStore: store,
      modelOutput: { inScope: true, answer: 'hello' },
    };
    expect((await behavioralPreGuard(turnCtx, sessionState)).decision).toBe('allow');
    expect((await behavioralPostGuard(turnCtx, sessionState)).decision).toBe('allow');
    expect(loadSessionSpy).toHaveBeenCalledTimes(1);
    expect(loadMergedSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();

    loadSessionSpy.mockClear();

    // User-scoped normal turn: 1 fresh loadSession + 1 loadMergedUserBehavioralState in pre, 0 in post
    const userState: GuardState = {
      ctx,
      chatName: 'help',
      policy: {
        behavioral: {
          cooldowns: [{ trigger: 'refusal', count: 2, durationSeconds: 60, scope: 'user' }],
        },
      },
      saveToDb: true,
      sessionStore: store,
      modelOutput: { inScope: true, answer: 'hello' },
    };
    expect((await behavioralPreGuard(turnCtx, userState)).decision).toBe('allow');
    expect((await behavioralPostGuard(turnCtx, userState)).decision).toBe('allow');
    expect(loadSessionSpy).toHaveBeenCalledTimes(1);
    expect(loadMergedSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('enforces a session cooldown activated by a concurrent turn during async preflight instead of trusting an earlier snapshot', async () => {
    const inner = createInMemoryChatSessionStore();
    const sessionId = '55555555-5555-4555-8555-555555555555';
    let concurrentCooldownActivated = false;

    const store = {
      ...inner,
      async aggregateForBudget(
        c: Parameters<NonNullable<typeof inner.aggregateForBudget>>[0],
        q: Parameters<NonNullable<typeof inner.aggregateForBudget>>[1],
      ) {
        // Simulate a concurrent turn activating a session cooldown while budget
        // preflight is running (after getOrCreateSession returned the earlier snapshot).
        if (!concurrentCooldownActivated) {
          concurrentCooldownActivated = true;
          await inner.updateSessionBehavioralState(c, sessionId, {
            [`cooldown:refusal:session:${sessionId}`]: { until: Date.now() + 60_000 },
          });
        }
        if (!inner.aggregateForBudget) throw new Error('expected aggregateForBudget');
        return inner.aggregateForBudget(c, q);
      },
    };

    const ctx = createTestContext({
      auth: { userId: 'user-1', roles: ['user'], scopes: [], provider: 'test' },
      ai: mockAI({
        generate: {
          inScope: true,
          answer: 'should never be generated',
          refusalReason: null,
          citedSources: [],
          requestedAction: null,
        },
      }),
    });
    const chat = defineChat({
      name: 'help',
      access: {},
      instructions: ['Be helpful'],
      budget: { perSession: { turns: 10 } },
      policy: {
        behavioral: {
          cooldowns: [{ trigger: 'refusal', count: 1, durationSeconds: 60, scope: 'session' }],
        },
      },
    });

    const events = [];
    for await (const evt of runChatTurn(
      ctx,
      { chatDefinition: chat, sessionId, userMessage: 'hi', audience: 'user', locale: 'en' },
      { sessionStore: store },
    )) {
      events.push(evt);
    }

    expect(events).toContainEqual(
      expect.objectContaining({ type: 'notice', code: 'chat.cooldown_active' }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'turn.failed', code: 'cooldown_active' }),
    );
    expect(events.some((e) => e.type === 'turn.completed')).toBe(false);
  });

  it('performs fresh reads and persists cooldown when a trigger fires in post-guard, then enforces on next turn', async () => {
    const store = createInMemoryChatSessionStore();
    const ctx = createTestContext({
      auth: { userId: 'user-1', roles: ['user'], scopes: [], provider: 'test' },
      ai: mockAI({
        generate: {
          inScope: false,
          answer: '',
          refusalReason: 'off_topic',
          citedSources: [],
          requestedAction: null,
        },
      }),
    });
    const chat = defineChat({
      name: 'help',
      access: {},
      instructions: ['Be helpful'],
      policy: {
        behavioral: {
          cooldowns: [{ trigger: 'refusal', count: 1, durationSeconds: 60, scope: 'user' }],
        },
      },
    });
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const loadSessionSpy = vi.spyOn(store, 'loadSession');
    const updateSpy = vi.spyOn(store, 'updateSessionBehavioralState');

    // Turn 1: refusal fires -> pre-guard reads fresh, post-guard reads fresh and persists cooldown
    const turn1Events = [];
    for await (const evt of runChatTurn(
      ctx,
      { chatDefinition: chat, sessionId, userMessage: 'off topic', audience: 'user', locale: 'en' },
      { sessionStore: store },
    )) {
      turn1Events.push(evt);
    }
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(loadSessionSpy).toHaveBeenCalledTimes(2); // 1 fresh read in pre-guard + 1 fresh read in post-guard on trigger
    const savedState = store.__sessions.get(sessionId)?.behavioralState ?? {};
    expect(savedState['cooldown:refusal:user:user-1']).toBeDefined();

    // Turn 2: pre-guard blocks with cooldown_active
    const turn2Events = [];
    for await (const evt of runChatTurn(
      ctx,
      { chatDefinition: chat, sessionId, userMessage: 'retry', audience: 'user', locale: 'en' },
      { sessionStore: store },
    )) {
      turn2Events.push(evt);
    }
    expect(turn2Events).toContainEqual(
      expect.objectContaining({ type: 'turn.failed', code: 'cooldown_active' }),
    );
  });

  it('prunes expired cooldowns in post-guard when cooldown expires before or mid-turn', async () => {
    const store = createInMemoryChatSessionStore();
    const ctx = createTestContext();
    const now = Date.now();
    const session = await store.createSession?.(ctx, {
      chatName: 'help',
      userId: 'user-1',
      audience: 'user',
      locale: 'en',
    });
    if (!session) throw new Error('expected session');
    // Cooldown expired right at pre-guard boundary (allowed by pre-guard, must be pruned by post-guard)
    session.behavioralState = {
      [`cooldown:refusal:session:${session.id}`]: { until: now - 10 },
      [`refusal:session:${session.id}`]: { count: 0, windowStart: now - 5000 },
    };

    const turnCtx = {
      sessionId: session.id,
      ordinal: 1,
      userId: 'user-1',
      audience: 'user',
      locale: 'en',
    };
    const state: GuardState = {
      ctx,
      chatName: 'help',
      policy: {
        behavioral: {
          cooldowns: [{ trigger: 'refusal', count: 2, durationSeconds: 60, scope: 'session' }],
        },
      },
      saveToDb: true,
      session,
      sessionStore: store,
      modelOutput: { inScope: true, answer: 'back in scope' },
    };

    expect((await behavioralPreGuard(turnCtx, state)).decision).toBe('allow');
    expect((await behavioralPostGuard(turnCtx, state)).decision).toBe('allow');

    const stored = store.__sessions.get(session.id)?.behavioralState ?? {};
    expect(stored[`cooldown:refusal:session:${session.id}`]).toBeUndefined();
  });
});
