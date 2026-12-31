# Workers and Queues

Plumbus runs background work — event dispatch, flow execution, scheduled flows, and async job capabilities — through a **worker pool** backed by three logical queues: `events`, `flows`, and `jobs`. The API process and worker pool can run **colocated** (default) or **split** across processes for horizontal scaling.

## Runtime Modes

| Mode | How to run | Queues | Use case |
|------|------------|--------|----------|
| **In-memory colocated** (default dev) | `plumbus dev` | In-memory, API + workers in one process | Local development, single-instance tests |
| **Redis colocated** | `plumbus start` with Redis configured | Redis-backed, API + workers in one process | Small production, single replica |
| **Split API + worker** | `PLUMBUS_RUNTIME_ROLE=api` + `plumbus worker` | Shared Redis (required for multi-replica) | Production with scaled API and worker replicas |

```
┌─────────────────────────────────────────────────────────────────┐
│  Colocated (default: plumbus dev / plumbus start, role=all)     │
│                                                                 │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │  Single process                                           │  │
│  │  ┌─────────────┐    ┌──────────────────────────────────┐  │  │
│  │  │ Fastify API │    │ Worker pool                       │  │  │
│  │  │ /health     │    │  outbox dispatcher                │  │  │
│  │  │ /ready      │    │  event consumers                  │  │  │
│  │  │ /api/*      │    │  flow step consumer               │  │  │
│  │  │ /api/jobs/* │    │  flow scheduler (cron)            │  │  │
│  │  └─────────────┘    │  job consumers                    │  │  │
│  │                     └──────────────────────────────────┘  │  │
│  └──────────────────────────────────────────────────────────┘  │
│         │                              │                        │
│         └──────────────┬───────────────┘                        │
│                        ▼                                        │
│              ┌──────────────────┐                               │
│              │ PostgreSQL       │                               │
│              │ (outbox, jobs,   │                               │
│              │  flow state)     │                               │
│              └────────┬─────────┘                               │
│                       │                                         │
│              ┌────────▼─────────┐                               │
│              │ Redis (optional) │  ← in-memory if not configured │
│              │ events/flows/jobs│                               │
│              └──────────────────┘                               │
└─────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────┐
│  Split (PLUMBUS_RUNTIME_ROLE=api + plumbus worker)              │
│                                                                 │
│  ┌─────────────────┐         ┌─────────────────────────────┐   │
│  │ API replicas    │         │ Worker replicas              │   │
│  │ plumbus start   │         │ plumbus worker start         │   │
│  │ role=api        │         │ /health /ready /metrics      │   │
│  │ /health /ready  │         │ (no public API routes)       │   │
│  └────────┬────────┘         └──────────────┬──────────────┘   │
│           │                                  │                  │
│           └──────────────┬───────────────────┘                  │
│                          ▼                                      │
│                 ┌─────────────────┐                               │
│                 │ Redis (required)│                               │
│                 │ shared queues   │                               │
│                 └─────────────────┘                               │
└─────────────────────────────────────────────────────────────────┘
```

### In-memory colocated (default)

- `plumbus dev` always uses **in-memory** queues (`preferInMemory: true`), even when Redis env vars are set. This keeps local development self-contained.
- `plumbus start` without Redis configuration uses in-memory queues. A startup warning is emitted in production/staging because in-memory queues are **single-instance only**.

### Redis colocated

Configure Redis and the runtime selects a durable backend automatically:

```bash
QUEUE_URL=redis://redis:6379
# or
REDIS_URL=redis://redis:6379
# or
QUEUE_HOST=redis
QUEUE_PORT=6379
```

Force the backend explicitly:

```bash
QUEUE_BACKEND=redis   # select Redis (startup fails if unavailable)
QUEUE_BACKEND=memory  # always in-memory
```

Three Redis list prefixes are created from `queue.prefix` (default `plumbus:{environment}`):

- `{prefix}:events`
- `{prefix}:flows`
- `{prefix}:jobs`

### Split API + worker

For horizontal scaling, run API and worker processes separately:

```bash
# Terminal 1 — API only (no worker pool)
PLUMBUS_RUNTIME_ROLE=api npx plumbus start --port $PLUMBUS_START_PORT

# Terminal 2 — workers only (no HTTP API)
npx plumbus worker start --health-port $PLUMBUS_WORKER_HEALTH_PORT
```

**Redis is required** when multiple API or worker replicas share work. Without Redis, each process has its own in-memory queue and jobs/events will not drain correctly across replicas.

## `PLUMBUS_RUNTIME_ROLE`

Controls which subsystems start in the current process. Valid values: `all`, `api`, `worker`.

