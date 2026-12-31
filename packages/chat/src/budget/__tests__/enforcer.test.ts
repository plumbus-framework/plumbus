import { describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@plumbus/core/testing';
import { checkBudgetPreflight, evaluateBudgetPreflight } from '../enforcer.js';
import { chatSessionEntity } from '../../session/entity.js';
import { appendTurn, createSession } from '../../session/service.js';
import { createInMemoryChatSessionStore } from '../../session/in-memory-session-store.js';
import { chatTurnEntity } from '../../session/turn-entity.js';

describe('checkBudgetPreflight', () => {
  it('throws when perSession token limit is exceeded', async () => {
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
        tokensIn: 60,
        tokensOut: 50,
        costUsd: 0,
        model: 'm',
        latencyMs: 1,
        recordedAt: new Date(),
        userId: 'u1',
      },
      { persistContent: true },
    );

    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'u1',
        sessionId: session.id,
        budget: { perSession: { tokens: 100 } },
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('throws when perUser daily turn limit is exceeded', async () => {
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
        role: 'user',
        content: 'a',
        inScope: true,
        sources: [],
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        model: 'm',
        latencyMs: 1,
        recordedAt: new Date(),
        userId: 'u1',
      },
      { persistContent: true },
    );

    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'u1',
        sessionId: session.id,
        budget: { perUser: { turnsPerDay: 1 } },
      }),
    ).rejects.toMatchObject({ code: 'conflict' });

    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'u1',
        sessionId: crypto.randomUUID(),
        budget: { perUser: { turnsPerDay: 2 } },
      }),
    ).resolves.toBeUndefined();
  });

  it('throws when perTenant daily cost limit is exceeded', async () => {
    const ctx = createTestContext({
      auth: {
        userId: 'u1',
        roles: ['user'],
        scopes: [],
        provider: 'test',
        tenantId: 'tenant-1',
      },
    });
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
      tenantId: 'tenant-1',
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
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 2,
        model: 'm',
        latencyMs: 1,
        recordedAt: new Date(),
        userId: 'u1',
      },
      { persistContent: true },
    );

    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'u1',
        tenantId: 'tenant-1',
        sessionId: session.id,
        budget: { perTenant: { costUsdPerDay: 1 } },
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('throws when perSession userMessages limit is exceeded', async () => {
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
        role: 'user',
        content: 'hello',
        inScope: true,
        sources: [],
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        model: 'm',
        latencyMs: 1,
        recordedAt: new Date(),
        userId: 'u1',
      },
      { persistContent: true },
    );

    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'u1',
        sessionId: session.id,
        budget: { perSession: { userMessages: 1 } },
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it("does not count the user's usage in another tenant against a per-user cap", async () => {
    // Repository not filtered by tenant, as with a tenantScoped: false chat.
    const ctx = createTestContext({ auth: { userId: 'u1', tenantId: undefined } });
    const sessionIn = async (tenantId: string | undefined, costUsd: number) => {
      const session = await createSession(ctx, {
        chatName: 'help',
        userId: 'u1',
        audience: 'user',
        locale: 'en',
        tenantId,
      });
      await appendTurn(
        ctx,
        {
          sessionId: session.id,
          ordinal: 0,
          role: 'user',
          content: 'a',
          inScope: true,
          sources: [],
          tokensIn: 0,
          tokensOut: 0,
          costUsd,
          model: 'm',
          latencyMs: 1,
          recordedAt: new Date(),
          userId: 'u1',
        },
        { persistContent: true },
      );
      return session;
    };
    const inA = await sessionIn('tenant-a', 10);
    const inB = await sessionIn('tenant-b', 0);
    const budget = { perUser: { turnsPerHour: 2, turnsPerDay: 2, costUsdPerDay: 5 } };
    await sessionIn('tenant-a', 0);

    // Tenant A's two turns and $10 do not exhaust the user's allowance in tenant B.
    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'u1',
        tenantId: 'tenant-b',
        sessionId: inB.id,
        budget,
      }),
    ).resolves.toBeUndefined();

    // In tenant A the same caps still apply to tenant A's usage.
    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'u1',
        tenantId: 'tenant-a',
        sessionId: inA.id,
        budget,
      }),
    ).rejects.toMatchObject({ code: 'conflict' });

    // A caller with no tenant counts the user's usage everywhere, as before.
    const noTenant = await sessionIn(undefined, 0);
    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'u1',
        sessionId: noTenant.id,
        budget: { perUser: { turnsPerDay: 4 } },
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });

  it('evaluates independent budget scopes concurrently via Promise.all', async () => {
    const ctx = createTestContext();
    let inFlight = 0;
    let maxConcurrent = 0;
    const store = {
      ...createInMemoryChatSessionStore(),
      aggregateForBudget: vi.fn(async () => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        return { turns: 1, tokens: 10, costUsd: 0.01, userMessages: 1 };
      }),
    };

    const t0 = performance.now();
    const outcome = await evaluateBudgetPreflight(ctx, {
      chatName: 'help',
      userId: 'u1',
      tenantId: 't1',
      sessionId: 's1',
      budget: {
        perSession: { turns: 10 },
        perUser: { turnsPerHour: 10, turnsPerDay: 100, costUsdPerDay: 5 },
        perTenant: { costUsdPerDay: 50 },
      },
      sessionStore: store,
    });
    const elapsed = performance.now() - t0;

    expect(outcome.violation).toBeNull();
    expect(outcome.sessionAggregate).toEqual({
      turns: 1,
      tokens: 10,
      costUsd: 0.01,
      userMessages: 1,
    });
    expect(store.aggregateForBudget).toHaveBeenCalledTimes(4);
    expect(maxConcurrent).toBe(4);
    // 4 × 25ms serially would be >= 100ms; concurrently it completes in ~1 RTT.
    expect(elapsed).toBeLessThan(90);
  });

  it('preserves deterministic error priority (session > user hourly > user daily > tenant) even when slower scopes finish last', async () => {
    const ctx = createTestContext();
    const makeStore = (delays: {
      session: number;
      hourly: number;
      daily: number;
      tenant: number;
    }) => ({
      ...createInMemoryChatSessionStore(),
      aggregateForBudget: vi.fn(
        async (
          _ctx: unknown,
          q: { sessionId?: string; userId?: string; tenantId?: string; since?: Date },
        ) => {
          const delay = q.sessionId
            ? delays.session
            : !q.userId && q.tenantId
              ? delays.tenant
              : q.since && Date.now() - q.since.getTime() < 2 * 60 * 60 * 1000
                ? delays.hourly
                : delays.daily;
          await new Promise((r) => setTimeout(r, delay));
          return { turns: 999, tokens: 999_999, costUsd: 999, userMessages: 999 };
        },
      ),
    });

    // Tenant resolves immediately (0ms), session resolves slowest (30ms) — session must still win.
    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'u1',
        tenantId: 't1',
        sessionId: 's1',
        budget: {
          perSession: { turns: 5 },
          perUser: { turnsPerHour: 5, turnsPerDay: 5, costUsdPerDay: 5 },
          perTenant: { costUsdPerDay: 5 },
        },
        sessionStore: makeStore({ session: 30, hourly: 15, daily: 5, tenant: 0 }),
      }),
    ).rejects.toThrow('Session turn limit exceeded');

    // Without perSession, hourly must beat daily and tenant even when slower.
    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'u1',
        tenantId: 't1',
        sessionId: 's1',
        budget: {
          perUser: { turnsPerHour: 5, turnsPerDay: 5, costUsdPerDay: 5 },
          perTenant: { costUsdPerDay: 5 },
        },
        sessionStore: makeStore({ session: 0, hourly: 25, daily: 5, tenant: 0 }),
      }),
    ).rejects.toThrow('User hourly turn limit exceeded');

    // Without perSession/hourly, user daily must beat tenant daily even when slower.
    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'u1',
        tenantId: 't1',
        sessionId: 's1',
        budget: {
          perUser: { turnsPerDay: 5, costUsdPerDay: 5 },
          perTenant: { costUsdPerDay: 5 },
        },
        sessionStore: makeStore({ session: 0, hourly: 0, daily: 25, tenant: 0 }),
      }),
    ).rejects.toThrow('User daily turn limit exceeded');
  });

  it('fails closed when aggregateForBudget resolves null, undefined, NaN, or malformed objects', async () => {
    const ctx = createTestContext();
    const invalidPayloads: unknown[] = [
      null,
      undefined,
      {},
      { turns: Number.NaN, tokens: 0, costUsd: 0, userMessages: 0 },
      { turns: 0, tokens: Number.POSITIVE_INFINITY, costUsd: 0, userMessages: 0 },
      { turns: -1, tokens: 0, costUsd: 0, userMessages: 0 },
    ];

    for (const payload of invalidPayloads) {
      const store = {
        ...createInMemoryChatSessionStore(),
        aggregateForBudget: vi.fn(async () => payload as never),
      };
      await expect(
        evaluateBudgetPreflight(ctx, {
          chatName: 'help',
          userId: 'u1',
          tenantId: 't1',
          sessionId: 's1',
          budget: { perSession: { turns: 10 } },
          sessionStore: store,
        }),
      ).rejects.toThrow(/invalid perSession aggregate/i);

      await expect(
        evaluateBudgetPreflight(ctx, {
          chatName: 'help',
          userId: 'u1',
          tenantId: 't1',
          sessionId: 's1',
          budget: { perTenant: { costUsdPerDay: 10 } },
          sessionStore: store,
        }),
      ).rejects.toThrow(/invalid perTenant\.daily aggregate/i);
    }
  });

  it('passes a custom store no tenant for perUser limits', async () => {
    const aggregateForBudget = vi.fn(async (_ctx: unknown, _query: Record<string, unknown>) => ({
      turns: 0,
      tokens: 0,
      costUsd: 0,
      userMessages: 0,
    }));
    await checkBudgetPreflight(createTestContext(), {
      chatName: 'help',
      userId: 'u1',
      tenantId: 't1',
      sessionId: 's1',
      budget: { perUser: { turnsPerHour: 5, turnsPerDay: 5 } },
      sessionStore: { ...createInMemoryChatSessionStore(), aggregateForBudget },
    });
    expect(aggregateForBudget.mock.calls.map(([, query]) => query)).toEqual([
      { userId: 'u1', since: expect.any(Date) },
      { userId: 'u1', since: expect.any(Date) },
    ]);
  });

  it('counts a user in every tenant for perUser limits when bypassTenantScope is active', async () => {
    const ctx = createTestContext({
      auth: {
        userId: 'shared-user',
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
      userId: 'shared-user',
      audience: 'user',
      locale: 'en',
      tenantId: 'tenant-a',
    });
    const sessionB = await createSession(ctx, {
      chatName: 'help',
      userId: 'shared-user',
      audience: 'user',
      locale: 'en',
      tenantId: 'tenant-b',
    });
    const recordedAt = new Date();
    // Tenant A has 1 cheap turn.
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
        tokensIn: 10,
        tokensOut: 10,
        costUsd: 0.1,
        model: 'm',
        latencyMs: 1,
        recordedAt,
        userId: 'shared-user',
      },
      { persistContent: true },
    );
    // Tenant B has the SAME userId with heavy usage that exceeds all per-user limits.
    for (let i = 0; i < 5; i += 1) {
      await appendTurn(
        ctx,
        {
          sessionId: sessionB.id,
          tenantId: 'tenant-b',
          ordinal: 0,
          role: 'assistant',
          content: `b-${i}`,
          inScope: true,
          sources: [],
          tokensIn: 1000,
          tokensOut: 1000,
          costUsd: 5,
          model: 'm',
          latencyMs: 1,
          recordedAt,
          userId: 'shared-user',
        },
        { persistContent: true },
      );
    }

    // The same user is over the limit in tenant A too, as in 0.3.5.
    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'shared-user',
        tenantId: 'tenant-a',
        sessionId: sessionA.id,
        budget: { perUser: { turnsPerHour: 3 } },
      }),
    ).rejects.toThrow('User hourly turn limit exceeded');

    // The tenant and session limits of tenant A do not count tenant B.
    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'shared-user',
        tenantId: 'tenant-a',
        sessionId: sessionA.id,
        budget: { perSession: { turns: 3 }, perTenant: { costUsdPerDay: 1 } },
      }),
    ).resolves.toBeUndefined();

    // Tenant B's own usage still trips its hourly and daily limits.
    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'shared-user',
        tenantId: 'tenant-b',
        sessionId: sessionB.id,
        budget: { perUser: { turnsPerHour: 3 } },
      }),
    ).rejects.toThrow('User hourly turn limit exceeded');

    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'shared-user',
        tenantId: 'tenant-b',
        sessionId: sessionB.id,
        budget: { perUser: { turnsPerDay: 3 } },
      }),
    ).rejects.toThrow('User daily turn limit exceeded');

    await expect(
      checkBudgetPreflight(ctx, {
        chatName: 'help',
        userId: 'shared-user',
        tenantId: 'tenant-b',
        sessionId: sessionB.id,
        budget: { perUser: { costUsdPerDay: 1 } },
      }),
    ).rejects.toThrow('User daily cost limit exceeded');
  });

  it('fails closed in checkBudgetPreflight when SQL aggregate returns malformed rows', async () => {
    for (const malformed of [[{}], [{ count: 2, sum_tokensIn: 10, sum_tokensOut: 5 }]]) {
      const ctx = createTestContext();
      (ctx.data as Record<string, unknown>).ChatTurn = {
        aggregate: vi.fn(async () => malformed),
      };
      await expect(
        checkBudgetPreflight(ctx, {
          chatName: 'help',
          userId: 'u1',
          tenantId: 't1',
          sessionId: 's1',
          budget: { perSession: { costUsd: 1 } },
        }),
      ).rejects.toMatchObject({
        code: 'internal',
        metadata: { code: 'chat.budget_invalid_aggregate' },
      });
    }
  });

  it('fails closed in checkBudgetPreflight when SQL aggregate returns malformed roles on positive-count rows', async () => {
    for (const role of ['user ', 'USER', '   ', 'tool']) {
      const ctx = createTestContext();
      (ctx.data as Record<string, unknown>).ChatTurn = {
        aggregate: vi.fn(async () => [
          { role, count: 5, sum_tokensIn: 0, sum_tokensOut: 0, sum_costUsd: 0 },
        ]),
      };
      await expect(
        checkBudgetPreflight(ctx, {
          chatName: 'help',
          userId: 'u1',
          tenantId: 't1',
          sessionId: 's1',
          budget: { perSession: { userMessages: 1 } },
        }),
      ).rejects.toMatchObject({
        code: 'internal',
        metadata: { code: 'chat.budget_invalid_aggregate' },
      });
    }
  });
});
