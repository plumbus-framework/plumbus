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

  const budgetExceeded = (message: string) =>
    ctx.errors.conflict(message, { code: 'chat.budget_exceeded', chatName: args.chatName });

  if (hasPerSession) {
    const agg = await aggregateForBudget(ctx, {
      sessionId: args.sessionId,
      userId: args.userId,
      tenantId: args.tenantId,
    });

    if (budget.perSession?.turns !== undefined && agg.turns >= budget.perSession.turns) {
      throw budgetExceeded('Session turn limit exceeded');
    }
    if (budget.perSession?.costUsd !== undefined && agg.costUsd >= budget.perSession.costUsd) {
      throw budgetExceeded('Session cost limit exceeded');
    }
    if (budget.perSession?.tokens !== undefined && agg.tokens >= budget.perSession.tokens) {
      throw budgetExceeded('Session token limit exceeded');
    }
    if (
      budget.perSession?.userMessages !== undefined &&
      agg.userMessages >= budget.perSession.userMessages
    ) {
      throw budgetExceeded('Session user message limit exceeded');
    }
  }

  const now = ctx.time.now();
  if (hasPerUser && budget.perUser) {
    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    if (budget.perUser.turnsPerHour !== undefined) {
      const hourly = await aggregateForBudget(ctx, { userId: args.userId, since: hourAgo });
      if (hourly.turns >= budget.perUser.turnsPerHour) {
        throw budgetExceeded('User hourly turn limit exceeded');
      }
    }
    if (budget.perUser.turnsPerDay !== undefined || budget.perUser.costUsdPerDay !== undefined) {
      const daily = await aggregateForBudget(ctx, { userId: args.userId, since: dayAgo });
      if (budget.perUser.turnsPerDay !== undefined && daily.turns >= budget.perUser.turnsPerDay) {
        throw budgetExceeded('User daily turn limit exceeded');
      }
      if (
        budget.perUser.costUsdPerDay !== undefined &&
        daily.costUsd >= budget.perUser.costUsdPerDay
      ) {
        throw budgetExceeded('User daily cost limit exceeded');
      }
    }
  }

  if (hasPerTenant && budget.perTenant?.costUsdPerDay !== undefined && args.tenantId) {
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const tenantDaily = await aggregateForBudget(ctx, {
      tenantId: args.tenantId,
      since: dayAgo,
    });
    if (tenantDaily.costUsd >= budget.perTenant.costUsdPerDay) {
      throw budgetExceeded('Tenant daily cost limit exceeded');
    }
  }
}
