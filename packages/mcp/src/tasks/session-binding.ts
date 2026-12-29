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
 * already collected (`tasks/result`, or `tasks/get` of a failed/cancelled task) in collection
 * order, then other terminal ones in terminal transition order (the order the server learned
 * they finished); unfinished queued tasks are first re-read from their rows (all of them, by
 * id), since a worker finishes them. If every binding is live the new task is refused.
 * Bindings of evicted sessions are capped process-wide
 * ({@link MAX_RETAINED_EVICTED_BINDINGS}, earliest evicted released first).
 */

/** Most unfinished tasks one session may hold (finished ones are released at the cap). */
export const MAX_LIVE_TASKS_PER_SESSION = 1_000;
/** How long the tasks of a force-evicted session stay hidden from other sessions. */
export const DEFAULT_TASK_SESSION_BINDING_TTL_MS = 24 * 60 * 60 * 1000;
/** Process-wide cap on bindings retained for evicted sessions (earliest evicted released first). */
export const MAX_RETAINED_EVICTED_BINDINGS = 100_000;
const SWEEP_INTERVAL_MS = 60_000;

interface FifoNode<T> {
  key: T;
  prev: FifoNode<T> | undefined;
  next: FifoNode<T> | undefined;
}

/**
 * Insertion-ordered set backed by a doubly-linked list + hash map.
 *
 * Unlike `Set`, head inspection/removal (`peekFirst`, `shift`) never restarts
 * iteration over deleted tombstone slots in V8's `OrderedHashSet`, keeping
 * sustained rotation strictly O(1) even at 100,000+ entries.
 */
class FifoSet<T> {
  private readonly nodes = new Map<T, FifoNode<T>>();
  private head: FifoNode<T> | undefined = undefined;
  private tail: FifoNode<T> | undefined = undefined;

  get size(): number {
    return this.nodes.size;
  }

  has(key: T): boolean {
    return this.nodes.has(key);
  }

  /** Idempotent append: no-op if `key` is already present. */
  add(key: T): void {
    if (this.nodes.has(key)) return;
    const node: FifoNode<T> = { key, prev: this.tail, next: undefined };
    if (this.tail !== undefined) {
      this.tail.next = node;
    } else {
      this.head = node;
    }
    this.tail = node;
    this.nodes.set(key, node);
  }

  delete(key: T): boolean {
    const node = this.nodes.get(key);
    if (node === undefined) return false;
    this.nodes.delete(key);
    if (node.prev !== undefined) {
      node.prev.next = node.next;
    } else {
      this.head = node.next;
    }
    if (node.next !== undefined) {
      node.next.prev = node.prev;
    } else {
      this.tail = node.prev;
    }
    node.prev = undefined;
    node.next = undefined;
    return true;
  }

  peekFirst(): T | undefined {
    return this.head?.key;
  }

  shift(): T | undefined {
    const first = this.head;
    if (first === undefined) return undefined;
    this.nodes.delete(first.key);
    this.head = first.next;
    if (this.head !== undefined) {
      this.head.prev = undefined;
    } else {
      this.tail = undefined;
    }
    first.prev = undefined;
    first.next = undefined;
    return first.key;
  }

  clear(): void {
    this.nodes.clear();
    this.head = undefined;
    this.tail = undefined;
  }

  /**
   * Cursor-safe traversal: captures `next = node.next` before yielding so callers
   * (such as `sweep()`) can delete the current key during iteration in O(1).
   */
  *[Symbol.iterator](): IterableIterator<T> {
    let node = this.head;
    while (node !== undefined) {
      const next = node.next;
      yield node.key;
      node = next;
    }
  }

  /** @internal Linked-list pointer integrity check for unit/oracle tests. */
  verifyIntegrity(label: string, errors: string[]): void {
    if (this.nodes.size === 0) {
      if (this.head !== undefined || this.tail !== undefined || this.peekFirst() !== undefined) {
        errors.push(`${label}: empty FifoSet has non-undefined head/tail`);
      }
      return;
    }
    if (this.head === undefined || this.tail === undefined) {
      errors.push(`${label}: non-empty FifoSet missing head or tail`);
      return;
    }
    if (this.peekFirst() !== this.head.key) {
      errors.push(`${label}: peekFirst() does not match head.key`);
    }
    if (this.head.prev !== undefined) {
      errors.push(`${label}: head.prev is not undefined`);
    }
    if (this.tail.next !== undefined) {
      errors.push(`${label}: tail.next is not undefined`);
    }
    let count = 0;
    let prev: FifoNode<T> | undefined;
    let cur: FifoNode<T> | undefined = this.head;
    while (cur !== undefined) {
      count++;
      if (count > this.nodes.size) {
        errors.push(`${label}: cycle detected in linked list`);
        return;
      }
      if (cur.prev !== prev) {
        errors.push(`${label}: broken prev link at node ${String(cur.key)}`);
      }
      if (this.nodes.get(cur.key) !== cur) {
        errors.push(`${label}: node ${String(cur.key)} missing or mismatched in map`);
      }
      prev = cur;
      cur = cur.next;
    }
    if (prev !== this.tail) {
      errors.push(`${label}: forward traversal did not end at tail`);
    }
    if (count !== this.nodes.size) {
      errors.push(`${label}: linked list length (${count}) !== map size (${this.nodes.size})`);
    }
  }
}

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

