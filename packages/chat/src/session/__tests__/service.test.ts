import { createTestContext, describe, expect, it } from '@plumbus/core/testing';
import { vi } from 'vitest';
import {
  aggregateForBudget,
  appendTurn,
  appendTurnPair,
  createSession,
  getOrCreateSession,
} from '../service.js';

describe('session service', () => {
  it('createSession round-trips', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    expect(session.chatName).toBe('help');
    expect(session.userId).toBe('u1');
  });

  it('appendTurn assigns ordinals', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    const t0 = await appendTurn(
      ctx,
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'user',
        content: 'hi',
        inScope: true,
        sources: [],
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        model: '',
        latencyMs: 0,
        recordedAt: new Date(),
        userId: 'u1',
      },
      { persistContent: true },
    );
    const t1 = await appendTurn(
      ctx,
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'assistant',
        content: 'hello',
        inScope: true,
        sources: [],
        tokensIn: 1,
        tokensOut: 2,
        costUsd: 0.01,
        model: 'gpt',
        latencyMs: 10,
        recordedAt: new Date(),
        userId: 'u1',
      },
      { persistContent: true },
    );
    expect(t0.ordinal).toBe(0);
    expect(t1.ordinal).toBe(1);
  });

  it('persistContent false writes empty content', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    const row = await appendTurn(
      ctx,
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'user',
        content: 'secret',
        inScope: true,
        sources: [],
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        model: '',
        latencyMs: 0,
        recordedAt: new Date(),
        userId: 'u1',
      },
      { persistContent: false },
    );
    expect(row.content).toBe('');
  });

  it('getOrCreateSession rejects a different user for an existing session', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'user-a',
      audience: 'user',
      locale: 'en',
    });

    await expect(
      getOrCreateSession(ctx, {
        sessionId: session.id,
        chatName: 'help',
        userId: 'user-b',
        audience: 'user',
        locale: 'en',
      }),
    ).rejects.toMatchObject({ code: 'notFound' });
  });

  it('getOrCreateSession rejects the same user from a different chat', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'billing',
      userId: 'user-a',
      audience: 'user',
      locale: 'en',
    });

    await expect(
      getOrCreateSession(ctx, {
        sessionId: session.id,
        chatName: 'help',
        userId: 'user-a',
        audience: 'user',
        locale: 'en',
      }),
    ).rejects.toMatchObject({ code: 'notFound' });

    // The owning chat still resumes it.
    const same = await getOrCreateSession(ctx, {
      sessionId: session.id,
      chatName: 'billing',
      userId: 'user-a',
      audience: 'user',
      locale: 'en',
    });
    expect(same.id).toBe(session.id);
  });

  it('aggregateForBudget sums', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    await appendTurn(
      ctx,
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'assistant',
        content: 'a',
        inScope: true,
        sources: [],
        tokensIn: 10,
        tokensOut: 20,
        costUsd: 0.5,
        model: 'm',
        latencyMs: 1,
        recordedAt: new Date(),
        userId: 'u1',
      },
      { persistContent: true },
    );
    const agg = await aggregateForBudget(ctx, { sessionId: session.id });
    expect(agg.turns).toBe(1);
    expect(agg.tokens).toBe(30);
    expect(agg.costUsd).toBe(0.5);
  });

  it('appendTurnPair batches both rows via createMany with a single count and single session update', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    const dataMap = ctx.data as Record<string, Record<string, (...args: unknown[]) => unknown>>;
    const turnRepo = dataMap.ChatTurn;
    const sessionRepo = dataMap.ChatSession;
    if (!turnRepo || !sessionRepo) throw new Error('expected chat repos');
    const countSpy = vi.spyOn(turnRepo, 'count');
    const createManySpy = vi.spyOn(turnRepo, 'createMany');
    const createSpy = vi.spyOn(turnRepo, 'create');
    const updateSpy = vi.spyOn(sessionRepo, 'update');

    const tUserAt = new Date('2026-01-01T00:00:00.000Z');
    const tAssistantAt = new Date('2026-01-01T00:00:01.000Z');
    const [uRow, aRow] = await appendTurnPair(
      ctx,
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'user',
        content: 'hello',
        inScope: true,
        sources: [],
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        model: '',
        latencyMs: 0,
        recordedAt: tUserAt,
        userId: 'u1',
      },
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'assistant',
        content: 'hi there',
        inScope: true,
        sources: [],
        tokensIn: 5,
        tokensOut: 3,
        costUsd: 0.01,
        model: 'gpt',
        latencyMs: 12,
        recordedAt: tAssistantAt,
        userId: 'u1',
      },
      { persistContent: true },
    );

    expect(uRow.ordinal).toBe(0);
    expect(aRow.ordinal).toBe(1);
    expect(uRow.content).toBe('hello');
    expect(aRow.content).toBe('hi there');
    expect(countSpy).toHaveBeenCalledTimes(1);
    expect(createManySpy).toHaveBeenCalledTimes(1);
    expect(createSpy).not.toHaveBeenCalled();
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith(session.id, { lastTurnAt: tAssistantAt });
  });

  it('appendTurnPair falls back cleanly when createMany is absent and honors persistContent: false', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    const turnRepo = (ctx.data as Record<string, Record<string, unknown>>).ChatTurn;
    const sessionRepo = (
      ctx.data as Record<string, Record<string, (...args: unknown[]) => unknown>>
    ).ChatSession;
    if (!turnRepo || !sessionRepo) throw new Error('expected chat repos');
    // Remove createMany to exercise fallback path
    delete turnRepo.createMany;
    const updateSpy = vi.spyOn(sessionRepo, 'update');

    const [uRow, aRow] = await appendTurnPair(
      ctx,
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'user',
        content: 'secret prompt',
        inScope: true,
        sources: [],
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        model: '',
        latencyMs: 0,
        recordedAt: new Date('2026-01-01T00:00:00.000Z'),
        userId: 'u1',
      },
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'assistant',
        content: 'secret reply',
        inScope: true,
        sources: [],
        tokensIn: 2,
        tokensOut: 4,
        costUsd: 0.002,
        model: 'gpt',
        latencyMs: 5,
        recordedAt: new Date('2026-01-01T00:00:02.000Z'),
        userId: 'u1',
      },
      { persistContent: false },
    );

    expect(uRow.ordinal).toBe(0);
    expect(aRow.ordinal).toBe(1);
    expect(uRow.content).toBe('');
    expect(aRow.content).toBe('');
    expect(updateSpy).toHaveBeenCalledTimes(1);
  });
});
