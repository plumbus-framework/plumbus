/**
 * In-process binding of MCP tasks to the stateful HTTP session that created them.
 *
 * Sessions are per process (one transport per session in `registerMcpOnFastify`), so this
 * registry has the lifetime of what it protects and the `McpTask` table needs no column.
 * Lifecycle of one binding (taskId → sessionId):
 *
 * - created when a session starts a task (before the row exists, so the per-session cap
 *   cannot be overshot by concurrent creations);
 * - removed with every other binding of the session when the session ends cleanly
 *   (client `DELETE`, idle timeout, shutdown): the tasks fall back to the user + tenant check
 *   so a reconnecting client can still collect results (as before 0.7.4);
 * - kept after a **forced** eviction (capacity), so a sibling session cannot read the
 *   evicted session's tasks, for {@link DEFAULT_TASK_SESSION_BINDING_TTL_MS} after the
 *   eviction (`evictedTaskRetentionMs` on `registerMcpOnFastify`); then released (the task falls back to the user + tenant check).
 *
 * Bounded: a session holds at most {@link MAX_LIVE_TASKS_PER_SESSION} bindings by default
 * (`McpServerConfig.maxLiveTasksPerSession`). At the cap,
 * terminal bindings are released — never a live one — first those whose outcome the session
 * already collected (`tasks/result`, or `tasks/get` of a failed/cancelled task), then the
 * oldest other terminal ones; unfinished queued tasks are first re-read from their rows (all
 * of them, by id), since a worker finishes them. If every binding is live the new task is
 * refused. Bindings of evicted sessions are capped process-wide
 * ({@link MAX_RETAINED_EVICTED_BINDINGS}, oldest released first).
 */

/** Most unfinished tasks one session may hold (finished ones are released at the cap). */
export const MAX_LIVE_TASKS_PER_SESSION = 1_000;
/** How long the tasks of a force-evicted session stay hidden from other sessions. */
export const DEFAULT_TASK_SESSION_BINDING_TTL_MS = 24 * 60 * 60 * 1000;
/** Process-wide cap on bindings retained for evicted sessions (oldest released first). */
export const MAX_RETAINED_EVICTED_BINDINGS = 100_000;
const SWEEP_INTERVAL_MS = 60_000;

interface Binding {
  sessionId: string;
  /** The task row exists (a reconcile can judge it). */
  created: boolean;
  /** Known to be completed, failed or cancelled. */
  terminal: boolean;
  /** The creating session collected the outcome (released first at the cap). */
  delivered: boolean;
  /** The creating session was force-evicted. */
  evicted: boolean;
  /** When an evicted binding expires (unused otherwise). */
  expiresAt: number;
}

const bindings = new Map<string, Binding>();
/** Live sessions → their bound task ids (insertion order = creation order). */
const bySession = new Map<string, Set<string>>();
let evictedCount = 0;
let lastSweep = 0;
let maxPerSession = MAX_LIVE_TASKS_PER_SESSION;
let ttlMs = DEFAULT_TASK_SESSION_BINDING_TTL_MS;
let maxEvicted = MAX_RETAINED_EVICTED_BINDINGS;

/** Thrown (as the message of an MCP `InvalidRequest`) when a session is full. */
export function sessionCapacityMessage(max: number = maxPerSession): string {
  return `task.session_capacity: this session already holds ${max} unfinished tasks; wait for them to finish or open a new session`;
}

function removeBinding(taskId: string): void {
  const binding = bindings.get(taskId);
  if (!binding) return;
  bindings.delete(taskId);
  if (binding.evicted) evictedCount--;
  const ids = bySession.get(binding.sessionId);
  if (ids) {
    ids.delete(taskId);
    if (ids.size === 0) bySession.delete(binding.sessionId);
  }
}

function isExpired(binding: Binding, now: number): boolean {
  return binding.evicted && now >= binding.expiresAt;
}

/** Drop expired bindings; a full pass at most once per {@link SWEEP_INTERVAL_MS}. */
function sweep(now: number): void {
  if (now - lastSweep < SWEEP_INTERVAL_MS) return;
  lastSweep = now;
  for (const [taskId, binding] of bindings) if (isExpired(binding, now)) removeBinding(taskId);
}

/**
 * Release terminal bindings of `ids` until the session is below its cap: collected ones
 * first, then the oldest other terminal ones. Live bindings are never released.
 */
function releaseTerminal(ids: Set<string>, max: number): void {
  for (const collectedOnly of [true, false]) {
    for (const taskId of [...ids]) {
      if (ids.size < max) return;
      const binding = bindings.get(taskId);
      if (binding?.terminal && (binding.delivered || !collectedOnly)) removeBinding(taskId);
    }
  }
}

/**
 * Bind `taskId` to `sessionId` before its row is created. At the cap, terminal bindings are
 * released first; then `liveAmong` (a read of the task rows) tells which created, unfinished
 * bindings a worker has finished meanwhile. A failed read releases nothing. Returns `false`
 * when the session is still full (the caller refuses the task). `limit` overrides the
 * per-session cap (`McpServerConfig.maxLiveTasksPerSession`); default
 * {@link MAX_LIVE_TASKS_PER_SESSION}.
 */
