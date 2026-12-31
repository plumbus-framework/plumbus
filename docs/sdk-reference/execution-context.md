# Execution Context Reference

The `ExecutionContext` (`ctx`) is the single parameter injected into every capability handler. It provides access to all framework services.

## Context Shape

```typescript
interface ExecutionContext {
  auth: AuthContext;           // Caller identity
  data: DataService;           // Entity repositories
  events: EventService;        // Event emitter
  jobs: JobDispatchService;    // Durable asynchronous job intent
  flows: FlowService;          // Flow orchestrator
  ai: AIService;               // AI operations
  audit: AuditService;         // Audit trail
  errors: ErrorService;        // Structured errors
  logger: LoggerService;       // Structured logging
  time: TimeService;           // Clock abstraction
  config: ConfigService;       // App configuration
  security: SecurityService;   // Authorization helpers
  translations: TranslationService; // i18n catalog
  capabilities: CapabilityService; // Nested capability invocation (handlers only)
  request?: RequestMeta;       // HTTP metadata (HTTP callers only)
  state?: unknown;             // Flow state (flows only)
  step?: string;               // Current step (flows only)
  flowId?: string;             // Flow execution ID (flows only)
  workerId?: string;           // Owning worker identity (flows only)
  schedule?: { scheduledFor: Date }; // When a scheduled run was due (scheduled flows only)
  signal?: AbortSignal;        // Cancellation signal (flows only)
  progress?: ProgressService;  // MCP task progress (MCP task path only)
}
```

| Property | Description |
|----------|-------------|
| `ctx.progress` | Present only when running under an MCP task. Capability handlers call `ctx.progress?.report({ progress, total?, message? })` to emit `notifications/progress` to the connected MCP client. `undefined` outside MCP task context. |
| `ctx.capabilities` | Present in capability handlers and other framework-managed server contexts with a wired capability registry. **Not** for UI/client code. |
| `ctx.translations` | Locale-aware `t(key)` helper backed by registered translation catalogs. |

---

## ctx.capabilities

Invoke another capability synchronously through the full execution pipeline. Targets must be declared in the caller's `effects.capabilities` using canonical names (`<domain>.<capabilityName>`).

```typescript
interface CapabilityService {
  invoke(
    name: RegisteredCapabilityName,
    input: unknown,
    options?: CapabilityInvokeOptions,
  ): Promise<unknown>;
}

interface CapabilityInvokeOptions {
  /** One key per logical operation; a repeat with the same key and input returns the stored result. */
  idempotencyKey?: string;
}
```

```typescript
handler: async (ctx, input) => {
  const profile = await ctx.capabilities.invoke("users.getProfile", {
    userId: input.userId,
  });
  return { profile };
};
```

