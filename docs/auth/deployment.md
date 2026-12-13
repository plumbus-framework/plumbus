# Auth Deployment

**Previous:** [migration.md](./migration.md) · **Next:** [README](./README.md)

Production checklist for `@plumbus/auth` on `@plumbus/core` 0.8.x (stable family on npm `latest`) or the core 0.9 beta family (dist-tag `plumbus-next`).

---

## Package versions

| Package | Peer (stable 0.8 family) | Peer (core 0.9 beta family) |
|---|---|---|
| `@plumbus/auth` | `@plumbus/core` **`0.8.x`** | `@plumbus/core` **`>=0.9.0-beta.0 <0.10.0`** |
| `@plumbus/auth-cognito` | `@plumbus/auth` **`0.3.x`** | `@plumbus/auth` **`>=0.4.0-beta.0 <0.5.0`** |

Install production deps with **npm 11+** in Docker (`npm install --omit=dev`; Node 24 images ship npm 11, Node 22 images need `npm install -g npm@11` first, see [deployment](../../packages/plumbus-core/instructions/deployment.md)) — copy peer literals from [`peer-dependencies.md`](../../packages/plumbus-core/instructions/peer-dependencies.md).

---

## PostgreSQL stores

1. Ship migration `packages/auth/migrations/0001_auth_init.sql` (required) and `0002_auth_login_transaction_client_bucket.sql` (recommended), or merge them via `plumbus migrate generate`. **Upgrading:** `0002` adds the nullable `auth_login_transactions.client_bucket` column and an index, which give per-client eviction when the login-transaction table is full. It is **not required**: without it the store detects the missing column, never names it in SQL, evicts oldest-first at the cap, and logs a one-time warning. `checkAuthSchemaCompatibility(db)` only warns about it. Apply it before or after deploying. It is additive, so instances on 0.3.2 keep working against the migrated table, and running instances switch to per-client eviction within 5 minutes.
2. Wire Drizzle/postgres client:

```typescript
import { createPostgresSessionStore, createPostgresLoginTransactionStore } from "@plumbus/auth/postgres";

const sessionStore = createPostgresSessionStore(db); // pass the database handle, not a transaction
const transactionStore = createPostgresLoginTransactionStore(db, {
  maxOutstandingTransactions: 100_000, // default; false disables the cap
});
```

3. Use distinct **`applicationId`** per deployed app sharing a cluster.

Expired row cleanup runs on a 60s sweep timer inside the runtime — ensure multiple instances are safe (delete queries are idempotent). A failed sweep (for example, the database is unreachable) logs `[@plumbus/auth] expired sessions sweep failed; retrying next sweep` (or `login transactions`) with the error message and runs again a minute later.

---

## URLs and same-site

| Setting | Production guidance |
|---|---|
| `externalBaseUrl` | Public HTTPS origin serving `/auth/*` |
| `applicationBaseUrl` | SPA HTTPS origin |
| `deployment.assumeSameSite` | **`false`** — fix URL layout instead of disabling checks |

Split-domain setups (API vs SPA) require CORS allowing credentials from the SPA origin and CSRF headers on mutations.

### Shared-host platforms

Do **not** rely on `SameSite` alone when the API and other tenants share a parent domain (`*.vercel.app`, `*.herokuapp.com`, etc.). Use a **dedicated hostname** for production and keep **`__Host-` session cookies** (host-only, no `Domain` attribute) so cookies are not visible to sibling subdomains. See [security.md](./security.md#shared-host-and-subdomain-platforms).

---

## Secrets (minimum)

```bash
OKTA_CLIENT_SECRET=...
AUTH_SESSION_HMAC_SECRET=...      # storage protection
AUTH_PRINCIPAL_KEY=...            # envelope key
AUTH_TX_KEY=...                   # login transaction envelope
```

Load via `{ env: 'VAR' }` in config — never commit literals.

When using **`authenticationRuntime`**, Plumbus **`auth.secret`** is optional (core 0.6.8+).

---

## Health and observability

- Call **`authenticationRuntime.describeHealth?.()`** — degraded when any provider discovery fails.
- Monitor audit events (`auth.login.failed`, etc.) via your `AuditWriter` sink.
- Optional **`AuthMetrics`** hook in `createAuthRuntime(config, { metrics })` for discovery latency, session events, `onLoginRateLimited` (login starts refused with `429`) and `onLoginStartLimitWarning` (`trust_proxy_unset` / `private_client_not_limited` / `unknown_client_not_limited` / `forwarded_client_limited`, each logged once — see [configuration.md](./configuration.md#login-start-limit)).

---

## Multi-instance

- Session and transaction stores **must be shared** (PostgreSQL) — memory stores are single-process only.
- Sticky sessions are **not** required; any instance can validate any session row.
- Login transactions are single-use — load balancers may round-robin callback handling.
- The login-start limiter (`transactions.loginStartLimit`) is per process, so the effective limit is up to instances × `max`. Behind a load balancer, set **`trustProxy`** (`TRUST_PROXY`) to the balancer's addresses so `request.ip` is the real client. Loopback/private peers (such as the balancer itself) are never limited by default, but a public proxy or CDN that `trustProxy` does not cover is limited like one client, so its users share one quota. Without `trustProxy` the runtime logs `[@plumbus/auth] transactions.loginStartLimit is enabled but Fastify trustProxy is not configured…` at startup, and `private_client_not_limited` the first time a private address is served unlimited. See [configuration.md](./configuration.md#login-start-limit).
- **Cognito server-attested sign-in:** call `ensureAttestedUserPool` from one provisioning step or job, never from start-up code every replica runs; concurrent calls for one pool can create a duplicate pool. `ensureUser` and `signIn` are safe on every instance. See [Provision pools from one place](./cognito.md#provision-pools-from-one-place).

---

## Worker and job contexts

Background workers bootstrapped without HTTP should use **`serviceAccounts`** or explicit **`system`** auth — not browser session cookies. Flow steps triggered by users retain the **auth snapshot** from login (see [security model](../security/security-model.md)).

---

## Related docs

- [Plumbus deployment instructions](../../packages/plumbus-core/instructions/deployment.md)
- [configuration.md](./configuration.md)
- [security.md](./security.md)