interface SessionBucket {
  /** All bound task ids for this session (insertion order = creation order). */
  all: Set<string>;
  /** Terminal & delivered task ids for this session (released first at the cap, in collection order). */
  terminalDelivered: FifoSet<string>;
  /** Terminal & undelivered task ids for this session (released second at the cap, in terminal transition order). */
  terminalOther: FifoSet<string>;
}

const bindings = new Map<string, Binding>();
/** Tracked sessions → their bound task id indexes. */
const bySession = new Map<string, SessionBucket>();
/** Force-evicted task ids in FIFO eviction order (size === count of evicted bindings). */
const evictedOrder = new FifoSet<string>();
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
  if (binding.evicted) evictedOrder.delete(taskId);
  const bucket = bySession.get(binding.sessionId);
  if (bucket) {
    bucket.all.delete(taskId);
    if (binding.terminal) {
      if (binding.delivered) {
        bucket.terminalDelivered.delete(taskId);
      } else {
        bucket.terminalOther.delete(taskId);
      }
    }
    if (bucket.all.size === 0) bySession.delete(binding.sessionId);
  }
}

function isExpired(binding: Binding, now: number): boolean {
  return binding.evicted && now >= binding.expiresAt;
}

/**
 * Drop expired bindings; a full pass over evicted bindings at most once per {@link SWEEP_INTERVAL_MS}.
 * `FifoSet[Symbol.iterator]` captures `node.next` before yielding, so `removeBinding` during traversal is safe and O(1).
 */
function sweep(now: number): void {
  if (now - lastSweep < SWEEP_INTERVAL_MS) return;
  lastSweep = now;
  for (const taskId of evictedOrder) {
    const binding = bindings.get(taskId);
    if (binding && isExpired(binding, now)) removeBinding(taskId);
  }
}

/**
 * Release terminal bindings of `bucket` until the session is below its cap: collected ones
 * first (in collection order), then other terminal ones (in terminal transition order).
 * Live bindings are never released.
 */
