import { describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@plumbus/core/testing';
import { behavioralPostGuard, behavioralPreGuard } from '../behavioral-guard.js';
import * as sessionService from '../../session/service.js';
import type { ChatSessionRow } from '../../types/session.js';
import { createInMemoryChatSessionStore } from '../../session/in-memory-session-store.js';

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
