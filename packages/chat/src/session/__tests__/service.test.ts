import { createTestContext, describe, expect, it } from '@plumbus/core/testing';
import type { ExecutionContext } from '@plumbus/core';
import { createInMemoryChatSessionStore } from '../in-memory-session-store.js';
import {
  aggregateForBudget,
  appendTurn,
  createSession,
  getOrCreateSession,
  sameChatTenant,
  sessionMatches,
} from '../service.js';
import { type ChatSessionStore, dbChatSessionStore } from '../session-store.js';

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
});
