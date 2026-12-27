# Deployment

Core 0.8 (and the core 0.9 beta family) bundles Vitest 5 and requires Node 22.12+ on the 22.x line, Node 24.x, or Node 26+. Use Node 24 for new deployment images; existing Node 22 images must be at least 22.12. `plumbus doctor` checks this requirement.

Installing `@plumbus/core` with **npm** needs **npm 11+**. npm 10, the version bundled with Node 22, fails without a lockfile with `npm error Cannot read properties of null (reading 'edgesOut')` (an npm 10 resolver bug in Vitest's optional peers). Node 24 images ship npm 11. On a Node 22 image, run `npm install -g npm@11` before `npm install`. Do not use `--legacy-peer-deps` instead: it also stops npm checking the Plumbus peer ranges.

Plumbus applications deploy as up to four services — a **backend** (Fastify API server), an optional **worker** (background queues), a **frontend** (Next.js), and optionally an **admin dashboard** (Next.js) — backed by PostgreSQL and Redis.

## Service Topology

```
+-----------+     +-----------+     +-----------+
| frontend  |     |   admin   |     |  backend  |
| Next.js   |     | Next.js   |     | Fastify   |
| $FRONTEND |---->| $ADMIN    |---->| $API_PORT |
+-----------+     +-----------+     +-----+-----+
                                          |
              +---------------------------+---------------------------+
              |                           |                           |
        +-----v-----+               +-----v-----+               +-----v-----+
        |  worker   |               |    PG     |               |   Redis   |
        | (optional)|               |           |               |           |
        | $HEALTH   |               +-----------+               +-----------+
        +-----------+
```

- **Frontend** and **admin** proxy API calls to the backend server-side. Browsers never connect directly to the backend.
- **Backend** connects to PostgreSQL (data) and Redis (shared event/flow/job queues).
- **Worker** (optional) runs `plumbus worker` for background processing. Omit when using colocated mode (`plumbus start` with default `PLUMBUS_RUNTIME_ROLE=all`). Required for horizontal scaling with `PLUMBUS_RUNTIME_ROLE=api`.

---

## Docker Rules — MUST follow all of these

These rules are critical. Violating any one causes build failures or bloated images.

### Rule 1: Generate `.plumbus/` inside Docker

- **DO**: Run `plumbus generate` in a Docker build stage.
- **DO NOT**: Copy `.plumbus/` from the host. It may not exist in CI/fresh clones.

### Rule 2: Always copy `.npmrc` into Docker images

- **DO**: `COPY .npmrc ./` before `pnpm install`.
- **DO NOT**: Skip `.npmrc`. It has `public-hoist-pattern` entries required for `next build` to find `next`, `react`, `tailwindcss`.
- **Symptom if violated**: `Cannot find module 'next'` during build.

### Rule 3: Never copy `pnpm-workspace.yaml` with local dev overrides

- **DO**: Copy the clean `pnpm-workspace.yaml` (lists only `frontend` and `frontend-admin`).
- **DO NOT**: Copy a workspace yaml that contains `link:../Plumbus/...` dev overrides.
- **TIP**: If your project uses `dev:link`/`dev:unlink` scripts to swap workspace configs, make sure the clean version is active before building Docker images.

### Rule 4: Use `FROM deps AS build` (preserve pnpm symlinks in build stage)

- **DO**: `FROM deps AS build` — inherits the filesystem with intact symlinks.
- **DO NOT**: `FROM base AS build` with `COPY --from=deps /app/node_modules ./node_modules`. Docker COPY breaks pnpm symlinks.

### Rule 5: Use `pnpm deploy` to isolate frontend dependencies

- **DO**: Run `pnpm --filter {./frontend} deploy --legacy /app/deployed` to create a self-contained directory with flat `node_modules` containing ONLY the frontend's dependencies.
- **DO NOT**: Build Next.js from the workspace root with all monorepo dependencies visible. pnpm's symlinked store breaks Next.js file tracing, and hoisted layout includes every workspace package.
- **Why**: `pnpm deploy` creates isolated flat `node_modules` with just the target package's deps. Next.js standalone traces only what the frontend actually needs (~30-40 MB vs ~600+ MB).

### Rule 6: Never copy full `node_modules` into frontend runner stages

- **DO**: Copy ONLY `.next/standalone` and `.next/static` into the runner.
- **DO NOT**: `COPY --from=deps /app/node_modules ./node_modules` in the runner stage.
- **Why**: Standalone output already includes all traced modules (~60-80 MB). Copying full `node_modules` adds ~700 MB for no reason.
- **Target image size**: Frontend/admin images should be ~150-200 MB total, not 800 MB+.

### Rule 7: Strip frontend-only packages from backend prod deps

- **DO**: Create a separate `proddeps` stage that removes `@plumbus/ui` from `package.json` before `npm install --omit=dev`.
- **DO NOT**: Copy the full `node_modules` (including `@plumbus/ui`) into the backend runner.
- **Why**: `@plumbus/ui` pulls in `next`, `react`, `react-dom`, `tailwindcss`, `lucide-react` (~300 MB). The backend only needs `@plumbus/core` at runtime.
- **Peer deps**: npm enforces `peerDependencies` strictly in this stage. Add-on packages must declare npm-safe `@plumbus/core` peers (`>=0.9.0-beta.0 <0.10.0` for the core 0.9 beta family; `0.8.x` on the 0.8 stabilization family). See `peer-dependencies.md` in this folder — `pnpm install` passing locally does not prove Docker will build.
- **npm 11+**: this stage needs npm 11 or later (Node 24 images ship it). npm 10 on a Node 22 image fails with `Cannot read properties of null (reading 'edgesOut')`; add `RUN npm install -g npm@11` first. See the note at the top of this file.
- **Target image size**: Backend should be ~500-700 MB, not 1.5 GB+.

### Rule 8: Use `ENV PATH` instead of `npx` for frontend builds

- **DO**: `ENV PATH="/app/deployed/node_modules/.bin:$PATH"` then `RUN next build`.
- **DO NOT**: `RUN npx next build`.
- **Why**: With `pnpm deploy`, binaries are in the deployed directory's `node_modules/.bin/`. Adding it to PATH ensures `next` resolves correctly.

### Rule 9: Never run migrations in the entrypoint

- **DO**: Run `npx plumbus migrate apply` as a separate CI/CD step or one-off job. Database-per-tenant hosts apply once per named database (`--database` or `applyDataPlaneMigrations`) as the owner role.
- **DO**: Keep the default migration `lock_timeout` (5 s, retried 3 times; core 0.9.0-beta.13+) when the previous release is still serving, and build indexes on large tables in a `-- plumbus:no-transaction` migration with `CREATE INDEX CONCURRENTLY IF NOT EXISTS` (see `docs/sdk-reference/data-layer.md`).
- **DO NOT**: Put migration commands in `entrypoint.sh` or Docker init containers.
- **Why**: In multi-replica deployments, concurrent migrations corrupt data.

### Rule 10: Use dynamic environment detection in `app.config.ts`

- **DO**: `environment: (process.env.NODE_ENV === 'production' ? 'production' : 'development')`
- **DO NOT**: Hardcode `environment: 'development'`. This causes `plumbus start` to skip production safeguards in Docker.

### Rule 11: Regenerate client types before building frontends

- **DO**: Run `plumbus ui generate` before `next build` if capability schemas changed.
- **DO NOT**: Build frontends with stale `frontend/lib/client.ts`.

### Rule 12: Set `output: "standalone"` in all `next.config.mjs` files

- **DO**: Add `output: "standalone"` to `next.config.mjs` for every Next.js app (frontend, admin).
- **DO NOT**: Deploy without standalone output. The app would need full `node_modules` at runtime.

### Rule 13: Add `outputFileTracingExcludes` in `next.config.mjs`

- **DO**: Exclude build/dev tools that are transitive deps of `@plumbus/ui` but not needed at runtime:
  ```js
  outputFileTracingExcludes: {
    "**": [
      "./node_modules/typescript/**",
      "./node_modules/@swc/core*/**",
    ],
  },
  ```
- **Why**: Even with `pnpm deploy`, some transitive deps (typescript, @swc/core) are present via `@plumbus/ui` but unnecessary at runtime. Excluding them saves ~50 MB.

### Rule 14: Clean up test/build tools from backend `node_modules`

- **DO**: After `npm install --omit=dev` in the backend `proddeps` stage, delete transitive deps only needed for testing/building:
  ```dockerfile
  RUN npm install --omit=dev && \
      rm -rf node_modules/@vitest node_modules/vitest \
             node_modules/playwright-core node_modules/playwright \
             node_modules/@esbuild node_modules/esbuild \
             node_modules/typescript
  ```
- **Why**: `@plumbus/core` includes vitest, playwright, esbuild, and typescript as dependencies. The backend doesn't need them at runtime.

---

## Backend Deployment

### Production Command

Use `plumbus start` for production:

| Behavior | `plumbus dev` | `plumbus start` |
|----------|---------------|------------------|
| Environment | `development` | `production` |
| Default host | `localhost` | `0.0.0.0` |
| Log level | `debug` | `info` |
| DB SSL | off | on |
| `AUTH_SECRET` | optional (anonymous; no default signing key) | **required** (throws on startup) |
| Cookies | `secure: false` | `secure: true` |

```bash
npx plumbus start --port $PLUMBUS_START_PORT
```

### Runtime File Requirements

These directories **must be present** in the production image:

| Directory | Purpose |
|-----------|---------|
| `app/` | Capabilities, entities, flows, events, prompts (scanned at startup) |
| `config/` | `app.config.ts`, `ai.config.ts` |
| `.plumbus/` | Generated manifests and type definitions |
| `drizzle/` | Database migration SQL files |
| `node_modules/` | Runtime dependencies including `@plumbus/core` |
| `dist/` | Compiled TypeScript output |

### Entrypoint Pattern

```sh
# entrypoint.sh — only starts the server. No migrations here.
#!/bin/sh
set -e
exec npx plumbus start --port $PLUMBUS_START_PORT
```

Migrations run separately:

```sh
# Run BEFORE deploying new containers (CI/CD step or one-off job):
npx plumbus migrate apply
# Per tenant data plane (owner credentials in env):
# npx plumbus migrate apply --database tenant_alpha
```

### Health Endpoints

| Endpoint | Purpose | Healthy response |
|----------|---------|------------------|
| `GET /health` | Liveness — server is running | `{ "status": "ok" }` |
| `GET /ready` | Readiness — database connected | `{ "status": "ready" }` |

Use `/ready` for container health checks and load balancer probes.

### Graceful Shutdown

On `SIGTERM` / `SIGINT`, `plumbus start` and `plumbus worker` shut down within `PLUMBUS_SHUTDOWN_TIMEOUT_MS` (default 10000):

1. `/ready` answers 503 `{ "status": "not_ready", "reason": "shutting down" }` at once; `/health` stays 200.
2. `plumbus start`: after `PLUMBUS_SHUTDOWN_DRAIN_DELAY_MS` (default 0) of serving with readiness off, HTTP stops accepting connections and in-flight requests finish (open connections are cut at the drain deadline).
3. Workers stop claiming. Every flow step running now (one per runner slot, see `PLUMBUS_FLOW_CONCURRENCY`) gets the remaining time, and the log names each execution waited for; afterwards each execution is released (lease expired, spine hint ready) so another worker continues it at once. Steps still running at the deadline are logged by execution id, abandoned, and their leases expire.
4. `export async function onShutdown({ signal, deadlineAt, remainingMs })` from `app/server.ts` closes host resources (tenant routers, extra pools, SDK clients).
5. Queues, then the main database pool; the worker health server last.

Draining stops at the last fifth of the deadline (at most 2 s), which is kept for queues and the database. If a phase misses its deadline the process exits with code 1 instead of lingering. Set the container's termination grace period above `PLUMBUS_SHUTDOWN_TIMEOUT_MS`, and the drain delay to at least the load balancer's deregistration interval (or use a `preStop` sleep).

### `app/server.ts` must load

Every command that uses the hooks of `app/server.ts` (or `.js`) stops with an error that names the file and the cause when the file exists and cannot be loaded: `start`, `dev`, the worker, `mcp serve`, `voice worker` in an app without `app/voice/runtime`, `flow schedule sync`, and `events dead-letter` with `--tenant` or `--all-tenants`. That happens, for example, when an import is missing or a setting read at load is absent. `dev` exits with code 1, as `start` does. Without the hooks the app would run without its access checks, data planes and AI limits. An app without the file starts with no hooks.

### Split API + Worker Deployment

For production deployments that scale API and background work independently:

```bash
# API container — no worker pool
PLUMBUS_RUNTIME_ROLE=api npx plumbus start --port $PLUMBUS_START_PORT

# Worker container — no public API routes
npx plumbus worker start --health-port $PLUMBUS_WORKER_HEALTH_PORT
```

**Redis is required** when API and worker run as separate replicas. Set `QUEUE_URL` or `REDIS_URL` on both containers.

A worker-only process never calls `onRoutesRegistered`. Process setup both kinds of process need (data-plane routers, stores, runtime checks, sweeps) belongs in `export async function onBoot(ctx)` in `app/server.ts`, which runs once in every role before HTTP or the worker pool starts; `onShutdown` closes it in every role.

### Idempotency store

Capabilities with an `idempotency` policy (and `@plumbus/api` routes with `api.idempotency`) need a **durable, shared** store once you run more than one instance or restart during retries. The in-memory default is per process and lost on restart; `registerApiRoutes` and the MCP server warn once in production when they use it.

1. Register the opt-in entity so `plumbus migrate` creates the `plumbus_idempotency_key` table (it is not a built-in framework table; apps that skip this get no table and no drift warning):

   ```ts
   import { idempotencyEntity } from '@plumbus/core';

   export const entities = [/* ...your entities... */ idempotencyEntity];
   ```

   Generate and apply the migration like any entity change (`plumbus migrate generate`, then apply it in your release job — never in the entrypoint, Rule 9).

2. Export the store from `app/server.ts`, on **its own small connection pool**. `plumbus dev`, `plumbus start` and `plumbus mcp serve` call the factory (with the app database, which this example ignores) and wire it into `ctx.capabilities.invoke` and the MCP server:

   ```ts
   import { createPostgresIdempotencyStore } from '@plumbus/core';
   import { drizzle } from 'drizzle-orm/postgres-js';
   import postgres from 'postgres';

   // url: the app's database (same credentials and TLS settings as the app pool).
   export const idempotencyStore = () =>
     createPostgresIdempotencyStore(drizzle(postgres(url, { max: 2 })));
   ```

   Why: a keyed `ctx.capabilities.invoke` of a capability with external or AI effects runs outside its parent's transaction, so its claim needs a second connection while the parent holds one. On the app pool, with a pool of one or every connection held by parents, that claim would wait forever. A nested call that shares its parent's transaction claims through the parent's connection and needs no second one. On a shared pool the store still does not hang: each query fails after `acquireTimeoutMs` with a retryable `409` (`reason: 'idempotency_store_unavailable'`). Count the extra connections against your database's connection limit.

   Pass the same store to `registerApiRoutes(app, routeConfig, capabilities, { idempotencyStore })` in `onRoutesRegistered`, and to `McpServerConfig.idempotencyStore` when you embed MCP yourself.

3. Sweep expired rows. Expired records are replaced on the next claim of their key, so the sweep only bounds table size. The worker has no built-in maintenance hook for it; call `sweepExpiredIdempotencyKeys(db)` periodically, for example from a scheduled flow step or a cron job:

   ```ts
   import { sweepExpiredIdempotencyKeys } from '@plumbus/core';

   const deleted = await sweepExpiredIdempotencyKeys(db); // completed past TTL + abandoned leases
   ```

Tuning (`createPostgresIdempotencyStore(db, options)`): `leaseMs` (30 s; a crashed holder's claim is taken over after it), `heartbeatMs` (lease / 3), `waitTimeoutMs` (30 s; duplicates on other instances then get a retryable `409`), `maxResultBytes` (256 KiB of encoded JSON; larger or unencodable results, such as circular ones, are not stored and the claim is released), `defaultTtlMs` (24 h), `acquireTimeoutMs` (10 s; the longest wait for one store query, connection included, before a retryable `409`; a claim insert that lands after that leaves an unheld in-flight row that expires after `leaseMs`). Replayed results keep their types (`Date`, `bigint`, `Map`, `Set`, `undefined`, non-finite numbers). Keep instance clocks synchronized (NTP): leases and expiry use the application clock. See [Idempotency](../../../docs/core-concepts/idempotency.md).

### Upgrading to 0.5 (workers, queues, and capability invocation)

When upgrading `@plumbus/core` to **0.6.x** from 0.4.x:

**Capability invocation (canonical names, invoke policy, flow auth):** read `node_modules/@plumbus/core/instructions/upgrading-0.5-capabilities.md` for the agent-facing migration playbook. Summary:

1. **Canonical names** — update flow `step.capability`, `effects.capabilities`, `ctx.capabilities.invoke`, tests, and MCP references to `<domain>.<name>`.
2. **Invoke policy** — declare `effects.capabilities`; replace direct handler imports with `ctx.capabilities.invoke`.
3. **Flow auth snapshot** — user-triggered flow steps run under the caller's stored roles (no auto-`system`); fix `access.roles` on step targets.
4. **Regenerate and verify** — `plumbus generate` then `plumbus verify`.

**Workers and queues:**

1. **Migrate** — `plumbus migrate generate && plumbus migrate apply` (adds `job_executions` and `auth_snapshot_json` on `flow_executions`). Apply **before** job routes and new flow executions receive traffic.
2. **HTTP job clients** — `kind: 'job'` `POST` routes return **202** with `{ data: { jobId, status: "accepted" } }` when job capabilities exist; poll `GET /api/jobs/:jobId`. Pre-0.5.0 often returned **200** synchronously.
3. **Optional peers** — `pnpm add redis` for multi-replica production; `use the framework-provided cron parser` if flows use schedule triggers.
4. **Split deploy** — `PLUMBUS_RUNTIME_ROLE=api` on API containers plus `plumbus worker start` on worker containers; API-only without a worker enqueues but never executes.
5. **`eventHandler`** — add `trigger: { event: "…" }` for auto-registration, or keep manual `ConsumerRegistry` wiring.

Full monorepo checklists: `docs/upgrading-workers.md` and `docs/upgrading-capability-names.md` (framework repo; not in the npm package).

| Container | Command | Probes | Notes |
|-----------|---------|--------|-------|
| API | `plumbus start --port $PLUMBUS_START_PORT` | `GET /health`, `GET /ready` on that port | Set `PLUMBUS_RUNTIME_ROLE=api` |
| Worker | `plumbus worker start --health-port $PLUMBUS_WORKER_HEALTH_PORT` | `GET /health`, `GET /ready` on `--health-port` | Exposes `/metrics` for Prometheus |

Install optional peers in both images when needed:

```dockerfile
RUN npm install 'redis@^4.7.0'
```

- `redis` — durable shared queues (required for split/multi-replica)
- `cron-parser` — provided by core; consumers do not install it

Worker entrypoint example:

```sh
#!/bin/sh
set -e
exec npx plumbus worker start --health-port $PLUMBUS_WORKER_HEALTH_PORT
```

Worker health probes (Kubernetes):

```yaml
livenessProbe:
  httpGet: { path: /health, port: health }
readinessProbe:
  httpGet: { path: /ready, port: health }
```

Colocated mode (single `plumbus start` process, no separate worker container) remains the default and requires no `PLUMBUS_RUNTIME_ROLE` override. See `docs/architecture/workers-and-queues.md` for runtime mode details.

---

## Frontend Deployment

### Standalone Output

Add to `next.config.mjs`:

```js
const nextConfig = {
  output: "standalone",
  // ... existing config
};
```

### Build and Run

```bash
# Build (inlines NEXT_PUBLIC_* at compile time)
npx next build

# Run standalone server
PORT=$FRONTEND_PORT HOSTNAME=0.0.0.0 node .next/standalone/frontend/server.js
```

### Static Assets

After a standalone build, copy static files alongside the server:

```
.next/standalone/           # Server code
<app-dir>/.next/static/     # Static assets (must be alongside server)
```

### Environment Variables

- `NEXT_PUBLIC_*` — inlined at **build time**. Set before `next build`, not at runtime.
- **`API_BASE_URL`** — set at **runtime**. Internal Docker network address (the backend service name plus `PLUMBUS_START_PORT`).
- `AUTH_SECRET` — required for cookie signing.

---

## Environment Variables Reference

### Backend

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `NODE_ENV` | Yes | `development` | Set to `production` for production |
| `DB_HOST` | Yes | `localhost` | PostgreSQL host |
| `DB_PORT` | No | `5432` | PostgreSQL port |
| `DB_NAME` | No | App name | Database name |
| `DB_USER` | Yes | `postgres` | Database user |
| `DB_PASSWORD` | Yes | — | Database password |
| `QUEUE_HOST` | Yes | `localhost` | Redis host |
| `QUEUE_PORT` | No | `6379` | Redis port |
| `AUTH_SECRET` | **Prod** | — | JWT signing secret (required in production) |
| `AI_DEFAULT_PROVIDER` | No | `openai` | AI provider name |
| `AI_OPENAI_API_KEY` | If using OpenAI | — | OpenAI API key |
| `AI_OPENAI_MODEL` | No | `gpt-4o-mini` | Default OpenAI model |
| `AI_DEFAULT_MODEL` | No | `gpt-4o` | Fallback model |
| `TRUST_PROXY` | No | — | Set to `true` behind a reverse proxy so `request.ip` reflects `X-Forwarded-For` |
| `PLUMBUS_INPUT_ARRAY_MAX_ITEMS` | No | `10000` | Longest array accepted in capability input where the schema declares no `.max()` (a declared `.max()` always wins). Refused before validation, so an oversized array cannot exhaust memory (core 0.9.0-beta.5+) |
| `PLUMBUS_RUNTIME_ROLE` | No | `all` | `api` for API-only replicas; use `plumbus worker` separately |
| `QUEUE_URL` | No | — | Redis connection URL (preferred over host/port) |
| `REDIS_URL` | No | — | Alias for `QUEUE_URL` |
| `QUEUE_BACKEND` | No | auto | Select backend; dev deliberately forces memory. Selected Redis fails startup on initialization errors. |
| `QUEUE_PREFIX` | No | `plumbus:{environment}` | Shared namespace; API and workers must agree |
| `PLUMBUS_ENABLE_SCHEDULER` | No | `true` | Disable with `false` during controlled scheduler cutover |
| `PLUMBUS_FLOW_CONCURRENCY` | No | `1` | Flow executions one worker pool runs at once (`workers.flowConcurrency`, 1–256; core 0.9.0-beta.11+). Each slot can hold database connections and make AI calls, so size `DATABASE_POOL_SIZE` and `aiProviderConcurrency` with it |
| `PLUMBUS_FLOW_RESERVED_UNTENANTED` | No | `0` | Runner slots tenant flows may not fill (`workers.flowLanes.reservedUntenanted`; less than `PLUMBUS_FLOW_CONCURRENCY`; core 0.9.0-beta.15). Setting any `PLUMBUS_FLOW_*` lane variable turns flow lanes on |
| `PLUMBUS_FLOW_MAX_PER_TENANT` | No | no limit | Executions of one tenant one worker runs at once (`workers.flowLanes.maxPerTenant`) |
| `PLUMBUS_FLOW_MAX_PER_FLOW` | No | no limit | Executions of one flow one worker runs at once (`workers.flowLanes.maxPerFlow`) |
| `PLUMBUS_FLOW_TENANT_ORDER` | No | `fair` | `fair` or `fifo` claim order between tenants once lanes are on |
| `PLUMBUS_FLOW_STEP_HISTORY_LIMIT` | No | `0` | Most `step_history` entries an execution keeps (0 = all; core 0.9.0-beta.15) |
| `PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS` | No | unset | A flow delay step at most this many ms long is due at once (`workers.flowSkipDelaysUpToMs`); it still parks and schedules its wake, and longer delays wait in full. For tests; refused in production |
| `PLUMBUS_EVENT_OUTBOX_PUMP` | No | `all` | `none` keeps the worker's dispatcher off `event_outbox` for a host that relays it itself; flow hints are still pumped (core 0.9.0-beta.15) |
| `PLUMBUS_OUTBOX_POLL_INTERVAL_MS` | No | `1000` | How often the outbox dispatcher polls (`workers.outboxPollIntervalMs`; core 0.9.0-beta.13+). Under a data-plane resolver every listed tenant plane is visited once per poll |
| `PLUMBUS_OUTBOX_IDLE_BACKOFF_MAX_MS` | No | `0` | Longest a tenant plane with an empty outbox is skipped (`workers.outboxIdleBackoffMaxMs`): doubling back-off from the poll interval, reset when the plane has work. Also the longest an event on an idle plane waits. `0` = every plane every poll |
| `PLUMBUS_FLOW_POLL_INTERVAL_MS` | No | `1000` | Flow runner poll interval (`workers.flowPollIntervalMs`; at least 30000 with durable queues) |
| `PLUMBUS_SCHEDULER_POLL_INTERVAL_MS` | No | `60000` | Flow scheduler poll interval (`workers.schedulerPollIntervalMs`) |
| `PLUMBUS_MIGRATION_LOCK_TIMEOUT_MS` | No | `5000` | `lock_timeout` for each `plumbus migrate apply` statement (`0` waits forever) |
| `PLUMBUS_MIGRATION_LOCK_RETRIES` | No | `3` | Retries after a migration statement hits its lock timeout |
| `PLUMBUS_SHUTDOWN_TIMEOUT_MS` | No | `10000` | Hard deadline for `plumbus start` / `plumbus worker` shutdown (1000–3600000) |
| `PLUMBUS_SHUTDOWN_DRAIN_DELAY_MS` | No | `0` | How long `plumbus start` keeps serving with `/ready` at 503 before closing HTTP |
| `DATABASE_POOL_SIZE` | No | `10` | Max connections in each process's main pool |
| `DATABASE_STATEMENT_TIMEOUT_MS` | No | — | Server-side `statement_timeout` (ms) for the main pool only; not applied to `plumbus migrate` |
| `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` | No | — | Server-side `idle_in_transaction_session_timeout` (ms) for the main pool only |
| `DATABASE_PREPARED_STATEMENTS` | No | `false` | `true` runs repeated main-pool queries as named prepared statements: one round trip instead of two (core 0.9.0-beta.31+). Behind transaction-mode PgBouncer it needs 1.21+ with `max_prepared_statements` above 0 |
| `PLUMBUS_TRANSACTION_BEGIN` | No | `lazy` | When an action / event handler opens its transaction: `lazy` at its first write (a handler that writes nothing holds no connection), `eager` before the handler (earlier releases) |
| `PLUMBUS_TRANSACTION_ACQUIRE_TIMEOUT_MS` | No | `10000` | Longest wait for a pool connection to open a capability transaction; past it the call gets a 503 (`DataPoolAcquireTimeoutError`). `0` = no limit |
| `PLUMBUS_READ_CEILING` | No | `1000` | Rows one repository read may return without `{ unbounded: true }`; past it the read is logged (`warn`) or refused (`error`) |
| `PLUMBUS_READ_CEILING_MODE` | No | `warn` | `warn` logs reads past the ceiling with their call site; `error` refuses them (`DataReadCeilingError`). Switch to `error` once the warnings are fixed |
| `PLUMBUS_AUDIT_SUCCESSFUL_QUERIES` | No | `true` | `false` skips the audit row of successful `query` calls (failures/denials still recorded; `audit: { enabled: true }` keeps it) |

### Frontend / Admin

| Variable | Build/Runtime | Description |
|----------|---------------|-------------|
| `NEXT_PUBLIC_API_BASE_URL` | Build | Public API URL (empty string if using server-side proxy) |
| `API_BASE_URL` | Runtime | Backend URL for server-side proxy (Docker service name plus the API listen port from env) |
| `AUTH_SECRET` | Runtime | Cookie signing secret |
| `AUTH_COOKIE_SECURE` | Runtime | Set to `"true"` for TLS, `"false"` for HTTP-only deployments |

---

## Docker

### Expected Image Sizes

| Image | Target Size | Too Large If |
|-------|-------------|--------------|
| Frontend | ~150-200 MB | > 400 MB |
| Admin | ~150-200 MB | > 400 MB |
| Backend | ~500-700 MB | > 1 GB |
| Worker | ~500-700 MB | > 1 GB |

If images exceed these sizes, you are likely not using `pnpm deploy` (Rule 5) or not stripping backend deps (Rule 7, Rule 14).

### Backend Dockerfile

```dockerfile
# syntax=docker/dockerfile:1.7
# ==============================================================
# BACKEND DOCKERFILE — Reference template
# See "Docker Rules" section above for the rationale behind each step.
# ==============================================================

# ---- Base ----
FROM node:24-alpine AS base
RUN corepack enable && corepack prepare pnpm@10.32.0 --activate && \
    pnpm config set store-dir /pnpm/store
WORKDIR /app

# ---- Full dependencies (needed for plumbus generate and pnpm build) ----
FROM base AS deps
# DO NOT copy pnpm-workspace.yaml — it may have local dev overrides.
# (If pnpm-lock.yaml relies on workspace overrides, drop --frozen-lockfile.)
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile

# ---- Production dependencies only ----
# Strip @plumbus/ui and devDependencies — backend doesn't need them at runtime.
# This saves ~300 MB (next, react, tailwindcss, etc. are excluded).
# After install, remove test/build tools from @plumbus/core transitive deps.
# Tip: when migrations run as a separate CI/K8s Job (Rule 9), you can also
# strip vite, rollup, and drizzle-kit from the API/worker runner image.
FROM node:24-alpine AS proddeps
WORKDIR /app
COPY package.json ./
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN --mount=type=cache,id=npm,target=/root/.npm \
    node -e "\
      const p = JSON.parse(require('fs').readFileSync('package.json','utf8'));\
      for (const k of ['@plumbus/ui'])\
        delete (p.dependencies||{})[k];\
      delete p.devDependencies;\
      require('fs').writeFileSync('package.json', JSON.stringify(p, null, 2));" && \
    npm install --omit=dev && \
    rm -rf node_modules/@vitest node_modules/vitest \
           node_modules/playwright-core node_modules/playwright \
           node_modules/@esbuild node_modules/esbuild \
           node_modules/typescript

# ---- Generate .plumbus/ ----
# DO: Generate inside Docker. DO NOT: Copy from host.
FROM deps AS generate
COPY app/ ./app/
COPY config/ ./config/
COPY tsconfig.json ./
RUN npx plumbus generate

# ---- Build ----
# Uses "FROM deps" to preserve pnpm symlinks (Rule 4).
FROM deps AS build
COPY --from=generate /app/.plumbus/ ./.plumbus/
COPY package.json tsconfig.json ./
COPY app/ ./app/
COPY config/ ./config/
COPY drizzle/ ./drizzle/
RUN pnpm build

# ---- Runner ----
FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup --system --gid 1001 plumbus && \
    adduser --system --uid 1001 plumbus
# Production-only node_modules from proddeps (no @plumbus/ui, no devDeps).
COPY --from=proddeps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=generate /app/.plumbus/ ./.plumbus/
COPY package.json ./
COPY app/ ./app/
COPY config/ ./config/
COPY drizzle/ ./drizzle/
USER plumbus
# Do not EXPOSE a literal port — EXPOSE cannot read env. Publish the mapping in compose/k8s.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const p=process.env.PLUMBUS_START_PORT||process.env.PORT;if(!p){process.exit(1)}fetch('http://127.0.0.1:'+p+'/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["./entrypoint.sh"]
```

> **Alternative lockfile-pinned `proddeps`:** If you want `proddeps` strictly locked to `pnpm-lock.yaml` instead of `npm install --omit=dev`, use `pnpm deploy --prod --legacy /app/prod` from the `deps` stage and keep a separate CI step that verifies npm peer resolution.

### Frontend Dockerfile

For the **admin dashboard**, replace `{./frontend}` with `{./frontend-admin}` and bind the dashboard to `FRONTEND_ADMIN_PORT` from the host environment.

```dockerfile
# syntax=docker/dockerfile:1.7
# ==============================================================
# FRONTEND DOCKERFILE — Reference template
# Uses pnpm deploy to isolate frontend deps from the monorepo.
# See "Docker Rules" section above for the rationale behind each step.
# ==============================================================

FROM node:24-alpine AS base
RUN corepack enable && corepack prepare pnpm@10.32.0 --activate && \
    pnpm config set store-dir /pnpm/store
WORKDIR /app

# ---- Install full workspace (needed for pnpm deploy to resolve deps) ----
FROM base AS deps
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY frontend/package.json ./frontend/
COPY frontend-admin/package.json ./frontend-admin/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm install --frozen-lockfile

# ---- Deploy + Build ----
# pnpm deploy creates a self-contained directory with flat node_modules
# containing ONLY the frontend's dependencies — no backend/root workspace deps.
FROM deps AS build
COPY frontend/ ./frontend/
RUN pnpm --filter {./frontend} deploy --legacy /app/deployed
ENV PATH="/app/deployed/node_modules/.bin:$PATH"
WORKDIR /app/deployed
RUN --mount=type=cache,id=next-cache,target=/app/deployed/.next/cache \
    next build

# ---- Runner ----
# Standalone output only — includes server.js + traced node_modules (~30-40 MB).
# DO NOT copy node_modules from deps — standalone has everything it needs.
FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup --system --gid 1001 nextjs && \
    adduser --system --uid 1001 nextjs
COPY --from=build /app/deployed/.next/standalone ./
COPY --from=build /app/deployed/.next/static ./deployed/.next/static
USER nextjs
CMD ["node", "deployed/server.js"]
```

### Docker Compose

```yaml
services:
  postgres:
    image: postgres:16-alpine
    volumes: [postgres_data:/var/lib/postgresql/data]
  redis:
    image: redis:7-alpine
  backend:
    build: { dockerfile: Dockerfile.backend }
    environment: { PLUMBUS_RUNTIME_ROLE: api }
    depends_on: [postgres, redis]
    volumes: [uploads_data:/app/uploads]
  worker:
    build: { dockerfile: Dockerfile.backend }
    command: ['npx', 'plumbus', 'worker', 'start', '--health-port', '${PLUMBUS_WORKER_HEALTH_PORT}']
    depends_on: [postgres, redis]
  frontend:
    build: { dockerfile: Dockerfile.frontend }
    depends_on: [backend]
  admin:
    build: { dockerfile: Dockerfile.admin }
    depends_on: [backend]
```

### .dockerignore

Place at the project root. Must include at minimum:

```
node_modules
.next
dist
.turbo
.git
uploads
**/e2e
docs
```

### File Layout

Place all Docker files in a `docker/` subdirectory:

```
docker/
  Dockerfile.backend
  Dockerfile.frontend
  Dockerfile.admin
  docker-compose.yml
  entrypoint-backend.sh
  .env.example
.dockerignore          # at project root (the build context)
```

Set `context: ..` in compose `build:` sections so COPY paths resolve from the project root.

---

## CI Pipeline & E2E Recipe (GitHub Actions)

You can scaffold a starter workflow with `plumbus create <app> --ci` or add `.github/workflows/ci.yml` directly. Key speed and reliability practices for Plumbus apps in CI:

- **Cancel stale runs** with `concurrency: { group: ..., cancel-in-progress: true }`.
- **Pin pnpm and Node 24** (`pnpm/action-setup` `version: 10.32.0`, `actions/setup-node` `node-version: 24`, `cache: pnpm`) and install with `pnpm install --frozen-lockfile`.
- **Run `plumbus verify --json`** in the static checks job (fails with exit code `1` on high-severity governance signals in core 0.8.9+).
- **Chromium-only Playwright + cache + `plumbus e2e --prod`:** In E2E jobs, build Next.js once (`pnpm --filter ./frontend build`), install only Chromium (`npx playwright install --with-deps chromium`, ~300 MB vs ~1 GB for all browsers), cache `~/.cache/ms-playwright`, and run `plumbus e2e --prod` so tests hit `next start` instead of on-demand `next dev` compilation.

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

concurrency:
  group: ci-${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  checks:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with:
          version: 10.32.0
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm lint
      - run: pnpm format:check
      - run: pnpm typecheck
      - run: pnpm verify --json

  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with:
          version: 10.32.0
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm test

  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
        with:
          version: 10.32.0
      - uses: actions/setup-node@v4
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - uses: actions/cache@v4
        id: playwright-cache
        with:
          path: ~/.cache/ms-playwright
          key: playwright-${{ runner.os }}-${{ hashFiles('pnpm-lock.yaml') }}
      - if: steps.playwright-cache.outputs.cache-hit != 'true'
        run: npx playwright install --with-deps chromium
      - if: steps.playwright-cache.outputs.cache-hit == 'true'
        run: npx playwright install-deps chromium
      - run: pnpm --filter ./frontend build
      - run: npx plumbus e2e --prod
```

---

## HTTP Deployments Without TLS

`plumbus start` sets `secure: true` on auth cookies by default. If you deploy over plain HTTP (no TLS), browsers silently drop `Secure` cookies, causing infinite login redirect loops.

### Workaround

Set `AUTH_COOKIE_SECURE=false` in the environment. Frontend auth route handlers must read it:

```ts
// app/api/auth/login/route.ts
const isSecure = process.env.AUTH_COOKIE_SECURE === "true";

cookies().set("auth_token", token, {
  httpOnly: true,
  secure: isSecure,
  sameSite: isSecure ? "strict" : "lax",
  path: "/",
  maxAge: 60 * 60 * 24 * 7,
});
```

**Security trade-off** — always use TLS in production and set `AUTH_COOKIE_SECURE=true`.

---

## Kubernetes / Helm

### Required Resources

| Resource | Purpose |
|----------|---------|
| `Deployment` (backend) + `Service` | Plumbus API server — stateless, scales horizontally (`PLUMBUS_RUNTIME_ROLE=api`) |
| `Deployment` (worker) + `Service` | Background worker pool — scales independently (`plumbus worker`) |
| `Deployment` (frontend) + `Service` | Next.js user-facing app — stateless |
| `Deployment` (admin) + `Service` | Next.js admin dashboard — stateless |
| `Ingress` | Routes traffic: `/api` -> backend, `/` -> frontend, `/admin` -> admin |
| `Job` (migrations) | One-off pre-deploy step — runs `npx plumbus migrate apply` |
| `Secret` | `DB_PASSWORD`, `AUTH_SECRET`, AI provider keys |
| `ConfigMap` | Non-sensitive config: `DB_HOST`, `AI_DEFAULT_PROVIDER`, etc. |

### Migrations — Critical

**NEVER** run migrations in the entrypoint or in init containers that run per-replica. Run as a **separate Job** before rolling out new pods:

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: app-migrate
spec:
  template:
    spec:
      containers:
      - name: migrate
        image: your-registry/app-backend:v1.0.0
        command: ["npx", "plumbus", "migrate", "apply"]
        envFrom:
        - secretRef:
            name: app-backend-secrets
      restartPolicy: Never
  backoffLimit: 1
```

### Health Probes

```yaml
livenessProbe:
  httpGet: { path: /health, port: http }
  periodSeconds: 30
readinessProbe:
  httpGet: { path: /ready, port: http }
  periodSeconds: 10
```

### Scaling

- **Backend**: Stateless — safe to scale. All replicas must share the same `AUTH_SECRET`. Set `PLUMBUS_RUNTIME_ROLE=api` and run separate worker replicas.
- **Workers**: Stateless — scale independently. Require shared Redis (`QUEUE_URL`). Probe `/ready` on the worker health port.
- **Frontends**: Stateless — scale freely behind a load balancer.
- **Uploads**: Replace local `uploads/` with object storage (S3, GCS) or a `ReadWriteMany` PVC.
- **PostgreSQL / Redis**: Use managed services (RDS, ElastiCache) — not the Docker Compose images.

---

## Production Checklist

### Server

- [ ] `plumbus start` used as production command
- [ ] `AUTH_SECRET` set to strong random value (32+ chars)
- [ ] Database SSL enabled (automatic with `plumbus start`)
- [ ] Migrations run separately — NOT in entrypoint
- [ ] Health checks on `/ready`
- [ ] `config/app.config.ts` uses dynamic environment detection
- [ ] AI provider API keys configured
- [ ] Redis available for shared queues (required for split API + worker)
- [ ] `redis` npm package installed when using Redis backend
- [ ] Schedule definitions validated and reconciled with the deployed revision
- [ ] Worker health probes configured when running `plumbus worker` separately

### Docker — Image Size

- [ ] `output: "standalone"` in all `next.config.mjs` files
- [ ] Frontend/admin runner copies ONLY `.next/standalone` + `.next/static`
- [ ] Frontend/admin runner does NOT contain `node_modules` from deps stage
- [ ] Backend runner uses production-only `node_modules` with `@plumbus/ui` stripped
- [ ] Image sizes: frontends ~150-200 MB, backend ~500-700 MB

### Docker — Build Correctness

- [ ] `.npmrc` copied into all Docker images
- [ ] `pnpm deploy --legacy` used to isolate frontend deps (not hoisted full-workspace install)
- [ ] `ENV PATH="/app/deployed/node_modules/.bin:$PATH"` set before `next build`
- [ ] `outputFileTracingExcludes` configured in `next.config.mjs` (typescript, @swc/core)
- [ ] Backend `proddeps` cleans up vitest/playwright/esbuild/typescript after npm install
- [ ] `.plumbus/` generated inside Docker (not copied from host)
- [ ] `plumbus ui generate` run before building frontends
- [ ] `.dockerignore` excludes `node_modules/`, `dist/`, `.git/`, `uploads/`, `**/e2e/`

### Volumes and Networking

- [ ] Persistent volumes for PostgreSQL data and uploads
- [ ] `API_BASE_URL` set to the Docker service name and the API listen port from env
- [ ] `NEXT_PUBLIC_API_BASE_URL` set to empty string `""` (for server-side proxy)
- [ ] `AUTH_COOKIE_SECURE` set to `"true"` (or `"false"` only for HTTP-only — security trade-off)


For upgrades from before core 0.7, also follow [the earlier security checklist](./upgrading-security-release.md): verify audit storage and active flow snapshots. Current core 0.8 and core 0.9 beta deployments use [stabilization.md](./stabilization.md), matching API/worker dependencies, and `plumbus init --patch --agent all` for wiring v21. Do not interpret an absent development secret as enabling JWT authentication.

## Core 0.8 cutover

This cutover also applies when moving to the core 0.9 beta family. Read `stabilization.md`. Apply migrations (database-per-tenant hosts: to every named data-plane database as the owner role, via `plumbus migrate apply --database <name>` or `applyDataPlaneMigrations`) and drain legacy flow-mutating API/worker/scheduler processes before enabling new ownership/tick protocols. Share Redis and compatible consumer registries across replicas. Configured Redis never falls back after initialization failure. Publish/reclaim uses atomic scripts; readiness tracks Redis availability. Preserve additive schema and durable histories during rollback.
