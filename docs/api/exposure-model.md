# API Exposure Model

Partner HTTP exposure uses the same `exposeAs` pattern as MCP: you opt in per capability with `exposeAs: ['api']` and attach an `api` metadata block that describes how the capability maps to HTTP.

The capability contract (Zod schemas, `access`, `handler`) remains the source of truth. The `api` block and optional manifest entry only control **projection** — route path, method, documented scopes, idempotency, and test fixtures.

**Previous:** [overview.md](./overview.md) · **Next:** [manifest.md](./manifest.md)

---

## When to expose a capability over the partner API

Expose a capability when:

- External systems (not your own UI) need a stable, versioned HTTP contract.
- You want OpenAPI and compatibility diff generated from the same Zod schemas as runtime validation.
- Partners need documented OAuth scopes and optional test-intent fixtures.

Do **not** expose when:

- Only your Next.js app calls the capability — use convention routes.
- The capability is a background `job` or an `eventHandler` — these kinds are rejected at `defineCapability()` time.
- You only need AI agent access — use [`exposeAs: ['mcp'`](../mcp/expose-a-capability.md) instead.

---

## Basic example

```typescript
defineCapability({
  name: 'getRefund',
  kind: 'query',
  domain: 'billing',
  exposeAs: ['api'],
  api: {
    operationId: 'getRefund',
    method: 'GET',
    path: '/refunds/{refundId}',
    stability: 'stable',
    auth: { scopes: ['refunds:read'] },
  },
  input: z.object({ refundId: z.string() }),
  output: z.object({ id: z.string(), amount: z.number() }),
  access: { roles: ['partner'], scopes: ['refunds:read'], tenantScoped: true },
  effects: { data: ['Refund'], events: [], external: [], ai: false },
  handler: async (ctx, { refundId }) => ctx.data.Refund.byId(refundId),
});
```

Partners call `GET /api/v1/refunds/{refundId}` (when `basePath` is `/api/v1`). The handler is identical to what convention routes would invoke.

---

## Eligible capability kinds

`defineCapability()` validates exposure at definition time:

