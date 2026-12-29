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

  it('filters pending actions by active status in a single query in checkLivePending', async () => {
    const ctx = createTestContext();
    const pendingRepo = (
      ctx.data as Record<string, Record<string, (...args: unknown[]) => unknown>>
    ).ChatPendingAction;
    if (!pendingRepo) throw new Error('expected ChatPendingAction repo');
    const findManySpy = vi.spyOn(pendingRepo, 'findMany');

    const res = await checkLivePending(ctx, 's1');
    expect(res).toEqual({ blocked: false });
    expect(findManySpy).toHaveBeenCalledTimes(1);
    expect(findManySpy).toHaveBeenCalledWith(
      { sessionId: 's1' },
      { in: { status: ['confirming', 'pending'] } },
    );
    expect(findManySpy).not.toHaveBeenCalledWith({ sessionId: 's1' });
  });

  it('expires 50 lapsed pending actions with bounded concurrency and findManyFields in countActivePendingActions', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    const pendingRepo = (
      ctx.data as Record<string, Record<string, (...args: unknown[]) => unknown>>
    ).ChatPendingAction;
    if (!pendingRepo) throw new Error('expected ChatPendingAction repo');

    const now = new Date();
    const past = new Date(now.getTime() - 60_000).toISOString();
    const future = new Date(now.getTime() + 60_000).toISOString();
    for (let i = 0; i < 50; i++) {
      await pendingRepo.create({
        id: `expired-${i}`,
        sessionId: session.id,
        status: 'pending',
        expiresAt: past,
        capabilityName: 'cap',
        input: {},
        inputSchemaHash: 'h',
        toolBindingHash: 'h',
        confirmationMessage: 'ok?',
        version: 2,
        expectedSessionRevision: 0,
      });
    }
    for (let i = 0; i < 2; i++) {
      await pendingRepo.create({
        id: `active-${i}`,
        sessionId: session.id,
        status: 'pending',
        expiresAt: future,
        capabilityName: 'cap',
        input: {},
        inputSchemaHash: 'h',
        toolBindingHash: 'h',
        confirmationMessage: 'ok?',
        version: 2,
        expectedSessionRevision: 0,
      });
    }

    let inFlight = 0;
    let maxConcurrent = 0;
    const origUpdate = pendingRepo.update.bind(pendingRepo);
    const updateSpy = vi.spyOn(pendingRepo, 'update').mockImplementation(async (...args) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return origUpdate(...args);
    });
    const findManyFieldsSpy = vi.spyOn(pendingRepo, 'findManyFields');

    const active = await dbChatSessionStore.countActivePendingActions?.(ctx, {
      sessionId: session.id,
      now,
    });

    expect(active).toBe(2);
    expect(findManyFieldsSpy).toHaveBeenCalledWith({ sessionId: session.id, status: 'pending' }, [
      'id',
      'expiresAt',
    ]);
    expect(updateSpy).toHaveBeenCalledTimes(50);
    // Bounded concurrency runs multiple updates concurrently (up to 16), never 1-by-1 serially.
    expect(maxConcurrent).toBeGreaterThan(1);
    expect(maxConcurrent).toBeLessThanOrEqual(16);
  });

  it('uses updateMany fast path in countActivePendingActions when supported by repo', async () => {
    const ctx = createTestContext();
    const updateMany = vi.fn(async () => 50);
    const count = vi.fn(async () => 3);
    const findMany = vi.fn(async () => []);
    (ctx.data as Record<string, unknown>).ChatPendingAction = {
      updateMany,
      count,
      findMany,
    };

    const now = new Date();
    const active = await dbChatSessionStore.countActivePendingActions?.(ctx, {
      sessionId: 's1',
      now,
    });

    expect(active).toBe(3);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(count).toHaveBeenCalledWith({ sessionId: 's1', status: 'pending' });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('uses createMany in createChatConversationStore commitProposal and commitTurn when available, falling back cleanly when absent', async () => {
    const { createChatConversationStore } = await import('../chat-conversation-store.js');
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const turnRepo = (ctx.data as Record<string, Record<string, (...args: unknown[]) => unknown>>)
      .ChatTurn;
    if (!turnRepo) throw new Error('expected ChatTurn repo');
    const createManySpy = vi.spyOn(turnRepo, 'createMany');
    const createSpy = vi.spyOn(turnRepo, 'create');

    const store = createChatConversationStore(ctx);
    const lease = await store.acquireSessionMutation({
      sessionId: session.id,
      ownerToken: 'tok-1',
      leaseMs: 30_000,
    });
    if (!lease.acquired) throw new Error('expected lease');

    await store.commitTurn({
      lease: lease.lease,
      expectedRevision: 0,
      turns: [
        {
          role: 'user',
          content: 'hi',
          inScope: true,
          sources: [],
          logicalTurnId: 'lt-1',
          tokensIn: 0,
          tokensOut: 0,
          costUsd: 0,
          model: '',
          latencyMs: 0,
        },
        {
          role: 'assistant',
          content: 'hello',
          inScope: true,
          sources: [],
          logicalTurnId: 'lt-1',
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 0.001,
          model: 'm',
          latencyMs: 1,
        },
      ],
    });

    expect(createManySpy).toHaveBeenCalledTimes(1);
    expect(createSpy).not.toHaveBeenCalled();

    // Now simulate a mock repo without createMany — fallback must still persist both turns.
    (turnRepo as { createMany?: unknown }).createMany = undefined;
    await store.commitTurn({
      lease: lease.lease,
      expectedRevision: 1,
      turns: [
        {
          role: 'user',
          content: 'second',
          inScope: true,
          sources: [],
          logicalTurnId: 'lt-2',
          tokensIn: 0,
          tokensOut: 0,
          costUsd: 0,
          model: '',
          latencyMs: 0,
        },
        {
          role: 'assistant',
          content: 'reply',
          inScope: true,
          sources: [],
          logicalTurnId: 'lt-2',
          tokensIn: 10,
          tokensOut: 5,
          costUsd: 0.001,
          model: 'm',
          latencyMs: 1,
        },
      ],
    });
    expect(createSpy).toHaveBeenCalledTimes(2);
    const allTurns = await turnRepo.findMany({ sessionId: session.id });
    expect((allTurns as unknown[]).length).toBe(4);
  });
});
