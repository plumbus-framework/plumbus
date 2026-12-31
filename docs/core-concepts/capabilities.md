# Capabilities

Capabilities are the **atomic units of business logic** in Plumbus. Every operation in the system — queries, mutations, background jobs, and event handlers — is a capability.

## Anatomy of a Capability

```typescript
import { defineCapability } from "@plumbus/core";
import { z } from "zod";

export const approveRefund = defineCapability({
  name: "approveRefund",
  kind: "action",
  domain: "billing",
  description: "Approve a pending refund request",
  input: z.object({
    refundId: z.string().uuid(),
    reason: z.string().optional(),
  }),
  output: z.object({
    refundId: z.string(),
    status: z.literal("approved"),
    approvedAt: z.string(),
  }),
  riskTier: "consequential",
  access: {
    roles: ["billing_manager"],
    scopes: ["refunds:approve"],
    tenantScoped: true,
  },
  effects: {
    data: ["Refund"],
    events: ["refund.approved"],
    external: [],
    ai: false,
  },
  handler: async (ctx, input) => {
    // Business logic here
  },
});
```

## Capability Kinds

| Kind | HTTP Method | Behavior | Use Case |
|------|------------|----------|----------|
| `query` | GET | Synchronous, read-only | Fetch data, search, list |
| `action` | POST | Synchronous, may mutate | Create, update, delete |
| `job` | POST (202) | Async, background queue | Long-running operations, reports. Can be exposed to AI agents via MCP tasks — see [tasks-and-jobs](../mcp/tasks-and-jobs.md). |
| `eventHandler` | — (internal) | Triggered by events | Side effects, notifications |

A query string holds only strings, so top-level fields that expect a number or a boolean are converted before validation. A field or object behind `z.preprocess`, `.transform()` or `.pipe()` gets the string first; it is converted only when the schema refuses the string, so such a step may run twice.

### Query

```typescript
defineCapability({
  name: "getUser",
  kind: "query",
  // ...
  handler: async (ctx, input) => {
    return ctx.data.User.findById(input.userId);
  },
});
```

- Routed as `GET /api/{domain}/{kebab-name}`
- Input sent as query parameters
- Should not mutate data

### Action

```typescript
defineCapability({
  name: "createUser",
  kind: "action",
  // ...
  handler: async (ctx, input) => {
    const user = await ctx.data.User.create(input);
    await ctx.events.emit("user.created", { userId: user.id });
    return user;
  },
});
```

