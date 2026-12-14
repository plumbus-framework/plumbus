import type { ExecutionContext } from '@plumbus/core';
import { chatSessionRepo, chatTurnRepo } from '../internal/chat-repos.js';
import type { ChatSessionRow, ChatTurnRow } from '../types/session.js';

function repos(ctx: ExecutionContext) {
  return { sessions: chatSessionRepo(ctx), turns: chatTurnRepo(ctx) };
}

/** The caller's tenant id, if any. */
export function callerTenantId(ctx: ExecutionContext): string | undefined {
  return (ctx.auth as { tenantId?: string } | undefined)?.tenantId;
}

/**
 * Create a session with a generated id. `tenantId` defaults to the caller's
 * (`ctx.auth.tenantId`) — the tenant a tenant-scoped repository stamps anyway —
 * so the session matches its creator on later turns.
 */
export async function createSession(
  ctx: ExecutionContext,
  args: { chatName: string; userId: string; audience: string; locale: string; tenantId?: string },
): Promise<ChatSessionRow> {
  const now = ctx.time.now();
  return repos(ctx).sessions.create({
    id: crypto.randomUUID(),
    chatName: args.chatName,
    userId: args.userId,
    tenantId: args.tenantId ?? callerTenantId(ctx),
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
 * Do a stored tenant id and a caller's tenant id name the same tenant? A
 * missing, `null` or empty tenant id means "no tenant" on either side, so a
 * session stored without a tenant matches only a caller without one.
 */
export function sameChatTenant(
  stored: string | null | undefined,
  caller: string | null | undefined,
): boolean {
  return (stored || undefined) === (caller || undefined);
}

/**
 * A stored session serves a turn only for the user, the tenant AND the chat it
 * was created for. A session id reused across chat definitions would otherwise
 * load one chat's history (instructions, tool results, summaries) into another
 * chat; reused across tenants (a user valid in several), it would expose one
 * tenant's conversation in another even where the repository is not
 * tenant-filtered (a `tenantScoped: false` chat).
 */
export function sessionMatches(
  row: Pick<ChatSessionRow, 'userId' | 'chatName'> & { tenantId?: string | null },
  args: { userId: string; chatName: string; tenantId?: string | null },
): boolean {
  return (
    row.userId === args.userId &&
    row.chatName === args.chatName &&
    sameChatTenant(row.tenantId, args.tenantId)
  );
}

/**
 * Look up a session by id; if it doesn't exist, create one with that exact id
 * using the caller-supplied identity. Used by `runChatTurn` when `saveToDb:
 * true` and the client generated the sessionId itself (no separate bootstrap
 * step). Concurrent first-turns racing the same sessionId resolve via the
 * primary-key constraint: the loser's create throws, and the catch re-loads
 * to return the winner's row. A row owned by another user, stored under
 * another tenant, or created for another chat raises `ctx.errors.notFound`,
 * exactly like a missing row would to that caller.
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
  const findOptions = args.since ? { dateFilters: { recordedAt: { gte: args.since } } } : undefined;
  let rows: Pick<
    ChatTurnRow,
    'sessionId' | 'role' | 'tokensIn' | 'tokensOut' | 'costUsd' | 'recordedAt'
  >[] =
    typeof turns.findManyFields === 'function'
      ? await turns.findManyFields(queryArg, BUDGET_TURN_FIELDS, findOptions)
      : await turns.findMany(queryArg, findOptions);
  if (args.tenantId) {
    const tenantSessionIds = new Set(
      (await sessions.findMany({ tenantId: args.tenantId })).map((s) => s.id),
    );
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

/**
 * Load the user's most recent sessions for cross-session behavioral state
 * (default 50). With a `tenantId`, only the user's sessions in that tenant are
 * loaded; without one (missing, `null` or `''`), every session of the user is.
 */
export async function loadRecentUserSessions(
  ctx: ExecutionContext,
  userId: string,
  limit = 50,
  tenantId?: string | null,
): Promise<ChatSessionRow[]> {
  const query: Partial<ChatSessionRow> = { userId };
  if (tenantId) query.tenantId = tenantId;
  const rows = await repos(ctx).sessions.findMany(query, {
    orderBy: 'lastTurnAt',
    orderDir: 'desc',
    limit,
  });
  return rows
    .filter((s) => !tenantId || sameChatTenant(s.tenantId, tenantId))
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

/**
 * Merge behavioral state across recent user sessions (oldest → newest
 * precedence). A `tenantId` limits the merge to the user's sessions in that
 * tenant, so state recorded in one tenant does not apply in another.
 */
export async function loadMergedUserBehavioralState(
  ctx: ExecutionContext,
  userId: string,
  limit = 50,
  tenantId?: string | null,
): Promise<Record<string, unknown>> {
  const sessions = await loadRecentUserSessions(ctx, userId, limit, tenantId);
  return mergeBehavioralStates(sessions);
}
