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
  vi.useRealTimers();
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
    let initialSnapshot: ChatSessionRow | undefined;

    const cloneSession = (row: ChatSessionRow): ChatSessionRow => ({
      ...row,
      behavioralState: structuredClone(row.behavioralState),
    });

    const store = {
      ...inner,
      async getOrCreateSession(
        c: Parameters<typeof inner.getOrCreateSession>[0],
        args: Parameters<typeof inner.getOrCreateSession>[1],
      ) {
        const snapshot = cloneSession(await inner.getOrCreateSession(c, args));
        initialSnapshot = snapshot;
        return snapshot;
      },
      async loadSession(
        c: Parameters<typeof inner.loadSession>[0],
        id: Parameters<typeof inner.loadSession>[1],
      ) {
        const row = await inner.loadSession(c, id);
        return row ? cloneSession(row) : null;
      },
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
    const loadSessionSpy = vi.spyOn(store, 'loadSession');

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

    // Prove the initial getOrCreateSession snapshot remained detached and empty,
    // so blocking could only succeed because behavioralPreGuard performed a fresh loadSession read.
    expect(initialSnapshot?.behavioralState).toEqual({});
    expect(loadSessionSpy).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'notice', code: 'chat.cooldown_active' }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'turn.failed', code: 'cooldown_active' }),
    );
    expect(events.some((e) => e.type === 'turn.completed')).toBe(false);
  });

  it('computes post-guard cooldown expiry after awaited store reads so slow reads do not write an already-expired cooldown', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const inner = createInMemoryChatSessionStore();
    const ctx = createTestContext();
    const session = await inner.createSession?.(ctx, {
      chatName: 'help',
      userId: 'user-1',
      audience: 'user',
      locale: 'en',
    });
    if (!session) throw new Error('expected session');

    let simulateSlowRead = true;
    const store = {
      ...inner,
      async loadSession(
        c: Parameters<typeof inner.loadSession>[0],
        id: Parameters<typeof inner.loadSession>[1],
      ) {
        if (simulateSlowRead) {
          simulateSlowRead = false;
          // Simulate a 1.2-second DB read against a 1-second cooldown duration.
          vi.advanceTimersByTime(1200);
        }
        const row = await inner.loadSession(c, id);
        return row ? { ...row, behavioralState: structuredClone(row.behavioralState) } : null;
      },
    };

    const policy = {
      behavioral: {
        cooldowns: [
          { trigger: 'refusal' as const, count: 1, durationSeconds: 1, scope: 'session' as const },
        ],
      },
    };
    const turnCtx = {
      sessionId: session.id,
      ordinal: 0,
      userId: 'user-1',
      audience: 'user',
      locale: 'en',
    };

    // Post-guard fires refusal with a 1s cooldown while loadSession takes 1.2s.
    await behavioralPostGuard(turnCtx, {
      ctx,
      chatName: 'help',
      policy,
      saveToDb: true,
      sessionStore: store,
      modelOutput: { inScope: false, answer: '', refusalReason: 'off_topic' },
    });

    const savedCooldown = inner.__sessions.get(session.id)?.behavioralState?.[
      `cooldown:refusal:session:${session.id}`
    ] as { until?: number } | undefined;
    expect(savedCooldown?.until).toBe(Date.now() + 1000);

    // Immediately following turn must see an active (not already-expired) cooldown.
    const nextVerdict = await behavioralPreGuard(
      { ...turnCtx, ordinal: 1 },
      {
        ctx,
        chatName: 'help',
        policy,
        saveToDb: true,
        sessionStore: store,
      },
    );
    expect(nextVerdict.decision).toBe('block');
    expect(nextVerdict.reason).toBe('cooldown_active');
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

describe('user-scoped cooldowns are tenant-scoped', () => {
  const policy = {
    behavioral: {
      cooldowns: [
        { trigger: 'budget' as const, count: 1, durationSeconds: 60, scope: 'user' as const },
      ],
    },
  };

  function setup() {
    const base = {
      chatName: 'help',
      userId: 'user-1',
      audience: 'user',
      locale: 'en',
      startedAt: new Date(),
      lastTurnAt: new Date(),
      status: 'active',
      summaryTurnCount: 0,
      revision: 0,
      leaseToken: null,
      leaseExpiresAt: null,
    } as const;
    const cooling = { 'cooldown:budget:user:user-1': { until: Date.now() + 60_000 } };
    // The same user has a cooldown running in tenant A only.
    return createInMemoryChatSessionStore({
      sessions: [
        { ...base, id: 'in-a-old', tenantId: 'tenant-a', behavioralState: cooling },
        { ...base, id: 'in-a', tenantId: 'tenant-a', behavioralState: {} },
        { ...base, id: 'in-b', tenantId: 'tenant-b', behavioralState: {} },
        { ...base, id: 'no-tenant', behavioralState: {} },
      ] as ChatSessionRow[],
    });
  }

  const pre = (store: ReturnType<typeof setup>, sessionId: string, tenantId?: string) =>
    behavioralPreGuard(
      { sessionId, ordinal: 0, userId: 'user-1', tenantId, audience: 'user', locale: 'en' },
      {
        ctx: createTestContext(),
        chatName: 'help',
        policy,
        resolvedSources: new Set(),
        saveToDb: true,
        sessionStore: store,
      },
    );

  it('a cooldown from tenant A does not block the same user in tenant B', async () => {
    const verdict = await pre(setup(), 'in-b', 'tenant-b');
    expect(verdict.decision).toBe('allow');
  });

  it('a cooldown from tenant A still blocks another session in tenant A', async () => {
    const verdict = await pre(setup(), 'in-a', 'tenant-a');
    expect(verdict.decision).toBe('block');
    expect(verdict.reason).toBe('cooldown_active');
  });

  it('a caller without a tenant still merges every session of the user', async () => {
    const verdict = await pre(setup(), 'no-tenant', undefined);
    expect(verdict.decision).toBe('block');
  });

  it("the post-guard does not count tenant A's triggers in tenant B", async () => {
    const counting = {
      behavioral: {
        cooldowns: [
          { trigger: 'budget' as const, count: 2, durationSeconds: 60, scope: 'user' as const },
        ],
      },
    };
    const store = setup();
    // One budget trigger already counted for the user in tenant A.
    const a = store.__sessions.get('in-a');
    if (a) a.behavioralState = { 'budget:user:user-1': { count: 1, windowStart: Date.now() } };
    const post = (sessionId: string, tenantId: string) =>
      behavioralPostGuard(
        { sessionId, ordinal: 0, userId: 'user-1', tenantId, audience: 'user', locale: 'en' },
        {
          ctx: createTestContext(),
          chatName: 'help',
          policy: counting,
          resolvedSources: new Set(),
          saveToDb: true,
          sessionStore: store,
          lastBudgetOrGuardSignal: 'budget',
          modelOutput: { inScope: true, answer: 'ok' },
        },
      );

    await post('in-b', 'tenant-b');
    const inB = store.__sessions.get('in-b')?.behavioralState as Record<string, unknown>;
    // Tenant B counts its own first trigger only: no cooldown yet.
    expect(inB['budget:user:user-1']).toMatchObject({ count: 1 });
    expect(inB['cooldown:budget:user:user-1']).toBeUndefined();

    // In tenant A the user's earlier trigger counts: the second one resets the
    // counter after starting a cooldown.
    await post('in-a', 'tenant-a');
    const inA = store.__sessions.get('in-a')?.behavioralState as Record<string, unknown>;
    expect(inA['budget:user:user-1']).toMatchObject({ count: 0 });
    expect(inA['cooldown:budget:user:user-1']).toEqual({ until: expect.any(Number) });
  });
});
