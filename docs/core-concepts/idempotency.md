# Idempotency (safe retries)

Clients retry. A partner integration retries after a timeout, an AI agent retries a tool call whose response never arrived, a handler retries a nested call after a transient error. Without protection each retry runs the action again: two charges, two emails, two orders.

Plumbus makes retries safe with **idempotency keys**. The caller sends one key per logical operation and reuses it when retrying. The first call with a key runs and its successful result is stored; a retry with the same key and the same input gets the stored result back instead of running again. HTTP (`@plumbus/api`), MCP (`@plumbus/mcp`) and in-process `ctx.capabilities.invoke` share one mechanism and one store contract, so a key is honored whichever transport the retry arrives on.

## Declaring a policy

Put an `idempotency` policy on the capability. Only `action` and `job` capabilities may declare one (`defineCapability` rejects it on `query` and `eventHandler`).

```typescript
export const chargeCard = defineCapability({
  name: 'chargeCard',
  domain: 'billing',
  kind: 'action',
  idempotency: { mode: 'required', ttl: '24h' },
  input: z.object({ orderId: z.string(), amountCents: z.number().int() }),
  output: z.object({ chargeId: z.string() }),
  access: { roles: ['billing'] },
  // external: ['stripe'] — invoked from a transactional parent, this capability runs outside the
  // parent's transaction, so its keyed result is stored as soon as it succeeds (see below).
  effects: { data: ['Charge'], events: ['billing.charged'], external: ['stripe'], ai: false },
  exposeAs: ['api', 'mcp'],
  api: { operationId: 'chargeCard', method: 'POST', path: '/charges' },
  handler: async (ctx, input) => {
    /* ... */
  },
});
```

| Field | Meaning |
|---|---|
| `mode: 'required'` | Every HTTP or MCP call must carry a key. Calls without one are refused (HTTP `400`, MCP `isError` validation result). |
| `mode: 'optional'` | A key is used when the caller sends one; calls without a key run normally. |
| `ttl` | How long a stored result replays, as `<n>s`, `<n>m`, `<n>h` or `<n>d`. Default: the store's default (24h). |

The policy is validated with Zod and deeply frozen like the rest of the contract.

## How a keyed call runs

`executeIdempotent(capability, ctx, input, { key, store, ttlMs? })` (exported from `@plumbus/core`) wraps `executeCapability`. Every transport goes through it.

1. **Input validation and access** run first. Invalid input or a denied caller never touches the store, and a stored result is never replayed to a caller who has since lost access.
2. **Anonymous callers** cannot hold keys, because a key must be scoped to someone. When the capability's policy is `mode: 'required'` (or, over HTTP, the route requires a key), an anonymous call with a key is refused (`UnauthorizedError`, HTTP `401`, MCP `isError` `unauthorized`). Otherwise — `mode: 'optional'`, or a nested `ctx.capabilities.invoke` of a capability without a policy — the key is ignored and the call runs normally on every transport (see [API exposure model](../api/exposure-model.md#anonymous-guard)).
3. **Claim.** The store key combines the canonical capability name, the tenant ID, the user ID and the caller's key: `billing.chargeCard:<tenantId>:<userId>:<key>`. The input is hashed (SHA-256 of canonical JSON, object key order ignored). Values JSON cannot represent are tagged so they still count: a `Date` hashes as `{ "$date": "<ISO>" }` (`null` for an invalid date), a `bigint` as `{ "$bigint": "123" }`, a `Map` or `Set` as its sorted entries, `NaN`/`Infinity` as `{ "$number": … }`; plain-object keys starting with `$` are escaped, so tagged values never collide with plain data. Other class instances hash through `toJSON()` when they have one. An input that cannot be hashed (a circular reference) fails with a `validation` error before the store is touched; `executeIdempotent` never throws for it.
4. The claim returns one of:

