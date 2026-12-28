# @plumbus/api

Release **0.4.0-beta.0** belongs to the core 0.9 beta family (npm dist-tag `plumbus-next`; npm `latest` stays on the 0.8 stabilization family). See the [changelog](./CHANGELOG.md), the [0.9 beta upgrade notes](../../docs/upgrading-core-0.9.md), and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) before updating an existing app.

> **Partner-grade external API contracts for [Plumbus](https://github.com/plumbus-framework/plumbus) apps.** Mark capabilities with `exposeAs: ['api']`, maintain an `api.yaml` manifest, and serve a versioned partner surface — with **the same validation, access policies, audit pipeline, and Zod schemas** as your default HTTP routes.

[![npm](https://img.shields.io/npm/v/@plumbus/api.svg)](https://www.npmjs.com/package/@plumbus/api)
[![license](https://img.shields.io/npm/l/@plumbus/api.svg)](./LICENSE)
[![peer: @plumbus/core >=0.9.0-beta.35 <0.10.0](https://img.shields.io/badge/peer-%40plumbus%2Fcore%20%3E%3D0.9.0--beta.35%20%3C0.10.0-blue)](https://www.npmjs.com/package/@plumbus/core)
[![OpenAPI 3.0.3 | 3.1.0](https://img.shields.io/badge/OpenAPI-3.0.3%20%7C%203.1.0-6BA539)](https://www.openapis.org)

## What is this?

[Plumbus](https://github.com/plumbus-framework/plumbus) is an **AI-native, contract-driven TypeScript application framework**. You declare capabilities, entities, events, flows, prompts, and translations through `define*()` functions; the framework generates routes, validation, audit, security, and types.

`@plumbus/api` is the **external API contract layer** for that framework. It layers a named, partner-facing HTTP surface on top of the default convention routes in `@plumbus/core` — custom paths, API versioning, OpenAPI export, Markdown docs, compatibility diffing, and test-intent fixtures — without duplicating handlers, auth, or audit.

If you're not using Plumbus, this package can't be used in isolation. The runtime composes on `executeCapability` and the framework's access-policy pipeline; it doesn't re-implement REST dispatch from scratch.

## Why?

If you've ever published an API for partners, you've probably written something like:

- A second route table with hand-maintained paths and methods
- A separate OpenAPI spec that drifts from the real handlers
- Ad-hoc breaking-change checks before each release
- Fixture files that nobody validates against Zod schemas

Plumbus already has typed capability contracts. This package projects them into a versioned partner API with generated OpenAPI, docs, and CI-friendly diff. **One handler, two HTTP surfaces, one audit log.**

## What you get

| Surface | What it does |
|---|---|
| **`exposeAs: ['api']` + `api` metadata** | Opt-in projection per capability — `operationId`, `method`, `path`, `stability`, `auth.scopes`. |
| **`api.yaml` manifest** | Named API products (`basePath`, version, route overrides, test-intent config). Inline metadata is the default when no manifest exists. |
| **`registerApiRoutes()`** | Mount partner routes on Fastify. Full pipeline: Zod validation → scope check → access policy → handler → audit → envelope. |
| **OpenAPI 3.0.3 / 3.1.0** | `generateOpenApi` / `plumbus api generate openapi` from Zod schemas + manifest. Canonical partner spec (distinct from the thin `plumbus generate` convention spec). 3.0.3 by default; `--openapi-version 3.1.0` opts into the JSON Schema 2020-12 dialect. |
| **Markdown docs** | `generateApiDocs` / `plumbus api generate docs` — per-operation reference pages. |
| **Compatibility diff** | `diffOpenApi` / `plumbus api diff --against` — breaking vs non-breaking change report for CI. Compares across document versions: a 3.0 baseline vs a 3.1 current spec reports the dialect change without mistaking it for a schema change. |
| **Test intent** | `?intent=test` / header-driven fixture replay for partner integration tests (validated by `plumbus api test-fixtures validate`). |
| **Idempotency** | `Idempotency-Key` support through core `executeIdempotent` — from the capability `idempotency` policy or `api.idempotency`; pluggable store (`createPostgresIdempotencyStore` from `@plumbus/core` for production), in-memory default for dev/tests. Shared with MCP and `ctx.capabilities.invoke`. |
| **Policy validation** | Structure policy, path-param mapping, fixture schema checks — surfaced in `plumbus api validate`. |
| **Governance** | Advisory API rules also run in `plumbus verify` when capabilities expose the API surface. |

## When to use this vs alternatives

| You want | Reach for |
|---|---|
| App-internal routes for your own UI (`/api/{domain}/{kebab-name}`) | Default HTTP runtime in `@plumbus/core` |
| Typed client generation for your Next.js app | [`@plumbus/ui`](../ui/) |
| Expose a capability to an AI agent | [`@plumbus/mcp`](../mcp/) |
| **Versioned, documented partner API with OpenAPI + diff** | **`@plumbus/api`** (this package) |

## Status

Optional peer of `@plumbus/core` (version `0.4.0-beta.11`, core 0.9 beta family, npm dist-tag `plumbus-next`; npm `latest` is `0.3.x` in the core 0.8 stabilization family with peer `">=0.8.12 <0.9.0"`; declared peer `@plumbus/core` `>=0.9.0-beta.35 <0.10.0`). **Runtime floor:** 0.1.4 requires `@plumbus/core` **≥ 0.6.9** (imports `buildAuthenticationRequest` for session auth on partner routes). Implements manifest validation, route registration, OpenAPI/docs generation, compatibility diff, test intent, and idempotency. OAuth gateways and rate limiting are app-owned; the durable idempotency store ships in `@plumbus/core` and the app registers its table — see [Key gotchas](#key-gotchas).

## Install

```bash
pnpm add @plumbus/api@plumbus-next
```

If your agent wiring (`AGENTS.md`, Cursor, Copilot) predates the current template, refresh it so agents discover these instructions:

```bash
plumbus init --patch --agent agents-md   # AGENTS.md only; omit --agent for all formats
plumbus doctor                           # confirms wiring is current
```

`@plumbus/core` works without `@plumbus/api` — default convention routes and `plumbus generate` still run. Install this package when you want a **published partner API** with manifest validation, OpenAPI export, and `registerApiRoutes()`. `plumbus api validate` prints an install hint when the package is missing.

Peer: `@plumbus/core` `>=0.9.0-beta.35 <0.10.0` (**runtime floor ≥ 0.6.9** as of `@plumbus/api` 0.1.4). The framework provides Zod and Vitest transitively — do not add them to your own `package.json` for API work.

## Quick start

### 1. Mark a capability for API exposure

```typescript
import { defineCapability } from '@plumbus/core';
import { z } from '@plumbus/core/zod';

export const getRefund = defineCapability({
  name: 'getRefund',
  kind: 'query',
  domain: 'billing',
  description: 'Fetch a refund by id',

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

### 2. (Optional) Maintain `api.yaml`

```yaml
apiVersion: plumbus.dev/v1
name: partner-api
basePath: /api/v1

expose:
  - capability: billing.getRefund
    operationId: getRefund
    method: GET
    path: /refunds/{refundId}
```

When `./api.yaml` is missing, the CLI and runtime fall back to inline `api` metadata. An explicit `--manifest` path that is missing or invalid fails with a clear error.

### 3. Register partner routes

```typescript
import { registerApiRoutes } from '@plumbus/api';
import { onRoutesRegistered } from '@plumbus/core';
import manifest from './api.yaml' assert { type: 'yaml' }; // or load at boot

onRoutesRegistered(async (app, routeConfig) => {
  await registerApiRoutes(app, routeConfig, capabilities, { manifest });
});
```

### 4. Validate and publish artifacts

```bash
plumbus api validate
plumbus api validate --fail-on-governance   # optional CI gate on advisory apiRules
plumbus api generate openapi --out ./dist/openapi.json
plumbus api generate openapi --out ./dist/openapi-3.1.json --openapi-version 3.1.0   # opt-in
plumbus api generate docs --out ./dist/api-docs
plumbus api diff --against ./published/openapi-v1.json
plumbus api test-fixtures validate
```

Governance signals from `plumbus api validate` are advisory unless `--fail-on-governance` is set. Hard contract findings always fail the command.

## How requests flow

```
partner HTTP request
       │
       ▼
 requestAuthenticator (when set)           ← cookie session + optional Bearer
   or authAdapter.authenticate(Bearer)     ← JWT-only legacy path
       │
       ▼
 scope check (api.auth.scopes)             ← missing scope → 403 missing_scope
       │
       ▼
 createExecutionContext + evaluateAccess     ← factory from @plumbus/core/runtime
       │
       ▼
 executeCapability(cap, ctx, args)         ← full Plumbus pipeline:
       │                                      Zod validation → access policy
       │                                      → handler → audit → output validation
       ▼
 { ok: true, data } | { ok: false, error }  ← partner envelope
```

When `createServer({ authenticationRuntime })` wires `@plumbus/auth`, partner routes receive the same composite `requestAuthenticator` as convention routes: browser clients use the session cookie (and CSRF on mutations); machine clients use Bearer. Session-bound `tenantId` maps into `ctx.auth.tenantId` for `tenantScoped` capabilities.

Convention routes (`/api/{domain}/{kebab-name}`) continue to exist unless you choose not to register them. Partner routes use manifest `basePath` + per-operation `path`.

## Public API

| Export | Purpose |
|---|---|
| `registerApiRoutes(app, routeConfig, capabilities, opts?)` | Mount partner API routes on Fastify. Opts: `manifest`, `allowQueryIntent`, `appRoot`, `idempotencyStore`, `rejectActionsOverGet`. |
| `parseManifest`, `validateManifest`, `resolveExposure`, `buildDefaultManifest` | Manifest load, validation, and exposure resolution. |
| `validatePathParams` | Path-template ↔ input-field mapping checks. |
| `generateOpenApi`, `serializeOpenApiDocument`, `parseOpenApiDocument`, `zodToOpenApiSchema` | OpenAPI generation (3.0.3 default, 3.1.0 opt-in) and serialization. |
| `diffOpenApi` | Breaking / non-breaking diff between two OpenAPI documents. |
| `generateApiDocs` | Markdown documentation per operation. |
| `validateApiContract` | Combined manifest, policy, path-param, and fixture validation. |
| `validatePolicy`, `validateTestFixtures` | Structure-policy and test-fixture validation. |
| `buildSuccessEnvelope`, `mapCoreError`, `mapUnknownError`, … | Partner response envelope helpers. |
| `createInMemoryIdempotencyStore({ defaultTtlMs?, maxEntries? })`, `parseIdempotencyTtl`, `IdempotencyAbortedError`, `IdempotencyStore` (+ `IdempotencyPrincipal`, `IdempotencyRecord`, `IdempotencyClaimResult`, `IdempotencyStoreOptions`, `IdempotencyCompleteOptions`, `IdempotencyAbortOptions`) | Re-exported from `@plumbus/core` (where they now live) so existing imports keep working. Bounded in-memory store for dev/tests (24h default TTL, 10 000 entries); use `createPostgresIdempotencyStore(db)` from `@plumbus/core` in production. |
| `ApiManifestError` | Structured manifest parse/validation errors. |

## CLI

Commands ship in `@plumbus/core` and dynamically import this package:

| Command | Purpose |
|---|---|
| `plumbus api validate` | Manifest, policy, path params, fixtures, and advisory governance. |
| `plumbus api generate openapi --out <file>` | Write OpenAPI JSON or YAML (`--format yaml`), at `--openapi-version 3.0.3` (default) or `3.1.0`. |
| `plumbus api generate docs --out <dir>` | Write Markdown API reference. |
| `plumbus api diff --against <file>` | Compare current spec to a published baseline; exits non-zero on breaking changes. Takes `--openapi-version` to generate the current spec in the baseline's dialect. |
| `plumbus api test-fixtures validate` | Validate test-intent fixture files against capability schemas. |

All commands accept `--manifest <path>` (default `./api.yaml`) and `--json` where applicable.

## Key gotchas

- **`exposeAs: ['api']` is required.** There is no `api.expose` boolean. `kind: 'eventHandler'` capabilities cannot be API-exposed.
- **`api.auth.scopes` are enforced at runtime** (union with `access.scopes` when both are set). Missing scopes return `403 missing_scope`.
- **Path parameters must map to input fields.** `{refundId}` in the route must exist on the capability `input` schema. Duplicates in the same path are rejected.
- **Idempotency follows the capability policy.** A capability with `idempotency: { mode }` gets `Idempotency-Key` handling with no `api.idempotency` block; `api.idempotency` (inline or manifest) overrides the header and requiredness. Keys are scoped by the canonical capability name (not `operationId`), so they match MCP and in-process calls. A duplicate waiting on a request that fails gets a retryable `409 conflict` rather than re-running. See [exposure-model.md](../../docs/api/exposure-model.md#idempotency).
- **Default idempotency store is in-memory.** Fine for dev and single-instance tests; production multi-instance deployments need a durable `idempotencyStore` — `createPostgresIdempotencyStore(db)` from `@plumbus/core` with `idempotencyEntity` registered (or `createDatabaseIdempotencyStore()` on the control plane). Records expire after 24h by default and the store is capped at 10 000 entries (oldest completed evicted first). In production (`PLUMBUS_ENV`/`NODE_ENV` = `production`) a one-time `app.log` warning is logged when idempotent routes use the default store.
- **Actions over `GET` are unsafe with cookie sessions.** CSRF checks cover only `POST`/`PUT`/`PATCH`/`DELETE`. `registerApiRoutes` refuses every `action` exposed via `GET` by default (throws `ApiManifestError` `api.register.action-over-get`); `rejectActionsOverGet: false` registers them with only a warning.
- **`plumbus generate` OpenAPI ≠ partner OpenAPI.** The thin convention spec from `plumbus generate` is for app-internal use; `plumbus api generate openapi` is the canonical partner contract.
- **The OpenAPI document version stays 3.0.3 unless you ask for 3.1.0.** Upgrading `@plumbus/api` never moves a published baseline's dialect. Moving to `--openapi-version 3.1.0` changes the document, not the wire contract: `plumbus api diff` reports it as a non-breaking `changed-openapi-version` and still exits `0`. Consumers that generate clients from the spec need 3.1-capable tooling — see [`docs/api/compatibility.md`](../../docs/api/compatibility.md#cross-version-diff).
- **Public capabilities + test intent is forbidden.** `plumbus api validate` flags `policy.public-test-forbidden` when `access.public: true` enables test fixtures.

## Documentation

- **Agent recipes** (ship in this package, readable from `node_modules/@plumbus/api/instructions/`):
  - [`instructions/framework.md`](./instructions/framework.md) — package boundary, public exports, critical rules
  - [`instructions/expose-a-capability.md`](./instructions/expose-a-capability.md) — full recipe with `exposeAs`, `api` metadata, bootstrap
  - [`instructions/manifest-and-cli.md`](./instructions/manifest-and-cli.md) — `api.yaml`, validation, OpenAPI/docs, diff, CLI
  - [`instructions/testing.md`](./instructions/testing.md) — test intent, idempotency, fixture validation, route tests
- **Concepts and reference** (in the monorepo): [`docs/api/`](../../docs/api/)
  - [`overview.md`](../../docs/api/overview.md) — surfaces, workflow, monorepo relationship
  - [`exposure-model.md`](../../docs/api/exposure-model.md) — `exposeAs`, inline `api` metadata, auth, idempotency
  - [`manifest.md`](../../docs/api/manifest.md) — `api.yaml` structure and precedence
  - [`openapi.md`](../../docs/api/openapi.md) — OpenAPI generation and formats
  - [`structure-policy.md`](../../docs/api/structure-policy.md) — API structure policy rules
  - [`test-intent.md`](../../docs/api/test-intent.md) — fixture replay and validation
  - [`compatibility.md`](../../docs/api/compatibility.md) — breaking-change diff workflow
  - [`governance.md`](../../docs/api/governance.md) — advisory rules in verify and validate

## The Plumbus ecosystem

`@plumbus/api` is one package in the Plumbus framework. For the full list of packages and when to use each, see the [Plumbus monorepo README](https://github.com/plumbus-framework/plumbus#packages).

## Links

- **Plumbus framework** — [github.com/plumbus-framework/plumbus](https://github.com/plumbus-framework/plumbus)
- **Full documentation** — [docs/](../../docs/) in the monorepo
- **Top-level README** — [`../../README.md`](../../README.md)
- **Issues** — [github.com/plumbus-framework/plumbus/issues](https://github.com/plumbus-framework/plumbus/issues)

## Testing

Framework developers run package tests from the monorepo:

```bash
cd packages/api && pnpm test
```

Consumer apps validate contracts via `plumbus api validate` and `plumbus api test-fixtures validate`. Route behavior is covered by integration tests that call `registerApiRoutes` with `createTestContext` from `@plumbus/core/testing`.

## License

MIT