| Value | HTTP API | Worker pool | Default when |
|-------|----------|-------------|--------------|
| `all` | Yes | Yes | `plumbus dev`, `plumbus start` (no env override) |
| `api` | Yes | No | Set explicitly for API-only replicas |
| `worker` | No | Yes | `plumbus worker` (implicit) |

```bash
PLUMBUS_RUNTIME_ROLE=api    # API-only process
PLUMBUS_RUNTIME_ROLE=worker # Worker-only process
PLUMBUS_RUNTIME_ROLE=all    # Colocated (backward compatible default)
```

When `PLUMBUS_RUNTIME_ROLE=api`, job capabilities enqueue to the shared jobs queue but **do not execute** until a worker process is running. The API process still receives `jobQueue` wiring when job capabilities exist so HTTP and MCP can publish. The same applies to outbox events and flow steps.

## What Starts the Worker Pool

The worker pool starts when **both** conditions are true:

1. Runtime role allows workers (`all` or `worker`, not `api`).
2. `needsWorkerPool()` detects background work:

| Signal | Triggers worker pool |
|--------|---------------------|
| Any `defineEvent()` in `app/events/` | Yes (outbox dispatcher) |
| Flow with `trigger.event` or `schedule` | Yes |
| `kind: 'eventHandler'` capability | Yes |
| `kind: 'job'` capability | Yes |

If none of the above exist, the worker pool is skipped (API-only apps pay no background cost).

## Queue Topology

```
Capability handler
    │
    ├── ctx.events.emit() ──▶ event_outbox (PostgreSQL, same transaction)
    │                              │
    │                              ▼
    │                     Outbox dispatcher
    │                              │
    │                              ▼
    │                     events queue ──▶ eventHandler consumers
    │                              │       flow triggers
    │                              │       manual ConsumerRegistry handlers
    │
    ├── POST job capability ──▶ job_executions row
    │                              │
    │                              ▼
    │                     jobs queue ──▶ job handler execution
    │
    └── flow trigger/schedule ──▶ flow_executions row
                                       │
                                       ▼
                              flows queue ──▶ step consumer
```

**Flow step auth:** `flow_executions.auth_snapshot_json` stores the caller's `AuthContext` at start time. Step execution restores roles/scopes from that snapshot — not from the worker's `system` auth — so user-triggered flows enforce the same access policies as the original HTTP or API caller.

All three queues share the same `EventQueue` abstraction (`createInMemoryQueue` or `createRedisQueue`), including optional batched `publishMany(envelopes)` support (with `RedisQueue` pushing in FIFO-preserving 500-envelope `LPUSH` chunks and reporting the confirmed and attempted prefix counts via `QueueBatchPublishError` when a batch stops partway). Redis queues use atomic Lua rewrap on dequeue (single-item `claim` or batched `claimBatch` when `concurrency > 1`), drain up to `maxBatchPerTick` messages per poll tick and immediately schedule follow-up drains while full batches remain (yielding to the timer phase every 10 drains), and perform a single shared client quit on shutdown. Per-poller delivery concurrency (`queue.concurrency`) defaults to `1` and matched consumers for an envelope run sequentially so transactional event handlers never starve the PostgreSQL connection pool; when opting into `concurrency > 1`, set `database.poolEnforce: true` and size `database.poolSize` to at least 2× `concurrency` (transactional handlers hold one connection while outer audit/emit writes borrow a second). Concurrent duplicate deliveries for the same `(eventId, consumerId)` are serialized so consumer idempotency runs once. Legacy processing entries without `dequeuedAt` are requeued on recovery. A configurable visibility timeout (`queue.visibilityTimeoutSec`, default 30 seconds) handles poison-message recovery. While a delivery is being handled, the worker renews its lease on a timer of `visibilityTimeoutSec / 3`, clamped to Node's maximum timer delay (~24.8 days); very large "never reclaim" visibility timeouts (for example, when extra pollers in a multi-worker deployment are given decade-long visibility timeouts so only one reclaims stale messages) therefore renew at most once per ~24.8 days instead of overflowing the timer and firing every millisecond.

**Host-relayed `event_outbox` (core 0.9.0-beta.15):** `workers.eventOutboxPump: 'none'` (`PLUMBUS_EVENT_OUTBOX_PUMP`), or an `app/server.ts` export `pumpEventOutbox` deciding per plane, keeps the dispatcher off `event_outbox`; it still publishes `dispatch_outbox` (flow dispatch hints), and visits no plane it has nothing to pump on. `pool.wakeOutbox(tenantRef?)` brings a plane backed off as idle back on the next poll.

