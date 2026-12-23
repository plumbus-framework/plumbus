# Partner API — Core surface

Plumbus capabilities can be exposed to partners on versioned HTTP routes. **Contract and CLI** live in `@plumbus/core`; **runtime server, manifest tooling, OpenAPI export, and test intent** live in `@plumbus/api`.

## Where to read

| Layer | Location |
|-------|----------|
| **Agent recipes (start here when `@plumbus/api` is installed)** | `node_modules/@plumbus/api/instructions/README.md` |
| **Conceptual docs** | `docs/api/` in the monorepo — [overview](../../../docs/api/overview.md), [exposure model](../../../docs/api/exposure-model.md), [manifest](../../../docs/api/manifest.md), [OpenAPI](../../../docs/api/openapi.md) |

## Core responsibilities

- **`exposeAs: ['api']`** on `defineCapability` — opt-in per capability.
- **`kind: 'query'` and `kind: 'action'`** — eligible for partner routes. **`kind: 'eventHandler'`** and **`kind: 'job'`** cannot be API-exposed.
- **`plumbus api validate` / `generate` / `diff` / `test-fixtures validate`** — CLI entry points; dynamic import of `@plumbus/api`.
- **`registerApiRoutes()`** — mount partner routes at app bootstrap (requires `@plumbus/api` install).

`plumbus api validate` exits `1` on hard findings and on error-severity security findings by default (`--no-fail-on-security` reports security findings without failing); pass `--fail-on-governance` to also fail on advisory API governance signals. Details: `node_modules/@plumbus/api/instructions/manifest-and-cli.md`.

Install the runtime when serving partners: `pnpm add @plumbus/api@plumbus-next` (optional peer of `@plumbus/core`, which declares `@plumbus/api` `>=0.4.0-beta.0 <0.5.0` in the core 0.9 beta family; npm `latest` is `0.3.x` in the core 0.8 stabilization family).

## Request ids

Opt-in (core 0.9.0-beta.9+): `export const requestIds = { expose: true };` from `app/server.ts`
(or `createServer({ requestIds: { expose: true } })`). Off by default — answers are unchanged.
With it on, every answer carries `x-request-id`, and every refusal or error body
`error.requestId`. The same id is the Fastify log `reqId`, the capability
audit `correlationId` and `onCapabilityError` `info.requestId`. A caller's well-formed
`x-request-id` / `x-correlation-id` is kept; anything else is replaced by a UUID. Read it in your own
routes with `requestIdOf(request)`; never mint a second id for the same request.

## Declared idempotency on the `/api` surface

A capability that declares `api: { idempotency: { required: true, header: 'Idempotency-Key', ttl?: '24h' } }`
is served by the route generator only with that header present. The key is scoped
`operationId:tenant:user:key`; the same key with the same input replays the first answer, the
same key with different input is refused with `422` and from another principal with `409`
(both `conflict`, `metadata.reason: 'idempotency-conflict'`; before core 0.9.0-beta.1 a
different input was `409` too), a retry while another request holds the key is `409` with
`Retry-After` (`metadata.reason: 'idempotency-in-progress'`, database store), a missing header is `validation`
(`metadata.reason: 'idempotency-key-required'`), and a failed execution releases the key so a
retry executes again. Authorization is evaluated before the header is looked at, so a refused
caller is answered by the executor as always. A caller with no user id (anonymous on a
`public` capability) is refused with `401 unauthorized` (`metadata.reason:
'idempotency-principal-required'`) and nothing runs: such callers share one principal, so a
claim could let one replay another's result (before core 0.9.0-beta.9 they ran unkeyed, with no
at-most-once guarantee). Reads (`GET`) are never keyed. The payload
fingerprint (`hashPayload`) refuses a body nested deeper than `MAX_PAYLOAD_DEPTH` (64 levels)
with `validation` (`metadata.reason: 'payload-too-deep'`) — a pathological body can never take
the hasher down with a `RangeError`.

The store is `RouteGeneratorConfig.idempotencyStore` (`IdempotencyStore`, from
`createServer({ idempotencyStore })` or `export const idempotencyStore` in `app/server.ts` for
`plumbus dev` / `start`); when unset every route registered with one config shares one
`createInMemoryIdempotencyStore()` — correct within a process, lost on restart, and a retry
that reaches another copy runs again. `createServer` warns in `production` and `staging` when
idempotent routes use an in-memory store. The store contract (`claim` / `complete` /
`completeInTransaction` / `abort`, `hashPayload`, `parseIdempotencyTtl`,
`buildIdempotencyStoreKey`, `executeIdempotently`) is exported from `@plumbus/core` and the
in-memory store is re-exported by `@plumbus/api`, whose routes use the server's store unless
given their own.

