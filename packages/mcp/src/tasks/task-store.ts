import type { ExecutionContext, Repository } from '@plumbus/core';

type McpTaskRepository = Repository<McpTaskRow>;

function mcpTaskRepo(ctx: ExecutionContext): McpTaskRepository {
  const repo = (ctx.data as Record<string, McpTaskRepository | undefined>).McpTask;
  if (!repo) {
    throw new Error('McpTask entity not registered — add mcpTaskEntity to the app entity list');
  }
  return repo;
}

type WritableTaskRepo = McpTaskRepository & Required<Pick<McpTaskRepository, 'updateWhere'>>;

// Fail before dispatch if a custom repository cannot protect terminal results.
function writableTaskRepo(ctx: ExecutionContext): WritableTaskRepo {
  const repo = mcpTaskRepo(ctx);
  if (typeof repo.updateWhere !== 'function') {
    throw ctx.errors.internal('McpTask storage requires atomic updateWhere');
  }
  return repo as WritableTaskRepo;
}

export type McpTaskStatus = 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled';

export interface McpTaskRow {
  tenantId?: string | null;
  id: string;
  userId: string;
  capabilityName: string;
  capabilityDomain: string;
  status: McpTaskStatus;
  statusMessage?: string | null;
  payloadJson?: unknown;
  errorJson?: unknown;
  lastProgressJson?: unknown;
  progressToken?: string | null;
  ttlMs?: number | null;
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
  const row = await writableTaskRepo(ctx).create({
    ...rest,
    ...(sessionBinding !== undefined && { sessionBinding }),
    tenantId: ctx.auth.tenantId ?? null,
    status: 'working' as const,
    createdAt: now,
    updatedAt: now,
  });
  return {
    ...row,
    ...(sessionBinding !== undefined && { sessionBinding }),
    createdAt: row.createdAt instanceof Date ? row.createdAt : now,
    updatedAt: row.updatedAt instanceof Date ? row.updatedAt : now,
  };
}

async function updateWorkingTask(
  ctx: ExecutionContext,
  id: string,
  updates: Partial<McpTaskRow>,
): Promise<boolean> {
  // Workers and tenantless requests can run with repository scoping bypassed.
  const { matched } = await writableTaskRepo(ctx).updateWhere(
    id,
    { status: 'working', tenantId: ctx.auth.tenantId ?? null },
    { ...updates, updatedAt: new Date() },
  );
  return matched;
}

export function markStatus(
  ctx: ExecutionContext,
  id: string,
  status: 'completed' | 'failed' | 'cancelled',
  extras?: { statusMessage?: string; payloadJson?: unknown; errorJson?: unknown },
): Promise<boolean> {
  return updateWorkingTask(ctx, id, { status, ...extras });
}

export async function recordProgress(
  ctx: ExecutionContext,
  id: string,
  progress: { progress: number; total?: number; message?: string },
): Promise<void> {
  await updateWorkingTask(ctx, id, { lastProgressJson: progress });
}

export async function getByIdScoped(
  ctx: ExecutionContext,
  id: string,
): Promise<McpTaskRow | undefined> {
  const row = await mcpTaskRepo(ctx).findById(id);
  return row ?? undefined;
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
    const rows = await mcpTaskRepo(ctx).findMany(
      { userId },
      { in: { id: [...chunk], status: [...LIVE_TASK_STATUSES] }, limit: 100 },
    );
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
  for (let cleared = 0; cleared < maxRows; ) {
    const rows = await repo.findMany({ userId, sessionBinding }, { limit: 100 });
    const bound = rows.filter(
      (row) =>
        row.sessionBinding === sessionBinding &&
        (row.tenantId ?? null) === (ctx.auth.tenantId ?? null),
    );
    for (const row of bound) await repo.update(row.id, { sessionBinding: null });
    cleared += bound.length;
    if (rows.length < 100 || bound.length === 0) return;
  }
}