**One at a time without Redis:** the in-memory queue starts a handler as soon as its event is published, so the dispatcher and pending-job recovery publish to it one item at a time, with the database updates of each item in between. A whole batch would start all its handlers at once, with more transactions than the pool has connections. The same holds for events on a custom queue without `publishMany`; a custom in-process queue that has it should set `durable: false`.

**Outbox claims, batching, and fenced updates:** with a durable queue, the dispatcher claims pending and due retry rows in one atomic `FOR UPDATE SKIP LOCKED` CTE (`status = 'processing'`, `dispatched_at = claimTimestamp`), writes `event.dispatch.attempt` audits as a batch before publishing, and publishes multi-row batches via `queue.publishMany` when available. Every finalization update (`dispatched`, `retry`, `dead_lettered`, and releasing unattempted rows to `pending`) is fenced by `status = 'processing' AND dispatched_at = claimTimestamp` so a slow dispatcher whose claim expired can never overwrite a newer dispatcher's row. Dead-letter transitions and `event_dead_letter` inserts run inside one database transaction, inserting dead-letter rows only for IDs whose fenced update matched. Success, retry, and dead-letter updates are isolated so a failure in one never blocks the others or drops terminal audit writes. On partial `publishMany` failures, confirmed leading chunks are finalized without replay. After an ambiguous timeout/connection failure, only the rows of the chunk that failed move to retry with backoff (or to dead-letter on their last attempt); rows in later chunks were never sent, so they return to `pending` with their retry count unchanged. Non-ambiguous rejections fall back to per-row publishing for every unconfirmed row. Shutdown and the lease deadline (75% of `claimTimeoutMs`) are checked before the batch, between `publishMany` chunks, and before each per-row publish; once either is reached, nothing more is sent, the confirmed rows are finalized, and the unattempted rows return to `pending`. The `dispatched` update is tried up to three times. If all three fail, the rows are not republished right away: they stay `processing` until stale-claim recovery returns them to `pending`, and are then published again. Stale-claim recovery (`claimTimeoutMs`, default 5 minutes) is throttled to at most once per `max(1000ms, claimTimeoutMs / 4)`, and `plumbus_outbox_pending` counts actual `pending` + `retry` rows on a throttled interval so waiting retries during broker outages are accurately reported. Immediate back-to-back backlog draining while batches are full is enabled only on durable queues (`queuesDurable: true` / `drainWhileFull: true`); non-durable in-memory queues remain paced by `pollIntervalMs`. Consumer idempotency absorbs duplicates if an earlier publish had gone through.

**Tenant planes:** under a `dataPlaneResolver` each poll lists the tenants (`listTenantRefs`) and visits them one at a time — it takes a tenant's plane under a lease, drains that plane's `event_outbox` and `dispatch_outbox`, and gives the plane back before taking the next — so a fleet larger than the resolver's `cacheSize` is pumped without closing a plane before it is used. A tenant that fails to resolve is logged and skipped. The poll interval is `workers.outboxPollIntervalMs` (default 1000 ms); `workers.outboxIdleBackoffMaxMs` backs off planes whose outbox was empty. See [Tenant data planes](../sdk-reference/tenant-data-planes.md#what-polling-every-tenant-costs-and-how-to-tune-it).

The flow step queue consumer calls `claimExecution(executionId)` before `runNext` to prevent double execution alongside the DB poll loop.

**Delayed flow steps:** when a flow enters a delay wait with a durable Redis backend, the engine schedules wake in sorted set `{prefix}:flows:delayed` (score = `wakeAt` epoch ms). A promoter polls due entries and drains up to 5,000 wakes per tick across 100 consecutive batches of 50. When paired with the matching Redis `flows` queue (`createRedisQueue` on the same client and prefix), each batch promotes atomically in a single Redis Lua round-trip (`ZRANGEBYSCORE` + `ZREM` + `LPUSH`); custom or non-matching queues fall back to per-item `flowsQueue.publish()` removing an entry only while it is still due and restoring it on publish failure only if it is absent. With a client that has `eval` (the built-in one does) both are atomic Lua scripts, so concurrent reschedules are never removed or overwritten. A custom `RedisClient` without `eval` gets a weaker, best-effort guarantee: removal is `ZSCORE` then `ZREM`, and restoration is `ZADD NX`, or `ZSCORE` then plain `ZADD` when the client rejects `NX`. A reschedule landing between those two commands can be lost from Redis; `wake_at` in the database is unaffected, so the DB poll loop wakes the flow when it is due. A failed poll (Redis unreachable) logs `Delayed flow wake promotion failed; retrying next tick` with the error message and tries again on the next tick. In-memory deployments rely on the DB poll loop (`wake_at <= now`) as fallback. `ctx.flows.wake(executionId)` (core 0.9.0-beta.3+) moves a sleeping execution's `wake_at` to now; an engine with the Redis schedule also re-scores the sorted-set entry at now and publishes a flow-step wake. A wake from an API process, whose engine has neither, is claimed by the next DB poll (the flow poll interval, 30 s or more with durable queues). See [Waking a delayed flow](../core-concepts/flows.md#waking-a-delayed-flow).

