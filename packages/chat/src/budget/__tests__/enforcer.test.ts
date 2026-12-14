import { describe, expect, it } from 'vitest';
import { createTestContext } from '@plumbus/core/testing';
import { checkBudgetPreflight } from '../enforcer.js';
import { appendTurn, createSession } from '../../session/service.js';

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
});
