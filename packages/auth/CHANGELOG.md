# Changelog

## Unreleased

- Login callbacks redirect success and failure to the configured application origin, including its port, when it differs from the API origin.

## 0.3.4 — 2026-12-30

### Performance, Reliability & Security

- **PostgreSQL login-transaction cap — exact baseline headroom & one-way catalog upper bound.** For large caps (`maxOutstandingTransactions > 256`), every `createPostgresLoginTransactionStore` instance runs an exact bounded baseline count (`countUpTo`) before granting any headroom, then skips scans for at most `min(512, floor((cap - lastExactCount) / 8))` local creates or 2 seconds before re-anchoring via an exact `countUpTo`. Within that window, an O(1) catalog probe (`greatest(pg_stat_get_live_tuples, reltuples)`, gated on `track_counts = 'on'` and `pg_stat_get_live_tuples > 0`) runs every 64 local creates strictly as a one-way upper bound (`max(lastExactCount + localInserts, catalogEstimate)`) to trigger earlier exact recounts when other instances insert heavily — stale-low statistics can never grant initial headroom, lower the local count, or bypass the cap, and catalog estimates never authorize deleting live rows. The cap remains soft under concurrent creates while an eviction lock is held and bounded multi-instance headroom far below the cap.
- **Non-blocking, expired-first multi-bucket eviction, `SKIP LOCKED` expiry sweeps, and opaque-driver eviction counts.** At or above the cap, `createPostgresLoginTransactionStore` drains expired rows in batches of 1,000 using `FOR UPDATE SKIP LOCKED` (falling back cleanly when row locks are disallowed, SQLSTATE `42501`, using a savepoint inside caller transactions so the enclosing transaction stays usable) before recounting and runs overflow eviction under a non-blocking `pg_try_advisory_xact_lock` (under `READ COMMITTED`, with clean fallback when advisory locks are unavailable) so concurrent creates at the cap do not queue, deadlock, or stall the connection pool. Unreadable row counts never grant headroom. Eviction runs in a single SQL statement that revalidates exact overflow inside the statement (`overflow_budget` CTE) to prevent double-eviction, selects unlocked expired rows (`expires_at <= now`, also with `FOR UPDATE SKIP LOCKED` and the same `42501` fallback so locked expired rows do not block eviction) before selecting live victims, and deletes up to 1,000 overflow rows per eviction pass ranked by descending remaining `client_bucket` depth (tie-broken by `created_at ASC, id ASC`), matching repeated single-row heaviest-bucket eviction across multiple buckets and falling back to oldest live singleton/NULL rows in the same statement. `evictOldestForBinding` and `createPostgresSessionStore` both read `DELETE … RETURNING id` through the query builder so opaque drivers report exact eviction counts (and fire `onSessionEvicted`), and `TransactionManager` skips the redundant pre-check when creating a new browser binding.
- **PostgreSQL session store — fewer round-trips & safe isolation verification.** `createPostgresSessionStore` combines `current_setting('transaction_isolation')` and conditional `pg_advisory_xact_lock` into one statement on default `READ COMMITTED` databases, and combines session `INSERT` + overflow `DELETE` into a single data-modifying CTE. On a database handle, any non-`read committed` or unreadable isolation result automatically switches to an explicit `READ COMMITTED` transaction retry before writing so `REPEATABLE READ` defaults can never silently skip session-cap serialization.
- **O(1) memory session store capacity eviction.** `createMemorySessionStore` now tracks the earliest session expiry (`minExpiresAt`) so full expiry sweeps at capacity are skipped in O(1) when no entry can have expired yet, and defensively clones `createdAt`/`expiresAt` `Date` instances on insert and read so external mutations cannot invalidate expiry tracking.
- **Per-runtime decrypted-principal LRU cache.** `SessionManager` instances backed by static `createStorageProtection()` now cache up to 4,096 deeply frozen decrypted session principal payloads per runtime (evicted on LRU pressure, logout, expiry, or revocation), while still running store lookup, expiry checks, Origin/CSRF verification, and `resolveAuthorization` fresh on every request. Static protection identity is tracked in a module-private `WeakSet` with encapsulated, cloned internal key material so object spreads or external keyring buffer mutations cannot forge or poison the cache. Key rotation requires constructing a new runtime/session manager.
- **Per-request auth fast paths.** Optimized canonical AAD serialization, pre-created the composite request authenticator across `initialize()`, added an exact-origin fast path for CSRF Origin checks, optimized `withTimeout()` to defer timer allocation for already-settled/synchronous promises while strictly enforcing entry monotonic deadlines, and added single-pass UTF-8 byte-length validation in resolver execution.

