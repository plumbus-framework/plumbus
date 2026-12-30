# Changelog

## 0.4.0-beta.12 — 2026-12-30 — one parse per request

Peer range unchanged. No migration.

- **Input is parsed once per request on routes with an idempotency key**, so a transform runs once and generated defaults do not change between the check and the handler.
- **Faster:** fixtures for safe replies are cached until the file changes, `generateOpenApi` converts each input schema once, and `diffOpenApi` and `validateTestFixtures` no longer slow down with large documents.

## 0.4.0-beta.11 — 2026-12-28 — transactional idempotency

Peer range: `@plumbus/core` `>=0.9.0-beta.35`. No migration.

- Results of idempotent routes whose capability declares a policy are stored with the business writes when the store supports it. `registerApiRoutes` refuses an in-memory store for capabilities with `idempotency.commit: 'transactional'`.

## 0.4.0-beta.10 — 2026-12-27 — the diff reads a null among enum values as nullability

Peer range unchanged. No migration.

- **`diffOpenApi` reads a nullable `enum` as one that allows `null`, however the document spells it.** `@plumbus/core` 0.9.0-beta.34 lists `null` among the values of a nullable enum, where it was missing; comparing a document from before with one from after reports no change. An enum that stops being nullable is now reported (`enum-value-removed`), and one that becomes nullable is a type change, as any other added value is. A field that is always null (`z.null()`) no longer reads as changed between a 3.0 and a 3.1 document.

## 0.4.0-beta.9 — 2026-12-22 — capability idempotency with a database store

Peer range: `@plumbus/core` `>=0.9.0-beta.27`. No migration.

- **Routes whose capability declares an idempotency policy pass the control-plane database to the store** (`plane: 'spine'`, as the route-level path already did), so `createDatabaseIdempotencyStore()` accepts their keys instead of refusing them.


## 0.4.0-beta.8 — 2026-12-14 — main 0.3.2–0.3.3 merge and partner route performance pass

**Peer floor raised:** requires `@plumbus/core` `>=0.9.0-beta.22 <0.10.0` (was `>=0.9.0-beta.6 <0.10.0`) for the shared idempotency helpers merged from core 0.8.8. No migration.

- **From main (0.3.2–0.3.3):** capability-level idempotency integration (`executeIdempotent`), OpenAPI/docs updates, and memory/perf fixes.
- **Performance:** eliminated redundant `safeParseBounded` passes on live partner routes, `WeakMap`-cached coercible query field maps in `coerceQueryParams`, and cached forbidden tenant parameter sets in `collectExplicitTenantViolations`.
## 0.4.0-beta.7 — 2026-11-24 — uploads

- A capability with a `streamedUploadInput` field (core 0.9.0-beta.17) is served on its partner route with the body as raw bytes and the other fields from path parameters, `x-plumbus-input` or the query string; size and type limits answer 413/415 as on the core route. `registerApiRoutes` refuses such an operation when it requires idempotency or uses GET/DELETE. `generateOpenApi` describes the body as binary (`x-plumbus-upload` carries `maxBytes`). Detected structurally (`uploadOf`).

## 0.4.0-beta.6 — 2026-11-23 — streamed answers

- A capability declared with `output: streamedBodyOutput` (core 0.9.0-beta.16) is served as its bytes on its partner route, with its own headers and no envelope; the `api.<operationId>` audit row is written as before. `generateOpenApi` describes its `200` as `application/octet-stream` (`type: string, format: binary`). `registerApiRoutes` refuses (`ApiManifestError`) a manifest entry that makes such an operation require idempotency. Detected structurally (`isStreamedOutput`), so a core in the current peer range without streamed answers is unaffected.

## 0.4.0-beta.5 — 2026-11-09 — security release, opt-in request id tied to the server's

### Security (breaking where noted)