function releaseTerminal(bucket: SessionBucket, max: number): void {
  while (bucket.all.size >= max) {
    const taskId = bucket.terminalDelivered.shift() ?? bucket.terminalOther.shift();
    if (taskId === undefined) return;
    removeBinding(taskId);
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
  let bucket = bySession.get(sessionId);
  if (bucket && bucket.all.size >= max) {
    releaseTerminal(bucket, max);
    if (bucket.all.size >= max) {
      const unknownBindings = new Map<string, Binding>();
      for (const id of bucket.all) {
        const binding = bindings.get(id);
        if (binding?.created === true && !binding.terminal) {
          unknownBindings.set(id, binding);
        }
      }
      try {
        const live = await liveAmong([...unknownBindings.keys()]);
        for (const [id, captured] of unknownBindings) {
          if (!live.has(id) && bindings.get(id) === captured) {
            markTaskTerminal(id);
          }
        }
      } catch {
        /* fail closed: nothing reclaimed */
      }
      bucket = bySession.get(sessionId);
      if (bucket) releaseTerminal(bucket, max);
    }
  }
  // No await between this check and the insert: concurrent creations cannot overshoot.
  bucket = bySession.get(sessionId);
  if (bucket && bucket.all.size >= max) return false;
  if (bindings.has(taskId)) {
    removeBinding(taskId);
    bucket = bySession.get(sessionId);
  }
  if (!bucket) {
    bucket = {
      all: new Set(),
      terminalDelivered: new FifoSet(),
      terminalOther: new FifoSet(),
    };
    bySession.set(sessionId, bucket);
  }
  bucket.all.add(taskId);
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
  if (!binding || binding.terminal) return;
  binding.terminal = true;
  bySession.get(binding.sessionId)?.terminalOther.add(taskId);
}

/** The creating session collected the task's outcome: released first at the cap. */
export function markTaskDelivered(taskId: string): void {
  const binding = bindings.get(taskId);
  if (!binding || !binding.terminal || binding.delivered) return;
  binding.delivered = true;
  const bucket = bySession.get(binding.sessionId);
  if (bucket) {
    bucket.terminalOther.delete(taskId);
    bucket.terminalDelivered.add(taskId);
  }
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
  const bucket = bySession.get(sessionId);
  if (!bucket) return;
  for (const taskId of bucket.all) {
    const binding = bindings.get(taskId);
    if (binding && !binding.evicted) removeBinding(taskId);
  }
}

/**
 * Forced eviction: keep the session's tasks hidden from every other session until they
 * expire, `retentionMs` after now (default {@link DEFAULT_TASK_SESSION_BINDING_TTL_MS}).
 * Retained bindings are capped process-wide (earliest evicted released first).
 */
export function abandonSessionBindings(sessionId: string, retentionMs?: number): void {
  const bucket = bySession.get(sessionId);
  if (!bucket) return;
  const now = Date.now();
  sweep(now);
  const expiresAt = now + (retentionMs ?? ttlMs);
  for (const taskId of bucket.all) {
    const binding = bindings.get(taskId);
    if (!binding || binding.evicted) continue;
    binding.evicted = true;
    binding.expiresAt = expiresAt;
    evictedOrder.add(taskId);
  }
  while (evictedOrder.size > maxEvicted) {
    const oldest = evictedOrder.shift();
    if (oldest === undefined) break;
    removeBinding(oldest);
  }
}

/** @internal Snapshot for lifecycle/leak tests. */
export function getTaskSessionBindingStats(): { boundTasks: number; trackedSessions: number } {
  return { boundTasks: bindings.size, trackedSessions: bySession.size };
}

/** @internal Index-consistency snapshot for unit/oracle tests. */
export function checkTaskSessionBindingInvariantsForTests(): {
  ok: boolean;
  errors: string[];
  evictedCount: number;
  terminalDeliveredCount: number;
  terminalOtherCount: number;
} {
  const errors: string[] = [];
  let expectedEvicted = 0;
  let totalSessionEntries = 0;
  let terminalDeliveredCount = 0;
  let terminalOtherCount = 0;

  for (const [taskId, binding] of bindings) {
    if (binding.evicted) {
      expectedEvicted++;
      if (!evictedOrder.has(taskId))
        errors.push(`evicted binding ${taskId} missing from evictedOrder`);
    } else if (evictedOrder.has(taskId)) {
      errors.push(`non-evicted binding ${taskId} present in evictedOrder`);
    }
    const bucket = bySession.get(binding.sessionId);
    if (!bucket || !bucket.all.has(taskId)) {
      errors.push(`binding ${taskId} missing from bySession[${binding.sessionId}].all`);
      continue;
    }
    if (binding.terminal && binding.delivered) {
      if (!bucket.terminalDelivered.has(taskId)) {
        errors.push(`delivered binding ${taskId} missing from terminalDelivered`);
      }
      if (bucket.terminalOther.has(taskId)) {
        errors.push(`delivered binding ${taskId} still present in terminalOther`);
      }
    } else if (binding.terminal) {
      if (!bucket.terminalOther.has(taskId)) {
        errors.push(`terminal binding ${taskId} missing from terminalOther`);
      }
      if (bucket.terminalDelivered.has(taskId)) {
        errors.push(`undelivered binding ${taskId} present in terminalDelivered`);
      }
    } else {
      if (binding.delivered) {
        errors.push(`non-terminal binding ${taskId} marked delivered`);
      }
      if (bucket.terminalDelivered.has(taskId) || bucket.terminalOther.has(taskId)) {
        errors.push(`non-terminal binding ${taskId} present in terminal index`);
      }
    }
  }

  evictedOrder.verifyIntegrity('evictedOrder', errors);
  if (evictedOrder.size !== expectedEvicted) {
    errors.push(
      `evictedOrder.size (${evictedOrder.size}) !== expectedEvicted (${expectedEvicted})`,
    );
  }
  for (const taskId of evictedOrder) {
    const binding = bindings.get(taskId);
    if (!binding || !binding.evicted) {
      errors.push(`dangling evictedOrder entry ${taskId}`);
    }
  }

  for (const [sessionId, bucket] of bySession) {
    bucket.terminalDelivered.verifyIntegrity(`bySession[${sessionId}].terminalDelivered`, errors);
    bucket.terminalOther.verifyIntegrity(`bySession[${sessionId}].terminalOther`, errors);
    if (bucket.all.size === 0) {
      errors.push(`empty SessionBucket retained for session ${sessionId}`);
    }
    totalSessionEntries += bucket.all.size;
    terminalDeliveredCount += bucket.terminalDelivered.size;
    terminalOtherCount += bucket.terminalOther.size;
    for (const taskId of bucket.all) {
      const binding = bindings.get(taskId);
      if (!binding || binding.sessionId !== sessionId) {
        errors.push(`dangling bucket.all entry ${taskId} in session ${sessionId}`);
      }
    }
    for (const taskId of bucket.terminalDelivered) {
      if (!bucket.all.has(taskId)) {
        errors.push(`dangling terminalDelivered entry ${taskId} in session ${sessionId}`);
      }
    }
    for (const taskId of bucket.terminalOther) {
      if (!bucket.all.has(taskId)) {
        errors.push(`dangling terminalOther entry ${taskId} in session ${sessionId}`);
      }
    }
  }

  if (totalSessionEntries !== bindings.size) {
    errors.push(
      `totalSessionEntries (${totalSessionEntries}) !== bindings.size (${bindings.size})`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    evictedCount: evictedOrder.size,
    terminalDeliveredCount,
    terminalOtherCount,
  };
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
    evictedOrder.clear();
    lastSweep = 0;
  }
}
