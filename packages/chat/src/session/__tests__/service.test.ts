import type { ExecutionContext } from '@plumbus/core';
import { createTestContext, describe, expect, it, vi } from '@plumbus/core/testing';
import { chatSessionEntity } from '../entity.js';
import { createInMemoryChatSessionStore } from '../in-memory-session-store.js';
import {
  aggregateForBudget,
  appendTurn,
  appendTurnPair,
  createSession,
  getOrCreateSession,
  sameChatTenant,
  sessionMatches,
} from '../service.js';
import { type ChatSessionStore, dbChatSessionStore } from '../session-store.js';
import { chatTurnEntity } from '../turn-entity.js';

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
        tenantId: ctx.auth.tenantId,
      }),
    ).rejects.toMatchObject({ code: 'notFound' });

    // The owning chat still resumes it.
    const same = await getOrCreateSession(ctx, {
      sessionId: session.id,
      chatName: 'billing',
      userId: 'user-a',
      audience: 'user',
      locale: 'en',
      tenantId: ctx.auth.tenantId,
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

  it('sessionMatches binds a session to its tenant; missing, null and empty all mean no tenant', () => {
    const row = { userId: 'u1', chatName: 'help', tenantId: 'tenant-a' };
    expect(sessionMatches(row, { userId: 'u1', chatName: 'help', tenantId: 'tenant-a' })).toBe(
      true,
    );
    expect(sessionMatches(row, { userId: 'u1', chatName: 'help', tenantId: 'tenant-b' })).toBe(
      false,
    );
    expect(sessionMatches(row, { userId: 'u1', chatName: 'help' })).toBe(false);
    const noTenant = { userId: 'u1', chatName: 'help' };
    expect(sessionMatches(noTenant, { userId: 'u1', chatName: 'help' })).toBe(true);
    expect(
      sessionMatches({ ...noTenant, tenantId: null }, { userId: 'u1', chatName: 'help' }),
    ).toBe(true);
    expect(sessionMatches(noTenant, { userId: 'u1', chatName: 'help', tenantId: 'tenant-a' })).toBe(
      false,
    );
    expect(sameChatTenant('', undefined)).toBe(true);
    expect(sameChatTenant(null, '')).toBe(true);
    expect(sameChatTenant('tenant-a', 'tenant-a')).toBe(true);
    expect(sameChatTenant('tenant-a', null)).toBe(false);
  });

  it('getOrCreateSession refuses the same user and chat from another tenant', async () => {
    // A context whose repository does not filter by tenant (as with a tenantScoped: false chat).
    const ctx = createTestContext({ auth: { userId: 'u1', tenantId: 'tenant-a' } });
    const args = { chatName: 'help', userId: 'u1', audience: 'user', locale: 'en' };
    const session = await createSession(ctx, args);
    expect(session.tenantId).toBe('tenant-a');

    await expect(
      getOrCreateSession(ctx, { ...args, sessionId: session.id, tenantId: 'tenant-b' }),
    ).rejects.toMatchObject({ code: 'notFound' });
    await expect(
      getOrCreateSession(ctx, { ...args, sessionId: session.id, tenantId: undefined }),
    ).rejects.toMatchObject({ code: 'notFound' });

    const same = await getOrCreateSession(ctx, {
      ...args,
      sessionId: session.id,
      tenantId: 'tenant-a',
    });
    expect(same.id).toBe(session.id);
  });

  it('a session stored without a tenant keeps serving a caller without a tenant', async () => {
    const ctx = createTestContext({ auth: { userId: 'u1', tenantId: undefined } });
    const args = { chatName: 'help', userId: 'u1', audience: 'user', locale: 'en' };
    const session = await createSession(ctx, args);
    expect(session.tenantId).toBeUndefined();

    const same = await getOrCreateSession(ctx, { ...args, sessionId: session.id });
    expect(same.id).toBe(session.id);
    await expect(
      getOrCreateSession(ctx, { ...args, sessionId: session.id, tenantId: 'tenant-a' }),
    ).rejects.toMatchObject({ code: 'notFound' });
  });
});