## Capability Auto-Registration

At worker startup, Plumbus auto-wires queue consumers from capability contracts:

### `eventHandler` with `trigger.event`

```typescript
defineCapability({
  name: "onOrderPlaced",
  kind: "eventHandler",
  trigger: { event: "order.placed" },
  input: orderPlaced.payload, // optional — validates envelope payload
  access: { serviceAccounts: ["event-worker"] },
  handler: async (ctx, input) => { /* ... */ },
});
```

When `trigger.event` is set, the framework registers a consumer keyed by the capability name. Manual `ConsumerRegistry` registrations with the same id take precedence (auto-registration is skipped).

**Tenant binding (fail closed):** at dequeue, the worker loads the matching `event_outbox` row and uses its `tenant_id` as the authoritative tenant for the handler's service-account auth context. Envelope/queue tenant mismatches against the outbox row are rejected. Messages without a matching outbox row are **rejected** — Redis is a trust boundary and must not be treated as authoritative for tenant identity. Trusted ops replay (`plumbus events replay`, `plumbus events dead-letter retry`) sets actor `outbox-replay` or `ops-retry` and carries tenant from the outbox row or dead-letter metadata.

`plumbus verify` warns when an `eventHandler` lacks `trigger.event` (`worker.event-handler-missing-trigger`). Handlers with data/event write effects get an idempotency advisory (`worker.event-handler-side-effects`). When handler `input` and event `payload` schemas diverge, `worker.event-handler-payload-compatibility` advises alignment.

### `kind: 'job'`

Job capabilities are registered as consumers on the jobs queue. HTTP `POST` and MCP task dispatch both create a `job_executions` row and publish to the same queue.

**Security at dequeue:** the job consumer loads `job_executions` by ID, atomically claims `queued → running`, and uses `auth_snapshot_json` from the row for authorization and execution context. Queue payload `auth` is never trusted. Capability domain/name must match the row. The message's tenant must match the row's `tenant_id` (both absent counts as a match): a message that names another tenant's job is refused before any access check or execution — the job row is left untouched, the delivery fails permanently (`forbidden`, `reason: 'job-tenant-mismatch'`) and the worker logs `Job delivery refused: message tenant does not match the job` with only the job id, capability name and message id.

**Crash recovery:** if a worker dies while a job is `running`, delivery is not acknowledged. After `queue.visibilityTimeoutSec` (default 30s), another worker reclaims the stale `running` row and retries execution. Duplicate deliveries for terminal jobs (`completed`, `failed`, `dead_lettered`) are acknowledged without re-running the handler.

The direct HTTP/MCP `dispatchQueuedJob` path marks the row `failed` if its initial queue publish fails. Built-in `ctx.jobs.enqueue()` instead persists pending dispatch intent and recovers publication failures through leased, batched worker polling (`publishPendingJobs`, up to 50 jobs per claim via `UPDATE ... RETURNING` and `queue.publishMany`). Partial batches follow the same rules as the outbox: confirmed jobs are finalized, an ambiguous timeout/connection failure backs off only the jobs of the chunk that failed, and jobs in later chunks have their lease released without using up a dispatch attempt. On non-ambiguous batch fallback, each published job is finalized incrementally right after publish (fenced by its lease token). Shutdown and the lease deadline (75% of the 30-second dispatch lease) are checked before the batch, between chunks, and before each per-job publish, and unattempted leases are released. Finalization is tried up to three times and kept separate from publishing, so a database error never counts as a publish failure; if all three tries fail, the job is not republished right away but, if still queued, becomes eligible again when its lease expires, and the consumer's `queued → running` claim absorbs the duplicate delivery. Immediate backlog draining runs only on durable queues (`queuesDurable: true`), and worker shutdown aborts and bounds any in-flight pending-job recovery wait to the shutdown timeout. Inside a transaction intent commits with the data. If delivery retries are exhausted, the row is marked `dead_lettered`.

## Job Executions

Async job capabilities persist lifecycle state in the framework `job_executions` table:

