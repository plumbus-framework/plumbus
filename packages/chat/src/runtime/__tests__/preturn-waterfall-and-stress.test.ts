import { createTestContext, mockAI } from '@plumbus/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { ragContext } from '../../context/rag-context.js';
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

describe('runChatTurn — pre-turn DB overlap, strict budget→guard→context ordering, and fail-closed budget regressions', () => {
  it('overlaps read-only DB queries (budget scopes + history), skips countTurns via perSession aggregate, then resolves context in parallel with real ordinal', async () => {
    const rttMs = 40;
    let dbInFlight = 0;
    let maxDbConcurrent = 0;
    const trackDb = async <T>(fn: () => T): Promise<T> => {
      dbInFlight += 1;
      maxDbConcurrent = Math.max(maxDbConcurrent, dbInFlight);
      await sleep(rttMs);
      dbInFlight -= 1;
      return fn();
    };

    let ctxInFlight = 0;
    let maxCtxConcurrent = 0;
    const observedOrdinals: number[] = [];
    const trackCtx = async <T>(ordinal: number, fn: () => T): Promise<T> => {
      observedOrdinals.push(ordinal);
      ctxInFlight += 1;
      maxCtxConcurrent = Math.max(maxCtxConcurrent, ctxInFlight);
      await sleep(rttMs);
      ctxInFlight -= 1;
      return fn();
    };

    const countTurnsSpy = vi.fn(async () => trackDb(() => 999));
    const baseStore = createInMemoryChatSessionStore();
    const sessionStore = {
      ...baseStore,
      getOrCreateSession: vi.fn(async () =>
        trackDb(() => ({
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
        trackDb(() => [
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
        trackDb(() => ({ turns: 6, tokens: 500, costUsd: 0.02, userMessages: 3 })),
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
      resolve: vi.fn(async (_ctx: unknown, turnCtx: { ordinal: number }) =>
        trackCtx(turnCtx.ordinal, () => ({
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
    // 4 budget scopes + 1 history load overlapped in Wave 2.
    expect(maxDbConcurrent).toBe(5);
    // 3 context sources ran in parallel AFTER budget + guards, all receiving real ordinal 6.
    expect(maxCtxConcurrent).toBe(3);
    expect(observedOrdinals).toEqual([6, 6, 6]);
    // Serial waterfall would be (1 + 5 + 3) × 40ms = 360ms; overlapped is ~3 × 40ms = ~120ms.
    expect(preLlmMs).toBeLessThan(240);
  });

  it('makes ZERO context-source / ctx.ai.retrieve calls and ZERO LLM calls on a budget-denied turn', async () => {
    const resolveSpy = vi.fn(async () => ({
      items: [{ id: 'static', kind: 'text' as const, content: 'should never run' }],
      sources: [],
      estimatedTokens: 10,
    }));
    let streamGenerateCalled = false;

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
      context: [
        { kind: 'static', id: 'paid-source', resolve: resolveSpy },
        ragContext({
          id: 'paid-rag',
          corpus: 'docs',
          query: (t) => t.userMessage ?? '',
        }),
      ],
    });

    const ctx = createTestContext({
      auth: { userId: 'u1', tenantId: 't1', roles: ['user'], scopes: [], provider: 'test' },
    });
    const retrieveSpy = vi.spyOn(ctx.ai, 'retrieve');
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

    expect(resolveSpy).not.toHaveBeenCalled();
    expect(retrieveSpy).not.toHaveBeenCalled();
    expect(streamGenerateCalled).toBe(false);
    expect(events.map((e) => e.type)).toEqual(['turn.started', 'turn.failed']);
    expect(events.some((e) => e.type === 'source.added')).toBe(false);
  });

  it('passes the authoritative turn ordinal (matching turn.started) to every context source on every turn', async () => {
    for (const expectedOrdinal of [2, 10]) {
      const seenOrdinals: number[] = [];
      const baseStore = createInMemoryChatSessionStore();
      const store = {
        ...baseStore,
        countTurns: vi.fn(async () => expectedOrdinal),
      };

      const chat = defineChat({
        name: 'ordinalCheck',
        access: {},
        context: [
          {
            kind: 'static',
            id: 'ord-src',
            resolve: async (_ctx, turnCtx) => {
              seenOrdinals.push(turnCtx.ordinal);
              return {
                items: [{ id: 'i1', kind: 'text', content: `turn ${turnCtx.ordinal}` }],
                sources: [],
                estimatedTokens: 4,
              };
            },
          },
        ],
      });

      const ctx = createTestContext({
        auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
        ai: mockAI({ generate: inScopeResponse }),
      });

      const events: ChatEvent[] = [];
      for await (const evt of runChatTurn(
        ctx,
        {
          chatDefinition: chat,
          sessionId: '00000000-0000-4000-8000-000000000109',
          userMessage: 'hello',
          audience: 'user',
          locale: 'en',
        },
        { sessionStore: store },
      )) {
        events.push(evt);
      }

      expect(events.find((e) => e.type === 'turn.started')).toMatchObject({
        type: 'turn.started',
        ordinal: expectedOrdinal,
      });
      expect(seenOrdinals).toEqual([expectedOrdinal]);
    }
  });

  it('fails closed (never calls context or LLM) when budget aggregator rejects with undefined or 0, or resolves null or undefined', async () => {
    const failureCases: Array<{
      label: string;
      aggregator: () => Promise<never>;
    }> = [
      { label: 'rejects undefined', aggregator: () => Promise.reject(undefined) },
      { label: 'rejects 0', aggregator: () => Promise.reject(0) },
      { label: 'resolves null', aggregator: async () => null as never },
      { label: 'resolves undefined', aggregator: async () => undefined as never },
    ];

    for (const tc of failureCases) {
      const resolveSpy = vi.fn(async () => ({
        items: [{ id: 'kb', kind: 'text' as const, content: 'should not run' }],
        sources: [],
        estimatedTokens: 5,
      }));
      let modelCalled = false;

      const store = {
        ...createInMemoryChatSessionStore(),
        aggregateForBudget: vi.fn(tc.aggregator),
      };
      const chat = defineChat({
        name: 'failClosed',
        access: {},
        budget: { perSession: { turns: 10 } },
        context: [{ kind: 'static', id: 'kb', resolve: resolveSpy }],
      });

      const ctx = createTestContext({
        auth: { userId: 'u1', tenantId: 't1', roles: ['user'], scopes: [], provider: 'test' },
      });
      ctx.ai.streamGenerate = async function* () {
        modelCalled = true;
        yield {
          type: 'done' as const,
          data: inScopeResponse,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          model: 'mock',
          provider: 'mock',
          cost: 0,
        };
      };
      ctx.ai.generateWithUsage = vi.fn(async () => {
        modelCalled = true;
        return {
          data: inScopeResponse,
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          model: 'mock',
          provider: 'mock',
          cost: 0,
        };
      }) as typeof ctx.ai.generateWithUsage;

      const events: ChatEvent[] = [];
      for await (const evt of runChatTurn(
        ctx,
        {
          chatDefinition: chat,
          sessionId: '00000000-0000-4000-8000-000000000110',
          userMessage: 'hi',
          audience: 'user',
          locale: 'en',
        },
        { sessionStore: store },
      )) {
        events.push(evt);
      }

      expect(
        events.some((e) => e.type === 'turn.failed'),
        tc.label,
      ).toBe(true);
      expect(
        events.some((e) => e.type === 'turn.completed'),
        tc.label,
      ).toBe(false);
      expect(resolveSpy, tc.label).not.toHaveBeenCalled();
      expect(modelCalled, tc.label).toBe(false);
    }
  });

  it('does not invoke context sources when a pre-turn guard blocks', async () => {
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