export async function reserveTaskBinding(
  sessionId: string,
  taskId: string,
  liveAmong: (ids: string[]) => Promise<Set<string>>,
  limit?: number,
): Promise<boolean> {
  const max = limit ?? maxPerSession;
  const now = Date.now();
  sweep(now);
  let ids = bySession.get(sessionId);
  if (ids && ids.size >= max) {
    releaseTerminal(ids, max);
    if (ids.size >= max) {
      const unknown = [...ids].filter((id) => {
        const binding = bindings.get(id);
        return binding?.created === true && !binding.terminal;
      });
      try {
        const live = await liveAmong(unknown);
        for (const id of unknown) if (!live.has(id)) markTaskTerminal(id);
      } catch {
        /* fail closed: nothing reclaimed */
      }
      ids = bySession.get(sessionId);
      if (ids) releaseTerminal(ids, max);
    }
  }
  // No await between this check and the insert: concurrent creations cannot overshoot.
  ids = bySession.get(sessionId);
  if (ids && ids.size >= max) return false;
  if (!ids) {
    ids = new Set();
    bySession.set(sessionId, ids);
  }
  ids.add(taskId);
  bindings.set(taskId, {
    sessionId,
    created: false,
    terminal: false,
    delivered: false,
    evicted: false,
    expiresAt: Number.POSITIVE_INFINITY,
  });
  return true;
}

/** The task row now exists. */
export function markTaskCreated(taskId: string): void {
  const binding = bindings.get(taskId);
  if (binding) binding.created = true;
}

/** Row creation failed: forget the reservation. */
export function dropTaskBinding(taskId: string): void {
  removeBinding(taskId);
}

/** The task reached a terminal status: its binding no longer counts against the cap. */
export function markTaskTerminal(taskId: string): void {
  const binding = bindings.get(taskId);
  if (binding) binding.terminal = true;
}

/** The creating session collected the task's outcome: released first at the cap. */
export function markTaskDelivered(taskId: string): void {
  const binding = bindings.get(taskId);
  if (binding?.terminal) binding.delivered = true;
}

/** Whether `sessionId` (undefined: no session) may see `taskId`. Unbound tasks: yes. */
export function isTaskVisibleToSession(taskId: string, sessionId: string | undefined): boolean {
  const binding = bindings.get(taskId);
  if (!binding) return true;
  if (isExpired(binding, Date.now())) {
    removeBinding(taskId);
    return true;
  }
  return binding.sessionId === sessionId;
}

/** Clean session end (DELETE, idle timeout, shutdown): its tasks fall back to user + tenant. */
export function releaseSessionBindings(sessionId: string): void {
  const ids = bySession.get(sessionId);
  if (!ids) return;
  for (const taskId of [...ids]) {
    const binding = bindings.get(taskId);
    if (binding && !binding.evicted) removeBinding(taskId);
  }
}

/**
 * Forced eviction: keep the session's tasks hidden from every other session until they
 * expire, `retentionMs` after now (default {@link DEFAULT_TASK_SESSION_BINDING_TTL_MS}).
 * Retained bindings are capped process-wide (oldest released first).
 */
export function abandonSessionBindings(sessionId: string, retentionMs?: number): void {
  const ids = bySession.get(sessionId);
  if (!ids) return;
  const now = Date.now();
  sweep(now);
  for (const taskId of ids) {
    const binding = bindings.get(taskId);
    if (!binding || binding.evicted) continue;
    binding.evicted = true;
    binding.expiresAt = now + (retentionMs ?? ttlMs);
    evictedCount++;
  }
  if (evictedCount <= maxEvicted) return;
  for (const [taskId, binding] of bindings) {
    if (evictedCount <= maxEvicted) break;
    if (binding.evicted) removeBinding(taskId);
  }
}

/** @internal Snapshot for lifecycle/leak tests. */
export function getTaskSessionBindingStats(): { boundTasks: number; trackedSessions: number } {
  return { boundTasks: bindings.size, trackedSessions: bySession.size };
}

/** @internal Test hook: override limits (`undefined` restores each default) and clear state. */
export function configureTaskSessionBindingsForTests(
  options: { maxPerSession?: number; ttlMs?: number; maxEvicted?: number; reset?: boolean } = {},
): void {
  maxPerSession = options.maxPerSession ?? MAX_LIVE_TASKS_PER_SESSION;
  ttlMs = options.ttlMs ?? DEFAULT_TASK_SESSION_BINDING_TTL_MS;
  maxEvicted = options.maxEvicted ?? MAX_RETAINED_EVICTED_BINDINGS;
  if (options.reset) {
    bindings.clear();
    bySession.clear();
    evictedCount = 0;
    lastSweep = 0;
  }
}
