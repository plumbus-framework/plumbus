import { createTestContext } from '@plumbus/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as sessionService from '../../session/service.js';
import type { ChatSessionRow } from '../../types/session.js';
import { behavioralPostGuard, behavioralPreGuard } from '../behavioral-guard.js';
import { guardTurn } from './guard-turn.js';

describe('C8 behavioral cooldown matrix', () => {
  afterEach(() => vi.restoreAllMocks());

  function stubSession(id: string, behavioralState: ChatSessionRow['behavioralState'] = {}) {
    vi.spyOn(sessionService, 'loadSession').mockResolvedValue({
      id,
      behavioralState,
    } as ChatSessionRow);
  }

  it.each([
    ['budget', 'cooldown:budget:session:sess-1'],
    ['guardFailure', 'cooldown:guardFailure:session:sess-1'],
  ] as const)('%s trigger records cooldown after post-guard', async (trigger, key) => {
    const updateSpy = vi.spyOn(sessionService, 'updateSessionBehavioralState').mockResolvedValue();
    stubSession('sess-1');
    vi.spyOn(sessionService, 'loadMergedUserBehavioralState').mockResolvedValue({});

    await behavioralPostGuard(guardTurn('sess-1', 'user-1', 1), {
      ctx: createTestContext(),
      chatName: 'help',
      policy: {
        behavioral: {
          cooldowns: [{ trigger, count: 1, durationSeconds: 60, scope: 'session' }],
        },
      },
      resolvedSources: new Set(),
      saveToDb: true,
      lastBudgetOrGuardSignal: trigger,
      modelOutput: { inScope: true, answer: 'ok' },
    });

    expect(updateSpy).toHaveBeenCalledWith(
      expect.anything(),
      'sess-1',
      expect.objectContaining({
        [key]: expect.objectContaining({
          until: expect.any(Number),
        }),
      }),
    );
  });

  const userCooldown = 'cooldown:budget:user:user-1';
  it.each([
    {
      scenario: 'merges user cooldowns across sessions',
      sessionId: 'sess-2',
      mergedKey: userCooldown,
      staleLocal: false,
      expected: { decision: 'block', reason: 'cooldown_active' },
    },
    {
      scenario: 'ignores another session’s local cooldown',
      sessionId: 'sess-b',
      mergedKey: 'cooldown:budget:session:sess-a',
      staleLocal: false,
      expected: { decision: 'allow' },
    },
    {
      scenario: 'prefers a fresh user cooldown over the stale local copy',
      sessionId: 'sess-b',
      mergedKey: userCooldown,
      staleLocal: true,
      expected: { decision: 'block', reason: 'cooldown_active' },
    },
  ])('user scope pre-guard $scenario', async ({ sessionId, mergedKey, staleLocal, expected }) => {
    stubSession(sessionId, staleLocal ? { [userCooldown]: { until: Date.now() - 60_000 } } : {});
    vi.spyOn(sessionService, 'loadMergedUserBehavioralState').mockResolvedValue({
      [mergedKey]: { until: Date.now() + 60_000 },
    });

    const verdict = await behavioralPreGuard(guardTurn(sessionId, 'user-1'), {
      ctx: createTestContext(),
      chatName: 'help',
      policy: {
        behavioral: {
          cooldowns: [{ trigger: 'budget', count: 1, durationSeconds: 60, scope: 'user' }],
        },
      },
      resolvedSources: new Set(),
      saveToDb: true,
    });

    expect(verdict).toMatchObject(expected);
  });

  it('windowSeconds resets trigger count after the sliding window elapses', async () => {
    const updateSpy = vi.spyOn(sessionService, 'updateSessionBehavioralState').mockResolvedValue();
    stubSession('sess-1', {
      'budget:session:sess-1': { count: 1, windowStart: Date.now() - 120_000 },
    });
    vi.spyOn(sessionService, 'loadMergedUserBehavioralState').mockResolvedValue({});

    await behavioralPostGuard(guardTurn('sess-1', 'user-1', 2), {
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
    });

    const saved = updateSpy.mock.calls[0]?.[2] as Record<string, { count?: number }>;
    expect(saved['budget:session:sess-1']?.count).toBe(1);
    expect(saved['cooldown:budget:session:sess-1']).toBeUndefined();
  });
});