- Returns unwrapped output on success; throws structured `PlumbusError` on failure.
- Inherits caller auth, transaction scope, and correlation metadata.
- HTTP requests propagate `X-Correlation-Id` or `X-Request-Id` into `ctx.__runtime.correlationId` and audit metadata when present.
- Nested `ctx.events.emit()` calls set `causationId` to the invoking capability's canonical name.
- **Job** capabilities cannot be invoke targets — use job dispatch or flows.
- **Idempotent nested calls:** `ctx.capabilities.invoke("billing.chargeCard", input, { idempotencyKey })` runs the target once per key and replays its stored result on a retry (scoped to the target's canonical name, tenant and user) via `executeIdempotent`. It uses the `idempotencyStore` from the context dependencies (`createServer({ idempotencyStore })`, or an `idempotencyStore` export in `app/server.ts` — a store or `(db) => store`; `createTestContext({ idempotencyStore })` in tests). Passing a key with no store configured throws `IdempotencyConfigError`. A replay returns the stored output without running the target; a different input with the same key throws `IdempotencyConflictError` (`idempotency_conflict`). Inside a transactional parent the result is stored only after the parent commits and released if it rolls back; the same key twice in that transaction replays the first result (or conflicts on a different input) without waiting on the store. An anonymous caller's key is ignored unless the target's policy is `mode: 'required'`. Not exactly-once: see [Idempotency → Limitations](../core-concepts/idempotency.md#limitations). See [Idempotency](../core-concepts/idempotency.md).
- Do **not** import other capability modules, call `.handler` directly, or use internal `ctx.__runtime` invokers — handlers only get the policy-enforced `ctx.capabilities` surface.
- Flow steps should use flow `capability` step types rather than `ctx.capabilities.invoke` unless the runtime context explicitly supports it.
- Runtimes with a **dynamic** allowlist (e.g. `@plumbus/chat` tool calling) cannot use `ctx.capabilities.invoke` — it throws `undeclaredInvocation` because the target is not in a static `effects.capabilities`. They resolve via `ctx.__runtime.resolveCapability(name)` and call `executeCapability(cap, ctx, input)`, which still enforces the target's access policy (`evaluateAccess`).

---

## ctx.auth

Identity and authorization context of the caller.

```typescript
interface AuthContext {
  userId?: string;
  roles: string[];
  scopes: string[];
  tenantId?: string;
  provider: string;
  sessionId?: string;
  authenticatedAt?: Date;
}
```

```typescript
handler: async (ctx, input) => {
  const tenantId = ctx.auth.tenantId;
  const userId = ctx.auth.userId;
  const isAdmin = ctx.auth.roles.includes("admin");
}
```

---

## ctx.data

Repository access for all registered entities. Each entity gets a typed repository:

```typescript
interface Repository<T> {
  findById(id: string): Promise<T | null>;
  create(data: Partial<T>): Promise<T>;
  /** Bulk-create N records in a single DB round-trip plus one summary audit row. */
  createMany(records: Partial<T>[]): Promise<T[]>;
  update(id: string, updates: Partial<T>): Promise<T>;
  delete(id: string): Promise<void>;
  findMany(query?: Partial<T>, options?: QueryOptions): Promise<T[]>;
  count(
    query?: Partial<T>,
    options?: Pick<QueryOptions, 'dateFilters' | 'search' | 'in' | 'notEq'>,
  ): Promise<number>;
  aggregate(query?: Partial<T>, options?: AggregateOptions): Promise<AggregateRow[]>;
}
```

Use `createMany` for hot paths that would otherwise call `create()` in a loop (typically more than ~10 records; batches of ≥ 25 eligible records use PostgreSQL `jsonb_to_recordset` automatically — see [Data layer — `createMany`](data-layer.md#createmanyrecords-bulk-execution)). Use `aggregate` when you need `SUM` / `AVG` / `MIN` / `MAX` / `COUNT` / `COUNT(DISTINCT)` in the database instead of loading rows to reduce in memory — filtering matches `findMany`/`count`, and tenant scoping, soft-delete, and encrypted-field guards all apply. See [Data layer — aggregate](data-layer.md#aggregatequery-options) for options and result shape. Empty arrays short-circuit to `[]` without touching the database. Tenant scoping and audit behave as for `create()` — a single summary audit row is recorded per batch instead of one per record.

### Type Safety via PlumbusRegistry

After running `plumbus generate`, `ctx.data` is strictly typed — only entities you've defined are accessible. The generated `.plumbus/generated/plumbus.d.ts` augments the `PlumbusRegistry` interface, so:

- `ctx.data.User` autocompletes with `Repository<UserRecord, UserCreateInput, UserUpdateInput>` methods
- `ctx.data.NonExistent` produces a TypeScript error

Before generation (or without it), `ctx.data` falls back to `Record<string, Repository>`, allowing any string key for backward compatibility.

The same pattern applies to:
- **`ctx.events.emit(eventName, payload)`** — `eventName` is typed to registered event names, and `payload` is typed to the corresponding event's payload schema
- **`ctx.flows.start(flowName)`** — `flowName` is typed to registered flow names
- **Flow step `capability`** — typed to registered capability names
- **Flow trigger/wait/emit `event`** — typed to registered event names

```typescript
handler: async (ctx, input) => {
  // Create
  const order = await ctx.data.Order.create({
    customerId: input.customerId,
    total: input.total,
  });

  // Read
  const customer = await ctx.data.Customer.findById(input.customerId);

  // Query
  const orders = await ctx.data.Order.findMany({
    customerId: input.customerId,
  });

  // Update
  await ctx.data.Order.update(order.id, { status: "confirmed" });

  // Delete
  await ctx.data.Order.delete(order.id);
}
```

Repositories enforce:
- **Tenant isolation** — queries auto-filter by `ctx.auth.tenantId`
- **Audit logging** — mutations are recorded
- **Soft delete** — configurable per entity

---

## ctx.events

Emit domain events:

```typescript
interface EventService {
  emit<E extends RegisteredEventName>(
    eventName: E,
    payload: RegisteredEventPayloadMap[E],
  ): Promise<void>;

  /** Bulk-emit N events of the same name in a single outbox INSERT plus one summary audit row. */
  emitMany<E extends RegisteredEventName>(
    events: Array<{ eventName: E; payload: RegisteredEventPayloadMap[E] }>,
  ): Promise<void>;
}
```

All events in a single `emitMany` call must share the same event name so TypeScript can enforce the payload shape. Empty arrays short-circuit without touching the database.

At the queue layer, `EventQueue` also exposes an optional `publishMany?(envelopes: EventEnvelope[], options?: { shouldContinue?: () => boolean }): Promise<void>` method used by the outbox dispatcher and pending-job recovery to enqueue batches while preserving FIFO order (not with queues that set `durable: false`, such as the in-memory one). `RedisQueue` splits the batch into `LPUSH` chunks of 500 envelopes.

When a batch stops partway, `publishMany` throws `QueueBatchPublishError` with two counts of leading envelopes:

- `publishedCount` — confirmed by the queue. Callers finalize these and do not publish them again in the same pass.
- `attemptedCount` — confirmed plus those in the chunk that failed. Envelopes after it were never sent, so callers can release them without using up a retry. When a custom queue leaves it out, the whole batch counts as attempted.

`shouldContinue` is checked before each chunk. When it returns `false`, nothing more is sent and the error has `attemptedCount === publishedCount`. The outbox dispatcher and pending-job recovery pass a check for shutdown and claim-lease expiry; custom queues that send in several requests should honor it too.

After running `plumbus generate`, both the event name and payload are strictly typed:

```typescript
// OK — "order.placed" is registered and payload matches its schema
await ctx.events.emit("order.placed", {
  orderId: input.orderId,
  total: input.total,
});

// Type error — wrong payload shape for "order.placed"
await ctx.events.emit("order.placed", { wrong: "field" });
```

Before generation, both fall back to `string` and `unknown` for backward compatibility.

---

## ctx.jobs

Queue a `kind: 'job'` capability by canonical name using the caller's identity:

```typescript
const jobId = await ctx.jobs.enqueue("reports.buildReport", { reportId: input.reportId });
// Optional third argument: { jobId: existingUuid } for a caller-owned retry key.
```

The built-in service is wired in standard HTTP capability and flow capability contexts. It validates the target, input, and access before persisting intent. In a built-in transaction, intent commits with the capability's data and publishes afterward; rollback publishes nothing. Committed publication failures remain pending for worker recovery. A returned ID means accepted intent, not completion; inside a transaction it remains conditional on that transaction committing.

An explicit UUID can be reused only for the same authorized caller/tenant, target, and normalized JSON input. Random IDs do not deduplicate business requests. Input schemas must accept their JSON representation (for example, use coercion when restoring serialized dates). Jobs cannot be synchronous flow steps or `ctx.capabilities.invoke()` targets. See the [stabilization guide](../upgrading-stabilization.md#flows-and-jobs).

---

## ctx.flows

Start, resume, wake, cancel, and check flow executions:

```typescript
interface FlowService {
  start(flowName: string, input: unknown): Promise<FlowExecution>;
  resume(executionId: string, signal?: unknown): Promise<void>;
  cancel(executionId: string): Promise<void>;
  /** Stop without running compensations. */
  terminate(executionId: string): Promise<void>;
  status(executionId: string): Promise<FlowExecution>;
  /** Make an execution sleeping in a delay step due now (core 0.9.0-beta.3+). */
  wake(executionId: string): Promise<FlowWakeResult>;
  /** Extend the current flow execution lease. Only effective inside a flow step handler. */
  heartbeat(): Promise<void>;
  /** Describe a registered flow — name, domain, description, and input schema. */
  describe?(flowName: string): FlowDescription | undefined;
}

interface FlowWakeResult {
  executionId: string;
  woken: boolean; // this call made the delay due now
  reason?:
    | 'finished'
    | 'not-waiting'
    | 'not-timed-wait'
    | 'retry-backoff'
    | 'already-due'
    | 'wait-changed';
  deferred?: boolean; // called inside a transaction: the wake runs after commit
  status: string;
}

interface FlowDescription {
  name: string;
  domain: string;
  description?: string;
  inputSchema: unknown;
  parameters?: unknown;
}
```

`describe(flowName)` returns the registered flow's contract, or `undefined` when the
name is unknown. It is optional on the interface, so probe before calling. Its purpose
is to expose a flow to a model as a callable tool: `@plumbus/chat` uses it to bind
`policy.toolCalling.autoStartFlows` entries into provider-native tool definitions,
deriving each tool's JSON schema from `inputSchema`. Application code rarely needs it —
prefer `start` / `status` / `resume` / `cancel`.

`cancel(executionId)` is now cooperative — it aborts the running step's `AbortController` (the same signal exposed as `ctx.signal` inside the step). See [Cancellation](../core-concepts/flows.md#cancellation) in the flow docs for how to thread `ctx.signal` into in-flight AI / HTTP calls.

`wake(executionId)` makes an execution that sleeps in a `delay` step due now, so a worker runs its next step at once instead of at the scheduled time. It changes nothing else: the step runs under the identity that started the flow, never the caller's. Only executions of the caller's own tenant can be woken. An execution that is not in a delay (a retry backoff included) is left alone and the result says why (`woken: false`, `reason`). Called at once (outside a capability transaction), it throws a `notFound` error for any other tenant's id, an unknown id or a malformed one (`forbidden` for an untenanted caller where tenant data planes refuse untenanted flows). Inside a capability transaction, the default for actions and event handlers, the wake runs after commit: the call returns `{ woken: false, deferred: true }` at once and never throws a refusal, and the outcome after commit, a refusal included, is only logged through the capability's logger. See [Waking a delayed flow](../core-concepts/flows.md#waking-a-delayed-flow).

```typescript
handler: async (ctx, input) => {
  // Start a flow
  const execution = await ctx.flows.start("orderFulfillment", {
    orderId: input.id,
  });

  // Check status
  const status = await ctx.flows.status(execution.id);

  // Resume a paused flow
  await ctx.flows.resume(execution.id, { approved: true });

  // Run a sleeping flow's next step now instead of at the end of its delay
  const wake = await ctx.flows.wake(execution.id); // { woken, reason?, deferred?, status }

  // Cancel
  await ctx.flows.cancel(execution.id);
}
```

`status`, `resume`, `cancel` and `terminate` reject executions from another tenant
with a not-found error, and by default (core 0.9.0-beta.9+) also executions another
actor started. An `authorizeFlowAccess` export in `app/server.ts` (core
0.9.0-beta.10+) lets the app allow another actor of the same tenant case by case;
`enforceExecutionOwnership: false` (or `PLUMBUS_FLOW_ENFORCE_OWNERSHIP=false`)
allows any actor of the tenant.
See [Flows → Resume, cancel and status access](../core-concepts/flows.md#resume-cancel-and-status-access).

---

## ctx.ai

AI operations — generate, extract, classify, decide, and retrieve. For classification
provider/model selection and TypeSafe/Jev, Laya, or OpenAI Decisions, start with the
[classification recipe](../../packages/plumbus-core/instructions/ai-classification.md).

```typescript
interface AIService {
  generate(config: GenerateConfig): Promise<unknown>;
  // No tools → flat AIFinalGenerateResult (`.data` unconditional).
  // Tools enabled → AIToolEnabledGenerateResult discriminated union (keyed on finishReason).
  generateWithUsage(config: GenerateConfig): Promise<AIFinalGenerateResult>;
  generateWithUsage(config: GenerateConfig & { tools: AITool[] }): Promise<AIToolEnabledGenerateResult>;
  streamGenerate(config: StreamConfig): AsyncIterable<AIStreamEvent>;
  extract(config: ExtractConfig): Promise<unknown>;
  classify(config: {
    text: string;
    labels: string[];
    provider?: string; // registered text or decision provider (core 0.7.4+)
    model?: string; // per-call model override
    threshold?: number; // decision providers only, [0, 1], default 0.5
    signal?: AbortSignal;
    costContext?: AICostContext;
  }): Promise<string[]>;
  retrieve(config: {
    query: string;
    corpus?: string;
    filter?: Record<string, unknown>;
    limit?: number;
    minScore?: number;
    signal?: AbortSignal;
  }): Promise<AIDocument[]>;
  recordProviderCost(entry: AICostRecord, costContext?: AICostContext): Promise<void>;
  checkProviderCostBudget(config?: BudgetCheckConfig): Promise<BudgetCheckResult>;
}

// All AI calls accept these optional fields:
//   messages?: ChatMessage[]            // native multi-turn (generate/stream); a user turn's
//                                       // content is a string or text/image parts
//   images?: AIImageInput[]             // generate / generateWithUsage / streamGenerate / extract:
//                                       // { mediaType: 'image/png'|'image/jpeg'|'image/webp', data: Uint8Array }
//                                       // refused with AIImageInputUnsupportedError by a provider
//                                       // without capabilities.imageInput (features.imageInput: true)
//   validation?: AIValidationOptions    // per-call retry override
//   signal?: AbortSignal                // defaults to ctx.signal inside flows
//   costContext?: AICostContext         // per-call billing metadata
//   seed?: number                       // deterministic sampling (OpenAI-compatible)
//   tools?: AITool[]                     // provider-native tool calling (generate/generateWithUsage)
//   toolChoice?: AIToolChoice            // 'auto' | 'none' | { type:'function'; function:{ name } }
//   toolExecution?: { parallelToolCalls?: boolean }
//   outputValidation?: 'prompt' | 'none' // 'none' disables output-schema validation

// AIGenerateResult is the flat, back-compatible alias of AIFinalGenerateResult:
interface AIFinalGenerateResult<T = Record<string, any>> {
  finishReason?: 'stop' | 'length' | 'refusal' | 'other'; // OPTIONAL in the type so pre-0.6.9
                                                          // result literals (mocks, custom AIService
                                                          // impls) still compile. The framework
                                                          // always sets it; readers should narrow.
  data: T;                 // always present on the flat/no-tool result
  usage: AITokenUsage;
  model: string;
  provider: string;
  cost: number;
}
type AIGenerateResult<T = Record<string, any>> = AIFinalGenerateResult<T>;

interface AITokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Tokens served from provider cache (charged at 0.1x input rate) */
  cachedInputTokens?: number;
  /** Tokens written to provider cache (charged at 1.25x input rate) */
  cacheWriteTokens?: number;
}
```

Provider-cost helpers are also documented in [AI integration](../ai/ai-integration.md) and [Voice cost tracking](../voice/cost-tracking.md).

```typescript
handler: async (ctx, input) => {
  const analysis = await ctx.ai.generate({
    prompt: "analyzeTicket",
    input: { text: input.body },
  });

  // Extract structured data
  const entities = await ctx.ai.extract({
    text: input.description,
    schema: z.object({
      product: z.string(),
      quantity: z.number(),
    }),
  });

  // Classify
  const [label] = await ctx.ai.classify({
    text: input.message,
    labels: ["billing", "technical", "general"],
  });

  // RAG retrieval
  const docs = await ctx.ai.retrieve({
    query: input.question,
  });

  // Generate with token usage (for accurate cost tracking)
  const { data, usage } = await ctx.ai.generateWithUsage({
    prompt: "analyzeTicket",
    input: { text: input.body },
  });
  // usage = { inputTokens, outputTokens, totalTokens }
}
```

See [AI integration → Image input](../ai/ai-integration.md#image-input) for placement, checks,
limits and the per-provider image pricing rule. `extract({ prompt })` adds instructions after the
framework's extraction instruction.

---

## ctx.audit

Audit writers retry transient failures up to three times with one stable event ID. The database writer uses that ID to make retries idempotent. A `record` call whose row cannot be written throws; the capability executor turns that into a failed call for `denied`/`failure` rows and for queries, while the success row of work already done is retried and reported instead (below). Missing audit-service wiring fails when used. Post-commit deferred callbacks remain isolated and log failures; for regulatory durability, write required audit events through a transaction/outbox or an app-owned durable `AuditWriter` before committing the protected effect. Custom writers must deduplicate by `AuditEvent.id`.

A NUL byte (U+0000) anywhere in a metadata string is named (`<NUL>`) before persistence: Postgres's
`jsonb` parser refuses the `\u0000` escape outright, so an unsanitized record would be lost and the
capability it was recording would answer `500` with no audit row. Framework-generated capability outcomes cannot be overwritten by extra metadata; actor and tenant come from the execution identity. Manual event names/metadata are application assertions, not independent proof of an action. `audit.enabled: false` is an explicit capability-author opt-out, not a compliance guarantee. The default database table is not cryptographically tamper-evident against a database administrator; use restricted append-only DB permissions and an independently protected audit sink when that threat is in scope.

**Inside a transaction** (core 0.9.0-beta.5+): when `ctx.audit` is the framework's default database service, a transactional `action` / `eventHandler` handler gets an audit service bound to its transaction — `ctx.audit.record`, repository mutation audits and event-emission audits write on the transaction's connection and commit with the data they describe. (Before, each of them checked out a second pool connection while the transaction held one; with as many concurrent transactions as pool connections, every call waited forever.) If the transaction rolls back, `failure` and `denied` records it wrote are written again, with the same ids, after the rollback; `success` records roll back with the work they described. Writes after the transaction ended (post-commit callbacks) go to the outer database. An audit service or writer supplied by the app is not re-bound and keeps writing outside the transaction. It may use the same connection pool, so such transactions leave one connection of the pool free for it (core 0.9.0-beta.37+): with `database.poolSize: 10`, at most 9 are open at once and the others wait, within `execution.transactionAcquireTimeoutMs`. This includes `audit: { batched: true }`. The pool needs at least 2 connections, and a transaction your code opens on the database itself is not counted.

**Successful queries:** `execution.auditSuccessfulQueries: false` (`PLUMBUS_AUDIT_SUCCESSFUL_QUERIES=false`) skips the success row of `query` capabilities unless the capability sets `audit: { enabled: true, event: '...' }`. Failed and denied calls are always recorded.

**The capability's own success row (core 0.9.0-beta.15+).** Where it is written depends on whether the work is already done:

| Capability | Success row | When it cannot be written |
|---|---|---|
| `action` / `eventHandler` with a framework transaction and the default audit service | In the transaction, before commit, on its connection (held, like other success records, until the transaction opens; written after the call when nothing opened it) | The transaction rolls back and the call fails: nothing committed, so no committed call is turned into an error |
| Without a framework transaction (`transactional: false`, AI or external effects, `job`, the outbox kill switch), a custom audit service, a nested call written after its parent committed | After the work, through `recordAfterEffects` | The call still succeeds. The row is retried in the background with the **same id** (1 s, 5 s, 30 s, 2 min, 10 min; `createAuditService({ retryDelaysMs })`), and every failure is reported — by default an error-level log line `[plumbus] audit record could not be written; retrying in the background`, and `[plumbus] audit record lost …` after the last retry; both lines name only each record's `id` and `action`, never its metadata, actor or tenant (the full records reach an `onWriteFailure` hook as `failure.events`) (`createAuditService({ onWriteFailure })` to count or alert instead). A row is lost only if the process dies before a retry lands; the report is the signal |
| `query` | Before the answer, as before | The call fails (`Audit persistence failed`): the row records a disclosure, and nothing was committed |

`denied` and `failure` rows are written at once, always, and still fail the call when they cannot be written.

**`audit.deferSuccess: true`** (opt-in, capabilities without a framework transaction, not queries): every `success` row the handler writes — `ctx.audit.record`, repository writes, events, and the capability's own row — is held in the process until the handler ends, then written in one batch with the after-effects rules above. Use it for a handler that runs its own transaction (a tenant database the framework does not manage): an audit insert made during it would otherwise take a second pool connection while the handler holds one. Held rows are written whether the handler succeeds or fails; `denied`/`failure` rows are written at once. Holds nest (a capability it calls in-process is held too). A held row is lost if the process dies before the handler ends.

**`audit.success: false`** (opt-in, any kind): no success row for this capability's calls; `denied` and `failure` rows, and the rows its data writes record, are written as always. The action counterpart of `auditSuccessfulQueries: false`, for high-volume actions whose effect is already in the trail through their data rows.

**Set-based writes** record per row by default (`recordMany`, one multi-row `INSERT` per 1000 rows) — see [data layer](./data-layer.md#deletemanyquery-options--updatemanyquery-values-options--set-based-writes).

Record audit trail entries:

```typescript
interface AuditService {
  record(
    eventType: string,
    metadata?: Record<string, unknown>,
    options?: { id?: string },
  ): Promise<void>;
  /** Optional batched record for writing multiple audit entries in a single round-trip. */
  recordMany?(
    entries: Array<{ id?: string; eventType: string; metadata?: Record<string, unknown> }>,
  ): Promise<void>;
}

interface AuditWriter {
  write(event: AuditEvent): Promise<void>;
  /** Optional batched write for persisting multiple audit events in one round-trip. */
  writeMany?(events: AuditEvent[]): Promise<void>;
}
```

`id` becomes `AuditEvent.id` (a random UUID when omitted). Pass the same UUID when you repeat a `record()` or `recordMany()` call for the same fact, so the database writer's `ON CONFLICT DO NOTHING` keeps one row.

Both `createDatabaseAuditWriter(db)` and `createBatchedAuditWriter(db)` implement `writeMany(events)` with `ON CONFLICT DO NOTHING` on `AuditEvent.id`: `createDatabaseAuditWriter(db)` chunks direct multi-row inserts to 500 rows, while `createBatchedAuditWriter(db)` buffers and flushes in configurable `maxBatchSize` batches (default 50). When `createAuditService` calls `recordMany(entries)` against a custom `AuditWriter` that does not implement `writeMany`, it awaits `Promise.allSettled` across per-event `write()` retries so every in-flight write settles before propagating the first failure. The event outbox dispatcher uses `recordMany` to write `event.dispatch.attempt` entries before publishing and terminal outcome entries afterward (falling back to individual `record()` calls with the same entry IDs if a batch write fails, so entries that were already stored are not duplicated).

Audit recording is typically handled automatically by the framework based on capability `audit` configuration. Manual recording:

```typescript
handler: async (ctx, input) => {
  await ctx.audit.record("manual.override", {
    reason: input.reason,
    resourceId: input.resourceId,
    actorId: ctx.auth.userId,
  });
}
```

### Opt-in Batched Audit Writer (0.8.9+)

By default, `createDatabaseAuditWriter(db)` awaits one `INSERT INTO audit_records` per audit event for strict per-request durability. For high-throughput read-heavy workloads where asynchronous batching is acceptable, you can inject `createBatchedAuditWriter(db, options)` into `createAuditService({ db, auth, writer })`:

```typescript
import { createAuditService, createBatchedAuditWriter } from '@plumbus/core';

const auditWriter = createBatchedAuditWriter(db, {
  flushIntervalMs: 500, // default: 500 ms
  maxBatchSize: 50,     // default: 50 (clamped to <= 5,000 to stay below PG's parameter limit)
  maxQueueSize: 10_000, // default: 10,000 rows in memory
  onError: (err, droppedCount) => logger.error('Audit batch flush failed', { err, droppedCount }),
});

// Reuse the shared writer across per-request contexts:
const audit = createAuditService({ db, auth, writer: auditWriter });

// IMPORTANT: Call close() during graceful shutdown so buffered rows flush before exit:
await auditWriter.close();
```

`flush()` forces an immediate multi-row insert of buffered rows, and `close()` stops the background timer and drains all remaining batches (attempting subsequent batches even if an earlier batch fails). A batch is retried through a short database outage, and a batch the database rejects is saved record by record, so only the offending record is lost. `onError(error, lostCount)` reports lost records; a writer owned by `createServer` logs them by default. Keep the default synchronous `createDatabaseAuditWriter(db)` for endpoints that require strict synchronous audit durability before responding.

When using `createServer(...)` directly, you can wire batching via `createServer({ audit: { batched: true } })` (or pass `BatchedAuditWriterOptions`), or inject a shared writer via `createServer({ auditWriter })`. By default, `createServer()` reuses a single synchronous `createDatabaseAuditWriter(db)` across requests. During `server.stop()`, a server-owned batched writer is closed automatically, while a caller-supplied `auditWriter` exposing `flush()` (or `close()`) is drained before shutdown completes. Note that CLI entrypoints (`plumbus start`, `plumbus dev`) and background workers continue to use the synchronous database audit writer by default.

---

## ctx.errors

Factory for structured error responses:

```typescript
interface ErrorService {
  notFound(message: string, metadata?: Record<string, unknown>): PlumbusError;
  forbidden(message: string, metadata?: Record<string, unknown>): PlumbusError;
  conflict(message: string, metadata?: Record<string, unknown>): PlumbusError;
  validation(message: string, metadata?: Record<string, unknown>): PlumbusError;
  internal(message: string, metadata?: Record<string, unknown>): PlumbusError;
  dependencyViolation(message: string, metadata?: Record<string, unknown>): PlumbusError;
}
```

```typescript
handler: async (ctx, input) => {
  const user = await ctx.data.User.findById(input.userId);
  if (!user) throw ctx.errors.notFound("User not found");

  if (!ctx.security.hasRole("admin")) {
    throw ctx.errors.forbidden("Admin access required");
  }
}
```

Each error maps to an HTTP status:
| Method | HTTP Status |
|--------|-------------|
| `notFound()` | 404 |
| `forbidden()` | 403 |
| `conflict()` | 409 |
| `validation()` | 400 |
| `internal()` | 500 |
| `dependencyViolation()` | 400 |

Framework idempotency errors (`IdempotencyConflictError` → `idempotency_conflict`, 409; `IdempotencyAbortedError` / `IdempotencyInProgressError` → `conflict`, 409, `metadata.retryable: true`) are described in [Idempotency](../core-concepts/idempotency.md#errors).

---

## ctx.logger

Structured logging with metadata:

```typescript
interface LoggerService {
  debug(message: string, metadata?: Record<string, unknown>): void;
  info(message: string, metadata?: Record<string, unknown>): void;
  warn(message: string, metadata?: Record<string, unknown>): void;
  error(message: string, metadata?: Record<string, unknown>): void;
}
```

```typescript
handler: async (ctx, input) => {
  ctx.logger.debug("Entering handler", { orderId: input.orderId });
  ctx.logger.info("Processing order", { orderId: input.orderId });
  ctx.logger.warn("Inventory low", { productId: input.productId, remaining: 2 });
  ctx.logger.error("Payment failed", { error: err.message });
}
```

---

## ctx.security

Authorization helper methods:

```typescript
interface SecurityService {
  hasRole(role: string): boolean;
  hasScope(scope: string): boolean;
  hasAllRoles(roles: string[]): boolean;
  hasAllScopes(scopes: string[]): boolean;
  requireRole(role: string): void;    // throws if missing
  requireScope(scope: string): void;  // throws if missing
}
```

```typescript
handler: async (ctx, input) => {
  // Check
  if (ctx.security.hasRole("admin")) {
    // admin-specific logic
  }

  // Guard (throws 403 if missing)
  ctx.security.requireScope("billing:write");
}
```

---

## ctx.time

Clock abstraction for testability:

```typescript
interface TimeService {
  now(): Date;
}
```

Always use `ctx.time.now()` instead of `new Date()` to make capabilities testable with fixed time.

---

## ctx.request

HTTP request metadata (available in HTTP-triggered capabilities):

```typescript
interface RequestMeta {
  sourceIp?: string;
  userAgent?: string;
}
```

```typescript
handler: async (ctx, input) => {
  // Access request metadata for audit logging
  const ip = ctx.request?.sourceIp;
  const ua = ctx.request?.userAgent;
}
```

Automatically populated by the route generator from Fastify request headers. Not available in test contexts unless explicitly provided.

> **Proxy deployments**: If your app sits behind a reverse proxy or load balancer, set `trustProxy` in `ServerConfig` so that `sourceIp` reflects the client's real IP from `X-Forwarded-For` rather than the proxy's address.

---

## ctx.config

Application configuration:

```typescript
type ConfigService = RegisteredAppConfig;
```

By default, `ConfigService` is `Record<string, unknown>`. When you augment `PlumbusRegistry` with an `appConfig` field, `ctx.config` becomes strictly typed to your app's configuration shape:

```typescript
// In your generated plumbus.d.ts or manual augmentation:
declare module "@plumbus/core" {
  interface PlumbusRegistry {
    appConfig: {
      featureFlags: { newCheckout: boolean };
      limits: { maxUploadMb: number };
    };
  }
}
```

```typescript
handler: async (ctx, input) => {
  // Fully typed — no need for type assertions
  const enabled = ctx.config.featureFlags.newCheckout;
}
```

> **Note:** `ConfigService` is distinct from `PlumbusConfig` (framework infrastructure config). `ctx.config` exposes only app-level configuration — never database credentials, queue passwords, or API keys.

---

## Flow-Specific Context

Inside flow step handlers, additional properties are available:

```typescript
handler: async (ctx, input) => {
  ctx.state;     // Current flow state
  ctx.step;      // Current step name
  ctx.flowId;    // Flow execution ID
  ctx.workerId;  // Owning worker (matches lease_owner on flow_executions)
  ctx.signal;    // Cancellation signal — fires on flows.cancel() or lease loss
}
```

Pass `ctx.signal` to cancelable AI/HTTP calls so cancellation propagates without leaving zombie work running. Most `ctx.ai.*` methods default their `signal` parameter to `ctx.signal` automatically; explicit threading is only needed for raw `fetch()` or third-party SDK calls. See [Cancellation](../core-concepts/flows.md#cancellation) for the full pattern.

---

## Creating Context

### Production

Capability handlers, entity hooks, and flow steps *receive* a context — they never build one. The factory that mints it is therefore not on the `@plumbus/core` root barrel: it establishes the actor, so anything able to call it could fabricate or elevate one. It ships from the framework-internal seam `@plumbus/core/runtime`, for the code that hosts the runtime — the transport packages (`@plumbus/api`, `@plumbus/mcp`, `@plumbus/voice`, `@plumbus/chat`) and an application's own server bootstrap that registers hand-written routes or workers.

That seam carries no compatibility guarantee for application code: names on it may change in a minor release. Everything you are meant to build against stays on `@plumbus/core`.

```typescript
import { createExecutionContext } from "@plumbus/core/runtime";

const ctx = createExecutionContext({
  auth: authContext,
  data: dataService,
  events: eventService,
  flows: flowService,
  ai: aiService,
  audit: auditService,
  logger: loggerService,
  time: { now: () => new Date() },
  config: appConfig,
});
```

### Testing

```typescript
import { createTestContext } from "@plumbus/core/testing";

const ctx = createTestContext({
  auth: { userId: "user-1", roles: ["admin"], tenantId: "t-1" },
  data: { User: [{ id: "user-1", name: "Alice" }] },
});
```

See the [Testing Guide](../testing/testing-guide.md) for full details.


Queued job input must survive a JSON round trip. The built-in dispatcher persists and compares the validated JSON representation (dates as ISO strings, big integers as decimal strings). Use coercing input schemas such as `z.coerce.date()` and `z.coerce.bigint()` so workers can validate the serialized payload. Unsupported non-serializable inputs fail before a job ID is accepted.

### Optional diagnostic carrier (unreleased)

`ContextDependencies.traceparent` carries opaque W3C context independently of auth/correlation.
See [propagation, privacy and migrations](telemetry.md).
