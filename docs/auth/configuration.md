# Auth Runtime Configuration

**Previous:** [getting-started.md](./getting-started.md) · **Next:** [providers.md](./providers.md)

Reference for `AuthRuntimeConfig` passed to `createAuthRuntime()`. Validation runs through `validateAuthRuntimeConfig()` at runtime construction.

---

## Required fields

| Field | Type | Description |
|---|---|---|
| `applicationId` | `string` | Logical app id — scopes session and transaction rows in shared databases |
| `environment` | `'development' \| 'production'` | Influences cookie `Secure` flag and same-site assertions |
| `externalBaseUrl` | `string` | Public URL of the auth routes (where browsers hit `/auth/*`) |
| `applicationBaseUrl` | `string` | SPA or server-rendered app origin (for `returnTo` validation) |
| `defaultReturnPath` | `string` | Relative path after login when `returnTo` is omitted (must start with `/`) |
| `errorPath` | `string` | Relative path for login error redirects |
| `session.ttl` | duration string | Session lifetime (e.g. `"7d"`, `"12h"`) — parsed by core duration helper |
| `sessionStore` | `SessionStore` | Opaque session persistence |
| `transactionStore` | `LoginTransactionStore` | Short-lived login state |
| `storageProtection` | `StorageProtectionConfig` | HMAC + envelope encryption for stored payloads |
| `providers` | `Record<string, OidcProviderRegistration>` | At least one OIDC provider |
| `resolveIdentity` | `ResolveIdentity` | Admit or deny external identities |
| `resolveAuthorization` | `ResolveAuthorization` | Map session principal → roles/scopes/tenant |

---

## Optional fields

