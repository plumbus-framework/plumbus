# MCP Tasks and Jobs

Plumbus exposes `kind: 'job'` capabilities to AI agents using the MCP Tasks model: the client opts into task mode by carrying `taskMetadata` in the `tools/call` request, the server responds with a task handle instead of an inline result, and the client polls `tasks/get` (or consumes `notifications/tasks/status`) until completion.

**Opting in is the client's choice.** A `tools/call` for a `kind: 'job'` capability that **omits** `_meta.taskMetadata` runs through the inline `tools/call` path exactly like an `action` or `query` — the handler executes synchronously and the result returns inline. This matters because not every MCP client implements the tasks capability; older clients can still invoke job tools, they just block until the handler returns (and may time out under `requestTimeoutMs` for long jobs). Recommend `taskMetadata` for any client that supports it.

There is no separate `tasks/call` method — task mode is always `tools/call` with `_meta: { taskMetadata: {} }`. The object can be empty; no fields are required.

```ts
await client.callTool({
  name: 'reports.generateReport',
  arguments: { scope: 'q1' },
  _meta: { taskMetadata: {}, progressToken: 'report-1' },
});
```

See the [MCP Tasks specification](https://modelcontextprotocol.io/specification/tasks).

## Sequence

With `jobQueue` configured, execution moves to the worker after dispatch:

```
client                          server                          worker
  │  tools/call (_meta.taskMetadata)
  ├──────────────────────────────▶
  │                              │  createTask → mcp_task row
  │                              ├──▶ dispatchQueuedJob → jobs queue
  │  CreateTaskResult { taskId } │
  ◀──────────────────────────────┤
  │                              │              ◀── dequeue + executeCapability
```

Without `jobQueue`, the server executes in-process:

```
client                          server                          worker
  │  tools/call (_meta.taskMetadata)
  ├──────────────────────────────▶
  │                              │  createTask → mcp_task row
  │                              ├──▶ executeCapability (background)
  │  CreateTaskResult { taskId } │
  ◀──────────────────────────────┤
  │                              │              ◀── ctx.progress.report
  │  notifications/progress      │
  ◀──────────────────────────────┤
  │  tasks/get { taskId }        │
  ├──────────────────────────────▶
  │  Task { status: 'working' }  │
  ◀──────────────────────────────┤
  │                              │              ◀── handler returns
  │                              │  markStatus('completed')
  │  notifications/tasks/status  │
  ◀──────────────────────────────┤
  │  tasks/result { taskId }     │
  ├──────────────────────────────▶
  │  { ...handler output }       │
  ◀──────────────────────────────┤
```

`tasks/result` returns the handler's output object **directly** at the JSON-RPC result root (for example `{ url: '...' }`), not wrapped in a `payload` field. The diagram's last line is shorthand for that object.

Clients can poll `tasks/get` until `status` is terminal, or register `client.setNotificationHandler` for `notifications/tasks/status` (and `notifications/progress` when a `progressToken` was sent on the original `tools/call`).

## Shared Jobs Queue

When `jobQueue` is set on `McpServerConfig`, MCP task dispatch for `kind: 'job'` capabilities uses the same path as HTTP job routes — `dispatchQueuedJob` creates a `job_executions` row and publishes to the shared jobs queue. A worker process must be running to dequeue and execute.

```typescript
import { createMcpServer } from '@plumbus/mcp';
import { resolveRuntimeQueues } from '@plumbus/core';

const queues = await resolveRuntimeQueues(config);

const server = createMcpServer({
  registry,
  db,
  authAdapter,
  createDependencies,
  jobQueue: queues.jobs,
});
```

| `jobQueue` | Behavior |
|------------|----------|
| Set | Async dispatch — worker dequeues, updates `job_executions`, syncs `mcp_task` row on completion |
| Omitted | In-process execution (backward compatible for dev and colocated `plumbus start`) |

Colocated `plumbus start` / `plumbus dev` wire `jobQueue` for **HTTP** whenever job capabilities exist (in-memory or Redis). `plumbus mcp serve` passes `jobQueue` only when Redis is configured (`queues.isDurable`); otherwise MCP jobs run in-process. Split deployments (`PLUMBUS_RUNTIME_ROLE=api` + `plumbus worker`) require Redis and a running worker for async MCP jobs.

When jobs run in a worker process, `@plumbus/mcp`'s `createMcpJobCompletionSync` updates the `mcp_task` row on completion — install `@plumbus/mcp` in worker images that serve MCP jobs.

## Wiring

Apps that expose `kind: 'job'` capabilities via MCP must register `mcpTaskEntity` in their entity list:

```ts
import { mcpTaskEntity } from '@plumbus/mcp';

export const entities = [
  // ... your own entities ...
  mcpTaskEntity,
];
```

Then define the job capability normally:

```ts
import { defineCapability } from '@plumbus/core';
import { z } from '@plumbus/core/zod';

export const generateReport = defineCapability({
  name: 'generateReport',
  kind: 'job',
  domain: 'reports',
  description: 'Generate a PDF report (slow)',
  input: z.object({ scope: z.string() }),
  output: z.object({ url: z.string() }),
  access: { roles: ['user'], tenantScoped: true },
  effects: { data: [], events: [], external: ['storage'], ai: false },
  exposeAs: ['mcp'],
  mcp: { description: 'Generate a report; returns a download URL.' },
  async handler(ctx, input) {
    ctx.progress?.report({ progress: 0, total: 100, message: 'Starting' });
    // ... do work, calling ctx.progress.report({...}) periodically ...
    return { url: '...' };
  },
});
```

## `ctx.progress.report`

Inside a `kind: 'job'` handler called via MCP with task metadata on the **in-process** path, `ctx.progress` is set. Calling `ctx.progress.report({ progress, total?, message? })`:

1. Persists the latest progress on the `mcp_task` row.
2. Emits `notifications/progress` to the MCP client with the original `progressToken` (when provided).

On the **queued-worker** path (`jobQueue`/Redis + `plumbus worker`), `ctx.progress` is **undefined** in the handler and no MCP notifications are emitted. Clients must poll `tasks/get` (and `tasks/result`) to observe progress and completion.

When the handler is invoked through HTTP (the existing 202 + jobId path) or via direct `runCapability` in tests, `ctx.progress` is also `undefined`. Always use optional chaining: `ctx.progress?.report({...})`.

If the client does **not** send `_meta.progressToken` on the original `tools/call`, `notifications/progress` is not emitted — progress is still persisted on the `mcp_task` row, but the client must poll `tasks/get` to observe it.

## Cancellation

`tasks/cancel` sets the task `status='cancelled'` and aborts the running handler via `ctx.signal`. Handlers that honor cancellation check `ctx.signal?.aborted` between work units and return early. The runtime discards the final return value of a cancelled handler.

## Idempotency keys

A `kind: 'job'` capability may declare an `idempotency` policy. On the **inline** path (no `taskMetadata`) the key is honored like for any action: a retry with the same key returns the stored result. On the **task** path (`_meta.taskMetadata`) the server strips the `idempotencyKey` argument, refuses calls without a key when `mode: 'required'`, and creates the task once per key: the first call claims the key and creates (and queues or starts) the task; a retry with the same key and input gets that same task back, with its current status, instead of a new one. The answer has the same shape as the first one (a `task` result in process, tool content with `jobQueue`). The same key with other input fails with `idempotency_conflict`, and a key another request still holds fails with `conflict` (`reason: 'idempotency_in_progress'`, retryable). A task that could not be created or queued releases its key, so a retry starts it. Task keys are stored under `<canonical name>#mcp-task`, apart from the inline path's results, because what they store is the task, not the capability's output. A task stays visible only to the session binding it was created with, so a retry from another session gets the task id back but may not be able to read it with `tasks/get`. See [Idempotency](../core-concepts/idempotency.md#limitations).

## Persistence and TTL

Task rows live in the `mcp_task` table. `ttlMs` is reserved for future cleanup; v1 keeps tasks indefinitely. Apps that need cleanup can run a periodic job that deletes `mcp_task` rows older than N days.

## See also

- [Overview](./overview.md) — feature matrix
- [Expose a capability](./expose-a-capability.md) — including `kind: 'job'` examples
- [Agent authentication](./agent-authentication.md) — task ownership scoping

Task-mode calls validate capability input and access before creating task rows or enqueueing jobs. Workers now create dependencies for each completion and pass the original dependency-object form to `createMcpJobCompletionSync`, binding repositories to the job's tenant while remaining compatible with earlier MCP releases; changing `ctx.auth` alone cannot rebind a repository. Tenantless completions use a worker-only bypass with an exact task-tenant check. Task reads/lists/cancellation require an authenticated owner and an exact tenant match, including the tenantless namespace.

## Ownership

`tasks/get`, `tasks/result`, `tasks/cancel` and `tasks/list` require the authenticated owner (user id) and an exact tenant match. Since `@plumbus/mcp` 0.7.1, a task created in a stateful HTTP session (`registerMcpOnFastify(..., { stateless: false })`) is also bound to that session: another session — even one of the same user and tenant — sees it as `task.not_found` and does not list it. Tasks created over stdio, in-memory, or stateless HTTP have no session and keep the user + tenant check. `tasks/list` in a session returns the session's own tasks plus the principal's unbound tasks (exactly the rows `tasks/get` would return), up to 100.

### Session binding (default: in process memory, optional index migration)

The binding is held in server memory; the `McpTask` columns are unchanged, so existing deployments keep working without migrating. To activate the new `['userId', 'status']` composite index on `mcpTaskEntity` (which speeds up live-task checks), generate and apply a migration (`plumbus migrate generate`, then `plumbus migrate apply`). On large production tables, consider creating the index `CONCURRENTLY` outside a transaction because plain `CREATE INDEX` takes a `SHARE` lock that blocks concurrent writes while the index builds. Sessions are per process too, so multi-instance deployments already need session affinity; a replica that did not create the task does not know the binding and applies the user + tenant check.

- **Clean session end** — client `DELETE`, `sessionIdleTimeoutMs` expiry, or app shutdown: the session's bindings are released and its tasks fall back to the user + tenant check, so a reconnecting client can still collect results.
- **Eviction caused by another principal** (the server was at `maxSessions` and another user or tenant's `initialize` evicted this idle session): released like a clean end — that principal never had access, and the owner can reconnect and collect results (as in 0.7.3).
- **Forced eviction by a sibling** (the `initialize` came from the same user + tenant): the tasks stay hidden from every other session — including the sibling that caused the eviction — for `evictedTaskRetentionMs` (option on `registerMcpOnFastify` / `startHttpServer`, default 24 hours), then fall back to the user + tenant check. `evictedTaskRetentionMs: 0` releases them at once (the 0.7.3 behaviour). Bindings retained for evicted sessions are capped at 100,000 per process (earliest evicted released first).
- **Bounded per session.** A session holds at most 1,000 bindings by default (`MAX_LIVE_TASKS_PER_SESSION`); set `McpServerConfig.maxLiveTasksPerSession` (a positive integer, or `Infinity`) to raise it when one session legitimately keeps more long-running tasks open (each costs a small in-memory binding). At the cap, bindings of finished tasks are released first — those whose outcome the session already collected (`tasks/result`, or `tasks/get` of a failed/cancelled task) in collection order, then other finished tasks in the order the server learned they finished — so those tasks fall back to the user + tenant check. In-process tasks are known finished at their terminal transition; queued tasks finish in a worker, so at the cap **every** unfinished queued binding is re-read by id (100 per query). A running task's binding is never released: if every bound task is running, the new `tools/call` fails with JSON-RPC `InvalidRequest` `task.session_capacity: ...` (a failed read also refuses).

### Durable session binding (opt-in)

Set `durableTaskSessionBinding: true` on `McpServerConfig` to store the binding on the row, so it holds on every replica and across restarts:

1. Register `mcpTaskEntityWithSessionBinding` **instead of** `mcpTaskEntity` (same `McpTask` name, plus a nullable `sessionBinding` column and composite indexes on `['userId', 'status']` and `['userId', 'sessionBinding']`).
2. Generate and apply the migration (`plumbus migrate generate`, then `plumbus migrate apply`) — it adds the nullable `sessionBinding` column and the composite indexes (on large production tables, prefer `CREATE INDEX CONCURRENTLY` to avoid blocking concurrent writes).
3. Pass `durableTaskSessionBinding: true` in the MCP config.

The column holds `sha256:<hex>` of the creating `mcp-session-id` (a hash, so a reader of the table cannot use it as a session id). Rows without a value (older rows, no session, released) keep the user + tenant check. A clean session end clears the column on that session's rows (best effort; on failure they stay bound); an eviction caused by another principal, or by a sibling with `evictedTaskRetentionMs: 0`, clears it the same way; after a forced eviction by a sibling they stay bound (unreachable from other sessions; `evictedTaskRetentionMs` applies to the in-memory binding only). Enabling the flag without the migration makes task creation in stateful sessions fail with a database error.