// A user who belongs to tenants A and B: behavioral state and usage recorded in
// tenant A must not be applied or counted in tenant B. Run against both the
// repository-backed store and the in-memory reference store.
describe('cross-session aggregation is tenant-scoped', () => {
  const stores: [string, () => ChatSessionStore][] = [
    ['repository-backed store', () => dbChatSessionStore],
    ['in-memory store', () => createInMemoryChatSessionStore()],
  ];

  async function seed(
    ctx: ExecutionContext,
    store: ChatSessionStore,
    tenantId: string | undefined,
    state: Record<string, unknown>,
    costUsd: number,
    at: Date,
  ) {
    const create = store.createSession;
    if (!create) throw new Error('expected createSession');
    const session = await create(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
      tenantId,
    });
    await store.updateSessionBehavioralState(ctx, session.id, state);
    await store.appendTurn(
      ctx,
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'user',
        content: 'q',
        inScope: true,
        sources: [],
        tokensIn: 1,
        tokensOut: 1,
        costUsd,
        model: 'm',
        latencyMs: 1,
        recordedAt: at,
        userId: 'u1',
      },
      { persistContent: true },
    );
    return session;
  }

  for (const [label, makeStore] of stores) {
    it(`${label}: merged behavioral state stays inside the caller's tenant`, async () => {
      // Repository not filtered by tenant, as with a tenantScoped: false chat.
      const ctx = createTestContext({ auth: { userId: 'u1', tenantId: undefined } });
      const store = makeStore();
      const t0 = Date.now() - 60_000;
      await seed(
        ctx,
        store,
        'tenant-a',
        { 'cooldown:x:user:u1': { until: 1 }, a: 1 },
        0,
        new Date(t0),
      );
      await seed(ctx, store, 'tenant-a', { a: 2 }, 0, new Date(t0 + 1000));
      await seed(ctx, store, 'tenant-b', { b: 1 }, 0, new Date(t0 + 2000));

      // Tenant B sees none of tenant A's state.
      expect(await store.loadMergedUserBehavioralState(ctx, 'u1', undefined, 'tenant-b')).toEqual({
        b: 1,
      });
      // Same-tenant merge is unchanged: oldest → newest, newest wins.
      expect(await store.loadMergedUserBehavioralState(ctx, 'u1', undefined, 'tenant-a')).toEqual({
        'cooldown:x:user:u1': { until: 1 },
        a: 2,
      });
      // A tenant with no sessions for the user gets nothing.
      expect(await store.loadMergedUserBehavioralState(ctx, 'u1', undefined, 'tenant-c')).toEqual(
        {},
      );
      // A caller with no tenant (undefined, null or '') merges every session, as before.
      const all = { 'cooldown:x:user:u1': { until: 1 }, a: 2, b: 1 };
      expect(await store.loadMergedUserBehavioralState(ctx, 'u1')).toEqual(all);
      expect(await store.loadMergedUserBehavioralState(ctx, 'u1', 50, null)).toEqual(all);
      expect(await store.loadMergedUserBehavioralState(ctx, 'u1', 50, '')).toEqual(all);
    });

    it(`${label}: per-user budget totals stay inside the caller's tenant`, async () => {
      const ctx = createTestContext({ auth: { userId: 'u1', tenantId: undefined } });
      const store = makeStore();
      const aggregate = store.aggregateForBudget;
      if (!aggregate) throw new Error('expected aggregateForBudget');
      const now = new Date();
      await seed(ctx, store, 'tenant-a', {}, 3, now);
      await seed(ctx, store, 'tenant-a', {}, 2, now);
      await seed(ctx, store, 'tenant-b', {}, 0.5, now);

      const inB = await aggregate(ctx, { userId: 'u1', tenantId: 'tenant-b' });
      expect(inB).toMatchObject({ turns: 1, costUsd: 0.5, userMessages: 1 });
      const inA = await aggregate(ctx, { userId: 'u1', tenantId: 'tenant-a' });
      expect(inA).toMatchObject({ turns: 2, costUsd: 5, userMessages: 2 });
      // Another user's query in the same tenant counts nothing of u1's.
      expect(await aggregate(ctx, { userId: 'u2', tenantId: 'tenant-a' })).toMatchObject({
        turns: 0,
        costUsd: 0,
      });
      // No tenant: every tenant's usage, as before.
      expect(await aggregate(ctx, { userId: 'u1' })).toMatchObject({ turns: 3, costUsd: 5.5 });
    });
  }

  it('appendTurnPair uses one count, two sequential individual ChatTurn.create calls (preserving per-row audit records), tenantId stamping, and one trailing session update', async () => {
    const ctx = createTestContext({
      auth: {
        userId: 'u1',
        tenantId: 'tenant-1',
        roles: ['user'],
        scopes: [],
        provider: 'test',
      },
    });
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
      tenantId: 'tenant-1',
    });
    const dataMap = ctx.data as Record<string, Record<string, (...args: unknown[]) => unknown>>;
    const turnRepo = dataMap.ChatTurn;
    const sessionRepo = dataMap.ChatSession;
    if (!turnRepo || !sessionRepo) throw new Error('expected chat repos');

    const callOrder: string[] = [];
    const auditRecords: Array<{ action: string; payload: Record<string, unknown> }> = [];
    const origCount = turnRepo.count.bind(turnRepo);
    const origCreate = turnRepo.create.bind(turnRepo);
    const origUpdate = sessionRepo.update.bind(sessionRepo);

    const countSpy = vi.spyOn(turnRepo, 'count').mockImplementation(async (...args) => {
      callOrder.push('count');
      return origCount(...args);
    });
    const createManySpy = vi.spyOn(turnRepo, 'createMany');
    const createSpy = vi.spyOn(turnRepo, 'create').mockImplementation(async (row) => {
      const record = row as Record<string, unknown>;
      callOrder.push(`create:${String(record.role)}`);
      auditRecords.push({ action: 'ChatTurn.create', payload: record });
      return origCreate(row);
    });
    const updateSpy = vi.spyOn(sessionRepo, 'update').mockImplementation(async (...args) => {
      callOrder.push('session.update');
      return origUpdate(...args);
    });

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
        inScope: false,
        refusalReason: 'off_topic',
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
    expect(uRow.tenantId).toBe('tenant-1');
    expect(aRow.tenantId).toBe('tenant-1');
    expect(countSpy).toHaveBeenCalledTimes(1);
    expect(createManySpy).not.toHaveBeenCalled();
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith(session.id, { lastTurnAt: tAssistantAt });
    expect(callOrder).toEqual(['count', 'create:user', 'create:assistant', 'session.update']);
    expect(auditRecords).toHaveLength(2);
    expect(auditRecords[0]).toMatchObject({
      action: 'ChatTurn.create',
      payload: { role: 'user', ordinal: 0, tenantId: 'tenant-1' },
    });
    expect(auditRecords[1]).toMatchObject({
      action: 'ChatTurn.create',
      payload: {
        role: 'assistant',
        ordinal: 1,
        tenantId: 'tenant-1',
        model: 'gpt',
        tokensIn: 5,
        tokensOut: 3,
        costUsd: 0.01,
        refusalReason: 'off_topic',
      },
    });
  });

  it('appendTurnPair honors persistContent: false across both turns', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    const sessionRepo = (
      ctx.data as Record<string, Record<string, (...args: unknown[]) => unknown>>
    ).ChatSession;
    if (!sessionRepo) throw new Error('expected ChatSession repo');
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

  it('appendTurnPair does not insert an orphan assistant row or advance lastTurnAt when user insert fails, and does not advance lastTurnAt when assistant insert fails', async () => {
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

    const baseUser = {
      sessionId: session.id,
      ordinal: 0,
      role: 'user' as const,
      content: 'hello',
      inScope: true,
      sources: [],
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      model: '',
      latencyMs: 0,
      recordedAt: new Date('2026-01-01T00:00:00.000Z'),
      userId: 'u1',
    };
    const baseAssistant = {
      sessionId: session.id,
      ordinal: 0,
      role: 'assistant' as const,
      content: 'reply',
      inScope: true,
      sources: [],
      tokensIn: 3,
      tokensOut: 4,
      costUsd: 0.001,
      model: 'gpt',
      latencyMs: 5,
      recordedAt: new Date('2026-01-01T00:00:01.000Z'),
      userId: 'u1',
    };

    // Case 1: user turn insert fails -> assistant turn must NOT be inserted, session lastTurnAt must NOT update.
    const updateSpy = vi.spyOn(sessionRepo, 'update');
    const origCreate = turnRepo.create.bind(turnRepo);
    const createFailUserSpy = vi
      .spyOn(turnRepo, 'create')
      .mockRejectedValueOnce(new Error('user write failed'));

    await expect(
      appendTurnPair(ctx, baseUser, baseAssistant, { persistContent: true }),
    ).rejects.toThrow('user write failed');
    expect(createFailUserSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).not.toHaveBeenCalled();
    expect(await turnRepo.findMany({ sessionId: session.id })).toEqual([]);

    // Case 2: user turn succeeds, assistant turn fails -> session lastTurnAt must NOT update.
    createFailUserSpy.mockReset();
    createFailUserSpy
      .mockImplementationOnce((row) => origCreate(row))
      .mockRejectedValueOnce(new Error('assistant write failed'));

    await expect(
      appendTurnPair(ctx, baseUser, baseAssistant, { persistContent: true }),
    ).rejects.toThrow('assistant write failed');
    expect(createFailUserSpy).toHaveBeenCalledTimes(2);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('appendTurnPair retries ordinal conflicts across interleaved concurrent turns so all 4 rows persist with distinct ordinals 0..3', async () => {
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

    const origCreate = turnRepo.create.bind(turnRepo);
    const seenOrdinals = new Set<string>();

    let resolveUserAInserted!: () => void;
    const userAInserted = new Promise<void>((resolve) => {
      resolveUserAInserted = resolve;
    });
    let resolveUserBInserted!: () => void;
    const userBInserted = new Promise<void>((resolve) => {
      resolveUserBInserted = resolve;
    });

    // Enforce a unique (sessionId, ordinal) index and deterministically interleave
    // Turn B's user insert between Turn A's user and assistant inserts.
    vi.spyOn(turnRepo, 'create').mockImplementation(async (row) => {
      const record = row as { sessionId: string; ordinal: number; content: string; role: string };
      const key = `${record.sessionId}:${record.ordinal}`;
      if (seenOrdinals.has(key)) {
        const pgErr = new Error(
          `duplicate key value violates unique constraint "chat_turn_session_ordinal_idx" (${key})`,
        ) as Error & { code: string };
        pgErr.code = '23505';
        throw pgErr;
      }
      seenOrdinals.add(key);
      const created = await origCreate(row);

      if (record.content === 'user-A') {
        resolveUserAInserted();
        // Hold Turn A before its assistant insert until Turn B has inserted its user row at ordinal 1.
        await userBInserted;
      } else if (record.content === 'user-B') {
        resolveUserBInserted();
      }
      return created;
    });

    const makeTurn = (role: 'user' | 'assistant', content: string, offsetMs: number) => ({
      sessionId: session.id,
      ordinal: 0,
      role,
      content,
      inScope: true,
      sources: [],
      tokensIn: role === 'assistant' ? 5 : 0,
      tokensOut: role === 'assistant' ? 5 : 0,
      costUsd: role === 'assistant' ? 0.01 : 0,
      model: role === 'assistant' ? 'gpt' : '',
      latencyMs: role === 'assistant' ? 10 : 0,
      recordedAt: new Date(Date.parse('2026-01-01T00:00:00.000Z') + offsetMs),
      userId: 'u1',
    });

    const turnAPromise = appendTurnPair(
      ctx,
      makeTurn('user', 'user-A', 0),
      makeTurn('assistant', 'assistant-A', 1000),
      { persistContent: true },
    );
    // Start Turn B right after Turn A's user row is inserted so Turn B's user row takes ordinal 1.
    await userAInserted;
    const turnBPromise = appendTurnPair(
      ctx,
      makeTurn('user', 'user-B', 500),
      makeTurn('assistant', 'assistant-B', 1500),
      { persistContent: true },
    );

    const [[uA, aA], [uB, aB]] = await Promise.all([turnAPromise, turnBPromise]);
    expect(uA.ordinal).toBe(0);
    expect(uB.ordinal).toBe(1);
    expect([aA.ordinal, aB.ordinal].sort((x, y) => x - y)).toEqual([2, 3]);

    const persisted = (await turnRepo.findMany({ sessionId: session.id })) as Array<{
      ordinal: number;
      content: string;
    }>;
    expect(persisted).toHaveLength(4);
    expect(persisted.map((r) => r.ordinal).sort((x, y) => x - y)).toEqual([0, 1, 2, 3]);
    expect(new Set(persisted.map((r) => r.content))).toEqual(
      new Set(['user-A', 'user-B', 'assistant-A', 'assistant-B']),
    );
  });

  it('appendTurnPair bounds ordinal conflict retries and does not update session on exhausted conflicts', async () => {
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

    const origCreate = turnRepo.create.bind(turnRepo);
    const updateSpy = vi.spyOn(sessionRepo, 'update');
    const createSpy = vi.spyOn(turnRepo, 'create').mockImplementation(async (row) => {
      const record = row as { role: string };
      if (record.role === 'user') return origCreate(row);
      const conflictErr = new Error('conflict', { cause: { code: '23505' } });
      throw conflictErr;
    });

    const base = {
      sessionId: session.id,
      ordinal: 0,
      inScope: true,
      sources: [],
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      model: '',
      latencyMs: 0,
      recordedAt: new Date('2026-01-01T00:00:00.000Z'),
      userId: 'u1',
    };

    await expect(
      appendTurnPair(
        ctx,
        { ...base, role: 'user', content: 'hi' },
        { ...base, role: 'assistant', content: 'reply' },
        { persistContent: true },
      ),
    ).rejects.toThrow('conflict');
    // 1 user create + 1 initial assistant attempt + 3 retries = 5 total creates.
    expect(createSpy).toHaveBeenCalledTimes(5);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('appendTurnPair does NOT retry non-23505 errors even when error messages contain user text with "duplicate" or "conflict"', async () => {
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

    const base = {
      sessionId: session.id,
      ordinal: 0,
      inScope: true,
      sources: [],
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      model: '',
      latencyMs: 0,
      recordedAt: new Date('2026-01-01T00:00:00.000Z'),
      userId: 'u1',
    };

    // Case 1: DrizzleQueryError-style error whose message embeds bound user content
    // containing "duplicate", with network cause ECONNRESET.
    const origCreate = turnRepo.create.bind(turnRepo);
    const updateSpy = vi.spyOn(sessionRepo, 'update');
    const drizzleErr = new Error(
      'Failed query: insert into "chat_turn" ("content") values ($1)\nparams: ["I see a duplicate charge"]',
      { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) },
    );
    const createSpy = vi.spyOn(turnRepo, 'create').mockRejectedValueOnce(drizzleErr);

    await expect(
      appendTurnPair(
        ctx,
        { ...base, role: 'user', content: 'I see a duplicate charge' },
        { ...base, role: 'assistant', content: 'Let me check that.' },
        { persistContent: true },
      ),
    ).rejects.toBe(drizzleErr);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).not.toHaveBeenCalled();

    // Case 2: PostgreSQL statement timeout (57014) whose message embeds "resolve conflict".
    createSpy.mockReset();
    const timeoutErr = Object.assign(
      new Error(
        'Failed query: insert into "chat_turn" ("content") values ($1)\nparams: ["resolve conflict"]',
      ),
      { code: '57014' },
    );
    createSpy.mockRejectedValueOnce(timeoutErr);

    await expect(
      appendTurnPair(
        ctx,
        { ...base, role: 'user', content: 'resolve conflict' },
        { ...base, role: 'assistant', content: 'Working on it.' },
        { persistContent: true },
      ),
    ).rejects.toBe(timeoutErr);
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).not.toHaveBeenCalled();

    // Case 3: Structured 23505 on an unrelated constraint (e.g. primary key) must NOT retry
    // — testing both pg (`constraint`) and postgres.js (`constraint_name`), plus an unrelated
    // constraint whose name happens to contain "ordinal".
    for (const errProps of [
      { code: '23505', constraint: 'chat_turn_pkey' },
      { code: '23505', constraint_name: 'chat_turn_pkey' },
      { code: '23505', constraint_name: 'some_other_ordinal_idx' },
    ]) {
      createSpy.mockReset();
      const unrelatedErr = new Error('Failed query: insert into "chat_turn"', {
        cause: Object.assign(new Error('duplicate key value violates unique constraint'), errProps),
      });
      createSpy.mockRejectedValueOnce(unrelatedErr);

      await expect(
        appendTurnPair(
          ctx,
          { ...base, role: 'user', content: 'hello' },
          { ...base, role: 'assistant', content: 'hi' },
          { persistContent: true },
        ),
      ).rejects.toBe(unrelatedErr);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).not.toHaveBeenCalled();
    }

    // Case 4: Structured 23505 on the exact generated ChatTurn ordinal index DOES retry
    // (both `constraint` and postgres.js `constraint_name`).
    for (const errProps of [
      { code: '23505', constraint: 'chat_turn_session_id_ordinal_idx' },
      { code: '23505', constraint_name: 'chat_turn_session_id_ordinal_idx' },
    ]) {
      createSpy.mockReset();
      updateSpy.mockClear();
      const ordinalConstraintErr = new Error('Failed query: insert into "chat_turn"', {
        cause: Object.assign(new Error('duplicate key'), errProps),
      });
      createSpy
        .mockRejectedValueOnce(ordinalConstraintErr)
        .mockImplementation((row) => origCreate(row));

      const [uRow, aRow] = await appendTurnPair(
        ctx,
        { ...base, role: 'user', content: 'hello' },
        { ...base, role: 'assistant', content: 'hi' },
        { persistContent: true },
      );
      expect(createSpy).toHaveBeenCalledTimes(3);
      expect(aRow.ordinal).toBe(uRow.ordinal + 1);
      expect(updateSpy).toHaveBeenCalledTimes(1);
    }
  });

  it('aggregateForBudget uses turns.aggregate() and skips sessions.findMany for active tenant', async () => {
    const ctx = createTestContext({
      auth: {
        userId: 'u1',
        tenantId: 'tenant-1',
        roles: ['user'],
        scopes: [],
        provider: 'test',
      },
      entities: [chatSessionEntity, chatTurnEntity],
      enforceTenantScope: true,
    });
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
      tenantId: 'tenant-1',
    });
    const recordedAt = new Date();
    await appendTurn(
      ctx,
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'user',
        content: 'q',
        inScope: true,
        sources: [],
        tokensIn: 100,
        tokensOut: 0,
        costUsd: 0.01,
        model: 'm',
        latencyMs: 1,
        recordedAt,
        userId: 'u1',
      },
      { persistContent: true },
    );
    await appendTurn(
      ctx,
      {
        sessionId: session.id,
        ordinal: 0,
        role: 'assistant',
        content: 'a',
        inScope: true,
        sources: [],
        tokensIn: 50,
        tokensOut: 25,
        costUsd: 0.04,
        model: 'm',
        latencyMs: 1,
        recordedAt,
        userId: 'u1',
      },
      { persistContent: true },
    );

    const turnRepo = (ctx.data as Record<string, Record<string, (...args: unknown[]) => unknown>>)
      .ChatTurn;
    const sessionRepo = (
      ctx.data as Record<string, Record<string, (...args: unknown[]) => unknown>>
    ).ChatSession;
    if (!turnRepo || !sessionRepo) throw new Error('expected chat repos');

    const aggregateSpy = vi.spyOn(turnRepo, 'aggregate');
    const findManySpy = vi.spyOn(turnRepo, 'findMany');
    const findManyFieldsSpy = vi.spyOn(turnRepo, 'findManyFields');
    const sessionsFindManySpy = vi.spyOn(sessionRepo, 'findMany');

    const since = new Date(recordedAt.getTime() - 60_000);
    const agg = await aggregateForBudget(ctx, { tenantId: 'tenant-1', since });

    expect(agg).toEqual({ turns: 2, tokens: 175, costUsd: 0.05, userMessages: 1 });
    expect(aggregateSpy).toHaveBeenCalledTimes(1);
    expect(aggregateSpy).toHaveBeenCalledWith(undefined, {
      groupBy: ['role', 'tenantId'],
      sum: ['tokensIn', 'tokensOut', 'costUsd'],
      count: true,
      dateFilters: { recordedAt: { gte: since } },
    });
    expect(findManySpy).not.toHaveBeenCalled();
    expect(findManyFieldsSpy).not.toHaveBeenCalled();
    expect(sessionsFindManySpy).not.toHaveBeenCalled();
  });

  it('aggregateForBudget enforces tenant isolation even when bypassTenantScope is active', async () => {
    const ctx = createTestContext({
      auth: {
        userId: 'u1',
        tenantId: 'tenant-a',
        roles: ['user'],
        scopes: [],
        provider: 'test',
      },
      entities: [chatSessionEntity, chatTurnEntity],
      enforceTenantScope: true,
      bypassTenantScope: true,
    });
    const sessionA = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
      tenantId: 'tenant-a',
    });
    const sessionB = await createSession(ctx, {
      chatName: 'help',
      userId: 'u2',
      audience: 'user',
      locale: 'en',
      tenantId: 'tenant-b',
    });
    const recordedAt = new Date();
    await appendTurn(
      ctx,
      {
        sessionId: sessionA.id,
        tenantId: 'tenant-a',
        ordinal: 0,
        role: 'assistant',
        content: 'a',
        inScope: true,
        sources: [],
        tokensIn: 100,
        tokensOut: 50,
        costUsd: 1,
        model: 'm',
        latencyMs: 1,
        recordedAt,
        userId: 'u1',
      },
      { persistContent: true },
    );
    await appendTurn(
      ctx,
      {
        sessionId: sessionB.id,
        tenantId: 'tenant-b',
        ordinal: 0,
        role: 'assistant',
        content: 'b',
        inScope: true,
        sources: [],
        tokensIn: 10_000,
        tokensOut: 5_000,
        costUsd: 100,
        model: 'm',
        latencyMs: 1,
        recordedAt,
        userId: 'u2',
      },
      { persistContent: true },
    );

    const since = new Date(recordedAt.getTime() - 60_000);
    // Primary aggregate() path: tenant A must see $1, never $101.
    const aggA = await aggregateForBudget(ctx, { tenantId: 'tenant-a', since });
    expect(aggA).toEqual({ turns: 1, tokens: 150, costUsd: 1, userMessages: 0 });

    // Fallback path (without aggregate()): must ALSO see $1, never $101.
    const turnRepo = (ctx.data as Record<string, Record<string, unknown>>).ChatTurn;
    if (!turnRepo) throw new Error('expected ChatTurn repo');
    turnRepo.aggregate = undefined;
    const aggAFallback = await aggregateForBudget(ctx, { tenantId: 'tenant-a', since });
    expect(aggAFallback).toEqual({ turns: 1, tokens: 150, costUsd: 1, userMessages: 0 });
  });

  it('aggregateForBudget falls back to findManyFields/findMany when custom mock repo lacks aggregate()', async () => {
    const now = new Date();
    const old = new Date(now.getTime() - 48 * 60 * 60 * 1000);
    const rows = [
      {
        sessionId: 's1',
        tenantId: 't1',
        role: 'user',
        tokensIn: 20,
        tokensOut: 0,
        costUsd: 0.01,
        recordedAt: now,
      },
      {
        sessionId: 's1',
        tenantId: 't1',
        role: 'assistant',
        tokensIn: 30,
        tokensOut: 40,
        costUsd: 0.04,
        recordedAt: now,
      },
      {
        sessionId: 's1',
        tenantId: 't1',
        role: 'user',
        tokensIn: 999,
        tokensOut: 999,
        costUsd: 9.99,
        recordedAt: old,
      },
      {
        // Other tenant leaked by a naive mock repo that ignores query.tenantId
        sessionId: 's2',
        tenantId: 't2',
        role: 'assistant',
        tokensIn: 500,
        tokensOut: 500,
        costUsd: 50,
        recordedAt: now,
      },
    ];

    // Mock with findManyFields only (no aggregate)
    const ctxFieldsOnly = createTestContext({
      auth: { userId: 'u1', tenantId: 't1', roles: ['user'], scopes: [], provider: 'test' },
    });
    const findManyFields = vi.fn(async () => rows);
    (ctxFieldsOnly.data as Record<string, unknown>).ChatTurn = {
      findManyFields,
      findMany: vi.fn(async () => rows),
    };
    const since = new Date(now.getTime() - 60_000);
    const resFields = await aggregateForBudget(ctxFieldsOnly, {
      sessionId: 's1',
      tenantId: 't1',
      since,
    });
    expect(resFields).toEqual({ turns: 2, tokens: 90, costUsd: 0.05, userMessages: 1 });
    expect(findManyFields).toHaveBeenCalledTimes(1);
    expect(findManyFields).toHaveBeenCalledWith(
      { sessionId: 's1' },
      expect.arrayContaining(['tenantId']),
      { dateFilters: { recordedAt: { gte: since } } },
    );

    // Mock with findMany only (neither aggregate nor findManyFields)
    const ctxBare = createTestContext({
      auth: { userId: 'u1', tenantId: 't1', roles: ['user'], scopes: [], provider: 'test' },
    });
    const findMany = vi.fn(async () => rows);
    (ctxBare.data as Record<string, unknown>).ChatTurn = { findMany };
    const resBare = await aggregateForBudget(ctxBare, {
      sessionId: 's1',
      tenantId: 't1',
      since,
    });
    expect(resBare).toEqual({ turns: 2, tokens: 90, costUsd: 0.05, userMessages: 1 });
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(
      { sessionId: 's1' },
      { dateFilters: { recordedAt: { gte: since } } },
    );

    // Mock returning rows WITHOUT tenantId falls back to session-based tenant filtering
    const ctxNoTenantField = createTestContext({
      auth: { userId: 'u1', tenantId: 't1', roles: ['user'], scopes: [], provider: 'test' },
    });
    const sessionA = await createSession(ctxNoTenantField, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
      tenantId: 't1',
    });
    const sessionB = await createSession(ctxNoTenantField, {
      chatName: 'help',
      userId: 'u2',
      audience: 'user',
      locale: 'en',
      tenantId: 't2',
    });
    (ctxNoTenantField.data as Record<string, unknown>).ChatTurn = {
      findMany: vi.fn(async () => [
        {
          sessionId: sessionA.id,
          role: 'assistant',
          tokensIn: 10,
          tokensOut: 10,
          costUsd: 1,
          recordedAt: now,
        },
        {
          sessionId: sessionB.id,
          role: 'assistant',
          tokensIn: 1000,
          tokensOut: 1000,
          costUsd: 100,
          recordedAt: now,
        },
      ]),
    };
    const resSessionFiltered = await aggregateForBudget(ctxNoTenantField, {
      tenantId: 't1',
      since,
    });
    expect(resSessionFiltered).toEqual({ turns: 1, tokens: 20, costUsd: 1, userMessages: 0 });
  });

  it('aggregateForBudget rejects malformed SQL aggregate rows and accepts legitimate empty/zero/string-numeric rows', async () => {
    const malformedPayloads: unknown[] = [
      [{}],
      [{ count: 2, sum_tokensIn: 10, sum_tokensOut: 5 }],
      [{ role: 'user', count: 2, sum_tokensIn: 10, sum_tokensOut: 5 }],
      [{ role: 'user', count: 1, sum_tokensIn: 10, sum_tokensOut: 5, sum_costUsd: null }],
      [
        {
          role: 'user',
          count: 1,
          sum_tokensIn: 'not-a-number',
          sum_tokensOut: 5,
          sum_costUsd: 0.1,
        },
      ],
      [{ role: 'user', count: 1, sum_tokensIn: '   ', sum_tokensOut: 5, sum_costUsd: 0.1 }],
      [{ count: 2, sum_tokensIn: 10, sum_tokensOut: 5, sum_costUsd: 0.1 }],
      [{ role: 'user', count: -1, sum_tokensIn: 0, sum_tokensOut: 0, sum_costUsd: 0 }],
      null,
      {},
    ];

    for (const payload of malformedPayloads) {
      const ctx = createTestContext();
      (ctx.data as Record<string, unknown>).ChatTurn = {
        aggregate: vi.fn(async () => payload),
      };
      await expect(aggregateForBudget(ctx, { sessionId: 's1' })).rejects.toMatchObject({
        code: 'internal',
        metadata: { code: 'chat.budget_invalid_aggregate' },
      });
    }

    // Legitimate empty array (0 matching rows with GROUP BY role).
    const ctxEmpty = createTestContext();
    (ctxEmpty.data as Record<string, unknown>).ChatTurn = {
      aggregate: vi.fn(async () => []),
    };
    await expect(aggregateForBudget(ctxEmpty, { sessionId: 's1' })).resolves.toEqual({
      turns: 0,
      tokens: 0,
      costUsd: 0,
      userMessages: 0,
    });

    // Legitimate zero-count row with NULL SQL SUMs.
    const ctxZeroNullSums = createTestContext();
    (ctxZeroNullSums.data as Record<string, unknown>).ChatTurn = {
      aggregate: vi.fn(async () => [
        { role: null, count: 0, sum_tokensIn: null, sum_tokensOut: null, sum_costUsd: null },
      ]),
    };
    await expect(aggregateForBudget(ctxZeroNullSums, { sessionId: 's1' })).resolves.toEqual({
      turns: 0,
      tokens: 0,
      costUsd: 0,
      userMessages: 0,
    });

    // Legitimate PostgreSQL numeric-string aggregates.
    const ctxNumericStrings = createTestContext();
    (ctxNumericStrings.data as Record<string, unknown>).ChatTurn = {
      aggregate: vi.fn(async () => [
        { role: 'user', count: '2', sum_tokensIn: '10', sum_tokensOut: '5', sum_costUsd: '0.125' },
        {
          role: 'assistant',
          count: '1',
          sum_tokensIn: '20',
          sum_tokensOut: '30',
          sum_costUsd: '0.25',
        },
      ]),
    };
    await expect(aggregateForBudget(ctxNumericStrings, { sessionId: 's1' })).resolves.toEqual({
      turns: 3,
      tokens: 65,
      costUsd: 0.375,
      userMessages: 2,
    });
  });

  it('aggregateForBudget counts turns stored without a tenantId for the tenant of their session', async () => {
    const recordedAt = new Date();
    const session = (id: string, tenantId: string) => ({ id, tenantId, userId: 'u1' });
    const turn = (id: string, sessionId: string, costUsd: number, tenantId?: string) => ({
      id,
      sessionId,
      role: 'user',
      tokensIn: 10,
      tokensOut: 0,
      costUsd,
      recordedAt,
      ...(tenantId ? { tenantId } : {}),
    });
    const ctx = createTestContext({
      auth: { userId: 'u1', tenantId: 't1', roles: ['user'], scopes: [], provider: 'test' },
      data: {
        ChatSession: [session('s1', 't1'), session('s2', 't2')],
        ChatTurn: [turn('a', 's1', 2), turn('b', 's1', 3, 't1'), turn('c', 's2', 50)],
      } as never,
    });
    const expected = { turns: 2, tokens: 20, costUsd: 5, userMessages: 2 };
    await expect(aggregateForBudget(ctx, { sessionId: 's1', tenantId: 't1' })).resolves.toEqual(
      expected,
    );
    await expect(aggregateForBudget(ctx, { tenantId: 't1' })).resolves.toEqual(expected);
  });

  it('aggregateForBudget rejects malformed roles on positive-count rows so user-message budgets cannot be bypassed', async () => {
    for (const role of ['user ', 'USER', '   ', 'tool', '']) {
      const ctx = createTestContext();
      (ctx.data as Record<string, unknown>).ChatTurn = {
        aggregate: vi.fn(async () => [
          { role, count: 5, sum_tokensIn: 10, sum_tokensOut: 5, sum_costUsd: 0.01 },
        ]),
      };
      await expect(aggregateForBudget(ctx, { sessionId: 's1' })).rejects.toMatchObject({
        code: 'internal',
        metadata: { code: 'chat.budget_invalid_aggregate' },
      });
    }

    // Valid 'system' role and zero-count undefined/null roles remain accepted.
    const ctxValid = createTestContext();
    (ctxValid.data as Record<string, unknown>).ChatTurn = {
      aggregate: vi.fn(async () => [
        { role: 'system', count: 1, sum_tokensIn: 10, sum_tokensOut: 0, sum_costUsd: 0.01 },
        { role: undefined, count: 0, sum_tokensIn: null, sum_tokensOut: null, sum_costUsd: null },
      ]),
    };
    await expect(aggregateForBudget(ctxValid, { sessionId: 's1' })).resolves.toEqual({
      turns: 1,
      tokens: 10,
      costUsd: 0.01,
      userMessages: 0,
    });
  });

  it('declares composite tenant-scoped indexes on ChatTurn and ChatSession', () => {
    expect(chatTurnEntity.indexes).toContainEqual(['tenantId', 'recordedAt']);
    expect(chatTurnEntity.indexes).toContainEqual(['tenantId', 'userId', 'recordedAt']);
    expect(chatSessionEntity.indexes).toContainEqual(['tenantId', 'userId', 'lastTurnAt']);
  });
});