| Claim | Result |
|---|---|
| `new` | The capability runs. A **successful** result is stored; a failure is not stored and the claim is released, so a retry runs again. The claim carries a `leaseToken` that `complete`/`abort` pass back, so only this claim's holder can store or release it. |
| `replay` | The stored result is returned (`replayed: true`) and an audit record is written with `idempotentReplay: true`. |
| `in-flight` | Another call with the key is running: wait for it and return its result. If it fails, the waiter gets a retryable `IdempotencyAbortedError`. If, while it waits, the key ends up holding the result of a different input or principal (the claim expired and was taken over), the waiter gets `IdempotencyConflictError` instead of that result. |
| `conflict` | Same key, different input: `IdempotencyConflictError`, code `idempotency_conflict`, HTTP `409`. |

The same key from **another user or tenant** never collides — it is a different store key and runs independently. Keys longer than 255 characters or empty are refused as validation errors.

### Errors

| Error | Code | HTTP | Retry with the same key? |
|---|---|---|---|
| `IdempotencyConflictError` | `idempotency_conflict` | 409 | No — use a new key for a different operation. |
| `IdempotencyAbortedError` | `conflict` (`metadata.retryable: true`) | 409 | Yes — the first call failed; the retry runs again. |
| `IdempotencyInProgressError` | `conflict` (`metadata.retryable: true`) | 409 | Yes, later — the first call is still running (durable store wait limit hit). |
| `IdempotencyConfigError` | `internal` | 500 | Configuration error (no store, reserved MCP field). |

`retryable` is part of the safe error metadata, so HTTP and MCP clients see it.

### Audit

The original call writes the usual capability audit row. Each replay writes another row under the same audit event (`capability.<domain>.<name>` unless the capability overrides it) with `capability: '<domain>.<name>'`, `outcome: 'success'`, `idempotentReplay: true` and the **original** call's `correlationId`. When the retry has its own correlation ID it is recorded as `replayCorrelationId`. A keyed call without a correlation ID gets one generated, so the original and its replays always share one.

## Transports

