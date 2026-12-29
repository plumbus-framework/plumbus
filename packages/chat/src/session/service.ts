import type { AggregateOptions, ExecutionContext, QueryOptions } from '@plumbus/core';
import { chatSessionRepo, chatTurnRepo } from '../internal/chat-repos.js';
import type { ChatSessionRow, ChatTurnRow } from '../types/session.js';

function repos(ctx: ExecutionContext) {
  return { sessions: chatSessionRepo(ctx), turns: chatTurnRepo(ctx) };
}

export async function createSession(
  ctx: ExecutionContext,
  args: { chatName: string; userId: string; audience: string; locale: string; tenantId?: string },
): Promise<ChatSessionRow> {
  const now = ctx.time.now();
  return repos(ctx).sessions.create({
    id: crypto.randomUUID(),
    chatName: args.chatName,
    userId: args.userId,
    tenantId: args.tenantId,
    audience: args.audience,
    locale: args.locale,
    startedAt: now,
    lastTurnAt: now,
    status: 'active',
    behavioralState: {},
    summaryTurnCount: 0,
    revision: 0,
    leaseToken: null,
    leaseExpiresAt: null,
  });
}

export async function loadSession(
  ctx: ExecutionContext,
  sessionId: string,
): Promise<ChatSessionRow | null> {
  return repos(ctx).sessions.findById(sessionId);
}

/**
 * A stored session serves a turn only for the user AND the chat it was created
 * for. A session id reused across chat definitions would otherwise load one
 * chat's history (instructions, tool results, summaries) into another chat.
 */
export function sessionMatches(
  row: Pick<ChatSessionRow, 'userId' | 'chatName'>,
  args: { userId: string; chatName: string },
): boolean {
  return row.userId === args.userId && row.chatName === args.chatName;
}

/**
 * Look up a session by id; if it doesn't exist, create one with that exact id
 * using the caller-supplied identity. Used by `runChatTurn` when `saveToDb:
 * true` and the client generated the sessionId itself (no separate bootstrap
 * step). Concurrent first-turns racing the same sessionId resolve via the
 * primary-key constraint: the loser's create throws, and the catch re-loads
 * to return the winner's row. A row owned by another user or created for
 * another chat raises `ctx.errors.notFound`, exactly like a missing row would
 * to that caller.
 */
export async function getOrCreateSession(
  ctx: ExecutionContext,
  args: {
    sessionId: string;
    chatName: string;
    userId: string;
    audience: string;
    locale: string;
    tenantId?: string;
  },
): Promise<ChatSessionRow> {
  const existing = await loadSession(ctx, args.sessionId);
  if (existing) {
    if (!sessionMatches(existing, args)) {
      throw ctx.errors.notFound('Session not found', { sessionId: args.sessionId });
    }
    return existing;
  }
  const now = ctx.time.now();
  try {
    return await repos(ctx).sessions.create({
      id: args.sessionId,
      chatName: args.chatName,
      userId: args.userId,
      tenantId: args.tenantId,
      audience: args.audience,
      locale: args.locale,
      startedAt: now,
      lastTurnAt: now,
      status: 'active',
      behavioralState: {},
      summaryTurnCount: 0,
      revision: 0,
      leaseToken: null,
      leaseExpiresAt: null,
    });
  } catch {
    // Concurrent insert won — re-load. Returning null here would mask the
    // race; throwing surfaces a real "DB unreachable" failure separately
    // because loadSession would also throw.
    const after = await loadSession(ctx, args.sessionId);
    if (after) {
      if (!sessionMatches(after, args)) {
        throw ctx.errors.notFound('Session not found', { sessionId: args.sessionId });
      }
      return after;
    }
    throw new Error('chat.session_create_race_unresolved');
  }
}

export async function appendTurn(
  ctx: ExecutionContext,
  turn: Omit<ChatTurnRow, 'id'>,
  opts: { persistContent: boolean },
): Promise<ChatTurnRow> {
  const { sessions, turns } = repos(ctx);
  const ordinal =
    typeof turns.count === 'function'
      ? await turns.count({ sessionId: turn.sessionId })
      : (await turns.findMany({ sessionId: turn.sessionId })).length;
  const content = opts.persistContent ? turn.content : '';
  const row = await turns.create({ ...turn, ordinal, content });
  await sessions.update(turn.sessionId, { lastTurnAt: turn.recordedAt });
  return row;
}

const BUDGET_TURN_FIELDS = [
  'sessionId',
  'role',
  'tokensIn',
  'tokensOut',
  'costUsd',
  'recordedAt',
] as const;

