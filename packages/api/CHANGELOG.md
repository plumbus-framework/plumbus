# Changelog

## Unreleased

### Performance

- **Cached `runSafeReply` fixture JSON.** `runSafeReply` now caches parsed raw fixture JSON in a bounded 64-entry LRU cache keyed by resolved fixture path, validated asynchronously with `stat(..., { bigint: true })` (`mtimeNs`, `ctimeNs`, `size`, `ino`, `dev`) and a 10 ms racy-mtime guard (requiring matching pre/post-read `stat` metadata before caching). Cached JSON is deep-cloned and passed through `cap.output.safeParse()` fresh on every request so transforms, class instances with `toJSON()`, `Buffer`, dynamic `.default()` factories, and dynamic `.refine()` checks behave identically across cold and warm calls.
- **O(E) OpenAPI enum and scope diffs.** `diffOpenApi` indexes enum values and security scopes into `Set`s instead of scanning arrays linearly.
- **Bounded-concurrency fixture validation.** `validateTestFixtures` indexes manifest exposures in a `Map` and reads/validates fixture files concurrently with a bounded worker pool while preserving deterministic finding order.
- **Single-pass input validation on live partner API routes.** `registerApiRoutes` now forwards the merged raw route input directly to `executeIdempotent` / `executeCapability` (parsing in the route handler only for test-intent requests), avoiding duplicate `input.safeParse` calls on both idempotent and non-idempotent routes. Transforming schemas (such as `.transform(...)`) now execute once per request, and malformed live partner requests now run through the standard core capability execution pipeline (including recording a `failure` audit row), matching MCP and in-process calls.
- **OpenAPI schema caching and O(1) manifest indexing.** `zodToOpenApiSchema` caches converted JSON Schemas per static Zod schema instance in a `WeakMap` (with live shape guards catching `z.late.object()` or mutated object shapes) and deep-clones returned documents (preserving `Date`, `RegExp`, and `toJSON(key)` values including non-enumerable `toJSON()` on plain-object defaults), while bypassing the cache for dynamic schemas (`ZodDefault`, `ZodLazy`, `ZodEffects`, `ZodCatch`, and accessor-backed or non-plain-prototype `ZodObject` shapes). `generateOpenApi` and `generateApiDocs` index `manifest.expose` once in O(1).

## 0.3.4 — 2026-12-28

Needs `@plumbus/core` 0.8.12 (peer `">=0.8.12 <0.9.0"`).

- Results of idempotent routes are stored with the business writes when the store supports it. `registerApiRoutes` refuses an in-memory store for capabilities with `idempotency.commit: 'transactional'`.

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

- **Security release.** See [the 0.8.5 security upgrade notes](../../docs/upgrading-0.8.5-security.md) for every opt-in and warning.
- `fastify` ^5.12.8.
- **Actions over GET:** `registerApiRoutes` logs a warning naming every `action` capability exposed over `GET`, including inline-only exposure without a manifest, because cookie CSRF protection does not cover GET. New opt-in `rejectActionsOverGet: true` makes registration throw `ApiManifestError` (`api.register.action-over-get`) instead.
- **Idempotency:** the default in-memory store is now bounded. Completed records expire after 24 h when the route sets no `idempotency.ttl`, and it keeps at most 10 000 entries, evicting the oldest completed ones (in-flight claims are never evicted). Configure with `createInMemoryIdempotencyStore({ defaultTtlMs, maxEntries })`; `Number.POSITIVE_INFINITY` restores the old unbounded behaviour. In production, idempotent routes on the default store log a one-time warning that duplicates are possible across restarts and instances. New exports: `DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS`, `DEFAULT_IN_MEMORY_IDEMPOTENCY_MAX_ENTRIES`, `InMemoryIdempotencyStoreOptions`.

## 0.3.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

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
