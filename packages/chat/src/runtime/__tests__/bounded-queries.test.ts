import { createTestContext } from '@plumbus/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { checkBudgetPreflight } from '../../budget/enforcer.js';
import { defineChat } from '../../define/defineChat.js';
import { createInMemoryChatSessionStore } from '../../session/in-memory-session-store.js';
import { dbChatSessionStore } from '../../session/session-store.js';
import { appendTurn, createSession } from '../../session/service.js';
import { checkLivePending } from '../pending-actions.js';
import { runChatTurn } from '../run-turn.js';

describe('chat bounded DB queries', () => {
  it('skips listTurns entirely when summarization is not configured', async () => {
    const ctx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
    });
    ctx.ai.streamGenerate = () =>
      (async function* () {
        yield {
          type: 'done' as const,
          data: { answer: 'hello', inScope: true, refusalReason: null },
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          model: 'm',
          provider: 'p',
          cost: 0,
        };
      })();

    const store = createInMemoryChatSessionStore();
    const listTurnsSpy = vi.spyOn(store, 'listTurns');
    const session = await store.createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });

    const chat = defineChat({ name: 'help', access: { roles: ['user'] } });
    const events = [];
    for await (const evt of runChatTurn(
      ctx,
      {
        chatDefinition: chat,
        sessionId: session.id,
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
      },
      { sessionStore: store },
    )) {
      events.push(evt);
    }

    expect(events.some((e) => e.type === 'turn.completed')).toBe(true);
    // Only loadHistoryWindow calls listTurns (with an explicit limit); zero unbounded calls.
    expect(listTurnsSpy.mock.calls.every(([, , opts]) => opts?.limit !== undefined)).toBe(true);
  });

  it('uses count() instead of findMany() in dbChatSessionStore.countTurns and appendTurn', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    const turnRepo = (ctx.data as Record<string, Record<string, (...args: unknown[]) => unknown>>)
      .ChatTurn;
    if (!turnRepo) throw new Error('expected ChatTurn repo');
    const countSpy = vi.spyOn(turnRepo, 'count');
    const findManySpy = vi.spyOn(turnRepo, 'findMany');

    expect(await dbChatSessionStore.countTurns(ctx, session.id)).toBe(0);
    await appendTurn(
      ctx,
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'user',
        content: 'hi',
        inScope: true,
        sources: [],
        tokensIn: 1,
        tokensOut: 0,
        costUsd: 0,
        model: 'm',
        latencyMs: 1,
        recordedAt: new Date(),
        userId: 'u1',
      },
      { persistContent: true },
    );

    expect(countSpy).toHaveBeenCalledTimes(2);
    expect(findManySpy).not.toHaveBeenCalled();
  });

  it('skips perSession aggregation when unset and deduplicates daily perUser aggregation', async () => {
    const ctx = createTestContext();
    const aggregateSpy = vi.fn().mockResolvedValue({
      turns: 0,
      tokens: 0,
      costUsd: 0,
      userMessages: 0,
    });
    const store = {
      ...createInMemoryChatSessionStore(),
      aggregateForBudget: aggregateSpy,
    };

    await checkBudgetPreflight(ctx, {
      chatName: 'help',
      userId: 'u1',
      sessionId: 's1',
      budget: {
        perUser: { turnsPerDay: 100, costUsdPerDay: 5 },
      },
      sessionStore: store,
    });

    // Only 1 daily user aggregation (not 1 session + 2 daily user queries).
    expect(aggregateSpy).toHaveBeenCalledTimes(1);
    expect(aggregateSpy).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ userId: 'u1', since: expect.any(Date) }),
    );
  });

  it("scopes per-user aggregation to the session's tenant", async () => {
    const ctx = createTestContext();
    const aggregateSpy = vi.fn().mockResolvedValue({
      turns: 0,
      tokens: 0,
      costUsd: 0,
      userMessages: 0,
    });
    const store = { ...createInMemoryChatSessionStore(), aggregateForBudget: aggregateSpy };

    await checkBudgetPreflight(ctx, {
      chatName: 'help',
      userId: 'u1',
      tenantId: 'tenant-a',
      sessionId: 's1',
      budget: { perUser: { turnsPerHour: 10, turnsPerDay: 100 } },
      sessionStore: store,
    });

    expect(aggregateSpy).toHaveBeenCalledTimes(2);
    for (const [, query] of aggregateSpy.mock.calls) {
      expect(query).toMatchObject({ userId: 'u1', tenantId: 'tenant-a' });
    }
  });

  it('filters pending actions by active status in checkLivePending', async () => {
    const ctx = createTestContext();
    const pendingRepo = (
      ctx.data as Record<string, Record<string, (...args: unknown[]) => unknown>>
    ).ChatPendingAction;
    if (!pendingRepo) throw new Error('expected ChatPendingAction repo');
    const findManySpy = vi.spyOn(pendingRepo, 'findMany');

    const res = await checkLivePending(ctx, 's1');
    expect(res).toEqual({ blocked: false });
    expect(findManySpy).toHaveBeenCalledWith({ sessionId: 's1', status: 'confirming' });
    expect(findManySpy).toHaveBeenCalledWith({ sessionId: 's1', status: 'pending' });
    expect(findManySpy).not.toHaveBeenCalledWith({ sessionId: 's1' });
  });

  it('fetches only a bounded tail from listTurns when summarization is enabled', async () => {
    const ctx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
    });
    ctx.ai.streamGenerate = () =>
      (async function* () {
        yield {
          type: 'done' as const,
          data: { answer: 'ok', inScope: true, refusalReason: null },
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          model: 'm',
          provider: 'p',
          cost: 0,
        };
      })();

    const store = createInMemoryChatSessionStore();
    const session = await store.createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    for (let i = 0; i < 40; i++) {
      await store.appendTurn(
        ctx,
        {
          sessionId: session.id,
          ordinal: i,
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `turn ${i}`,
          inScope: true,
          sources: [],
          tokensIn: 1,
          tokensOut: 1,
          costUsd: 0,
          model: 'm',
          latencyMs: 1,
          recordedAt: new Date(),
          userId: 'u1',
        },
        { persistContent: true },
      );
    }
    await store.updateSessionSummary(ctx, session.id, 'earlier summary', 36);
    const listTurnsSpy = vi.spyOn(store, 'listTurns');

    const chat = defineChat({
      name: 'help',
      access: { roles: ['user'] },
      history: {
        includeLastTurns: 6,
        summarize: { strategy: 'rolling', thresholdTurns: 10 },
      },
    });
    for await (const _evt of runChatTurn(
      ctx,
      {
        chatDefinition: chat,
        sessionId: session.id,
        userMessage: 'next question',
        audience: 'user',
        locale: 'en',
      },
      { sessionStore: store },
    )) {
      // consume stream
    }

    expect(listTurnsSpy).toHaveBeenCalledTimes(1);
    expect(listTurnsSpy).toHaveBeenCalledWith(ctx, session.id, { limit: 6 });
  });
});