| Transport | Key source | Notes |
|---|---|---|
| HTTP (`@plumbus/api`) | `Idempotency-Key` header | `api.idempotency` (inline or manifest) overrides the header name and requiredness. A `required: false` route ignores the key (as in `@plumbus/api` 0.3.1) unless the capability declares an `idempotency` policy. See [API exposure model](../api/exposure-model.md#idempotency). |
| MCP (`@plumbus/mcp`) | `params._meta["dev.plumbus/idempotency-key"]`, else the injected `idempotencyKey` argument | The argument is added to the tool's `inputSchema` and removed before validation and hashing. See [Expose a capability via MCP](../mcp/expose-a-capability.md#idempotent-tools-safe-retries). |
| In-process | `ctx.capabilities.invoke(name, input, { idempotencyKey })` | Uses the store from the context dependencies. See [Execution context](../sdk-reference/execution-context.md#ctxcapabilities). |

Keys are never derived from the input. Two identical requests without a key are two operations; only the caller knows whether a request is a retry.

Because the store key is the canonical capability name plus principal, a key first used over HTTP replays over MCP (and vice versa) when both transports share one store.

## Stores

| Store | Use |
|---|---|
| `createInMemoryIdempotencyStore({ defaultTtlMs?, maxEntries? })` | Development, tests, single-instance. Process-local, lost on restart, bounded (10 000 entries, 24h default TTL). Default for `registerApiRoutes` and the MCP server; both warn once in production. |
| `createPostgresIdempotencyStore(db, options?)` | Production. Durable and shared across instances. Needs the opt-in `idempotencyEntity` table. |

Pass the **same** store to every transport:

```typescript
// app/server.ts
import { createPostgresIdempotencyStore } from '@plumbus/core';

// `plumbus dev` / `plumbus start` / `plumbus mcp serve` call this with the app database and
// wire the store into ctx.capabilities.invoke and the MCP server.
export const idempotencyStore = (db) => createPostgresIdempotencyStore(db);
```

With `createServer` directly, pass `idempotencyStore` in `ServerConfig`; pass it to `registerApiRoutes(app, routeConfig, capabilities, { idempotencyStore })` and `McpServerConfig.idempotencyStore` yourself.

### The durable store

Register the entity so `plumbus migrate` creates the `plumbus_idempotency_key` table — it is **not** a built-in framework table, so apps that don't opt in get no table and no drift warning:

```typescript
import { idempotencyEntity } from '@plumbus/core';

export const entities = [
  // ... your entities ...
  idempotencyEntity,
];
```

How it works:

- **Claim:** `INSERT … ON CONFLICT (store_key) DO NOTHING`, then read the row.
- **Lease:** the holder's row has `lease_expires_at`, refreshed by a heartbeat while the capability runs (`leaseMs`, default 30 s; `heartbeatMs`, default a third of that). If the holding process crashes, the lease expires and the next claim with the **same principal and input** **takes over** the key. A different input or principal is a `conflict`, never a takeover.
- **Lease token:** each claim gets its own `lease_token`. `complete` and `abort` only act on the row whose token matches (`WHERE store_key = … AND lease_token = …`), so a holder whose claim was taken over — in another process or the same one — cannot release or overwrite the new owner's claim. A stale `complete` stores nothing and logs a warning.
- **Waiting:** a duplicate on another instance polls with exponential backoff (`pollIntervalMs` 50 ms doubling to `maxPollIntervalMs` 1 s) for up to `waitTimeoutMs` (default 30 s), then gets a retryable `IdempotencyInProgressError`. A waiter that sees the holder's lease expire gets `IdempotencyAbortedError`. Every row a waiter reads is checked against its own principal and input hash; a row now owned by another input or principal (its record expired between polls and another call took the key) is an `IdempotencyConflictError`, never a replay.
- **Size cap:** results larger than `maxResultBytes` (default 256 KiB of JSON) are returned to the caller but not stored, and the claim is released (a warning is logged). A retry of that operation runs again.
- **TTL:** completed rows replay until `expires_at` (`ttl`, else `defaultTtlMs`, 24h). An expired row is replaced by the next claim of its key; `sweepExpiredIdempotencyKeys(db)` deletes expired rows (and in-flight rows whose lease expired) in bulk and returns the count. Run it periodically, for example from a scheduled flow or a cron job — the worker has no built-in maintenance hook for it.

Leases and expiry use the application servers' clocks; keep them synchronized (NTP).

## Nested calls inside a transaction

What happens to a nested keyed result depends on whether the nested capability runs **inside the parent's transaction**:

- **Shares the parent's transaction** (an `action` or `eventHandler` without `effects.external` or `effects.ai`): the result is stored only **after the parent commits**. If the parent rolls back, the claim is released, so a retry of the whole operation runs the nested capability again instead of replaying a result whose writes were rolled back.
- **Runs outside it** (it declares `effects.external` or `effects.ai`, or is a `query`): its effects already happened and a rollback cannot undo them, so the result is stored **as soon as it succeeds**. A retry of the parent with the same key replays it instead of, for example, charging the card again.

The same key used **twice inside one transaction** (sequentially or concurrently, for a nested capability that shares the transaction) is answered without the store, whose claim stays open until commit: the same input returns the first call's result (`replayed: true`) and runs the capability once; a different input is an `idempotency_conflict`. The pending results are dropped when the transaction commits or rolls back.

## Limitations

- **Not exactly-once.** A key makes a retry return the stored result; it does not make the handler's work and the stored result one atomic step. If the process crashes after the handler's work is committed but before the result is saved, the claim's lease expires and a retry runs the handler again. Handlers with external effects (payments, e-mail, third-party APIs) should also pass their own idempotency key downstream — for example derive one from the operation and pass it as Stripe's `idempotencyKey` — so a rerun is deduplicated by the provider too.
- **MCP tasks:** the task-augmented path for `kind: 'job'` tools (`params._meta.taskMetadata`) strips the key and enforces `mode: 'required'` but does not deduplicate; the inline path does. See [MCP tasks](../mcp/tasks-and-jobs.md).
- Only successful results are stored. A failure followed by a retry runs again — intended, so transient failures can be retried.
- Results over the durable store's size cap are not deduplicated.

## Related

- [Capabilities](./capabilities.md)
- [`defineCapability` reference](../sdk-reference/define-functions.md#idempotency)
- [Deployment: durable idempotency store](../../packages/plumbus-core/instructions/deployment.md#idempotency-store)
