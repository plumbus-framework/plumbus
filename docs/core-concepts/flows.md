# Flows

Flows orchestrate multiple capabilities into **structured, multi-step workflows**. They support sequential execution, conditional branching, parallel processing, event-driven waits, and automatic retries.

## Defining a Flow

```typescript
import { defineFlow } from "@plumbus/core";
import { z } from "@plumbus/core/zod";

export const orderFulfillment = defineFlow({
  name: "orderFulfillment",
  domain: "orders",
  description: "Process an order from payment to delivery",
  input: z.object({ orderId: z.string().uuid() }),
  trigger: { event: "order.placed" },
  steps: [
    { name: "validateOrder", type: "capability", capability: "orders.validateOrder" },
    { name: "processPayment", type: "capability", capability: "billing.processPayment" },
    {
      name: "checkInventory",
      type: "conditional",
      if: "state.paymentStatus === 'success'",
      then: "createShipment",
      else: "cancelOrder",
    },
    { name: "createShipment", type: "capability", capability: "shipping.createShipment" },
    { name: "cancelOrder", type: "capability", capability: "orders.cancelOrder" },
    {
      name: "notifyAll",
      type: "parallel",
      branches: ["sendEmail", "sendSms", "updateDashboard"],
    },
    { name: "sendEmail", type: "capability", capability: "notifications.sendOrderEmail" },
    { name: "sendSms", type: "capability", capability: "notifications.sendOrderSms" },
    { name: "updateDashboard", type: "capability", capability: "orders.updateOrderDashboard" },
  ],
  retry: { attempts: 3, backoff: "exponential" },
  version: "1",
});
```

## Compiled definitions

Authoring stays TypeScript. `plumbus compile-flows` (and `compileFlowDefinition`) extracts steps, hoists condition expressions and step `input` mappings into individually digested bindings, and emits signed JSON with `flowDefinitionId` (`{domain}.{name}`), `definitionVersion`, and `definitionDigest`. Inline expressions are prohibited in the signed artifact.

`CompiledFlowRegistry` retains every published `(flowDefinitionId, definitionVersion)` immutably. `plumbus compile-flows` writes signed JSON under `.plumbus/compiled-flows`. `loadCompiledFlowRegistryFromDirectory` (and `tryLoadCompiledFlowRegistryFromDirectory`) reloads those files into a new registry, recomputing `definitionDigest` and refusing a mismatch. `createServer` and `createWorkerPool` use that load: pass `compiledRegistry`, or `compiledFlowsDirectory`, or leave both off to load `{cwd}/.plumbus/compiled-flows` when that tree has JSON. When a registry is set, the engine **consumes compiled JSON** (not live TypeScript steps): `start` requires a published version and writes `definition_version` + `definition_digest` on `flow_executions`. Later `runNext` / `resume` restore that pin from the row (complete-on-original), including across process restarts. Omit the registry (and have no compiled-flows tree) and the engine keeps today's live `FlowRegistry` objects.

A new execution starts on the flow's **current** version (`getCurrent`): the one this build compiled. Earlier releases' versions can be kept **retained** (core 0.9.0-beta.12+; `plumbus compile-flows --retain`, loaded from `.plumbus/compiled-flows/retained/`, or `publish(compiled, { retained: true })`): an execution pinned to one finishes on it after a deploy, and no new execution starts on it. Which version is current never depends on file names or load order; two current versions of one flow in the directory are refused.

`approval-outcome` steps route on an approval decision (`approved` / `rejected` / `changes-requested`) via `createApprovalService`. The step reads only the approval requested for its own tenant and execution, and an approval that expired before the step runs routes as `expired` (no route — the step fails). In-flight strategies: `complete-on-original` (default), `stop-and-recover` (cancel + record), `migrate` throws `definition-strategy-not-supported` — never a silent no-op.

```bash
plumbus compile-flows [--out .plumbus/compiled-flows] [--retain <dir...>] [--json]
```

