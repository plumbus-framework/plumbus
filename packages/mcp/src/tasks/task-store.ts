import type { ExecutionContext } from '@plumbus/core';

type McpTaskRepository = {
  create: (data: Record<string, unknown>) => Promise<unknown>;
  update: (id: string, updates: Record<string, unknown>) => Promise<unknown>;
  findById: (id: string) => Promise<unknown | null>;
  findMany: (
    query?: Record<string, unknown>,
    options?: { limit?: number; in?: Record<string, Array<string | number>> },
  ) => Promise<unknown[]>;
};

function mcpTaskRepo(ctx: ExecutionContext): McpTaskRepository {
  const repo = (ctx.data as Record<string, McpTaskRepository | undefined>).McpTask;
  if (!repo) {
    throw new Error('McpTask entity not registered — add mcpTaskEntity to the app entity list');
  }
  return repo;
}

export type McpTaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

export interface McpTaskRow {
  tenantId?: string | null;
  id: string;
  userId: string;
  capabilityName: string;
  capabilityDomain: string;
  status: McpTaskStatus;
  statusMessage?: string;
  payloadJson?: unknown;
  errorJson?: unknown;
  lastProgressJson?: unknown;
  progressToken?: string;
  ttlMs?: number;
  /** `sha256:<hex>` of the creating MCP session id; null/absent = principal-scoped. */
  sessionBinding?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export async function createTask(
  ctx: ExecutionContext,
  input: {
    id: string;
    userId: string;
    capabilityName: string;
    capabilityDomain: string;
    progressToken?: string;
    ttlMs?: number;
    /** Durable binding mode only; omitted (never written) otherwise, so the column is optional. */
    sessionBinding?: string;
  },
): Promise<McpTaskRow> {
  const now = new Date();
  const { sessionBinding, ...rest } = input;
  const row = (await mcpTaskRepo(ctx).create({
    ...rest,
    ...(sessionBinding !== undefined && { sessionBinding }),
    tenantId: ctx.auth.tenantId,
    status: 'working' as const,
    createdAt: now,
    updatedAt: now,
  })) as McpTaskRow;
  return {
    ...row,
    ...(sessionBinding !== undefined && { sessionBinding }),
    createdAt: row.createdAt instanceof Date ? row.createdAt : now,
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt : now,
  };
}

export async function markStatus(
  ctx: ExecutionContext,
  id: string,
  status: McpTaskStatus,
  extras?: { statusMessage?: string; payloadJson?: unknown; errorJson?: unknown },
): Promise<void> {
  await mcpTaskRepo(ctx).update(id, {
    status,
    ...extras,
    updatedAt: new Date(),
  });
}

export async function recordProgress(
  ctx: ExecutionContext,
  id: string,
  progress: { progress: number; total?: number; message?: string },
): Promise<void> {
  await mcpTaskRepo(ctx).update(id, {
    lastProgressJson: progress,
    updatedAt: new Date(),
  });
}

export async function getByIdScoped(
  ctx: ExecutionContext,
  id: string,
): Promise<McpTaskRow | undefined> {
  const row = await mcpTaskRepo(ctx).findById(id);
  return row === null ? undefined : (row as McpTaskRow);
}

/** Task statuses that are not final: the task still counts against its session's live cap. */
export const LIVE_TASK_STATUSES: readonly McpTaskStatus[] = ['working', 'input_required'];

/** Whether `status` is final (completed, failed or cancelled). */
export function isTerminalTaskStatus(status: McpTaskStatus): boolean {
  return !LIVE_TASK_STATUSES.includes(status);
}

/**
 * Of `ids`, the ones whose row is still live (not terminal). Queries by id only (columns every
 * `McpTask` table has), in chunks of 100 (the repository page limit), so every id is checked.
 */
export async function findLiveTaskIds(
  ctx: ExecutionContext,
  userId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const live = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const rows = (await mcpTaskRepo(ctx).findMany(
      { userId },
      { in: { id: [...chunk], status: [...LIVE_TASK_STATUSES] }, limit: 100 },
    )) as McpTaskRow[];
    for (const row of rows) {
      if (chunk.includes(row.id) && LIVE_TASK_STATUSES.includes(row.status)) live.add(row.id);
    }
  }
  return live;
}

/**
 * Durable mode only: clear `sessionBinding` on the rows bound to `sessionBinding` (a session
 * ended cleanly), so they fall back to the user + tenant check. Pages of 100; bounded.
 */
export async function clearSessionBinding(
  ctx: ExecutionContext,
  userId: string,
  sessionBinding: string,
  maxRows = 10_000,
): Promise<void> {
  const repo = mcpTaskRepo(ctx);
  const UPDATE_CONCURRENCY = 16;
  for (let cleared = 0; cleared < maxRows; ) {
    const rows = (await repo.findMany({ userId, sessionBinding }, { limit: 100 })) as McpTaskRow[];
    const bound = rows.filter((row) => row.sessionBinding === sessionBinding);
    for (let i = 0; i < bound.length; i += UPDATE_CONCURRENCY) {
      const batch = bound.slice(i, i + UPDATE_CONCURRENCY);
      await Promise.all(batch.map((row) => repo.update(row.id, { sessionBinding: null })));
    }
    cleared += bound.length;
    if (rows.length < 100 || bound.length === 0) return;
  }
}
