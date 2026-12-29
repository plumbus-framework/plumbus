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

  it('persists user + assistant turns via appendTurnPair and falls back when custom store omits it', async () => {
    const ctx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
    });
    ctx.ai.streamGenerate = () =>
      (async function* () {
        yield {
          type: 'done' as const,
          data: { answer: 'batched answer', inScope: true, refusalReason: null },
          usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
          model: 'm',
          provider: 'p',
          cost: 0,
        };
      })();

    const chat = defineChat({ name: 'help', access: { roles: ['user'] } });
    const inner = createInMemoryChatSessionStore();
    const { appendTurnPair: _omitted, ...legacyStore } = inner;
    const appendTurnSpy = vi.spyOn(legacyStore, 'appendTurn');

    const events = [];
    for await (const evt of runChatTurn(
      ctx,
      {
        chatDefinition: chat,
        sessionId: '33333333-3333-4333-8333-333333333333',
        userMessage: 'hello',
        audience: 'user',
        locale: 'en',
      },
      { sessionStore: legacyStore },
    )) {
      events.push(evt);
    }

    expect(events.some((e) => e.type === 'turn.completed')).toBe(true);
    expect(appendTurnSpy).toHaveBeenCalledTimes(2);
    expect(inner.__turns.map((t) => t.ordinal)).toEqual([0, 1]);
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
    const origUpdateWhere = pendingRepo.updateWhere.bind(pendingRepo);
    const updateWhereSpy = vi
      .spyOn(pendingRepo, 'updateWhere')
      .mockImplementation(async (...args) => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return origUpdateWhere(...args);
      });
    const updateSpy = vi.spyOn(pendingRepo, 'update');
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
    expect(updateWhereSpy).toHaveBeenCalledTimes(50);
    expect(updateSpy).not.toHaveBeenCalled();
    // Bounded concurrency runs multiple conditional updates concurrently (up to 16), never 1-by-1 serially.
    expect(maxConcurrent).toBeGreaterThan(1);
    expect(maxConcurrent).toBeLessThanOrEqual(16);
  });

  it('does not overwrite a concurrently claimed confirming row during countActivePendingActions expiry', async () => {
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
    await pendingRepo.create({
      id: 'race-action',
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

    // Simulate a concurrent claimPending transitioning pending -> confirming
    // right between findManyFields() and the conditional expiry write.
    const origFindManyFields = pendingRepo.findManyFields.bind(pendingRepo);
    vi.spyOn(pendingRepo, 'findManyFields').mockImplementationOnce(async (...args) => {
      const rows = await origFindManyFields(...args);
      await pendingRepo.updateWhere(
        'race-action',
        { status: 'pending' },
        { status: 'confirming', attemptId: 'attempt-1', claimedAt: now.toISOString() },
      );
      return rows;
    });

    const active = await dbChatSessionStore.countActivePendingActions?.(ctx, {
      sessionId: session.id,
      now,
    });

    expect(active).toBe(0);
    const row = (await pendingRepo.findById('race-action')) as { status?: string } | null;
    // Conditional updateWhere({ status: 'pending' }) must miss — confirming state is preserved!
    expect(row?.status).toBe('confirming');
  });

  it('uses individual ChatTurn.create calls in createChatConversationStore commitTurn and commitProposal to preserve per-row audit records', async () => {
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

    await store.commitProposal({
      lease: lease.lease,
      expectedRevision: 1,
      userTurn: {
        role: 'user',
        content: 'do thing',
        inScope: true,
        sources: [],
        logicalTurnId: 'lt-2',
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        model: '',
        latencyMs: 0,
      },
      assistantTurn: {
        role: 'assistant',
        content: 'confirm?',
        inScope: true,
        sources: [],
        logicalTurnId: 'lt-2',
        tokensIn: 10,
        tokensOut: 5,
        costUsd: 0.001,
        model: 'm',
        latencyMs: 1,
      },
      pending: {
        id: '00000000-0000-4000-8000-000000000777',
        sessionId: session.id,
        version: 2,
        expectedSessionRevision: 2,
        capabilityName: 'cap',
        input: {},
        inputSchemaHash: 'h',
        toolBindingHash: 'h',
        confirmationMessage: 'confirm?',
        status: 'pending',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        resumePayload: {
          version: 1,
          chatName: 'help',
          logicalTurnId: 'lt-2',
          proposalAssistantTurnId: 'lt-2',
          toolCallId: 'tc-1',
          toolName: 'cap',
          messages: [],
          counters: {
            toolRoundsUsed: 0,
            flowStartsUsed: 0,
            flowAwaitMsUsed: 0,
            inputTokensUsed: 0,
            outputTokensUsed: 0,
            costUsed: 0,
          },
          toolsExecuted: [],
          sourceRefs: [],
        },
      },
    });

    expect(createManySpy).not.toHaveBeenCalled();
    expect(createSpy).toHaveBeenCalledTimes(4);
    const allTurns = await turnRepo.findMany({ sessionId: session.id });
    expect((allTurns as unknown[]).length).toBe(4);
  });
});