Hosts that should not assemble the engine per call use `createPlumbusRuntime({ flows: engine, auth }).startFlow(...)` and `inspectExecution(id)`. The same facade wraps the existing scheduler as `syncTimers` / `pollTimers` when you pass `timers: scheduler`. See [Execution lifecycle — Host runtime facade](../architecture/execution-lifecycle.md#host-runtime-facade).

## Step Types

### Capability Step

Executes a capability by **canonical name** (`<domain>.<capabilityName>`):

```typescript
{ name: "validateOrder", type: "capability", capability: "orders.validateOrder" }
```

Flow `capability` steps use the flow runtime — they are **not** subject to a parent capability's `effects.capabilities`. Only handler-to-handler calls via `ctx.capabilities.invoke` require declared dependencies (see [capabilities](./capabilities.md#capability-to-capability-invocation)).

**Job capabilities** cannot run synchronously inside a flow step. Use job dispatch, an event-triggered flow, or an async job consumer instead — the flow step executor returns `dependencyViolation` / `unsupportedTargetKind` when a step references a `kind: 'job'` capability.

Flow step execution does **not** inherit the worker's `system` roles. When a flow starts, the framework stores the caller's authorization fields in `flow_executions.auth_snapshot_json` and validates and restores them on each step against the row actor/tenant. Scheduled and worker-owned flows still run under explicit `system` auth from the worker bootstrap; user-triggered flows keep the caller's roles and scopes.

By default, each capability step receives the **merged flow input + flow state** as its input. You can also provide explicit `input` overrides with template references:

```typescript
{
  name: "extractEvents",
  type: "capability",
  capability: "timeline.extractTimelineEvents",
  input: {
    sourceType: "interview_message",          // literal value
    sourceReferenceId: "$input.messageId",    // resolved from flow input
    cached: "$state.metadataId",              // resolved from flow state
  },
}
```

Template syntax:
- `$input.fieldName` — resolves to the named field from the flow's trigger input
- `$state.fieldName` — resolves to the named field from the flow's mutable state
- Any other value — used as a literal

```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│ Step 1      │────▶│ Step 2      │────▶│ Step 3      │
│ validateOrder│    │processPayment│    │createShipment│
└─────────────┘     └─────────────┘     └─────────────┘
```

### Conditional Step

Branches based on a condition:

```typescript
{
  name: "route",
  type: "conditional",
  if: "state.amount > 100",
  then: "managerApproval",
  else: "autoApprove",
}
```

```
                    ┌──────────────┐
                    │   condition  │
                    │ amount > 100 │
                    └──────┬───────┘
                     true /  \ false
                         /    \
              ┌─────────▼┐  ┌─▼─────────┐
              │ manager  │  │ auto      │
              │ Approval │  │ Approve   │
              └──────────┘  └───────────┘
```

### Parallel Step

Executes multiple branches concurrently via `Promise.allSettled()`:

```typescript
{
  name: "notifyAll",
  type: "parallel",
  branches: ["sendEmail", "sendSms", "updateDashboard"],
}
```

```
              ┌──────────────┐
              │  notifyAll   │
              │  (parallel)  │
              └──────┬───────┘
                     │
         ┌───────────┼───────────┐
         │           │           │
   ┌─────▼────┐ ┌───▼─────┐ ┌──▼────────┐
   │sendEmail │ │ sendSms │ │ update   │
   │          │ │         │ │Dashboard │
   └─────┬────┘ └───┬─────┘ └──┬────────┘
         │           │           │
         └───────────┼───────────┘
                     │
                  Continue
```

### Wait Step

Pauses until a specific event is received:

```typescript
{
  name: "waitForApproval",
  type: "wait",
  event: "approval_pending",
}
```

`approval_pending` (`APPROVAL_PENDING_WAIT`) is the Stage 4 wait event for an in-flight approval. It uses this Wait step — not a second engine. See [approvals](./approvals.md).
When a wait or delay is the last step, the flow completes once it is over.

The event resumes only executions in the **same tenant** as the event (the
tenant of the caller that emitted it). A tenantless event (emitted with no
tenant in its auth context) resumes only tenantless executions; it never
resumes a tenant's execution, and a tenant's event never resumes a tenantless
one. Since core 0.8.5. Direct calls to the engine's
`resumeWaitingByEvent(eventType, signal)` without the third `{ tenantId }`
argument keep the old all-tenant behaviour and log a one-time warning.

If a database update fails part-way through `resumeWaitingByEvent`, the call
throws, but executions it already resumed are still woken first. If the call
cannot determine which executions a partial update resumed, it throws without
waking any of that batch, and the database poll picks up the resumed ones.

### Delay Step

Pauses for a fixed duration:

```typescript
{
  name: "cooldown",
  type: "delay",
  duration: "5m",
}
```

`ctx.flows.wake(executionId)` ends a delay early; see [Waking a delayed flow](#waking-a-delayed-flow).

**Skipping short delays in tests.** `workers.flowSkipDelaysUpToMs`
(`PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS`, whole milliseconds, unset by default) makes a delay step
whose duration is at most that long due at once. The step still ends the runner slot's turn and
parks the execution (`waiting`, wake time = database time), so other executions still get their
turn. A longer delay (an hourly re-check, say) waits its full duration, unchanged. Config
validation refuses it in production, because it changes flow timing.

### Event Emit Step

Emits an event as a flow step:

```typescript
{
  name: "notifyComplete",
  type: "eventEmit",
  event: "order.fulfilled",
}
```

The emitted payload is built from the original flow input merged with the current flow state. When both contain the same key, the current flow state wins.

## Passing large payloads by reference

Flow state is stored as a single `jsonb` column on `flow_executions`. After each step, the engine **merges** the step's successful output into that column (using O(delta) PostgreSQL JSONB `||` for plain-object outputs, or rewriting the full column when a step mutates `ctx.state` in place, writes `undefined` keys, or replaces state with a non-object value; `workers.flowStepHistoryLimit` rewrites the history when it trims it) and copies the full accumulated state into `flow_dead_letter` if the run is dead-lettered. Large values placed in flow state still bloat the row, in-memory execution cache, and dead-letter copies.

**Convention:** store the bytes once in an app-defined entity via `ctx.data`, and pass only an **id** through flow state. `ctx.data` inside flow steps is tenant-scoped and audited like any other capability (see [Entities](./entities.md)).

### Entity and flow definition

```typescript
import { defineEntity, defineFlow, field } from "@plumbus/core";
import { z } from "@plumbus/core/zod";

export const Document = defineEntity({
  name: "Document",
  tenantScoped: true,
  fields: {
    id: field.id(),
    body: field.json(),
  },
});

export const processDocument = defineFlow({
  name: "processDocument",
  domain: "documents",
  input: z.object({ body: z.unknown() }),
  steps: [
    { name: "storeDocument", type: "capability", capability: "documents.storeDocument" },
    {
      name: "analyzeDocument",
      type: "capability",
      capability: "documents.analyzeDocument",
      input: { documentId: "$state.documentId" },
    },
  ],
});
```

### Step handlers

**Store once, return only the id** (only this object is merged into persisted state):

```typescript
// storeDocument capability
const row = await ctx.data.Document.create({ body: bigBlob });
return { documentId: row.id };
```

**Load on demand** (receives only the ref when `step.input` is declared as above):

```typescript
// analyzeDocument capability
const doc = await ctx.data.Document.findById(input.documentId);
// use doc.body ...
```

Use the same [`$input` / `$state` template syntax](#capability-step) as other capability steps.

### What narrows input vs what persists

Declaring `step.input` only controls what the **capability handler receives**; it does **not** remove keys from persisted flow state. Keep large values out of the step **return value** — narrowing input alone does not shrink the column.

On downstream steps, prefer explicit `step.input` (for example `{ documentId: "$state.documentId" }`). Without it, the step receives the **full** merge of trigger input and state, including any leftover large fields.

### Other places large data hurts

- **Trigger input** — `ctx.flows.start(name, { body: bigBlob })` is written once to `flow_executions.input` but re-read every step, merged into default capability input, and copied on dead-letter. Keep large bytes out of **both** start input and step outputs.
- **`eventEmit` steps** — the emitted event payload is the full input+state merge; a blob in state is published to the outbox too.
- **Merge-only state** — there is no engine "delete from state"; once a key is merged in, every later step pays for it until a step **overwrites** that key with a smaller value. Returning `{ body: null }` replaces the value but the key remains in the jsonb object.
- **Explicit `step.input` on consumers** — without `step.input`, a capability receives the full input+state merge, including any large fields still in state. Declare only the refs you need (for example `{ documentId: "$state.documentId" }`).
- **Parallel branches** — branch outputs use the same merge rules; return only refs from parallel capability steps as well.

Row lifecycle (retention, explicit delete) is the app's responsibility — use the entity's `retention` config or a final cleanup capability.

## Triggers and Schedules

A flow definition can carry **either** a `trigger` (event-driven), **or** a `schedule` (cron), **or** neither (the flow runs only when started programmatically via `ctx.flows.start()` or the auto-routed start endpoint).

| Field | Configuration | When the flow starts |
|-------|---------------|---------------------|
| `trigger` | `{ event: "order.placed" }` | When the named event is emitted (worker pool consumes from the outbox). |
| `schedule` | `{ cron: "0 0 * * *" }` | On the cron schedule (handled by the scheduler). |
| *(neither)* | — | Only via `ctx.flows.start(...)` or the auto-generated start route. |

Do not combine `trigger` and `schedule` on the same flow — pick one initiation model.

A flow can also be started from a chat conversation: list it in a chat's
`policy.toolCalling.autoStartFlows` and the runtime binds it as a `flow__<name>` provider
tool. Per-turn limits (`maxFlowStartsPerTurn`, `flowAwaitBudgetMsPerTurn`) bound how much
flow work a single turn may trigger. See
[chat → provider-native tool calling](../chat/defining-chats.md#provider-native-tool-calling-policytoolcalling-path-b).

### Scheduled flow example

Use `schedule.cron` when work should run on a timer (nightly cleanup, hourly sync, etc.). The flow scheduler lives in the **worker pool** and writes run state to the `flow_schedules` table. `nextRunAt` is the wake time. Missed ticks honor `schedule.catchUpPolicy`: default `skip` (one start, jump to the next future slot); `catch-up` starts once per missed slot up to a bound of 3. This is the existing scheduler — not a second timer engine.

```typescript
import { defineFlow } from "@plumbus/core";
import { z } from "@plumbus/core/zod";

export const nightlyCleanup = defineFlow({
  name: "nightlyCleanup",
  domain: "maintenance",
  description: "Purge expired records every day at midnight",
  input: z.object({}), // scheduler starts the flow with {} — no event payload
  schedule: { cron: "0 0 * * *", timezone: "UTC", firstRun: "next", overlap: "skip" },
  steps: [
    {
      name: "purgeExpired",
      type: "capability",
      capability: "maintenance.purgeExpired",
    },
  ],
});
```

Register the flow in your app registry (same as event-triggered flows). Worker startup seeds the initial schedule set only when no schedule rows exist. For subsequent additions, changes, and removals, preview `plumbus flow schedule sync`, then apply with `--apply --expected-revision <revision>` from the complete intended deployment registry. Sync fails if any flow module cannot be imported. Approve intended removals with `--allow-remove <flows>` (or `allowRemove` on `reconcileSchedules()`); unapproved removals log a warning by default, and `requireRemovalApproval` on `createFlowScheduler()` (or `PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL=true`) refuses them, so a broken or renamed flow export cannot silently stop its schedule. With schedule planes, an apply that requires approval checks every plane before writing any. The scheduler polls adopted, enabled definitions for due runs. Hosts that drive timers themselves call the same startup seed and poll through `createPlumbusRuntime({ timers: scheduler }).syncTimers()` and `pollTimers()`. A failed poll (for example, the database is unreachable) logs `Scheduler poll failed; durable ticks remain recoverable` with the error message, and the next poll picks the due runs up.

**Cron formats**

| Pattern | Example | Meaning |
|---------|---------|---------|
| 5-field cron | `"0 0 * * *"` | Every day at midnight (`minute hour day month weekday`) |
| 5-field cron | `"*/15 * * * *"` | Every 15 minutes |
| Interval | `"every:60m"` | Every 60 minutes |
| Interval | `"every:24h"` | Every 24 hours |
| Interval | `"every:1d"` | Every 1 day |

Fields: minute (0–59), hour (0–23), day-of-month (1–31), month (1–12), day-of-week (0–6, Sunday = 0). Wildcards, ranges, steps, and lists are supported by the core-owned `cron-parser` dependency. Invalid schedules fail validation; there is no fallback to an hourly schedule. Set an IANA `timezone` explicitly for consistent deployments.

**Runtime requirements**

1. **Worker pool** — `plumbus dev` / `plumbus start` (role `all`) or a dedicated `plumbus worker start` process. See [Workers and queues](../architecture/workers-and-queues.md).
2. **Cron parsing** — provided by core; consumers do not install `cron-parser` separately.
3. **Migrations** — `flow_schedules`, `flow_schedule_ticks`, and flow ownership/replay metadata are included in generated migrations; run `plumbus migrate generate` then `plumbus migrate apply`. Follow the [coordinated cutover guide](../upgrading-stabilization.md) for existing deployments.

**Auth and capabilities**

Scheduled runs start with empty input `{}` under **system** auth (`roles: ['system']`, provider `scheduler`). Capabilities invoked by scheduled steps must allow that identity — for example:

```typescript
access: {
  roles: ["system"],
  // or: serviceAccounts: ["scheduler"],
}
```

User-scoped data in scheduled steps still respects tenant rules on `ctx.data`; there is no end-user `AuthContext` on cron-triggered runs.

**Operational notes**

- Inspect schedules: `plumbus flow schedule list` (or `--json`). Merges app definitions with `flow_schedules` run state.
- Default poll interval: `schedulerPollIntervalMs` = 60_000 (1 minute). Tune in worker config — see [configuration](../sdk-reference/configuration.md#worker-pool-configuration).
- New schedules default to `firstRun: 'immediate'`: the first run is due on the next poll. Set `firstRun: 'next'` to wait for the first cron boundary, as in the example above.
- Default overlap is `allow`; `overlap: 'skip'` records a skipped tick while a previous scheduled execution is created, running, or waiting. An expired lease is still recoverable work. Overdue ticks coalesce into one run before computing the next future occurrence, unless the schedule [catches up](#missed-runs-and-end-dates).
- On each schedule plane, ticks, executions and schedule advancement of a batch commit together, with one active-run check, one tick insert and one `UPDATE ... FROM (VALUES ...)` per batch; executions are created one by one through the engine (definition pin, budget, tenant acceptance). A batch runs in one savepoint: when it fails, each of its schedules is tried again in a savepoint of its own, so one bad schedule does not hold back the others. Each `poll()` drains consecutive 50-schedule batches (up to 200 batches per poll, using a single poll-wide timestamp cutoff) while ensuring every individual schedule advances at most once per poll (`maxCatchUp` runs at most for `catch-up` schedules). Post-commit wake fan-out uses a bounded pool of 16 concurrent workers, and queue notifications remain recoverable hints. Operator-disabled schedules stay disabled during reconciliation, and removals retain tombstones and history.
- Verify the scheduler is active: `plumbus worker status` reports a `scheduler` component when scheduled flows are registered.
- Split deployments (API-only + worker-only) need Redis for durable queues when running multiple replicas — see [upgrading-workers](../upgrading-workers.md).

### Missed runs and end dates

Core 0.9.0-beta.35+. By default one run stands for everything missed while no scheduler was running. Work that covers a period ("collect Tuesday's filings") needs every run:

```typescript
schedule: {
  cron: "0 6 * * *",
  timezone: "Europe/Berlin",
  catchUpPolicy: "catch-up",
  preserveBacklog: true,
  until: "2027-12-31T23:59:59+01:00",
}
```

| Option | Effect |
|---|---|
| `catchUpPolicy: "skip"` (default) | One run for all missed ticks. |
| `catchUpPolicy: "catch-up"` | One run per missed tick, at most `maxCatchUp` (default 3) per poll. The rest is **dropped**. |
| `preserveBacklog: true` | With `catch-up`: nothing is dropped. `maxCatchUp` becomes the per-poll batch size for each schedule (even when a poll drains multiple 50-schedule batches), and the next missed tick stays due for the following poll. With `overlap: "skip"` the runs start one at a time, each after the previous one ended. |
| `until` | Last moment, inclusive, a tick may be scheduled for; the schedule then finishes. A `Date`, or an ISO date-time with an offset. |

Set the batch size with `workers.scheduleMaxCatchUp` or `PLUMBUS_SCHEDULE_MAX_CATCH_UP`.

**Which period does this run cover?** Read `ctx.schedule?.scheduledFor`, the time the run was due, not the current time:

```typescript
handler: async (ctx) => {
  const day = ctx.schedule?.scheduledFor ?? ctx.time.now();
  // …
}
```

**Deployments.** A backlog survives a reconciliation that keeps `cron` and `timezone`. Changing either supersedes the backlog; each superseded tick is recorded with the outcome `skipped_configuration_change`. Schedules that use none of these options keep their stored fingerprint, so upgrading needs no reconciliation.

## Retry Policy

```typescript
retry: {
  maxAttempts: 3,         // total calls per step activation (core 0.8+)
  backoff: "exponential", // "fixed" | "exponential"
}
```

Backoff strategies:
- `fixed` — same delay between each retry.
- `exponential` — delay doubles between retries.

A failed step with retries remaining moves to `waiting`, clears its worker lease, and keeps the
same `currentStep`. `wakeAt` is the computed backoff instant; polling workers and durable queue
schedulers cannot claim it before then. In tenant-data-plane deployments the retry transition is
persist-before-ack: `execution_state`, the retry `wait_state`, and a future-dated
`dispatch_outbox` row commit together before the current spine hint is acknowledged.

## Multi-Worker Safety & Leasing

Plumbus uses fenced database transitions for horizontal scale. Execution and external side effects remain at-least-once; capability effects must be idempotent. Safety is enforced at the row level — each flow execution is held by at most one worker at a time via a time-bounded lease.

**How claims work.** Each poll cycle, `claimNext()` runs a single atomic `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)` against `flow_executions`. Postgres' `SKIP LOCKED` guarantees that concurrent workers never lock the same row, so each returned execution is owned by exactly the worker that claimed it. Expired leases (from a crashed worker) are picked up by the same query. The claim walks `flow_exec_runnable_idx` — `(created_at) WHERE status IN ('created', 'running', 'waiting')` — so its cost follows the runnable rows, not the finished history. The claim writes its states as SQL literals, because Postgres uses a partial index only when it can prove the query implies the index predicate, which it cannot do from bind parameters under a generic prepared plan. The spine claim (`opaque_dispatch_runnable_idx`) and the outbox pump (`dispatch_outbox_unpublished_idx`) follow the same rule.

**Automatic heartbeat.** While a step is running, the engine extends the lease on a timer (`flowHeartbeatIntervalMs`, default 1/3 of the lease duration). Each update checks execution ID, worker ID, claim token, running status, and an unexpired lease; tenant-placed flows first extend the same worker's opaque spine hint, then the tenant row. If the row update matches zero rows, ownership is lost and the worker aborts the step; a hint another claim leased meanwhile is leased again while the row is still this claim's, unless a tenant-epoch bump replaced it (before core 0.9.0-beta.33 its loss alone ended the step). Transient infrastructure failures on extend (or best-effort audit writes) are logged and retried on the next tick — they do not abort the step, surface as unhandled rejections, or permit a commit after the lease expires.

**Cancel from another process (core 0.9.0-beta.33).** `ctx.flows.cancel()` on an API server commits at once, but the step runs in a worker. Between heartbeats the step reads its own execution's status and claim every `flowCancelCheckIntervalMs` (default 5000; `0` leaves it to the heartbeat) and aborts `ctx.signal`, with `FlowCancelledError` when it was cancelled and `LeaseLostError` when another worker took it over. AI calls made through `ctx.ai` get that signal by default; pass `ctx.signal` to other slow work yourself.

**Manual heartbeat.** Long-running step handlers that span multiple lease intervals can call `ctx.flows.heartbeat()` to extend the lease explicitly. Outside of flow execution it's a no-op, so helper code that calls it stays portable.

**Writing only while you own the step (core 0.9.0-beta.35+).** A worker can stall past its lease, wake up after another worker took over, and still commit its old result: the engine fences its own writes, not your handler's. `ctx.flows.heartbeat()` does not prevent it, because the lease can be lost between the check and the commit. Let the framework check at the only moment that counts, as the last statement before the commit:

```typescript
defineFlow({ name: "collectFilings", fenceWrites: true, /* … */ });
```

This covers every step whose capability runs in a transaction (an `action` without AI or external effects), nested calls included. If the step has passed to another worker or was cancelled, everything the transaction wrote rolls back with `LeaseLostError`. Such a step is refused when it has no database transaction to check (`execution.transactionalOutbox: false`, or an app's own transaction runner that provides no `db`).

To ask for it in one capability instead, call `requireFlowLease(ctx)` anywhere in its handler. It only marks the transaction; nothing is locked while the handler runs. Outside a flow step it does nothing.

A step that runs outside a transaction (AI or external effects) saves its result with `withFlowLease`, which opens one on the app's database and commits it only while the step is still yours:

```typescript
import { withFlowLease } from "@plumbus/core";

const answer = await ctx.ai.generate({ /* … */ });
await withFlowLease(ctx, db, async (tx) => {
  await tx.insert(answers).values({ answer });
});
```
 Steps without a transaction are not covered by `fenceWrites`.

**`LeaseLostError`.** Thrown from `runNext` (and from `ctx.flows.heartbeat()`) when the lease has moved to another worker. If you handle it, do not write to the execution or emit events — the current lease holder is authoritative and will own the commit. In practice, workers bubble this error up to the poll loop and move on to the next row.

**Concurrency in one worker.** By default a worker pool runs one flow execution at a time. `workers.flowConcurrency` (or `PLUMBUS_FLOW_CONCURRENCY`, core 0.9.0-beta.11+) gives the runner that many slots; each claims and drains its own execution under its own lease, so one long flow no longer holds back every other flow on that worker. See [flow runner concurrency](../sdk-reference/configuration.md#flow-runner-concurrency) before raising it.

**Flow lanes (core 0.9.0-beta.15, opt-in).** Those slots are one pool for every flow of every tenant: a tenant with many long executions, or one long flow started many times, can hold all of them while scheduled sweeps and every other tenant wait (under spine dispatch a slot also claims tenant hints before the spine's own untenanted rows). `workers.flowLanes` limits what the slots run at once:

```ts
// config/app.config.ts
workers: {
  flowConcurrency: 3,
  flowLanes: {
    reservedUntenanted: 1, // a slot for flows with no tenant (spine sweeps)
    maxPerTenant: 1,       // no tenant runs more than one execution in this worker
    lanes: { authoring: { max: 1, domains: ['course-builder'] } }, // these flows share one slot
  },
},
```

| Key | Env | Default | Meaning |
|-----|-----|---------|---------|
| `reservedUntenanted` | `PLUMBUS_FLOW_RESERVED_UNTENANTED` | `0` | Slots tenant executions may not fill (they get `flowConcurrency − reservedUntenanted`); untenanted flows may use every slot. A held slot is idle while no untenanted flow is runnable. Less than `flowConcurrency`. |
| `maxPerTenant` | `PLUMBUS_FLOW_MAX_PER_TENANT` | no limit | Executions of one tenant at once |
| `maxPerFlow` | `PLUMBUS_FLOW_MAX_PER_FLOW` | no limit | Executions of one flow at once |
| `lanes` | — | none | Named groups (`flows` by name, `domains` by domain) that together run at most `max` |
| `tenantOrder` | `PLUMBUS_FLOW_TENANT_ORDER` | `'fair'` | `'fair'`: a free slot goes to the tenant with the fewest executions running here (untenanted flows count as one more tenant and go first among equals), oldest first within that; `'fifo'`: the oldest execution no limit holds back |

Without `flowLanes` nothing changes: a slot claims the oldest runnable execution as before. With it, a slot's claim leaves out the tenants, flows and lanes at their limit in SQL (spine hints by `tenant_route_id` and `definition_id`, the engine's table by `tenant_id` and `flow_name`), claims run one at a time in the pool, and an execution held back simply stays runnable in the database (`ctx.flows.status` reports `created` or `waiting`) until a running one ends. Every limit counts this worker pool's executions; with several worker processes each applies its own. The queue-driven flow step consumer (durable queues without a data-plane resolver) runs outside the slots and outside the lanes.

What an operator sees: the log line `Flow lane full: the executions it covers wait, runnable, until one of its running executions ends` with `lane` (`tenant`, `flow`, `lane`, `untenanted-reserve`), `key`, `running` and `max`, at most once a minute per limit; the gauges `plumbus_flow_lane_running{lane}` (`untenanted`, `tenanted`, `lane:<name>`) and `plumbus_flow_lanes_full{kind}`; and `pool.flowLanes`, a snapshot of the counts per tenant, flow and lane and of every limit reached since when. A claim that comes back past a limit anyway (a host acceptance that wrote another tenant route or definition id on the hint than its row) is handed back and left out of this worker's claims until one of its executions ends.

See [configuration](../sdk-reference/configuration.md#flow-lease-tuning) for the `flowLeaseDurationMs`, `flowHeartbeatIntervalMs`, `flowCancelCheckIntervalMs`, `flowClaimBatchSize` and `flowConcurrency` knobs.

## Resume, cancel and status access

`ctx.flows.resume()`, `ctx.flows.cancel()`, `ctx.flows.terminate()` and
`ctx.flows.status()` check the caller against the stored execution:

- A caller with a tenant cannot reach another tenant's execution. The call
  fails with the same `Flow execution "<id>" not found` error as an unknown id,
  so foreign ids are not confirmed. An execution whose owner cannot be read is
  refused the same way.
- **Owner check (default since core 0.9.0-beta.9):** only the actor that
  started the execution, in the same tenant, may resume, cancel, terminate or
  read its status; others get the not-found error.
- **The app's own check (core 0.9.0-beta.10+):** if your app legitimately acts
  on flows another user started (an approver resuming a requester's flow, a
  teacher reading the status of a run a student's submission started, an
  operator cancelling a stuck run), export `authorizeFlowAccess` from
  `app/server.ts`. Where the owner check would refuse a caller **of the
  execution's own tenant, or a caller without a tenant** (a platform operator),
  Plumbus asks the hook instead, and the owner check stays on for everything
  else:

  ```ts
  // app/server.ts
  import type { AuthorizeFlowAccess } from '@plumbus/core';

  export const authorizeFlowAccess: AuthorizeFlowAccess = async ({
    auth, operation, executionId, flowName, owner,
  }) => {
    // Your authorization: may `auth` do `operation` on this execution, which
    // `owner.actor` started? Return true / { allowed: true } to allow.
    return flowName === 'evaluate-submission' && operation === 'status'
      ? await mayReadEvaluation(auth, executionId)
      : false;
  };
  ```

  The hook is never asked about a caller of another tenant, or a caller of a
  tenant acting on a tenantless execution (both always refused),
  the starting actor or an untenanted `system` caller (always allowed). A caller
  without a tenant is asked about with the execution's tenant on `owner`, so the
  app can decide whether that operator may reach it. Anything but `true` /
  `{ allowed: true }`, and a throw, refuses with the not-found error; a throw is
  logged. The same export reaches the API server and the worker pool
  (`ServerConfig.authorizeFlowAccess`, `WorkerPoolConfig.authorizeFlowAccess`,
  or `authorizeFlowAccess` on `createFlowEngine()` when you build engines
  yourself).
- To drop the owner check altogether, set `enforceExecutionOwnership: false` on
  `createFlowEngine()`, or `PLUMBUS_FLOW_ENFORCE_OWNERSHIP=false` in the API
  and worker environment. Then any actor of the tenant may act and the hook is
  not consulted; the first such call logs a one-time warning.
- Callers with the `system` role are exempt from the owner check; with no
  tenant (worker, scheduler and other internal paths) they are not checked at
  all.

## Cancellation

Inside a flow step handler, `ctx.signal` is an `AbortSignal` that fires when:

- `ctx.flows.cancel(executionId)` or `ctx.flows.terminate(executionId)` is called (in this process or any peer worker), OR
- the worker loses its lease on the execution.

`cancel` aborts the active step and runs every declared compensation for completed steps; `terminate` aborts and closes the execution without compensation. Both leave the execution in the terminal `cancelled` state, never `completed`. Audit the operator, reason, and which action was chosen in the recovery capability that calls them.

Capability handlers can pass it to cancelable HTTP / AI calls so a cancel request stops in-flight work cooperatively, rather than letting a zombie step burn budget after the user gave up:

```typescript
handler: async (ctx, input) => {
  // AI helpers default `signal` to `ctx.signal` automatically — explicit pass shown for clarity.
  const summary = await ctx.ai.generate({
    prompt: "summarizeTicket",
    input: { body: input.body },
    signal: ctx.signal,
  });

  // External HTTP — pass the signal so fetch aborts on cancel
  const reply = await fetch(input.callbackUrl, { signal: ctx.signal });

  // Long loops should poll
  for (const item of input.items) {
    if (ctx.signal?.aborted) break;
    await processItem(item);
  }
};
```

`ctx.workerId` is also available inside step execution for diagnostic logging — it matches the `lease_owner` column on the active flow execution row.

**`FlowCancelledError`.** Raised as the `AbortSignal.reason` when a step is cancelled via `flows.cancel()`. The DOM `fetch` API surfaces aborts as `DOMException("AbortError")`; the reason is available on `signal.reason` for handlers that want to distinguish cancellation from other abort sources.

## Waking a delayed flow

`ctx.flows.wake(executionId)` (core 0.9.0-beta.3+) makes an execution that sleeps in a `delay` step due now. A worker claims it on its next poll and runs its next step at once instead of at the scheduled time. Use it when the reason for waiting goes away before the timer does. For example, a flow re-checks every hour whether its user has access to a resource, and the capability that grants the access wakes the executions that wait for it:

```typescript
// The administrator's capability: grant access, then let the waiting runs continue now.
handler: async (ctx, input) => {
  await ctx.data.ResourceGrant.create({ resourceId: input.resourceId, userId: input.userId });
  const waiting = await ctx.data.PendingRun.findMany({ resourceId: input.resourceId });
  for (const run of waiting) {
    await ctx.flows.wake(run.executionId); // after this transaction commits
  }
  return { waiting: waiting.length };
};
```

**What changes.** Only the due time. The execution keeps its status, current step, input, state and stored identity. The woken step runs under the identity that started the flow, never the caller's. The caller does not lend its roles to the flow and gets none of the flow's. The step is claimed and run the ordinary way, so it runs once.

**Delays only, not retry backoffs.** The pause before a failed step runs again (`retry` backoff) is a timed wait too, but `wake` leaves it alone and answers `reason: 'retry-backoff'`. The backoff is the engine's protection against a dependency that keeps failing: waking it would run the step again at once, and repeated wakes would spend every remaining attempt in seconds and fail the execution. A flow that should continue as soon as something changes waits in a `delay` step (and re-checks after it), not in a retry.

**Who may wake.** Any capability whose own `access` policy lets the caller in, for executions of the caller's own tenant. `wake` adds no role of its own: the capability is the authorization boundary, as it is for `ctx.flows.start`. The framework looks for the execution only where `start` would place one for the caller (its tenant's data plane, or the shared database), and a caller can wake only executions with its own `tenantId`. An untenanted caller can wake only untenanted executions. An execution of another tenant, an unknown id and a malformed id all get the same refusal: a `notFound` error with `metadata.reason: 'flow-execution-not-found'`. With tenant data planes and the default `untenanted: 'refuse'`, an untenanted caller is refused with `forbidden` (`reason: 'untenanted-flow-wake'`). Inside a flow step, and in a compensation, `ctx.flows.wake` is bound to the flow's own identity, like `ctx.flows.start`.

A refusal is thrown only where the call runs at once: outside a capability transaction (a query, a capability with `transactional: false`, a flow step's own `ctx.flows`). Inside a capability transaction (the default for actions and event handlers) the call answers `deferred: true` before anything is known, and the outcome after commit, a refusal included, is only logged (see below).

**Results.** Every case other than a refusal is a result, never an error, so a wake can safely race the timer or another wake:

| Result | Meaning |
| --- | --- |
| `{ woken: true, status: 'waiting' }` | This call made the delay due now. |
| `{ woken: false, reason: 'already-due' }` | The delay is already due (the timer ran out, or another wake won). A worker claims it on its next poll. The call still refreshes the wake-up hints, so calling `wake` again completes a wake whose hint update failed. |
| `{ woken: false, reason: 'wait-changed' }` | The wait ended or changed between reading the execution and waking it: a worker claimed it, it was cancelled, it moved on. |
| `{ woken: false, reason: 'not-waiting' }` | Created or running, or started in the same transaction and not committed yet. |
| `{ woken: false, reason: 'not-timed-wait' }` | Waiting for an event or an approval. Only `resume` (or the event) ends that wait. |
| `{ woken: false, reason: 'retry-backoff' }` | Waiting out a retry backoff, which `wake` never shortens. |
| `{ woken: false, reason: 'finished' }` | Completed, failed or cancelled. |
| `{ woken: false, deferred: true, status: 'pending' }` | Called inside a capability transaction. The wake runs after the transaction commits, so the step never runs before the data it waits for is visible. A rollback wakes nothing. The outcome after commit is logged through the capability's logger (`flow wake after commit` with `woken`, `reason` and `status`; `flow wake after commit failed` with the refusal's `code` and `reason`), never thrown. |

The write is fenced to the wait that was read (its generation token, the same fence `resume` uses) and to a wake time still ahead on the database clock. Of two wakes, or of a wake and the scheduled wake-up, exactly one changes the row. A wake that runs after commit is not stored durably: if the process stops between commit and wake, the execution keeps its scheduled time.

**How the wake-up is delivered.** On the shared database the execution row's `wake_at` moves to the database's `now()`, so the claim query (`wake_at <= now()`) picks it up on the next poll. With tenant data planes the execution is only claimed through its hint on the spine (the coordination database), so the wake also moves the plane's durable wait (`execution_state.wake_at`, its `wait_state`, an unpublished `dispatch_outbox` row) in the same transaction, then the spine hint's `not_before`. That holds for every tenant execution under a data-plane resolver, also when the resolver hands back the spine's own connection for the tenant. A wake that lands while the worker is still publishing the wait's hint is carried over to the new hint by that worker, and only to the wait it entered: if the execution has meanwhile woken, run and entered another delay, that delay keeps its own time. Where the engine has a Redis delayed-wake schedule or a flow-step queue (durable queue workers), the wake is published there too; both are hints that database polling recovers.

**Observability.** An engine with an audit service records `flow.woken.<flowName>` (`executionId`, `flowName`, `actor`, `tenantId`, `step`, `waitKind`, `scheduledFor`) and `flow.wake.denied` for each refusal (`executionId`, `actor`, `tenantId`, `reason`: `flow-execution-not-found` or `untenanted-flow-wake`). No input or state is recorded, and a malformed id is recorded as `(malformed)`, never as the caller's string. An engine with a logger logs each outcome. The request-side engine of `createServer` has neither, so a wake called at once returns its outcome to the capability only, and a wake deferred to commit is logged through the capability's logger. Audit the business reason (who unblocked what) in the capability that calls `wake`, as for `cancel`.

## Operations: upgrading the flow_executions schema

The lease-based engine added in 0.3.0 stores `lease_owner` and `lease_expires_at` columns on `flow_executions`, plus a `flow_exec_lease_idx` index. Worker startup runs a preflight against these columns and refuses to start with a clear migration prompt when they're missing:

```
Plumbus 0.3.0 requires new columns on flow_executions
(lease_owner, lease_expires_at).
Run `plumbus migrate generate` then `plumbus migrate apply`
before starting workers.
```

On upgrade from 0.2.x, run:

```bash
plumbus migrate generate   # emits ALTER TABLE + CREATE INDEX
plumbus migrate apply
```

The preflight runs automatically when workers start. For custom worker bootstraps, import `assertFlowLeaseColumns` from `@plumbus/core` (re-exported via `worker/index.ts`) and call it against your Drizzle database before starting the pool.

`auth_snapshot_json` is included in generated migrations. Current core rejects missing or invalid snapshots; recover legacy work from a verified initiating identity and never inject worker/system roles. Core 0.8 additionally requires claim tokens, wait/replay metadata, schedule definitions/ticks, and pending job dispatch fields. The older lease-column preflight does not replace the [full stabilization migration](../upgrading-stabilization.md).

## Operations: claim indexes and retention of finished rows

Since core 0.9.0-beta.5 the framework tables carry indexes that match their claim queries exactly, plus the indexes the retention sweep scans:

| Table | Index | Used by |
|-------|-------|---------|
| `flow_executions` | `flow_exec_runnable_idx (created_at) WHERE status IN ('created', 'running', 'waiting')` | `claimNext` |
| `flow_executions` | `flow_exec_finished_idx (updated_at) WHERE status IN ('completed', 'cancelled')` | retention |
| `flow_executions` | `flow_exec_failed_idx (updated_at) WHERE status = 'failed'` (core 0.9.0-beta.15) | failed-flow sweep window |
| `flow_executions` | `flow_exec_updated_idx (updated_at DESC NULLS FIRST, id DESC NULLS FIRST)` (core 0.9.0-beta.15) | newest-first lists over every status (`ORDER BY updated_at DESC, id DESC`) |
| `event_outbox` | `event_outbox_dispatched_idx (dispatched_at) WHERE status = 'dispatched'` (core 0.9.0-beta.15) | retention (`eventOutbox`) |
| `event_idempotency` | `event_idempotency_processed_idx (processed_at)` (core 0.9.0-beta.15) | retention (`eventIdempotency`) |
| `event_dead_letter` | `event_dead_letter_unresolved_idx (event_id) WHERE (metadata->>'resolvedAt') IS NULL` (core 0.9.0-beta.15) | retention (`eventIdempotency` guard) |
| `event_dead_letter` | `event_dead_letter_resolved_idx ((metadata->>'resolvedAt')) WHERE (metadata->>'resolvedAt') IS NOT NULL` (core 0.9.0-beta.15) | retention (`eventDeadLetter`) |
| `job_executions` | `job_exec_finished_idx (completed_at) WHERE status IN ('completed', 'failed', 'dead_lettered')` (core 0.9.0-beta.15) | retention (`jobExecutions`) |
| `flow_schedule_ticks` | `flow_schedule_ticks_created_idx (created_at)` | retention |
| `job_executions` | `job_exec_dispatch_pending_idx (dispatch_after) WHERE dispatch_pending = true AND status = 'queued'` | pending job publication |
| `core_plumbus.dispatch_outbox` | `dispatch_outbox_unpublished_idx (created_at) WHERE published_at IS NULL AND spine_acked_at IS NULL AND superseded = false` | outbox pump |
| `core_plumbus.dispatch_outbox` | `dispatch_outbox_spine_row_idx (spine_row_id) WHERE spine_acked_at IS NULL` | closing the row behind an acknowledged hint |
| `core_plumbus.dispatch_outbox` | `dispatch_outbox_acked_idx (created_at) WHERE spine_acked_at IS NOT NULL` | retention |
| `core_plumbus.execution_state` | `execution_state_terminal_idx (updated_at) WHERE terminal = true` | retention |
| `core_plumbus.side_effect_log` | `side_effect_log_applied_idx (applied_at)` | retention |
| `opaque_dispatch` (spine) | `opaque_dispatch_runnable_idx (created_at) WHERE delivery_state IN ('ready', 'retry-scheduled', 'leased')` | spine claim |
| `opaque_dispatch` (spine) | `opaque_dispatch_execution_idx (execution_id, created_at)` | finding an execution's plane |
| `opaque_dispatch` (spine) | `opaque_dispatch_acked_idx (created_at) WHERE delivery_state = 'acknowledged'` | retention |

The tables in the app's schema reach it like every framework table change: `plumbus migrate generate` emits one `CREATE INDEX IF NOT EXISTS` per index, `plumbus migrate apply` runs them on every database the app migrates (the spine and each tenant plane). For the seven core 0.9.0-beta.15 indexes the generated file holds nothing else, so on large tables turn it into a non-transactional migration before applying it: make its first line `-- plumbus:no-transaction` and write each statement `CREATE INDEX CONCURRENTLY IF NOT EXISTS …` (see [non-transactional migrations](../sdk-reference/data-layer.md#non-transactional-migrations-create-index-concurrently)); every database the stream is applied to then builds them without blocking writes. `opaque_dispatch` is not in app migrations: apply `migrations/spine/0002_claim_and_retention_indexes.sql` on the spine (hosts that provision `core_plumbus` from the shipped journal also apply `migrations/durable-tenant/0004_claim_and_retention_indexes.sql`). `CREATE INDEX` without `CONCURRENTLY` blocks writes to the table while it builds; on a large table create the same indexes `CONCURRENTLY` by hand first, and the migration's `IF NOT EXISTS` statements then do nothing. The existing single-column indexes stay: the scheduler's overlap check reads `flow_name` / `tenant_id`, and resuming by event reads `status`.

**Retention (opt-in).** Finished framework rows are never deleted unless the worker pool is given `frameworkRetention`. Export it from `app/server.ts` (`plumbus start`, `plumbus worker`, `plumbus dev`), or pass it to `createWorkerPool`:

```ts
export const frameworkRetention = { keepDays: 30 }; // or `true` for every default
```

| Option | Default | Meaning |
|--------|---------|---------|
| `keepDays` | `30` (at least 1) | Rows stay this long after they finished |
| `batchSize` | `500` | Rows per `DELETE` |
| `maxBatchesPerTable` | `20` | Statements per table per run; a larger backlog continues on the next run |
| `intervalMs` | one hour | How often the pool runs it (first run a minute after start) |
| `eventOutbox` | off | `true` or `{ keepDays }`: dispatched `event_outbox` rows (core 0.9.0-beta.15) |
| `eventIdempotency` | off | `true` or `{ keepDays }`: `event_idempotency` rows no redelivery can need |
| `eventDeadLetter` | off | `true` or `{ keepDays }`: resolved `event_dead_letter` rows |
| `jobExecutions` | off | `true` or `{ keepDays }`: finished `job_executions` rows |
| `failedFlows` | off | `true` or `{ keepDays }`: failed `flow_executions`, then the failed durable state they leave behind, and `flow_dead_letter` rows (an operator's retry at the same moment is either refused or keeps its run) |
| `approvals` | off | `true` or `{ keepDays }`: settled `approval_request` rows (terminal or expired `approved`), their decisions, and terminal `human_task` rows |

Each run, with the flow runner, covers the pool's database, the spine and every tenant plane the pool lists (`listTenantRefs` plus planes it resolved), one plane at a time, each `DELETE` locking its batch with `FOR UPDATE SKIP LOCKED`. The durable tables are looked for in the framework schema (`frameworkSchema`, else `PLUMBUS_FRAMEWORK_SCHEMA`, else `core_plumbus`), approvals there and in the plane handle's `coreSchema` (before core 0.9.0-beta.33 a plane whose handle named another schema kept its durable state for ever). It deletes:

- `flow_executions` rows `completed` or `cancelled` before the window — not while a `flow_start_intents` row or non-terminal durable state exists for the same id;
- terminal `execution_state` rows that `succeeded` or were `cancelled`, with their `step_execution`, `wait_state`, `terminal_state` and `dispatch_outbox` rows and their acknowledged spine hints — not while their flow row is unfinished or `failed`;
- acknowledged `dispatch_outbox` rows; `side_effect_log` rows (each key is fenced by the revision it was applied under);
- `flow_schedule_ticks` behind their schedule's `next_run_at` (a tick at or after it is the slot dedupe the scheduler relies on);
- on the spine, acknowledged hints a later revision of the same execution replaced. The newest hint of an execution stays until its tenant state is pruned: a request-side engine finds the plane through it.

Without the `failedFlows` class it never deletes `failed` executions, their durable state (operator retry and replay need them) or `flow_dead_letter` rows. Outbox rows not acknowledged go only with their finished execution. Hints that are not acknowledged and audit records are never deleted. A deleted execution is no longer found by `ctx.flows.status`; keep `keepDays` above the longest time anything reads an execution after it finished. `pruneFrameworkTables(db, options)` and `pruneSpineDispatchHints(spineDb, options)` run one pass yourself; both skip tables a database does not have.

**Event and job tables (core 0.9.0-beta.15, each off unless set).** Each class takes `keepDays` unless given its own (`eventIdempotency: { keepDays: 45 }`), runs on the same databases in the same bounded batches, and only ever selects terminal rows past its period:

- `eventOutbox`: `event_outbox` rows `dispatched` before the period. Never `pending`, `processing`, `retry` or `dead_lettered` rows. The consumer side checks a queued event against its outbox row, and `plumbus events replay` reads dispatched rows: keep the period above the longest time your queue can hold an undelivered message and the oldest event you would replay.
- `eventIdempotency`: rows processed before the period whose event can no longer be delivered again from that database — no `event_outbox` row with the event's id (any status) and no unresolved `event_dead_letter` row for it (`plumbus events dead-letter retry` republishes the event to every consumer; the ones that processed it skip it by this row). With `eventOutbox` off, the rows of events whose outbox row is kept are kept too.
- `eventDeadLetter`: rows resolved before the period (`metadata.resolvedAt`, written by `resolveEventDeadLetter(db, id, { actor, resolution, note })`, `plumbus events dead-letter retry` and `plumbus events dead-letter resolve`). An unresolved dead letter is never deleted.
- `jobExecutions`: rows `completed`, `failed` or `dead_lettered` before the period with no publication pending. Never `queued` or `running`. `ctx.jobs.enqueue(name, input, { jobId })` dedupes on a caller's `jobId` only while its row is kept.

A class whose index (table above) a database lacks is skipped there, and the run logs `Framework retention skipped tables whose index is missing` with the index names (`result.missingIndexes` from `pruneFrameworkTables`), rather than scan the table.

**Failed-flow sweep (core 0.9.0-beta.15).** The worker's backstop that dead-letters failed executions `failFlow` could not (each flow poll on the pool, once a minute per tenant plane) reads every failed execution once per process, then only those updated since the start of its last pass that left nothing behind, less five minutes (`flow_exec_failed_idx`; `sweepFailedFlowsSince(db, { updatedSince, limit })`). Before, every pass read every failed execution kept. `sweepFailedFlows(db, limit)` still reads them all.

## Flow State Machine

```
                ┌─────────┐
                │ created │
                └────┬────┘
                     │ start
                ┌────▼────┐
          ┌─────│ running │─────┐
          │     └────┬────┘     │
          │          │          │
     fail │     done │     wait │
          │          │          │
     ┌────▼────┐ ┌──▼──────┐ ┌▼────────┐
     │ failed  │ │completed│ │ waiting │
     └─────────┘ └─────────┘ └────┬────┘
                                   │ resume
                              ┌────▼────┐
                              │ running │
                              └─────────┘
```

## Flow Execution History

Each step produces a `StepHistoryEntry` in `flow_executions.step_history`:

```typescript
{
  step: "processPayment",
  status: "completed",       // "completed" | "failed" | "skipped"
  startedAt: Date,
  completedAt?: Date,
  error?: string,
}
```

The history is for debugging and operators: cancellation reads it to choose compensations (every step with a `completed` entry), and the dead-letter snapshot copies it. `ctx.flows.status` does not return it.

**Bounded history (core 0.9.0-beta.15, opt-in).** A flow that loops (a conditional jumping back, a delay re-checking a provider) adds entries on every pass, and every step writes the whole array back. `workers.flowStepHistoryLimit` (`PLUMBUS_FLOW_STEP_HISTORY_LIMIT`, default `0` = keep everything) keeps the newest that many entries, plus the newest `completed` entry of each older step, so cancellation compensates exactly the steps it would with the full history. An execution keeps at most `limit` + (number of its steps) entries. A step also leaves `state` out of its update when it did not change it, and leaves `step_history` alone when it added no entry.

## Dead Letter

Failed flows that exhaust retries are sent to the `flow_dead_letter` table.

### Operational CLI

```bash
plumbus flow dead-letter list [--limit 20] [--json]
plumbus flow dead-letter retry <executionId> [--actor <id>] [--in-place]
```

`retry` creates a new execution at the failed step using the original verified caller and saved state. The source remains terminal; repeated requests reuse its recorded replay ID. The replay keeps the source's compiled-definition pin, and the dead letter records `replayedBy` (the `--actor`, defaulting to `$USER`). `--in-place` instead resets the same execution to `created` at the failed step and records `retriedBy`; it is refused once the dead letter was replayed or already retried. A sweeper recovers missing dead-letter snapshots. External effects must be idempotent.

### Programmatic API

```typescript
import { sweepFailedFlows, deadLetterFlow, retryDeadLetteredFlow } from "@plumbus/core";

// Manually dead-letter a failed flow
await deadLetterFlow(db, executionId);

// Reset a dead-lettered execution in place (what `retry --in-place` does)
await retryDeadLetteredFlow(db, executionId, { actor: "ops-user", reason: "fixed upstream" });

// Sweep all failed flows past retry limit
await sweepFailedFlows(db);
```

## File Convention

```
app/flows/{domain}/{flow-name}/
├── flow.ts          # Flow definition (defineFlow)
└── tests/
    └── {name}.test.ts
```

---

## SDK reference

For every `defineFlow` option, the full step-type list, and the `FlowRetryPolicy` / `FlowTrigger` / `FlowSchedule` shapes, see [SDK Reference → defineFlow](../sdk-reference/define-functions.md#defineflow). This page covers the common case; the reference is exhaustive.


Legacy executions without a valid auth snapshot now fail before step execution. Restart them with a verified initiating identity after reviewing the execution's prior side effects. Snapshot parsing requires roles, scopes, and provider plus matching actor/tenant fields; the worker identity is never a fallback. New snapshots omit session IDs and authentication timestamps.


## Core 0.8 stabilization

See [the upgrade guide](../upgrading-stabilization.md) before migration. Retry waits persist deadlines and release claims. Legacy `retry.attempts: N` retains N retries after the first call; `maxAttempts` counts total calls, and aliases cannot be combined. Budgets reset on successful advancement. Cancellation clears the claim token and prevents in-flight commits; external effects already started may still complete.

Schedules support `firstRun: 'immediate' | 'next'`, `overlap: 'allow' | 'skip'`, and IANA `timezone`. Defaults preserve immediate initial execution, allowed overlap and local time. Scheduled input is `{}`. Core owns cron-parser. Startup seeds the initial schedule set; `plumbus flow schedule sync` previews reconciliation and `--apply --expected-revision <revision>` applies a complete deployment manifest. Tick/execution creation and timing updates share a database transaction. Redis wakes are recoverable hints.

Automatic flow dead letters copy the final attempt/history; a sweeper recovers failed copies. CLI retry creates a new execution from the failed step and preserves the source terminal record and caller identity. `ctx.jobs.enqueue()` is wired for flow capabilities and transactionally persists dispatch intent. With a worker data-plane resolver, flow steps that run on a resolved tenant plane do not have a job queue yet (`enqueue` throws); see [Tenant Data Planes](../sdk-reference/tenant-data-planes.md). See the upgrade guide for cutover, retry, replay, and publication guarantees.