| Kind | API exposure | Notes |
|---|---|---|
| `query` | Allowed | Typically mapped to `GET` with query parameters for non-path input fields. |
| `action` | Allowed | Use `POST`, `PATCH`, `PUT`, or `DELETE`. An action over `GET` is not covered by cookie CSRF checks: `registerApiRoutes()` refuses it by default (`rejectActionsOverGet: false` only warns) (see [structure-policy](./structure-policy.md#rule-mutation-over-get)). |
| `eventHandler` | **Rejected** | `eventHandler cannot be exposed via API` |
| `job` | **Rejected** | `job cannot be exposed via API` — jobs use async convention routes with `202` semantics; they are not part of the partner contract layer. |

There is no `api.expose` boolean. `exposeAs: ['api']` is the only opt-in flag, and an `api` block with `operationId`, `method`, and `path` is required when exposure is enabled.

---

## The `api` metadata block

All fields are defined on `ApiExposureConfig` in `@plumbus/core` and validated by Zod at `defineCapability()` time.

| Field | Required | Purpose |
|---|---|---|
| `operationId` | Yes | Stable identifier for OpenAPI and audit events (`api.{operationId}`). Idempotency keys are scoped by the canonical capability name instead (core 0.8.8+). |
| `method` | Yes | `GET`, `POST`, `PATCH`, `PUT`, or `DELETE`. |
| `path` | Yes | Route-relative path with `{param}` tokens (e.g. `/refunds/{refundId}`). |
| `stability` | No | `experimental`, `beta`, `stable`, `deprecated`, or `internal`. `deprecated` sets OpenAPI `deprecated: true`. |
| `auth.scopes` | No | OAuth scopes documented and enforced at runtime. |
| `idempotency` | No | `{ required, header, ttl? }` for mutating operations — overrides the header name and requiredness of the capability's `idempotency` policy over HTTP. Without either, the route is not idempotent. Without `ttl`, the default in-memory store keeps records for 24h (`createInMemoryIdempotencyStore({ defaultTtlMs })`); pass a durable shared `idempotencyStore` (`createPostgresIdempotencyStore(db)`) to `registerApiRoutes()` in multi-instance production. See [Idempotency](#idempotency). |
| `test` | No | Test-intent configuration (see [test-intent](./test-intent.md)). |
| `docs` | No | `summary`, `description`, `tags` overrides for OpenAPI/Markdown. |
| `deprecation` | No | `sunset`, `replacement` operationId for deprecated operations. |

### Mutating operation with idempotency

```typescript
api: {
  operationId: 'approveRefund',
  method: 'POST',
  path: '/refunds/{refundId}/approve',
  auth: { scopes: ['refunds:write'] },
  idempotency: {
    required: true,
    header: 'Idempotency-Key',
    ttl: '24h',
  },
},
```

---

## Precedence: inline vs manifest

Exposure metadata can live inline on the capability or be overridden per entry in `api.yaml`. Resolution is implemented in `resolveExposure()`:

1. **Capability contract** defines schemas, `exposeAs: ['api']`, and the inline `api` block (required).
2. **Inline `api` metadata** is the default projection when no manifest entry exists for that capability.
3. **Manifest entries** override route-level fields for the named API product: `operationId`, `method`, `path`, `stability`, `auth`, `idempotency`, `test`, `docs`, `deprecation`.
4. A manifest **cannot** expose a capability that lacks `exposeAs: ['api']` — validation fails with `manifest.capability-not-exposed`.

Manifest entries are keyed by `capability: <domain>.<name>` (e.g. `billing.getRefund`).

When `./api.yaml` is missing, `buildDefaultManifest()` synthesizes a manifest from all API-exposed capabilities with `basePath: /api/v1`.

---

## HTTP auth semantics

Partner routes use the same `RouteGeneratorConfig` as convention routes. When `createServer({ authenticationRuntime })` is configured, `requestAuthenticator` is set and partner routes honor it — including `@plumbus/auth` cookie sessions. Without `requestAuthenticator`, the runtime falls back to JWT `authAdapter` only.

> **Runtime floor:** session auth on partner routes requires `@plumbus/core` **≥ 0.6.9** (it imports `buildAuthenticationRequest`, added in core 0.6.9). `@plumbus/api` 0.1.4 fails to load on older cores.

### Browser cookie session vs machine JWT

| Client | How it authenticates | How `ctx.auth` is populated |
|---|---|---|
| First-party browser (SPA) | Session cookie from `@plumbus/auth` (`/auth/*`), plus `X-CSRF-Token` + matching `Origin` on mutating methods | Session principal → `userId`, roles, scopes, and `tenantId` when `resolveAuthorization` (or session binding) provides it |
| Machine / BFF / partner | `Authorization: Bearer …` via `authAdapter` (or composite bearer when `createAuthRuntime(config, { bearer })` is used) | JWT / adapter claims → same `AuthContext` shape |

Bearer wins over cookie when both are present (`createCompositeRequestAuthenticator`). Apps do **not** need to mint a partner JWT for first-party browser callers once `authenticationRuntime` is wired through `createServer` / `registerApiRoutes`.

Session-bound `tenantId` becomes `ctx.auth.tenantId` for `tenantScoped` entities the same way JWT `tenant_id` claims do on the adapter path. Product-specific tenant selection stays in `@plumbus/auth` resolvers; partner routes only map the authenticated principal into `ctx.auth`.

### Outcomes

| Situation | HTTP status | Error code |
|---|---|---|
| Missing credentials on a non-public endpoint (no Bearer, no valid session) | 401 | `unauthenticated` |
| `Authorization` present but adapter / bearer auth fails | 401 | `unauthenticated` |
| Session present but CSRF / Origin check fails (mutating methods) | 403 | `csrf_failed` |
| Authentication backend temporarily unavailable | 503 | `authentication_unavailable` |
| Authenticated but `evaluateAccess` denies | 403 | `forbidden` |
| Authenticated but missing required scope | 403 | `missing_scope` |

Public capabilities (`access.public: true`) allow anonymous access when no credentials are sent. If a caller **does** send `Authorization`, it must still authenticate successfully. Stale session cookies may be cleared via `Set-Cookie` when the authenticator returns `anonymous` with a clear header.

---

## Scope enforcement

Runtime and OpenAPI use the **union** of `api.auth.scopes` and `access.scopes`:

```typescript
// requiredApiScopes(resolved.auth?.scopes, cap.access?.scopes)
// → unique merge of both arrays
```

If either side declares `['refunds:read', 'billing:read']` and the other declares `['refunds:read']`, the caller needs all three unique scopes. Document scopes in both places when partner-facing scope names differ from internal access policy names.

---

## Path parameters

Path template tokens must map to fields on the capability `input` Zod object:

- `{refundId}` in `/refunds/{refundId}` requires `refundId` on `input`.
- Duplicate `{param}` tokens in the same path are rejected (`manifest.path-param-collision`).
- Unmapped tokens fail validation (`manifest.path-param-unmapped`).
- At runtime, path params are merged into the parsed input; conflicting values between path and body/query raise a validation error.

See [manifest.md](./manifest.md) for the full path-param error catalog.

---

## Idempotency

HTTP routes share the framework idempotency mechanism with MCP and `ctx.capabilities.invoke` — see [Idempotency](../core-concepts/idempotency.md) for the full model. `registerApiRoutes` routes keyed requests through core `executeIdempotent`.

### Which routes are idempotent

| Capability `idempotency` policy | `api.idempotency` (inline or manifest) | HTTP behavior |
|---|---|---|
| — | — | Not idempotent; the header is ignored. |
| `{ mode, ttl? }` | — | Key from the `Idempotency-Key` header; required when `mode: 'required'`. TTL from the policy. |
| any | `{ required: true, header, ttl? }` | Key required, from `header`. TTL from `api.idempotency.ttl`, else the policy. Same as `@plumbus/api` 0.3.1. |
| — | `{ required: false, header, ttl? }` | Not idempotent; the header is ignored and every request runs (same as 0.3.1). |
| `{ mode, ttl? }` | `{ required: false, header, ttl? }` | Key optional, from `header`; the capability policy makes a sent key count. TTL from `api.idempotency.ttl`, else the policy. |

With `required: true` (or `mode: 'required'` and no `api.idempotency`) a request without the header gets `400 validation_failed` (`Missing required header: …`). On a route where the key is optional and the capability declares a policy, a request from an authenticated caller that sends the key is deduplicated and one that doesn't runs normally. A `required: false` route on a capability **without** a policy ignores the header entirely, so clients that send it on every request see no change from 0.3.1.

### Key scoping

Store keys are built from the **canonical capability name**, not the HTTP `operationId`:

```
["{domain}.{capabilityName}","{tenantId}","{userId}","{idempotencyKey}"]
```

(a JSON array; a missing tenant or user is `null`). So the same key over HTTP and over MCP (sharing one store) refers to the same operation. The payload hash covers one parse of the input the route received (path params merged with the body, or the coerced query), as over MCP, so the retry replays even when the input schema transforms values; the handler gets the same input as a call without a key. `@plumbus/api` 0.3.1 keyed by `operationId` and stored the canonical JSON of the payload instead of its SHA-256 hash, so entries written by 0.3.1 — in any store, including a custom durable `IdempotencyStore` — are never found again after the upgrade. A request that was in flight, or a retry of one that completed, across the upgrade runs the handler again; let in-flight retries drain before upgrading if that matters. The same key from another user or tenant is a different store key and runs independently (cross-principal reuse on stores keyed per-key returns `409 idempotency_conflict`).

Reuse of a key with a different payload hash returns `422 idempotency_conflict` (`Idempotency key reused with different payload`; `409` before `@plumbus/api` 0.4.0-beta.1). Keys must be 1–255 characters. A retry while another request — possibly on another server copy — holds a live claim on the key returns `409 idempotency_in_progress` with `Retry-After` (database store).

### Anonymous guard

When `idempotency.required` (or `mode: 'required'`) is true, the caller must have a `userId`. For anonymous or tenant-only callers:

- **Key required** (`required: true` or `mode: 'required'`): a request without the header gets `400`; a caller without a `userId` — anonymous, or a tenant-only principal — receives **`401 unauthenticated`** before the idempotency store is consulted, even on otherwise-public endpoints. Such callers share one principal key, so a claim could not keep one caller from replaying another's result. The core `/api` convention routes apply the same rule (`401 unauthorized`, `metadata.reason: 'idempotency-principal-required'`).
- **Key optional:** for anonymous callers the header is ignored and the handler runs normally, as for a request without it. Public routes keep working for clients that always send `Idempotency-Key`; anonymous requests are not deduplicated.

### Current authorization on partner replays

Before a stored result is returned, `registerApiRoutes()` runs the capability's current access policy and its input-aware `authorize` for this request (also after waiting on an in-flight duplicate); the handler does not run again. A caller who would be refused now gets that refusal (`403 forbidden`, …), not the stored result. The payload fingerprint includes the caller's normalized roles and scopes, so the same key presented under different authority is `422 idempotency_conflict`, never a replay.

### Success and failure paths

- **Success:** the first request runs; its successful result is stored. Duplicates (concurrent or later) receive the same success envelope. A replay writes a capability audit row with `idempotentReplay: true` under the original correlation ID; the `api.{operationId}` audit row is written only for the request that actually ran.
- **Failure:** failed outcomes are **not** stored. The claim is released, and a duplicate that was waiting on the failed request gets **`409 conflict`** (`Idempotency claim aborted`, retryable) instead of silently running the handler a second time. Retrying with the same key then runs again. (Before core 0.8.8 the waiting duplicate re-ran the handler itself.)
- **Still running elsewhere:** with the durable store, a duplicate on another instance waits up to its `waitTimeoutMs` and then gets a retryable `409 conflict` (`… still in progress`).

### Payload hashing

The request input is stored as a SHA-256 hash of its canonical JSON (sorted object keys at every nesting level), so equivalent objects produce the same hash regardless of key order. Dates, bigints, Maps and Sets are tagged so they count — see [Idempotency](../core-concepts/idempotency.md#how-a-keyed-call-runs). Earlier releases stored the canonical JSON itself. The core `/api` convention routes fingerprint with `hashPayload`: plain JSON as sorted-key JSON, a `bigint` as `<digits>n` (so distinct bigints never share a fingerprint), a `Date` as its ISO string.

### Store and TTL

`registerApiRoutes()` uses, in order, `opts.idempotencyStore`, the core server's store (`routeConfig.idempotencyStore` — what `createServer({ idempotencyStore })` or `export const idempotencyStore` in `app/server.ts` set), and otherwise `createInMemoryIdempotencyStore()`, suitable for development and single-instance tests. In production or staging (`PLUMBUS_ENV` / `NODE_ENV` = `production` or `staging`) it logs a one-time warning when idempotent routes use the default in-memory store.

| Behavior | In-memory default | `createPostgresIdempotencyStore(db)` | `createDatabaseIdempotencyStore()` |
|---|---|---|---|
| No `idempotency.ttl` | Completed records expire after 24h (`defaultTtlMs`) | Kept 24h (`defaultTtlMs`), swept via `sweepExpiredIdempotencyKeys(db)` | Kept 24h (`defaultTtlMs`), then swept |
| `ttl` set (e.g. `24h`) | Expiry honored on subsequent claims after successful completion | Expiry honored on subsequent claims; swept via `sweepExpiredIdempotencyKeys(db)` | Same, swept hourly per database in bounded batches until none is left (`sweepIntervalMs`, `sweep`) |
| Capacity / concurrency | 10 000 entries (`maxEntries`); concurrent duplicate waits then replays | Shared across HTTP, MCP, and `ctx.capabilities.invoke` (`plumbus_idempotency_key`); concurrent duplicate waits up to `waitTimeoutMs` then `409` | `409` + `Retry-After` until the first completes |
| Multi-instance production | Not shared | Shared across instances via `plumbus_idempotency_key` (`idempotencyEntity`) | Shared through `request_idempotency` on the control plane; completion commits inside the capability's transaction |

Partner routes run on the control plane (`routeConfig.createDependencies`), so when using `createDatabaseIdempotencyStore()` their keys live in the spine's `request_idempotency`. See `packages/plumbus-core/instructions/api.md` for the table, the lease and the crash windows.

TTL strings parse as `\d+[smhd]` (e.g. `30m`, `24h`, `7d`).

```typescript
import { createPostgresIdempotencyStore } from '@plumbus/core';

const idempotencyStore = createPostgresIdempotencyStore(db); // register idempotencyEntity first
registerApiRoutes(app, routeConfig, capabilities, { idempotencyStore });
// Pass the same store to the MCP server: McpServerConfig.idempotencyStore
```

The store types and `createInMemoryIdempotencyStore`, `parseIdempotencyTtl` and `IdempotencyAbortedError` now live in `@plumbus/core`; `@plumbus/api` re-exports them under the same names.

---

## Response envelope

Partner responses wrap capability output in a consistent envelope:

**Success (live):**

```json
{
  "ok": true,
  "data": { "id": "ref-1", "amount": 100 },
  "meta": { "requestId": "…", "apiVersion": "v1" }
}
```

**Error:**

```json
{
  "ok": false,
  "error": {
    "code": "validation_failed",
    "message": "Invalid input",
    "details": [{ "path": "refundId", "message": "Required" }],
    "requestId": "…"
  },
  "meta": { "apiVersion": "v1" }
}
```

Internal errors map to a generic `internal_error` message. Validation errors include structured `error.details` when Zod issues are available.

By default `requestId` is a fresh UUID per answer. When the route config carries `requestIds: { expose: true }` (`@plumbus/core` 0.9.0-beta.9+ `createServer({ requestIds: { expose: true } })` puts it on the `routeConfig` given to `onRoutesRegistered`; `@plumbus/api` 0.4.0-beta.5+), `requestId` is also sent as the `x-request-id` header and recorded as the audit `correlationId`, and it is Fastify's request id — a partner's well-formed `x-request-id` / `x-correlation-id`, else a UUID — so it also matches the server log's `reqId` (see [Request ids](../security/security-model.md#request-ids)).

---

## Convention routes coexist

Default core routes (`/api/{domain}/{kebab-name}`) continue to exist unless you choose not to register them. Partner routes mount at `manifest.basePath + resolved.path`. Both surfaces call the same handler through `executeCapability`.

---

## Related topics

- [manifest.md](./manifest.md) — `api.yaml` structure and validation
- [openapi.md](./openapi.md) — how exposure metadata becomes OpenAPI operations
- [test-intent.md](./test-intent.md) — safe partner testing without side effects
- [structure-policy.md](./structure-policy.md) — tenant routing and GET semantics
- [governance.md](./governance.md) — advisory warnings for incomplete metadata

## Current authorization on core `/api` replays

Core convention routes honor `CapabilityContract.authorize` before returning an idempotency
replay. They rebuild the request dependencies (including host/session resolvers), evaluate
static `access`, and run the input-aware authorization phase. An in-flight duplicate does this
after the original request finishes, so authority lost during the wait is not carried into the
response. A denied replay leaves the original claim intact and never reruns the mutation.
Claim payload comparison also includes normalized roles/scopes, so a response filtered for one
role cannot be replayed under another role. Principal keys still separate tenants and users.

This is a core convention-route guarantee; a custom transport implementing its own result cache
must also call `authorizeCapability` with current context and validated input before disclosure.
See [capabilities](../core-concepts/capabilities.md#input-aware-authorization). The default store
remains per-process memory; this change does not supply cross-process persistence.
