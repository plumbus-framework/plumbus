# Sessions and CSRF

**Previous:** [providers.md](./providers.md) · **Next:** [cognito.md](./cognito.md)

`@plumbus/auth` uses **opaque server-side sessions** — the browser holds only a random cookie value; roles and scopes are resolved on each request.

---

## Session cookie

| Property | Value |
|---|---|
| Name | `__Host-plumbus_session` (configurable via `session.cookieName`) |
| Contents | Opaque random token — not a JWT |
| Flags | `HttpOnly`, `Secure` (production), `SameSite` from `session.sameSite` (default `Lax`), `Path=/` |
| Prefix | `__Host-` requires HTTPS and forbids `Domain` attribute |

Login **binding** cookies always use `SameSite=Lax` so they are sent on the OIDC provider callback navigation.

The store indexes sessions by **HMAC(cookie value)** so raw tokens never appear in PostgreSQL.

Each runtime (`SessionManager`) backed by static `createStorageProtection()` keeps a per-runtime in-process LRU cache of up to **4,096** decrypted session principals keyed by `(applicationId, sessionRef, principalEnvelope)`. Decrypted `userId`, `subject`, and `csrfToken` values remain in process memory until LRU-evicted, removed on logout/expiry/revocation, or process exit; key rotation requires constructing a new runtime/session manager. Store lookup, expiry checks, CSRF checks, and `resolveAuthorization` still execute on every request.

---

## Authentication flow per request

```
Cookie present?
    │
    ▼
Load session from store → verify not expired
    │
    ▼
resolveAuthorization(principal) → roles, scopes, tenantId
    │
    ▼
ctx.auth populated → evaluateAccess() on capabilities
```

If authorization returns **`revoked`**, the session is deleted and the client receives anonymous auth.

---

## CSRF model

Mutating HTTP methods (`POST`, `PUT`, `PATCH`, `DELETE`) require:

1. Valid session cookie
2. **`Origin`** (or equivalent) matching `applicationBaseUrl` when cross-site rules apply
3. **`X-CSRF-Token`** header matching the session's stored CSRF hash

Safe methods (`GET`, `HEAD`, `OPTIONS`) do not require CSRF.

Failure returns **403** `{ error: 'csrf_failed' }` from auth routes; capability routes return the structured **`csrf_failed`** error via `authenticationFailureToHttp()`.

---

## `/auth/session` contract

**Request:** `GET /auth/session` with `credentials: 'include'`

**Anonymous response:**

```json
{ "authenticated": false }
```

**Authenticated response:**

```json
{
  "authenticated": true,
  "user": {
    "userId": "usr_abc",
    "roles": ["user"],
    "scopes": [],
    "tenantId": "ten_xyz",
    "provider": "oidc",
    "providerId": "okta",
    "authenticatedAt": "2026-07-21T12:00:00.000Z"
  },
  "csrfToken": "<token>",
  "expiresAt": "2026-07-28T12:00:00.000Z"
}
```

SPAs should:

1. Call `/auth/session` on load
2. Cache `csrfToken` in memory (not localStorage)
3. Attach `X-CSRF-Token` to mutating API calls
4. Re-fetch after login redirect or `401`/`403 csrf_failed`

**XSS note:** The CSRF token is readable by same-origin JavaScript — HttpOnly protects the session cookie, not the token returned in JSON. An XSS vulnerability yields fully authenticated API access. Deploy a strong CSP and treat XSS prevention as mandatory; see [security.md](./security.md#frontend-xss-and-content-security-policy).

---

## Frontend fetch example

```typescript
const session = await fetch("/auth/session", { credentials: "include" }).then((r) => r.json());

await fetch("/api/users/me", {
  method: "POST",
  credentials: "include",
  headers: {
    "Content-Type": "application/json",
    "X-CSRF-Token": session.csrfToken,
  },
  body: JSON.stringify({ action: "update" }),
});
```

`@plumbus/chat-ui`'s `<ChatPanel />` already uses `credentials: 'include'` — pair it with session auth by ensuring the chat turn route accepts cookie sessions.

---

## Session caps

`session.maxSessionsPerUser` (default **5**) evicts oldest sessions when a user logs in on a new device. Eviction emits **`auth.session.replaced`** audit events.

The cap is per application and user. With PostgreSQL stores it is enforced in a READ COMMITTED transaction under a per-user advisory lock, so parallel logins cannot exceed it whatever the database's default isolation level. A full in-memory session store first makes room from the same user, then from the same application's user holding the most sessions (only if they hold more than one, least recently used first); otherwise the same application's least recently used session. Only an application holding no session takes the store-wide oldest session (0.3.2 behaviour), so no login is refused. See [configuration.md](./configuration.md#in-memory-stores).

---

## Logout

```typescript
await fetch("/auth/logout", {
  method: "POST",
  credentials: "include",
  headers: { "X-CSRF-Token": csrfToken },
});
```

Response may include **`providerLogoutUrl`** for federated sign-out.
