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
| `ttl` | How long a stored result replays, as `<n>s`, `<n>m`, `<n>h` or `<n>d`. Default: the store's default (24h). `'never'` keeps results forever (core 0.8.12+), so the same key never runs twice; the table then only grows. |
| `commit: 'transactional'` | Core 0.8.12+, `action` only. The result must be stored in the same database transaction as the business writes. See [Stored with the business writes](#stored-with-the-business-writes). |

The policy is validated with Zod and deeply frozen like the rest of the contract.

## How a keyed call runs

`executeIdempotent(capability, ctx, input, { key, store, ttlMs?, hashInput? })` (exported from `@plumbus/core`) uses the same validation, access, execution and audit pipeline as `executeCapability`.

HTTP, MCP and `ctx.capabilities.invoke` pass the input they received to core. HTTP merges path parameters with the body or coerced query first. Core parses that input once and uses the same value for the payload hash and the handler, including defaults, coercions and transforms. Custom transports can still supply a separate `hashInput`. In that case both values must validate. The parsed `hashInput` determines the hash and the parsed `input` goes to the handler. An invalid value fails before a claim or handler execution.

Before claiming the key, core takes a detached snapshot of supported values, including plain objects, arrays, Maps, Sets, Dates, URLs, RegExps and standard binary views within the isolation limits. Binary views are limited to 8,192 elements per view and 16,384 elements per call, with a separate size limit on backing buffers. For values that cannot be detached, such as class instances, custom collections and shared buffers, core preserves object identity and checks the execution input hash again immediately before the handler runs. Do not mutate these values while the call is in flight. Core rechecks access before executing or replaying a result.

**Upgrading HTTP callers.** Earlier versions of `@plumbus/api` passed already-parsed input for execution and raw input for hashing. If a transform ran twice, new calls can produce different results. The hash is unchanged, so a retry still replays the original stored result until expiry, including indefinitely for `ttl: 'never'`. Review affected operations before rollout and keep the original key for retries. A fresh key starts a new operation and can repeat side effects.

1. **Input validation and access** run first. Invalid input or a denied caller never touches the store, and a stored result is never replayed to a caller who has since lost access.
2. **Anonymous callers** cannot hold keys, because a key must be scoped to someone. When the capability's policy is `mode: 'required'` (or, over HTTP, the route requires a key), an anonymous call with a key is refused (`UnauthorizedError`, HTTP `401`, MCP `isError` `unauthorized`). Otherwise — `mode: 'optional'`, or a nested `ctx.capabilities.invoke` of a capability without a policy — the key is ignored and the call runs normally on every transport (see [API exposure model](../api/exposure-model.md#anonymous-guard)).
3. **Claim.** The store key combines the canonical capability name, the tenant ID, the user ID and the caller's key as a JSON array: `["billing.chargeCard","<tenantId>","<userId>","<key>"]` (a missing tenant or user is `null`). JSON escaping keeps the parts apart, so user `acct` with key `east:order42` and user `acct:east` with key `order42` are different keys. The parsed input is hashed with an injective, type-tagged encoding (see [Payload hash](#payload-hash)): two inputs share a hash only when they are the same value. An input that cannot be hashed at all (a circular reference, a throwing or endlessly nested `toJSON()`, inputs earlier releases refused too) fails with `IdempotencyPayloadError` (`validation`, HTTP 400) before the store is touched and without running the capability; `executeIdempotent` never throws for it.
4. The claim returns one of:

| Claim | Result |
|---|---|
| `new` | The capability runs. A **successful** result is stored; a failure is not stored and the claim is released, so a retry runs again. The claim carries a `leaseToken` that `complete`/`abort` pass back, so only this claim's holder can store or release it. |
| `replay` | The stored result is returned (`replayed: true`) and an audit record is written with `idempotentReplay: true`. A result replayed from the Postgres store has the original's types (see [result encoding](#the-durable-store)). |
| `in-flight` | Another call with the key is running: wait for it and return its result. If it fails, the waiter gets a retryable `IdempotencyAbortedError`. If, while it waits, the key ends up holding the result of a different input or principal (the claim expired and was taken over), the waiter gets `IdempotencyConflictError` instead of that result. |
| `conflict` | Same key, different input: `IdempotencyConflictError`, code `idempotency_conflict`, HTTP `409`. |

The same key from **another user or tenant** never collides — it is a different store key and runs independently. Keys longer than 255 characters or empty are refused as validation errors.

### Stored with the business writes

Core 0.8.12+. When the capability runs in a database transaction and the store can write through it, the result is stored **inside that transaction**. The business writes and the stored result then commit or roll back together, on HTTP, MCP and `ctx.capabilities.invoke` alike:

- A crash before the commit leaves neither; a retry runs once the lease has expired.
- A crash after the commit leaves both; a retry gets the stored result at once.
- A call whose claim was taken over while it ran (its lease expired) rolls back with a retryable `IdempotencyClaimLostError`, so only the new holder's work stands.

`createPostgresIdempotencyStore` does this by itself when the app's transaction can reach its table. A store on another database, and the in-memory store, store the result right after the commit, as before.

That fallback is silent. For a ledger, demand the guarantee:

```typescript
idempotency: { mode: 'required', commit: 'transactional', ttl: 'never' }
```

A capability declared this way is refused, instead of run without the guarantee:

| When | What is refused |
|---|---|
| `defineCapability` | A `job`, `transactional: false`, or external or AI effects: those run outside a transaction. |
| Startup (`createServer`, `registerApiRoutes`, the MCP server) | No store, an in-memory store, or one without `completeInTransaction`; for `createServer` also `execution.transactionalOutbox: false`: `IdempotencyConfigError`. |
| A keyed call | No transaction in this context (or, for a nested call, an app's own transaction runner without the `deferred` and `rollback` callbacks), a store the transaction cannot reach, or a result over `maxResultBytes`. The work rolls back. |
| An MCP call | Different keys in `_meta` and the `idempotencyKey` argument. |

A nested strict call that fails takes its caller's transaction with it, even when the caller catches the error: its writes would otherwise be committed without a stored result.

The routes core generates (`/api/<domain>/<name>`) ignore `Idempotency-Key`, except for these capabilities: they read the header and, with `mode: 'required'`, answer `400` without it. Flow steps, event handlers and jobs call capabilities without a key; there the flow engine and the queues decide what runs again.

It covers database work only. A payment or an e-mail still needs its own key at the provider.

**Custom stores** opt in by implementing `completeInTransaction(transaction, key, result, options)`. Return `false`, without having written anything, when the transaction or the result cannot be used; throw `IdempotencyClaimLostError` when the claim is no longer yours. After `true`, the caller still ends the claim: `complete` with `completedInTransaction: true`, or `abort` after a rollback.

### Payload hash

`hashIdempotencyPayload(value)` streams the UTF-8 canonical encoding directly into SHA-256 (byte-for-byte identical to hashing the domain tag `plumbus.idempotency.payload.v2`, a NUL byte and `canonicalIdempotencyJson(value)`), returning **exactly 64 lowercase hex characters with no prefix** — the same width as earlier releases, so a custom `IdempotencyStore` with a `char(64)` / `varchar(64)` payload-hash column keeps working. `IDEMPOTENCY_PAYLOAD_HASH_VERSION` (`'v2'`) names the scheme; it is not part of the hash. The hash covers the input **after** schema parsing, so transforms, defaults and coercion count. Every value is encoded as a JSON array whose first item is its type:

| Value | Encoding | Notes |
|---|---|---|
| `null` / `undefined` | `["null"]` / `["undef"]` | Distinct from each other and from strings. |
| boolean | `["bool",true]` | |
| number | `["num","1.5"]` | Shortest round-trip form. `NaN`, `Infinity`, `-Infinity` are tagged values. **`-0` is encoded as `0`**: JSON transports cannot carry `-0`, so an HTTP or MCP retry must hash the same as the in-process call. |
| string / bigint | `["str","…"]` / `["bigint","123"]` | `10n`, `10` and `"10"` all differ. |
| `Date` | `["date","<epoch ms>"]` | An invalid date is `"NaN"`. |
| array | `["arr",…items]` | A hole is `["hole"]`, distinct from an `undefined` item, from `null` and from a shorter array. |
| plain object (`Object.prototype` or `null` prototype) | `["obj",["key",<value>],…]` | Keys sorted. A key holding `undefined` is **kept**, so `{ note: undefined }` differs from `{}`. |
| `Map` / `Set` | `["map",["entry",<k>,<v>],…]` / `["set",…]` | Entries sorted by their encoding, so insertion order does not matter. |
| binary: `ArrayBuffer`, `SharedArrayBuffer`, typed arrays, `Buffer`, `DataView` | `["bytes","<type>","<base64>"]` | `<type>` is the view's constructor name, so a `Uint8Array`, a `Buffer`, an `Int8Array` and a plain array of the same numbers all differ. Only the bytes the view covers count. |
| `URL` | `["url","<href>"]` | Normalized `href`; differs from the same string. |
| `RegExp` | `["regexp","<source>","<flags>"]` | `lastIndex` is ignored. |
| other class instance with a callable `toJSON()` (own or inherited, e.g. a decimal type) | `["tojson","<constructor name>",<encoding of toJSON()>]` | The class name keeps `Decimal("1.5")` apart from `"1.5"` and from another class with the same `toJSON()`. Two instances of one class hash the same when their `toJSON()` results are equal, so `toJSON()` must capture everything that makes the value distinct. |
| boxed primitive (`new String('x')`, `Object(1n)`) | `["boxed","<String\|Number\|…>",<encoding of valueOf()>]` | Differs from the primitive itself. |
| other class instance **without** `toJSON()` (`Blob`, `File`, a custom class, `WeakMap`, `Promise`) | `["instance","<constructor name>",["key",<value>],…]` | Its own enumerable properties, like a plain object, tagged with the class name so it differs from a plain object with the same properties. **Residual:** state outside own enumerable properties — private `#fields`, internal slots such as a `Blob`'s bytes — is not hashed, as in earlier releases, so two instances differing only there share a hash. Give such a class a `toJSON()` (or transform it to bytes/a string in the schema) when that matters. |
| function / symbol | `["fn"]` / `["sym",<description>]` | No longer hash like `undefined`. A function's code and a symbol's identity beyond its description are not hashed. |
| enumerable symbol keys of an object | trailing `["symkeys",["sym",<description>,<value>],…]` | Present only when the object has such keys, so other objects encode unchanged. |

Rejected with `IdempotencyPayloadError` (`metadata.reason` `unsupported_type`, `circular` or `too_deep`; `metadata.path` such as `$["items"][0]` locates the value, which is never included) — only inputs that earlier releases could not hash either (apart from finite `toJSON()` chains of 1,024 or more levels, which version 1 hashed) (they failed with a plain `validation` error):

- circular references, including a `toJSON()` that returns its own object or an ancestor (`circular`);
- `toJSON()` results nested more than 1,024 deep (`too_deep`) — a `toJSON` that returns a fresh object with its own `toJSON` every time;
- a `toJSON()` that throws (`unsupported_type`).

`hashIdempotencyPayload` and `canonicalIdempotencyJson` keep their names and return the version 2 encoding: they are what core itself writes, so code that calls `store.claim(key, hashIdempotencyPayload(input), …)` next to `executeIdempotent` stays consistent with it. `@plumbus/api`'s deprecated `hashPayload` alias follows.

**Upgrading from core 0.8.9 or earlier (version 1 hashes).** Earlier releases stored the SHA-256 of bare JSON. Version 2 hashes a domain tag and a NUL byte first, and JSON text never contains a raw NUL, so a version 2 hash never equals a version 1 hash (short of a SHA-256 collision) even though both are 64 hex characters. Nothing inspects the hash's format. When a claim conflicts on the payload, `executeIdempotent` claims once more with the input's version 1 hash (computed byte-for-byte as before). That second claim can only match a row stored with a version 1 hash — a version 2 row never equals a version 1 hash — so a key claimed or completed before the upgrade replays its result, waits for an in-flight call, or takes over a crashed claim exactly as before the upgrade, and a key whose stored input differs is still a conflict. The first match logs one warning per store. **Residual:** for these pre-upgrade records only, inputs version 1 merged (for example `{}` and `{ note: undefined }`) still match until the record expires (its TTL; an abandoned in-flight claim until it is swept). Conversely, for non-detachable inputs that can execute user code during hashing or cannot be verified statically (accessor getters, callable `toJSON()`, custom `Array.prototype.map()`, `Map`/`Set`/built-in subclasses, tagged binaries such as `Buffer`s with symbol keys or typed arrays with enumerable extra properties, cross-realm objects, `Error` instances, user `Proxy` objects, functions, boxed primitives, or graphs nested deeper than 512), cross-version fallback is deliberately skipped (failing closed to the primary hash version) so user hooks are never invoked twice or replayed inconsistently across versions; pure static non-detachable objects (such as ordinary class instances and untagged binary views of any size) still support cross-version replay. Version 2 records never match through the fallback.

**Direct callers.** `hashIdempotencyPayload` / `canonicalIdempotencyJson` return version 2 values. App code that stored its own hashes from earlier releases can compare them with `legacyIdempotencyPayloadHash` (exported from `@plumbus/core/sdk`), which reproduces the version 1 hash byte for byte.

**Rolling upgrades.** Instances on 0.8.9 or earlier recognise only version 1. While they share the store with upgraded ones, a key first handled by an upgraded instance and retried on an old one gets `idempotency_conflict` (never a second run). To avoid that window, set `PLUMBUS_IDEMPOTENCY_HASH_VERSION=v1` on the upgraded instances for the duration of the rollout: they then write version 1 hashes (old instances replay them) and still read version 2 ones; a warning is logged once per store. Remove the variable once no instance on 0.8.9 or earlier remains — until then new records get the version 1 collisions. The same applies in reverse when rolling back to 0.8.9 or earlier: records written with version 2 conflict there until they expire.

### Errors

| Error | Code | HTTP | Retry with the same key? |
|---|---|---|---|
| `IdempotencyConflictError` | `idempotency_conflict` | 409 | No — use a new key for a different operation. |
| `IdempotencyAbortedError` | `conflict` (`metadata.retryable: true`) | 409 | Yes — the first call failed; the retry runs again. |
| `IdempotencyInProgressError` | `conflict` (`metadata.retryable: true`) | 409 | Yes, later — the first call is still running (durable store wait limit hit), or the durable store did not answer within `acquireTimeoutMs` (`metadata.reason: 'idempotency_store_unavailable'`). |
| `IdempotencyClaimLostError` | `conflict` (`metadata.retryable: true`) | 409 | Yes — another call took the key over; the retry gets its result. This call's work was rolled back. |
| `IdempotencyPayloadError` | `validation` | 400 | No — the input cannot be hashed (circular reference, a `toJSON()` that throws, too-deep `toJSON()` chain). The capability did not run. |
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

Because the store key is the canonical capability name plus principal, and the hash covers one parse of the input each transport received, a key first used over HTTP replays over MCP (and vice versa) when both transports share one store.

## Stores

| Store | Use |
|---|---|
| `createInMemoryIdempotencyStore({ defaultTtlMs?, maxEntries? })` | Development, tests, single-instance. Process-local, lost on restart, bounded (10 000 entries, 24h default TTL). Uses an indexed binary min-heap for O(k log N) expiry pruning (skipping permanent records) and an intrusive doubly-linked FIFO list for O(1) completion-order eviction while never evicting in-flight claims. Default for `registerApiRoutes` and the MCP server; both warn once in production. |
| `createPostgresIdempotencyStore(db, options?)` | Production. Durable and shared across instances. Needs the opt-in `idempotencyEntity` table. |

Pass the **same** store to every transport, and give the Postgres store **its own small connection pool**:

```typescript
// app/server.ts
import { createPostgresIdempotencyStore } from '@plumbus/core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

// `plumbus dev`, `plumbus start`, `plumbus worker` and `plumbus mcp serve` call this factory (with the app
// database, unused here) and wire the store into ctx.capabilities.invoke and the MCP server.
// `url` is the app's database.
export const idempotencyStore = () =>
  createPostgresIdempotencyStore(drizzle(postgres(url, { max: 2 })));
```

Why a separate pool: a keyed nested call whose capability runs **outside** its parent's transaction (it declares `effects.external` or `effects.ai`) claims its key while the parent's transaction holds a connection. On the app's pool that claim needs a second connection; when the pool has none free (a pool of one, or every connection held by a parent) it would wait for one forever. With its own pool the store never competes with the transactions it serves. Without one, the store still does not hang: each query gives up after `acquireTimeoutMs` (below) with a retryable error.

Jobs, event handlers and flow steps use this store for keyed `ctx.capabilities.invoke` calls. Colocated workers share the API's store instance. Separate processes need a shared durable store to replay each other's keys. For a custom worker pool, pass the resolved store as `createWorkerPool({ idempotencyStore, ... })`.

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
- **Result encoding:** results are stored with a tagged codec, so a replay has the original's types: `Date`, `bigint`, `Map`, `Set`, `NaN`/`±Infinity` and `undefined` (also as an object property or array item) come back as themselves, not as strings or `null`. It tags `$date`, `$bigint`, `$map`, `$set`, `$number` and `$undefined`, escapes plain keys starting with `$`, and keeps key and entry order. (It is a separate codec from the [payload hash](#payload-hash).) `encodeIdempotencyResult` / `decodeIdempotencyResult` are exported for custom stores and always return fresh, mutation-isolated copies so callers and custom in-memory stores never alias mutable result objects. Other class instances are stored through `toJSON()` when they have one, else as their enumerable properties (plain objects ignore non-enumerable `toJSON`).
- **Unstorable results:** a result that cannot be encoded (a circular reference) is returned to the caller but not stored; the claim is released and a warning is logged, so a retry runs again. The heartbeat keeps the claim alive until the result is written or released.
- **Size cap:** results larger than `maxResultBytes` (default 256 KiB of encoded JSON) are returned to the caller but not stored, and the claim is released (a warning is logged). A retry of that operation runs again.
- **Bounded waits:** every claim, complete and abort query on the store's database settles within `acquireTimeoutMs` (default 10 s, connection acquisition included) or fails with a retryable `IdempotencyInProgressError` (`reason: 'idempotency_store_unavailable'`) instead of hanging. A failed release after a failed call is only logged; the caller gets the call's own failure. A claim insert that lands after its caller gave up leaves an in-flight row that nobody holds; it expires after `leaseMs`, and until then a retry of that key waits on it and then gets a retryable error.
- **Claims inside a transaction:** a keyed nested call that shares its parent's transaction writes its claim through that transaction's connection (`claim(…, { transaction })`), so it needs no second connection; see [below](#nested-calls-inside-a-transaction).
- **TTL:** completed rows replay until `expires_at` (`ttl`, else `defaultTtlMs`, 24h). An expired row is replaced by the next claim of its key; `sweepExpiredIdempotencyKeys(db)` deletes expired rows (and in-flight rows whose lease expired) in bulk and returns the count. Run it periodically, for example from a scheduled flow or a cron job — the worker has no built-in maintenance hook for it.

Leases and expiry use the application servers' clocks; keep them synchronized (NTP).

## Nested calls inside a transaction

What happens to a nested keyed result depends on whether the nested capability runs **inside the parent's transaction**:

- **Shares the parent's transaction** (a transactional `action` or `eventHandler`). The result is stored **in the parent's transaction** when the store can (core 0.8.12+), else right **after the parent commits**. If the parent rolls back, the claim is released, so a retry of the whole operation runs the nested capability again instead of replaying a result whose writes were rolled back. The Postgres store writes this claim through the parent's transaction (the store contract's optional `transaction` claim option; stores that cannot use it, like the in-memory one, ignore it): it uses the connection the parent already holds and becomes visible to other instances when the parent commits. A rollback removes it with the parent's writes. Storing the result after commit uses the store's own database. Until the parent commits, the same key arriving on another instance waits in Postgres on the uncommitted claim (bounded by that store's `acquireTimeoutMs`). The claim's lease counts from when it was written, so if the parent's transaction runs longer than `leaseMs` the claim commits already expired; the result is stored right after commit, and until then another caller with the same input could take the key over.
- **Runs outside it** (external or AI effects, `transactional: false`, or a `query`). The child uses the ordinary data, event, flow and job services. Its effects survive a parent rollback and the result is stored **as soon as it succeeds**. A retry of the parent with the same key replays it instead of, for example, charging the card again.

An independent child cannot see uncommitted parent writes. Its database work may need another connection and can block on locks the parent holds. Avoid invoking it against rows the parent is changing. When upgrading, check mixed external and database actions for any reliance on those uncommitted writes. Reconcile previous effects before retrying an operation whose stored success might outlive rolled-back writes.

The same key used **twice inside one transaction** (sequentially or concurrently, for a nested capability that shares the transaction) is answered without the store, whose claim stays open until commit: the same input returns the first call's result (`replayed: true`) and runs the capability once; a different input is an `idempotency_conflict`. The pending results are dropped when the transaction commits or rolls back.

## Limitations

- **Not exactly-once for work outside the database.** Database work and the stored result are one atomic step only when the result is [stored with the business writes](#stored-with-the-business-writes). Otherwise, if the process crashes after the handler's work is committed but before the result is saved, the claim's lease expires and a retry runs the handler again. Handlers with external effects (payments, e-mail, third-party APIs) should also pass their own idempotency key downstream — for example derive one from the operation and pass it as Stripe's `idempotencyKey` — so a rerun is deduplicated by the provider too.
- **MCP tasks:** the task-augmented path for `kind: 'job'` tools (`params._meta.taskMetadata`) strips the key and enforces `mode: 'required'` but does not deduplicate; the inline path does. See [MCP tasks](../mcp/tasks-and-jobs.md).
- Only successful results are stored. A failure followed by a retry runs again — intended, so transient failures can be retried.
- Results over the durable store's size cap are not deduplicated.

## Related

- [Capabilities](./capabilities.md)
- [`defineCapability` reference](../sdk-reference/define-functions.md#idempotency)
- [Deployment: durable idempotency store](../../packages/plumbus-core/instructions/deployment.md#idempotency-store)
