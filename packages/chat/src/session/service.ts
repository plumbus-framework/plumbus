import type { AggregateOptions, ExecutionContext, QueryOptions } from '@plumbus/core';
import { z } from '@plumbus/core/zod';
import { chatSessionRepo, chatTurnRepo } from '../internal/chat-repos.js';
import type { ChatSessionRow, ChatTurnRow } from '../types/session.js';

const nonNegativeNumericSchema = z
  .union([z.number(), z.string().trim().min(1)])
  .transform((value) => Number(value))
  .pipe(z.number().finite().nonnegative());

const nonNegativeIntSchema = z
  .union([z.number(), z.string().trim().min(1)])
  .transform((value) => Number(value))
  .pipe(z.number().finite().int().nonnegative());

const nullableNonNegativeNumericSchema = z.union([z.null(), nonNegativeNumericSchema]);

const validChatRoleSchema = z.enum(['user', 'assistant', 'system']);

const budgetAggregateRowSchema = z
  .object({
    role: validChatRoleSchema.nullable().optional(),
    count: nonNegativeIntSchema,
    sum_tokensIn: nullableNonNegativeNumericSchema,
    sum_tokensOut: nullableNonNegativeNumericSchema,
    sum_costUsd: nullableNonNegativeNumericSchema,
  })
  .superRefine((row, issueCtx) => {
    if (row.count > 0) {
      if (row.role === null || row.role === undefined) {
        issueCtx.addIssue({
          code: 'custom',
          path: ['role'],
          message: "role must be 'user', 'assistant', or 'system' when count > 0",
        });
      }
      if (row.sum_tokensIn === null) {
        issueCtx.addIssue({
          code: 'custom',
          path: ['sum_tokensIn'],
          message: 'sum_tokensIn must not be null when count > 0',
        });
      }
      if (row.sum_tokensOut === null) {
        issueCtx.addIssue({
          code: 'custom',
          path: ['sum_tokensOut'],
          message: 'sum_tokensOut must not be null when count > 0',
        });
      }
      if (row.sum_costUsd === null) {
        issueCtx.addIssue({
          code: 'custom',
          path: ['sum_costUsd'],
          message: 'sum_costUsd must not be null when count > 0',
        });
      }
    }
  });

const budgetAggregateRowsSchema = z.array(budgetAggregateRowSchema);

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
  const tenantId = turn.tenantId ?? (ctx.auth as { tenantId?: string } | undefined)?.tenantId;
  const row = await turns.create({
    ...turn,
    ...(tenantId ? { tenantId } : {}),
    ordinal,
    content,
  });
  await sessions.update(turn.sessionId, { lastTurnAt: turn.recordedAt });
  return row;
}

const MAX_ORDINAL_CONFLICT_RETRIES = 3;
const MAX_ERROR_CAUSE_DEPTH = 10;

const CHAT_TURN_ORDINAL_INDEX_NAME = 'chat_turn_session_id_ordinal_idx';

function isChatTurnOrdinalConstraint(constraint: unknown): boolean {
  if (constraint === undefined || constraint === null) return true;
  if (typeof constraint !== 'string') return false;
  const normalized = constraint.trim().toLowerCase();
  if (normalized.length === 0) return true;
  return normalized === CHAT_TURN_ORDINAL_INDEX_NAME;
}

function isOrdinalConflictError(err: unknown): boolean {
  const visited = new Set<object>();
  let current: unknown = err;
  for (
    let depth = 0;
    depth < MAX_ERROR_CAUSE_DEPTH && current !== null && current !== undefined;
    depth++
  ) {
    if (typeof current !== 'object') break;
    if (visited.has(current)) break;
    visited.add(current);
    const record = current as {
      code?: unknown;
      constraint?: unknown;
      constraint_name?: unknown;
      cause?: unknown;
    };
    if (record.code === '23505') {
      const constraint =
        typeof record.constraint === 'string' && record.constraint.trim().length > 0
          ? record.constraint
          : record.constraint_name;
      return isChatTurnOrdinalConstraint(constraint);
    }
    current = record.cause;
  }
  return false;
}

async function countSessionTurns(
  turns: ReturnType<typeof chatTurnRepo>,
  sessionId: string,
): Promise<number> {
  return typeof turns.count === 'function'
    ? await turns.count({ sessionId })
    : (await turns.findMany({ sessionId })).length;
}

async function createTurnWithOrdinalRetry(
  turns: ReturnType<typeof chatTurnRepo>,
  row: Omit<ChatTurnRow, 'id'>,
): Promise<ChatTurnRow> {
  let ordinal = row.ordinal;
  for (let attempt = 0; ; attempt++) {
    try {
      return await turns.create({ ...row, ordinal });
    } catch (err) {
      if (!isOrdinalConflictError(err) || attempt >= MAX_ORDINAL_CONFLICT_RETRIES) {
        throw err;
      }
      const freshOrdinal = await countSessionTurns(turns, row.sessionId);
      ordinal = Math.max(freshOrdinal, ordinal + 1);
    }
  }
}

/**
 * Append a user + assistant turn pair with a single ordinal count on the fast
 * path, sequential individual `create()` calls (preserving per-row
 * `ChatTurn.create` audit records and preventing orphan assistant rows on user
 * insert failure), bounded re-count retry on unique `(sessionId, ordinal)`
 * conflicts during concurrent turns, and a single trailing `lastTurnAt` update.
 */
