# Configure Auth Runtime

Recipe for wiring `@plumbus/auth` into a Plumbus app bootstrap.

## 1. Install and migrate

```bash
pnpm add @plumbus/auth@plumbus-next
# production: apply packages/auth/migrations/0001_auth_init.sql (required) and
# 0002_auth_login_transaction_client_bucket.sql (recommended; per-client eviction) via plumbus migrate
```

## 2. Implement stores

**Development / tests:**

```ts
import {
  createMemorySessionStore,
  createMemoryLoginTransactionStore,
} from "@plumbus/auth";
```

**Production:**

```ts
import {
  createPostgresSessionStore,
  createPostgresLoginTransactionStore,
} from "@plumbus/auth/postgres";

const sessionStore = createPostgresSessionStore(db); // the db handle, never a transaction
const transactionStore = createPostgresLoginTransactionStore(db); // cap: 100_000 rows by default
```

## 3. Implement resolvers

See [resolvers.md](./resolvers.md). Minimum viable:

```ts
resolveIdentity: async (identity) => {
  const user = await users.findByOidcSubject(identity.issuer, identity.subject);
  return user ? { status: "admitted", userId: user.id } : { status: "denied" };
},

resolveAuthorization: async (principal) => {
  const membership = await loadMembership(principal.userId);
  if (membership.revoked) return { status: "revoked" };
  return {
    status: "authorized",
    roles: membership.roles,
    scopes: membership.scopes,
    tenantId: membership.tenantId,
  };
},
```

## 3b. Optional — login context for invitation-only admission

Only when new users must arrive through an invitation (or account-link / onboarding link). Skip otherwise.

```ts
loginContext: {
  params: ["invite"],           // app-owned login-URL params, never sent to the IdP
  resolve: async ({ params }) => {
    const invitation = await db.invitations.findUsable(params.invite);
    return invitation ? { type: "invitation", data: { invitationId: invitation.id } } : undefined;
  },
},
```

`resolveIdentity` then receives `context.applicationContext` after the callback validates. Full rules in [resolvers.md](./resolvers.md#invitation-only-admission-logincontext). Context is sealed in the login transaction and expires with `transactions.ttl` (default `10m`).

## 4. Build runtime

```ts
import { createAuthRuntime } from "@plumbus/auth";
import { createDatabaseAuditWriter } from "@plumbus/core";

export const authenticationRuntime = createAuthRuntime(
  {
    applicationId: "my-app",
    environment: process.env.NODE_ENV === "production" ? "production" : "development",
    externalBaseUrl: process.env.API_PUBLIC_URL!,
    applicationBaseUrl: process.env.APP_PUBLIC_URL!,
    defaultReturnPath: "/",
    errorPath: "/login/error",
    session: { ttl: "7d" },
    sessionStore,
    transactionStore,
    storageProtection: {
      // key id: 1-256 chars, no "." (others load with a warning); never __proto__
      activeKey: { id: "k1", value: { env: "AUTH_STORAGE_KEY" } },
      // decryptOnlyKeys: [{ id: "k0", value: { env: "AUTH_STORAGE_KEY_PREVIOUS" } }],
    },
    // Defaults shown; login starts per client IP (IPv6 /64) before a transaction is written.
    transactions: {
      loginStartLimit: { max: 60, window: "1m", maxTrackedClients: 10_000, overflowMax: 600 },
    },
    providers: {
      /* see providers.md */
    },
    defaultProvider: "okta",
    resolveIdentity,
    resolveAuthorization,
    auditWriter: createDatabaseAuditWriter(db),
  },
  {
    // optional: bearer adapter for machine clients
  },
);
```

### Abuse limits and proxies

- `transactions.loginStartLimit` limits starts per client and is on by default. Over the limit, the route returns `429 { error: "too_many_login_attempts" }` with `Retry-After`. Keys come from Fastify `request.ip`, so **behind a proxy or load balancer set `trustProxy`** (`createServer({ trustProxy })` / `TRUST_PROXY`). Loopback/private/CGNAT/link-local addresses (your own proxy or load balancer, an inner proxy hop, local dev, E2E on `127.0.0.1`) are not limited, with or without `trustProxy`, unless `limitPrivateClients: true`; requests without a usable `request.ip` are not limited either. A proxy or CDN on a public address that `trustProxy` does not cover is limited as one client shared by all its users. The runtime logs `[@plumbus/auth] … trustProxy is not configured …` once at startup, once on the first unlimited private peer, and once on the first `429` to a public peer sending `X-Forwarded-For`, and calls `metrics.onLoginStartLimitWarning`. Treat those warnings as a configuration bug. Set `loginStartLimit: false` only when a gateway already rate-limits `/auth/login`.
- Transaction stores are bounded and evict fairly: a full store (memory `maxEntries`, default 10000; PostgreSQL `maxOutstandingTransactions`, default 100000) evicts the oldest login of the client (IPv4 address / IPv6 /48) holding the most, so a flooder evicts its own. For large PostgreSQL caps (`> 256`), each store instance anchors on an exact bounded count (`countUpTo`) before caching a bounded headroom budget (`min(512, floor((cap - lastExactCount) / 8))` local creates or 2s TTL) and uses `pg_stat_get_live_tuples` only as a one-way upper bound every 64 creates to trigger earlier exact recounts; at capacity it drains expired rows and runs a single expired-first SQL eviction (up to 1,000 overflow rows ranked by descending remaining bucket depth, skipping locked expired rows with `FOR UPDATE SKIP LOCKED`, revalidating overflow via an in-statement `overflow_budget` CTE) under a non-blocking `pg_try_advisory_xact_lock` so concurrent creates do not stall the pool. The cap is soft under concurrency and multi-instance headroom when far below the cap. Pass `createPostgresSessionStore(db)` a database handle (never a transaction) so `createWithSessionCap` can verify/enforce `READ COMMITTED` + per-user advisory locks and insert+evict in one CTE. A full memory session store frees a slot from the same user, else the same application's user holding the most sessions (above one), else the application's least recently used session; an application holding no session takes the store-wide oldest (0.3.2 behaviour), so no login is refused. Give each application its own memory store for full isolation.

## 5. Pass to createServer

```ts
import { createServer } from "@plumbus/core";

await createServer({
  capabilities,
  entities,
  config,
  authenticationRuntime,
});
```

Core calls `initialize()`, registers routes, and uses `authenticationRuntime.authenticator` in the route generator.

## 6. Config file

Set `auth.provider: 'custom'` when not using default JWT. With `authenticationRuntime` present, **`auth.secret` is not required** (core 0.6.8+).

## Do not

- Register duplicate `/auth/login` or `/auth/callback` routes in app code.
- Set `ctx.auth` manually in middleware — use the runtime authenticator.
- Use memory stores in multi-instance production.
- Disable `transactions.loginStartLimit` to work around `429`s caused by a missing `trustProxy` — configure `trustProxy` instead.
- Append undeclared query params to `/auth/login` URLs — declare them under `loginContext.params` or they are rejected as provider params.

Human docs: [docs/auth/getting-started.md](https://github.com/plumbus-framework/plumbus/blob/main/docs/auth/getting-started.md).
