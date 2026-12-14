import type { ExecutionContext } from '@plumbus/core';
import type { ChatBudget } from '../types/budget.js';
import {
  requireChatBudgetAggregator,
  resolveChatSessionStore,
  type ChatSessionStore,
} from '../session/session-store.js';

export async function checkBudgetPreflight(
  ctx: ExecutionContext,
  args: {
    chatName: string;
    userId: string;
    tenantId?: string;
    sessionId: string;
    budget?: ChatBudget;
    sessionStore?: ChatSessionStore;
  },
): Promise<void> {
  const budget = args.budget;
  if (!budget) return;

  const hasPerSession =
    budget.perSession !== undefined &&
    (budget.perSession.turns !== undefined ||
      budget.perSession.costUsd !== undefined ||
      budget.perSession.tokens !== undefined ||
      budget.perSession.userMessages !== undefined);
  const hasPerUser =
    budget.perUser !== undefined &&
    (budget.perUser.turnsPerHour !== undefined ||
      budget.perUser.turnsPerDay !== undefined ||
      budget.perUser.costUsdPerDay !== undefined);
  const hasPerTenant = budget.perTenant?.costUsdPerDay !== undefined && Boolean(args.tenantId);

  if (!hasPerSession && !hasPerUser && !hasPerTenant) return;

  // An injected store that cannot roll up usage must not silently leave a
  // configured spend cap unenforced — this throws chat.budget_unsupported.
  const aggregateForBudget = requireChatBudgetAggregator(ctx, {
    chatName: args.chatName,
    store: resolveChatSessionStore(args.sessionStore),
  });

  const now = ctx.time.now();
  const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

  const needUserHourly = hasPerUser && budget.perUser?.turnsPerHour !== undefined;
  const needUserDaily =
    hasPerUser &&
    (budget.perUser?.turnsPerDay !== undefined || budget.perUser?.costUsdPerDay !== undefined);
  const needTenantDaily =
    hasPerTenant && budget.perTenant?.costUsdPerDay !== undefined && Boolean(args.tenantId);

  const [sessionAgg, hourlyAgg, dailyAgg, tenantDailyAgg] = await Promise.all([
    hasPerSession
      ? aggregateForBudget(ctx, {
          sessionId: args.sessionId,
          userId: args.userId,
          tenantId: args.tenantId,
        })
      : undefined,
    // Per-user caps count the user's usage in this tenant only (no tenant: all of it).
    needUserHourly
      ? aggregateForBudget(ctx, { userId: args.userId, tenantId: args.tenantId, since: hourAgo })
      : undefined,
    needUserDaily
      ? aggregateForBudget(ctx, { userId: args.userId, tenantId: args.tenantId, since: dayAgo })
      : undefined,
    needTenantDaily && args.tenantId
      ? aggregateForBudget(ctx, { tenantId: args.tenantId, since: dayAgo })
      : undefined,
  ]);

  if (sessionAgg) {
    if (budget.perSession?.turns !== undefined && sessionAgg.turns >= budget.perSession.turns) {
      throw ctx.errors.conflict('Session turn limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    }
    if (
      budget.perSession?.costUsd !== undefined &&
      sessionAgg.costUsd >= budget.perSession.costUsd
    ) {
      throw ctx.errors.conflict('Session cost limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    }
    if (budget.perSession?.tokens !== undefined && sessionAgg.tokens >= budget.perSession.tokens) {
      throw ctx.errors.conflict('Session token limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    }
    if (
      budget.perSession?.userMessages !== undefined &&
      sessionAgg.userMessages >= budget.perSession.userMessages
    ) {
      throw ctx.errors.conflict('Session user message limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    }
  }

  if (hourlyAgg && budget.perUser?.turnsPerHour !== undefined) {
    if (hourlyAgg.turns >= budget.perUser.turnsPerHour) {
      throw ctx.errors.conflict('User hourly turn limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    }
  }

  if (dailyAgg && budget.perUser) {
    if (budget.perUser.turnsPerDay !== undefined && dailyAgg.turns >= budget.perUser.turnsPerDay) {
      throw ctx.errors.conflict('User daily turn limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    }
    if (
      budget.perUser.costUsdPerDay !== undefined &&
      dailyAgg.costUsd >= budget.perUser.costUsdPerDay
    ) {
      throw ctx.errors.conflict('User daily cost limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    }
  }

  if (tenantDailyAgg && budget.perTenant?.costUsdPerDay !== undefined) {
    if (tenantDailyAgg.costUsd >= budget.perTenant.costUsdPerDay) {
      throw ctx.errors.conflict('Tenant daily cost limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    }
  }
}
