import type { ExecutionContext } from '@plumbus/core';
import { z } from '@plumbus/core/zod';
import type { ChatBudget } from '../types/budget.js';
import {
  type ChatBudgetAggregate,
  requireChatBudgetAggregator,
  resolveChatSessionStore,
  type ChatSessionStore,
} from '../session/session-store.js';

const chatBudgetAggregateSchema = z.object({
  turns: z.number().finite().nonnegative(),
  tokens: z.number().finite().nonnegative(),
  costUsd: z.number().finite().nonnegative(),
  userMessages: z.number().finite().nonnegative(),
});

function parseBudgetAggregate(
  ctx: ExecutionContext,
  chatName: string,
  scope: string,
  raw: unknown,
): ChatBudgetAggregate {
  const parsed = chatBudgetAggregateSchema.safeParse(raw);
  if (!parsed.success) {
    throw ctx.errors.internal(
      `Chat "${chatName}" budget aggregator returned invalid ${scope} aggregate`,
      {
        code: 'chat.budget_invalid_aggregate',
        chatName,
        scope,
      },
    );
  }
  return parsed.data;
}

export interface BudgetPreflightArgs {
  chatName: string;
  userId: string;
  tenantId?: string;
  sessionId: string;
  budget?: ChatBudget;
  sessionStore?: ChatSessionStore;
}

export type BudgetViolationError = ReturnType<ExecutionContext['errors']['conflict']>;

export interface BudgetPreflightOutcome {
  /** Populated when `budget.perSession` was evaluated so callers can reuse `turns` as ordinal. */
  sessionAggregate: ChatBudgetAggregate | null;
  /** First budget violation in deterministic priority order (session → user hourly → user daily → tenant daily). */
  violation: BudgetViolationError | null;
}

/**
 * Evaluate all configured budget scopes concurrently while enforcing the exact
 * deterministic violation priority order:
 *   1. perSession (turns → costUsd → tokens → userMessages)
 *   2. perUser.turnsPerHour
 *   3. perUser (turnsPerDay → costUsdPerDay)
 *   4. perTenant.costUsdPerDay
 */