| Field | Default | Description |
|---|---|---|
| `basePath` | `'/auth'` | Route prefix for all auth endpoints |
| `defaultProvider` | — | Provider id for `GET /auth/login` |
| `session.cookieName` | `__Host-plumbus_session` | Session cookie name (`__Host-` prefix enforces secure, path=/, no Domain) |
| `session.sameSite` | `'Lax'` | Session cookie `SameSite` attribute (`'Lax'` or `'Strict'`). Login binding cookies always use `Lax`. |
| `session.maxSessionsPerUser` | `5` | Oldest sessions evicted when cap exceeded |
| `transactions.ttl` | `"10m"` | Login transaction lifetime (also bounds login context — see below) |
| `transactions.maxOutstandingPerBrowser` | `5` | Binding-cookie scoped cap (1–20) |
| `transactions.loginStartLimit` | `{ max: 60, window: "1m", maxTrackedClients: 10000, overflowMax: 600 }` | Per-client limit on `GET /auth/login[/:provider]`, checked before a login transaction is created. `false` disables it. See [Login-start limit](#login-start-limit) |
| `loginContext.resolve` | — | Hook that attaches trusted app context to a login transaction |
| `loginContext.params` | `[]` | Login-URL query params owned by the app (never forwarded to the IdP) |
| `loginContext.maxBytes` | `1024` | Serialized context size cap (ceiling `4096`) |
| `timeouts.resolver` | `"5s"` | `resolveIdentity` / `resolveAuthorization` budget |
| `timeouts.providerFetch` | `"10s"` | OIDC discovery and token endpoint fetch budget |
| `limits.maxRoles` | `256` | Truncation guard on authorization output |
| `limits.maxScopes` | `1024` | Truncation guard on authorization output |
| `deployment.assumeSameSite` | `false` | Skip same-site URL assertion (local dev only) |
| `auditWriter` | — | Plumbus `AuditWriter` for auth lifecycle events |

Pass `auditWriter` or inject via `createAuthRuntime(config, { auditWriter })`.

---

## URL semantics

```
externalBaseUrl   → where /auth/login and /auth/callback are registered
applicationBaseUrl → where returnTo paths resolve (your SPA)
```

For a typical split deployment:

- API + auth routes: `https://api.example.com`
- Frontend: `https://app.example.com`

Set `externalBaseUrl` to the API origin and `applicationBaseUrl` to the SPA origin. `returnTo` must be a **relative path** on the application origin (e.g. `/dashboard`), never an absolute off-site URL. The callback redirects both successful logins (including `defaultReturnPath`) and failures (`errorPath` with `code` and `requestId`) to the application origin, including its port. When both origins match, redirects stay relative.

`assertSameSiteDeployment()` compares registrable domains unless `deployment.assumeSameSite: true`.

---

## Login-start limit

Anyone can call `GET /auth/login[/:provider]`, and every call writes a login transaction. A client that never keeps the binding cookie gets a fresh binding each time, so `transactions.maxOutstandingPerBrowser` alone cannot bound it. `transactions.loginStartLimit` is the pre-creation control: it is checked before `loginContext.resolve` runs and before any transaction is written.

```typescript
transactions: {
  loginStartLimit: { max: 60, window: "1m", maxTrackedClients: 10_000, overflowMax: 600 }, // the defaults
  // loginStartLimit: false,  // only when a gateway already rate-limits /auth/login
},
```

| Field | Default | Range | Meaning |
|---|---|---|---|
| `max` | `60` | 1–10000 | Login starts allowed per client per window |
| `window` | `"1m"` | 1s–1h | Fixed window length |
| `maxTrackedClients` | `10000` | 100–1000000 | Client keys tracked at once; memory stays bounded |
| `overflowMax` | `10 × max` (≤ 100000) | 1–100000 | Starts per window in the shared overflow bucket (see below) |
| `limitPrivateClients` | `false` | boolean | Also limit loopback/private/shared/link-local client addresses (see below) |

- **Client key:** Fastify `request.ip`. IPv4 and IPv4-mapped IPv6 key on the full address. Other IPv6 addresses key on their /64, because one subscriber usually holds a whole /64.
- **When the client table is full:** a live window is never dropped, so rotating through fresh addresses cannot reset anyone's counter. A new IPv6 /64 is charged to its **/48** instead (limit `max`; while that /48 window is live, every untracked /64 in it keeps charging it). Everything else — IPv4, unparseable addresses, or a /48 when the /48 table (`max(16, maxTrackedClients ÷ 10)` prefixes) is also full — shares one **overflow** bucket limited to `overflowMax` per window. Clients already tracked keep their own window. A flood from one /48 therefore gets at most one start per free slot plus one `max` quota; new legitimate clients during a large multi-prefix flood may share the overflow quota until windows expire.
- **Proxies:** `request.ip` follows Fastify's `trustProxy`. Behind a load balancer or reverse proxy, set `trustProxy` on the Plumbus server (`ServerConfig.trustProxy`, or `TRUST_PROXY` for `plumbus start` / `plumbus dev`) to the proxy addresses/CIDRs or `true`. Don't trust `X-Forwarded-For` from the open internet, because that lets an attacker choose its own key.
- **Private addresses are not limited by default:** a login start whose `request.ip` is a loopback (`127.0.0.0/8`, `::1`), private (RFC 1918, `fc00::/7`), shared (`100.64.0.0/10`, CGNAT and many cloud load balancers) or link-local address is **not limited**, with or without `trustProxy`. Such an address is usually shared infrastructure: the directly connected proxy or load balancer, or an inner proxy hop that `trustProxy` stopped at (for example a load balancer that overwrote `X-Forwarded-For`). Limiting it would refuse real users; local development and E2E runs on `127.0.0.1` are unaffected too. Public client addresses are limited, including forwarded ones once `trustProxy` resolves them. To limit intranet clients as well, configure `trustProxy` so `request.ip` is the real client and set `limitPrivateClients: true`. Requests without a usable client address (`request.ip` absent or not an IP literal — a Unix-socket listener, or a trusted proxy that forwards none) are never limited, because they would all share one quota (one-time warning `unknown_client_not_limited`).
- **Public proxies and CDNs not covered by `trustProxy`:** a proxy or CDN on a public address that `trustProxy` does not trust (unset, or a partial trust list such as trusting only your load balancer behind a CDN) is limited like any client, so all its users share one quota. Configure `trustProxy` for it, raise `max`, or set `loginStartLimit: false`.
- **Misconfiguration warnings:** while the limiter is on, the runtime logs one-time `console.warn` messages (`[@plumbus/auth] …`) and calls `metrics.onLoginStartLimitWarning(warning)`:
  - `trust_proxy_unset` — at route registration, when the Fastify instance has no `trustProxy` (read from `app.initialConfig.trustProxy`, or from the options Fastify was created with, since Fastify 5 leaves it out of `initialConfig`; if neither is readable, the first login request decides by whether Fastify set `request.ips`). Ignore it if clients connect directly.
  - `private_client_not_limited` — the first login start whose `request.ip` is a loopback/private/shared/link-local address (with `limitPrivateClients` off); it is not limited (see above).
  - `unknown_client_not_limited` — the first login start without a usable client address (`request.ip` absent or not an IP literal); such requests are not limited, with or without `trustProxy` (see above).
  - `forwarded_client_limited` — the first `429` to a public peer whose request carries `X-Forwarded-For`, `Forwarded` or `X-Real-IP` while `trustProxy` is unset: probably a public proxy or CDN whose users share one quota. The header does not exempt the peer (anyone can send it).
- **Over the limit:** `429 { "error": "too_many_login_attempts" }` with a `Retry-After` header (seconds), plus `metrics.onLoginRateLimited(providerId)`. No audit event is written, so a flood cannot flood the audit log.
- **Scope:** one limiter per runtime and process. With N instances behind a load balancer the effective limit is up to N × `max`.
- **Legitimate use:** several tabs, retries and short bursts from one office NAT fit within the default. Raise `max` for large NATed populations instead of disabling the limiter.

---

## In-memory stores

`createMemorySessionStore({ maxEntries })` and `createMemoryLoginTransactionStore({ maxEntries })` (default `maxEntries` 10000) are for development, tests and single-process deployments. Both stay bounded:

| Store | When full |
|---|---|
| Login transactions | Sweeps expired transactions, then evicts the oldest transaction of the **client bucket holding the most** outstanding transactions. Each transaction records its client bucket (IPv4 address or IPv6 /48 of `request.ip`, stored only as a keyed HMAC); a transaction without one is its own bucket. A flooding client evicts its own pending logins, not a user who is still at the identity provider. When every bucket holds one transaction, the oldest overall is evicted. A new login can always start; an evicted login's callback fails with `login_failed` and the user starts again. |
| Sessions | Applies the user's `maxSessionsPerUser` cap first. It tracks the earliest expiry across stored sessions so full expiry sweeps are skipped in O(1) at capacity when no entry can have expired yet. Otherwise it sweeps expired sessions and, if the store is still full, replaces the **same user's** oldest session in the same application. A user with no session yet takes the **least recently used** session of the user holding the most sessions in the **same application**, if that user holds more than one (fair share). Otherwise the **least recently used** session of the same application is evicted (0.3.2's eviction, scoped to the application). Another application's session is evicted only when the application holds no session at all (the store is full of other applications' sessions): then the store-wide oldest session makes room, as in 0.3.2, so the application's first login is admitted. Give each application its own memory store to keep applications fully apart. |

`maxEntries` is shared by every application using the same store instance. Give each application its own memory store so one cannot fill capacity for another.

## PostgreSQL login-transaction cap

`createPostgresLoginTransactionStore(db, { maxOutstandingTransactions })` bounds `auth_login_transactions` (default `100000`; `false` disables). For large caps (`> 256`), each store instance first runs an exact bounded count (`countUpTo`) to establish a baseline before skipping any scans. While safely below the cap, it skips table scans for at most `min(512, floor((cap - lastExactCount) / 8))` local creates or 2 seconds, whichever comes first, then re-anchors via an exact bounded count. Within that headroom window, an O(1) PostgreSQL catalog probe (`greatest(pg_stat_get_live_tuples, reltuples)`, gated on `track_counts = 'on'` and `pg_stat_get_live_tuples > 0`) runs every 64 local creates strictly as a one-way upper bound (`max(lastExactCount + localInserts, catalogEstimate)`) to trigger an earlier exact recount when other instances insert heavily — stale-low statistics can never grant initial headroom, lower the local count, or extend the headroom window, and catalog estimates never authorize deleting live rows. Whenever an exact count is at or above the cap, the store drains expired rows in batches of 1,000 (up to 10 passes per create, using `FOR UPDATE SKIP LOCKED` with fallback on SQLSTATE `42501` — guarded by a savepoint when inside a caller transaction — so concurrent sweeps do not deadlock) and recounts before evicting; unreadable row counts never grant headroom. If eviction is still needed, it runs in a `READ COMMITTED` transaction taking a non-blocking `pg_try_advisory_xact_lock` (falling back cleanly when advisory locks are unavailable): if another concurrent create is already evicting, the caller skips the eviction pass immediately without blocking the connection pool and inserts right away while the in-flight eviction and subsequent uncontested creates converge the table to the cap. The eviction itself runs a single SQL statement that revalidates the exact overflow budget inside the statement (`overflow_budget` CTE), deletes up to 1,000 overflow rows per pass, and always evicts unlocked expired rows (`expires_at <= now`, using `FOR UPDATE SKIP LOCKED` with the same `42501` fallback so locked expired rows do not block eviction) first before selecting live victims. Remaining live evictions are ranked by descending remaining `client_bucket` depth (oldest first within ties, matching repeated heaviest-bucket eviction across multiple buckets; rows written without a bucket each count as their own). The cap counts every application sharing the table, and it is soft under concurrency and multi-instance headroom: parallel creates while an eviction lock is held, or multiple instances independently caching bounded headroom while far below the cap, can briefly overshoot the cap before converging back via batched evictions. If another writer removes a selected row first, the store rechecks overflow once with the unused portion of the 1,000-row budget. A large overage after lowering the cap can take several creates to clear. PostgreSQL session stores have no global entry cap.

Per-client eviction needs the `client_bucket` column from migration `0002_auth_login_transaction_client_bucket.sql` (**recommended, not required**). The store checks for the column on first use. Without it, logins work exactly as before: the store never reads or writes the column, and at the cap it evicts the **oldest** pending logins, so a flood can then evict a legitimate pending login. A one-time warning recommends the migration. The check is repeated every 5 minutes while the column is missing, so applying `0002` to a running deployment takes effect without a restart. See [deployment.md](./deployment.md#postgresql-stores).

`@plumbus/auth/postgres` exports the table twice: `authLoginTransactions` is the migration-`0001` shape, unchanged from 0.3.2, so app queries and drizzle drift checks that use it work on an unmigrated database; `authLoginTransactionsWithClientBucket` adds the `client_bucket` column and index and is for databases where `0002` is applied.

**Custom login-transaction stores.** The runtime passes `clientBucket` only to a store that declares `supportsClientBucket: true` (the built-in memory and PostgreSQL stores do). A custom store without the flag receives records with exactly the 0.3.2 keys; set the flag and persist the optional `clientBucket` (an HMAC, or `null`) to evict per client when full.

---

## Login context

`resolveIdentity` normally sees only the verified external identity, so an unknown subject that followed an invitation link is indistinguishable from any other unknown subject. **`loginContext`** closes that gap: the app attaches a small trusted object when login starts, and receives it back at admission time.

```typescript
loginContext: {
  params: ["invite"],           // query params on /auth/login[/:provider] owned by the app
  maxBytes: 1024,               // optional — serialized size cap, ceiling 4096
  resolve: async ({ providerId, returnTo, params, cookies }) => {
    const invitation = await invitations.findUsable(params.invite);
    return invitation
      ? { type: "invitation", data: { invitationId: invitation.id } }
      : undefined;              // undefined → ordinary login, no context attached
  },
},
```

```typescript
resolveIdentity: async (identity, context) => {
  const existing = await users.findByOidc(identity.issuer, identity.subject);
  if (existing) return { status: "admitted", userId: existing.id };

  const invitationId = context?.applicationContext?.data?.invitationId;
  if (typeof invitationId !== "string") return { status: "denied" };

  const user = await acceptInvitation(invitationId, identity); // must be idempotent
  return user ? { status: "admitted", userId: user.id } : { status: "denied" };
},
```

### How it travels

The resolved object is sealed inside the **existing login transaction** — the same encrypted, browser-bound, single-use record that carries `state`, `nonce`, and the PKCE verifier. It is handed to `resolveIdentity` only after the callback validates and that transaction is consumed.

**Lifetime is `transactions.ttl`** (default `"10m"`, ceiling 6h). Context does not get its own TTL and cannot outlive the login attempt it belongs to: an expired transaction is rejected before `resolveIdentity` runs, and the periodic sweep deletes expired rows. Shorten `transactions.ttl` to tighten the window in which a started login can be completed.

### Declared params

Query parameters listed in `loginContext.params` are removed from the request **before** provider-parameter validation. Two consequences:

- They cannot reach the identity provider — declared params are never appended to the authorization URL.
- They are the only extra params accepted on the login routes. Undeclared params are still validated as provider parameters and rejected with `400 invalid_request` unless a provider integration allows them.

Param names must match `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`, must not collide with `returnTo` or an OIDC reserved parameter, and are capped at 8 entries.

### Failure behavior

| Situation | Result |
|---|---|
| Hook returns `undefined` | Ordinary login — `resolveIdentity` receives no `applicationContext` |
| Hook throws or exceeds `timeouts.resolver` | `503 login_unavailable` — login fails closed rather than silently continuing without context |
| Context is oversized or not JSON-serializable | `400 invalid_request` before the provider redirect |
| Transaction expired, replayed, wrong browser, or wrong provider | Callback fails as usual; context is never surfaced |

Context is validated and re-serialized before sealing, so only JSON-representable values survive. It never appears in `/auth/session`, the session record, or audit metadata. See [security.md](./security.md#login-context) for the full property list.

---

## Storage protection

Production deployments must configure a **32-byte** root key. Add prior keys under `decryptOnlyKeys` during rotation:

```typescript
storageProtection: {
  activeKey: {
    id: "k2",
    value: process.env.AUTH_STORAGE_KEY!, // 32-byte secret (64 hex chars)
  },
  decryptOnlyKeys: [
    { id: "k1", value: process.env.AUTH_STORAGE_KEY_PREVIOUS! },
  ],
},
```

Key ids are written into every envelope (`v1.gcm.<keyId>.<nonce>.<ciphertext>.<tag>`), which is split on `.`. Use 1–256 characters without `.`. An empty id or one containing `.` seals envelopes that can never be opened, and an id over 256 characters is repeated in every stored record. Such ids are still accepted, as in 0.3.2, but `createAuthRuntime()` / `createStorageProtection()` log a one-time warning that recommends rotating to a new id. Only an active key named `__proto__` is rejected (0.3.2 broke every login with it); a decrypt-only `__proto__` is skipped with a warning. Any other id works, including `constructor`, `prototype` and ids such as `projects/acme/keys/2024@v1`, because keys are held in null-prototype records and read only through own-property lookups. Existing envelopes keep decrypting as long as their key id is still configured.

Development may omit `storageProtection` entirely — the runtime generates an ephemeral dev key. For deterministic local tests, pass a fixed `activeKey` as above.

---

## Bearer coexistence

```typescript
createAuthRuntime(config, {
  bearer: createOidcAdapter({ issuer, audience }), // optional
});
```

Composite authentication checks **bearer first**, then session cookie. Use bearer for service accounts and session cookies for browser users.

---

## Health

`authenticationRuntime.describeHealth?.()` returns `{ status: 'ok' | 'degraded', providers: { [id]: 'available' | 'unavailable' } }` based on OIDC discovery probes during `initialize()`.

Wire into your ops dashboard alongside database and queue health.
