import { createTestContext, mockAI } from '@plumbus/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { defineChat } from '../../define/defineChat.js';
import { createInMemoryChatSessionStore } from '../../session/in-memory-session-store.js';
import type { ChatEvent } from '../../types/event.js';
import { runChatTurn } from '../run-turn.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const inScopeResponse = {
  inScope: true,
  answer: 'Here is your answer.',
  refusalReason: null,
  citedSources: [],
  requestedAction: null,
};

describe('runChatTurn — pre-turn waterfall overlap & bad-condition stress tests', () => {
  it('overlaps budget preflight, history load, and context resolution into ~2 RTTs and reuses perSession turn count as ordinal', async () => {
    const rttMs = 40;
    let inFlight = 0;
    let maxConcurrent = 0;
    const track = async <T>(fn: () => T): Promise<T> => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await sleep(rttMs);
      inFlight -= 1;
      return fn();
    };

    const countTurnsSpy = vi.fn(async () => track(() => 999));
    const baseStore = createInMemoryChatSessionStore();
    const sessionStore = {
      ...baseStore,
      getOrCreateSession: vi.fn(async () =>
        track(() => ({
          id: '00000000-0000-4000-8000-000000000101',
          chatName: 'support',
          userId: 'u1',
          tenantId: 't1',
          audience: 'customer',
          locale: 'en',
          startedAt: new Date(),
          lastTurnAt: new Date(),
          status: 'active' as const,
          behavioralState: {},
          summaryTurnCount: 0,
          revision: 1,
          leaseToken: null,
          leaseExpiresAt: null,
        })),
      ),
      countTurns: countTurnsSpy,
      listTurns: vi.fn(async () =>
        track(() => [
          {
            id: 't0',
            sessionId: '00000000-0000-4000-8000-000000000101',
            ordinal: 0,
            role: 'user' as const,
            content: 'prev',
            inScope: true,
            sources: [],
            tokensIn: 10,
            tokensOut: 0,
            costUsd: 0,
            model: '',
            latencyMs: 0,
            recordedAt: new Date(),
            userId: 'u1',
          },
        ]),
      ),
      aggregateForBudget: vi.fn(async () =>
        track(() => ({ turns: 6, tokens: 500, costUsd: 0.02, userMessages: 3 })),
      ),
      appendTurn: vi.fn(async () => ({
        id: 't-new',
        sessionId: '00000000-0000-4000-8000-000000000101',
        ordinal: 6,
        role: 'assistant' as const,
        content: 'ok',
        inScope: true,
        sources: [],
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        model: 'm',
        latencyMs: 0,
        recordedAt: new Date(),
        userId: 'u1',
      })),
    };

    const makeSource = (id: string) => ({
      kind: 'static' as const,
      id,
      resolve: vi.fn(async () =>
        track(() => ({
          items: [{ id, kind: 'text' as const, content: `info from ${id}` }],
          sources: [],
          estimatedTokens: 10,
        })),
      ),
    });

    const chat = defineChat({
      name: 'support',
      access: {},
      budget: {
        perSession: { turns: 50, costUsd: 5 },
        perUser: { turnsPerHour: 20, turnsPerDay: 100, costUsdPerDay: 10 },
        perTenant: { costUsdPerDay: 100 },
      },
      context: [makeSource('kb-1'), makeSource('kb-2'), makeSource('kb-3')],
      history: { includeLastTurns: 8 },
    });

    let llmStartedAt = 0;
    const ctx = createTestContext({
      auth: { userId: 'u1', tenantId: 't1', roles: ['user'], scopes: [], provider: 'test' },
    });
    ctx.ai.streamGenerate = async function* () {
      llmStartedAt = performance.now();
      yield {
        type: 'done' as const,
        data: inScopeResponse,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        model: 'mock',
        provider: 'mock',
        cost: 0.001,
      };
    };

    const t0 = performance.now();
    const events: ChatEvent[] = [];
    for await (const evt of runChatTurn(
      ctx,
      {
        chatDefinition: chat,
        sessionId: '00000000-0000-4000-8000-000000000101',
        userMessage: 'hello',
        audience: 'customer',
        locale: 'en',
      },
      { sessionStore },
    )) {
      events.push(evt);
    }

    const preLlmMs = llmStartedAt - t0;
    const started = events.find((e) => e.type === 'turn.started');
    expect(started).toMatchObject({ type: 'turn.started', ordinal: 6 });
    expect(events.some((e) => e.type === 'turn.completed')).toBe(true);
    // countTurns was skipped because perSession aggregate already gave us the turn count.
    expect(countTurnsSpy).not.toHaveBeenCalled();
    // 4 budget scopes + 1 history load + 3 context sources overlapped in Wave 2.
    expect(maxConcurrent).toBe(8);
    // Serial waterfall would be 8 × 40ms = 320ms; overlapped is ~2 × 40ms = ~80ms.
    expect(preLlmMs).toBeLessThan(180);
  });

  it('short-circuits on budget denial before emitting sources or calling LLM and aborts prefetched context', async () => {
    let contextSignalAborted = false;
    let streamGenerateCalled = false;

    const slowSource = {
      kind: 'static' as const,
      id: 'slow-kb',
      resolve: async (_ctx: unknown, turnCtx: { signal: AbortSignal }) => {
        turnCtx.signal.addEventListener('abort', () => {
          contextSignalAborted = true;
        });
        await sleep(500);
        return {
          items: [{ id: 'slow', kind: 'text' as const, content: 'too late' }],
          sources: [],
          estimatedTokens: 10,
        };
      },
    };

    const store = {
      ...createInMemoryChatSessionStore(),
      aggregateForBudget: vi.fn(async () => ({
        turns: 10,
        tokens: 1000,
        costUsd: 1.0,
        userMessages: 5,
      })),
    };

    const chat = defineChat({
      name: 'capped',
      access: {},
      budget: { perSession: { turns: 5 } },
      context: [slowSource],
    });

    const ctx = createTestContext({
      auth: { userId: 'u1', tenantId: 't1', roles: ['user'], scopes: [], provider: 'test' },
    });
    ctx.ai.streamGenerate = async function* () {
      streamGenerateCalled = true;
      yield {
        type: 'done' as const,
        data: inScopeResponse,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        model: 'mock',
        provider: 'mock',
        cost: 0,
      };
    };

    const t0 = performance.now();
    const events: ChatEvent[] = [];
    for await (const evt of runChatTurn(
      ctx,
      {
        chatDefinition: chat,
        sessionId: '00000000-0000-4000-8000-000000000102',
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
      },
      { sessionStore: store },
    )) {
      events.push(evt);
    }
    const elapsed = performance.now() - t0;

    // Short-circuited promptly without waiting 500ms for slowSource.
    expect(elapsed).toBeLessThan(200);
    expect(contextSignalAborted).toBe(true);
    expect(streamGenerateCalled).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['turn.started', 'turn.failed']);
    expect(events.some((e) => e.type === 'source.added')).toBe(false);
  });

  it('does not prefetch context sources when a synchronous pre-turn guard blocks', async () => {
    const resolveSpy = vi.fn(async () => ({
      items: [{ id: 'kb', kind: 'text' as const, content: 'secret' }],
      sources: [],
      estimatedTokens: 5,
    }));

    const chat = defineChat({
      name: 'restricted',
      access: {},
      policy: {
        audience: { roles: ['admin'], mode: 'strict' },
      },
      context: [{ kind: 'static', id: 'kb', resolve: resolveSpy }],
    });

    const ctx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
      ai: mockAI({ generate: inScopeResponse }),
    });

    const events: ChatEvent[] = [];
    for await (const evt of runChatTurn(ctx, {
      chatDefinition: chat,
      sessionId: '00000000-0000-4000-8000-000000000103',
      userMessage: 'hi',
      audience: 'user',
      locale: 'en',
    })) {
      events.push(evt);
    }

    expect(events.some((e) => e.type === 'turn.failed' && e.code === 'audience_mismatch')).toBe(
      true,
    );
    expect(resolveSpy).not.toHaveBeenCalled();
  });
});