| Column | Purpose |
|--------|---------|
| `id` | Job ID returned in `202` responses and MCP task handles |
| `capability_domain`, `capability_name` | Which job capability |
| `status` | `queued`, `running`, `completed`, `failed`, `dead_lettered` |
| `input_json`, `output_json`, `error_json` | Payload snapshots |
| `auth_snapshot_json` | Caller identity at enqueue time |
| `source` | `http`, `mcp`, `flow`, or `schedule` |
| `created_at`, `started_at`, `completed_at` | Timestamps |

Poll status via the additive HTTP endpoint:

```
GET /api/jobs/:jobId
```

Returns `401` without auth, `403` if the caller is not the job owner (or `admin`/`system`), `404` if missing. Tenant isolation (0.8.5+): a caller whose token has a `tenantId` only sees jobs of that tenant, whatever their role; jobs of another tenant answer `404` exactly like a missing job. A caller without a `tenantId` sees tenant jobs only with the `admin` or `system` role (platform staff); a tenant job's owner without a `tenantId` gets `404`. Response shape:

```json
{
  "data": {
    "jobId": "uuid",
    "status": "completed",
    "capability": { "domain": "reports", "name": "generateReport" },
    "source": "http",
    "createdAt": "2026-06-11T12:00:00.000Z",
    "startedAt": "2026-06-11T12:00:01.000Z",
    "completedAt": "2026-06-11T12:00:30.000Z",
    "output": { "url": "..." },
    "error": null
  }
}
```

The table is included automatically in `plumbus migrate generate` output — do not create it manually.

## Optional Peer Dependencies

`@plumbus/core` declares these optional peers — install only when your deployment needs them:

| Package | Install when | Symptom if missing |
|---------|--------------|-------------------|
| `redis` | Production queues, split deployments | Fails startup if Redis is selected |
| `cron-parser` | Provided by core 0.8+ | Consumers do not install it |
| `@plumbus/mcp` | MCP server, MCP job completion sync | MCP features unavailable; worker still runs jobs |

```bash
pnpm add 'redis@^4.7.0'        # production worker deployment
pnpm add @plumbus/mcp             # MCP integration
```

## Operational CLI

| Command | Purpose |
|---------|---------|
| `plumbus worker start` | Start worker-only process |
| `plumbus worker status` | Static summary of role, queue backend, worker components, resource counts; optional DB probes (outbox pending, DLQ) and Redis depths when configured |
| `plumbus events status` | Outbox backlog, DLQ count, queue backend, Redis queue depths (when configured) |
| `plumbus events dead-letter list` | List failed event deliveries |
| `plumbus events dead-letter retry <id>` | Re-publish a dead-letter row |
| `plumbus events replay <eventId>` | Re-dispatch an outbox event (`--consumer` clears idempotency for that consumer first) |
| `plumbus flow dead-letter list` | List failed flow executions |
| `plumbus flow dead-letter retry <executionId>` | Create/reuse a replay execution at the failed step; retain the terminal source |
| `plumbus flow schedule list` | List scheduled flows with cron, next/last run, and sync status |
| `plumbus flow schedule sync` | Preview or apply revision-checked deployment reconciliation |

See [CLI → Commands](../cli/commands.md) for full option reference.

## Observability

Worker processes expose Prometheus-style metrics at `GET /metrics` on the health port (`--health-port` / `PLUMBUS_WORKER_HEALTH_PORT`). Colocated `plumbus dev` / `plumbus start` (`role=all`) also expose `GET /metrics` on the API port when the worker pool runs. Gauges and histograms cover outbox pending depth, per-queue depth (Redis), event delivery duration, consumer failures, capability execution duration, and flow step duration. Event dispatch and consumer attempts are recorded in the audit log (`event.dispatch.*`, `event.consumer.*` with terminal `delivered` / `dead_lettered`). Their outcomes stay within the audit vocabulary: attempts, `dispatched` and `delivered` record `success`; `event.dispatch.failed` and `event.consumer.dead_lettered` record `failure`, and a failed dispatch carries `disposition: retry | dead_lettered`. These entries are best-effort: a failed audit write is logged and never blocks a publish, a consumer handler, or a dead-letter write. Wire metrics into your monitoring stack alongside `/health` and `/ready` (worker `/ready` pings Redis when durable).

## MCP Job Queue Unification

When `jobQueue` is passed to `McpServerConfig` (or `createMcpServer`), MCP task dispatch for `kind: 'job'` capabilities uses the same `dispatchQueuedJob` path as HTTP — creating a `job_executions` row and publishing to the shared jobs queue. `plumbus mcp serve` resolves queues and passes `jobQueue` **only when a durable shared queue is configured** (Redis via `QUEUE_URL` / `REDIS_URL` or non-localhost `queue.host`). Without Redis, MCP jobs execute in-process (backward compatible for local dev). MCP task status sync in workers uses the job row's `tenant_id` for tenant-scoped updates. Split deployments with Redis require a separate worker process to dequeue and execute.

