# @plumbus/auth — Framework

## Release family 0.4.0 (beta)

This package requires an explicit upgrade from its previous minor line. Current Plumbus peers (core 0.9 beta family, npm dist-tag `plumbus-next`): `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`. Install the matching versions of all Plumbus packages the app uses; do not bypass peer checks with `--force` or `--legacy-peer-deps`. Historical feature floors below describe earlier releases, not compatibility with this new family. Read the core `instructions/stabilization.md` checklist and refresh agent wiring with `plumbus init --patch --agent all` (v21).


`@plumbus/auth` is the **OIDC relying-party runtime** for Plumbus browser applications: hosted login redirect, authorization code + PKCE callback, opaque server sessions, CSRF, and protected PostgreSQL or memory stores. It is an **optional add-on** peer of `@plumbus/core` (version **`0.4.0-beta.0`**, core 0.9 beta family; peer `>=0.9.0-beta.0 <0.10.0`).

**`package.json` peer (framework releases):** `"@plumbus/core": ">=0.9.0-beta.0 <0.10.0"` — copy literally; see `packages/plumbus-core/instructions/peer-dependencies.md`.

## Package boundary

| Concern | Owned by |
|---|---|
| `HttpAuthenticationRuntime`, `RequestAuthenticator`, composite bearer/session precedence | `@plumbus/core` |
| `createAuthRuntime`, `/auth/*` routes, session + transaction stores, OIDC login flow | `@plumbus/auth` |
| Access policy evaluation | `@plumbus/core` (unchanged) |
| `AuditWriter` injection | `@plumbus/core` — optional sink wired into auth runtime |
| Cognito hosted UI param allowlist, logout URL builder | `@plumbus/auth-cognito` |

## When to install

```bash
pnpm add @plumbus/auth@plumbus-next
```

Install when the app needs **browser login** with **HttpOnly session cookies**. Skip when all traffic uses bearer JWT/OIDC adapters only (`createJwtAdapter`, `createOidcAdapter`).

If agent wiring predates the current template, run `plumbus init --patch` after install. Wiring at **`AGENT_WIRING_VERSION` 9+** references this folder; **10+** also points at the `loginContext` admission recipe in [resolvers.md](./resolvers.md).

## Public exports

```ts
// from '@plumbus/auth'
createAuthRuntime(config, opts?)
validateAuthRuntimeConfig(config)
runAuthDiagnostics(config)
createStorageProtection(config, opts)
randomToken()
createMemorySessionStore({ maxEntries? })
createMemoryLoginTransactionStore({ maxEntries? })
AuthStoreCapacityError, AuthStoreErrorCode, isAuthStoreCapacityError
AuthAuditEvents, sanitizeAuditMetadata

// types: ResolveIdentity, ResolveAuthorization, VerifiedExternalIdentity,
//        AuthLoginApplicationContext, IdentityResolutionContext,
//        LoginContextRequest, ResolveLoginContext, LoginStartLimitConfig,
//        MemoryStoreOptions

// from '@plumbus/auth/postgres'
createPostgresSessionStore(db)                  // pass the db handle, not a transaction
createPostgresLoginTransactionStore(db, { maxOutstandingTransactions? })  // default 100_000; false disables
checkAuthSchemaCompatibility(db)                // needs 0001; warns if recommended 0002 is missing
authLoginTransactions, authSessions             // drizzle tables, 0001 shape (unchanged from 0.3.2)
authLoginTransactionsWithClientBucket           // auth_login_transactions after migration 0002

// Custom LoginTransactionStore: records carry `clientBucket` only if the store sets
// `supportsClientBucket: true`; otherwise they have exactly the 0.3.2 keys.

// from '@plumbus/auth/testing'
startFakeOidcProvider(opts?)
pkceChallengeFromVerifier(verifier)
```

## File map (`src/`)

```
src/
├── index.ts                 # public barrel
├── runtime/create-runtime.ts
├── config/                  # validate, types, same-site
├── flow/login-flow.ts       # PKCE + callback
├── routes/register.ts       # six /auth routes
├── sessions/                # cookie, manager, CSRF
├── transactions/            # login state + binding cookie
├── providers/               # discovery, availability, integration
├── resolvers/               # identity + authorization execution
├── stores/                  # memory + postgres
├── crypto/                  # protection, envelope, keys
└── testing/                 # fake OIDC provider
```

## Symptom → answer

| The app needs… / you hit… | Read |
|---|---|
| "Admission depends on **how login started**" — invitation-only signup, workspace invite, account linking, onboarding or recovery link | [resolvers.md](./resolvers.md#invitation-only-admission-logincontext) — `loginContext` |
| "`resolveIdentity` has no user context, but an invite has no user yet" | Same. `resolveIdentity` takes an optional **second argument** carrying app context sealed into the login transaction |
| `400 invalid_request` after adding a query param to `/auth/login/:provider` | Undeclared params are validated as **provider** params. Declare app-owned params under `loginContext.params` |
| `503 login_unavailable` at login start | The app's `loginContext.resolve` hook threw or exceeded `timeouts.resolver` — login fails closed by design |
| Need to pass state through the IdP round trip | Never use `returnTo` or provider params for trusted state — use `loginContext` |
| `429 too_many_login_attempts` at login start for many users at once | `transactions.loginStartLimit` keys on `request.ip`. Behind a proxy, set `trustProxy` / `TRUST_PROXY` so users are not sharing the proxy's quota ([configure-runtime.md](./configure-runtime.md#abuse-limits-and-proxies)) |
| Startup log `[@plumbus/auth] transactions.loginStartLimit is enabled but Fastify trustProxy is not configured` | Behind a proxy/load balancer, set `trustProxy` / `TRUST_PROXY`. If clients really connect directly, it is safe to ignore |
| Callback redirects to `errorPath?code=login_unavailable` | A custom session store refused the new session (`AuthStoreCapacityError`). The built-in memory store evicts instead of refusing; raise `maxEntries` or use PostgreSQL stores if users are logged out too often |
| Warning `auth_login_transactions.client_bucket is missing` / `… missing; apply …0002…` | Recommended, not required: apply `migrations/0002_auth_login_transaction_client_bucket.sql` for per-client eviction at the login-transaction cap. Logins work without it |
| Warning `session store was given a caller transaction running at REPEATABLE READ` | Pass `createPostgresSessionStore` the database handle, not a transaction, so `maxSessionsPerUser` holds under concurrent logins |
| Warning `storage protection key id "…" is empty / contains "." / is longer than 256` | Rotate to a short id without `.`: new key as `activeKey`, old one in `decryptOnlyKeys` |

## Critical rules

1. **Never bypass Plumbus auth for capabilities.** Session auth populates `ctx.auth`; handlers still declare `access` policies.
2. **Do not issue JWT session cookies.** Opaque server sessions only.
3. **Production stores must be shared.** Memory stores are single-process dev/test only.
4. **`@plumbus/core` MUST NOT import from `@plumbus/auth`.** Wire at app bootstrap only.
5. **Frontend `@plumbus/ui` auth helpers default to localStorage bearer** — adapt for cookie sessions (see [sessions-and-csrf.md](./sessions-and-csrf.md)).
6. **Session auth assumes XSS-free frontend.** Deploy CSP; same-origin XSS can read CSRF tokens from `/auth/session` and make authenticated requests.
7. **Trusted admission state goes through `loginContext`.** Do not smuggle invitation tokens through `returnTo`, provider params, or a pre-login cookie, and do not admit unknown identities "temporarily" to gate them afterwards.

Human docs: `docs/auth/` in the monorepo.
