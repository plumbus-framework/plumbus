# Auth Security

**Previous:** [cognito.md](./cognito.md) · **Next:** [testing.md](./testing.md)

Security properties of `@plumbus/auth` and how they compose with Plumbus deny-by-default access policies.

---

## Threat model summary

| Asset | Protection |
|---|---|
| Session identifier | Opaque random token; store holds HMAC hash only |
| Principal payload (userId, issuer, subject) | Envelope encryption at rest via `storageProtection`; bounded per-runtime decrypted-principal LRU cache in process memory |
| CSRF token | Stored as hash; compared timing-safe on mutating requests |
| Login state (PKCE verifier, nonce) | Short-lived transaction rows; browser binding cookie; per-client login-start limit |
| Application login context (`loginContext`) | Sealed in the same transaction row — see [Login context](#login-context) |
| OIDC tokens | Used during callback only — not stored in session cookie |

**Decrypted-principal cache.** When constructed with static `createStorageProtection()`, each runtime (`SessionManager`) keeps a bounded per-runtime in-process LRU cache of up to **4,096** decrypted session principal payloads keyed by `(applicationId, sessionRef, principalEnvelope)`. Each entry also stores its session expiry timestamp (`expiresAtMs`): cached entries retain the decrypted `userId`, `subject`, and `csrfToken` in process memory until evicted by LRU pressure, dropped on cache lookup or the 60-second background expiry sweep once expired, evicted on store misses or after logout/expiry/revocation, or process exit. Rotating storage protection keys requires creating a new runtime / session manager (which starts with an empty cache). Store lookup, session expiry check, Origin/CSRF verification, and `resolveAuthorization` still run on **every request**.

Authorization (**roles/scopes/tenant**) is re-resolved on **every request** via `resolveAuthorization`. Changing group membership in your directory takes effect on the next HTTP call (subject to resolver caching you add in app code).

This runtime follows [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700) (OAuth 2.0 Security BCP, Jan 2025) for authorization-code flows: PKCE for all clients, one-time state, mix-up defenses (`iss` validation + per-provider callback paths), exact redirect URIs, and no implicit or ROPC grants.

---

## Frontend XSS and Content-Security-Policy

**This session model assumes the frontend is free of cross-site scripting (XSS).** Deploy a strong **Content-Security-Policy** and treat XSS prevention as a load-bearing security control — not an optional hardening step.

The BFF / cookie-session pattern shifts the primary browser threat from **token theft** (bearer in `localStorage`) to **same-origin request forgery via XSS**:

| What HttpOnly protects | What it does *not* protect |
|---|---|
| Session cookie value — JavaScript cannot read it | Same-origin script reading **`csrfToken`** from `/auth/session` JSON |
| OIDC tokens — never stored in cookies | Same-origin script calling mutating APIs with **`credentials: 'include'`** + **`X-CSRF-Token`** |

`GET /auth/session` returns the CSRF token to same-origin JavaScript because the SPA must attach it on unsafe methods. An XSS payload can fetch that token and issue fully authenticated, CSRF-valid requests. **XSS therefore defeats CSRF** — this is inherent to the architecture, not a bypass bug.

Mitigations:

- **CSP** — restrict script sources; avoid inline script where possible; use nonces/hashes when inline is required.
- **Keep `csrfToken` in memory** — never `localStorage` or `sessionStorage` (generated clients and docs assume this).
- **Sanitize rendered HTML** and audit third-party script tags.
- **HttpOnly session cookies** still matter — they prevent direct cookie exfiltration to a cross-origin attacker without XSS.

See [sessions-and-csrf.md](./sessions-and-csrf.md) for the browser contract.

---

## OIDC protocol

- **Authorization code + PKCE (S256)** for all providers
- State parameter bound to login transaction row
- ID token validated against issuer JWKS at callback
- Optional UserInfo fetch when `fetchUserInfo: true`

Integrations may add query params but **cannot** skip signature or issuer checks.

---

## Cookie and transport

Production session cookies match the [OAuth 2.0 for Browser-Based Apps](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-browser-based-apps) BFF requirements:

| Property | Value |
|---|---|
| `Secure` | Required in production (HTTPS) |
| `HttpOnly` | Always |
| `Path` | `/` |
| `Domain` | Omitted — **`__Host-` prefix** enforces host-only cookies |
| Prefix | `__Host-` in production (`session.cookieName`, default `__Host-plumbus_session`) |

### SameSite (default Lax, Strict opt-in)

The Browser-Based Apps BCP recommends **`SameSite=Strict`** for BFF session cookies. This runtime defaults to **`SameSite=Lax`**:

- **Why Lax is default:** Inbound top-level navigations (deep links, some split-origin layouts) and cross-site API/SPA combinations often need the session cookie on safe cross-site GETs. Lax preserves those flows.
- **Compensation:** Mutating requests require a session-bound **`X-CSRF-Token`** plus **`Origin`** validation against `applicationBaseUrl` — an acceptable CSRF defense per BCP §6.1.3.3 when `Strict` is not used.
- **Strict opt-in:** Set **`session.sameSite: 'Strict'`** when your deployment is fully same-site and does not rely on cross-site inbound navigation after login. This aligns with the BCP SHOULD without changing CSRF requirements.

```typescript
session: {
  ttl: "7d",
  sameSite: "Strict",
},
```

**Login binding cookies always use `SameSite=Lax`** — they must be sent on the cross-site top-level GET from the OIDC provider to `/auth/callback/...`. Only the long-lived session cookie honors `session.sameSite`.

Auth routes emit security headers via `SECURITY_HEADERS` (frame denial, nosniff, etc.). Cross-origin API calls from the SPA require correct CORS **and** CSRF headers on mutating verbs.

See [sessions-and-csrf.md](./sessions-and-csrf.md).

### Shared-host and subdomain platforms

`SameSite` alone is insufficient when your BFF cohabits a registrable domain with untrusted apps (e.g. `*.vercel.app`, `*.herokuapp.com`, multi-tenant PaaS subdomains). The **`__Host-` prefix** (no `Domain` attribute, `Path=/`, `Secure`) is the recommended mitigation — cookies are not shared across sibling subdomains. Prefer a dedicated hostname for production auth rather than default shared-host URLs.

See [deployment.md](./deployment.md#urls-and-same-site).

---

## Resolver hooks

| Hook | Deny behavior |
|---|---|
| `resolveIdentity` | `{ status: 'denied' }` → login error redirect, no session |
| `resolveAuthorization` | `{ status: 'revoked' }` → session deleted, anonymous |

Keep resolver logic deterministic and within configured timeouts. Slow resolvers block request authentication and return **503** `authentication_unavailable` when the store is unreachable.

---

## Login context

`loginContext` lets an application attach trusted admission context (invitation, account link, administrative onboarding) to a login transaction and receive it in `resolveIdentity`. Configuration reference: [configuration.md](./configuration.md#login-context).

| Property | How it holds |
|---|---|
| Supplied server-side only | The value comes from the app's `loginContext.resolve` hook — declared query params are *inputs to a lookup*, never the stored value |
| Encrypted and integrity-protected | Sealed in the login-transaction envelope alongside the PKCE verifier |
| Bound to browser, state, provider, nonce | Same record as those values; consumption verifies all of them |
| Single-use | The containing transaction is single-use |
| **Time-limited** | Expires with the transaction — `transactions.ttl` (default `"10m"`, ceiling 6h); no separate lifetime, no renewal |
| Released only after callback validation | Read from the consumed payload after code exchange and ID-token verification |
| Never sent to the identity provider | Declared params are stripped before provider-parameter validation, so they cannot reach the authorization URL |
| Never in the browser | Not written to the session cookie and not returned by `/auth/session` |
| Not persisted in the session | Sessions store the principal only |
| Size-limited, JSON-only | Validated and re-serialized before sealing; over-budget or non-serializable context fails the login start |
| Absent from audit | Audit metadata is allowlisted to `providerId`, `reason`, `requestId`, `durationMs` |

**Fails closed.** A hook that throws or exceeds `timeouts.resolver` returns **503 `login_unavailable`** instead of starting a context-free login. Silently downgrading would turn an infrastructure blip into a wrong-reason denial at admission time.

### What login context does *not* protect against

Attaching context proves the login attempt carried a valid invitation — **not** that the person completing it is the intended recipient. Anyone holding an invitation link can bind it to their own IdP identity. Where that matters:

- Cross-check the invitation against verified claims in `resolveIdentity` (match the invited address, and require `email_verified` — an unverified email claim proves nothing).
- Otherwise, accept bearer-link semantics deliberately and keep invitation TTLs short.

**Make admission side effects idempotent.** `resolveIdentity` runs under `timeouts.resolver`, and any throw or timeout maps to a temporary failure *after* the transaction is consumed. A resolver that creates the user and burns the invitation non-idempotently leaves a retrying user with a spent invitation — key the operation on `(issuer, subject)`.

---

## Abuse and capacity controls

**Login transaction exhaustion.** Login start is unauthenticated, and a client that drops the binding cookie gets a new binding (and a new per-browser quota) every time. The defenses are:

1. **`transactions.loginStartLimit`** (on by default). It limits starts per client key (`request.ip`, IPv6 by /64) before any transaction is written. Live windows are never evicted; when the client table is full, new IPv6 /64s are charged to their /48 and everything else to a shared overflow bucket, so address rotation cannot reset counters. Loopback/private/CGNAT/link-local addresses are not limited (with or without `trustProxy`), because they cannot be told apart from a shared proxy or inner proxy hop; public addresses are. `limitPrivateClients: true` opts into limiting them. Configure `trustProxy` correctly so public clients behind your proxy are limited per client (the runtime warns once when it is missing); see [configuration.md](./configuration.md#login-start-limit).
2. **Stores never refuse a new login and evict fairly.** At capacity the memory store drops expired transactions, then the oldest transaction of the client bucket (IPv4 address / IPv6 /48, stored as an HMAC) holding the most. The PostgreSQL store does the same at `maxOutstandingTransactions` (default 100000): for large caps (`> 256`), every store instance first establishes an exact bounded baseline (`countUpTo`) before caching a bounded in-process headroom budget (`min(512, floor((cap - lastExactCount) / 8))` local creates or 2 seconds) and periodically re-anchors via exact counts, using `pg_stat_get_live_tuples` only as a one-way upper bound every 64 local creates to trigger earlier recounts when other instances insert heavily. At or above the cap, it drains expired rows in batches of 1,000 and confirms an exact bounded count before evicting; eviction runs under a non-blocking `pg_try_advisory_xact_lock` (so concurrent creates at the cap do not stall the connection pool) in a single SQL statement that revalidates the exact overflow budget (`overflow_budget` CTE), evicts expired rows first so live rows are never evicted while expired rows remain, and deletes up to 1,000 overflow rows ranked by descending remaining bucket depth (skipping locked expired rows with `FOR UPDATE SKIP LOCKED`, matching repeated heaviest-bucket eviction across multiple buckets). A flooder evicts its own pending logins; an evicted transaction fails its callback safely.
3. The 60-second sweep removes expired rows.

Residual risk: an attacker with many addresses (a botnet, or many /48s) gets that many quotas and buckets; once every bucket holds one transaction, eviction falls back to oldest-first, which shortens the time a real user has to finish login to about `capacity ÷ attack rate`. During a large multi-prefix flood, new clients may share the overflow quota until windows expire. The PostgreSQL cap is soft under concurrency and multi-instance headroom: concurrent creates arriving while an eviction lock is held, or multiple instances independently caching bounded headroom while far below the cap, can briefly overshoot the cap before converging back via batched evictions. Add edge rate limiting (WAF/CDN) for internet-facing deployments.

**Session store capacity.** Logins evict within their own application first. The memory session store applies the per-user cap first. At global capacity it sweeps expired sessions, then replaces the same user's oldest session in the same application. A new user takes the least recently used session of the same application's user holding the most sessions, if that user holds more than one (fair share), so one account cannot occupy the store and lock everyone else out. Otherwise it evicts the application's least recently used session (0.3.2's eviction, scoped to the application), so new logins keep working when every user holds one session. Only when the application holds no session at all — the store is full of other applications' sessions — is the store-wide oldest session evicted (0.3.2 behaviour), admitting that application's first login; after that its users evict within the application. Use one memory store per application for full isolation.

**Concurrent session caps (PostgreSQL).** `createWithSessionCap` and `evictOldestForUser` run in a `READ COMMITTED` transaction and take `pg_advisory_xact_lock(hashtext(applicationId), hashtext(userLookup))`, then insert and evict excess rows in a single data-modifying CTE (`createWithSessionCap`). On a database handle whose default isolation is `READ COMMITTED`, the store checks `current_setting('transaction_isolation')` and acquires the advisory lock in one statement, saving a `SET TRANSACTION` round-trip. Whenever the observed isolation level is not `read committed` — including `REPEATABLE READ`, `SERIALIZABLE`, or an unreadable result from an opaque driver — the store retries in an explicit `READ COMMITTED` transaction before writing and uses explicit `READ COMMITTED` + direct locking on subsequent calls, so parallel logins by one user on different connections remain serialized and `maxSessionsPerUser` holds. Under `REPEATABLE READ` or `SERIALIZABLE` the snapshot predates the lock wait, so the lock would not help: if the store is handed a caller's transaction at such a level, it writes without the lock and warns once (concurrent logins inside such transactions can then exceed the cap). If the database refuses `READ COMMITTED` or advisory locks (SQLSTATE `0A000`, `42883`, `42704`, `42501`, `25001`, `22023`), the store warns once and falls back to the single-statement CTE without the per-user lock from then on, so logins never fail because of the lock. Other errors raised before the session is written only send that one write down the fallback path. Raw results are read from both postgres-js (`rows[]`) and node-postgres (`{ rows }`) drivers.

**Discovery isolation.** Discovered OIDC configurations embed the client id, client secret, client authentication method and bounded fetch. Each runtime owns its discovery cache, keyed by a fingerprint of that registration (provider id, issuer, client id, auth method, a SHA-256 of the secret, environment, fetch timeout). Two runtimes in one process that register different clients for the same issuer never share credentials.

**Storage key ids.** Keys are held in frozen null-prototype records and read only through own-property lookups, so a key id's characters cannot reach object prototypes. Only an active key named `__proto__` is rejected, because 0.3.2 broke every login with it; a decrypt-only `__proto__` is skipped with a warning. Ids that break the envelope format (empty, or containing `.`) and ids over 256 characters load with a one-time warning, as they loaded in 0.3.2 (see [configuration.md](./configuration.md#storage-protection)). A forged envelope naming `__proto__`, `constructor` or `toString` fails as an unknown key id.

---

## Audit events

When `auditWriter` is configured, the runtime emits:

| Event | When |
|---|---|
| `auth.login.started` | Redirect to IdP |
| `auth.login.succeeded` | Session created after callback |
| `auth.login.failed` / `cancelled` / `denied` | Callback errors (`reason: 'session_store_capacity'` if a session store refuses the new session; the built-in memory store no longer does) |
| `auth.logout` | Local session cleared |
| `auth.session.replaced` | Session cap eviction |

Metadata is passed through `sanitizeAuditMetadata()` — never log raw cookies or CSRF tokens.

Every event is written with `component: 'plumbus.auth'` (exported as `AUTH_AUDIT_COMPONENT`) and an `outcome`: `denied` for `auth.login.denied`, `failure` for `auth.login.failed` and `auth.login.cancelled`, and `success` for the rest. A failed write never fails the request; it logs `[@plumbus/auth] audit write failed for <event>` with the writer's error message and code, and calls `metrics.onAuditFailure`.

---

## Plumbus access policies

Session auth populates the same **`ctx.auth`** shape as JWT/OIDC adapters:

- `userId`, `roles`, `scopes`, `tenantId`, `provider`, `providerId`, `authenticatedAt`

Capability **`access`** policies remain authoritative. Frontend route guards (including `@plumbus/ui` generated helpers) are UX only.

---

## Secrets management

| Secret | Purpose |
|---|---|
| OIDC client secrets | Per-provider `{ env: '...' }` |
| Storage protection keys | HMAC + AEAD for store payloads |
| (Optional) separate DB encryption | `PLUMBUS_ENCRYPTION_KEY` for entity fields — orthogonal to auth stores |

Rotate storage protection keys with a migration plan. **`decryptOnlyKeys` retains envelope decryption for sealed payloads** (principal envelopes, login transactions) but **does not preserve live sessions:** session lookup HMACs (`session-id-hmac`, `user-lookup-hmac`, `csrf-hmac`) are computed only from `activeKey`, so changing the active key makes existing sessions unfindable even when the previous key remains listed for decrypt-only use. Plan for a forced global re-login on rotation, or accept that tradeoff explicitly.

---

## IdP lifecycle and machine clients

- **IdP disablement / back-channel logout / SCIM** are out of scope for MVP. Local logout always clears the Plumbus session (`POST /auth/logout`); federated single logout requires provider-specific integration hooks when you need it.
- **Stale bearer credentials:** When a request includes a non-empty `Authorization` header, the composite authenticator validates bearer first and returns **`401 invalid_authorization`** on failure — it does **not** fall back to the session cookie. Browsers mixing bearer headers with session cookies must send a valid bearer token or omit the header entirely.

---

## Related docs

- [Plumbus security model](../security/security-model.md)
- [deployment.md](./deployment.md)