## 0.3.3 — 2026-12-13

Security fixes. **No required migration and no required configuration:** an app upgraded from 0.3.2 without other changes keeps starting and logging in. **One behaviour change can reach legitimate traffic:** login starts above 60 per minute from one **public** client address now get `429` (see Behaviour changes; opt out with `transactions.loginStartLimit: false`). The other changes take effect only at store capacity limits. Migration `0002_auth_login_transaction_client_bucket.sql` is recommended (see Migration). Peer ranges are unchanged; upgrade `drizzle-orm` to 0.45.2+ for GHSA-gpj5-g38j-94v9 (the peer range `^0.45.1` still admits 0.45.1, so pinned installs keep resolving).

### Security

- **Login-start limit.** New `transactions.loginStartLimit` (default `{ max: 60, window: '1m', maxTrackedClients: 10000, overflowMax: 600 }`, `false` disables) limits `GET /auth/login[/:provider]` per client key before `loginContext.resolve` runs or a login transaction is written. The key is Fastify `request.ip`, with IPv6 grouped by /64. Over the limit, the route returns `429 { error: 'too_many_login_attempts' }` with `Retry-After` and calls `metrics.onLoginRateLimited`. Live windows are never evicted: once the client table is full, new IPv6 /64s are charged to their /48 and everything else to one shared overflow bucket (`overflowMax`, default `10 × max`), so rotating addresses (for example the 65,536 /64s of a /48) cannot reset counters.
- **Private addresses are not limited by default.** A login start whose `request.ip` is a loopback, private (RFC 1918 / unique-local), shared (100.64/10) or link-local address is not limited, with or without `trustProxy`: such an address is usually the directly connected proxy or an inner proxy hop that every user shares (and local development / E2E runs use `127.0.0.1`). Public client addresses are limited, including forwarded ones once `trustProxy` resolves them. New opt-in `transactions.loginStartLimit.limitPrivateClients: true` limits private client addresses too, for deployments where `trustProxy` resolves to the real intranet client.
- **Requests without a usable client address are not limited.** When `request.ip` is absent or not an IP literal (a Unix-socket listener, or a trusted proxy that forwards no client address), login starts are not limited whatever `trustProxy` is, since every user would share one quota; one-time warning and `metrics.onLoginStartLimitWarning('unknown_client_not_limited')`.
- **`trustProxy` warnings.** With the limiter on, the runtime logs one-time warnings and calls the new `metrics.onLoginStartLimitWarning(warning)`: `trust_proxy_unset` at route registration when the Fastify instance has no `trustProxy`, `private_client_not_limited` on the first unlimited private peer, and `forwarded_client_limited` on the first `429` to a public peer that sends `X-Forwarded-For` / `Forwarded` / `X-Real-IP` without `trustProxy` (probably a CDN whose users share one quota; the header never exempts the peer).
- **Fair eviction of login transactions.** Each login transaction records its client bucket (IPv4 address or IPv6 /48, stored as an HMAC under the new `client-bucket-hmac` subkey) in the new optional `ProtectedLoginTransaction.clientBucket`. The field is passed only to stores that declare the new `LoginTransactionStore.supportsClientBucket: true` (the built-in memory and PostgreSQL stores); a custom store without it receives records with exactly the 0.3.2 keys, so strict persisters keep working (they only lose per-client eviction). A full memory store sweeps expired transactions, then evicts the oldest transaction of the bucket holding the most, so a flood evicts the flooder's own pending logins instead of a user who is still at the identity provider. It no longer refuses a new login (0.3.2 threw at capacity); an evicted login fails its callback safely.
- **PostgreSQL login-transaction cap.** `createPostgresLoginTransactionStore(db, { maxOutstandingTransactions })` (default `100000`, `false` disables) bounds `auth_login_transactions`. With migration `0002` it uses the same heaviest-bucket eviction (rows without a bucket count as their own). Without it, the store detects the missing column on first use, never names it in SQL, evicts **oldest-first** at the cap and warns once; it re-checks every 5 minutes, so applying `0002` takes effect without a restart. The cap is soft under concurrency (it can be exceeded by the number of concurrent login starts).
- **The memory session store evicts within the same application first.** The per-user cap (`createWithSessionCap`, now implemented by the memory store) applies first. At global capacity the store sweeps expired sessions, then replaces the same user's oldest session. A new user takes the least recently used session of the same application's user holding the most sessions, if that user holds more than one. Otherwise it evicts the application's least recently used session — 0.3.2's eviction, scoped to the application — so a store full of one session per user still admits new logins as before. Only when the application holds no session at all (the store is full of other applications' sessions) is the store-wide oldest session evicted, as in 0.3.2, so the application's first login is still admitted. `AuthStoreCapacityError` (`code: 'auth_session_store_capacity'`; callback `errorPath?code=login_unavailable`, audit `auth.login.failed` with `reason: 'session_store_capacity'`) remains exported but a store with any session never raises it.
- **PostgreSQL `maxSessionsPerUser` race fixed.** `createWithSessionCap` and `evictOldestForUser` run in their own READ COMMITTED transaction (whatever `default_transaction_isolation` is) and take `pg_advisory_xact_lock(hashtext(applicationId), hashtext(userLookup))`, so parallel logins can no longer exceed the cap. Compatibility fallbacks, none of which fail a login: handed a caller's REPEATABLE READ / SERIALIZABLE transaction, the store writes without the lock as 0.3.2 did and warns once. If the database refuses READ COMMITTED or advisory locks (SQLSTATE `0A000`, `42883`, `42704`, `42501`, `25001`, `22023`), the store warns once and uses the 0.3.2 transaction from then on. Other errors raised before the write send only that one write down the 0.3.2 path. Raw results are read from both postgres-js (`rows[]`) and node-postgres (`{ rows }`) drivers.
- **Per-runtime OIDC discovery cache.** The process-wide cache keyed by provider id + issuer could hand one runtime another runtime's `openid-client` configuration, including its client credentials. Each runtime now owns its cache, keyed by a fingerprint of the client registration.
- **Prototype-safe keyrings.** `Keyring.subkeys`, `keysById` and `envelopeAesByKeyId` are now frozen null-prototype records read only through own-property lookups; their public types are unchanged from 0.3.2. A forged envelope naming `__proto__`, `constructor` or `toString` now fails as `EnvelopeError('Unknown envelope key id')` instead of passing an `Object.prototype` member to `createDecipheriv`. An active key id `__proto__` is rejected at config validation (0.3.2 broke every login with it); a decrypt-only `__proto__` key is skipped with a warning, since 0.3.2 started with it but could never use it. Ids that 0.3.2 loaded still load, including `constructor` and `prototype`. Empty ids, ids containing `.` (the envelope separator, which seal envelopes that cannot be opened) and ids over 256 characters log a one-time warning that recommends rotation. Existing envelopes still decrypt.

### Added

- `AuthStoreCapacityError`, `AuthStoreErrorCode`, `isAuthStoreCapacityError`, and the `MemoryStoreOptions` and `LoginStartLimitConfig` types.
- `LoginTransactionStore.supportsClientBucket` (optional flag; set by the built-in stores).
- `AuthMetrics.onLoginRateLimited`, `AuthMetrics.onLoginStartLimitWarning`.
- `NormalizedAuthRuntimeConfig.transactions.loginStartLimit` (optional in the type; always set by `validateAuthRuntimeConfig`; absent means the defaults).
- `@plumbus/auth/postgres`: `PostgresLoginTransactionStoreOptions`, `POSTGRES_MAX_OUTSTANDING_TRANSACTIONS_DEFAULT`, and `authLoginTransactionsWithClientBucket` (the table after migration `0002`). `authLoginTransactions` is unchanged from 0.3.2 (migration `0001` columns and indexes), so app queries and drizzle drift checks using it keep working on an unmigrated database. `checkAuthSchemaCompatibility` warns (does not fail) when `auth_login_transactions.client_bucket` is missing and names migration `0002`, and it now also reads node-postgres `{ rows }` results.
- `FakeOidcProvider.lastTokenRequest` (testing).

### Behaviour changes for existing apps

- Login starts above 60 per minute from one **public** client address get `429` (loopback/private addresses are never limited unless `limitPrivateClients: true`). Behind a proxy or CDN on a public address without `trustProxy`, its users share that quota; configure `trustProxy`, raise `max`, or set `loginStartLimit: false`.
- PostgreSQL: once `auth_login_transactions` holds 100,000 rows, new login starts evict pending ones (per-client with `0002`, oldest-first without). 0.3.2 had no cap.
- Memory session store at capacity: evicts within the same application first (see above); an application with no session takes the store-wide oldest, as in 0.3.2. No login is refused. The victim is chosen fairly (same user, then the heaviest user, then least recently used instead of oldest).
- New one-time `console.warn` messages listed above.

### Migration

- `migrations/0002_auth_login_transaction_client_bucket.sql` (**recommended, not required**): `ALTER TABLE auth_login_transactions ADD COLUMN IF NOT EXISTS client_bucket text` plus index `(client_bucket, created_at)`. Apply it before or after deploying. Instances on 0.3.2 keep working against the migrated table.

## 0.3.2 — 2026-12-11

Memory bounds, crypto, and PostgreSQL sweep performance fixes. No database migration and no peer range changes.

### Fixed

- **Bounded in-memory stores.** Added `maxEntries` bounds and O(1) secondary indexes to `createMemorySessionStore` and `createMemoryLoginTransactionStore` (rejecting overflow rather than evicting live login transactions), plus a production startup warning.
- **Single-query `GET /auth/session` & hot-path crypto.** Added optional `inspectSession()` to eliminate duplicate session reads/decrypts, pre-derived `envelopeAesByKeyId` subkeys per keyring, validated Origin/CSRF before calling `resolveAuthorization()`, batched Postgres `deleteExpired()` deletes (`LIMIT 1000`), and added exponential backoff + lifecycle cleanup for OIDC discovery retries.

## 0.3.1 — 2026-10-13

### Fixed

- **Auth audit events are saved.** The runtime wrote events with only `action` and `metadata`, so `createDatabaseAuditWriter` (the documented wiring) failed on every login, logout, and session replacement: `audit_records.component` and `audit_records.outcome` are `NOT NULL`. Events now carry `component: 'plumbus.auth'` (exported as `AUTH_AUDIT_COMPONENT`) and an `outcome`: `denied` for `auth.login.denied`, `failure` for `auth.login.failed` and `auth.login.cancelled`, `success` for the rest. The emitter's writer is now typed as `AuditWriter` from `@plumbus/core`, so a missing field is a type error. (#79)
- **Failed audit writes say why.** `[@plumbus/auth] audit write failed for <event>` now includes the error message and code (from the driver error when Drizzle wraps it). Requests still never fail because of the audit write.
- **The expiry sweep no longer causes unhandled promise rejections.** Every minute the runtime deletes expired sessions and login transactions with `void store.deleteExpired(now)`. While the database was unreachable, each failed delete became an unhandled rejection. A failed sweep now logs one warning (`[@plumbus/auth] expired sessions sweep failed; retrying next sweep`, with the error message) and runs again on the next sweep. (#80)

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

- Join the coordinated core 0.7.x release family with updated Plumbus peer dependencies. This is a new minor line so legacy caret updates cannot silently select it. Runtime APIs in this package are unchanged.
- Update all installed Plumbus packages together; packages publish to npm’s default `latest` dist-tag. Read the [security release migration checklist](../../docs/upgrading-security-release.md) and run `plumbus init --patch` for agent wiring v16.

## 0.1.2 — 2026-08-10 — fake OIDC per-request subjects

### Fixed

- **`authenticator` is now stable across `initialize()`.** `createAuthRuntime` previously returned a getter that resolved to the live session authenticator only after `initialize()`, but `createServer({ authenticationRuntime })` captures `routeConfig.requestAuthenticator` synchronously at bootstrap — before the auth plugin calls `initialize()`. Apps following the documented wiring therefore got the pre-init anonymous stub, and cookie sessions never authenticated partner (or convention) routes. The runtime now exposes a single delegating authenticator that resolves the live session authenticator at request time, so a `authenticator` reference captured before `initialize()` authenticates sessions correctly once initialized. Regression-tested in `src/__tests__/integration.test.ts`.

### Added

- **Fake OIDC `fake_sub`** — `startFakeOidcProvider` accepts a per-request subject via `fake_sub` on `GET`/`POST /authorize` (query or form body), falling back to startup `subOverride` / `test-subject`. Access tokens are bound to that subject so `/userinfo` returns the matching `sub` (unless `userinfoSubOverride` is set for mismatch tests).
- **Partner API session smoke (example)** — [`examples/auth-partner-api-session-smoke`](../../examples/auth-partner-api-session-smoke/) covers cookie session → `@plumbus/api` partner routes with `tenantId` mapping and Bearer coexistence (outside the workspace graph). The example captures `runtime.authenticator` before `initialize()` to mirror the real `createServer` wiring.

## 0.1.1 — 2026-07-26 — login application context

### Added

- **Login application context (`loginContext`).** Applications can attach a small, trusted context object when login starts and receive it in `resolveIdentity` after the callback validates — the missing piece for invitation-only registration, workspace invitations, account linking, and administrative onboarding links. Previously `resolveIdentity` saw only the verified external identity, so an unknown subject that followed a valid invitation was indistinguishable from any other unknown subject.
- **`loginContext.resolve` hook** — receives `{ providerId, returnTo, params, cookies }` and returns `{ type, data? }` or `undefined`. Runs under `timeouts.resolver`. Resolve the invitation server-side and return a derived reference (an id), never the raw token.
- **`loginContext.params`** — login-URL query parameters the application owns. They are stripped from the request **before** provider-parameter validation, so they are accepted on `/auth/login[/:provider]` and can never be appended to the authorization URL. Names must match `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`, must not collide with `returnTo` or an OIDC reserved parameter, and are capped at 8 entries.
- **`loginContext.maxBytes`** — serialized context size cap. Default `1024`, ceiling `4096`. Context must be JSON-serializable and is re-serialized before sealing.
- **Optional second argument to `resolveIdentity`** — `IdentityResolutionContext`, carrying `applicationContext` when one was attached.
- **New exported types** — `AuthLoginApplicationContext`, `IdentityResolutionContext`, `LoginContextRequest`, `ResolveLoginContext`.

### Security

- Context is sealed inside the existing login transaction, so it inherits that record's guarantees: encrypted, browser-bound, single-use, and **expiring with `transactions.ttl`** (default `10m`, ceiling 6h). It has no independent lifetime and no renewal path. Expired, replayed, wrong-browser, and wrong-provider transactions fail before `resolveIdentity` runs and never surface it.
- Context is never sent to the identity provider, never written to the session cookie, never returned by `/auth/session`, never persisted in the session record, and never emitted to audit (metadata remains allowlisted to `providerId`, `reason`, `requestId`, `durationMs`).
- **Fails closed:** a hook that throws or exceeds `timeouts.resolver` fails the login start with **`503 login_unavailable`** rather than continuing without context. Oversized or non-JSON-serializable context fails with **`400 invalid_request`** before the provider redirect.
- Login context proves the attempt carried a valid invitation, **not** that the intended recipient completed it — a link holder can bind an invitation to their own identity. Cross-check the invitation against verified claims in `resolveIdentity` (requiring `email_verified`), or accept bearer-link semantics deliberately. Admission side effects must be idempotent: the transaction is already consumed when `resolveIdentity` runs, so a throw or timeout leaves a retry facing a spent invitation. See [`docs/auth/security.md`](https://github.com/plumbus-framework/plumbus/blob/main/docs/auth/security.md#login-context).

### Compatibility

**Agent wiring:** `@plumbus/core` **0.6.12** raises `AGENT_WIRING_VERSION` to 10 so generated agent instructions point coding agents at the `loginContext` admission recipe. Run `plumbus init --patch` after upgrading. Not required to use the feature — the shipped `instructions/` are read from `node_modules` either way.

Fully additive. `loginContext` is optional, the second `resolveIdentity` argument is optional, and the transaction payload field is optional (no schema version change, no migration). Existing single-argument `resolveIdentity` implementations and configs without `loginContext` behave exactly as before. Peer `@plumbus/core` unchanged at `0.6.x`; `@plumbus/auth-cognito` `0.1.x` peer range unaffected.

## 0.1.0

### Added

- OIDC RP runtime: `createAuthRuntime`, discovery, Code+PKCE(S256), opaque `__Host-plumbus_session` sessions (capped multi-session, default 5/user), CSRF via `GET /auth/session` + `X-CSRF-Token`, the six `/auth` routes, resolver hooks, memory+PostgreSQL protected stores, provider-integration contract. Peer: `@plumbus/core 0.6.x`.
- **`docs/auth/`** — human documentation and agent instructions (`instructions/`).
- **npm publish** — CI workflow publishes `@plumbus/auth` after `@plumbus/core`.
