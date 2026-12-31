import type { ExecutionContext, Repository } from '@plumbus/core';

type McpTaskRepository = Repository<McpTaskRow>;

const PAGE_SIZE = 100;
const FIND_LIVE_CONCURRENCY = 8;
/** Process-wide cap on concurrent background `clearSessionBinding` updates to avoid starving the DB pool. */
const CLEAR_BINDING_CONCURRENCY = 4;

let activeClearUpdates = 0;
const clearSlotWaiters: Array<() => void> = [];

async function withClearSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeClearUpdates >= CLEAR_BINDING_CONCURRENCY) {
    await new Promise<void>((resolve) => {
      clearSlotWaiters.push(resolve);
    });
  } else {
    activeClearUpdates += 1;
  }
  try {
    return await fn();
  } finally {
    const next = clearSlotWaiters.shift();
    if (next) {
      next();
    } else {
      activeClearUpdates -= 1;
    }
  }
}

/**
 * Run `fn` over `items` with at most `concurrency` in-flight promises.
 * On the first rejection, stops scheduling remaining items, waits for every
 * in-flight promise to settle cleanly (zero unhandled rejections), and rethrows
 * the first error.
 */
async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!hasError) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        await fn(items[idx] as T);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  });
  await Promise.all(workers);
  if (hasError) throw firstError;
}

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

function updateWorkingTask(ctx: ExecutionContext, id: string, updates: Partial<McpTaskRow>) {
  // Workers and tenantless requests can run with repository scoping bypassed.
  return writableTaskRepo(ctx).updateWhere(
    id,
    { status: 'working', tenantId: ctx.auth.tenantId ?? null },
    { ...updates, updatedAt: new Date() },
  );
}

export function markStatus(
  ctx: ExecutionContext,
  id: string,
  status: 'completed' | 'failed' | 'cancelled',
  extras?: { statusMessage?: string; payloadJson?: unknown; errorJson?: unknown },
) {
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
const LIVE_TASK_STATUS_SET: ReadonlySet<McpTaskStatus> = new Set(LIVE_TASK_STATUSES);

/** Whether `status` is final (completed, failed or cancelled). */
export function isTerminalTaskStatus(status: McpTaskStatus): boolean {
  return !LIVE_TASK_STATUS_SET.has(status);
}

/**
 * Of `ids`, the ones whose row is still live (not terminal). Queries by id only (columns every
 * `McpTask` table has), in chunks of 100 (the repository page limit), with bounded concurrency
 * so every id is checked without exhausting the connection pool.
 */
export async function findLiveTaskIds(
  ctx: ExecutionContext,
  userId: string,
  ids: readonly string[],
): Promise<Set<string>> {
  const live = new Set<string>();
  if (ids.length === 0) return live;
  const repo = mcpTaskRepo(ctx);
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += PAGE_SIZE) {
    chunks.push(ids.slice(i, i + PAGE_SIZE));
  }
  await runBounded(chunks, FIND_LIVE_CONCURRENCY, async (chunk) => {
    const rows = await repo.findMany(
      { userId },
      { in: { id: [...chunk], status: [...LIVE_TASK_STATUSES] }, limit: PAGE_SIZE },
    );
    const chunkSet = new Set(chunk);
    for (const row of rows) {
      if (chunkSet.has(row.id) && LIVE_TASK_STATUS_SET.has(row.status)) live.add(row.id);
    }
  });
  return live;
}

/**
 * Durable mode only: clear `sessionBinding` on the rows bound to `sessionBinding` (a session
 * ended cleanly), so they fall back to the user + tenant check. Clears pages of 100 up to
 * `maxRows` with a process-wide cap of 4 concurrent background updates so simultaneous session
 * closures cannot starve the PostgreSQL connection pool.
 */
export async function clearSessionBinding(
  ctx: ExecutionContext,
  userId: string,
  sessionBinding: string,
  maxRows = 10_000,
): Promise<void> {
  if (maxRows <= 0) return;
  const repo = mcpTaskRepo(ctx);
  for (let cleared = 0; cleared < maxRows; ) {
    const remaining = maxRows - cleared;
    const limit = Math.min(PAGE_SIZE, remaining);
    const rows = await repo.findMany({ userId, sessionBinding }, { limit });
    const bound = rows
      .filter(
        (row) =>
          row.userId === userId &&
          row.sessionBinding === sessionBinding &&
          (row.tenantId ?? null) === (ctx.auth.tenantId ?? null),
      )
      .slice(0, remaining);
    await runBounded(bound, CLEAR_BINDING_CONCURRENCY, async (row) => {
      await withClearSlot(() => repo.update(row.id, { sessionBinding: null }));
    });
    cleared += bound.length;
    if (rows.length < limit || bound.length === 0) return;
  }
}