export async function aggregateForBudget(
  ctx: ExecutionContext,
  args: { sessionId?: string; userId?: string; tenantId?: string; since?: Date },
): Promise<{ turns: number; tokens: number; costUsd: number; userMessages: number }> {
  const { sessions, turns } = repos(ctx);
  const query: Partial<ChatTurnRow> = {};
  if (args.sessionId) query.sessionId = args.sessionId;
  if (args.userId) query.userId = args.userId;
  const queryArg = Object.keys(query).length > 0 ? query : undefined;

  // ChatTurn is `tenantScoped: true`, so when the requested tenant matches the
  // active auth context (all normal requests), the repository already enforces
  // `WHERE tenant_id = auth.tenantId`. Only resolve session IDs explicitly when
  // querying a different tenant than `ctx.auth.tenantId` (e.g. cross-tenant or
  // unscoped test contexts).
  const authTenantId = (ctx.auth as { tenantId?: string } | undefined)?.tenantId;
  const needsCrossTenantSessionLookup = Boolean(args.tenantId && args.tenantId !== authTenantId);

  let tenantSessionIds: Set<string> | undefined;
  let sessionIdInFilter: string[] | undefined;
  if (needsCrossTenantSessionLookup && args.tenantId) {
    const sessionRows =
      typeof sessions.findManyFields === 'function'
        ? await sessions.findManyFields({ tenantId: args.tenantId }, ['id'])
        : await sessions.findMany({ tenantId: args.tenantId });
    tenantSessionIds = new Set(sessionRows.map((s) => s.id));
    if (tenantSessionIds.size === 0) {
      return { turns: 0, tokens: 0, costUsd: 0, userMessages: 0 };
    }
    if (args.sessionId) {
      if (!tenantSessionIds.has(args.sessionId)) {
        return { turns: 0, tokens: 0, costUsd: 0, userMessages: 0 };
      }
    } else {
      sessionIdInFilter = [...tenantSessionIds];
    }
  }

  // Primary path: push SUM/COUNT/GROUP BY into SQL (returns <= 3 rows instead of
  // scanning and hydrating every ChatTurn row in JS).
  if (typeof turns.aggregate === 'function') {
    const aggOptions: AggregateOptions = {
      groupBy: 'role',
      sum: ['tokensIn', 'tokensOut', 'costUsd'],
      count: true,
      ...(args.since ? { dateFilters: { recordedAt: { gte: args.since } } } : {}),
      ...(sessionIdInFilter ? { in: { sessionId: sessionIdInFilter } } : {}),
    };
    const aggRows = await turns.aggregate(queryArg, aggOptions);
    let totalTurns = 0;
    let tokens = 0;
    let costUsd = 0;
    let userMessages = 0;
    for (const r of aggRows) {
      const rowCount = Number(r.count ?? 0);
      totalTurns += rowCount;
      tokens += Number(r.sum_tokensIn ?? 0) + Number(r.sum_tokensOut ?? 0);
      costUsd += Number(r.sum_costUsd ?? 0);
      if (r.role === 'user') userMessages += rowCount;
    }
    return {
      turns: totalTurns,
      tokens,
      costUsd,
      userMessages,
    };
  }

  // Fallback path for custom test/mock repositories that do not implement aggregate().
  const findOptions: QueryOptions | undefined =
    args.since || sessionIdInFilter
      ? {
          ...(args.since ? { dateFilters: { recordedAt: { gte: args.since } } } : {}),
          ...(sessionIdInFilter ? { in: { sessionId: sessionIdInFilter } } : {}),
        }
      : undefined;
  let rows: Pick<
    ChatTurnRow,
    'sessionId' | 'role' | 'tokensIn' | 'tokensOut' | 'costUsd' | 'recordedAt'
  >[] =
    typeof turns.findManyFields === 'function'
      ? await turns.findManyFields(queryArg, BUDGET_TURN_FIELDS, findOptions)
      : await turns.findMany(queryArg, findOptions);
  if (tenantSessionIds) {
    rows = rows.filter((r) => tenantSessionIds.has(r.sessionId));
  }
  const since = args.since;
  const filtered = since ? rows.filter((r) => new Date(r.recordedAt) >= since) : rows;
  let tokens = 0;
  let costUsd = 0;
  let userMessages = 0;
  for (const r of filtered) {
    tokens += r.tokensIn + r.tokensOut;
    costUsd += r.costUsd;
    if (r.role === 'user') userMessages += 1;
  }
  return {
    turns: filtered.length,
    tokens,
    costUsd,
    userMessages,
  };
}

export async function updateSessionBehavioralState(
  ctx: ExecutionContext,
  sessionId: string,
  behavioralState: Record<string, unknown>,
): Promise<void> {
  await repos(ctx).sessions.update(sessionId, { behavioralState });
}

export async function updateSessionSummary(
  ctx: ExecutionContext,
  sessionId: string,
  summaryText: string,
  summaryTurnCount: number,
): Promise<void> {
  await repos(ctx).sessions.update(sessionId, { summaryText, summaryTurnCount });
}

/** Load the user's most recent sessions for cross-session behavioral state (default 50). */
export async function loadRecentUserSessions(
  ctx: ExecutionContext,
  userId: string,
  limit = 50,
): Promise<ChatSessionRow[]> {
  const rows = await repos(ctx).sessions.findMany(
    { userId },
    { orderBy: 'lastTurnAt', orderDir: 'desc', limit },
  );
  return [...rows]
    .sort((a, b) => new Date(b.lastTurnAt).getTime() - new Date(a.lastTurnAt).getTime())
    .slice(0, limit);
}

function mergeBehavioralStates(sessions: ChatSessionRow[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  const ordered = [...sessions].sort(
    (a, b) => new Date(a.lastTurnAt).getTime() - new Date(b.lastTurnAt).getTime(),
  );
  for (const session of ordered) {
    Object.assign(merged, session.behavioralState as Record<string, unknown>);
  }
  return merged;
}

/** Merge behavioral state across recent user sessions (oldest → newest precedence). */
export async function loadMergedUserBehavioralState(
  ctx: ExecutionContext,
  userId: string,
  limit = 50,
): Promise<Record<string, unknown>> {
  const sessions = await loadRecentUserSessions(ctx, userId, limit);
  return mergeBehavioralStates(sessions);
}