export async function evaluateBudgetPreflight(
  ctx: ExecutionContext,
  args: BudgetPreflightArgs,
): Promise<BudgetPreflightOutcome> {
  const budget = args.budget;
  if (!budget) return { sessionAggregate: null, violation: null };

  const hasPerSession =
    budget.perSession !== undefined &&
    (budget.perSession.turns !== undefined ||
      budget.perSession.costUsd !== undefined ||
      budget.perSession.tokens !== undefined ||
      budget.perSession.userMessages !== undefined);
  const hasPerUserHourly = budget.perUser?.turnsPerHour !== undefined;
  const hasPerUserDaily =
    budget.perUser !== undefined &&
    (budget.perUser.turnsPerDay !== undefined || budget.perUser.costUsdPerDay !== undefined);
  const hasPerTenant = budget.perTenant?.costUsdPerDay !== undefined && Boolean(args.tenantId);

  if (!hasPerSession && !hasPerUserHourly && !hasPerUserDaily && !hasPerTenant) {
    return { sessionAggregate: null, violation: null };
  }

  // An injected store that cannot roll up usage must not silently leave a
  // configured spend cap unenforced — this throws chat.budget_unsupported.
  const aggregateForBudget = requireChatBudgetAggregator(ctx, {
    chatName: args.chatName,
    store: resolveChatSessionStore(args.sessionStore),
  });

  const now = ctx.time.now();
  const hourAgo = hasPerUserHourly ? new Date(now.getTime() - 60 * 60 * 1000) : undefined;
  const dayAgo =
    hasPerUserDaily || hasPerTenant ? new Date(now.getTime() - 24 * 60 * 60 * 1000) : undefined;

  // Per-user limits follow the user, so no tenant is passed: a repository scoped to a tenant adds
  // its own, and an unscoped or custom store counts the user in every tenant, as in 0.3.5.
  const [rawSessionAgg, rawUserHourly, rawUserDaily, rawTenantDaily] = await Promise.all([
    hasPerSession
      ? aggregateForBudget(ctx, {
          sessionId: args.sessionId,
          userId: args.userId,
          tenantId: args.tenantId,
        })
      : Promise.resolve(null),
    // Per-user caps count the user's usage in this tenant only (no tenant: all of it).
    hasPerUserHourly && hourAgo
      ? aggregateForBudget(ctx, {
          userId: args.userId,
          since: hourAgo,
        })
      : Promise.resolve(null),
    hasPerUserDaily && dayAgo
      ? aggregateForBudget(ctx, {
          userId: args.userId,
          since: dayAgo,
        })
      : Promise.resolve(null),
    hasPerTenant && dayAgo && args.tenantId
      ? aggregateForBudget(ctx, { tenantId: args.tenantId, since: dayAgo })
      : Promise.resolve(null),
  ]);

  const sessionAgg = hasPerSession
    ? parseBudgetAggregate(ctx, args.chatName, 'perSession', rawSessionAgg)
    : null;
  const userHourly =
    hasPerUserHourly && hourAgo
      ? parseBudgetAggregate(ctx, args.chatName, 'perUser.hourly', rawUserHourly)
      : null;
  const userDaily =
    hasPerUserDaily && dayAgo
      ? parseBudgetAggregate(ctx, args.chatName, 'perUser.daily', rawUserDaily)
      : null;
  const tenantDaily =
    hasPerTenant && dayAgo && args.tenantId
      ? parseBudgetAggregate(ctx, args.chatName, 'perTenant.daily', rawTenantDaily)
      : null;

  let violation: BudgetViolationError | null = null;

  if (sessionAgg && budget.perSession) {
    if (budget.perSession.turns !== undefined && sessionAgg.turns >= budget.perSession.turns) {
      violation = ctx.errors.conflict('Session turn limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    } else if (
      budget.perSession.costUsd !== undefined &&
      sessionAgg.costUsd >= budget.perSession.costUsd
    ) {
      violation = ctx.errors.conflict('Session cost limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    } else if (
      budget.perSession.tokens !== undefined &&
      sessionAgg.tokens >= budget.perSession.tokens
    ) {
      violation = ctx.errors.conflict('Session token limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    } else if (
      budget.perSession.userMessages !== undefined &&
      sessionAgg.userMessages >= budget.perSession.userMessages
    ) {
      violation = ctx.errors.conflict('Session user message limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    }
  }

  if (
    !violation &&
    userHourly &&
    budget.perUser?.turnsPerHour !== undefined &&
    userHourly.turns >= budget.perUser.turnsPerHour
  ) {
    violation = ctx.errors.conflict('User hourly turn limit exceeded', {
      code: 'chat.budget_exceeded',
      chatName: args.chatName,
    });
  }

  if (!violation && userDaily && budget.perUser) {
    if (budget.perUser.turnsPerDay !== undefined && userDaily.turns >= budget.perUser.turnsPerDay) {
      violation = ctx.errors.conflict('User daily turn limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    } else if (
      budget.perUser.costUsdPerDay !== undefined &&
      userDaily.costUsd >= budget.perUser.costUsdPerDay
    ) {
      violation = ctx.errors.conflict('User daily cost limit exceeded', {
        code: 'chat.budget_exceeded',
        chatName: args.chatName,
      });
    }
  }

  if (
    !violation &&
    tenantDaily &&
    budget.perTenant?.costUsdPerDay !== undefined &&
    tenantDaily.costUsd >= budget.perTenant.costUsdPerDay
  ) {
    violation = ctx.errors.conflict('Tenant daily cost limit exceeded', {
      code: 'chat.budget_exceeded',
      chatName: args.chatName,
    });
  }

  return { sessionAggregate: sessionAgg, violation };
}

export async function checkBudgetPreflight(
  ctx: ExecutionContext,
  args: BudgetPreflightArgs,
): Promise<void> {
  const { violation } = await evaluateBudgetPreflight(ctx, args);
  if (violation) throw violation;
}
