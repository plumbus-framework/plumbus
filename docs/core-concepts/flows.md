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
      name: "checkPayment",
      type: "conditional",
      if: "state.paymentStatus === 'success'",
      then: "createShipment",
      else: "cancelOrder",
    },
    { name: "createShipment", type: "capability", capability: "shipping.createShipment" },
    { name: "skipCancellation", type: "conditional", if: "true", then: "notifyAll" },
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
});
```

Each step needs a unique, nonblank name. Plumbus stores the name of the next step in the execution record. Both `defineFlow` and the registry check names before execution.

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

When a transactional capability starts a child with `ctx.flows.start()`, the returned ID identifies the child created after commit. The child inherits the parent flow's caller and tenant.

### Conditional Step

A conditional jumps to the named step in `then` or `else`. If the condition is false and there is no `else`, execution continues in order. After the target runs, ordinary sequential execution resumes. This means that placing the two targets side by side can run both.

For mutually exclusive actions, jump past the other action to a shared step. In the order example, a successful payment runs `createShipment`, then `skipCancellation` jumps unconditionally to `notifyAll`. A failed payment jumps directly to `cancelOrder` and continues to `notifyAll`. Existing flows that use sequential fallthrough keep that behavior.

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

Executes multiple branches concurrently via `Promise.allSettled()`. Each branch must name an existing `capability` or `eventEmit` step. The flow waits for all branches and skips their definitions during sequential advancement. Put waits, delays and conditionals in the main sequence, for example immediately after the parallel group. Missing targets and branches that require their own control flow (including nested parallel groups) fail validation before any branch runs.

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
  event: "refund.approved",
}
```

When a wait or delay is the last step, the flow completes once it is over.

Workers subscribe to every event named by a wait step, even when no flow starts on that event. A single subscription handles both triggers and waits for the same event type.

The event resumes only executions in the **same tenant** as the event (the
tenant of the caller that emitted it). A tenantless event (emitted with no
tenant in its auth context) resumes only tenantless executions; it never
resumes a tenant's execution, and a tenant's event never resumes a tenantless
one. Since core 0.8.5. Direct calls to the engine's
`resumeWaitingByEvent(eventType, signal)` without the third `{ tenantId }`
argument keep the old all-tenant behaviour and log a one-time warning.

A final wait still requires the event or an explicit resume. The next worker claim then completes the flow without repeating the wait.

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

If the delay is the last step, the flow completes on the first claim after its deadline.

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

Flow state is stored as a single `jsonb` column on `flow_executions`. After each step, the engine **merges** the step's successful output into that column (using O(delta) PostgreSQL JSONB `||` for plain-object outputs, or rewriting the full column when a step mutates `ctx.state` in place, writes `undefined` keys, or replaces state with a non-object value) and copies the full accumulated state into `flow_dead_letter` if the run is dead-lettered. Large values placed in flow state still bloat the row, in-memory execution cache, and dead-letter copies.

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

Use `schedule.cron` when work should run on a timer (nightly cleanup, hourly sync, etc.). The flow scheduler lives in the **worker pool** and writes run state to the `flow_schedules` table.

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

Register the flow in your app registry (same as event-triggered flows). Worker startup seeds the initial schedule set only when no schedule rows exist. For subsequent additions, changes, and removals, preview `plumbus flow schedule sync`, then apply with `--apply --expected-revision <revision>` from the complete intended deployment registry. Sync fails if any flow module cannot be imported. Approve intended removals with `--allow-remove <flows>` (or `allowRemove` on `reconcileSchedules()`); unapproved removals log a warning by default, and `requireRemovalApproval` on `createFlowScheduler()` (or `PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL=true`) refuses them, so a broken or renamed flow export cannot silently stop its schedule. The scheduler polls adopted, enabled definitions for due runs. A failed poll (for example, the database is unreachable) logs `Scheduler poll failed; durable ticks remain recoverable` with the error message, and the next poll picks the due runs up.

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
- Tick creation, execution creation, and schedule advancement share one database transaction per batch, using batched active-run checks, chunked tick/execution inserts, and a single bulk `UPDATE ... FROM (VALUES ...)` for schedule advancement. Each `poll()` drains consecutive 50-schedule batches (up to 200 batches per poll, using a single poll-wide timestamp cutoff) while ensuring every individual schedule advances at most once per poll (`maxCatchUp` runs at most for `catch-up` schedules). Post-commit wake fan-out uses a bounded pool of 16 concurrent workers, and queue notifications remain recoverable hints. Operator-disabled schedules stay disabled during reconciliation, and removals retain tombstones and history.
- If a batch fails, the scheduler rolls back to a savepoint and retries each schedule under its own savepoint. Failed schedules stay due for the next poll. Only committed executions receive wakes. If any schedule failed and none advanced, `poll()` rejects with the first failure.
- Verify the scheduler is active: `plumbus worker status` reports a `scheduler` component when scheduled flows are registered.
- Split deployments (API-only + worker-only) need Redis for durable queues when running multiple replicas — see [upgrading-workers](../upgrading-workers.md).