- Routed as `POST /api/{domain}/{kebab-name}`
- Input sent as JSON body
- Typically creates, updates, or deletes data
- May declare `idempotency: { mode: 'required' | 'optional', ttl? }` so retries with the same key return the stored result instead of running again (also allowed on `job`). See [Idempotency](./idempotency.md).
- A declared `api.method: 'GET'` is honoured, but an action or job served as `GET` is outside cookie CSRF protection: startup logs a warning naming it, and `rejectActionsOverGet: true` refuses it (see [configuration](../sdk-reference/configuration.md#actions-and-jobs-served-as-get-rejectactionsoverget-opt-in)). Its declared `api.idempotency.required` still applies.

### Job

```typescript
defineCapability({
  name: "generateReport",
  kind: "job",
  // ...
  handler: async (ctx, input) => {
    // Long-running operation
    const report = await buildReport(input);
    return { reportId: report.id };
  },
});
```

- Routed as `POST /api/{domain}/{kebab-name}`
- Returns `202 Accepted` with `{ data: { jobId, status: "accepted" } }` when the API wires `jobQueue` (any job capability — not gated on worker pool)
- Creates a `job_executions` row and publishes to the shared jobs queue
- Poll status: `GET /api/jobs/:jobId` → `{ data: { jobId, status, output, error, … } }` (owner or admin, within the caller's tenant; other tenants' jobs answer `404`). Statuses include `dead_lettered`.

### Event Handler

```typescript
defineCapability({
  name: "onOrderPlaced",
  kind: "eventHandler",
  trigger: { event: "order.placed" },
  // ...
  handler: async (ctx, input) => {
    await ctx.data.Shipment.create({ orderId: input.orderId });
  },
});
```

- Not exposed as HTTP route
- Auto-registered as a queue consumer when `trigger.event` is set
- Triggered by the event worker when a matching event arrives
- Must declare `serviceAccounts` in access policy

## Answering with bytes (streamed answers)

(core 0.9.0-beta.16+; generated client: `@plumbus/ui` 0.10.0-beta.6+; partner routes: `@plumbus/api` 0.4.0-beta.6+.) A capability whose answer is a file (an export archive, a PDF, a CSV) declares
`output: streamedBodyOutput` and returns `streamedBody(source, options)`. The route sends the
source as the HTTP body while the client reads it, so the answer is never held in memory and
can be larger than any JSON body (a V8 string stops near 512 MiB).

```ts
import { defineCapability, streamedBody, streamedBodyOutput } from '@plumbus/core';
import { z } from '@plumbus/core/zod';

export const downloadInvoicePdf = defineCapability({
  name: 'downloadInvoicePdf',
  kind: 'query',
  domain: 'billing',
  input: z.object({ invoiceId: z.string().uuid() }),
  output: streamedBodyOutput,
  access: { roles: ['accountant'], tenantScoped: true },
  effects: { data: ['Invoice'], events: [], external: ['object-storage'], ai: false },
  exposeAs: ['api'],
  api: { operationId: 'downloadInvoicePdf', method: 'GET', path: '/invoices/{invoiceId}/pdf' },
  handler: async (ctx, input) => {
    const invoice = await ctx.data.Invoice.findById(input.invoiceId);
    if (!invoice) throw ctx.errors.notFound('Invoice not found');
    const object = await openStoredObject(invoice.pdfKey); // a Readable or async iterable of bytes
    return streamedBody(object.body, {
      contentType: 'application/pdf',
      contentLength: object.size,          // optional; a source of another size breaks the transfer
      fileName: `invoice-${invoice.number}.pdf`,
    });
  },
});
```

- Everything before the handler is unchanged: authentication, the access policy, `authorize`,
  the executor's success audit row. A refusal is the usual JSON error.
- Headers: `content-type`, `content-length` (when given), `content-disposition` (when
  `fileName` is given; ASCII fallback plus `filename*`), `x-content-type-options: nosniff`,
  `cache-control: no-store`.
- The source is read after the handler returns. A query's data-plane lease is held until the
  response ends, so a source may page through `ctx.data` of a **query** while it is sent. An
  action's transaction has already committed: its source must not use the transaction's
  `ctx.data`; read from storage, a file, or its own connection.
- A source that fails, or yields a size other than `contentLength`, ends the response abruptly
  (never a complete-looking file) and logs `Capability "<name>" streamed answer failed while
  sending`. A client that goes away destroys the source (an async generator's `finally` runs).
- Not allowed (refused by `defineCapability`): `kind: 'job'` or `'eventHandler'`,
  `exposeAs: ['mcp']`, `api.idempotency.required` (a stream cannot be stored and replayed).
  `@plumbus/api` refuses a manifest entry that makes such an operation idempotent.
- Clients: the generated client (`plumbus ui generate`, `@plumbus/ui`) types the output as the
  fetch `Response` and returns it unread (`await (await downloadInvoicePdf(input)).blob()`, or
  read `response.body`). Partner routes (`@plumbus/api`) send the same bytes, and the OpenAPI
  document describes them as `application/octet-stream`.

## Taking a file (streamed uploads)

(core 0.9.0-beta.17+; generated client: `@plumbus/ui` 0.10.0-beta.7+; partner routes and OpenAPI: `@plumbus/api` 0.4.0-beta.7+.) A capability that takes a file declares one input field `streamedUploadInput({ maxBytes, contentTypes? })`. Its route takes the HTTP body as raw bytes — never JSON, never base64 — and the handler reads the field as an async iterable of chunks while the client sends them:

```ts
import { defineCapability, streamedUploadInput } from '@plumbus/core';
import { z } from '@plumbus/core/zod';

export const attachInvoiceScan = defineCapability({
  name: 'attachInvoiceScan',
  kind: 'action',
  domain: 'billing',
  input: z.object({
    invoiceId: z.string().uuid(),
    file: streamedUploadInput({ maxBytes: 50 * 1024 * 1024, contentTypes: ['application/pdf', 'image/png'] }),
  }),
  output: z.object({ bytes: z.number() }),
  access: { roles: ['accountant'], tenantScoped: true },
  effects: { data: ['Invoice'], events: [], external: ['object-storage'], ai: false },
  handler: async (ctx, input) => {
    let bytes = 0;
    const upload = storage.openWrite(`scans/${input.invoiceId}`);   // your object store
    for await (const chunk of input.file) { bytes += chunk.byteLength; await upload.write(chunk); }
    await upload.close();
    return { bytes };
  },
});
```

- The other input fields come from the `x-plumbus-input` header (base64url of their JSON) or from the query string. Use the header for anything secret: a query string is written to access logs. The generated client always uses the header.
- Nothing is read before authentication, the access policy and `authorize` passed. When the handler starts reading, a `Content-Length` above `maxBytes` answers **413** at once, a body that grows past it stops at the limit (413), a content type outside `contentTypes` answers **415**. `input.file.contentType` and `input.file.contentLength` (when the client sent one) are on the field; `await input.file.bytes()` reads a small upload whole (the limit still applies). Read it once.
- A body the handler does not read to the end is not drained: the connection is closed after the answer.
- Not allowed (refused by `defineCapability`): more than one upload field, `GET`/`DELETE`, a job or event handler, MCP exposure, `api.idempotency.required`.
- The generated client takes the file beside the input: `await attachInvoiceScan({ invoiceId }, { body: file })` (a `File`, `Blob`, `ArrayBuffer` or `Uint8Array`; its type is sent as `Content-Type` unless `contentType` is given). Partner routes (`@plumbus/api`) take uploads the same way, and both OpenAPI documents describe the body as binary with the fields as optional query parameters and the header.
- Tests and in-process callers build a field value with `streamedUpload(source, { contentType, contentLength? })`.

## Access Policies

Every capability **must** declare an access policy. The framework evaluates it before handler execution:

```typescript
access: {
  // Role-based access
  roles: ["admin", "billing_manager"],

  // Scope-based access
  scopes: ["refunds:approve"],

  // Public access (no auth required)
  public: true,

  // Restrict to same tenant
  tenantScoped: true,

  // Service account access (for event handlers)
  serviceAccounts: ["event-worker", "scheduler"],
}
```

Evaluation order:
1. If `public: true` → allow
2. If no authenticated caller (`auth.userId`) → deny
3. If caller matches `serviceAccounts` → allow
4. If `tenantScoped: true` → require `auth.tenantId` and tenant match
5. Check caller has at least one required role
6. Check caller has required scopes

## Effects Declaration

Effects document what a capability does — used by governance and audit:

```typescript
effects: {
  data: ["Order"],                     // Entities written (governance reads this to gate write access)
  events: ["order.updated"],           // Events emitted
  external: ["payment-gateway"],       // External service calls
  capabilities: ["billing.getInvoice"], // Canonical names this capability may invoke via ctx.capabilities.invoke
  ai: false,                           // `true` if the handler calls `ctx.ai.*`
}
```

## Capability-to-capability invocation

Capabilities may **not** import and call another capability's handler directly. The only sanctioned path for synchronous composition is `ctx.capabilities.invoke(name, input)`.

- **Canonical names:** use `<domain>.<capabilityName>` everywhere — e.g. `billing.approveRefund`. The local `name` field in `defineCapability` stays short (`approveRefund`); the framework derives the canonical name from `domain` + `name`.
- **Declared dependencies:** the target must appear in `effects.capabilities`. Undeclared calls, cycles, missing targets, and job targets produce `dependencyViolation` errors at runtime.
- **Full pipeline:** nested calls run through `executeCapability` (static access, input validation, input-aware authorization, approval gate, audit, output validation). The callee inherits the caller's auth, transaction scope, and correlation context.
- **Handler surface:** capability handlers receive `ctx.capabilities.invoke` only. Internal registry invokers are not exposed on `ctx.__runtime` — bypassing the policy layer is not supported. The single exception is framework-internal and not extensible: `stripHandlerRuntime` preserves the full runtime (`invokeCapability`, `resolveCapability`, `invocationEmitScope`) for the built-in `chat.chatConfirmAction`, which must re-enter the pipeline to execute a user-confirmed action. The carve-out is keyed on that exact canonical name, so an application capability can never receive it.
- **Nested events:** when a callee emits via `ctx.events.emit()`, the outbox envelope's `causationId` is set to the caller's canonical capability name (or the executing capability when not nested).
- **Nested audit:** success audit rows for nested `ctx.capabilities.invoke` calls include a `caller` field with the invoking capability's canonical name.
- **Job capabilities** cannot be invoked synchronously — use job dispatch, flows, or events. Flow `capability` steps reject `kind: 'job'` targets at runtime.
- **Idempotent nested calls:** `ctx.capabilities.invoke(name, input, { idempotencyKey })` runs the target once per key and replays its stored result on a retry, using the `idempotencyStore` from the context dependencies (a key without a configured store throws `IdempotencyConfigError`). See [Idempotency](./idempotency.md).
- **Flows remain preferred** for multi-step orchestration. Use `ctx.capabilities.invoke` when you need a callee's result in the same execution path.

```typescript
handler: async (ctx, input) => {
  const invoice = await ctx.capabilities.invoke("billing.getInvoice", {
    id: input.invoiceId,
  });
  // ...
};
```

See [upgrading-capability-names](../upgrading-capability-names.md) when migrating existing apps to canonical names.

## Action-risk tiers and the approval gate

`defineCapability` accepts optional `riskTier` from the action-risk vocabulary (`analytical`, `limited-reversible`, `consequential`, `prohibited`). Omit it and existing capabilities keep working — the gate is a no-op.

Only `consequential` requires a bound, unexpired approval before the handler runs. The approval binds the tenant (`ctx.auth.tenantId`), the flow execution (`ctx.flowId`, unset outside a flow), the canonical capability name, definition version (`version` or `"1"`), and an input digest — another tenant's or execution's approval never matches. A material input or version change invalidates the prior request. After an `approval_pending` wait, execution revalidates authorization through an `AuthorizationProvider` (harness stub; the host supplies the real gate later).

Wire `createApprovalService` / `createMemoryApprovalStore` onto the execution context (`approvals`, optional `authorizationProvider`). `createApprovalService` needs its own `authorization` provider before anyone can decide a request — without one every decision is refused. A human task is never completable by a service principal (`system` / `internal`, `worker` / `scheduler` provider) or an unauthenticated callback.

See [approvals](./approvals.md).

## Transactional outbox

`action` and `eventHandler` capabilities run handler + output validation inside a single database transaction by default so entity writes and `ctx.events.emit()` outbox rows commit or roll back together.

- **Opt out globally:** `execution.transactionalOutbox: false` or `PLUMBUS_TRANSACTIONAL_OUTBOX=false`.
- **Opt out per capability:** `transactional: false` on `defineCapability({ ... })`.
- **When it opens:** at the handler's first write — `ctx.data` mutation, event, durable flow start, job enqueue — not before the handler runs (`execution.transactionBegin: 'lazy'`, the default). A handler that writes nothing holds no connection. Reads before the first write run on the pool, outside the transaction (not observable under `READ COMMITTED`, which is PostgreSQL's default); reads after it run inside. `transactional: 'eager'` (or `execution.transactionBegin: 'eager'`) opens before the handler, as earlier releases did. See [execution lifecycle](../architecture/execution-lifecycle.md#when-the-transaction-opens).
- **Bounded wait:** opening waits at most `execution.transactionAcquireTimeoutMs` (default 10 s) for a pool connection, then fails with `DataPoolAcquireTimeoutError` (HTTP 503, `Retry-After`).
- **Audit in the transaction:** with the default audit service, `ctx.audit.record` and mutation audits write on the transaction's connection (no second pool connection) and commit with the data. A rollback keeps `failure`/`denied` records and drops `success` ones.
- **Auto-excluded:** `kind: 'job'`, `effects.ai: true`, non-empty `effects.external`, and `query` capabilities keep the prior non-transactional behavior.
- **Deferred flow starts:** `ctx.flows.start()` defers until after commit and returns a placeholder execution id with `status: 'pending'`. The start is also written to `flow_start_intents` inside the transaction (core 0.9.0-beta.1+), so a process that dies between commit and start does not lose it: a worker starts any intent still present 30 s after commit (then with backoff up to 5 min) under the same execution id, and a start by execution id is idempotent, so the post-commit start and the recovery never create two executions. Rollback writes nothing. Intent input the flow refuses is logged and dropped; a worker that does not have the flow leaves the intent for one that does. Run `plumbus migrate generate` / `apply` to add the table; without it the start stays post-commit only (a warning says so).
- **Durable job intent:** built-in `ctx.jobs.enqueue()` validates the target/input/access and writes the job record inside the transaction, returning its ID. Publication happens after commit; rollback publishes nothing. A committed publication failure stays pending for worker recovery. See the [stabilization guide](../upgrading-stabilization.md#flows-and-jobs).

See [Upgrading for contract alignment → transactional outbox](../upgrading-contract-alignment.md#1-transactional-outbox-default-on-a1).

## Runtime contract notes

| Area | Behavior |
|------|----------|
| AI security | Active only when `aiProviders.security` is configured; entity registry is merged at bootstrap when enabled |
| Encrypted fields | With `PLUMBUS_ENCRYPTION_KEY` set, repositories reject `findMany`, `aggregate`, and filter queries that target `encrypted: true` string fields |
| Chat action decline | `chatConfirmAction` with `execute: false` is idempotent — already-rejected or missing pending rows return `{ executed: false }` without error |
| KB ranker (K13) | Source-level `defineKnowledgeSource({ ranker })` runs when the provider factory did not declare a ranker; factory ranker wins |
| Context resolver | Per-source timeout (default 5s) aborts hung sources; skipped timeouts emit `ctx.logger.warn` and the turn continues |

## Error Handling

Use structured errors from `ctx.errors`:

```typescript
handler: async (ctx, input) => {
  const user = await ctx.data.User.findById(input.userId);
  if (!user) throw ctx.errors.notFound("User not found");

  if (!ctx.security.hasRole("admin")) {
    throw ctx.errors.forbidden("Admin role required");
  }

  const [existing] = await ctx.data.User.findMany({ email: input.email });
  if (existing) throw ctx.errors.conflict("Email already in use");

  // Validation errors
  if (input.amount < 0) {
    throw ctx.errors.validation("Amount must be positive");
  }

  // Internal errors
  throw ctx.errors.internal("Unexpected state");
}
```

## File Structure Convention

```
app/capabilities/{domain}/{kebab-name}/
├── capability.ts    # Contract (defineCapability)
├── impl.ts          # Handler implementation (optional split)
└── tests/
    ├── {name}.test.ts
    └── fixtures/
```

Hosts that should not assemble the pipeline per call use `createPlumbusRuntime({ capabilities, auth }).invokeCapability("billing.getInvoice", input)`. The facade builds `ctx` internally. See [Execution lifecycle — Host runtime facade](../architecture/execution-lifecycle.md#host-runtime-facade).

The convention is for your own capabilities; discovery registers every capability **exported** from any file under `app/capabilities/`. Exported arrays and plain objects without a `name` are expanded one level, which is how add-ons ship many capabilities at once:

```ts
// app/capabilities/payments.ts
import { payments } from '../payments/index.js';
export const paymentCapabilities = payments.capabilities; // every payments capability the config turns on
```

The same holds for entities, events, flows, prompts, and translations in their directories. A capability exported both alone and in a collection is registered once.

## Generated Types

Running `plumbus generate` produces typed artifacts from capability contracts:

- **`capability-types.ts`** — `Input`/`Output` types inferred from Zod schemas, plus a `CapabilityName` union type
- **`openapi.json`** — OpenAPI 3.1 operations for `exposeAs: ['api']` capabilities whose query parameters, request bodies, and `{ data }`-wrapped 200 responses come from the same Zod schemas. Nullable Zod fields are emitted as `type: ["string", "null"]` (not OpenAPI 3.0 `nullable: true`), and a nullable enum lists `null` among its values

Typed fetch clients and React hooks are not written here. Use `plumbus ui generate`. Re-running `plumbus generate` removes leftover `.plumbus/generated/clients/` files from older releases.

Example generated types for `approveRefund`:

```typescript
// .plumbus/generated/capability-types.ts
export type ApproveRefundInput = {
  refundId: string;
  reason?: string;
};
export type ApproveRefundOutput = {
  refundId: string;
  status: "approved";
  approvedAt: string;
};

export type CapabilityName = "billing.approveRefund" | "billing.getInvoice";
```

The `CapabilityName` type can be used for type-safe capability references (e.g. with `runCapability`).

## MCP exposure (optional)

Capabilities can be exposed to AI agents over MCP without a separate primitive:

```typescript
defineCapability({
  name: "getRefund",
  kind: "query",
  exposeAs: ["mcp"],
  mcp: {
    description: "Look up a refund for support agents",
    agentTags: ["billing"],
  },
  access: {
    serviceAccounts: ["billing-agent"],
    tenantScoped: true,
  },
  // ...
});
```

- Only `exposeAs: ['mcp']` opts in; tags do not grant MCP exposure.
- `job` and `eventHandler` kinds cannot be MCP-exposed.
- `plumbus generate` adds `mcp-manifest.json` and `skills/<domain>/<kebab>.md`.
- Runtime: `plumbus mcp serve` (see [MCP overview](../mcp/overview.md)).

---

## SDK reference

For every `defineCapability` option (including `tags`, `owner`, `audit`, `explanation`, `mcp`, `exposeAs`, and all undocumented advanced flags), see [SDK Reference → defineCapability](../sdk-reference/define-functions.md#definecapability). This page covers the common case; the reference is exhaustive.


## Input-aware authorization

Use the optional `authorize(ctx, input)` phase for current resource ownership and permission
checks that a static `access` policy cannot express. It receives validated input after the
static policy passes, and throws a framework error to refuse. The executor audits denial and
does not invoke the handler. Keep this phase read-only (apart from audit); do not mutate data,
call AI, or consume a one-use approval here. The normal approval gate still owns approval
consumption for the actual operation.

```typescript
authorize: async (ctx, input) => {
  const invoice = await ctx.data.Invoice.findById(input.invoiceId);
  if (!invoice || invoice.accountId !== ctx.auth.userId) {
    throw ctx.errors.forbidden('Invoice not accessible');
  }
},
```

The core HTTP idempotency path refreshes dependencies/session authority and runs this phase
again before replaying a stored result, including after waiting for an in-flight claim. The
mutation handler is never rerun on replay. A role/scope change invalidates reuse of the old
response even when the new role would still pass the static gate. Applications that previously
kept input/resource authorization only in their handlers must move those checks to `authorize`
when using idempotent replies; static `access` alone cannot check domain ownership.

See [API exposure](../api/exposure-model.md) for replay behavior. `authorizeCapability` is also
exported for transports implementing an authorization-only result-delivery phase; it requires
validated input and does not consume approvals or execute a handler.