- **From main (stable 0.3.1):** the default in-memory idempotency store is bounded (24 h, 10 000 records; it lives in core and is re-exported here with `DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS`, `DEFAULT_IN_MEMORY_IDEMPOTENCY_MAX_ENTRIES` and `InMemoryIdempotencyStoreOptions`); `fastify` ^5.12.8.
- **Breaking: actions over GET are refused.** `registerApiRoutes` throws `ApiManifestError` (`api.register.action-over-get`) for an `action` exposed via `GET`, inline or from the manifest, because cookie CSRF protection does not cover GET. `rejectActionsOverGet: false` keeps the old register-and-warn behaviour.
- **Replays are re-authorized.** An idempotent replay runs the capability's current access policy and input-aware `authorize` before the stored result is returned, so a caller who would be refused now gets the refusal. The payload fingerprint includes the caller's roles and scopes: the same key under changed authority is `422 idempotency_conflict`.
- Callers without a user id (tenant-only principals included) on idempotency-required routes get `401`, as anonymous callers already did.

### Opt-in request id


- **Opt-in, off by default.** When the route config passed to `registerApiRoutes` has `requestIds: { expose: true }` (core 0.9.0-beta.9+ `createServer({ requestIds })` sets it on the `routeConfig` handed to `onRoutesRegistered`), the envelope's `requestId` is Fastify's `request.id` when it is well formed — core's request id, a caller's well-formed `x-request-id` / `x-correlation-id` or a UUID — and a fresh UUID otherwise; it is also sent as the `x-request-id` header and recorded as the audit `correlationId`, so the id a partner quotes finds the request's log lines and audit rows. Without the option, answers are unchanged (a fresh UUID in the envelope, no header). Core peer unchanged (`>=0.9.0-beta.6 <0.10.0`); with an older core the option is never set.

## 0.4.0-beta.4 — 2026-10-26

- **zod 4.** Query coercion, path parameters and the forbidden-field policy read schemas through core's `zodTypeName` / `zodObjectShape` (zod 4 has no `_def.typeName`, so the old checks silently matched nothing); OpenAPI schemas come from core's `zodToJsonSchemaObject` (same output as before). `zod-to-json-schema` is no longer a dependency. Core peer `>=0.9.0-beta.6 <0.10.0`.

## 0.4.0-beta.3 — 2026-10-25

- **`fastify` `^5.12.7`** (was `^5.8.2`): GHSA-667r-xxjv-c9mm (request body replacement through an async validation result collision) and the `fast-uri` advisories in `@fastify/ajv-compiler`.
- **Partner input is validated with core's `safeParseBounded`**: an array over its `.max()`, or over `PLUMBUS_INPUT_ARRAY_MAX_ITEMS` without one, is refused before zod walks it (zod GHSA-mrhx-c7xc-m3w5). **Core peer is now `>=0.9.0-beta.5 <0.10.0`.**

## 0.4.0-beta.2 — 2026-10-16

- **Peer floor raised to core 0.9.0-beta.1.** The `@plumbus/core` peer is now `>=0.9.0-beta.1 <0.10.0` (was `>=0.9.0-beta.0 <0.10.0`). 0.4.0-beta.1 imports `executeIdempotently`, which core 0.9.0-beta.0 does not export, so npm accepted a pair that failed at load time. npm now refuses it. No code change.

## 0.4.0-beta.1 — 2026-10-15

- **Shared idempotency store.** `registerApiRoutes` uses `opts.idempotencyStore`, else the core server's store (`routeConfig.idempotencyStore` — `createServer({ idempotencyStore })` or `export const idempotencyStore` in `app/server.ts`), else an in-memory store, which now warns when `PLUMBUS_ENV` / `NODE_ENV` is `production` or `staging`. With core's `createDatabaseIdempotencyStore`, partner keys live in the control plane's `request_idempotency` and the completion commits inside the capability's transaction.
- **Behaviour change:** the same key with a different payload is answered `422 idempotency_conflict` (was `409`); a key held by another in-flight request (database store) is `409 idempotency_in_progress` with `Retry-After`.
- Requires `@plumbus/core` 0.9.0-beta.1 (it uses `executeIdempotently`); the peer range stays the family literal, so install the family together.

## 0.4.0-beta.0 — 2026-10-14 — core 0.9 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.9 family (core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, other add-ons 0.4.x), published under the branch-named npm dist-tag `plumbus-next`. npm `latest` stays on the 0.8 stabilization family (core 0.8.1, UI 0.9.0, MCP 0.7.0, voice 0.6.0, auth 0.3.1, other add-ons 0.3.0).
- The 0.8 numbers went to that stable family on `main`, so the beta line moved up one minor: 0.4.0-beta.0 follows 0.3.0-beta.0 and contains everything in the previous betas plus the stable changes merged from `main` (stable 0.3.0). Install the whole beta family together and follow the [0.9 upgrade notes](../../docs/upgrading-core-0.9.md) and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md).
- Plumbus peers are now `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`; they stay prerelease-inclusive until the family goes stable.

