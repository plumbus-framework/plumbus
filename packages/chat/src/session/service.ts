import type { ExecutionContext } from '@plumbus/core';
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

/**
 * Append a user + assistant turn pair with a single ordinal count, batched insert
 * (`createMany` when available, else parallel `create`), and a single `lastTurnAt` update.
 */
export async function appendTurnPair(
  ctx: ExecutionContext,
  userTurn: Omit<ChatTurnRow, 'id'>,
  assistantTurn: Omit<ChatTurnRow, 'id'>,
  opts: { persistContent: boolean },
): Promise<[ChatTurnRow, ChatTurnRow]> {
  const { sessions, turns } = repos(ctx);
  const sessionId = userTurn.sessionId;
  const baseOrdinal =
    typeof turns.count === 'function'
      ? await turns.count({ sessionId })
      : (await turns.findMany({ sessionId })).length;

  const userRow: Omit<ChatTurnRow, 'id'> = {
    ...userTurn,
    ordinal: baseOrdinal,
    content: opts.persistContent ? userTurn.content : '',
  };
  const assistantRow: Omit<ChatTurnRow, 'id'> = {
    ...assistantTurn,
    ordinal: baseOrdinal + 1,
    content: opts.persistContent ? assistantTurn.content : '',
  };
  const lastTurnAt = assistantTurn.recordedAt;

  if (typeof turns.createMany === 'function') {
    const [rows] = await Promise.all([
      turns.createMany([userRow, assistantRow]),
      sessions.update(sessionId, { lastTurnAt }),
    ]);
    const [first, second] = rows;
    if (!first || !second) {
      throw new Error('chat.append_turn_pair_incomplete');
    }
    return [first, second];
  }

  const [first, second] = await Promise.all([
    turns.create(userRow),
    turns.create(assistantRow),
    sessions.update(sessionId, { lastTurnAt }),
  ]);
  return [first, second];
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