export async function appendTurnPair(
  ctx: ExecutionContext,
  userTurn: Omit<ChatTurnRow, 'id'>,
  assistantTurn: Omit<ChatTurnRow, 'id'>,
  opts: { persistContent: boolean },
): Promise<[ChatTurnRow, ChatTurnRow]> {
  const { sessions, turns } = repos(ctx);
  const sessionId = userTurn.sessionId;
  const baseOrdinal = await countSessionTurns(turns, sessionId);

  const authTenantId = (ctx.auth as { tenantId?: string } | undefined)?.tenantId;
  const userTenantId = userTurn.tenantId ?? authTenantId;
  const assistantTenantId = assistantTurn.tenantId ?? authTenantId;
  const userRow: Omit<ChatTurnRow, 'id'> = {
    ...userTurn,
    ...(userTenantId ? { tenantId: userTenantId } : {}),
    ordinal: baseOrdinal,
    content: opts.persistContent ? userTurn.content : '',
  };
  const first = await createTurnWithOrdinalRetry(turns, userRow);
  const userOrdinal = typeof first.ordinal === 'number' ? first.ordinal : baseOrdinal;
  const assistantRow: Omit<ChatTurnRow, 'id'> = {
    ...assistantTurn,
    ...(assistantTenantId ? { tenantId: assistantTenantId } : {}),
    ordinal: userOrdinal + 1,
    content: opts.persistContent ? assistantTurn.content : '',
  };
  const second = await createTurnWithOrdinalRetry(turns, assistantRow);
  await sessions.update(sessionId, { lastTurnAt: assistantTurn.recordedAt });
  return [first, second];
}

const BUDGET_TURN_FIELDS = [
  'sessionId',
  'tenantId',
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
  // The tenant is matched on the result, not in the query: a turn stored without a tenantId (as
  // in a test context) belongs to its session's tenant, and a filter would leave it out of the
  // budget. A repository scoped to a tenant adds its own condition.
  const queryArg = Object.keys(query).length > 0 ? query : undefined;

  // Primary path: push SUM/COUNT/GROUP BY into SQL (returns <= 3 rows per tenant instead of
  // scanning and hydrating every ChatTurn row in JS).
  const aggRows =
    typeof turns.aggregate === 'function'
      ? await turns.aggregate(queryArg, {
          groupBy: args.tenantId ? ['role', 'tenantId'] : 'role',
          sum: ['tokensIn', 'tokensOut', 'costUsd'],
          count: true,
          ...(args.since ? { dateFilters: { recordedAt: { gte: args.since } } } : {}),
        } satisfies AggregateOptions)
      : undefined;
  const hasTurnsWithoutTenant =
    args.tenantId !== undefined &&
    Array.isArray(aggRows) &&
    aggRows.some((r) => r != null && 'tenantId' in r && r.tenantId == null);
  if (typeof turns.aggregate === 'function' && !hasTurnsWithoutTenant) {
    const parsedRows = budgetAggregateRowsSchema.safeParse(
      args.tenantId && Array.isArray(aggRows)
        ? aggRows.filter((r) => r == null || !('tenantId' in r) || r.tenantId === args.tenantId)
        : aggRows,
    );
    if (!parsedRows.success) {
      throw ctx.errors.internal('ChatTurn aggregate() returned malformed budget aggregate rows', {
        code: 'chat.budget_invalid_aggregate',
      });
    }
    let totalTurns = 0;
    let tokens = 0;
    let costUsd = 0;
    let userMessages = 0;
    for (const r of parsedRows.data) {
      totalTurns += r.count;
      tokens += (r.sum_tokensIn ?? 0) + (r.sum_tokensOut ?? 0);
      costUsd += r.sum_costUsd ?? 0;
      if (r.role === 'user') userMessages += r.count;
    }
    return {
      turns: totalTurns,
      tokens,
      costUsd,
      userMessages,
    };
  }

  // Fallback path for repositories without aggregate(), or with turns that have no tenantId.
  const findOptions: QueryOptions | undefined = args.since
    ? { dateFilters: { recordedAt: { gte: args.since } } }
    : undefined;
  let rows: Pick<
    ChatTurnRow,
    'sessionId' | 'tenantId' | 'role' | 'tokensIn' | 'tokensOut' | 'costUsd' | 'recordedAt'
  >[] =
    typeof turns.findManyFields === 'function'
      ? await turns.findManyFields(queryArg, BUDGET_TURN_FIELDS, findOptions)
      : await turns.findMany(queryArg, findOptions);
  if (args.tenantId) {
    // Match rows that carry a tenantId on it, and the others on the tenant of their session.
    const requestedTenantId = args.tenantId;
    const rowsWithTenant = rows.filter((r) => r.tenantId != null);
    const rowsWithoutTenant = rows.filter((r) => r.tenantId == null);
    const matchedWithTenant = rowsWithTenant.filter((r) => r.tenantId === requestedTenantId);
    if (rowsWithoutTenant.length > 0) {
      const sessionRows =
        typeof sessions.findManyFields === 'function'
          ? await sessions.findManyFields({ tenantId: requestedTenantId }, ['id'])
          : await sessions.findMany({ tenantId: requestedTenantId });
      const tenantSessionIds = new Set(sessionRows.map((s) => s.id));
      rows = [
        ...matchedWithTenant,
        ...rowsWithoutTenant.filter((r) => tenantSessionIds.has(r.sessionId)),
      ];
    } else {
      rows = matchedWithTenant;
    }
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