### From the earlier betas

- OpenAPI 3.1 conversion (`toJsonSchema2020`, `toOpenApi31Document`) lives in `@plumbus/core` and is re-exported here with the partner `OpenApiDocument` type; the partner generator still defaults to 3.0.3 (0.3.0-beta.0).

### From main

- **Vitest 5.0.4** test toolchain and the Node floor `^22.12.0 || ^24.0.0 || >=26.0.0` (was `>=20.6.0`), with package instructions and compatibility guidance refreshed for core 0.8 and agent wiring v21 (stable 0.3.0).
- Runs on `@plumbus/core` 0.9.0-beta.0, which also carries the stable core 0.8.0 fixes (PLB-01..PLB-10: event delivery policy, Redis startup and claim/reclaim recovery, flow claim fencing, durable scheduler ticks and schedule definitions, retry deadlines and flow dead letters, durable job publication, configuration overrides and app config files) and core 0.8.1's background-loop fixes (scheduler poll, delayed-wake promoter).

## 0.3.3 — 2026-12-11

Startup route-registration optimization. No breaking changes and no peer range changes.

### Fixed

- **O(1) manifest lookup during route registration.** Indexed `manifest.expose` into a `Map` once in `registerApiRoutes()` instead of scanning the array linearly for every exposed capability.

## 0.3.2 — 2026-12-08

Requires `@plumbus/core` 0.8.8 (peer `">=0.8.8 <0.9.0"`).

- **Idempotency now runs on core's `executeIdempotent`,** so HTTP, MCP and in-process calls with the same key and principal share one result. Existing imports from `@plumbus/api` keep working (re-exported from core). `hashPayload` is a deprecated alias of `hashIdempotencyPayload`.
- The payload hash is computed from one parse of the input the route received (path params merged with the body, or the coerced query), as MCP does, so a key sent over HTTP and retried over MCP replays even when the input schema transforms values. The handler still gets the same input as a call without a key, as in 0.3.1.
- **Upgrade note — stored keys from 0.3.1 are orphaned.** Store keys now use the canonical capability name instead of the `operationId`, and payloads are stored as SHA-256 hashes instead of canonical JSON. Entries written by 0.3.1 are never matched again, in any store — the in-memory default and custom durable `IdempotencyStore` implementations alike. A retry that spans the upgrade (its first attempt was handled by 0.3.1) runs the handler again instead of replaying; let in-flight retries drain before upgrading if that matters.
- Routes fall back to the capability-level `idempotency` policy when `api.idempotency` is absent. A route with `api.idempotency.required: false` ignores the key entirely, as in 0.3.1, unless the capability declares an `idempotency` policy; then a key an authenticated caller sends is honored (the route still does not require one). Routes with `required: true` behave as in 0.3.1. Keys must be 1–255 characters.
- Anonymous callers keep their 0.3.1 behavior: on a public route whose idempotency is optional the key is ignored and the handler runs normally (no 401); on a route that requires a key, a missing key is 400 and an anonymous call with a key is 401.
- Reusing a key with different input returns 409 `idempotency_conflict`. A concurrent duplicate whose first call fails now gets a retryable 409 instead of running the handler again.
- `unauthorized` core errors map to 401.

## 0.3.1 — 2026-11-09

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.3.0-beta.0 — 2026-09-11 — core 0.8 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.8 family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, other add-ons 0.3.x), published under the branch-named npm dist-tag `plumbus-next` (`latest` stays on the 0.7 family). Previous caret ranges exclude it; install the whole family together and follow the [0.8 upgrade notes](../../docs/upgrading-core-0.9.md). Internal peers use prerelease-inclusive ranges (for example `>=0.8.0-beta.0 <0.9.0`) until the family goes stable.

### Changed