### Missed runs and end dates

Core 0.8.12+. By default one run stands for everything missed while no scheduler was running. Work that covers a period ("collect Tuesday's filings") needs every run:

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

## Multi-Worker Safety & Leasing

Plumbus uses fenced database transitions for horizontal scale. Execution and external side effects remain at-least-once; capability effects must be idempotent. Safety is enforced at the row level — each flow execution is held by at most one worker at a time via a time-bounded lease.

**How claims work.** Each poll cycle, `claimNext()` runs a single atomic `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)` against `flow_executions`. Postgres' `SKIP LOCKED` guarantees that concurrent workers never lock the same row, so each returned execution is owned by exactly the worker that claimed it. Expired leases (from a crashed worker) are picked up by the same query.

**Automatic heartbeat.** While a step is running, the engine extends the lease on a timer (`flowHeartbeatIntervalMs`, default 1/3 of the lease duration). Each update checks execution ID, worker ID, claim token, running status, and an unexpired lease. If zero rows match, ownership is lost and the worker aborts the step. Transient infrastructure failures on extend (or best-effort audit writes) are logged and retried on the next tick; they do not permit a commit after the lease expires.

**Manual heartbeat.** Long-running step handlers that span multiple lease intervals can call `ctx.flows.heartbeat()` to extend the lease explicitly. Outside of flow execution it's a no-op, so helper code that calls it stays portable.

**Writing only while you own the step (core 0.8.12+).** A worker can stall past its lease, wake up after another worker took over, and still commit its old result: the engine fences its own writes, not your handler's. `ctx.flows.heartbeat()` does not prevent it, because the lease can be lost between the check and the commit. Let the framework check at the only moment that counts, as the last statement before the commit:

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

See [configuration](../sdk-reference/configuration.md#flow-lease-tuning) for the `flowLeaseDurationMs`, `flowHeartbeatIntervalMs`, and `flowClaimBatchSize` knobs.

## Resume, cancel and status access

`ctx.flows.resume()`, `ctx.flows.cancel()` and `ctx.flows.status()` check the
caller against the stored execution (core 0.8.5+):

- A caller with a tenant cannot reach another tenant's execution. The call
  fails with the same `Flow execution "<id>" not found` error as an unknown id,
  so foreign ids are not confirmed.
- By default, another actor in the same tenant (for example an approver
  resuming someone else's flow) is still allowed; the first such call logs a
  one-time warning.
- **Opt-in owner check:** set `enforceExecutionOwnership: true` on
  `createFlowEngine()`, or `PLUMBUS_FLOW_ENFORCE_OWNERSHIP=true` in the API
  and worker environment (default off). Then only the actor that started the
  execution, in the same tenant, may resume, cancel or read its status; others
  get the not-found error. Leave it off if your app resumes flows on behalf of
  a different user (for example an approver resuming a requester's flow).
- Callers with the `system` role are exempt from the owner check; with no
  tenant (worker, scheduler and other internal paths) they are not checked at
  all.

## Cancellation

Inside a flow step handler, `ctx.signal` is an `AbortSignal` that fires when:

- `ctx.flows.cancel(executionId)` is called (in this process or any peer worker), OR
- the worker loses its lease on the execution.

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

Each step produces a `StepHistoryEntry`:

```typescript
{
  step: "processPayment",
  status: "completed",       // "completed" | "failed" | "skipped"
  startedAt: Date,
  completedAt?: Date,
  error?: string,
}
```

The full history is accessible for debugging and audit.

## Dead Letter

Failed flows that exhaust retries are sent to the `flow_dead_letter` table.

### Operational CLI

```bash
plumbus flow dead-letter list [--limit 20] [--json]
plumbus flow dead-letter retry <executionId>
```

`retry` creates a new execution at the failed step using the original verified caller and saved state. The source remains terminal; repeated requests reuse its recorded replay ID. A sweeper recovers missing dead-letter snapshots. External effects must be idempotent.

### Programmatic API

```typescript
import { sweepFailedFlows, deadLetterFlow } from "@plumbus/core";

// Manually dead-letter a flow
await deadLetterFlow(executionId, "Manual intervention required");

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

Automatic flow dead letters copy the final attempt/history; a sweeper recovers failed copies. CLI retry creates a new execution from the failed step and preserves the source terminal record and caller identity. `ctx.jobs.enqueue()` is wired for flow capabilities and transactionally persists dispatch intent. See the upgrade guide for cutover, retry, replay, and publication guarantees.