```typescript
import { createMcpServer } from '@plumbus/mcp';
import { resolveRuntimeQueues } from '@plumbus/core';

const queues = await resolveRuntimeQueues(config);
const server = createMcpServer({
  registry,
  db,
  authAdapter,
  createDependencies,
  jobQueue: queues.jobs, // required for async MCP jobs in split deployments
});
```

When `jobQueue` is omitted, MCP falls back to in-process execution (backward compatible for dev and colocated setups). See [MCP Tasks and Jobs](../mcp/tasks-and-jobs.md).

## See Also

- [Execution Lifecycle](./execution-lifecycle.md) — request and async paths
- [Events](../core-concepts/events.md) — outbox pattern and consumption
- [Flows](../core-concepts/flows.md) — triggers, schedules, dead letters
- [Configuration → Queue](../sdk-reference/configuration.md#queue-configuration) — env vars
- [Upgrading Workers](../upgrading-workers.md) — 0.5.0 migration notes
- [Deployment instructions](../../packages/plumbus-core/instructions/deployment.md) — Docker and Kubernetes worker containers

Redis event envelopes are schema-validated before subscribers receive them. Malformed JSON, invalid control fields, and invalid event timestamps are moved to `{prefix}:invalid` with a diagnostic, preserving them for inspection without recurring poison-envelope delivery. Payload contracts are still validated by the consuming primitive; Redis remains an operator-controlled trust boundary.

## Stabilized ownership and recovery (core 0.8)

Read [the migration guide](../upgrading-stabilization.md). Redis initialization is fail-closed after selection, with bounded startup/operations, error listeners, readiness and reconnect behavior. Atomic scripts claim, renew and reclaim processing entries. All participating subscribers must complete disposition before acknowledgement; invalid envelopes are retained in `{prefix}:invalid`.

Queue replicas compete for envelopes and require compatible registries. They do not route between specialized worker pools. Unrouted messages default to persistent dead letters; configure explicit intentional ignores or observable legacy acknowledgement. `onEventDeadLetter` is a best-effort terminal notification after persistence, separate from per-attempt `onCapabilityError`.

Flow commits are fenced by per-claim tokens, active status and lease validity. Retries wait durably. Scheduled ticks and execution creation are transactional; explicit revision-checked schedule reconciliation owns changes/removal; sync refuses a flow registry with unloadable modules, and unapproved removals warn (or are refused with `PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL=true`). Built-in transactional job dispatch stores intent before commit and recovers failed post-commit publication through bounded worker polling. A flow start deferred to commit does the same: its `flow_start_intents` row is written in the capability transaction, and the flow runner starts rows still due (pool every `flowStartRecoveryIntervalMs`, default 10 s; each listed tenant plane in the once-a-minute tenant sweep) under the same execution id. With `frameworkRetention` (opt-in, core 0.9.0-beta.5+) the runner also prunes finished framework rows once per `intervalMs` (default one hour) on the pool, the spine and every listed tenant plane, in bounded batches — see [Flows: claim indexes and retention](../core-concepts/flows.md#operations-claim-indexes-and-retention-of-finished-rows). No exactly-once external-effect guarantee is implied. The core 0.9 beta family keeps these guarantees and adds the one-lease-at-a-time polling and tenant-plane behavior below.

<a id="worker-shutdown-and-abandoned-flow-steps"></a>

### Worker shutdown and abandoned work

`WorkerPool.stop()` is bounded and runs in this order:

1. **Stop intake.** The scheduler, the flow poll timer and the flow step queue consumer stop, and the flow engine is paused (`flowEngine.pauseClaims()`): it claims nothing more and starts no new step, while steps already running continue.
2. **Hand back unstarted claims.** Executions this worker claimed whose step never started — the rest of a claimed batch, the next step of a drain, or rows a claim returned just as shutdown began — are released at once (`flowEngine.releaseUnstartedClaims()`): their lease owner and token are cleared and the lease expires now, so another worker's next poll or wake takes them instead of waiting a full lease period. Nothing ran under those tokens, and the tokens are fenced first, so nothing can commit under them later. A wake for one is re-published when durable queues are used; a queue-delivered wake that arrives while the engine is paused is not acknowledged.
3. **Stop delivery intake** (durable queues — Redis, `queuesDurable: true`). The outbox dispatcher stops (events written from now on stay in the outbox for the next dispatcher; a poll that is running still marks or releases the events it claimed, and shutdown waits for it, up to the timeout, before closing the queue and database) and the event and job delivery workers unsubscribe; retry backoffs end and those deliveries stay unacknowledged.
4. **Wait** up to `flowStopTimeoutMs` (default `queue.shutdownTimeoutMs`, else 10 s) for in-flight flow steps (poll-claimed and queue-delivered) and, on durable queues, in-flight event and job deliveries. Work that finishes in time commits and is acknowledged normally.
5. **Abandon** what is still running (below), then wait a further bounded grace (at most 1 s) for work that honours `ctx.signal` to unwind, and log the abandoned execution and event IDs.
6. **Non-durable queues** (the in-memory queue, or a custom queue passed to `createWorkerPool` without `queuesDurable: true`): only now do the dispatcher and delivery workers stop — a job a running flow step enqueues is still delivered, as before — and `stop()` then waits for every in-flight event and job delivery **without a bound**, logging a warning once `flowStopTimeoutMs` passes. These queues never redeliver, so an abandoned delivery would be lost; deliveries on them are never abandoned.
7. **Close the queues** with the same bounded wait (`flowStopTimeoutMs`). Apart from step 6, `stop()` never blocks indefinitely on stuck work.

Set `flowStopTimeoutMs` (or `queue.shutdownTimeoutMs`) to your platform's termination grace period minus a margin (Kubernetes `terminationGracePeriodSeconds`, ECS `stopTimeout`), so work that can finish does so before the platform kills the process.

**Flow steps** (`flowEngine.abandonActiveSteps()`): their `ctx.signal` is aborted with `FlowStepAbandonedError` (a `LeaseLostError`) and their lease tokens are fenced. A step that ignores the signal and returns later cannot commit its result, advance or finalize the flow, mark it failed, extend its lease or write `flow.*` audit rows; nothing is released as completed. The lease is left to expire (the step may still be running) and the crash-recovery branch of `claimNext` hands the execution to another worker, which re-runs the step. A queue-delivered wake whose step was abandoned is not acknowledged, so a durable queue redelivers it.

**Event and job deliveries on durable queues** (`eventWorker.abandonActive()`): each consumer receives a per-delivery `signal` (`handler(envelope, { signal })`; for capability-backed event handlers and jobs it is `ctx.signal`). At abandonment it is aborted with `DeliveryAbandonedError` (a `LeaseLostError`) and the delivery settles at once with that error even if the handler never returns, so the queue stops waiting on it and does **not** acknowledge it; a Redis queue redelivers it after `queue.visibilityTimeoutSec` (renewal stops when the queue closes). Whatever the handler does afterwards is fenced in the worker: no processed mark, retry, dead letter or delivery audit row, and for jobs no `completed`/`failed` result and no `onMcpJobComplete` / `onCapabilityError` call. The job row stays `running` under this claim until it is stale (`visibilityTimeoutSec`), and the redelivered message reclaims and re-runs it. A job abandoned between its claim and the start of its capability is handed back to `queued` at once. Job results are also fenced in the database: `markCompleted` / `markFailed` from a delivery apply only while the row still carries that delivery's claim (`started_at`), so a worker whose job was reclaimed cannot overwrite the new owner's outcome. When that fence keeps a result out, the stale holder fires no `onMcpJobComplete` and no delivery metric and acknowledges its delivery without retrying (the job belongs to the delivery that reclaimed it); `onCapabilityError` still reports a capability failure from that run.

**Transactional capabilities** (the default transactional outbox for actions, event handlers and jobs): when the handler returns after its flow step or delivery was abandoned, the transaction is rolled back — its writes and outbox events are not committed — and the call fails with the abandonment error. Only an abandonment reason triggers this; other aborts commit as before. The check runs just before commit, so an abandonment that lands during the commit itself is not caught.

What cannot be fenced: effects already made outside such a transaction — HTTP calls, payments, e-mail, AI spend, writes from a `transactional: false` capability or with the transactional outbox disabled, and work a non-cooperative handler keeps doing in the background — are not undone, and the re-run on another worker repeats them. Event delivery is at-least-once with no lease of its own beyond the queue's visibility timeout; the in-memory queue (development) has no redelivery at all, which is why its deliveries are awaited instead of abandoned. Custom consumers registered directly on the `ConsumerRegistry` are fenced only by the worker (no processed mark or retry); their own writes are theirs to guard with `delivery.signal`.

**Exactly-once external effects require idempotency keys**: invoke capabilities with an `idempotencyKey` derived from the execution and step (see [Idempotency](../core-concepts/idempotency.md)) — or from the event or job ID for deliveries — and pass a key downstream to providers that support one (for example Stripe's `idempotencyKey`). Handlers should also pass `ctx.signal` to cancelable calls so they stop promptly at shutdown.

## Flow polling and lease ownership

A polling worker claims one execution immediately before running it. The runner has `flowConcurrency` slots (default 1; `workers.flowConcurrency` / `PLUMBUS_FLOW_CONCURRENCY`, core 0.9.0-beta.11+). Each slot drains at most `flowClaimBatchSize` executions (default 50) one after another, acquiring its next lease only after its prior execution has completed its drain, and claims that next execution at once rather than at the next poll. Slots are independent: a long flow holds one slot while the others keep claiming. A poll tick starts a slot only when one is free, and shutdown prevents claiming further work and waits (until the deadline) for every slot's running step. Thus a slow step cannot consume the lease time of rows prefetched behind it. Other workers can claim those still-pending rows normally; active-step heartbeats continue extending both tenant execution leases and authoritative spine hints. The engine's explicit `claimNext(batchSize)` API remains available to hosts that manage their own concurrency/lease lifecycle.

```
  poll tick ──> dead-letter sweep ──> start a free slot
                                           │
  slot 1: claim A ── drain A (long) ─────────────────────── claim D ...
  slot 2: claim B ── drain B ── claim C ── drain C ── claim (none) ── end
            │
            └─ a slot that claims work starts the next free slot
```

**Flow lanes (core 0.9.0-beta.15, opt-in).** With `workers.flowLanes` a slot's claim leaves out, in SQL, the tenants, flows and named lanes at their limit, and holds `reservedUntenanted` slots for flows with no tenant; claims then run one at a time in the pool, fairest first (the tenant with the fewest executions running here). Held-back executions stay runnable in the database. See [flows › flow lanes](../core-concepts/flows.md#multi-worker-safety--leasing).

**Dead-letter sweep.** The poll tick's sweep (and the once-a-minute one per tenant plane) reads every failed execution once per process, then only the failed executions updated since its last complete pass, less five minutes (`flow_exec_failed_idx`, core 0.9.0-beta.15). Before, it read every failed execution kept on every tick.

See [flow lifecycle](execution-lifecycle.md), [flow runner concurrency](../sdk-reference/configuration.md#flow-runner-concurrency) and [tenant data planes](../sdk-reference/tenant-data-planes.md). The worker integration regression uses two real polling pools and checks that queued work remains pending beyond multiple lease periods, a peer executes it once, and both hints retain attempt 1; a second case runs a slow flow and two quick ones on one pool with `flowConcurrency: 2` and checks the quick ones complete while the slow one runs, each claimed once.

### Tenant flow delay correctness (0.9.0-beta.0)

For tenant-placed flows, an ordinary delay uses the existing durable schedule/outbox path to
publish the next step with its persisted `notBefore` time. The prior hint is acknowledged and its
worker lease is not transferred to the sleeping step. Another worker can claim the next step
when due, without waiting for a five-minute lease expiry or an application polling loop. A lost
guarded tenant checkpoint fails before any delayed notification is sent. The original auth
snapshot and existing dispatch/wait schemas are unchanged. A delay as the last flow step still
wakes to final completion.

### Workers of different releases (0.9.0-beta.1)

During a rolling deploy, workers of two releases claim from the same tables. A worker that
claims an execution it cannot run with its own definitions **releases** it instead of failing
it: the flow is not registered in that process, the execution's pinned compiled version is not
in its compiled registry, the pinned version has another digest, or — with live (uncompiled)
definitions only — the execution's current step is not in its definition. The release clears
the lease (the row stays `running` with its lease expired now, so any worker's next poll can
claim it) and, for tenant-placed executions, returns the spine hint to `ready` without counting
the claim as an attempt. The worker logs `definition-unavailable`, increments
`plumbus_flow_definition_unavailable_total{flow,reason}` and calls the engine's
`onDefinitionUnavailable`; nothing is marked failed or dead-lettered.

The releasing worker then leaves that execution alone for `definitionUnavailableRetryMs`
(engine option, default 60 s): its claims exclude it, so other workers — one that has the
definition — take it at once, and a worker that lacks it claims each such execution at most
once per window instead of in a hot loop. A pinned compiled definition with a missing step,
and an execution without a pin on a compiled-registry worker, still fail as before. Alert on
executions that stay unclaimed (the counter keeps rising) for longer than a deploy takes.

On shutdown, a worker that stops between steps releases its execution the same way (see
[Graceful shutdown](../../packages/plumbus-core/instructions/deployment.md#graceful-shutdown)).