- **OpenAPI 3.1 conversion lives in `@plumbus/core`.** `toJsonSchema2020` / `toOpenApi31Document` are implemented there so `plumbus generate` and `plumbus api generate openapi --openapi-version 3.1.0` share one rewrite. This package re-exports them with the partner `OpenApiDocument` type. Behaviour of the partner generator is unchanged (3.0.3 default).

## 0.2.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.2.0.

## 0.2.0 — 2026-09-10

### Upgrade boundary

- This release is an explicit minor-line upgrade. Previous caret ranges exclude it; install the coordinated core 0.7.x family and follow the [migration checklist](../../docs/upgrading-security-release.md). Packages publish to npm’s default `latest` dist-tag.

### Agent instructions

- Updated packaged guidance for the security release and linked the core upgrade checklist. Refresh generated app instructions with `plumbus init --patch` (wiring v16).

### Security

- Return generic permission-denied responses instead of exposing required roles/scopes, and sanitize internal errors with 5xx metadata statuses.
- Flag query-string API-key schemes in manifest validation and reject them during OpenAPI export because the runtime does not read them.

### Compatibility

- Runtime route and payload interfaces are unchanged. Manifests advertising query API keys must use implemented authentication before export. Deploy with core 0.7.0 for the complete security release. [Migration guide](../../docs/upgrading-security-release.md).

## 0.1.4 — 2026-08-10 — partner routes honor session auth

**Runtime floor: `@plumbus/core` ≥ 0.6.9.** This release imports `buildAuthenticationRequest` from `@plumbus/core`, which first shipped in core **0.6.9**. On older cores the package fails to load. Declared peer stays `0.5.x || 0.6.x`; the floor applies at runtime.

### Fixed

- **`registerApiRoutes` honors `requestAuthenticator`** — partner `/api/v1/*` routes now use the same cookie-session / composite authenticator path as convention routes when `createServer({ authenticationRuntime })` (or an explicit `RouteGeneratorConfig.requestAuthenticator`) is configured. Browser clients no longer need a partner JWT solely to call API-exposed capabilities; Bearer `authAdapter` remains for machine callers. Session principals map into `ctx.auth` (including `tenantId` when present). New partner error codes: `csrf_failed` (403), `authentication_unavailable` (503).
- **Per-request anonymous auth context** — anonymous partner requests no longer share one `AuthContext` object (and its `roles`/`scopes` arrays) across requests.

### Docs

- Document browser cookie session vs machine JWT on the partner surface (`docs/api/exposure-model.md`, overview lifecycle, README request flow).
- Generated per-operation docs list `csrf_failed`, `missing_scope`, and `authentication_unavailable` in the Errors table.

## 0.1.3

### Added

- **`securitySchemes` manifest field** — discriminated union for `http`, `apiKey` (cookie + optional `x-plumbus-csrf`), `oauth2`, and `openIdConnect` schemes.
- **`identity.defaultSecurityScheme`** and per-exposure `auth.scheme` for explicit OpenAPI security requirements.
- **`validateSecurityConfig`** — validates scheme references, legacy `defaultAuth` diagnostics, and rejects invented `/oauth/token` URLs.
- **Auth session documentation** — [docs/api/manifest.md](../../docs/api/manifest.md) and [docs/api/openapi.md](../../docs/api/openapi.md) clarify partner OAuth schemes vs first-party `@plumbus/auth` cookie sessions.
- **Ecosystem table** — README lists `@plumbus/auth` and `@plumbus/auth-cognito`.

### Changed

- OpenAPI generation no longer infers OAuth2 from capability scopes alone or emits `/oauth/token`.
- Security schemes are taken only from explicit manifest `securitySchemes` definitions.
- `validateApiContract` includes a `security` findings bucket.

## 0.1.2

### Changed

- Peer dependency `@plumbus/core` widened to `0.5.x || 0.6.x` for `@plumbus/core` **0.6.x** compatibility.

## 0.1.1

### Changed

- Peer dependency `@plumbus/core` updated to `0.5.x` (version-locked with core **0.5.0** workers/queues and canonical capability names release).

## 0.1.0

- Initial release: API exposure model (`exposeAs: ['api']`), manifest parsing, OpenAPI/docs generation, test intent (`validate-only`, `safe-reply`), policy validation, compatibility diff, `registerApiRoutes`.