### Database store (more than one process)

```typescript
// app/server.ts
import { createDatabaseIdempotencyStore } from "@plumbus/core";

export const idempotencyStore = createDatabaseIdempotencyStore(); // leaseMs 60 s, default ttl 24 h
```

Records live in `request_idempotency` on the database the request's capability writes to: the
spine (unqualified) for control-plane requests, `<framework schema>.request_idempotency`
(`core_plumbus` by default, `tenantSchema` option) on the tenant plane under
`requestDataPlane: 'resolved'`. Create the table on every plane: `plumbus migrate generate`
emits `core_plumbus.request_idempotency` in your generated migrations (core 0.9.0-beta.15+,
every stream you generate, an app's own tenant stream included; on the spine the store reads it
there with `spineSchema: 'core_plumbus'`), or use the shipped
`migrations/spine/0001_request_idempotency.sql` (unqualified) /
`migrations/durable-tenant/0003_request_idempotency.sql`, or `requestIdempotencyDdl()` /
`requestIdempotencyDdl('core_plumbus')` copied into your own migration stream.

**Choosing the database per request (`resolveDatabase`).** A host that keeps request
repositories on the control plane (`requestDataPlane: 'control-plane'`) while tenant work runs
on per-tenant databases would otherwise put every stored answer — tenant-private content
included — into the control plane. Tell the store where each request's key goes:

```typescript
export const idempotencyStore = createDatabaseIdempotencyStore({
  resolveDatabase: async ({ principal, auth, plane, database }) => {
    if (!principal.tenantId) return undefined; // the request's own database
    const lease = await dataPlaneResolver.acquire(principal.tenantId, { purpose: 'request' });
    return { database: lease.handle.db, plane: 'tenant', release: () => lease.release() };
  },
});
```

It is called once per request that presents a key, before the claim; `undefined` keeps the
default, a throw refuses the request. `database` is absent when the caller has no request
database to give (a nested `ctx.capabilities.invoke` with an `idempotencyKey`): the resolver
picks one, or the claim is refused (`idempotency-database-missing`) when it returns `undefined`. `plane` picks the schema (`tenantSchema` /
`spineSchema`) unless the target names `schema`. `release` is called once the store has written
the completion or the release (also when the claim is refused or replayed), whichever way the
key came in: `/api` routes, MCP tool calls, `@plumbus/api` partner routes and nested invokes
(core 0.9.0-beta.29; before it only `/api` routes gave the target back). When the target is
not the request's database the completion cannot join the capability's transaction: it is
written right after the capability returns, so a crash between the capability's commit and
that write lets a retry run the capability again once the lease lapses (the gap below).

- **Key:** sha256 of `operationId:tenant:user:key`; also stored: principal id, tenant scope
  (`spine` without a tenant), and a sha256 of the canonical request (input + caller authority).
- **Claim:** one committed statement inserts `in-progress` with a lease (`leaseMs`, default
  60 s). A retry while the lease is live gets `409` + `Retry-After`; a retry after the lease
  lapsed with no completion (the claiming process died, or its transaction rolled back) runs
  the request again.
- **Completion:** for a transactional capability (actions and event handlers, unless
  `transactional: false`, AI or external effects, or the outbox kill switch) it is written
  inside the capability's business transaction (`executeCapability(…, { beforeCommit })`), so
  the business effect and the stored answer commit together or not at all. A handler that never
  opened its (lazily opened) transaction wrote nothing to be atomic with: its completion is
  written after it returned, as for a capability without a transaction. A run whose claim
  was taken over by a retry (it outlived its lease) cannot record its completion: its
  transaction rolls back and it answers `409` (`idempotency-claim-lost`). Make `leaseMs` longer
  than the slowest idempotent capability.
- **Gap — capabilities without a transaction:** the completion is written after the handler
  returned. A crash between the handler's effects and that write leaves the claim to lapse, and
  a retry after the lease runs the capability again. External effects (and these capabilities)
  must carry their own idempotency keys.
- **Failure:** a failed or throwing run deletes its claim, so the caller may retry at once.
- **TTL:** the route's `ttl` (default 24 h). Each store sweeps a database at most once an hour
  (`sweepIntervalMs`) as it claims on it, beside the request and never awaited by it: batches
  of 1000 through the `expires_at` index until no expired record is left, capped at 50
  statements or 5 s (`sweep: { batchSize, maxBatches, maxDurationMs }`); a capped sweep comes
  back after a minute. `sweepExpiredIdempotencyRecords(db, { schemaName, batchSize?,
  maxBatches?, maxDurationMs? })` is exported for a scheduled job (`{ limit }` alone keeps the
  former single statement).
