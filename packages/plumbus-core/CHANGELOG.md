# @plumbus/core changelog

## 0.9.0-beta.37 — 2026-12-31 — burst of writes with an audit writer of the app

Peer ranges unchanged. No migration and no new options.

### Fixed

- **A burst of write requests no longer freezes an app that supplies its own `auditWriter` or audit service.** Such audit rows are written outside the capability's transaction, on a second connection. When every connection was held by a transaction waiting for one, none could finish until a restart. These transactions now leave one connection of the pool free (9 at once on a pool of 10), and the others wait their turn, within `execution.transactionAcquireTimeoutMs`. `audit: { batched: true }` counts as such a writer. With the default audit service nothing changes: it writes on the transaction's own connection, so the freezes fixed in stable core 0.8.14 do not occur.

## 0.9.0-beta.36 — 2026-12-30 — performance and fixes of stable 0.8.13

Peer ranges unchanged. Contains the performance work and fixes of stable core 0.8.13, fitted to the beta. No migration is required; `plumbus migrate generate` adds new indexes (below). New options are off by default.

### Fixed

- **ES256 tokens in the core OIDC adapter.** Signatures in the standard JWT form (raw `r||s`, RFC 7518) are accepted; until now only DER ones were, so tokens from standard issuers were refused.
- **In-place changes to `ctx.state` in a flow step are saved.** They were lost when the step returned nothing, or the same values.
- **A flow step that stops after 1,000 steps gives its claim back at once** when the queue drives the flow, instead of keeping it until the lease expires.
- **Resuming flows by event:** a waiting flow whose definition is missing no longer blocks the others. The error is still thrown, at the end.
- **Jobs** with a broken payload, no auth snapshot or denied access dead-letter on the first attempt instead of being retried.
- **`resolveAiOverrides` answers that name a provider the app has not configured** are ignored instead of failing the call. `extract()` and `classify()` no longer pick up overrides an earlier call left behind in another scope.
- **Large binary inputs:** the array limit check visited every byte of a `Buffer` (about half a second for 4 MiB). It skips binary values now.
- **Computed schema defaults** (`.default(() => …)`) in MCP tools and AI schemas are evaluated for every request, never reused from an earlier caller.
- **Config files in apps without `"type": "module"`** that use TypeScript features Node cannot strip load again.
- **Flows that end with a `wait` step complete.** They went back to waiting every time the event came.
- **`updateMany` refuses a decimal that does not fit its column**, as `create` and `update` do. PostgreSQL rounded it.
- **GET queries:** a number or boolean behind `z.preprocess`, `.transform()` or `.pipe()` is converted when the schema refuses the string. A step that converts the string itself still gets the string.
- **ISO strings in timestamp fields.** Repository writes accept an ISO string with a time zone; until now the PostgreSQL driver failed with `value.toISOString is not a function`. That error also broke every step of confirming a chat action on PostgreSQL (`@plumbus/chat`).

### Added (all opt-in)

- **Full-text search on entities**, as in stable core 0.8.11: `searchVectors` on `defineEntity`, `textSearch` in queries. On the beta it also works in `exists`, `findPage`, `deleteMany` and `updateMany`; the last two refuse a blank query. Index names are those of the stable line. See `docs/core-concepts/entities.md`.
- **Index definitions of core 0.8 work unchanged:** `method`, `opclass`, `{ column, opclass }` columns and `where` as an object, next to the beta's `using`, `columnOptions`, `expressions` and SQL `where`. They keep the names and SQL core 0.8 gives them, so moving up rebuilds no index. One entry uses one form. `IndexMethod`, `IndexOpClass` and `collectRequiredExtensions` are exported again.
- **The `pg_trgm` extension for trigram indexes:** `plumbus migrate generate` and `plumbus migrate push` create it, `plumbus doctor` reports it when it is missing, and a migration that fails for want of it says what to do.
- `plumbus ui generate --lazy-locales` and `--query-cache-ttl <ms>` (with `@plumbus/ui` 0.10.0-beta.13).
- `createServer({ auditWriter, audit: { batched } })`: audit rows in batches, never for a request that runs on another data plane.
- `aiOverridesCacheTtlMs`: reuses the answer of `resolveAiOverrides`, per tenant. `0` asks every time, as before.
- `queue.concurrency`: parallel deliveries per Redis poller (default `1`).
- `createWorkerPool({ deadLetterSweepIntervalMs })`: sets how often the worker looks for failed flows (unset: every ten flow polls, at most a minute, as before).
- `consumerConcurrency` on the event worker and `embedConcurrency` on the RAG pipeline (default `1`).
- `tokenCacheTtlSeconds` on `createOidcAdapter()`: verified tokens are cached for 60 seconds by default, never past their `exp`; `0` turns it off.
- `EventQueue.publishMany`, `AuditWriter.writeMany`, `AuthRole`.
- ICU plurals on the server accept exact numbers (`=0`, `=1`).

### Faster

- **Input validation:** the array limit check follows a schema once, not for every value. A call with a list of 100 items takes about a third of the time.
- **Outbox, jobs and schedules work in batches** on every data plane: one claim, one publish and one update for many rows. A plane with a full batch is visited again at once; quiet tenants keep their turn. This needs a durable queue (Redis): with the in-memory queue, or a custom queue without `publishMany`, events and waiting jobs are published one at a time as before, because such a queue starts every handler at once.
- **Flows:** steps reuse the row the worker already holds and write only what changed. Before every step the worker still checks its claim, lease and cancellation in the execution's own database.
- **`createMany`** with 25 or more rows sends one JSON parameter instead of one per value.
- **CLI:** commands load only their own code; generators do not rewrite unchanged files.
- Schema conversion for AI and MCP, cron evaluation, idempotency hashing, spending limits, JWT/OIDC/SAML checks, log masking and metrics.

### Behaviour to know about

- **Events after a hard crash, with Redis:** up to one batch of new events and one of due retries (100 each by default) can be sent again, where it was one event before. Delivery stays at-least-once.
- **Loading TypeScript app files:** files that load at the same time share one `tsx` registration, removed once they are loaded, as before. It also works for apps with `"type": "module"` on Node 22.12–22.17. On Node before 22.22.3 and on 24.0–24.11.0, Node itself still loads the files it can.
- `scheduler.poll()` returns `0` after `stop()`, and one poll can start more than 50 schedules.
- `plumbus_outbox_pending` counts the rows that really wait, over all tenant planes.
- GET handlers get a copy of the query object.
- `defineEntity` refuses two indexes with the same explicit `name` on one entity; `plumbus migrate generate` already did. Empty entries (`[]`, `{ columns: [] }`) are ignored, as in core 0.8, and names may have capital letters.
- `EntityIndexDefinition` types: a column may be `{ column, opclass }` and `where` an object, so code that reads another entity's `indexes` may need a check.

### Indexes (optional migration)

`plumbus migrate generate` adds `flow_exec_waiting_event_tenant_idx`, `flow_exec_status_created_idx`, `flow_exec_waiting_wake_idx`, `flow_schedules_due_idx`, `flow_dead_letter_failed_at_idx`, `event_dead_letter_failed_at_idx` and, with spending limits, two on `plumbus_ai_spend_reservation`. `CREATE INDEX` blocks writes while it runs; on large tables create them `CONCURRENTLY` first.

### Not taken from 0.8.13

- The compiled input validator itself: zod 4 is already as fast. What it was for, a schema followed once instead of for every value, is done for the array limit check (see Faster).
- Lowering `flowConcurrency` to half the connection pool: the beta writes a step's audit row on the step's own connection.

## 0.9.0-beta.35 — 2026-12-28 — safer retries, hard AI spending limits, lossless schedules, exact decimals

Peer ranges unchanged. No migration unless you use the spending limits. Contains everything of stable core 0.8.12, plus fixes for the beta line. Three behaviours change:

- **A module under `app/` that cannot load stops `plumbus start`, `dev`, `worker` and `mcp serve`.** It was skipped without a word. `PLUMBUS_STRICT_DISCOVERY=false` skips and reports it instead. The other commands skip and report. The error message is left out because it can contain a secret; `PLUMBUS_DISCOVERY_ERROR_DETAILS=true` shows it.
- **`plumbus mcp serve` publishes output schemas and structured results** (with mcp 0.8.0-beta.9). `--no-structured-output` or `PLUMBUS_MCP_STRUCTURED_OUTPUT=false` turns it off.
- **MCP input schemas publish limits** (`minimum`, `maximum`, `maxLength`, `maxItems`, …) as JSON Schema keywords instead of words in the description. Schemas sent to AI providers are unchanged.

### Fixed on the beta line

- **`findPage` over a timestamp could return the same row forever, or skip rows.** The cursor held milliseconds, PostgreSQL keeps microseconds. It now holds the full time. Cursors issued by earlier betas still work.
- **`plumbus migrate push` failed on an empty database, and on every run after a successful one.** It created neither the framework's schema (`core_plumbus`) nor looked into it. Now it does both, never drops a schema, and exits with status 1 when it fails. `migrate reconcile` compares the framework's schema too.
- **`plumbus create`** writes the version of the CLI that runs it, not `^0.8.9`.
- **Filtering a `NUMERIC` column with `in` or `notIn`** failed in the driver.

### Added

- **Idempotent results commit with the business writes** on every path: `createPostgresIdempotencyStore` gained `completeInTransaction`, and `executeIdempotent` (MCP, `ctx.capabilities.invoke`, `@plumbus/api` routes with a capability policy) uses it for both stores. `idempotency.commit: 'transactional'` refuses whatever cannot give that guarantee; the generated `/api` routes then require its key. `ttl: 'never'` keeps results forever. `IdempotencyClaimLostError` is one class for both stores, now with `metadata.retryable: true`. See `docs/core-concepts/idempotency.md`.
- **Hard AI spending limits.** `createPostgresSpendLimiter` reserves the maximum cost of every billable call before it is sent, images included, and settles it with the actual cost. Export `aiSpendLimiter` from `app/server.ts` and register `aiSpendEntities` (one migration). See `docs/ai/spending-limits.md`.
- **Lossless schedule catch-up and end dates.** `schedule.preserveBacklog` and `until`, on every schedule plane; `ctx.schedule.scheduledFor` tells a run which tick it stands for; `workers.scheduleMaxCatchUp` / `PLUMBUS_SCHEDULE_MAX_CATCH_UP` sets the batch size. Stored fingerprints of schedules without these options do not change.
- **Step writes only while the worker owns the step.** `defineFlow({ fenceWrites: true })`, `requireFlowLease(ctx)` or `withFlowLease(ctx, db, work)`. A step whose flow runs from another database than the one it writes to is refused.
- **Exact decimals.** `field.decimal({ precision, scale })` is `NUMERIC`, read and written as a string, with exact sums, averages, sorting and paging; `decimalString()` is the matching Zod schema. `field.decimal()` is unchanged.
- **Tenant isolation in test data.** `createTestContext({ entities, enforceTenantScope: true })`; `assertTenantIsolation` applies it when `entities` are given and warns about data without them.

### Also fixed

- **`plumbus migrate generate` against a database in use** left out the framework tables that database already had, so the migration failed on an empty one. They are now created with `IF NOT EXISTS`.
- **`sweepExpiredIdempotencyKeys` could delete a result that was being stored** when the call had outlived its lease.
- **Schedules that cannot start yet no longer hold back others.** A poll looks past them instead of stopping at the first 50 due rows.

### Upgrade

Update `@plumbus/core` with `@plumbus/mcp` 0.8.0-beta.9 and `@plumbus/api` 0.4.0-beta.11 if you use them. With hard spending limits, also update `@plumbus/ai-bedrock` to 0.4.0-beta.3 and the decision adapters. Regenerated MCP manifests differ by the new limit keywords.

## 0.9.0-beta.34 — 2026-12-27 — AI overrides per tenant; a broken `app/server.ts` stops the command; nullable enums accept null in OpenAPI

Peer ranges unchanged. No migration. Generated OpenAPI documents change: commit them again after upgrading.

- **OpenAPI: a nullable enum or literal lists `null` among its values.** `z.enum(['a', 'b']).nullable()` was written as `{ type: ['string', 'null'], enum: ['a', 'b'] }` in 3.1 and `{ type: 'string', nullable: true, enum: ['a', 'b'] }` in 3.0. In both, the `enum` still refuses `null`, so a client that validates answers rejected a correct one, and generated types left `null` out. The document now matches what the capability accepts and answers. A nullable string with a standard format and a `.regex()` of its own also keeps that `pattern`, which was left out before. Schemas sent to AI providers (draft-07) are unchanged. Use `@plumbus/api` 0.4.0-beta.10 for `plumbus api diff`: an older one reports the added `null` as a type change.
- **`resolveAiOverrides`: simultaneous AI calls of two tenants no longer share one answer.** The lookup in progress was shared by the whole process, so a call could run with another tenant's output limit, temperature or default model. It is shared within one tenant now; a call that names no tenant asks for itself, and every `generate`, `generateWithUsage` and `streamGenerate` runs on its own answer, also when two calls on one service are answered at the same moment.
- **An `app/server.ts` that cannot be loaded is an error.** An import that threw (a missing module, a setting read at load) was swallowed, and every command that uses the file's hooks (`start`, `dev`, the worker, `mcp serve` and others) ran without any of the app's hooks: its flow access check, data-plane resolver, AI limits and `onBoot`. Loading it now fails and names the file and the cause, and `start`, `dev`, the worker and `mcp serve` do not start; `dev` exits with code 1 when it could not start. `dev --json`, which starts nothing and reads the settings of the environment only, does so when those are invalid. An app without the file starts as before.

## 0.9.0-beta.33 — 2026-12-27 — a cancel from another process stops the step in seconds; tenant planes are pruned

Peer ranges unchanged. No migration. **Behaviour change** for an app with `frameworkRetention` on and a data-plane resolver whose `coreSchema` is not the framework schema (say `public`): see the second item.

- **A running flow step notices a cancel made in another process within 5 seconds.** `ctx.flows.cancel` / `terminate` from an API server aborted the step's `ctx.signal` only at the next heartbeat, a third of the lease later (100 seconds by default), and the step's AI calls went on, and were paid for, until then. The step now reads its own execution's `status` and claim by primary key every `flowCancelCheckIntervalMs` (new on `createWorkerPool` and `createFlowEngine`, default 5000, `0` off) and aborts with `FlowCancelledError`, or `LeaseLostError` when another worker took the execution over. A failed read is logged (`flow.cancel_check.failed`) and changes nothing. A step shorter than the interval reads nothing. `flow.lease.lost` is now recorded once per step, not once per heartbeat. A heartbeat that fires while a finished step is still committing no longer records it.
- **`frameworkRetention` prunes tenant planes' durable state.** The worker looked for `execution_state`, its children, `dispatch_outbox` and `side_effect_log` in the plane handle's `coreSchema`, not in the framework schema the engine writes them to. Where the two differ it found no tables and skipped them without a word, so they grew for ever. Finished runs past `keepDays` are now deleted there, a backlog at up to `batchSize × maxBatchesPerTable` rows per table and run; a `flow_executions` row whose durable state is still open is now kept. Approvals (`approvals`, off by default) are pruned in both schemas: `pruneFrameworkTables` takes `approvalsSchema`.
- **An operator's retry can no longer lose its run to retention** (`failedFlows`). The failed run's durable state was deleted before its flow row; a retry committed in between found no state to reopen and published no hint, so its run was never claimed. The flow row now goes first, and durable state is deleted only once no unfinished flow row can need it.
- **An operator's retry can no longer lose its run to the failure it retries.** While a failed run's `onFlowError` was still going, the same execution could be retried and claimed again. The first attempt then closed the durable state and acknowledged the dispatch of the second, which no worker claimed again. What an attempt leaves behind is now tied to its own claim, and closing a crashed run checks that its row is still failed.
- **A worker that dies right after a step no longer strands its run.** The advanced durable state and the outbox row for the next step were two commits; a crash between them left a revision no hint named, so no worker claimed the run again. They are one transaction now.
- **A step is no longer given up because its dispatch hint was leased for a moment by another claim.** The outbox pump can publish the next step's hint just before the worker running it does, and another worker lease it. That worker finds the run taken and hands the hint back, but the owner's next heartbeat read the loss as its own. The heartbeat now asks the execution's row, which decides, and leases the hint again. A tenant-epoch bump still ends the claim.
- **An engine never forgets the plane of an execution it is running.** Past 10,000 remembered executions the oldest was dropped, running or not; its heartbeat then looked on the engine's own database and gave a healthy step up. Its plane is kept until its durable state is written, a failure's audit and error hook included.
- **A parallel step cancelled while its audit record was being written starts no branch.**
- **Durable dispatch from a capability on a tenant plane writes to the framework schema too**, for the same reason; before, it used the handle's `coreSchema`, where the dispatcher does not look.


## 0.9.0-beta.32 — 2026-12-26 — server hooks from `app/server.ts`

Peer ranges unchanged. No migration. **Behaviour change** for an app that already exports one of these.

- **`plumbus start` and `plumbus dev` pass `aiProviderConcurrency`, `resolveAIProviderHeaders`, `onAIProviderSpan`, `onTelemetrySpan` and `frameworkSchema` to the API server**, as documented. Before, only the worker pool got them. The one to check before upgrading is `aiProviderConcurrency`: its ceiling now applies to requests too, and a call over it is refused at once (`ai-provider-concurrency-exhausted`), not queued. Size it for the busiest tenant's simultaneous requests, or give requests their own scope with `resolveScope`.


## 0.9.0-beta.31 — 2026-12-26 — opt-in prepared statements

Peer ranges unchanged. No migration. Nothing changes unless switched on.

- **`database.preparedStatements` (`DATABASE_PREPARED_STATEMENTS=true`) and `openDataPlaneConnection({ preparedStatements: true })`** run repeated queries as named prepared statements, in and out of transactions: one round trip each instead of two. Drizzle sends its queries through postgres.js `unsafe`, which never prepares by default. Statements are prepared from their second use, at most 500 per pool, and still planned for each execution's own values (`plan_cache_mode = force_custom_plan`). Behind transaction-mode PgBouncer it needs 1.21+ with `max_prepared_statements` above 0; see `docs/sdk-reference/configuration.md`.


## 0.9.0-beta.30 — 2026-12-23 — a nested idempotent call keeps its lease until its parent commits

Peer ranges unchanged. No migration.

- **`executeIdempotent` keeps renewing the claim of a call whose result is stored when its parent transaction ends** (a keyed nested `ctx.capabilities.invoke` inside a transactional parent) until that commit or rollback, instead of stopping when the call returns. Before, a parent that ran longer than the store's lease after the call returned let a retry with the same key claim it again and run the call a second time.


## 0.9.0-beta.29 — 2026-12-23 — idempotency claims given back from every transport

Peer ranges unchanged. No migration. `IdempotencyDatabaseRequest.database` is now optional (type change for a `resolveDatabase` that reads it).

- **`executeIdempotent` calls `IdempotencyStore.release` once per `new` claim**, as `executeIdempotently` (`/api` routes) already did: after the completion or the abort, after a throw, and — for a nested call whose result is stored when its parent transaction ends — after that commit's completion or that rollback's abort. Before, MCP tool calls, `@plumbus/api` partner routes and keyed nested invokes never released, so since 0.9.0-beta.27 handed those callers to the store, `createDatabaseIdempotencyStore()` kept every such claim's resolved target (and any data-plane lease `resolveDatabase` took for it) for the life of the process. A `release` that throws is logged and never replaces the call's outcome.
- **`createDatabaseIdempotencyStore({ resolveDatabase })` is asked when the caller has no request database:** a keyed nested `ctx.capabilities.invoke` passes none, so every such claim was refused (`idempotency-database-missing`) before the resolver ran, though the resolver picks the database. `IdempotencyDatabaseRequest.database` is absent then; without a resolver, or when it returns `undefined`, the claim is still refused. (0.9.0-beta.27's note that nested invokes now reach the store held only for stores that do not need a database.)


## 0.9.0-beta.28 — 2026-12-23 — cron-parser 5

Peer ranges unchanged. No migration.

- **Patched dependency:** `cron-parser` `~5.10.1` (was `^4.9.0`; `GHSA-r9w7-75q6-r884`, heap exhaustion from unbounded cron field expansion). `computeNextRun` now calls 5.x's `CronExpressionParser.parse` with the same `currentDate` and `tz` options; schedules, time zones and the `Invalid cron expression` error are unchanged.
- **Lockfile:** `semver` 7.8.6 under `fastify` (`GHSA-rfgr-cjwv-66j6`, ReDoS in range parsing); `fastify`'s own range already allows it, so consumer installs pick it up without a change here.


## 0.9.0-beta.27 — 2026-12-22 — idempotency store options from every transport

Peer ranges unchanged. No migration.

- **`executeIdempotent` hands the store the caller and, when given, the request's database:** the claim now carries `auth` (always) and the new `ExecuteIdempotentOptions.storeOptions` (`database`, `plane`), the same store options the core `/api` routes pass. Before, MCP tool calls, `@plumbus/api` partner routes and nested `ctx.capabilities.invoke` with a key passed neither, so `createDatabaseIdempotencyStore()` refused every such claim (`idempotency-database-missing`) and a store that picks the database per caller (`resolveDatabase`) could not tell who was calling.


## 0.9.0-beta.26 — 2026-12-17 — database efficiency, idempotency heartbeat, and retention classes

Peer ranges unchanged. No required migration; see the behaviour change on `connectPostgresDatabase()` below.

- **Default main-pool `idle_timeout: 30` (`connectPostgresDatabase`):** main pools now default `idle_timeout` to 30 seconds (override with `DATABASE_POOL_IDLE_TIMEOUT_SEC` / `poolIdleTimeoutSec`; `0` disables idle closing) and forward `poolConnectTimeoutSec` when set so idle connections scale down automatically.
- **Connection-budgeted data-plane sockets (`openDataPlaneConnection`):** fixes custom `socket` wiring for `postgres-js` under `maxTotalConnections` (SNI host, `removeAllListeners` wrapper, single-release accounting) so the shared connection ceiling holds reliably across many tenant planes.
- **Idempotency lease heartbeat (`DatabaseIdempotencyStore`, `executeIdempotent`, `idempotent-execution`):** adds opt-in `renewLease` / `heartbeatIntervalMs` / `maxLeaseDurationMs` (default 30 minutes) so long-running non-transactional idempotent capabilities keep their in-progress lease alive while stopping before completion and bounding hung requests.
- **Repository projection on `findPage`:** adds `fields` projection support to `findPage` while automatically preserving keyset cursor columns before projecting rows.
- **Outbox dispatcher:** adds `tenantListCacheMs` caching for `listTenantRefs` and skips unconditional stale-sweep writes when no work is due.
- **Opt-in framework retention classes (`pruneFrameworkTables`):** adds opt-in `failedFlows` (`flow_executions`, durable `execution_state` + children, `flow_dead_letter`) and `approvals` (`approval_request`, `approval_decision`, `human_task`, skipping requests with open/claimed tasks and counting cascaded task deletes).
- **Patched dependency:** `vite` `^7.3.8` (`GHSA-p4f5-76q4-ffq7`).

## 0.9.0-beta.25 — 2026-12-14 — shared ESM config loading and Drizzle schema memoization

Peer ranges unchanged. No required migration.

- **Shared-graph `loadAppConfig()`:** registers `tsx/esm/api` via `tsx.register()` + `import()` (and unregisters in `finally`) instead of calling `tsImport()`, which spawned an isolated `tsx-namespace` ESM module graph that permanently duplicated `@plumbus/core`, `zod`, and `drizzle-orm` in memory (~35 MB RSS and ~1.3 s cold boot saved on typical apps). Compiled `javascriptOnly: true` mode continues to import natively without touching `tsx`.
- **Memoized `generateDrizzleSchema()`:** caches generated `PgTable` instances in a `WeakMap<EntityDefinition, Map<string, PgTable>>` keyed by `(entity, resolvedSchemaName)`, eliminating repeated per-request Drizzle table reconstruction on hot paths while keeping memory GC-safe.

## 0.9.0-beta.24 — 2026-12-14 — discovery, boot sharing, and bounded flow state

Peer ranges unchanged. No required migration.

- **Resource discovery (`discoverResources`):** skips `tests/`, `__mocks__/`, and `__fixtures__/` directories alongside `__tests__/`, `*.test.*`, and `*.spec.*`, preventing test harnesses and fixtures from being imported into production server memory.
- **Lazy `tsx` registration (`discoverResources`, `loadServerExtensions`):** registers `tsx/esm/api` only when `.ts` files are actually present, so precompiled `.js` deployments avoid `tsx` startup and inline source-map memory overhead.
- **Selective discovery & boot sharing:** `discoverResources(appRoot, { only })` accepts a subset of resource directories (`DiscoveryDirectory[]`) so narrow callers need not scan unrelated trees; `onBoot` (`AppBootContext.resources`) receives the resources already discovered by `plumbus start`, `plumbus dev`, and `plumbus worker`.
- **Bounded `flow_executions.state` merging:** when `flow.state` is a closed/strip `z.object(...)` schema (not `.passthrough()` or `.catchall()`), `mergeExecutionStateTracked` persists only keys declared in `flow.state` and skips no-op `state` writes when capability outputs contain only undeclared transient keys.

## 0.9.0-beta.23 — 2026-12-14 — security fixes

Peer ranges unchanged. No required migration; see the behaviour changes below.

- **Actions and jobs served as GET:** startup warns and names each `action`/`job` route declared `api.method: 'GET'` (cookie CSRF protection covers only POST/PUT/PATCH/DELETE). `rejectActionsOverGet: true` (route config, `createServer`, or `export const rejectActionsOverGet` in `app/server.ts`) refuses them. A declared `api.idempotency.required` now applies to actions and jobs whatever the method; only a query served as GET skips it.
- **Queued jobs and idempotency:** a `job` dispatched to the queue with `api.idempotency.required` claims the key before queueing; a retry with the same key gets the first `202` and `jobId` instead of queueing the job again. A failed dispatch releases the key.
- **Approval digests:** `bigint`, `Date`, `Map`, `Set`, `URL`, `RegExp` and boxed primitives get type-preserving digests instead of collapsing to `null`/`{}`; a value with no readable state is refused (`unsupported-approval-input`). Plain JSON digests are unchanged. Pending approvals whose input holds one of those values must be requested again.
- **HTTP idempotency fingerprints:** a `bigint` is encoded type-preservingly; plain JSON fingerprints are unchanged. A retry carrying a bigint across the upgrade gets a payload conflict.
- **Job dequeue:** a worker refuses (dead-letters) a queued job whose stored tenant differs from the message's tenant, before access evaluation or execution.
- **Audit failure log:** the final `audit record lost` line names only each record's `id` and `action`; `onWriteFailure` still receives full records.
- **Anthropic credentials:** Anthropic requests and the Anthropic usage client follow only same-origin redirects that can be re-sent unchanged, so `x-api-key` never reaches another origin. A redirect that is not followed fails the call and is recorded at `cost: 0`.
- **Provider SSE:** a streamed line longer than 32 MiB without a newline fails the stream with a non-retryable `ProviderAPIError`.
- **`plumbus mcp serve --http --filter-anonymous-discovery`** (or `PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY=true`) lists only the tools an anonymous caller may invoke; startup fails with an upgrade hint when the installed `@plumbus/mcp` would ignore it.

## 0.9.0-beta.22 — 2026-12-14 — main 0.8.8–0.8.10 merge and framework performance pass

Peer ranges unchanged. No required migration.

### Added / Merged from main (0.8.8–0.8.10)

- **Capability idempotency & MCP helpers (0.8.8):** shared `executeIdempotent`, `IdempotencyStore`, `isInMemoryIdempotencyStore`, `isMcpEligible`, `resolveMcpToolCapability`, `assertUniqueMcpToolNames`, and MCP idempotency argument helpers.
- **Memory, DB, worker, and security hardening (0.8.9–0.8.10):** Tier 2 memory/GC regression fixes, worker/DB stability fixes, and security remediations merged from `main`.

### Performance

- **Execution & Data:** lazy transaction/repository routing, lazy `ctx.ai` proxy, fast telemetry `validatedTraceparent`/span paths, O(1) in-memory idempotency pruning, streaming SHA-256 `hashPayload`/`digestApprovalInput`, scalar-leaf short-circuiting and push/pop paths in `safeParseBounded`, and O(1) cached query coercion + MCP tool alias indexing.
- **Flows, Workers & Approvals:** single-SQL fair `FlowLaneTracker` claims, fixed `claimNextFromOwnDb` `flow.lease.expired` audit noise with batched `audit.recordMany`, bounded `lastWrittenStep`, `WeakMap`-cached `hydrateCompiledFlow` & `StepIndex`, single-query `retention.ts` DB inspection + `ANY($2::text[])` hint deletes, hoisted `WorkerPool` deps with ref-counted tenant planes & proportional dead-letter sweep throttling, live-first approval lookups, batched CAS expiry retries, and set-based conflict invalidation.
- **AI & Server HTTP:** `WeakMap`-cached `toOpenAIStrictOutputSchema`/`restoreOmittedOptionalProperties`, incremental O(N) SSE stream parsing with event-type filtering before `JSON.parse`, bounded `providerCooldowns`, 1,024-entry LRU cache for published governed artifacts, hoisted server deps without double log masking, callback-style `requestId` hooks avoiding `JSON.parse` on JSON error bodies, and singleflight `resolveAiOverrides` coalescing across `withContext()` wrappers.
## 0.9.0-beta.21 — 2026-12-10 — alternating-role `descriptionPlacement: 'user'` and Responses SSE error classification

Peer ranges unchanged. No migration.

### Fixed

- **`PromptDefinition.descriptionPlacement: 'user'`:** when the leading turn in `messages` is already a `user` message (string or multimodal `ContentPart[]`), `basePrompt` now merges into that leading `user` message instead of prepending a second consecutive `user` turn, preserving strict alternating `user`/`assistant` roles for Bedrock Converse, Anthropic, and OpenAI while keeping `request.system` strictly to `prompt.system`. Prepends a standalone `user` message only when `messages[0]` is not a `user` turn.
- **OpenAI `/v1/responses` SSE error handling (`createOpenAIResponsesSSEParser`):** malformed JSON SSE payloads now emit an explicit `error` event (with the `SyntaxError` `cause`) rather than silently dropping `done`; `response.failed` and `error` stream events now attach a typed `ProviderAPIError` `cause` mapping `rate_limit_exceeded` (`429`, retryable), `insufficient_quota` (`429`, non-retryable), `server_error`/`service_unavailable`/`overloaded`/`internal_error` (`503`, retryable), and `invalid_request_error`/`context_length_exceeded` (`400`, non-retryable).

## 0.9.0-beta.20 — 2026-12-10 — multi-turn `descriptionPlacement`, OpenAI Responses streaming and transport opt-in

Opt-in. Peer ranges unchanged. No migration.

### Added

- **`PromptDefinition.descriptionPlacement` (`'system' | 'user'`, default `'system'`):** on multi-turn calls (`messages` supplied), `'user'` keeps `request.system` strictly to `prompt.system` — preserving a stable prompt-cache prefix across turns, tool loops, and regenerations — and prepends the rendered `description` as the leading `user` message before `messages`. Applies to `generate`, `generateWithUsage`, and `streamGenerate`. `definePrompt` refuses any other value.
- **OpenAI `/v1/responses` streaming (`streamOpenAIResponses`):** `createOpenAIAdapter().stream()` now routes through `/v1/responses` whenever Responses transport applies (`api: 'responses'`, Responses continuations, caller tools under active reasoning / GPT-5.6+ / GPT-6+, or `structuredOutputTransport: 'tool'` on GPT-5.6+ / GPT-6+), parsing `response.output_text.delta`, `response.completed`, `response.incomplete`, `response.failed`, and refusals, and surfacing full `usage` (`cachedInputTokens`, `cacheWriteTokens`, `reasoningTokens`), `toolCalls`, and `providerState`. `streamGenerate` accepts optional `tools` / `toolChoice` / `toolExecution` and emits `toolCalls` and `providerState` on `done` events without attempting JSON parsing on tool-call rounds.
- **`createOpenAIAdapter({ api: 'auto' | 'responses' })`:** opt-in `'responses'` mode routes every `complete()` and `stream()` call through `/v1/responses`, enabling Responses-only options such as `cache: { ttl: '12h' }` on non-tool prompts and declaring `capabilities.streamingTools: true`. Default `'auto'` preserves existing Chat Completions routing.

## 0.9.0-beta.19 — 2026-12-04 — entities without mutation audit, a light test entry, test schemas, short flow delays in tests

Opt-in. Peer ranges unchanged. No migration.

### Added

- **`defineEntity({ audit: 'none' })`:** an entity whose mutations write no audit row (bookkeeping an app keeps for its own machinery: a delivery's state, a lease, a cursor), single or set-based. A cross-tenant refusal (`<Entity>.tenant_denied`) is still recorded. Any other value is refused by `defineEntity`. `instructions/entities.md`.
- **`@plumbus/core/testing/light`:** Vitest's API (`describe`, `it`, `expect`, `vi`, the four hooks) without the framework's runtime, for test files and setup files that use nothing else. A test walks its import graph so it stays light. `instructions/testing.md`, "The light entry".
- **`setDefaultReadCeiling({ maxRows?, mode? })`** (root, `./sdk`, `./testing/light`): sets the read ceiling of repositories built without a policy of their own (direct `createRepository`, an unconfigured `EntityRegistry`), at once for those that exist and for later ones. Imports nothing; applied when the data layer loads. `{}` restores 1000 rows / `warn`. Does not change `ctx.data`. Type `DefaultReadCeiling`.
- **A test's own schema in a shared test database** (`@plumbus/core/testing`): `createTestSchema`, `dropTestSchema`, `recreateTestSchema`, `emptyTestDatabase`, `setTestSearchPath`, `setTestRoleSearchPath`, `testTableName`, and the statements as text (`createTestSchemaStatement`, `dropTestSchemaStatement`, `testSearchPathStatement`); type `TestSqlExecutor`. Every name is quoted. Not for production paths.
- **`hasMigrationHistory(db)`** (root, `./sdk`): whether the database has its migration history table. Read-only, unlike `readPendingMigrations`, which creates the table.
- **`workers.flowSkipDelaysUpToMs`** (`PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS`, `createWorkerPool({ flowSkipDelaysUpToMs })`, `createFlowEngine({ skipDelaysUpToMs })`): a flow delay step at most that many milliseconds long is due at once. The step still parks the execution and schedules its wake (at database time), so runner slots stay fair; longer delays wait in full. For tests: config validation refuses it in production.

## 0.9.0-beta.18 — 2026-11-25 — thinking levels for every GPT-6 model

Peer ranges unchanged. No migration.

### Fixed

- `listModels()` reported no `reasoningEfforts` (`null`, "unknown") for `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-cyber` and `gpt-6-rosalind`, so apps that build their thinking-level picker from it showed none for those models. Request validation already knew GPT-6.2; the metadata was a separate per-model list nobody updated. Every `gpt-6*` model, including dated snapshots, now reports `low`, `medium`, `high`, `xhigh`, `max`. `none` is reported only where OpenAI documents it (`gpt-6-sol`, `gpt-6-luna`, `gpt-6.1-terra`), so a model is never offered a level it may reject. A test walks the pricing catalog and fails if any priced GPT-6 model reports no levels.

## 0.9.0-beta.17 — 2026-11-24 — uploads, entity indexes beyond fields, hand-written migrations, `withAuditWriter`; audit outbox removed

Consumer agents: `instructions/upgrading-uploads-indexes-and-migrations.md`. Peer ranges unchanged.

### Breaking (beta): the audit outbox is removed

- `createAuditOutbox`, `runWithAuditOutbox`, `relayAuditOutbox`, `auditOutboxTable`, `auditOutboxDdl`, `AUDIT_OUTBOX_TABLE`, the worker relay (`workers.auditOutboxRelayIntervalMs`, `PLUMBUS_AUDIT_OUTBOX_RELAY_INTERVAL_MS`) and the `audit_outbox` framework table are gone. A framework is the wrong owner of where an app's records wait for another database; `withAuditWriter` (below) is the general hook an app builds its own on.
- **Migrations:** the next `plumbus migrate generate` of a stream that generated `audit_outbox` emits `DROP TABLE "audit_outbox" CASCADE` (22 framework tables). Before applying it, deliver or move any rows left in it (`SELECT count(*) FROM audit_outbox` must be 0, or copy them to your own table); with the relay running until then it drains on its own.

### Added

- **Streamed uploads:** `streamedUploadInput({ maxBytes, contentTypes? })` as one input field. The route takes the HTTP body as raw bytes, read while the client sends it, after authentication, access and `authorize`; the other fields come from the `x-plumbus-input` header (base64url JSON) or the query string. A declared length over `maxBytes` → 413 at the first read, a body growing past it → 413, a content type outside `contentTypes` → 415. `StreamedUpload` (`contentType`, `contentLength`, async iteration, `bytes()`), `streamedUpload(source, options)` for tests and in-process callers, `isStreamedUpload`, `streamedUploadFieldOf`, `uploadRequestFields`, `UPLOAD_INPUT_HEADER`. `defineCapability` refuses two upload fields, GET/DELETE, jobs, event handlers, MCP and required idempotency.
- **Entity indexes:** index columns may be framework columns (`id`, `createdAt`, `updatedAt`, `tenantId` on tenant-scoped entities); `columnOptions` (per column `order`, `nulls`, `opclass`), `expressions` (SQL, needs `name`), `where` (partial), `using` `gist`/`hash`/`brin`, `name`. A `desc` key defaults to `NULLS FIRST` (PostgreSQL's own) so `ORDER BY col DESC` reads it. Additive: `columns` stays `string[]`.
- **`plumbus migrate new <name> [--no-transaction]`:** an empty hand-written SQL migration registered in the journal after every entry (extensions, functions and triggers, indexes on framework tables, table storage settings). `apply` runs it in order; the next `generate` neither repeats nor undoes it. `createHandWrittenMigration(outDir, name, options)`.
- **`withAuditWriter(service, writer, { component? })`:** the same audit service (actor, tenant, component, failure reporting) writing through the app's writer; works for `ctx.audit`, also inside a capability's framework transaction. Records keep their ids, so a writer that hands them to `createDatabaseAuditWriter` later stores each once.
- **Root exports:** `AuditWriteFailure`, `AuditSuccessHold` (types), `recordAfterEffects`, `holdAuditSuccess`, `AUDIT_RETRY_DELAYS_MS` (named by the 0.9.0-beta.15 notes but missing from the root).

### Fixed

- `plumbus start` and `plumbus dev` now pass the `app/server.ts` export `onAuditWriteFailure` to `createServer` (the API process) as well as to the worker pool; MCP/voice serve contexts get it too. In 0.9.0-beta.16 a lost record of an HTTP request was only a log line.
- `plumbus generate`'s OpenAPI describes a streamed answer as `application/octet-stream` (it was a JSON envelope around the schema marker `{ plumbusBody: 'stream' }`) and an upload as a binary request body.
- `plumbus migrate generate` names its file after every journal entry: in a stream with entries dated ahead of the clock a generated file sorted before them and the next generate diffed from the wrong snapshot.
- `plumbus migrate generate` creates the schemas its statements use (`CREATE SCHEMA IF NOT EXISTS "core_plumbus";` first): a brand-new app's first generated stream created tables in `core_plumbus` without creating the schema, so `apply` failed on an empty database.

## 0.9.0-beta.16 — 2026-11-23 — streamed answers, audit outbox for tenant-plane work, per-row bulk insert audit, `notIn`, audit failure hook, dead letters on tenant planes

Opt-in except where marked. Run `plumbus migrate generate`: one new framework table, `audit_outbox`. Consumer agents: `instructions/upgrading-streams-and-audit-outbox.md`. Peer ranges unchanged; `@plumbus/api` and `@plumbus/ui` changes below work with any core in their current peer range.

- **Streamed capability answers.** `output: streamedBodyOutput` and a handler returning `streamedBody(source, { contentType, contentLength?, fileName?, disposition? })` (a `Readable` or any async iterable of bytes): the capability route sends the bytes as they are read, after the usual authentication, access policy, `authorize` and audit row, so an answer can exceed any JSON body. `content-length` is enforced when given (a source of another size breaks the transfer), `content-disposition` gets an ASCII fallback plus `filename*`, `x-content-type-options: nosniff`, `cache-control: no-store`; a client that goes away destroys the source; a failure while sending is logged and ends the response abruptly. `defineCapability` refuses a streamed answer on a `job` or `eventHandler`, with `exposeAs: ['mcp']`, or with `api.idempotency.required`. Exports `streamedBody`, `streamedBodyOutput`, `isStreamedBody`, `isStreamedBodySchema`, `sendStreamedBody`, `StreamedBodyLengthError` and the types. Internal: the capability route handler now returns the reply.
- **Audit outbox for work on another database** (removed in 0.9.0-beta.17). `createAuditOutbox(ctx.audit)` → `bind(tx)` gives an audit service whose success records are inserted into `audit_outbox` in the transaction `tx` (they commit or roll back with the work; no second connection is taken), and `flush(db)` after the commit hands them to `audit_records` with their own ids and deletes them (never throws; what it cannot hand over stays). `runWithAuditOutbox(ctx.audit, db, (tx, audit) => …)` does both around one transaction. `failure`/`denied` records are written at once. The worker pool relays leftovers when `workers.auditOutboxRelayIntervalMs` / `PLUMBUS_AUDIT_OUTBOX_RELAY_INTERVAL_MS` (or `createWorkerPool({ auditOutboxRelayIntervalMs })`) is set, on its own database and every listed tenant plane, into the `audit_records` of its own database; `relayAuditOutbox(db, { writer, limit?, onWriteFailure? })` runs one pass. Also `auditOutboxTable`, `auditOutboxDdl()`, `AUDIT_OUTBOX_TABLE`. **Behaviour change (migrations):** `plumbus migrate generate` emits the new `audit_outbox` table in every stream (framework table count 22 → 23).
- **`createMany(records, { audit: 'per-row' })`**: one `<Entity>.create` audit row per record, exactly as `create()` writes it, inserted together. Default unchanged (one summary row). `CreateManyOptions`. The in-memory repository accepts the option.
- **`notIn` filter** on every read and set-based write (`findMany`, `findManyFields`, `count`, `exists`, `findPage`, `aggregate`, `deleteMany`, `updateMany`): `col <> ALL($1::type[])`, one array parameter (lists past 65,535 values work); an empty list excludes nothing; a NULL column does not match, as with `notEq`. Masked like `in` in a summary audit row; refused on encrypted fields. In-memory repository follows. A custom `Repository` implementation must apply it (or refuse it) — one that ignores unknown filters would match more rows than asked.
- **`onAuditWriteFailure`**: `createServer({ onAuditWriteFailure })`, `createWorkerPool({ onAuditWriteFailure })`, `wireContextDependencies({ onAuditWriteFailure })` or `export const onAuditWriteFailure` from `app/server.ts` (read by `plumbus dev` / `start` / `worker`): the reporter of every audit service the framework builds (request, worker, event consumer, MCP job completion) and of the audit outbox relay. **Behaviour change:** a `failure`/`denied` record that a transaction binding could not write after the transaction ended is now reported through the outer service's `onWriteFailure` (`final: true`) instead of its own `console.error` line; with the default reporter the line reads `[plumbus] audit record lost …`.
- **Dead letters on tenant planes.** `plumbus events dead-letter list` and `resolve <id>` take `--tenant <ref>` (and `list` `--all-tenants`), reaching planes through the `dataPlaneResolver` / `listTenantRefs` exported from `app/server.ts`. New `plumbus events dead-letter resolve-all` (`--event-type`, `--consumer`, `--before`, or `--every`; `--tenant` / `--all-tenants`; `--note`, `--actor`) settles a pile a thousand rows a statement, and `resolveEventDeadLetters(db, { eventType?, consumerId?, failedBefore?, limit? }, { actor, resolution?, note? })` does it from code.
- **Found on the way:** a bounded claim written as `UPDATE … WHERE id IN (SELECT … LIMIT n FOR UPDATE SKIP LOCKED)` updated more than `n` rows in testing (PostgreSQL re-runs the subquery and finds the rows the statement just changed no longer match). The two new bounded statements use a materialized CTE instead. The existing `flow_start_intents` claim has the same shape (it can claim more than its batch; harmless there, not changed).

## 0.9.0-beta.15 — 2026-11-23 — flow lanes, event and job retention, bounded flow rows, set-based writes, idempotency records per tenant plane, success audit rows, connection ceiling

Opt-in except where marked; behaviour changes are called out. Run `plumbus migrate generate`: seven indexes on framework tables and the `request_idempotency` framework table. Consumer agents: `instructions/upgrading-set-writes-and-audit.md` and [upgrading to core 0.9](../../docs/upgrading-core-0.9.md). Peer ranges unchanged.

### Flow lanes, event and job retention, bounded flow rows

- **Flow lanes** (`workers.flowLanes`, `PLUMBUS_FLOW_RESERVED_UNTENANTED` / `PLUMBUS_FLOW_MAX_PER_TENANT` / `PLUMBUS_FLOW_MAX_PER_FLOW` / `PLUMBUS_FLOW_TENANT_ORDER`): runner slots held for untenanted flows, limits per tenant, per flow and per named lane (flows by name or domain), and a fair claim order (the tenant with the fewest executions running first). Enforced in the claim SQL; held-back executions stay runnable. `Flow lane full` log line, `plumbus_flow_lane_running` / `plumbus_flow_lanes_full`, `WorkerPool.flowLanes`. Engine: `claimNext(batchSize, filter?)` with `FlowClaimFilter`; `claimSpineDispatch` gains `excludeTenantRouteIds` / `excludeDefinitionIds`.
- **Retention of event and job tables:** `frameworkRetention.eventOutbox` (dispatched rows), `eventIdempotency` (rows whose event can no longer be delivered again from that database: no outbox row, no unresolved dead letter), `eventDeadLetter` (resolved rows), `jobExecutions` (completed, failed, dead-lettered with nothing pending), each `true` or `{ keepDays }`. A class whose index a database lacks is skipped there (`result.missingIndexes`, warning).
- **Event dead-letter resolution:** `resolveEventDeadLetter(db, id, { actor, resolution, note })`, `EventDeadLetterResolution`; `plumbus events dead-letter resolve <id>`; `plumbus events dead-letter retry` marks the row `retried` (**behaviour change**: it writes `metadata.resolvedAt` / `resolvedBy` / `resolution` on the retried row).
- **Failed-flow sweep window** (**on by default**): the worker's sweep reads only failed executions updated since its last complete pass (`flow_exec_failed_idx`, `sweepFailedFlowsSince`). `sweepFailedFlows` unchanged.
- **Flow rows:** `workers.flowStepHistoryLimit` / `PLUMBUS_FLOW_STEP_HISTORY_LIMIT` caps `step_history` (newest entries plus the newest completed entry of each older step, so compensation is unchanged; `capStepHistory`). **On by default:** a step leaves `state` out of its update when unchanged and `step_history` when it added nothing.
- **Host-relayed `event_outbox`:** `workers.eventOutboxPump: 'none'` / `PLUMBUS_EVENT_OUTBOX_PUMP`, `WorkerPoolConfig.pumpEventOutbox` and the `app/server.ts` export `pumpEventOutbox` (per plane) keep the dispatcher off `event_outbox` while it still publishes `dispatch_outbox`. `WorkerPool.wakeOutbox(tenantRef?)`.
- **Indexes:** `flow_exec_failed_idx`, `flow_exec_updated_idx` (`updated_at DESC NULLS FIRST, id DESC NULLS FIRST`), `event_outbox_dispatched_idx`, `event_idempotency_processed_idx`, `event_dead_letter_unresolved_idx`, `event_dead_letter_resolved_idx`, `job_exec_finished_idx`; also in `flowExecutionsDdl` / `eventOutboxDdl` / `eventDeliveryDdl` and the new `jobExecutionsDdl`.
- **Fix:** exclusion lists in the claim queries (the engine's skip list after a missing-definition release) were sent as a tuple and failed with `malformed array literal`; every claim of that worker failed for 60 s.
- **Deployment instructions: npm 11+ for `npm install`.** npm 10 (bundled with Node 22) fails to install `@plumbus/core` without a lockfile (`Cannot read properties of null (reading 'edgesOut')`, an npm 10 resolver bug in Vitest's optional peers; earlier releases are affected too). `instructions/deployment.md` now states the requirement, and its example Dockerfiles use `node:24-alpine` (npm 11), matching its existing advice to use Node 24 for new images. Node 22 images: `npm install -g npm@11` first.
- **Exports:** `createTransactionRunner`, `readPendingMigrations` and the types `TransactionRunnerConfig`, `PendingMigration` from the package root, plus the names above.

### Repository: set-based writes and narrower reads

- New `deleteMany(query, options)` / `updateMany(query, values, options)` on the Drizzle and in-memory repositories (optional on `Repository`): at most `options.limit` (required) rows matching the `findMany` filters, one statement (`… WHERE id IN (SELECT id … ORDER BY … LIMIT n) AND <filters>`), `{ count, ids }`. Audit `'per-row'` (default; the rows a loop of single writes leaves, batched) or `'summary'` (one row: count, limit, masked filter). Soft delete, tenant scope, encryption and `auditSilent` apply as for single writes. Routed as writes in lazily opened transactions.
- New `contains` filter for json fields (`@>`), and `indexes: [{ columns: [jsonField], using: 'gin' }]` (GIN `jsonb_path_ops`, named `<table>_<column>_idx_gin`).
- **Behaviour change (SQL only):** `in` lists on uuid/text/varchar/integer/numeric/real/double/boolean columns are sent as one array parameter (`= ANY($1::type[])`); lists past 65,535 values work.
- `update(id, values, { returning: false })` reads back only `id`.
- `createRepository` returns `FrameworkRepository<T>` (optional methods present). New types `QueryFilters`, `SetWriteOptions`, `SetWriteResult`, `SetWriteAudit`, `UpdateOptions`, `UpdateResult`, `FrameworkRepository`, `AuditBatchEntry`; `AuditService.recordMany?`, `AuditWriter.writeMany?`, `recordAuditBatch`, `AUDIT_WRITE_BATCH_SIZE`.

### Idempotency records

- `createDatabaseIdempotencyStore({ resolveDatabase })`: the host picks the database (and schema) of each request's key, with a `release` for a lease. A key kept off the request's database is completed right after the capability returns. `IdempotencyStore.completeInTransaction` may resolve `false`; new optional `IdempotencyStore.release`; `IdempotencyStoreOptions.auth` (set by `/api` routes).
- `request_idempotency` joins the generated framework tables (`core_plumbus`, `FRAMEWORK_TABLE_NAMES`): run `plumbus migrate generate`. New export `createRequestIdempotencyTable`.

### Success audit rows

- **Behaviour change:** a transactional action/event handler's `capability.<name>` success row is written in its transaction (before commit, on its connection) when the audit service is the default one; a failed insert rolls the work back instead of failing a committed call.
- **Behaviour change:** success rows written after the work (no framework transaction, custom audit service, nested rows after the parent's commit, held rows of a transaction that never opened) never fail the call: retried in the background with the same id and reported (`[plumbus] audit record …` error log, or `createAuditService({ onWriteFailure, retryDelaysMs })`). Queries and `denied`/`failure` rows unchanged.
- Opt-in `audit.deferSuccess` (hold success rows of a capability without a framework transaction until the handler ends) and `audit.success: false` (drop only the success row).
- New `recordAfterEffects`, `holdAuditSuccess`, `AUDIT_RETRY_DELAYS_MS`, `AuditWriteFailure`, `AuditSuccessHold`.

### Data planes

- `createPooledDataPlaneResolver({ maxTotalConnections, connectionWaitMs })`: one ceiling on server connections across all planes (`request.connectionBudget` → `openDataPlaneConnection({ connectionBudget })`), idle unleased planes closed to make room, `DataPlaneConnectionBudgetError` (503) after the wait, `stats().connections`.
- `openDataPlaneConnection({ sessionSettings })`: startup-packet run-time parameters (`jit: 'off'`).
- `dropDataPlane`: `ALLOW_CONNECTIONS false`, then `DROP DATABASE … WITH (FORCE)`; restores `ALLOW_CONNECTIONS` when the drop fails; new step `refuse-connections`.

### Other

- `withRequestAdmissionLock(db, key, work, { mode: 'shared' | 'exclusive', lockTimeoutMs })`; `RequestAdmissionLockTimeoutError`, `RequestAdmissionLockOptions`.
- `ApprovalStore.getRequests(ids)` (optional) on the SQL and memory stores.

## 0.9.0-beta.14 — 2026-11-20 — image input in `ctx.ai`

Additive. No migration. `@plumbus/ai-bedrock` 0.4.0-beta.1 sends images. Peer ranges unchanged.

### Image input in `ctx.ai`

- **`images`** on `generate`, `generateWithUsage`, `streamGenerate` and `extract`: `[{ mediaType: 'image/png' | 'image/jpeg' | 'image/webp', data: Uint8Array }]`. Without `messages` they form the user turn with the prompt (images first); with `messages` they join the last message, which must be a `user` turn (`AIInvalidRequestError` `images_need_user_turn`).
- **`ChatMessage`** user `content` is `string | ContentPart[]` (`{ type: 'text', text }` or `{ type: 'image', mediaType, data }`). `ProviderRequest.images` carries images in single-prompt mode.
- **Adapters:** OpenAI Chat Completions sends `image_url` data URLs (complete and stream), the Responses API `input_image`, Anthropic `image` blocks with `source.base64` (complete and stream). Both declare `capabilities.imageInput` and `imageInputLimits`, and implement `estimateImageInputTokens`.
- **Refusal, never a drop:** a request carrying an image to an adapter without `capabilities.imageInput: true` (including adapters that declare no capabilities) fails with the new **`AIImageInputUnsupportedError`** (`provider`, `model`) before anything is sent.
- **Checks before sending** (`AIInvalidRequestError` reasons): declared media type must match the bytes and the header must give a size (`image_media_type_mismatch`, `image_media_type_unsupported`, `image_unreadable`, `image_data_invalid`); per adapter `imageInputLimits` (`image_too_large`, `too_many_images`, `request_too_large` with images counted base64-encoded); `images_with_messages` for a `ProviderRequest` that sets both.
- **Budget estimate:** image bytes are no longer counted as JSON text; each image is priced by the adapter's rule (OpenAI high-detail tiles, Anthropic width × height / 750 after its downscale, otherwise width × height / 750 at full size) in the per-request token check. Ledger rows keep the provider's reported tokens.
- **`AIService.features.imageInput: true`**. `extract({ prompt })` is now sent after the framework's extraction instruction (it was accepted and ignored).
- New exports: `AIImageInputUnsupportedError`, `AIImageMediaType`, `describeImage`, `imageToBase64`, `imageToDataUrl`, `promptUserContent`, `estimateOpenAIImageTokens`, `estimateAnthropicImageTokens`, `estimateUnscaledImageTokens` (root and `@plumbus/core/sdk`), plus types `AIImageInput`, `AIImageDescriptor`, `AIImageInputLimits`, `ContentPart`, `AITextContentPart`, `AIImageContentPart`. `AIProviderCapabilities` gains optional `imageInput` and `imageInputLimits`; `AIProviderAdapter` gains optional `estimateImageInputTokens`.

### Testing

- `mockAI` declares `features.imageInput`, accepts `images` and checks them like the real service; its usage estimate leaves out image bytes.
- New `@plumbus/core/testing` doubles: `mockAIProvider({ respond, capabilities, usage })` (a scripted `AIProviderAdapter` recording `requests`, `hadImages()`) and `blankPng(width, height)`.

## 0.9.0-beta.13 — 2026-11-20 — many tenants, approval reads, safe migrations, bounded reads, lazy transactions; stable 0.8.6 and 0.8.7 merged

Behaviour changes by default: data-plane capacity waits, migration lock timeouts, read ceiling warnings, exact `limit`, empty `in`, and capability transactions opened at the first write. Consumer agents: `instructions/upgrading-bounded-reads-lazy-transactions.md` and [upgrading to core 0.9](../../docs/upgrading-core-0.9.md). Peer ranges unchanged.

### Database load with many tenants, approval reads, safe migrations

- **Data-plane leases.** `PooledDataPlaneResolver.acquire(tenantRef, { waitMs?, signal?, purpose? })` returns a `DataPlaneLease`; a leased plane is never closed (not for another tenant, not on `invalidate` or a generation change — those retire it until the last release). `cacheSize` is a strict ceiling on open pools (cached, retired-but-leased, closing and connecting). With every plane leased, `resolve`/`acquire` wait `capacityWaitMs` (default 10 000) and throw `DataPlaneCapacityError` (`httpStatus` 503) — **behaviour change:** before, the least recently used plane was closed even while in use. `stats()` reports the counts. `DataPlaneResolver.acquire` is optional; `withDataPlane` / `acquireDataPlane` fall back to `resolve`. `resolve` takes an optional `{ purpose: 'request' | 'background' }` a host may use for its routing check.
- **The framework leases every plane it uses** (requests until the response ends, flow starts, spine claims, a claimed execution's whole drain, event deliveries, request-side flow operations) and its tenant loops (outbox dispatcher, scheduler sync/poll/reconcile, tenant dead-letter sweep, retention) hold one plane at a time. Fixes planes closed under requests, the first planes of each outbox cycle being polled after they were closed, and `plumbus flow schedule sync` failing with `CONNECTION_ENDED` once tenants outnumber `cacheSize`. The engine re-resolves an execution's plane by its tenant route instead of reusing a cached handle that may have been closed. One tenant that fails to resolve no longer stops the outbox poll for all. A capacity refusal hands a claimed flow back instead of failing it.
- **Worker poll intervals in config:** `workers.outboxPollIntervalMs`, `workers.outboxIdleBackoffMaxMs` (idle tenant planes backed off up to this, default 0 = off), `workers.flowPollIntervalMs`, `workers.schedulerPollIntervalMs` and `PLUMBUS_OUTBOX_POLL_INTERVAL_MS`, `PLUMBUS_OUTBOX_IDLE_BACKOFF_MAX_MS`, `PLUMBUS_FLOW_POLL_INTERVAL_MS`, `PLUMBUS_SCHEDULER_POLL_INTERVAL_MS`. Dispatcher `wake(tenantRef?)`.
- **Approval store reads by index.** `ApprovalStore.findRequests(query)`, `listAllRequests({ limit, after })` (paged on the primary key) and `expireRequests(...)` (one `UPDATE`), all optional on the interface; SQL and memory stores implement them, and `requestApproval`, `invalidateOnMaterialChange`, `findMatchingApproval`, `findConflictingApproval` and `findByExecutionId` no longer read the whole table. `listRequests()` is deprecated. New partial index `approval_request_live_idx` (schema + `migrations/durable-tenant/0006_approval_live_index.sql`): run `plumbus migrate generate`. Exports `ApprovalStore`, `ApprovalRequestRecord`, `ApprovalRequestQuery`, `ApprovalRequestPage`, `ApprovalRequestState`, `MAX_APPROVAL_PAGE_SIZE`.
- **Migration runner.** **Behaviour change:** each statement runs under `lock_timeout` (default 5000 ms, `lockTimeoutMs` / `--lock-timeout` / `PLUMBUS_MIGRATION_LOCK_TIMEOUT_MS`; `0` waits forever), a timed-out migration is retried (`lockRetries`, default 3, doubling delay) and then fails with `MigrationLockTimeoutError`. `-- plumbus:no-transaction` migrations run statement by statement outside a transaction (`CREATE INDEX CONCURRENTLY`), are recorded after their last statement, drop indexes a failed concurrent build left invalid, and are not recorded while any invalid index exists (`MigrationInvalidIndexError`, `listInvalidIndexes`). Statement failures are `MigrationStatementError` (same message). A run waiting for the migration lock polls instead of blocking.

### Bounded repository reads, capability transactions opened at the first write

#### Repository reads

- **Read ceiling** (`data.readCeiling` / `PLUMBUS_READ_CEILING`, default 1000; `data.readCeilingMode` / `PLUMBUS_READ_CEILING_MODE`, `warn` default or `error`). `findMany`, `findManyFields`, `findPage` and `aggregate` group rows: an unlimited read past the ceiling is logged with its call site (`warn`) or bounded in SQL at ceiling + 1 and refused with the new `DataReadCeilingError` (`error`); `{ unbounded: true }` opts a read out. Configured per `EntityRegistry` (`configureReadCeiling`) by `createServer`, the worker pool and the CLI runtimes; `createRepository({ readCeiling })`; default policy otherwise.
- **Breaking: `limit` is honoured exactly** — no silent clamp to 100 (`aggregate`: 1000). `limit: 0` returns no rows; a negative or fractional limit throws `DataValidationError`; a limit above the ceiling is honoured and logged (`warn`) or refused before any query (`error`); `warn` never returns fewer rows than asked for. In `warn` mode nothing caps a caller-supplied `limit` (the old 100 clamp did): bound page sizes in input schemas.
- **Breaking: an empty `in` list matches no rows** (it dropped the filter and matched every row). Applies to `findMany`, `count`, `aggregate`, `exists`, `findPage` and the in-memory repository.
- New `exists()` and keyset `findPage()` (`{ rows, nextCursor }`, `orderBy` + `id`, opaque cursor bound to the sort) on the Drizzle and in-memory repositories; optional on `Repository`.
- The in-memory test repository now follows the Drizzle one for `limit` (0 included), empty `in`, the ceiling, `exists` and `findPage`. `createInMemoryRepository(rows, { entityName, readCeiling })`, `createTestContext({ readCeiling })`, `createTestData(data, entities, { readCeiling })`.

#### Capability transactions

- **Lazily opened by default** (`execution.transactionBegin` / `PLUMBUS_TRANSACTION_BEGIN`, `lazy` default or `eager`; per capability `transactional: 'lazy' | 'eager'`). The transaction opens at the handler's first data write, event, durable flow start, job enqueue or durable dispatch write; reads before it run on the pool. Atomicity of everything written in it is unchanged. Success audit records made before the open are held (written with the transaction, after the handler when none opened, dropped on failure); failure/denied records are written at once. `beforeCommit` (idempotency completion) runs only in an opened transaction. The AI-in-transaction warning fires only when the parent transaction is open.
- **Bounded wait** for the pool connection that opens it (`execution.transactionAcquireTimeoutMs` / `PLUMBUS_TRANSACTION_ACQUIRE_TIMEOUT_MS`, default 10 000, `0` = none): new `DataPoolAcquireTimeoutError` (HTTP 503, `Retry-After`, `reason: 'pool-acquire-timeout'`); the abandoned BEGIN is rolled back when its connection arrives; the refusal's failure audit is written in the background.
- `createTransactionRunner` returns `withTransaction(fn, { begin, acquireTimeoutMs })`; without options it opens eagerly and hands out the same scope as before. `TransactionScope` gains internal `acquire()` / `isOpen()`; on a lazy scope `db` is `undefined` until the transaction opens. New: `createDeferredTransaction`, `resolveTransactionRunOptions`, `isTransactionBindableAuditService`, `DEFAULT_TRANSACTION_BEGIN`, `DEFAULT_TRANSACTION_ACQUIRE_TIMEOUT_MS`.
- No migration. See [upgrading to core 0.9](../../docs/upgrading-core-0.9.md) and `instructions/upgrading-bounded-reads-lazy-transactions.md`.

### From main (stable 0.8.6 and 0.8.7)

- **Schedule removals need approval (0.8.6).** `plumbus flow schedule sync` discovers flows strictly (`discoverRuntimeResources({ strict: ['flows'] })`) and fails with `Unable to load flow module: <file>` instead of tombstoning the schedule of a flow that failed to import. `reconcileSchedules({ apply, expectedRevision, allowRemove })` and `--allow-remove <flows>` (or `'*'`) approve removals; an unapproved removal still applies and logs `Schedule reconciliation removed schedules without approval`, and `createFlowScheduler({ requireRemovalApproval: true })` / `PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL=true` refuses it with a `DataValidationError` and writes nothing. With schedule planes the warning names each plane's `tenantRef`, and a refusing apply checks every plane before writing to any (the apply stays atomic per plane only). Sync prints removals on stderr. Discovery skips `*.spec.*` files and `__tests__/`. New types `ReconcileSchedulesOptions`, `DiscoverResourcesOptions`, `StrictDiscoveryDirectory`.
- **GPT-6.2 Astra and Sol (0.8.7).** Priced (`gpt-6.2-astra` $8 / $0.40 cached / $10 cache write / $40 output per MTok, `gpt-6.2-sol` $2 / $0.10 / $2.50 / $10, long-context premium above 272K) with `gpt-6-cyber`; no `none` effort (`{ mode: 'disabled' }` and `minimal` fail locally); on the Responses API the system prompt is sent as the first `developer` input item from `gpt-6.2-*`. GPT-5.6 Sol promotion runs to 2026-11-29; GPT-6 Rosalind promotional rates before 2027-01-01 UTC. Ledger rows already written are not repriced.
- `plumbus ui generate --split-client` / `--dedupe-queries` (stable core 0.8.5 with UI 0.9.1) need `@plumbus/ui` 0.10.0-beta.5; split output keeps the beta's API-only surface.

## 0.9.0-beta.12 — 2026-11-16 — earlier releases' flow definitions, kept for their executions

- **Which version a new execution starts on no longer depends on file names.** `CompiledFlowRegistry` now has a *current* version per flow (`getCurrent`) and *retained* versions (`publish(compiled, { retained: true })`, `isRetained`). A retained version runs the executions pinned to it and is never the one a new execution starts on. Before, `getLatest` returned the version loaded last, and the directory loads in file-name order, so `x@1.9.0` would have won over `x@1.10.0`. `getLatest` is kept as a deprecated alias of `getCurrent`; publishing several current versions in code behaves as before (the last one is current).
- **`loadCompiledFlowRegistryFromDirectory`:** the top-level files are the build's current definitions, and two versions of one flow there are refused (`more than one current version of "<id>"`). Files under `retained/` (`RETAINED_COMPILED_FLOWS_SUBDIRECTORY`) load as retained, digest-checked like the rest. A retained file that differs from a current definition under the same version is refused (immutable).
- **`plumbus compile-flows`** replaces the previous build's top-level files instead of leaving them beside the new ones (a version bump used to leave the old file, which then loaded too). New `--retain <dir...>`: earlier builds' compiled-flows directories (their top level and `retained/`); every definition this build does not ship is written to `<out>/retained/`. A definition shipped again under the same id and version must have the same digest, and two sources must agree: a changed flow needs a new `version`. Without `--retain`, `retained/` is emptied. `--json` adds a `retained` list.
- New exports: `RETAINED_COMPILED_FLOWS_SUBDIRECTORY`, type `PublishCompiledFlowOptions`.
- An app on an earlier core ignores `retained/` (it reads the top level only), so builds can start writing it before upgrading.
- No migration.

## 0.9.0-beta.11 — 2026-11-12 — flow runner concurrency

- **Opt-in `workers.flowConcurrency`** (`config/app.config.ts`, `PLUMBUS_FLOW_CONCURRENCY`, or `WorkerPoolConfig.flowConcurrency`; the pool option wins, then the environment, then the file). The polling flow runner gets that many slots: each claims one execution (`claimNext(1)`), drains it under its own lease token, and claims the next at once, without waiting for the other slots or the poll interval. One long flow (many AI calls) now holds one slot instead of every flow on the worker. A whole number from 1 to 256; anything else fails startup. **Default `1`: nothing changes without the setting.** It stays 1 because `aiProviderConcurrency` refuses AI calls over its limit rather than queueing them, and each slot can hold database connections; see [Flow runner concurrency](../../docs/sdk-reference/configuration.md#flow-runner-concurrency).
- Per slot, as before: lease fencing, heartbeats, the 1000-step drain cap, `markFailedFromRunner` on a failed run, release on `FlowDefinitionUnavailableError`, and the per-execution data plane under a `dataPlaneResolver` (entries are now per claim, so concurrent slots never remove each other's). The dead-letter sweep runs on a poll tick only when a slot is free and never beside itself; an idle pool still sends one claim query per poll.
- **Shutdown waits for every slot.** `stop({ deadlineAt })` waits for all running steps, logs `Worker stopping: waiting for the running flow steps` with every `executionIds`, and releases each execution; at the deadline it logs the ids still running (`Flow steps still running at the shutdown deadline; ...`, replacing the single-execution message). `flowCycleInFlight` is true while any slot runs.
- New: `WorkerPool.flowExecutionsInFlight`, `DEFAULT_FLOW_CONCURRENCY` (1), type `WorkersConfig`.
- The queue-driven flow step consumer, scheduler and outbox dispatcher are unchanged and not counted in `flowConcurrency`.
- No migration.

## 0.9.0-beta.10 — 2026-11-09 — the app's say on another actor's flow execution

- **Opt-in `authorizeFlowAccess` hook** (`export const authorizeFlowAccess` from `app/server.ts`, or `ServerConfig.authorizeFlowAccess` / `WorkerPoolConfig.authorizeFlowAccess` / `FlowEngineConfig.authorizeFlowAccess`). Where beta.9's flow ownership rule would refuse a caller of the execution's own tenant who did not start it, `ctx.flows.resume` / `cancel` / `terminate` / `status` ask the hook with `{ auth, operation, executionId, flowName, owner }`; `true` or `{ allowed: true }` lets the call through. Anything else, or a throw (logged), is the same "not found" as before. It is asked for a caller of the execution's own tenant and for a caller without a tenant (a platform operator; `owner.tenantId` says whose execution it is). It is never asked about a caller of another tenant or a tenant's caller on a tenantless execution (both refused), the starting actor or an untenanted `system` caller (allowed), and is not consulted when `enforceExecutionOwnership` is off. **Without the export nothing changes.** It lets an app whose own authorization already decides who may see or stop a run (a teacher and a student's submission run, an operator and a stuck run) keep the ownership rule on instead of turning it off for everyone.
- `FlowExecutionOwner` gains `flowName`. New exports: types `AuthorizeFlowAccess`, `FlowAccessRequest`, `FlowAccessOperation`, `FlowExecutionOwner`.
- No migration.

## 0.9.0-beta.9 — 2026-11-09 — security release, opt-in request ids on answers

### Security (breaking where noted)

See [upgrading to core 0.9](../../docs/upgrading-core-0.9.md#v090-beta9-2026-11-09-security-release-opt-in-request-ids-cognito-attribute-writes) for the full list and opt-outs.

- **From main (stable 0.8.5):** an event resumes only executions waiting in its own tenant (a tenantless event only tenantless ones); `ctx.flows.resume` / `cancel` / `status` answer "not found" for another tenant's execution; `GET /api/jobs/:jobId` keeps every role inside its own tenant (only `admin`/`system` without a `tenantId` sees across tenants); OIDC rejects `nbf` / `iat` more than `clockSkewSeconds` (default 60) in the future; the in-memory idempotency store keeps records 24 h and at most 10 000 (`createInMemoryIdempotencyStore({ defaultTtlMs, maxEntries })`, new exports `DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS` / `_MAX_ENTRIES` / `InMemoryIdempotencyStoreOptions`); `fastify` ^5.12.8. Postgres TLS keeps this line's behaviour (the configured `ssl` is always applied), so main's `DATABASE_SSL_ENFORCE` does not exist here.
- **Breaking: flow ownership is enforced by default.** `ctx.flows.resume` / `cancel` / `terminate` / `status` act only on executions the caller started (same actor, same tenant); others get the "not found" error of an unknown id. System callers without a tenant are exempt. `enforceExecutionOwnership: false` (or `PLUMBUS_FLOW_ENFORCE_OWNERSHIP=false`) lets any actor of the tenant act, with a one-time warning. The owner is read from the execution's own plane under spine dispatch, and an execution whose owner cannot be read is refused. `terminate` was not checked before.
- **Breaking: approvals fail closed.** `createApprovalService` without an `authorization` provider refuses every `decide` / `cancel`; reject and changes-requested go through the provider like approve. Pass `createAllowAllAuthorizationProvider()` (now exported) to keep allow-all.
- **Breaking: approvals are bound to their tenant and flow execution.** `requestApproval` requires `tenantId`; `findByExecutionId` takes `{ tenantId, executionId }`; an approval requested for another tenant or execution never satisfies a gate, an approval-outcome step or a governed AI call. **Migration:** `durable-tenant/0005_approval_tenant_binding` adds `approval_request.tenant_id` and an index; rows written before it have `tenant_id = NULL` and only match untenanted lookups.
- **Approvals expire at use.** An approval past `expiresAt` counts as `expired` when it is consumed; an approval-outcome step no longer takes the `approved` branch for it.
- **One decision wins.** A decision applies only while the request is `pending` (compare-and-set in SQL and memory); the losing concurrent decision throws the new `ApprovalDecisionConflictError`. Custom `ApprovalStore` implementations must add `decideRequest` and `transitionRequest`.
- **Breaking: OIDC requires `exp`.** `createOidcAdapter` rejects tokens without a numeric `exp`; `requireExp: false` accepts them with a one-time warning.
- **Breaking: idempotency needs a user.** On the core `/api` routes, a capability with `api.idempotency.required` answers callers without a user id (anonymous on a public capability, or tenant-only principals) with `401` (`reason: 'idempotency-principal-required'`); before, they ran with no key.
- **Breaking: `plumbus api validate` fails on error-severity security findings** by default; `--no-fail-on-security` opts out (`--fail-on-security` is accepted and does nothing). `--json` `ok` now always matches the exit code.
- `plumbus ui generate` / `ui nextjs` help text names `session` as the default auth transport (see `@plumbus/ui` 0.10.0-beta.3).

### Opt-in request ids


- **Opt-in: `requestIds: { expose: true }`** on `createServer` (or `export const requestIds = { expose: true }` from `app/server.ts`, read by `plumbus dev` / `start`). **Off by default: answers, log lines and Fastify request ids are byte-for-byte what they were.** With it on:
  - Every HTTP answer carries `x-request-id`, and every refusal or error body carries the same id as `error.requestId`: capability routes (`registerCapabilityRoute`, `registerStreamingRoute`) for 401/403/404/409/422/5xx, dependency-resolution and idempotency refusals and SSE `type: 'error'` events; every other route (job status, the authentication runtime, an app's own routes, the Fastify error handler) through an `onSend` hook that adds `error.requestId` to a JSON `{ error: {...} }` body that lacks one.
  - The same id is in the log and the audit trail: Fastify's `genReqId` (so `reqId` on every request log line), the error handler's log/`onProcessError` metadata, capability audit rows as `correlationId` (including `denied`), and `onCapabilityError`'s new `requestId` field (HTTP only).
  - A caller may propose the id: a well-formed `x-correlation-id` or `x-request-id` (8–128 characters of `A–Z a–z 0–9 . _ : -`, starting with a letter or digit) is used; anything else is ignored and a UUID is issued.
- **Security fix, regardless of the flag (no answer changes):** a caller's `x-correlation-id` / `x-request-id` is written to the context and audit `correlationId` only when it is well formed. Before, any non-empty value — spaces, line breaks, 10 KB — was copied in unchecked; a malformed one is now dropped and the context issues its own. Authentication refusals still echo the caller's header as `error.requestId` exactly as before.
- `RouteGeneratorConfig.requestIds` carries the option to routes registered from `onRoutesRegistered` (and to `@plumbus/api` 0.4.0-beta.5+ `registerApiRoutes`).
- New exports: `requestIdOf(request)`, `requestIdsFor(request, options)`, `resolveRequestId(headers)`, `isWellFormedRequestId(value)`, `withRequestId(body, id)`, `REQUEST_ID_HEADER`; types `RequestIdOptions`, `RouteRequestIds`. See [Request ids](../../docs/security/security-model.md#request-ids).
- No migration. With the option on, error bodies only gain a field; clients that compare whole error bodies must allow `requestId`.

## 0.9.0-beta.8 — 2026-11-03 — sampled execution telemetry

- **Optional `onTelemetrySpan` hook** on `app/server.ts` / `ServerConfig`, loaded by dev, start and workers. Sampled request, capability and worker-step spans report validated W3C trace context, canonical code names, timing, structured outcomes and allowlisted framework error codes. Hook failures are contained and callback promises never delay execution. The host owns sampling, buffering, export and shutdown flushing.
- **Execution trace propagation** follows nested capabilities, flows, deferred starts, events and jobs through persisted metadata outside business/auth JSON. Consumers restore carriers from authoritative database rows. Missing, invalid and unsampled carriers do not report spans. AI provider/cost hooks receive the validated execution carrier.
- **Privacy:** reports exclude identity, payloads, headers, URLs, raw errors, SQL and AI content; the callback is hidden from handler-visible runtime metadata. No collector or vendor SDK is added.
- **Required migration, including when telemetry is disabled:** generate and apply migrations adding nullable text `traceparent` columns to `flow_executions`, `flow_start_intents`, `event_outbox` and `job_executions` before starting beta.8 API or worker processes. Apply the existing migration stream on the spine and affected tenant planes. Existing rows stay null; opaque dispatch and Protocol A state are unchanged. See [telemetry and migration guidance](../../docs/sdk-reference/telemetry.md).
- Only core changes version; existing beta-family add-ons and peer ranges remain compatible.

## 0.9.0-beta.7 — 2026-11-01 — provider rate limits

- **Rate limits are paced across the process.** The OpenAI-compatible and Anthropic adapters honour a 429's `retry-after-ms` / `Retry-After` in full, no longer capped at 5 s. The wait becomes a cooldown shared by every call in the process to the same model on the same account (API key, plus OpenAI organization / project headers) and server, so those calls (first attempts too) wait instead of being sent into the limit. A cooldown only ever grows. A call waits out at most 60 s of it; when more is left it fails at once, without sending, with a retryable `ProviderAPIError` (`statusCode` 429) whose new `retryAfterMs` says when to come back. 408 and 5xx keep the short backoff.
- Other models, other API keys and other OpenAI-compatible servers are not paused by that cooldown; the account part of its key is a hash, so no credential appears in it.
- **A call stays charged after a possibly billed attempt.** When an earlier attempt got a 408 or 5xx, the call counts as possibly billed however it ends (the cooldown, a later 4xx, a refused connection, the caller's cancel), so dollar budgets still see it.
- **Out of credit is final.** A 429 whose body has `error.code` `insufficient_quota` is not retried, starts no cooldown and is `retryable: false`.
- **Waits end on the caller's `signal`.** Retry backoff used to sleep out its full delay after the call was aborted.
- **A call cancelled at a cooldown costs nothing** when nothing of it could have been billed: it throws `ProviderRequestNotSentError` (`cause` = the caller's abort reason), which `isCostFreeProviderFailure` treats as free. If an earlier attempt got a 408/5xx, the caller's own abort reason is thrown as before and the call is still charged.
- New exports for adapters pacing other providers: `extendProviderCooldown`, `providerCooldownRemainingMs`, `waitForProviderCooldown`, `sleepUnlessAborted`, `parseRetryAfterMs`, `resetProviderCooldowns` (tests), type `ProviderCooldownWait`.
- **GPT-6.1 Terra is priced and its reasoning efforts are listed.** `gpt-6.1-terra` costs $1 input, $0.05 cached input, $1.25 cache writes and $5 output per MTok, with the 2× / 1.5× premium above 272K input tokens. `listModels()` reports `none` to `max` for it. Tool calls already go through the Responses API, as for the other GPT-6 models. Also new in the catalog: `gpt-6-rosalind` ($15 / $1.50 / $75, long-context premium) and `gpt-rosalind-discovery` ($5 / $25). Source: [OpenAI pricing](https://developers.openai.com/api/docs/pricing), checked 2026-11-01.
- **From main (stable 0.8.2): Redis lease renewal no longer runs every 1 ms.** The renewal timer was `visibilityTimeoutSec / 3`; above Node's ~24.8-day timer maximum (a decade-long "never reclaim" visibility timeout) it overflowed and fired every millisecond, about 1,000 renew calls per second per in-flight delivery. It is now clamped to 2^31 − 1 ms (`leaseRenewalIntervalMs`); ordinary timeouts renew as before.

## 0.9.0-beta.6 — 2026-10-26 — zod 4

### zod 4

- **`@plumbus/core` depends on `zod` `^4.6.7`, and `@plumbus/core/zod` re-exports zod 4.** Every app and add-on that imports zod through core moves with it. zod 3's `.max()` on arrays only marked a long array failed and still validated every element (GHSA-mrhx-c7xc-m3w5); `safeParseBounded` stays, rewritten for zod 4's internals, because zod 4 still walks an array with no `.max()` in full.
- **The JSON Schema Plumbus produces does not change.** `zod-to-json-schema` (zod 3 only) is gone; the new `zodToJsonSchemaObject(schema, 'draft-07' | 'openapi-3.0')` wraps zod 4's `z.toJSONSchema()` and keeps the old output: the input side of transforms, `additionalProperties: false` on default objects, no implicit safe-integer bounds, standard `format`s without zod 4's extra `pattern` (zod-only formats such as `cidrv4` as their `pattern`), `z.date()` as a `date-time` string, `unknown` / `any` / `.catch()` properties not required, discriminated unions as `anyOf`, literal unions as one `enum`, records without `propertyNames`, intersections as `allOf` (zod 4 flattens them and can drop a property's second constraint), tuples positionally, `z.null()` as the OpenAPI 3.0 sentinel, `required` and string keywords in declaration order. Checked on Quinovium: all 515 schemas it sends to models (34 prompts, every capability input as a tool) and its OpenAPI contracts are byte-identical to zod 3's (the YAML contract only loses two YAML anchors for repeated defaults).
- **Reading a schema's structure:** zod 4 has no `_def.typeName`; code that compared it silently matched nothing. New `zodTypeName` (zod 3's names, `'ZodEffects'` for a transform or pipe, `'ZodDiscriminatedUnion'`, `'ZodNativeEnum'`), `zodDefinition`, `zodInnerType`, `zodObjectShape`, `zodEnumValues`, `zodDefaultValue`. The route generator's query coercion uses them.
- **Definition generics:** `CapabilityContract`, `PromptDefinition`, `FlowDefinition`, `EventDefinition` and `defineFlow` default to the new `AnyZodSchema` (`z.ZodType<any, any>`), which is what zod 3's `z.ZodTypeAny` meant; zod 4's `z.ZodTypeAny` infers `unknown`, so a list of capabilities with typed handlers no longer fitted a bare `CapabilityContract[]`.
- `deepFreeze` skips zod 4 schemas (`_zod`): they fill some properties lazily, which fails on a frozen schema.
- **UUIDs keep zod 3's rule.** zod 4's `.uuid()` accepts only RFC 9562 UUIDs (version 1–8, variant `8`–`b`); zod 3's accepted any `8-4-4-4-12` hex string. Plumbus's own schemas use `.guid()`, zod 4's name for the old rule, so identifiers that passed before still pass. The JSON Schema is the same (`format: 'uuid'`).

### Action for apps (zod 4 changes your own schemas too)

- `z.record(value)` needs the key schema: `z.record(z.string(), value)`.
- `.refine()` keeps the schema's type: `z.ZodEffects` is gone; drop explicit return types such as `z.ZodEffects<z.ZodString>`. `.transform()` is a `z.ZodPipe`.
- `.default(value)` no longer parses its value; use `.prefault(value)` where zod 3 filled inner defaults from it (`.default({})` on an object with defaulted fields).
- `.strict('message')` takes no message: `z.strictObject(shape, { error: (issue) => … })`.
- `z.string().ip()` / `.cidr()` are `z.ipv4()`, `z.ipv6()`, `z.cidrv4()`, `z.cidrv6()` (or a union); `z.function().returns()` is gone.
- `z.ZodType<Output, Def, Input>` is `z.ZodType<Output, Input>`; `z.ZodTypeDef` is gone.
- `.uuid()` is strict RFC 9562 now; use `.guid()` (or `z.guid()`) where stored identifiers may not carry version and variant bits, as zod 3's `.uuid()` allowed.
- Issues: `{ code: 'too_big', origin: 'array' }` (was `type`), `{ code: 'invalid_format', format: 'uuid' }` (was `validation`); paths are `PropertyKey[]`.
- **Upgrade every Plumbus add-on with core.** Add-ons published before this beta use zod 3 APIs at load time (`@plumbus/auth` 0.4.0-beta.0 calls `z.function().returns()`), and their peer range still admits core beta.6. The versions listed below require it.

### Dependencies

- **`vitest` `5.0.5`** (was `5.0.4`; core ships it as a dependency, and every package's dev copy and `@vitest/browser-playwright` move with it): GHSA-p458-7748-mcp3, the Vitest browser and UI servers misapplied `server.fs.deny` and could serve `.env` files, private keys, `.git` and the API token file.
- **`tsx` `^4.23.15`** (was `^4.19.0`): its esbuild is `~0.28.0`, past GHSA-g7r4-m6w7-qqqr (arbitrary file read through esbuild's development server on Windows).
- `pnpm audit` on this repository reports no advisory. The lockfile takes patched `qs` 6.16.1 and `@hono/node-server` 1.19.17 (through `@modelcontextprotocol/sdk`), `baseline-browser-mapping` 2.11.33 (through `next`), `fast-copy` 3.1.0 / 4.3.1 (through `pino-pretty`) and `esbuild` 0.28.2 (through `vite`); a fresh install of an app resolves the same versions from the existing ranges.
- **drizzle-kit's `@esbuild-kit` loader** pins `esbuild` `~0.18.20` (GHSA-67mh-4wv8-2f99, a development-server advisory; the loader only calls esbuild's transform API). The repository overrides it to `^0.25.0`; an app whose own audit lists it can add the same override, `"@esbuild-kit/core-utils>esbuild": "^0.25.0"` under `overrides` in `pnpm-workspace.yaml` (pnpm) or `package.json` (npm).

## 0.9.0-beta.5 — 2026-10-25 — 401 for anonymous callers, patched dependencies

### Bounded input validation

- **Oversized arrays are refused before zod walks them.** zod 3 checks an array's `.max()` first but then still validates every element, building one issue per bad element (GHSA-mrhx-c7xc-m3w5): a 4 MB JSON array of two million junk values cost ~530 MB and ~1.8 s before the `too_big` was reported, so one request could exhaust a server's memory. New `safeParseBounded(schema, value)` runs one pass over the value first, guided by the schema, and answers a single `too_big` issue at the array's path when an array is longer than its `.max()` / `.length()`, or, where the schema puts no limit (or cannot be followed: unions, `z.any()`, lazy schemas, unknown keys), longer than `PLUMBUS_INPUT_ARRAY_MAX_ITEMS` (default 10 000). A declared `.max()` always wins over the default. HTTP routes, the capability executor, flow inputs and queued job and event payloads use it; `@plumbus/api` and `@plumbus/mcp` use it for partner and MCP input. The refusal is an ordinary `400 validation` with `field` set.
- **Action:** an input that legitimately carries more than 10 000 items in an array without `.max()` must declare `.max(n)` on that array, or raise `PLUMBUS_INPUT_ARRAY_MAX_ITEMS`. Give every array in a capability input a `.max()`.
- New exports: `safeParseBounded`, `findCollectionBoundViolation`, `resolveInputArrayMaxItems`, `DEFAULT_INPUT_ARRAY_MAX_ITEMS`, type `CollectionBoundViolation`.

### Process-level errors

- **`plumbus start`, `dev` and `worker` no longer exit on an uncaught exception or unhandled rejection.** The handler is now always installed (it was installed only when `app/server.ts` exported `onProcessError`, and then only logged; without it Node ended the process). Every such error is logged and reported to `onProcessError` with a new `severity`: `'warning'` for an error the new `classifyProcessError` export names as known-harmless, `'error'` otherwise, and one `'critical'` report with `repeated: { count, windowMs }` when the same unknown error repeats 5 times within 60 s. `/ready` is unchanged by these errors. `info.error` carries the thrown value. New exports: `installKeepAliveProcessHandlers`, `runScript` and the `ProcessError*` types.
- **One-shot scripts still exit non-zero.** `runScript(main, { onProcessError })` reports a failing script (`source: 'script'`) or any uncaught error while it runs, waits up to 5 s for the report, then exits with code 1. Plumbus's own one-shot commands already exit non-zero on failure.
- **Action:** none for most apps. An app that relied on a crash to restart after an uncaught exception now keeps running; alert on `severity: 'critical'` instead.

### HTTP

- **A caller with no identity gets `401 unauthorized`, not `403 forbidden`.** Without a `requestAuthenticator` (no `authenticationRuntime` in `app/server.ts`), a request whose `authAdapter` found no credentials reached the capability's access check as anonymous and was refused `403 Access denied`. With an authenticator the same request was already answered `401` before the handler. Both paths now answer `401`, so a client can tell "sign in" from "you may not" whatever the server's configuration. `evaluateAccess` marks this case with `unauthenticated: true`, and the new `accessDenialError(result, metadata)` turns a refusal into `UnauthorizedError` (401) or `forbidden` (403). The capability executor, the job route and the streaming route use it. Every `401` from a generated capability route now carries `www-authenticate: Bearer`, as the authenticator's did. A signed-in caller without the role or scope still gets `403`. Internal job and event dispatch are unchanged.
- **Action:** a test or client that expects `403` for a request with no credentials, on a server without `authenticationRuntime`, now gets `401` with `error.code: 'unauthorized'`.

### Dependencies

- Patched minimums for advisories on the request path: `fastify` `^5.12.7` (GHSA-667r-xxjv-c9mm, and its `fast-uri` via `@fastify/ajv-compiler`), `@xmldom/xmldom` `^0.9.12` and `xml-crypto` `^6.4.0` (xmldom 0.8.15 for its own copy; SAML adapter), `drizzle-orm` `^0.45.2`. The lockfile also takes patched `postcss`, `nanoid`, `source-map-js`, `picomatch` and `form-data` through `vite` and `vitest`.
- **`createServer({ trustProxy })` no longer takes a number.** Fastify 5.12 ignores a hop count (it trusts no proxy for a number, because a hop count cannot check who sent the request), so the type now allows `true` or the proxies' IP/CIDR as a string or list. `TRUST_PROXY` for `plumbus dev` / `start` already took only `true` or an IP/CIDR. **Action:** an app that passed a number now gets a type error; pass the proxy addresses instead.
- **`zod` GHSA-mrhx-c7xc-m3w5 is closed on zod 3** by bounded input validation (below), not by a zod upgrade: zod's fix is in 4.6.6 only. `pnpm audit` still lists zod 3.25.x, because it matches on the version; an app can record an audit exception for it with this reason.

### Audit inside transactions

- **No second pool connection for audit inside a transaction.** The transaction runner gave tx-scoped data and events, and the handler's `ctx.audit`, the outer audit service, so every repository mutation, emit and `ctx.audit.record` inside a transactional `action` / `eventHandler` checked out another pool connection while the transaction held one. With as many concurrent such calls as pool connections, every one of them waited forever (postgres.js has no acquire timeout). When the outer service is the default one (`createAuditService` without a custom `writer`), the scope now carries an audit service bound to the transaction (`TransactionScope.audit`, also the handler's `ctx.audit`), so these rows use the transaction's connection and commit with the data they describe. After the transaction ends, the bound service writes through the outer database, so post-commit callbacks (nested capability success audits) never touch a closed transaction. The binding (`bindAuditServiceToTransaction`) is internal to the audit module, not part of the package exports. A custom audit service or writer keeps writing outside the transaction, as before.
- **Behaviour change: a rolled-back transaction keeps only its `failure` / `denied` audit records.** They are written again (same ids) through the outer writer after the rollback has released the connection. `success` records written inside a transaction that rolls back are now dropped with the work; before, they were written on another connection and survived as records of work that did not happen. The repository's `<Entity>.tenant_denied` record now carries `outcome: 'denied'` (it was `success`), so it survives the rollback of the transaction that attempted the access.

### Database timeouts

- **Opt-in server-side timeouts for the main pool.** `database.statementTimeoutMs` (`DATABASE_STATEMENT_TIMEOUT_MS`) and `database.idleInTransactionTimeoutMs` (`DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS`) are sent as the `statement_timeout` and `idle_in_transaction_session_timeout` connection parameters of the pool `connectPostgresDatabase` opens (server, worker, operational CLI). `plumbus migrate`, `seed` and `run` connections do not get them, so long DDL is never cut. Whole milliseconds, 1–2147483647; `validateConfig` and the app-config schema refuse other values. Unset (the default) keeps the server's settings.
- **`openDataPlaneConnection({ statementTimeoutMs, idleInTransactionTimeoutMs })`** applies the same limits to a tenant data-plane pool; out-of-range values are refused with a `validation` error naming the field before a socket opens.

### Audit volume

- **`execution.auditSuccessfulQueries`** (`PLUMBUS_AUDIT_SUCCESSFUL_QUERIES`, default `true` = unchanged). Set `false` to stop writing an audit row for each successful `query` capability call. A query that sets `audit: { enabled: true, event }` keeps its success row; failed and denied calls are always recorded; other kinds are unaffected. The key is part of `ExecutionConfig` and the app-config schema.

### Claim indexes

- **Every framework claim query now has an index that matches it.** The flow claim (`claimNext`) ordered `flow_executions` by `created_at` over runnable rows with only low-selectivity single-column indexes to help, so its cost grew with the finished history. New partial indexes: `flow_exec_runnable_idx (created_at) WHERE status IN ('created', 'running', 'waiting')`, `dispatch_outbox_unpublished_idx (created_at) WHERE published_at IS NULL AND spine_acked_at IS NULL AND superseded = false` (the outbox pump), `opaque_dispatch_runnable_idx (created_at) WHERE delivery_state IN ('ready', 'retry-scheduled', 'leased')` (the spine claim), `job_exec_dispatch_pending_idx (dispatch_after) WHERE dispatch_pending = true AND status = 'queued'` (pending job publication), `dispatch_outbox_spine_row_idx (spine_row_id) WHERE spine_acked_at IS NULL` (closing the outbox row behind an acknowledged hint, which scanned the table), and `opaque_dispatch_execution_idx (execution_id, created_at)` (finding an execution's plane by its hint, which scanned the spine).
- **The flow and spine claims write their states as SQL literals.** They were bind parameters, and Postgres proves a query implies a partial index's predicate only from constants: under a generic prepared plan the claim fell back to a sequential scan and a sort. The claimed rows are unchanged.
- The existing indexes stay (`flow_exec_status_idx`, `flow_exec_flow_name_idx`, `flow_exec_tenant_idx` are read by resume-by-event and the scheduler's overlap check; `dispatch_outbox_pending_idx` and `opaque_dispatch_claim_idx` are left for a later release).

### Retention of finished framework rows (opt-in)

- **`frameworkRetention`** on `createWorkerPool`, or `export const frameworkRetention` from `app/server.ts` (`plumbus start` / `worker` / `dev`): `true` or `{ keepDays = 30 (≥ 1), batchSize = 500, maxBatchesPerTable = 20, intervalMs = 3_600_000 }`. Off by default; an invalid value fails the pool's construction with a `validation` error. The flow runner then prunes, a minute after start and every `intervalMs`, on the pool's database, the spine and every listed tenant plane: `completed` / `cancelled` `flow_executions` (not while a `flow_start_intents` row or non-terminal durable state exists for the id), terminal `succeeded` / `cancelled` `execution_state` with its `step_execution`, `wait_state`, `terminal_state` and `dispatch_outbox` rows and its acknowledged spine hints, acknowledged `dispatch_outbox` rows, `side_effect_log`, `flow_schedule_ticks` behind their schedule's `next_run_at`, and spine hints a later revision of the same execution replaced. Each `DELETE` takes at most `batchSize` rows with `FOR UPDATE SKIP LOCKED`, through an index. Never deleted: `failed` executions and their durable state, `flow_dead_letter`, unacknowledged outbox rows, hints that are not acknowledged, the newest hint of a live execution, audit records, event and job tables. A pruned execution is no longer found by `ctx.flows.status`.
- New exports: `pruneFrameworkTables(db, { coreSchema?, spineDb?, ...options })` → `FrameworkRetentionResult`, `pruneSpineDispatchHints(spineDb, options)`, `resolveFrameworkRetentionOptions`, `FRAMEWORK_RETENTION_DEFAULTS`; types `FrameworkRetentionOptions`, `FrameworkRetentionResult`, `PruneFrameworkTablesOptions`. Both functions skip tables a database does not have.
- Retention indexes: `flow_exec_finished_idx (updated_at) WHERE status IN ('completed', 'cancelled')`, `flow_schedule_ticks_created_idx (created_at)`, `execution_state_terminal_idx (updated_at) WHERE terminal = true`, `dispatch_outbox_acked_idx (created_at) WHERE spine_acked_at IS NOT NULL`, `side_effect_log_applied_idx (applied_at)`, `opaque_dispatch_acked_idx (created_at) WHERE delivery_state = 'acknowledged'`.

### Idempotency sweep

- **The `request_idempotency` sweep no longer falls behind.** It deleted at most 1000 expired records per database per hour, so above 1000 keyed requests an hour the table grew without bound. It now deletes in batches through the `expires_at` index until no expired record is left, capped per run at 50 statements or 5 s; a capped run lets the next one start after a minute instead of an hour. It still starts beside a claim and the request never waits for it, and one database never runs two at once. Each statement re-checks the expiry and skips locked rows, so a record a claim renews meanwhile is not deleted (before, a record renewed between the sweep's select and its delete could be deleted).
- `createDatabaseIdempotencyStore({ sweepIntervalMs?, sweep?: { batchSize?, maxBatches?, maxDurationMs? } })`; `sweepExpiredIdempotencyRecords(db, { schemaName?, batchSize?, maxBatches?, maxDurationMs? })` still returns the number deleted, and `{ limit }` alone keeps the former single statement. New type `IdempotencySweepOptions`.

### Database

- **Action:** run `plumbus migrate generate` then `plumbus migrate apply`. The new indexes on `flow_executions`, `flow_schedule_ticks`, `job_executions` and `core_plumbus.*` arrive as `CREATE INDEX IF NOT EXISTS` statements on every database the app migrates. A spine under tenant data planes also needs `migrations/spine/0002_claim_and_retention_indexes.sql` (`opaque_dispatch` is not in app migrations); hosts that provision `core_plumbus` from the shipped journal apply `migrations/durable-tenant/0004_claim_and_retention_indexes.sql`. The statements build without `CONCURRENTLY` and block writes to the table meanwhile: on a large table create the same indexes `CONCURRENTLY` first and the migration then does nothing. `requestIdempotencyDdl` is unchanged. Rolling back core keeps the indexes, which older cores ignore.

### CLI

- **`plumbus create --monorepo` hoists the packages `@plumbus/ui` supplies.** The generated `pnpm-workspace.yaml` lists `next`, `react`, `react-dom`, `@types/react`, `@types/react-dom`, `tailwindcss`, `@tailwindcss/postcss` and `typescript` under `publicHoistPattern` (exported as `UI_PROVIDED_PACKAGES` from the create command), so the frontend resolves the framework's copy without declaring its own.
- **`plumbus ui deps`**, an on-demand check (exit 1 on a finding; `plumbus doctor` shows the same findings as a warning, `ui-dependencies`, and does not fail on them), reports when the app declares a package `@plumbus/ui` supplies, pnpm does not hoist one, or `pnpm-lock.yaml` holds two versions of one. The list comes from the installed `@plumbus/ui` (`plumbus.provides`), falling back to the built-in list for older UI releases.

## 0.9.0-beta.4 — 2026-10-21 — OpenAI prompt-cache key

### AI

- **`cache.key` and `cache.ttl` reach OpenAI.** `AICacheConfig` has two new optional fields: `key` (sent as `prompt_cache_key`) and `ttl` (`'30m' | '12h'`, sent as `prompt_cache_options: { ttl }`, new type `AIPromptCacheTtl`). The OpenAI adapter writes them on Chat Completions (`complete` and `stream`) and on the Responses API. Until now the adapter sent no cache field at all, so requests that share a long prompt prefix (many users of one prompt) could not be grouped onto the same cache (how OpenAI raises hit rates before GPT-5.6, and keeps cache accounting apart from GPT-5.6 on), and the cache lifetime could not be chosen. An empty `key` is not sent; `cache: true`, `false` and objects without the fields send neither, so existing calls produce the same request body. Anthropic and Bedrock ignore both fields: a key never adds or removes a `cache_control` / `cachePoint` mark. The deprecated `prompt_cache_retention` is not sent.
- **`'12h'` is Responses-only.** The adapter picks the OpenAI API per request, so the types cannot refuse `'12h'` on Chat Completions. A request that goes through Chat Completions (every `stream`, and every `complete` without caller tools under reasoning, a Responses continuation or the structured-output tool on GPT-5.6 / GPT-6) does not send a `'12h'` ttl: OpenAI applies its `'30m'` default, the key is still sent, and the adapter logs one `console.warn` per adapter instance. Field names and values: the `openai` SDK 6.49 request types (`prompt_cache_key`, `prompt_cache_options.ttl`) and OpenAI's prompt-caching guide (`'30m'` default, `'12h'` in the Responses API). The SDK types (also in 7.40) and the API reference still list `'30m'` as the only request-level value; `'12h'` follows the guide.
- **Configuration.** `ai.cache` / `aiProviders.cache` in `config/app.config.ts` accept `key` and `ttl` (any other ttl value or field is refused as `Invalid configuration`). `AI_PROMPT_CACHE` still sets sections only. A per-call `cache` replaces the service default as a whole, as before.

### Packages

- Only `@plumbus/core` changes. Every other package stays where beta.3 left it, and no peer range changes. No database change.

## 0.9.0-beta.3 — 2026-10-18 — wake a sleeping flow now

### Flows

- **`ctx.flows.wake(executionId)`** makes an execution that sleeps in a `delay` step due now, so a worker runs its next step at once instead of at the scheduled time. Until now an app that knew the reason for the wait was gone (an administrator granted the access a waiting run checks for) could only wait for the timer: `resume` refuses a timed wait that is not due (`Timed flow wait is not due`), and a new `start` runs as the caller, not as the user the waiting execution belongs to. Only the due time changes: status, current step, input, state, the stored identity and the wait's generation token stay as they are. The step runs under the identity that started the flow. Returns `FlowWakeResult` `{ executionId, woken, reason?, deferred?, status }`. `reason` (`FlowWakeSkipReason`) is `already-due`, `wait-changed`, `not-waiting`, `not-timed-wait`, `retry-backoff` or `finished`; a race is never an error. The write is fenced to the wait that was read (its generation token, as `resume`) and to a wake time still ahead on the database clock (`clock_timestamp()`). Of two wakes, or of a wake and the scheduled wake-up, exactly one changes the row, and the step is claimed and run once.
- **Delays only.** A retry backoff (`wait_kind = 'retry'`) is left as scheduled and answers `retry-backoff`. Waking it would run a failing step again at once, and repeated wakes would spend every remaining `retry.maxAttempts` attempt in seconds and fail the execution, which is what the backoff exists to prevent.
- **Tenant scope.** `wake` looks for the execution only where `start` places one for the caller: its tenant's plane under a data-plane resolver, else the engine's database. It wakes only executions whose `tenantId` is the caller's. Another tenant's execution, an unknown id and a malformed id get the same `notFound` error (`metadata.reason: 'flow-execution-not-found'`). An untenanted caller under spine dispatch is refused with `forbidden` (`untenanted-flow-wake`) unless `untenanted: 'control-plane'`, where it wakes only untenanted executions. `wake` needs no role of its own: the calling capability's `access` policy decides who may wake. Inside a flow step and in a compensation `ctx.flows.wake` is bound to the flow's identity, like `start`. The refusal is thrown only when the call runs at once; inside a capability transaction it is logged after commit (see Transactions).
- **Tenant data planes.** One plane transaction moves the row's `wake_at` together with `execution_state.wake_at`, the current revision's `wait_state.not_before` and its unacknowledged `dispatch_outbox.not_before`. After commit the spine hint's `not_before` moves to now (`ready` and `retry-scheduled` hints only, never a leased one). Every tenant execution under a data-plane resolver is woken this way, as `start` placed it, also when the resolver returns the spine's own connection for the tenant (`createSingleDataPlaneResolver(db)` on the spine's handle). A wake that lands while the worker that entered the wait is still publishing its hint is carried over to that hint by the worker, fenced to the wait it entered (its claim token and the revision it scheduled), so a later wait the execution entered meanwhile keeps its own time. New durable helpers: `advanceExecutionWakeOnDb` (optional `expectedRevision`), `advanceSpineDispatchNotBefore`.
- **Delivery.** An engine with a Redis delayed-wake schedule re-scores the entry at now, and one with a flow-step queue publishes a wake. Both stay hints that database polling recovers.
- **Transactions.** Inside a capability transaction (the default for actions and event handlers) the wake runs after commit and the call answers `{ woken: false, deferred: true, status: 'pending' }`, never a refusal. A rollback wakes nothing. The outcome after commit is logged through the capability's logger (`flow wake after commit`: `woken`, `reason`, `status`; `flow wake after commit failed`: the refusal's `code` and `reason`), not thrown. The post-commit wake is not stored durably: a process that stops in between leaves the scheduled time.
- **Observability.** An engine with an audit service records `flow.woken.<flowName>` (`executionId`, `flowName`, `actor`, `tenantId`, `step`, `waitKind`, `scheduledFor`) and `flow.wake.denied` for both refusals (`reason`: `flow-execution-not-found` or `untenanted-flow-wake`); no input or state, and a malformed id is recorded and logged as `(malformed)`, never as the caller's string. An engine with a logger logs every outcome. The request-side engine of `createServer` has neither; a deferred wake's outcome is logged through the capability's logger.
- New: `FlowService.wake`, `FlowWakeResult`, `FlowWakeSkipReason`, the engine's `wakeTimedWait(executionId, auth)`. `mockFlows()` records `woken` and accepts scripted `wakes`. **Action:** a hand-written object typed `FlowService` (a test double) must add `wake`; `mockFlows()` and `createTestContext()` already have it.

### Packages

- Only `@plumbus/core` changes. Every other package stays where beta.2 left it, and no peer range changes: no add-on calls `wake`. No database change.

## 0.9.0-beta.2 — 2026-10-16 — the host hears about flows its workers cannot run

### Flows

- **`export const onFlowDefinitionUnavailable` in `app/server.ts`** (`(info: FlowDefinitionUnavailableInfo) => void | Promise<void>`) is called every time a worker releases a claimed flow execution because it lacks that execution's definition (0.9.0-beta.1's version-aware claim), after the worker's own `plumbus_flow_definition_unavailable_total` count. Until now only the metric saw it, so a host could not raise an operator alert: the released row stays runnable and is re-claimed and released again about once a minute, so nothing in the database marks the wait. `info` carries `executionId`, `flowName`, `reason` and `workerId`. Fire-and-forget: a hook that throws or rejects is logged (`onFlowDefinitionUnavailable hook failed`) and never changes the release. Runs in every process that runs workers (`plumbus start` with role `all` or `worker`, `plumbus worker`). New: `WorkerPoolConfig.onFlowDefinitionUnavailable`.

### Packages

- Released with `@plumbus/api` 0.4.0-beta.2, whose core peer is now `>=0.9.0-beta.1 <0.10.0`: api 0.4.0-beta.1 needs core 0.9.0-beta.1 but its peer still admitted core 0.9.0-beta.0.

## 0.9.0-beta.1 — 2026-10-15 — horizontally scaled deployments

Fixes and additions for running several API and worker copies against one database (rolling deploys, scale-in, a second API copy). Database changes: the migration history gets a unique hash (applied by the next `migrate apply`, see below), and there are two new framework tables — `flow_start_intents` (generated with your migrations) and `request_idempotency` (shipped migrations / `requestIdempotencyDdl`, only for the database idempotency store). Install with `@plumbus/api` 0.4.0-beta.1 when you use the partner API.

### Migrations

- **`migrate apply` takes a lock.** `applyMigrations` (and `readPendingMigrations`, `reconcileMigrationHistory`, `rollbackLastMigration`, `applyDataPlaneMigrations`, `plumbus migrate apply|reconcile|rollback`) hold a session advisory lock on the migrated database (`MIGRATION_ADVISORY_LOCK_KEY`) on one reserved connection for the whole run, so a pool of one works and a crashed run releases it with its connection. A second concurrent run waits (the CLI says so on stderr; `MigrationConfig.onLockWait`) and then finds nothing pending. Locks are per database: tenant databases still migrate in parallel.
- **Unique migration history hash.** `drizzle.__drizzle_migrations` gets a unique index on `hash` (`__drizzle_migrations_hash_key`). On an existing table the first run removes duplicate rows an earlier unlocked race left (keeping the oldest row of each hash, so the set of applied migrations does not change) before adding it. Two journal entries with byte-identical SQL are applied and recorded once.

### Configuration

- **`DATABASE_POOL_SIZE` is applied.** `database.poolSize` is now the `max` of the main postgres.js pool (`plumbus start`, `dev`, `worker` and the operational CLI). Unset, it defaults to 10 — the driver default every process actually ran with; the previously declared but never applied defaults (5, or 20 in production) are gone. `validateConfig` refuses a value that is not a whole number of at least 1. Tenant data-plane pools are unchanged (`maxConnections`, default 5).

### Shutdown

- **Graceful shutdown with a configurable deadline.** On `SIGTERM` / `SIGINT`, `plumbus start` and `plumbus worker` now: answer `/ready` with 503 (`reason: 'shutting down'`) at once; after `PLUMBUS_SHUTDOWN_DRAIN_DELAY_MS` (default 0) close HTTP and let in-flight requests finish (open connections are cut at the drain deadline); stop the workers — they claim nothing new and the flow step running now gets the remaining time, after which its execution is released (lease expired, spine hint ready) so another worker continues it at once; run the host's `onShutdown` hook; close queues, then the database; the worker's health server closes last. Everything happens within `PLUMBUS_SHUTDOWN_TIMEOUT_MS` (default 10000, as before); draining stops at the last fifth of it (at most 2 s), which is kept for queues and the database. A phase that misses its deadline makes the process exit with code 1 instead of lingering.
- **`export const onShutdown` in `app/server.ts`** (`OnShutdownHook`, `ShutdownContext { signal, deadlineAt, remainingMs() }`) closes host-owned resources such as a tenant router. A throwing hook is logged; one still running at the drain deadline is abandoned.
- New: `PlumbusServer.markShuttingDown()`, `WorkerPool.stop({ deadlineAt })` (`WorkerPoolStopOptions`), `WorkerPool.flowCycleInFlight`, `engine.releaseClaim(executionId, leaseToken?)`, `releaseSpineDispatch()`, `WorkerHealthServer.markShuttingDown()`, and `closeDatabaseConnection(connection, timeoutSeconds?)`. `WorkerPool.stop()` without a deadline keeps the previous behaviour (it does not wait for a running step).

### App boot in every role

- **`export async function onBoot(ctx)` in `app/server.ts`** runs once per process in every runtime role — `plumbus dev`, `plumbus start` with `PLUMBUS_RUNTIME_ROLE` `all`, `api` or `worker`, and `plumbus worker` — after the database connects and before the HTTP server or the worker pool starts. `ctx` (`AppBootContext`) carries `command`, `role`, `servesHttp`, `runsWorkers`, `config`, `db` (the main pool) and `logger`. A throw stops startup (`App boot (onBoot in app/server.ts) failed: …`). Until now a worker-only process (`plumbus worker`, or `plumbus start` with role `worker`) never called `onRoutesRegistered`, so process setup an app did there — a tenant data-plane router, stores, runtime checks, sweeps — was missing from its workers. `onRoutesRegistered` keeps HTTP-only concerns (Fastify hooks, extra routes, request-scoped wiring) and still runs only where HTTP is served, after `onBoot`. `onShutdown` runs in worker processes as in API processes.

### Flows

- **Durable deferred flow start.** A `ctx.flows.start()` inside a capability transaction (which runs after commit) is also written to `flow_start_intents` in that transaction. A process that dies between commit and start no longer loses it: the flow runner starts intents still present 30 s after commit (then with backoff up to 5 min) — on the pool every `flowStartRecoveryIntervalMs` (default 10 s) and on each listed tenant plane in the once-a-minute tenant sweep — under the same execution id. Starting by execution id is now idempotent (`engine.start` returns the existing execution when a start with that id already created it), so the post-commit start and the recovery never create two executions. Rollback writes nothing. A worker without the flow leaves the intent for one that has it; input the flow refuses is logged and dropped. **Action:** run `plumbus migrate generate` and `apply` (the table joins the framework tables, now 21); until then the start stays post-commit only and a warning says so.
- **Version-aware claim.** A worker that claims an execution it cannot run with its own definitions — flow not registered, pinned compiled version missing, pinned version with another digest, or (live definitions only) current step not in its definition — releases it instead of failing it: the lease is cleared and the row stays runnable, the spine hint returns to `ready` without spending an attempt, `definition-unavailable` is logged, `plumbus_flow_definition_unavailable_total{flow,reason}` counts it and `FlowEngineConfig.onDefinitionUnavailable` is called. The releasing worker skips that execution for `definitionUnavailableRetryMs` (default 60 s) so it cannot hot-loop, while a worker that has the definition takes it at once. Nothing is marked failed or dead-lettered by a version mismatch. A pinned compiled definition with a missing step, and an execution without a pin on a compiled-registry worker, still fail. New: `FlowDefinitionUnavailableError`, `FlowDefinitionUnavailableReason`, `FlowDefinitionUnavailableInfo`.

### Fixed

- **A leased spine hint could be reset and its step run by a second worker** (reproduced in `dispatch-hint-race.pg.test.ts`). Every worker process runs a `dispatch_outbox` pump; one that read an outbox row before its owner published the hint upserted it afterwards and reset `delivery_state` and the lease, so another worker claimed the step while the first still ran it, and the tenant-row claim did not check the row's lease. Now the pump claims its rows (`FOR UPDATE SKIP LOCKED` in a plane transaction, `claimUnpublishedOutbox`); `upsertSpineDispatch` never overwrites a `leased`, `acknowledged` or `dead_lettered` hint (only a higher tenant epoch may replace a leased one) and returns the hint it kept; and claiming the tenant `flow_executions` row skips a `running` row whose lease is live, handing the hint back for when that lease would lapse.

### HTTP idempotency

- **Database idempotency store.** `createDatabaseIdempotencyStore({ leaseMs?, defaultTtlMs?, tenantSchema?, spineSchema? })` keeps `Idempotency-Key` records in `request_idempotency` on the database the request's capability writes to (the spine, or `core_plumbus.request_idempotency` on a tenant plane), keyed by sha256 of (operation, tenant or `spine`, principal, key), with a sha256 of the canonical request. Claim: a short committed insert, `in-progress` with a lease (default 60 s). Completion: written inside the capability's business transaction (`executeCapability(capability, ctx, input, { beforeCommit })`), so the business effect and the stored answer commit together; a run whose claim a retry took over rolls back and answers 409. A retry while the claim is live gets 409 with `Retry-After`; after the lease lapses with no completion the request runs again. TTL from the route (default 24 h), swept hourly per database (`sweepExpiredIdempotencyRecords`). Capabilities without a transaction (`transactional: false`, AI or external effects, the outbox kill switch) record the completion after they return: a crash in between re-runs them after the lease. Wire it with `createServer({ idempotencyStore })` or `export const idempotencyStore` in `app/server.ts` (`plumbus dev` / `start`); `@plumbus/api` routes use the same store. Tables: `migrations/spine/0001_request_idempotency.sql`, `migrations/durable-tenant/0003_request_idempotency.sql`, or `requestIdempotencyDdl(schema?)`.
- **Behaviour change:** the same key with a different payload is now answered `422` (was `409`); another principal's key stays `409`. A store answering `in-progress` gets `409` with `Retry-After` (`reason: 'idempotency-in-progress'`).
- `createServer` warns in `production` and `staging` when routes that require idempotency use an in-memory store. New store contract members: `IdempotencyStore.kind`, `completeInTransaction`, the `in-progress` claim result, `{ status: 'new', token }`, and `IdempotencyStoreOptions.database` / `plane` / `claimToken`; `abort(key, options?)`. `executeIdempotently` runs the claim/execute/complete sequence both HTTP surfaces share.

## 0.9.0-beta.0 — 2026-10-14 — core 0.9 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.9 family (core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, other add-ons 0.4.x), published under the branch-named npm dist-tag `plumbus-next`; npm `latest` stays on the 0.8 stabilization family (core 0.8.1). The 0.8 numbers went to that stable family on `main`, so the beta line moved up one minor: this version replaces the 0.8.0-beta.N prereleases, and previous caret ranges and 0.8 peers exclude it. Install the whole family together and follow the [core 0.9 upgrade notes](../../docs/upgrading-core-0.9.md) and the [stabilization guide](../../docs/upgrading-stabilization.md).
- Contains everything in 0.8.0-beta.0 through 0.8.0-beta.10 (entries below), the fix prepared as 0.8.0-beta.11 and never published (folded in below), and the stable changes merged from `main`: core 0.8.0 (PLB-01 to PLB-10: event retry policy and `onEventDeadLetter`, bounded Redis startup without memory fallback, flow claim tokens and fenced wait signals, durable scheduler ticks, dead letters for unrouted events, Redis claim/reclaim/renew with invalid-envelope quarantine, persisted flow retry deadlines with flow dead letters and `plumbus flow dead-letter list|retry`, schedule definitions with core-owned cron parsing and `plumbus flow schedule sync|list`, durable `ctx.jobs.enqueue()` publication from flows, nested config overrides and `config/app.config.*` loading) and core 0.8.1 (the Redis delayed-wake promoter and the scheduler poll catch and log their failures instead of rejecting). Both entries follow below.
- Peers are prerelease-inclusive for the new lines: add-ons peer on core with `>=0.9.0-beta.0 <0.10.0`; core's optional `@plumbus/api` and `@plumbus/ai-bedrock` peers are `>=0.4.0-beta.0 <0.5.0` and its optional `@plumbus/mcp` peer `>=0.8.0-beta.0 <0.9.0`. `cron-parser` moved from an optional peer to a core dependency, and the shared decision contracts dependency is now `@plumbus/ai-decision` `~0.4.0-beta.0`.

### Upgrade required from 0.8.0-beta.N

The stabilization changes reach the beta line with this version. An app coming from a 0.8.0-beta.N install acts on them as a stable 0.8 upgrade does:

- **Vitest 5.0.4 and the Node floor.** Core ships Vitest 5.0.4 and Vite `^7.3.7` as dependencies and requires Node `^22.12.0 || ^24.0.0 || >=26.0.0`; Node 20 and odd-numbered Node 23/25 are unsupported, and `plumbus doctor` reports them. Update developer machines, CI and container images, and app-owned E2E configs as described in the [Vitest migration guide](../../docs/upgrading-vitest.md).
- **Schema migrations before activation.** Generate and apply migrations before starting new processes: flow claim tokens, wait metadata and replay provenance; schedule definitions and ticks; durable pending job publication fields. Drain old flow-mutating API processes, workers and schedulers first; old and new workers must not process the same queues.
- **`plumbus flow schedule sync`.** Startup seeds only the initial schedule set. Preview `plumbus flow schedule sync`, then apply it with `--apply --expected-revision <revision>`; removed schedules are kept as tombstones and operator-disabled ones stay disabled. Inspect with `plumbus flow schedule list --json`.
- **Event delivery defaults.** An event with no matching local consumer is now recorded as `unrouted` and dead-lettered by default. List intentional no-consumer events in `workers.eventDelivery.ignoredEventTypes`, or set `unrouted: 'acknowledge'` for the previous observable behaviour. `workers.eventDelivery.retry` (`maxAttempts` counts total calls) and the `onEventDeadLetter` hook in `app/server.ts` are new.
- **Config file loading.** CLI startup and operational commands now load `config/app.config.ts`, `.js` or `.mjs`, so a file that used to be ignored takes effect. Precedence is defaults, file, environment, explicit options; unknown keys fail validation.
- **Redis selection is final.** Once Redis is selected, a missing driver or a failed connection stops startup instead of falling back to memory; install `redis@^4.7.0` for Redis deployments.
- **Agent wiring v21.** `AGENTS.md` is canonical and `CLAUDE.md` holds a managed `@AGENTS.md` import; the wiring links the deployment guidance and the new `instructions/stabilization.md`. The 0.8.0-beta.N line shipped v19: run `plumbus init --patch --agent all`, then `plumbus doctor`.

### Changed where the stable fixes meet the beta engine

- **Claim tokens fence tenant-plane executions too.** A worker that claims a spine hint now mints a claim token on the tenant row, in database time, exactly as a control-plane claim does; every state write, the heartbeat (spine hint first, then the row) and the runner's finalization are fenced by it. A runner that lost its lease, or whose flow was cancelled, no longer marks the execution failed: only the current token owner finalizes it, and only then is the durable state closed and the spine hint acknowledged.
- **Tenant-placed `engine.start` is atomic.** The execution row, its durable state and its acceptance outbox row are written in one transaction on the tenant plane. Publishing the spine hint afterwards is best-effort: a failure is logged and the start still succeeds, because the dispatcher's outbox pump publishes rows the spine has never seen.
- **Flow retries follow the stable retry policy.** `retry.maxAttempts`, `backoff`, `baseDelayMs` and `maxDelayMs` resolve through the shared policy (default exponential from 1 s, capped at 60 s; legacy `attempts` still counts retries after the first call), and the wake time comes from the database clock. A flow that declared no `backoff` used to retry every second; it now backs off exponentially. Permanent failures are not retried: validation and authorization errors, a flow `budget` that runs out, and an AI budget stop (`budget-exhausted`) fail the execution at once. Each tenant retry still schedules its replacement spine hint with `notBefore`.
- **`plumbus flow dead-letter retry` replays by default.** It creates a new replay execution at the failed step (the stable behaviour) and accepts `--actor <id>` (default `$USER`) and `--in-place`. The replay keeps the source's compiled-definition pin and the dead letter records `replayedBy`. `--in-place` is the beta's reset of the same execution (`retryDeadLetteredFlow`), now refused once the dead letter was replayed (the check, the reset and the attribution commit in one transaction under the dead letter's row lock, the same lock replay takes, so a concurrent replay and in-place retry cannot both run; the reset also refuses an execution that is no longer `failed`), and the reset also clears the claim token and wait kind. For tenant-plane executions, `retryDeadLetteredFlow(planeDb, id, opts, { spineDb })` still republishes the spine hint.
- **Cancel commits first.** `engine.cancel` flips the row to `cancelled` with a guarded update, then aborts the running step and runs compensations against the history as of that flip. A cancel that races a completion now throws `FlowCancelledError` (`already_terminal`) instead of overwriting the finished row; `terminate` is a cancel without compensations, as before.
- **Scheduled flows use the durable tick model on every plane.** Each schedule plane (the pool, or each tenant plane from `dataPlaneResolver` + `listTenantRefs`) records a tick and its execution in one transaction; with `schedulePlanes` only, tenant-plane ticks and executions are written to the pool. Executions are created through the engine, so they get the compiled-definition pin, the budget ledger, the spine acceptance and the `flow.started` audit. `createFlowScheduler`'s `tenantExecutions` defaults to `'schedule-plane'` only when the engine has `spineDispatch` (new `engine.placesTenantExecutions`), and to `'pool'` otherwise, so a plain engine's tenant-plane runs are created where it claims them; polling refuses an explicit `'schedule-plane'` without spine dispatch. `plumbus flow schedule sync` follows the worker's plane precedence (`dataPlaneResolver` before `schedulePlanes`): with tenant planes it reconciles the pool when a flow is scheduled on `spine`, plus each tenant the host lists (the `listTenantRefs` export with `dataPlaneResolver`, `schedulePlanes.listTenantRefs` otherwise), and its changes carry `tenantRef`; with `dataPlaneResolver` exported but no `listTenantRefs` export it fails when any flow is scheduled on `tenants` (the default when `schedule.plane` is unset). One failing scheduled flow no longer blocks the others (it is rolled back alone and logged), and a tenant plane that cannot be read is logged and skipped. `FlowSchedule` accepts `plane` and `catchUpPolicy` next to `timezone`, `firstRun` and `overlap`; `catchUpPolicy: 'catch-up'` records one tick and execution per missed slot (at most `maxCatchUp`, default 3). An invalid cron expression now fails `defineFlow` instead of falling back to hourly runs. **Action for beta hosts:** schedules that existed before this version, and newly scheduled flows on a plane that already has schedules, run only after `plumbus flow schedule sync --apply --expected-revision <revision>`. A host exporting `dataPlaneResolver` without `listTenantRefs` must export `listTenantRefs` first when a flow is scheduled on `tenants`.
- **Event dead letters stay on the tenant plane.** Under a `dataPlaneResolver`, dead letters, including unrouted events that are now quarantined by default, are written to the envelope's tenant plane. A subscription that is inactive or skipped by policy does not make an event unrouted.
- **The worker preflight names every new `flow_executions` column** (`lease_token`, `wait_kind`, `replay_of`, `schedule_id`, `schedule_tick_id`, `definition_version`, `definition_digest`).
- **`config/app.config.*` validation accepts every value the environment loader allows.** `AI_MAX_TOKENS` / `AI_{PROVIDER}_MAX_TOKENS=0` (refuse all), `AI_BEDROCK_PRICING_TTL_MS=0` and `PROMPT_{NAME}_TIMEOUT_MS` no longer fail CLI startup with `Invalid configuration overrides`. It also refuses what the environment loader refuses: `requestTimeout` (in `ai` and `aiProviders.providers.*`) must be a whole number of milliseconds from 1 to 2147483647, and a prompt override's `temperature` must be from 0 to 2 and its `maxTokens` a whole number of at least 1.

### Fixed

- **Tenant flow delays wake at their own time** (prepared as 0.8.0-beta.11, never published). With spine dispatch, an ordinary `delay` step of a tenant-placed flow left the worker's spine hint lease on the sleeping step, so the next step was claimed only once that lease (five minutes) expired. The delay now goes through the durable schedule/outbox path: the prior hint is acknowledged without handing its lease to the sleeping step, and the next hint is published with the persisted wake time (`notBefore`), so any worker claims the step when it is due. A lost guarded tenant checkpoint fails with `LeaseLostError` before any delayed notification is sent, and a delay as the last step still wakes to completion. The original auth snapshot is kept; no schema or public API change.

### From main (stable 0.8.3)

- **`@plumbus/core/sdk`**, a runtime-only entry sharing implementations with the root; the root re-exports it plus CLI/governance tooling. Unlike main, `createExecutionContext` is not on `/sdk` (it stays on `@plumbus/core/runtime`).
- **Typed `findManyFields(query, fields, options)`** field projection in SQL and in-memory repositories; optional on `Repository` (like `updateWhere`), so custom repositories still type-check. See [data layer](../../docs/sdk-reference/data-layer.md#findmany).
- **Voice worker footprint:** `voice build` and `voice worker --compiled` (compiled JS config imported natively only in that mode; tsx everywhere else), opt-in `app/voice/runtime.ts` resources and `voiceRuntime.resources.securityEntities`, a dispatch-only parent with a small CLI parser, and `@plumbus/voice/session` when the installed voice has it (the voice root otherwise). See [worker footprint](../../docs/voice/worker-footprint.md).
- Fastify, SAML/XML and cron parsing load only when used; MCP and voice share the resource-context construction and close acquired connections if it fails.
- `gpt-rosalind-research` and `gpt-rosalind-discovery` gain their $0.50 cached-input rate (checked 2026-11-02). Vitest 5.0.5 and GPT-6.1 Terra were already on this line.

## 0.8.10 — 2026-12-13

### Security

- **Idempotency payload hash is injective (version 2).** `hashIdempotencyPayload` / `canonicalIdempotencyJson` now use a type-tagged encoding, so inputs JSON used to merge no longer share a hash: `{ a: undefined }` vs `{}`, `[undefined]` vs `[null]` vs a hole, a function or symbol vs `undefined`, and different top-level values that all became `"undefined"`. `-0` hashes as `0`. Binary data (`ArrayBuffer`, `SharedArrayBuffer`, typed arrays, `Buffer`, `DataView`) hashes as its view type plus bytes, `URL` as its `href`, `RegExp` as source and flags, a class instance with a callable `toJSON()` as its constructor name plus its `toJSON()` value (nested at most 1,024 deep), a boxed primitive as its type plus value, and any other class instance (`Blob`, `File`, custom classes) as its constructor name plus own enumerable properties, each tagged so it never matches a plain value or another class. Every input accepted before is still accepted; private fields and internal slots of class instances are still not hashed (documented residual). Only inputs earlier releases could not hash either (apart from finite `toJSON()` chains of 1,024 or more levels) — circular references (including a `toJSON()` returning itself), a throwing `toJSON()`, an endless `toJSON()` chain — fail, now with the new `IdempotencyPayloadError` (`validation`, 400; reasons `circular`, `unsupported_type`, `too_deep`) instead of a plain `validation` error. Hashes remain exactly 64 lowercase hex characters with no prefix (SHA-256 of the domain tag `plumbus.idempotency.payload.v2`, a NUL byte and the new encoding), so custom `IdempotencyStore`s with a `char(64)` / `varchar(64)` payload-hash column keep working; `IDEMPOTENCY_PAYLOAD_HASH_VERSION` (`'v2'`) names the scheme and is not part of the hash. The domain separation makes a version 2 hash never equal a version 1 hash (short of a SHA-256 collision). **Upgrade-safe:** a key claimed or completed before the upgrade (bare-hex version 1 hash) still replays, waits or is taken over: on a payload conflict `executeIdempotent` claims again with the input's version 1 hash, which can only match a version 1 row (residual: inputs version 1 merged still match those pre-upgrade rows until they expire). For rolling upgrades, `PLUMBUS_IDEMPOTENCY_HASH_VERSION=v1` makes upgraded instances write version 1 hashes (still reading both) until no 0.8.9-or-earlier instance remains; without it, a retry crossing from an upgraded to an old instance during the rollout gets `idempotency_conflict` (never a second run). `legacyIdempotencyPayloadHash` is exported from `@plumbus/core/sdk` for apps that stored their own version 1 hashes. See `docs/core-concepts/idempotency.md#payload-hash`.
- **Streaming routes:** a stream handler (or its iterator factory) that throws synchronously now produces the sanitized SSE error event, listener teardown and an ended response instead of escaping after the `200` headers.
- **Worker shutdown fences abandoned flow steps.** When `stop()` passes `flowStopTimeoutMs`, steps still running are aborted with the new `FlowStepAbandonedError` (a `LeaseLostError`) and their lease tokens are fenced: a late result is never committed, the lease is neither extended nor released as completed, no `flow.*` audit rows are written, and a queue-delivered wake is not acknowledged. The lease expires and another worker re-runs the step. `stop()` waits a bounded grace for cooperative steps and bounds queue close. New engine methods `abandonActiveSteps()` / `resumeClaims()`. At the start of `stop()` the engine is paused (`pauseClaims()`) and executions claimed but never started — the rest of a claimed batch, the next step of a drain, a claim that returned as shutdown began — are released at once (`releaseUnstartedClaims()`; lease owner/token cleared and expired now, wake re-published) instead of staying leased for a full lease period.
- **Worker shutdown fences abandoned event and job deliveries.** Consumers receive a per-delivery `signal` (`handler(envelope, { signal })`, `ctx.signal` for capability-backed event handlers and jobs; new `EventDeliveryControl` type). On durable queues (Redis; `queuesDurable: true`), deliveries still running at `flowStopTimeoutMs` are aborted with the new `DeliveryAbandonedError` (a `LeaseLostError`) and settle at once unacknowledged, so a durable queue redelivers them; the late outcome is discarded (no processed mark, retry, dead letter, delivery audit, job result, `onMcpJobComplete` or `onCapabilityError`). A job abandoned between claim and execution goes back to `queued`. Job results from a delivery are fenced by its claim (`started_at`), so a reclaimed job's stale holder cannot overwrite the new owner's outcome (`JobService.claimForExecution` / `releaseClaim`, optional fence on `markCompleted` / `markFailed`). A transactional capability (default outbox) whose flow step or delivery is abandoned while it runs rolls back instead of committing. The event worker exposes `abandonActive()` / `inFlight()`; On durable queues `stop()` now stops the dispatcher and delivery intake before waiting. The in-memory queue (and a custom queue not marked `queuesDurable`) never redelivers, so its deliveries are never abandoned: as before, delivery workers keep running while flow steps finish and `stop()` waits for every in-flight delivery before closing the queue. A stale holder whose fenced job result is not recorded fires no `onMcpJobComplete` or delivery metric and acknowledges its delivery. `JobService.markCompleted` / `markFailed` keep their `Promise<void>` signature (an optional `JobClaimFence` third argument limits the write to the delivery's claim); the new `recordCompleted` / `recordFailed` take the same arguments and resolve `true`/`false` (recorded or not).
- **SAML requires a bearer `SubjectConfirmation`.** Assertions are accepted only when a `SubjectConfirmation` with `Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"` has valid `SubjectConfirmationData`; missing, holder-of-key, sender-vouches and other methods are ignored. Every bearer confirmation must have exactly one `SubjectConfirmationData` (otherwise the assertion is rejected), and the issuer, conditions/audience, subject confirmations, `NameID` and attributes are read only from the direct children of the signed assertion element, so a `Subject` or attribute nested in `Advice`, a wrapper or another assertion is never used.
- **`plumbus mcp serve --http` hardening flags.** `--allowed-host`, `--allowed-origin` and `--max-sessions-per-principal` (or `PLUMBUS_MCP_ALLOWED_HOSTS`, `PLUMBUS_MCP_ALLOWED_ORIGINS`, `PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL`) are forwarded to `@plumbus/mcp`'s DNS-rebinding guard and fair-share session eviction (all optional; without them the server behaves as before except for refusing browser DNS-rebinding requests over loopback). Invalid or set-but-empty values stop startup; giving them to an `@plumbus/mcp` without the guard fails startup with an upgrade hint.

### Dependencies

- `tsx` raised to `^4.23.16` (esbuild `~0.28`), resolving GHSA-g7r4-m6w7-qqqr (esbuild `<0.28.1`, Windows dev-server file read) on the `tsx` path.

## 0.8.9 — 2026-12-11

Performance, memory-safety, and database throughput release. No required database migration and no breaking changes; peer ranges are unchanged.

### Added

- **Opt-in PostgreSQL pool forwarding (`database.poolEnforce`).** `postgresConnectionOptions()` forwards `poolSize` as `max` (plus optional `poolIdleTimeoutSec` and `poolConnectTimeoutSec`) only when `database.poolEnforce: true` (`DATABASE_POOL_ENFORCE=true`) is set, preserving postgres.js defaults for existing deployments (even when `DATABASE_POOL_SIZE` is already present in env). Works through both `loadConfig()` and `loadAppConfig()`.
- **Memory & GC regression test helpers in `@plumbus/core/testing`.** Exported `forceGc`, `assertGarbageCollected`, and `assertBoundedHeapGrowth`, wired to an opt-in `pnpm test:memory` harness.
- **Optional additive secondary indexes** on `job_executions`, `event_outbox`, `flow_executions`, `audit_records`, and `plumbus_idempotency_key`. Safe to run without migrating first; the next `plumbus migrate generate` emits non-unique `CREATE INDEX` statements (consider applying `CONCURRENTLY` on large tables).
- **Optional streaming RAG ingest (`insertPerBatch`).** `createRAGPipeline` continues to batch embedding requests and inserts atomically by default, with `insertPerBatch: true` available to stream vector writes per batch.
- **Opt-in SSE disconnect cancellation (`abortOnDisconnect`) & backpressure.** Pass `abortOnDisconnect: true` to `registerStreamingRoute()` or `RouteGeneratorConfig` to set `ctx.signal` and close the upstream async iterator when an SSE client disconnects (defaults to `false` so existing streaming handlers keep running to completion while skipping writes to closed sockets). SSE writes also await socket `drain` (bounded by `close`/`error`) to prevent unbounded memory growth on slow clients.
- **Opt-in batched PostgreSQL audit writer (`createBatchedAuditWriter`).** Buffers `AuditWriter.write()` calls into multi-row `INSERT`s flushed on size threshold, timer interval, or shutdown (`flush()`/`close()`), while keeping synchronous `createDatabaseAuditWriter()` as the default.
- **CI & E2E ergonomic improvements.** Added opt-in `plumbus e2e --prod` (runs `next start` against a prebuilt `.next` bundle in CI instead of `next dev`), opt-in `plumbus create --ci` (scaffolds `.github/workflows/ci.yml`), refreshed `plumbus create` templates to 0.8.x dependency policy (no direct `vitest`/`zod`, `plumbus test`, Biome 2.x), and updated `instructions/deployment.md` with Node 24 BuildKit cache mounts, pinned pnpm, Chromium-only Playwright caching, and a starter GitHub Actions CI recipe.

### Fixed

- **Bounded in-memory trackers & queues.** Replaced unbounded arrays in `CostTracker` (with O(1) daily accumulators), `AIExplainabilityTracker`, `ExplanationTracker`, and `createTracer`; added `maxSeriesPerMetric` cap in `createMetricsRegistry`; switched `createInMemoryQueue` pending tracking to a `Set`; released flow claims on terminal/error exits; eliminated unhandled timer rejections and unref'd background timers in Postgres idempotency and queue factories.
- **Database, queue, and worker throughput.** Batched `sweepExpiredIdempotencyKeys` deletes (`LIMIT 1000`), eliminated N+1 writes in `publishPendingJobs` and `sweepFailedFlows`, wrapped multi-chunk `Repository.createMany()` inserts in a transaction, added DB-claim re-entrancy guards and bounded shutdown waits for in-flight flow cycles in worker bootstrap, added Redis queue multi-message drain and O(N) Lua reclaim, and made event-worker / AI retry backoffs abortable.
- **Hot-path CPU and allocation reductions.** Single-pass cycle-safe `maskSensitiveValues()` without double log masking, lazy per-entity repository getters with precomputed field metadata in `EntityRegistry.createDataService()`, shared response JSON schema cache, hoisted `auditOutcomeSchema` in `createAuditService()`, hoisted per-route metadata and deduplicated correlation ID resolution in `route-generator.ts`, bounded-concurrency deterministic parallel resource discovery in `discover.ts`, gated token estimation when no token limit is configured, validated field-classification cache in `checkPromptSecurity()`, `WeakMap` caches for JSON schema and OIDC keys, bounded prefix expiry pruning in in-memory idempotency store, and cached SAML XML loader.
- **SSE teardown, chunking guard, & `plumbus verify --json`.** Cancelled unread provider response streams on abort/early exit, rejected `maxChunkSize <= 0` in `chunkDocument()` with `DataValidationError`, and fixed `plumbus verify --json` to report real `highCount`/`warningCount`/`infoCount` values and exit `1` when high-severity signals are found.

### Upgrade

1. Update `@plumbus/core` to `0.8.9`. No migration is required.
2. Optional: run `plumbus migrate generate` if you want the new non-unique secondary indexes on framework tables.

## 0.8.8 — 2026-12-08

Safe retries on every transport, plus the core pieces behind permission-aware MCP discovery, OAuth-protected MCP servers and MCP tool customization. No required database migration and no breaking changes; everything new is opt-in. `@plumbus/mcp` 0.7.2 and `@plumbus/api` 0.3.2 require this release.

### Added

- **Idempotency in core** ([guide](../../docs/core-concepts/idempotency.md)). Capabilities can declare `idempotency: { mode: 'required' | 'optional', ttl? }`. `executeIdempotent(capability, ctx, input, { key, store })` replays a stored result when the same key is retried, makes concurrent calls with the same key share one execution, and returns `idempotency_conflict` (HTTP 409) when the key is reused with different input. Keys are scoped to the canonical capability name, user and tenant. Replays are audited with `idempotentReplay: true` and the original correlation ID. An anonymous caller's key is refused (`unauthorized`) only when the policy is `required`; otherwise it is ignored and the call runs normally, on every transport. This is not exactly-once: a crash after the handler's work commits but before the result is saved lets a retry rerun the handler once the lease expires, so handlers with external effects should also pass their own idempotency key downstream (for example Stripe's).
- **Durable store.** `createPostgresIdempotencyStore(db)` with leases, heartbeats, a result size cap (256 KiB by default) and `sweepExpiredIdempotencyKeys(db)`. Its table comes from the exported `idempotencyEntity`, which you register yourself; apps that don't register it get no new table or drift warning. Export `idempotencyStore` (a store or a `(db) => store` factory) from `app/server.ts` to use it in `plumbus dev`, `start` and `mcp serve`. Give the store its own small pool (`drizzle(postgres(url, { max: 2 }))`): a keyed nested call that runs outside its parent's transaction needs a second connection while the parent holds one.
  - Every claim, complete and abort query on the store's database is bounded by `acquireTimeoutMs` (default 10 s, `DEFAULT_IDEMPOTENCY_ACQUIRE_TIMEOUT_MS`). A query that has not settled fails the call with a retryable `IdempotencyInProgressError` (`reason: 'idempotency_store_unavailable'`) instead of hanging; a claim insert that lands afterwards leaves an unheld in-flight row that expires with its lease. Releasing a claim after a failed call is best effort: a failed release is logged and the caller gets the call's own failure.
  - A keyed nested call that shares its parent's transaction writes its claim through that transaction (new optional claim option `transaction`, type `IdempotencyClaimOptions`; the in-memory store ignores it), so on a pool of one connection it no longer waits forever for a second one. The claim commits or rolls back with the parent; on rollback the store is told with the new abort option `transactionRolledBack` and only clears its bookkeeping. The result is still stored after commit, on the store's own database.
  - Results are stored with a tagged codec (`encodeIdempotencyResult` / `decodeIdempotencyResult`), so a replay has the original's types: `Date`, `bigint`, `Map`, `Set`, non-finite numbers and `undefined` no longer come back as strings, `null` or a failed write. A result that cannot be encoded (a circular reference) is not stored: a warning is logged and the claim released, so a retry runs again. The lease heartbeat now stops only after the result is written or the claim released.
- **Store keys are JSON arrays.** `buildIdempotencyStoreKey` returns `["<capability>","<tenantId>","<userId>","<key>"]` (a missing tenant or user is `null`) instead of joining the parts with unescaped `:`, so user `acct` with key `east:order42` and user `acct:east` with key `order42` no longer share a key. `idempotencyStoreKeyCapability(storeKey)` reads the capability back; the Postgres store fills its `capability` column from it.
- **`executeIdempotent` option `hashInput`.** The payload hash is computed from one parse of `hashInput` when given, while the capability still runs with `input`. Transports that parse before calling (`@plumbus/api`) pass the input they received, so a key retried on another transport hashes the same value even when the schema transforms it.
- **`ctx.capabilities.invoke(name, input, { idempotencyKey })`** for in-process callers. When the nested capability shares the parent's transaction, its result is stored only after the parent commits and released if the parent rolls back; the same key used again inside that transaction replays the pending result (or returns `idempotency_conflict` for a different input) without waiting on the store's open claim. A nested capability that runs outside the parent's transaction (it declares `effects.external` or `effects.ai`, or is not an action/event handler) has its result stored as soon as it succeeds, so a parent rollback never lets a retry repeat its external effects.
- **Payload hashing** (`hashIdempotencyPayload`, `canonicalIdempotencyJson`) tags values JSON cannot represent, so they count and never collide with plain strings: `Date` → `{ "$date": iso }` (`null` when invalid), `bigint` → `{ "$bigint": "123" }`, `Map`/`Set` → sorted tagged entries, non-finite numbers → `{ "$number": … }`; plain-object keys starting with `$` are escaped; other class instances use `toJSON()`. An input that cannot be hashed (a circular reference) makes `executeIdempotent` return a `validation` failure instead of throwing.
- **Store claims carry a lease token.** `IdempotencyClaimResult` `new` has an optional `leaseToken`; `complete(key, result, { leaseToken })` and the new `abort(key, { leaseToken })` option (`IdempotencyAbortOptions`) act only on that claim. Both built-in stores issue tokens and `executeIdempotent` passes them back; custom stores and calls without a token keep working. The Postgres store makes `complete`/`abort` conditional on the row's `lease_token` (the entity column is `leaseToken`), so a holder whose expired claim was taken over, in another process or the same one, can no longer release or overwrite the new owner's claim; a stale `complete` is a logged no-op. An expired in-flight claim is taken over only by the same principal with the same input; a mismatch is a `conflict`. A Postgres waiter re-checks principal and payload hash on every row it reads, so it never replays the result of a different input that took the key over while it waited (it gets `idempotency_conflict`).
- **MCP helpers in `@plumbus/core/mcp`:** `isMcpEligible`; `buildMcpManifest(registry, { auth, isToolAvailable })` filtering (output without options is unchanged); public tool names, titles and annotations via `mcp.name`, `mcp.title` and `mcp.annotations`, validated for format and uniqueness; field-level validation issues for tool errors.
- **Auth adapters declare audience checks.** `AuthAdapter.verifiesAudience` is set by `createJwtAdapter` and the OIDC adapter when an audience is configured. `JwtAdapterConfig.audience` also accepts an array.
- New errors: `IdempotencyConflictError`, `IdempotencyAbortedError`, `IdempotencyInProgressError`, `IdempotencyConfigError`, `McpToolNameConflictError`; new error code `idempotency_conflict`.

### Upgrade

1. Update `@plumbus/core` to `0.8.8`, together with `@plumbus/mcp` 0.7.2 and `@plumbus/api` 0.3.2 if you use them. `plumbus mcp serve --stdio` keeps working with `@plumbus/mcp` 0.7.0–0.7.1 (it falls back to building the server itself); per-caller instructions need 0.7.2.
2. Optional: to keep retries safe across restarts and instances, register `idempotencyEntity`, run `plumbus migrate`, export a Postgres store from `app/server.ts`, and schedule `sweepExpiredIdempotencyKeys`.

## 0.8.7 — 2026-11-18

## 0.8.3 — 2026-11-02

- **Vitest 5.0.5** (was 5.0.4), the bundled test runner behind `plumbus test`. Bug fixes only, including GHSA-p458-7748-mcp3 (the Vitest browser and UI servers misapplied `server.fs.deny` and could serve `.env` files, private keys and the API token file). It also makes `npm install` work again with npm 10: npm 10 crashes resolving vitest 5.0.4's peer dependencies (`Cannot read properties of null (reading 'edgesOut')`), which affected every core 0.8.x install with npm 10.
- **GPT-6.1 Terra is priced.** `gpt-6.1-terra` costs $1 input, $0.05 cached input, $1.25 cache writes and $5 output per MTok, with the 2× / 1.5× premium above 272K input tokens. It accepts reasoning `none` to `max` and, like the other GPT-6 models, sends tool calls through the Responses API. Also new in the catalog: `gpt-6-rosalind` ($15 / $1.50 / $75, long-context premium), `gpt-rosalind-research` and `gpt-rosalind-discovery` ($5 / $0.50 / $25). Source: [OpenAI pricing](https://developers.openai.com/api/docs/pricing), checked 2026-11-02.

- Add typed `findManyFields(query, fields, options)` field projection in SQL and in-memory test repositories. It is optional on the `Repository` interface (like `updateWhere`), so custom repositories and mocks written for 0.8.2 still type-check; the framework's repositories always provide it (call it as `findManyFields!(…)`); `findMany` keeps its non-generic signature. Preserve tenant/soft-delete filters and selected-field decryption, reject invalid database columns, and avoid loading unneeded large text/JSON fields. See [data layer](../../docs/sdk-reference/data-layer.md#findmany).

- Allow `voiceRuntime.resources.securityEntities` to supplement AI classifications and log masking without registering data repositories. Registered entities always remain in the classification set.

- Add `@plumbus/core/sdk`, a runtime-only entry that shares implementations with the full root. `voice worker` uses a small CLI parser and no longer constructs the application context in the dispatch parent.
- Add `voice build` and `voice worker --compiled` for statically compiled scoped apps; in that compiled mode the JS config is imported directly, without TypeScript loaders. Everywhere else `config/app.config.js` / `.mjs` still loads through tsx as in 0.8.2.
- `plumbus voice worker` uses `@plumbus/voice/session` when the installed voice has it (0.6.1+) and the `@plumbus/voice` root otherwise, so core 0.8.3 still runs the voice worker with voice 0.6.0. See [worker footprint](../../docs/voice/worker-footprint.md).

- Add opt-in `app/voice/runtime.ts` resources and AI hooks for `--room` mode and the default LiveKit child bootstrap; skip full discovery, server extensions, MCP auth and queue connections in scoped mode while preserving governed context wiring. See [worker footprint](../../docs/voice/worker-footprint.md).
- Load Fastify, SAML/XML dependencies and cron parsing only when used, preserving synchronous public APIs.
- Share resource context construction with MCP, forward configured decision providers/definitions, and close acquired connections if context initialization fails.

## 0.8.2 — 2026-10-20

- Pin the test and publish workflows to Ubuntu 24.04 so their PostgreSQL 16 prerequisites remain installable after `ubuntu-latest` moves to Ubuntu 26.04.

- Fix a Redis lease-renewal regression that could hammer Redis with ~1,000 renew calls per second per in-flight delivery. Plumbus 0.8 renewed each active lease on a timer of `visibilityTimeoutSec / 3`; with a very large visibility timeout (for example the 10-year "never reclaim" value used to keep extra pollers in multi-worker deployments from stealing stale messages), the interval exceeded Node's ~24.8-day timer maximum, so `setInterval` overflowed (`TimeoutOverflowWarning`) and silently fired every 1 ms. The renewal interval is now clamped to 2^31 − 1 ms: ordinary timeouts keep renewing every `visibilityTimeoutSec / 3`, and decade-long timeouts renew at most once per ~24.8 days. 0.7.9 only compared this value and was unaffected.

## 0.8.1 — 2026-10-13

- The Redis delayed-wake promoter no longer crashes with an unhandled promise rejection on every tick while Redis is unreachable. Its timer started each tick with `void promoteOnce()`, so a failed command (`ECONNREFUSED`) became an unhandled rejection until Redis came back. Each tick now catches the error, logs one warning (`Delayed flow wake promotion failed; retrying next tick`, with the error message), and tries again on the next tick. (#80)
- A failed flow scheduler poll now logs why: `Scheduler poll failed; durable ticks remain recoverable` carries the error message. (#80)

## 0.8.0 — Stabilization compatibility family

- Install Redis and PostgreSQL 16 explicitly in PR-test and publish CI before running real-server integration tests; document the matching local prerequisites. Fixes `spawn redis-server ENOENT` on runners without Redis preinstalled.

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+. Core owns the required Vite dependency (`^7.3.7`); update worker settings and existing E2E configs as described in the [Vitest migration guide](../../docs/upgrading-vitest.md). `plumbus doctor` checks the new Node floor. Generated E2E configs explicitly exclude config files from test discovery; a real Vitest discovery regression covers this.

**Agent wiring v21:** make `AGENTS.md` canonical and generate a managed `@AGENTS.md` import in `CLAUDE.md`. Claude-only setup creates both files; inline recipes live in `AGENTS.md`. Patch v20 clones with `plumbus init --patch --agent all`, preserving app-owned notes. Doctor checks imported targets and cycles; generators preserve symlinks rather than writing through them.

**Upgrade required:** migrate the database and drain old flow-mutating API processes, workers, and schedulers before activating this version. Install the coordinated package family and follow the [application upgrade checklist](./instructions/stabilization.md) and [full migration guide](../../docs/upgrading-stabilization.md). Old and new workers must not process the same queues concurrently.

- **PLB-01 — event delivery:** expose worker retry policy and the `onEventDeadLetter` hook, report polling failures, and persist dead letters before terminal audit/notification. `onCapabilityError` remains per failed capability attempt.
- **PLB-02 — Redis startup:** distinguish missing driver from connection/authentication failures; bound startup, operations, and shutdown. Once Redis is selected, failures do not select memory. Deliberate development/memory modes remain available.
- **PLB-03 — flow ownership:** fence state transitions with unique claim tokens, active status, and lease expiry. Cancellation invalidates the claim; stale runners cannot finalize another worker's execution. External effects remain at-least-once.
- **PLB-04 — scheduler races:** create a durable unique tick, flow execution, and next-run update in one transaction; recover processing through database polling if queue notification fails.
- **PLB-05 — unhandled events:** default unmatched events to persisted dead letters. Configure intentional omissions with `ignoredEventTypes` or explicit `unrouted: 'acknowledge'`. Document competing consumers and queue namespace requirements.
- **PLB-06 — Redis recovery:** atomically claim/reclaim/renew deliveries, renew active work, quarantine invalid envelopes, and retain recoverable work when acknowledgement or transfer fails.
- **PLB-07 — flow retries:** persist retry deadlines and reset the budget after successful step advancement. `maxAttempts` counts total calls; legacy flow `attempts` still counts retries and legacy event `maxRetries` still counts total calls. Add automatic flow dead letters and replay into a new execution at the failed step.
- **PLB-08 — schedule definitions:** provide strict core-owned cron parsing, timezone/first-run/overlap options, and revision-checked `plumbus flow schedule sync`. Startup seeds only the initial schedule set; later changes require explicit reconciliation and retain disabled/tombstoned records.
- **PLB-09 — flow job dispatch:** wire `ctx.jobs.enqueue()` with restored caller identity and persist dispatch intent inside built-in transactions. Recover committed publication failures without losing accepted jobs. Synchronous job steps remain unsupported.
- **PLB-10 — configuration:** validate and merge nested overrides; load `config/app.config.ts`, `.js`, or `.mjs` across CLI startup and operational commands. Precedence is defaults, file, environment, explicit options; CLI-forced environment wins. Previously ignored files now take effect.
- **Agent instructions:** wiring v21 links deployment and stabilization guidance in all four agent formats; `--inline` embeds core instructions. Update consumer recipes, compatibility ranges, and migration guidance while preserving framework-first application development.

## 0.8.0-beta.10 — 2026-10-12

Carries core 0.7.7–0.7.9 and subsequent main fixes into the beta family, alongside the request-timeout, strict-output and budget fixes below.

### Added

- Anthropic/Bedrock prompt caching, OpenAI Decisions integration with shared contracts `~0.3.0-beta.1`, payments CLI and collection discovery, `field.bigint()`, authentication runtime discovery, and agent wiring v19.
- Capability error hooks now cover HTTP, flow, job and event execution while retaining the beta data-plane routing.

### Updated

- Merge the latest model compatibility/pricing, per-attempt validation accounting and e2e server-output draining fixes. Publish this family under `plumbus-next` using repository tag `v0.8.0-beta.10`; stable `latest` remains unchanged.

### Fixed

- **Node 24 publication tests preserve native fetch dispatcher globals.** The timeout fixtures instrument the selected dispatcher and restore both original property descriptors, including Node's non-configurable globals, on success and failure. Coverage includes legacy-slot fallback and streaming dispatch. This fixes the beta publication test gate without changing provider runtime behavior.
- **One failed AI call no longer locks a dollar budget for the rest of the day.** With a daily or per-tenant cost limit (e.g. `AI_OPENAI_DAILY_COST_LIMIT`), a call that failed without usage was recorded at unknown cost, and every later call that day was refused with `AI budget exceeded: Cost data unavailable for prior requests — daily budget cannot be enforced.` — even when the call never left the machine (`Connect Timeout Error … fetch failed`), and each refused retry added another unknown row. Failed calls are now charged by what they can have cost. A call that never reached the provider (DNS failure, refused or timed-out connect, TLS handshake failure, a signal aborted before the call, a budget refusal of a retry) or that the provider turned away with a 4xx other than 408/424 is recorded at `cost: 0`, for `streamGenerate` too: the built-in OpenAI and Anthropic adapters now attach the caught error to their stream `error` event as `ProviderStreamEvent.cause`. A call whose usage never came back (connection dropped after sending, read timeout, 5xx, 408/424) or whose stream was cut off before its `done` event keeps `cost: null` and gets a new `AICostRecord.estimatedCost`: its input estimate plus its `maxTokens` (4,096 when unset) at the model's catalog price, never less than what a cut-off stream had already reported, plus the known cost of answered attempts; budgets count it and refuse only once the day's total reaches the limit. Answered validation attempts are no longer dropped from the failure row when a later attempt fails in transit. Where cost cannot be estimated at all (a model with no price answered without a cost), the refusal is scoped to that model: later calls to that same provider and model are refused, other models keep working, and checks that cannot name a model (`checkProviderCostBudget`, decisions, governed calls) stay fail-closed. `CostTracker.checkBudget()` accepts optional `provider` and `model` for that scoping.
- **OpenAI strict structured outputs accept `z.string().url()` fields.** OpenAI strict mode supports only the string formats `date-time`, `time`, `date`, `duration`, `email`, `hostname`, `ipv4`, `ipv6` and `uuid`, and answered a prompt whose output had a `z.string().url()` field with HTTP 400 `Invalid schema for response_format 'response': In context=('properties', 'link'), 'uri' is not a valid format.` Every OpenAI strict path (Chat Completions `response_format`, streaming included; the `structuredOutputTransport: 'tool'` function on Chat Completions and Responses; Responses `text.format`) now leaves an unsupported format out of the sent schema and names it in the property's description (`Expected string format: uri.`). The prompt's Zod schema still validates the answer, so a value that is not a URL still fails validation and is retried. Anthropic and Bedrock still receive the format. Caller tools are not strict (on the Responses API they now say so with `strict: false`, see below), so OpenAI does not reject their formats.
- **OpenAI strict structured outputs accept an output whose root is not an object: `classify()`, and array, union or enum outputs.** OpenAI strict mode requires an object at the root of the schema ("Root objects must not be anyOf and must be an object"), so with `enableStrictStructuredOutputs` every `classify()` call (its schema is an array of labels), an `extract()` schema that is a `z.array(...)`, and a prompt `output` that is an array, a union or discriminated union, an enum, a number or a nullable object sent a schema OpenAI refuses. Every OpenAI strict path (Chat Completions `response_format`, streaming included; the `structuredOutputTransport: 'tool'` function on Chat Completions and Responses; Responses `text.format`) now sends such a schema as the single required property `value` of an object, and the adapter takes the answer back out of `{"value": …}` before the AI service validates it, so callers get the same data as before: `ProviderResponse.content`, `streamGenerate` `delta` events and the `partialText` of an `AIIncompleteOutputError` for an answer cut off at `maxTokens` carry the bare answer (a stream holds back only the opening `{"value":`). Object roots are sent as before.
- **OpenAI strict structured outputs accept intersections and strings with several patterns (`allOf`).** OpenAI strict mode does not support `allOf`, which the schema converter produces for `a.and(b)` / `z.intersection(...)` and for a string with more than one pattern (`.regex(a).regex(b)`, `.startsWith(a).endsWith(b)`, `z.string().cidr()`). Every OpenAI strict path now merges the members into one schema: an intersection of objects becomes one object with both sides' properties and `required` keys (a property both declare gets the merge of its two schemas), types and enums are intersected, a union inside another is spread into both, and an object intersected with a union (`z.object({...}).and(z.discriminatedUnion(...))`) goes into each branch, so every branch lists all the properties it allows (as does the `type` of `z.string().ip()`, next to its `ipv4`/`ipv6` branches); the nulls of such an output's optional properties are dropped again before Zod validates it. What one schema cannot say goes into the description: the patterns of a string with several (`Must match pattern: ….`) and the second of two different patterns or formats a shared property has. The Zod schema still validates the original, so an answer that breaks a dropped pattern still fails validation and is retried. (Intersections of objects and `z.string().cidr()` are now rewritten for every provider by the converter itself, see below.)
- **Intersections of objects (`a.and(b)`) are sent as one object to every provider.** The schema converter (`zodToProviderJsonSchema`, the schema Anthropic and `@plumbus/ai-bedrock` `structuredOutputs: 'native'` receive) sent an intersection as `allOf` and forced `additionalProperties: false` onto each member, so each member refused the other member's keys and no answer satisfied the schema on a provider that reads it strictly (Anthropic, Bedrock, and the caller tools built with it, which OpenAI receives without strict mode). It now merges the members into one object with both sides' properties and `required` keys (a property both declare gets the merge of its two schemas), and an object intersected with a union goes into each branch. A branch the intersection rules out is dropped instead of being sent with a description: `a.and(b.optional())` used to carry `b`'s never-matching `{ "not": {} }` branch (a keyword no provider documents and OpenAI strict mode refuses) and `a.and(b.nullable())` a branch accepting `a`'s keys alone, which Zod then refused; both now go out as the one object `a & b`, and two discriminated unions on the same key keep only the pairs whose discriminators match. The optional-parameter count Anthropic limits (24) is taken from the merged schema, as sent. MCP tool manifests (`zodInputToJsonSchema`, the capability `inputSchema`) and caller-tool parameters built with `zodToProviderJsonSchema` get the same schema, and so do this release's other converter changes below (a tuple in a manifest is an array of its item schemas, its order and length in the description).
- **`z.string().cidr()` accepts IPv4 networks on Anthropic and Bedrock.** zod-to-json-schema lists the IPv4 and IPv6 CIDR patterns in `allOf` (as if both applied), and the converter dropped the IPv4 one into the description because it uses non-capturing groups `(?:…)`, so Anthropic and Bedrock were sent an IPv6-only pattern and could not answer `10.0.0.0/8`. The converter now sends the two as an `anyOf` (`{ type: "string", pattern: <IPv4> }` or `{ type: "string", pattern: <IPv6> }`), which OpenAI strict mode accepts as it is. A non-capturing group in any pattern is now sent as a plain group, which matches the same strings, instead of being moved to the description (a pattern with a backreference still is). Keywords next to a union (the `type` of `z.string().ip()`) now go into each branch for every provider, and a string's `type` into each member of the `allOf` listing its patterns (`.regex(a).regex(b)`, `.cidr().startsWith(…)`, whose IPv4/IPv6 branches had no `type`), so every branch and member is a whole schema with a `type`, as Anthropic's SDK helpers send them.
- **Optional outputs, tuples and defaults work with strict structured outputs.** An output that is `.optional()` (and any `.optional()` that is not an object property: an array item, a union member) carried a never-matching `{ "not": {} }` branch, which no provider's documented subset includes; on OpenAI it also put the object root in the `{"value": …}` envelope. It is now dropped, so an optional object output is sent as the object. A tuple was sent as `prefixItems`, which OpenAI strict mode refused (HTTP 400 `Invalid schema for response_format 'response': In context=('properties', 'point'), array schema missing items.`) and Anthropic and Bedrock do not list (Anthropic: "Array constraints beyond `minItems` of 0 or 1" are not supported); a rest element went out as the draft-07 `additionalItems`. A tuple is now sent to every provider as an array whose `items` is its item schemas (an `anyOf` when they differ, counted as one union parameter), with the order and length in the description (`Must hold exactly 2 items, in this order: (1) string; (2) number.`). OpenAI strict mode does not list `default` among its supported keywords: on every OpenAI strict path a `.default(…)` is now named in the description (`Defaults to "untitled".`), the property goes out nullable as an optional one, and Zod fills in the default for the `null`; Anthropic and Bedrock still receive `default`. The prompt's Zod schema still validates the original (each tuple position, its length, the default).
- **OpenAI cache writes are counted and priced.** OpenAI reports the prompt tokens it writes to its cache (`usage.prompt_tokens_details.cache_write_tokens` on Chat Completions, streamed or not; `usage.input_tokens_details.cache_write_tokens` on the Responses API), and GPT-5.6 and later bill them at 1.25× the input rate (`gpt-6-luna`: $0.125 per million tokens against $0.10 input). The adapter ignored the field, so `usage.cacheWriteTokens` was absent and the writes were priced as ordinary input — a first request with a 2,192-token cached prefix on `gpt-6-luna` was recorded at $0.000235 instead of $0.0002898. `TokenUsage.cacheWriteTokens` is now set whenever OpenAI reports it, and catalog pricing charges it as OpenAI bills it: 1.25× input (2× that above the 272K long-context threshold) on GPT-5.6, GPT-6 and later models, and the ordinary input rate on earlier models, which bill no extra for a cache write ("No additional cache-write charge"; previously every cache write was priced at 1.25×, which only Claude and GPT-5.6+ charge). Cache writes are part of the input tokens, so they are priced once. Claude pricing is unchanged.
- **Reasoning tokens are reported on the OpenAI Responses API, on Chat Completions streams, and through validation retries.** Responses calls (caller tools under GPT-5.6/GPT-6 reasoning, and the `structuredOutputTransport: 'tool'` function there) ignored `output_tokens_details.reasoning_tokens`, so their usage had no `reasoningTokens` while the same call on Chat Completions had it; Chat Completions streams dropped `completion_tokens_details.reasoning_tokens` too. Both now set `TokenUsage.reasoningTokens` the same way, and it is no longer lost on the way to the caller: it is summed over validation retries (so `generateWithUsage` on a prompt with an output schema returns it), tool-loop rounds and the streaming validation fallback, passed through on `streamGenerate` `done` usage, and kept on the `AICostRecord.usage` ledger row (a value that is not a non-negative number, from a custom adapter, is dropped there rather than failing the call). Pricing is unchanged: reasoning tokens are part of `outputTokens` on both APIs, which is what is priced, and are not charged again.
- **Caller tools on the OpenAI Responses API stay non-strict: optional arguments are no longer filled in.** Caller tools were sent to Responses without `strict`, and with `strict` omitted the Responses API "will attempt to normalize your schema into strict mode when possible": it made every property required, so a `get_weather` tool whose `unit` was optional was echoed back as `strict: true` with `"required": ["city", "unit"]`, and the model answered `{"city":"Paris","unit":"celsius"}` to a request that named no unit — an invented value the app's input check cannot tell from a real one. Responses caller tools are now sent with `strict: false`, as they behave on Chat Completions (non-strict by default): the same request now comes back `{"city":"Paris"}`. Schemas are sent as declared, so none that strict mode cannot take is refused.
- **`structuredOutputTransport: 'tool'` works on GPT-5.6 and GPT-6 under reasoning.** The forced structured-output function was always sent to Chat Completions, which refuses function tools under reasoning on GPT-5.6 and GPT-6: with the default reasoning setting `gpt-6-luna` answered HTTP 400 `Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.` On those models, unless reasoning is disabled, the tool now goes to the Responses API as a strict function with a forced `tool_choice`. The reasoning setting (explicit effort, legacy `reasoningEffort`, or the model default) is sent as configured, and the function's arguments come back as the answer (`finishReason: 'stop'`, or `'length'` when cut off at `max_output_tokens`). With reasoning disabled, and on every other model (explicit effort included), the tool stays on Chat Completions as before, so OpenAI-compatible servers without `/responses` are unaffected.
- **Long AI requests are no longer cut off at five minutes, and every prompt can set its own timeout.** Provider requests had one fixed timeout per adapter (`requestTimeout`, default 120 s), and above 300 s it did not even hold: a non-streamed answer arrives only once the model has finished, and Node's `fetch` (undici) stops waiting by itself after 300 s without response headers or without the next body chunk. A long structured answer with reasoning (e.g. ~18k output tokens) failed with `TypeError: fetch failed` (`UND_ERR_HEADERS_TIMEOUT`) at 300 s even with `AI_OPENAI_REQUEST_TIMEOUT=600000`, and a short prompt could not ask for less than the adapter's limit. The built-in OpenAI and Anthropic adapters now set undici's header and body limits one second above the request's timeout on every request, through the process's own dispatcher (a proxy or agent installed with undici's `setGlobalDispatcher` still applies), so the timeout alone decides (undici's coarse timers can fire up to half a second early, so limits equal to the timeout would beat it on a reused connection); it covers the whole answer, a streamed one included. A request its timeout ends now fails with a `ProviderAPIError` carrying the new `timeoutMs` (the limit reached), `retryable: false` and no `statusCode` — e.g. `OpenAI API request timed out after 900000 ms` — instead of a bare `TimeoutError: The operation was aborted due to timeout`. It is not retried (the provider may have billed the work, and the same limit usually ends the same way) and is charged an estimate like any call whose usage never came back. A `streamGenerate` call cut off mid-stream throws it after the deltas already yielded. The caller's own `signal` is unchanged: its abort is rethrown as raised, and when both fire the first decides. `@plumbus/ai-bedrock` reports its timeouts the same way.
- **Flow workers apply `PROMPT_{NAME}_*` overrides.** The worker pool's AI service (`buildWorkerAiService`, used by `plumbus worker`, the worker side of `plumbus dev`/`start`, and the MCP serve context) applied only `resolveAiOverrides`, not the env overrides from `config.aiProviders.promptOverrides`, so `PROMPT_{NAME}_MODEL`, `_PROVIDER`, `_TEMPERATURE`, `_MAX_TOKENS` and `_TIMEOUT_MS` took effect in HTTP capabilities but were silently ignored in flow steps, jobs and event handlers. The worker now starts from the same env overrides as the server, with `resolveAiOverrides` merged over them as before.
- **An unusable `PROMPT_{NAME}_TIMEOUT_MS`, `_MAX_TOKENS` or `_TEMPERATURE` is rejected when the config loads.** They were read with `parseInt`/`parseFloat`, so `abc` became `NaN` and `15m` became 15: an invalid timeout then failed every call to the prompt with `AIInvalidRequestError` (`timeout_invalid`), an invalid max-tokens dropped the OpenAI output cap, and an invalid temperature was sent as `null`. `loadConfig()` (`loadPromptOverrides()`) now throws an error naming the variable — e.g. `Invalid PROMPT_WRITER_TIMEOUT_MS="15m": expected a whole number of milliseconds from 1 to 2147483647` — so `plumbus dev`, `start` and `worker` stop at startup. `TIMEOUT_MS` must be a whole number from 1 to 2 147 483 647, `MAX_TOKENS` a whole number of at least 1, `TEMPERATURE` a number from 0 to 2; a blank value is no override.
- **`resolveAiOverrides` no longer drops a prompt's `PROMPT_{NAME}_*` env overrides, and an override keyed by the prompt's name wins over env.** The dynamic wrapper (`wrapAIServiceWithDynamicOverrides`, used by the HTTP server and the worker pool) merged the hook's `promptOverrides` into the env ones a whole entry at a time, so a hook answer of `{ model }` for a prompt replaced that prompt's entry and dropped its `PROMPT_{NAME}_TIMEOUT_MS` and `_MAX_TOKENS` (the call fell back to the prompt definition, or the adapter's 120 s timeout). The lookup also tried the env-style key (`report_summarize`) before the prompt's name (`report.summarize`), so an env override beat a hook override keyed by the real name. Each field (`provider`, `model`, `temperature`, `maxTokens`, `reasoning`, `timeoutMs`) is now resolved on its own: per-call value → `resolveAiOverrides` → `PROMPT_{NAME}_*` → prompt definition → defaults; a field a layer leaves unset (or `null`) keeps the lower layer's value. `reasoning` and the deprecated `reasoningEffort` count as one field: the highest layer that sets either decides both, so an override's `reasoningEffort` replaces the prompt definition's `reasoning` (adapters prefer `reasoning` when both are sent, so it used to win). In each layer an entry is found by the prompt's name and by its env-style key, the name winning when both set a field (new `resolvePromptOverride`, internal); only override fields are read from an entry, so a hook can return database rows as they are. The hook's answer now replaces the previous one on each call instead of accumulating, so an override it stops returning no longer applies, and a hook that returns no `defaultModel` / `defaultProvider` falls back to the configured ones (also in services bound with `withContext`). **Behaviour change:** a hook entry that sets only `model` (or only `provider`) now keeps the other one from `PROMPT_{NAME}_*`, where it used to skip the env entry and take the prompt definition's; set both when an override moves a prompt to another provider. A hook that answered `{}` on a cache miss or database error, relying on its last answer staying in force, now falls back to the env values for that call.
- **`resolveAiOverrides`' `defaultProvider` takes effect.** `createAIService` read the default provider once when it was created, so the hook's `defaultProvider` never routed a call from the base service, and a `withContext` service kept whichever value the last call had left. The default provider is now read on every call.
- **A provider `REQUEST_TIMEOUT`, `MAX_TOKENS` or `DAILY_COST_LIMIT` that is not a plain number is rejected when the config loads.** `AI_REQUEST_TIMEOUT`, `AI_MAX_TOKENS`, `AI_DAILY_COST_LIMIT` and their `AI_OPENAI_*`, `AI_ANTHROPIC_*` and `AI_BEDROCK_*` forms (and `AI_BEDROCK_PRICING_TTL_MS`) were read with `parseInt`/`parseFloat`: `abc` became `NaN` and failed every call later (or the budget setup with an error naming no variable), and `15m` became a 15 ms timeout. `loadConfig()` now throws naming the variable, e.g. `Invalid AI_OPENAI_REQUEST_TIMEOUT="15m": expected a whole number of milliseconds from 1 to 2147483647`. Accepted: `REQUEST_TIMEOUT` a whole number of milliseconds from 1 to 2 147 483 647; `MAX_TOKENS` a whole number, 0 or more; `DAILY_COST_LIMIT` a number of US dollars, 0 or more (decimals allowed); `AI_BEDROCK_PRICING_TTL_MS` a whole number of milliseconds, 0 or more. Unit suffixes, exponents and signs are refused; surrounding spaces are ignored, and a blank value is unset (a blank `AI_OPENAI_MAX_TOKENS=` used to become `NaN`). **Behaviour change:** a value that only worked because `parseInt` stopped at the first non-digit (`120000ms`, `4096 tokens`, a `MAX_TOKENS` of `4096.5`) now stops startup; write the plain number.
- **`ctx.ai.retrieve` cancels its embedding request when its `signal` fires.** `retrieve` accepted a `signal` (inside flow steps `ctx.signal`) but never passed it on, and `EmbeddingRequest` had no signal, so a cancelled request still waited for the query's embedding, up to the adapter's timeout. `EmbeddingRequest.signal` is new; `ctx.ai.retrieve` passes its signal to the RAG pipeline (`RetrievalQuery.signal`, and `IngestDocumentInput.signal` for `ingest`), which passes it to every `embed()` call; the OpenAI adapter aborts the embedding fetch and rethrows the caller's abort as raised. The pipeline also checks the signal itself for adapters that ignore it: an already-aborted `retrieve` embeds nothing, one aborted during its embedding does not search, and an aborted `ingest` embeds no further batch and stores nothing (an embedding already paid for is still reported to `onEmbeddingCost`). Custom adapters should pass `request.signal` to their transport in `embed()`.

### Added

- **Per-prompt and per-call request timeouts.** `definePrompt({ model: { timeoutMs } })` sets how long one provider request for the prompt may take, in milliseconds; `generate`, `generateWithUsage` and `streamGenerate` take a per-call `timeoutMs`; `promptOverrides` / `resolveAiOverrides` take `timeoutMs`, and `PROMPT_{NAME}_TIMEOUT_MS` sets it from the environment. Resolution: call → override → prompt → the adapter's `requestTimeout` (default 120 000 ms, unchanged when nothing is set). Each validation retry, each retried 408/429/5xx answer and the streaming validation fallback get their own. Values must be whole milliseconds from 1 to 2 147 483 647: `definePrompt` rejects others, and per-call or override values fail with `AIInvalidRequestError` (`reason: 'timeout_invalid'`) before anything is sent. See [Request Timeouts](../../docs/ai/ai-integration.md#request-timeouts).
- **Per-call `timeoutMs` on `extract`, `classify`, `retrieve`, `runToolLoop` and embeddings.** These calls always used the adapter's `requestTimeout`. `ctx.ai.extract()` and `ctx.ai.classify()` now take `timeoutMs` (each validation retry gets its own; with a decision provider it is passed on as that provider's `timeoutMs`, at most 300 000), `runToolLoop()` takes `timeoutMs` for every round and the final request, `EmbeddingRequest` takes `timeout` (the OpenAI adapter and `@plumbus/ai-bedrock` honour it), and the RAG pipeline's `ingest()`/`retrieve()` and `ctx.ai.retrieve()` take `timeoutMs` for their embedding requests. Values outside 1–2 147 483 647 fail with `AIInvalidRequestError` (`timeout_invalid`) before anything is sent; the RAG pipeline checks its `timeoutMs` itself, so this holds with an adapter that ignores `EmbeddingRequest.timeout`. See [Request Timeouts](../../docs/ai/ai-integration.md#request-timeouts).
- **`ProviderAPIError`, `isProviderAPIError` and `isProviderTimeoutError` are exported from `@plumbus/core`.** An application could only spot a provider timeout by checking the error's shape. `isProviderAPIError(error)` recognises any provider HTTP failure, including the same-shaped errors `@plumbus/ai-bedrock` builds; `isProviderTimeoutError(error)` is true only when the request's own timeout ended it and narrows `timeoutMs` to a number.

## 0.8.0-beta.9 — 2026-10-01

### Fixed

- **GPT-6 models report their reasoning levels.** `ProviderModel.reasoningEfforts` came from a table that stopped at GPT-5.6, so `listModels()` answered `null` ("unknown") for `gpt-6-sol`, `gpt-6-luna`, `gpt-6-astra` and `gpt-6.1-sol`, and an application offering choices from it could offer none. Per OpenAI's model pages: `gpt-6-sol` and `gpt-6-luna` take `none`…`max`; `gpt-6-astra` and `gpt-6.1-sol` take `low`…`max` (no `none`). `gpt-6.1-sol` is priced ($2 / $10 per million tokens).

### Changed

- **Pricing synced with OpenAI's and Anthropic's pricing pages on 2026-10-01.** Added `claude-sonnet-5-5` ($2 input / $0.20 cached input / $10 output per million tokens, flat across its 1M window) and `gpt-rosalind-research` ($5 / $0.50 / $25; OpenAI starts billing it on 2026-10-05, and the catalog charges it from now on). `gpt-6.1-sol` cache reads cost $0.10, 5% of input rather than the 10% default. The full-request long-context premium above 272K input tokens (2× input and cache, 1.5× output) now also applies to `gpt-6-astra`, `gpt-6.1-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`, `gpt-5.5-pro`, `gpt-5.4` and `gpt-5.4-pro`, which OpenAI prices that way; they were charged base rates at any length, so long requests were under-recorded. No other published rate changed.
- **Manual pricing tool.** `update-model-pricing` reads Anthropic rows whose input or output cell carries a footnote (it had stopped parsing Sonnet 5), records OpenAI long-context thresholds, maps the Life Sciences category, compares cache rates with a float tolerance, and checks the per-minute and per-character rates in `@plumbus/voice-openai`.

## 0.8.0-beta.8 — 2026-10-01

### Fixed

- **Connections made from `config.database` honour `ssl`.** The server and worker pool's connection (`connectPostgresDatabase`), `plumbus seed`, `plumbus run`, and `plumbus migrate`'s create-database and reset connections built their postgres.js options without `ssl`, so they connected in plain text even when the configuration asked for TLS — which production always does. A Postgres that requires TLS refused them: Amazon RDS for PostgreSQL 15+ (`rds.force_ssl=1`) answered `28000 … no encryption`, and the worker's startup preflight surfaced it as `Failed query: SELECT lease_owner, lease_expires_at FROM flow_executions LIMIT 0`. All five now take their options from one `postgresConnectionOptions(config.database)`; `ssl: true` negotiates TLS and verifies the server certificate (supply a private CA, e.g. the RDS bundle, with `NODE_EXTRA_CA_CERTS`). Tenant data-plane connections and `migrate apply` already passed `ssl`.

### Changed

- **`DATABASE_SSL=false` now turns TLS off in production.** Production still defaults to TLS; an explicit `false` is for a production Postgres without TLS, which the fix above would otherwise stop connecting to (`validateConfig` keeps its `database.ssl should be enabled in production` warning).

## 0.8.0-beta.7 — 2026-09-27

Carries core 0.7.5 and 0.7.6 from `main` into the beta family.

### Fixed

- **GPT-6 OpenAI requests.** Chat Completions send `max_completion_tokens` for `gpt-6*`; active or default reasoning omits the unsupported sampling `temperature` (explicitly disabled reasoning keeps it); tool calls under GPT-6 default reasoning use the Responses API.
- **Event pipeline audit is best-effort.** Dispatch and delivery audit entries (`event.dispatch.*`, `event.consumer.*`, including the 0.8 `event.consumer.skipped`) are written through `recordPipelineAudit`: a failed audit write is logged and no longer skips the publish, the consumer handler or the dead-letter write. Beta.2 had already made the outcomes valid, but a failing audit write still counted as a failed publish or a failed consumer attempt, so the row was retried or dead-lettered instead of delivered. `createOutboxDispatcher` and `createEventWorker` take an optional `logger`, which the worker pool passes.
- **Stranded outbox claims are released.** On every plane it polls, the dispatcher returns `event_outbox` rows left in `processing` for longer than `claimTimeoutMs` (default 5 minutes) to `pending` before selecting, so rows claimed by a dispatcher that stopped before publishing are delivered.
- **Timer polls cannot reject.** Per-plane failures were already contained; the timer now also catches the poll itself, and every outbox-poll failure goes to the logger when one is configured.

## 0.8.0-beta.6 — 2026-09-23

Carries core 0.7.2 and 0.7.4 from `main` into the beta family (0.7.4 absorbed the unpublished 0.7.3).

### Added

- **Typed decisions through `ctx.ai.decide()`.** Capabilities and flows call decision adapters over the shared `@plumbus/ai-decision` contract, with security checks over state and questions, request bounds, budgets, cancellation forwarding and per-call cost/usage records attributed to tenant and actor. Register providers with `export const decisions = { providers, defaultProvider }` in `app/server.ts` (API and worker processes share it); named definitions are discovered under `app/decisions/`. Successful and failed decision calls reach `onAICostRecorded`, keeping known billed metadata after an invalid provider answer and recording unknown cost as `null`. `mockAI({ decide })` returns decision results in tests. Core now depends on `@plumbus/ai-decision` `~0.3.0-beta.0`; the TypeSafe and Laya adapters stay optional installs. Docs: [Decision providers](../../docs/ai/decision-providers.md).
- **`ctx.ai.classify()` selects a provider per call.** Optional `provider` and `model` pick a registered text provider or a TypeSafe/Laya decision adapter. Decision classification batches one probability question per label and returns the labels at or above `threshold` (default 0.5), with the same validation, security, budgets, cancellation and a single `classify` cost record; a name registered in both registries is refused. Calls without `provider` keep the default text provider and the `string[]` result. Text classification keeps provider admission and cost context. Recipe: `instructions/ai-classification.md`.
- **Agent wiring v17.** `plumbus init` links the classification recipe and the decision provider instruction indexes from every agent format; refresh existing apps with `plumbus init --patch --agent all`.
- **Structured final answers with native tools.** `generateWithUsage({ tools, outputValidation: 'prompt' })` validates a final answer against the prompt output schema once and records the usage of a failed validation; a malformed answer is not retried because a retry could repeat tool effects, and `tool_calls` results bypass validation. The OpenAI adapter forwards the schema beside native tools (Chat Completions `response_format`, Responses `text.format`). Pair with `@plumbus/chat` 0.3.0-beta.1 for structured custom-agent output. Docs: [AI integration](../../docs/ai/ai-integration.md#structured-answers-with-native-tools).
- **Pricing.** `claude-opus-5-5`: $4 input, $0.20 cached input, $5 five-minute cache writes, $20 output per million tokens, no long-context surcharge. `gpt-6-sol` ($2 / $0.20 / $10) and `gpt-6-luna` ($0.10 / $0.01 / $0.50), including cache writes and the full-request long-context premium above 272K input tokens.

### Fixed

- **Generated OpenAPI documents a capability's declared `api.method`.** `plumbus generate` used the kind default (`get` for queries, `post` otherwise), so a capability the server routes as `PATCH` was documented as `post` and generated clients got a 404. The declared method now wins; the kind default applies only when none is declared.

## 0.8.0-beta.5 — 2026-09-20

### Fixed

- Polling flow workers acquire one lease at a time, bound each cycle by the configured batch limit, and prevent overlapping polls from reclaiming waiting work.
- Static capability and HTTP queued-job access checks precede input parsing, preventing unauthorized schema disclosures. Input-aware hooks still receive parsed input.
- `migrate apply` exits unsuccessfully on migration, preflight, database-selection, creation, and connection errors while preserving connection cleanup and JSON diagnostics.

## 0.8.0-beta.4 — 2026-09-17

Repository tag `v0.8.0-beta.3` already pointed at the format-only commit and no `0.8.0-beta.3` package was published, so this increment is `beta.4`.

### Added

- **Approval request cancellation.** `ApprovalService.cancel({ requestId, auth, reason })` withdraws a still-pending request after human-actor and host-authorization revalidation, records cancellation actor/reason evidence, and atomically cancels linked open/claimed human tasks without creating an approval decision. Durable tenant migration `0002_approval_cancellation.sql` adds the evidence columns. Docs: [Approvals](../../docs/core-concepts/approvals.md).

### Fixed

- **Tenant flow heartbeats extend the authoritative spine hint.** A long-running tenant-placed step now extends its guarded `opaque_dispatch` lease before extending the tenant `flow_executions` lease. A stale worker cannot extend or acknowledge a hint owned by a peer, so a healthy step is not re-dispatched when the original spine lease duration elapses.
- **Flow retry policies now schedule their declared backoff.** A failed step with retries remaining moves to `waiting`, releases its lease, and is claimable only at its computed fixed/exponential `wakeAt`. Tenant-placed flows persist `retry-scheduled` execution state, a retry wait, and a future-dated dispatch outbox row in one tenant transaction before acknowledging the inbound spine hint.
- **Dispatch outbox and execution state use the framework schema.** The event pump and durable writers resolve `dispatch_outbox` / `execution_state` as `frameworkSchema ?? PLUMBUS_FRAMEWORK_SCHEMA ?? FRAMEWORK_SCHEMA` and no longer qualify those tables by the plane handle's `coreSchema` (that name is for tenant entity tables). Server and worker bootstraps pass `frameworkSchema` through to the engine and pump. Audit metadata with NUL bytes is named instead of rejected by jsonb.

## 0.8.0-beta.2 — 2026-09-16

### Added

- **Host data-plane resolver exports.** `app/server.ts` may export `dataPlaneResolver`, `listTenantRefs`, `untenantedDataPlane`, `requestDataPlane`, `workerDataPlane` and `resolveTenantRef`; `plumbus dev` / `start` / `worker` pass them to `createServer` and the worker pool. Request-side flow engines then carry `spineDispatch`, so a flow started by a request is written to the tenant plane with an opaque hint on the control plane. `untenantedDataPlane: 'control-plane'` (`FlowSpineDispatchConfig.untenanted`) lets flows with no tenant stay classic spine rows claimed beside the tenant hints (default `'refuse'`); `requestDataPlane: 'control-plane'` keeps request repositories on the boot connection and `workerDataPlane: 'control-plane'` does the same for claimed units (`WorkerPoolConfig.unitDataPlane`; both default to `'resolved'`). Under `'resolved'`, a `tenantScoped: false` capability reads the control plane even for a tenant-bound request. A host that supplies a resolver must not also supply `createDataService`. `retryDeadLetteredFlow` takes an optional `placement` (`{ spineDb, coreSchema? }`) that reopens a tenant-placed execution and publishes a fresh spine hint (`republished` on the result). A host enabling spine dispatch needs the framework's `opaque_dispatch` table on its control plane (`migrations/spine/0000_opaque_dispatch.sql`) and the `core_plumbus` durable tables on each tenant plane. Docs: [Tenant data planes](../../docs/sdk-reference/tenant-data-planes.md).
- **AI provider admission and trace propagation.** `ServerConfig` (and `app/server.ts` exports, honoured by `dev` / `start` / `worker`) accept `aiProviderConcurrency`, `resolveAIProviderHeaders` and `onAIProviderSpan`; `createAIService` takes the same as `providerConcurrency`, `resolveProviderHeaders` and `onProviderSpan`. The concurrency ceiling is an immediate per-scope admission shared by every identity-bound service — default scope provider + tenant + `costContext.serviceArea`, `resolveScope` overrides it — and saturation throws a `PlumbusError('conflict')` with `failureCode` / `reason` `ai-provider-concurrency-exhausted` and `retryAfterSeconds: 1` instead of queueing. `resolveAIProviderHeaders` runs before every real provider attempt (validation retries and streams included) and its result reaches the adapter as `ProviderRequest.transportHeaders`; `authorization`, `proxy-authorization`, `x-api-key`, `api-key` and `content-type` are reserved and refused. `onAIProviderSpan` receives the completed client span (`AIProviderSpan`: provider, operation, tenant, actor, correlation id, cost context, `startedAt`, `durationMs`, `status`, `traceparent`, `errorType`) and is best effort — hook failures never change the model-call result. `AIService.withContext` accepts `correlationId`, and flow workers bind the persisted flow correlation id so one trace spans request → flow → provider. New exports: `AIProviderCallContext`, `AIProviderConcurrencyConfig`, `AIProviderOperation`, `AIProviderSpan`. Docs: [AI integration](../../docs/ai/ai-integration.md).
- **`ctx.flows.terminate(executionId)`.** `FlowService` now exposes the engine's `terminate`: it aborts the active step and closes the execution as `cancelled` without running compensations, where `cancel` runs every declared compensation for completed steps. Docs: [Flows — cancellation](../../docs/core-concepts/flows.md).

### Fixed

- **Event dispatch audit outcomes are valid.** The dispatcher and the event worker recorded `pending` / `retry` / `dead_lettered` / `skipped` as audit outcomes, which `createAuditService` refuses, so with a real audit service every dispatch attempt threw and one plane's rejected poll escaped the timer and ended the worker process. `event.dispatch.attempt`, `event.consumer.attempt` and `event.consumer.skipped` now carry no outcome; `event.dispatch.failed` and `event.consumer.dead_lettered` are `failure` (the former adds `disposition: retry | dead_lettered`). A failing plane's outbox poll is contained and the other planes keep being polled.
- **Spine hint lifecycle under a data-plane resolver.** The outbox pump publishes only never-published rows (it re-readied every unacknowledged row on each poll, clearing live leases); acknowledged hints close their outbox rows; the follow-up hint between drained steps is published under the running worker's lease; a claim drops the hint of a terminal row instead of reviving it; `engine.cancel` and the runner's failure finaliser close the durable state of a tenant-placed execution; and a hint whose plane fails to resolve is dead-lettered after `FlowSpineDispatchConfig.maxClaimAttempts` (default 10) claims with `privacy_safe_failure_category_id = 'plane-unresolved'` instead of being re-leased forever.

## 0.8.0-beta.1 — 2026-09-11

### Changed

- **403 responses keep `metadata.reason`.** `errorToHttpResponse` still replaces the message with `Access denied` and drops every other metadata key, but a string `reason` set at the throw site (`session-revoked`, `tenant-suspended`) now reaches the client so it can act on the refusal without learning anything else about it.

### Fixed

- **Audit writer refusals are surfaced, not relabelled.** A custom `AuditWriter` that throws a `PlumbusError` is refusing the record (for example a validation error about the payload). `AuditService.record` now rethrows it unchanged on the first attempt instead of retrying three times and wrapping it as `Audit persistence failed`. Non-Plumbus errors keep the retry-and-wrap behaviour.

## 0.8.0-beta.0 — 2026-09-11 — core 0.8 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.8 family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, other add-ons 0.3.x), published under the branch-named npm dist-tag `plumbus-next` (`latest` stays on the 0.7 family). Previous caret ranges exclude it; install the whole family together and follow the [0.8 upgrade notes](../../docs/upgrading-core-0.9.md). Internal peers use prerelease-inclusive ranges (for example `>=0.8.0-beta.0 <0.9.0`) until the family goes stable.

### Breaking

- **Flow compensations never run with worker privileges.** When an execution's stored auth snapshot is missing or invalid, compensation steps are not executed as the worker; the engine records a failed `compensate` history entry and a `flow.compensation_skipped` audit event for operator review, matching the step path.
- **`plumbus e2e --port`**, **`plumbus worker --health-port`**, and **`plumbus mcp serve --http --port`** require an explicit port (or `PLUMBUS_E2E_PORT` / `PLUMBUS_WORKER_HEALTH_PORT` / `PLUMBUS_MCP_PORT`). `createServer({ port })` is required to listen. No default 3000/3001 is assumed.
- **`plumbus ui generate` requires `--out-dir` or a detected frontend.** It no longer writes to `.plumbus/generated/ui` as a last-resort default. Detection still uses a monorepo `frontend/` package, an existing `frontend/` directory, or `frontend`/`web`/`client`/`app` with `tsconfig.json`. Explicit `--out-dir .plumbus/generated/ui` still works.
- **Action-risk vocabulary is now the four-tier canonical set** — `analytical`, `limited-reversible`, `consequential`, `prohibited`. `read-only` is retired (it was the analytical tier under its former name) and joins `RETIRED_ACTION_RISK_VALUES`; `defineCapability` rejects it like every other retired value. `ActionRiskTier.ReadOnly` is gone; use `ActionRiskTier.Analytical`. **`prohibited` is normative**: the approval gate refuses a prohibited capability outright (new gate code `prohibited-capability`) before any approval lookup, `ApprovalService.requestApproval` rejects `riskClass: 'prohibited'` (an approval must not make a prohibited action permissible), and `defineCapability` rejects `exposeAs` on a prohibited capability so it is never exposed as an MCP tool or API route. New helper: `isProhibitedRiskTier`.

### Added

- **`AIValidationError` is exported from the package root.** The class always carried `usage` (accumulated across every retry the validation loop paid for), `model`, and `provider`, and the docs always said to catch it — but it was never re-exported from the barrel, so a host could not name the class and the sunk spend of a validation-exhausted call was unreadable outside `ai-service`. It now sits beside `AIRefusalError`, `AIIncompleteOutputError`, and `AIInvalidRequestError`. Matters to any host that keeps its own cost ledger instead of installing `onAICostRecorded`. Docs: [AI integration](../../docs/ai/ai-integration.md).
- **`createMemoryCredentialCatalog`** — host-declared named credential types and opaque bindings. The catalog stores type shapes, names, refs, and public labels; the host resolver supplies field values at `reveal`. Secret fields are read with `secret(name)` and never appear in JSON, `util.inspect`, or catalog errors. No built-in types. Optional on `createPlumbusRuntime({ credentials })` and on `createServer({ credentials })`. HTTP boot loads `export const credentials` from `app/server.ts` through `loadServerExtensions`. The catalog is retained on `PlumbusServer.credentials` and is never logged. Published at `@plumbus/core` and `@plumbus/core/credentials` (`dist/credentials/index.js`). Docs: [Credential catalog](../../docs/sdk-reference/credential-catalog.md).
- **Compiled-flow disk reload** — `loadCompiledFlowRegistryFromDirectory` / `tryLoadCompiledFlowRegistryFromDirectory` read `plumbus compile-flows` JSON, recompute `definitionDigest`, and refuse a mismatch. `createServer` and `createWorkerPool` load `{cwd}/.plumbus/compiled-flows` when that tree has JSON, or an explicit `compiledRegistry` / `compiledFlowsDirectory`. Docs: [Flows — compiled definitions](../../docs/core-concepts/flows.md).
- **`applyDataPlaneMigrations({ target, migrationsFolder })`** — host helper that opens one named tenant database through `openDataPlaneConnection` (owner role), runs existing `applyMigrations`, and always closes the pool. Result includes `database` when the target named one.
- **`plumbus migrate apply --database <name>`** — same path from the CLI (config host/user, named database). Also on `push` / `rollback` / `reconcile`. `--create-db` now creates that named database when `--database` is set. JSON apply output includes `"database"`.
- **Docs:** [Tenant data planes](../../docs/sdk-reference/tenant-data-planes.md) — provision, migrate as owner, resolve as runtime. [Credential catalog](../../docs/sdk-reference/credential-catalog.md) — host-declared types, opaque refs, no secrets in logs.

### Fixed

- **Prompt `{{key}}` fill is literal and single-pass.** `buildPromptText` no longer uses `String.replaceAll` with a string replacement (which interprets `$`, `$'`, `` $` ``, `$&`, `$1`) and no longer re-scans substituted values for later `{{key}}` tokens. Values that contain those characters or placeholder-shaped text stay inert. Shared helper: `fillPromptTemplate`. Docs: [AI integration](../../docs/ai/ai-integration.md).

### Changed

- **`plumbus generate` writes OpenAPI 3.1.0** for `.plumbus/generated/openapi.json`, with JSON Schema 2020-12 type-array nullables (`type: ["string", "null"]`) instead of OpenAPI 3.0 `nullable: true`. Conversion is the same pass `@plumbus/api` uses for `--openapi-version 3.1.0` (now owned by core so generate does not load the partner package). Partner `plumbus api generate openapi` remains 3.0.3 unless that flag is set.
- **`plumbus generate` no longer writes leftover `clients/` fetch/hook files.** Re-running generate deletes `.plumbus/generated/clients/` if that tree is still present. Typed fetch clients and React hooks come from `plumbus ui generate`.
- **`plumbus migrate` connections** go through `openDataPlaneConnection` (bounded pool of 1, `application_name: plumbus-migrate`, empty passwords omitted). Connection failures surface the factory's redacted message.
- **`plumbus ui generate` emits fetch clients, React hooks, and form hints only for `exposeAs: ['api']` capabilities** (event handlers omitted). Operator-only capabilities are not given HTTP wrappers.

### Schedule planes for the flow scheduler

- `FlowSchedule.plane` (`'spine' | 'tenants'`): where a scheduled flow's row lives and whose data plane its run gets.
- `WorkerPoolConfig.schedulePlanes` and `app/server.ts` `export const schedulePlanes`: tenant planes for the scheduler alone, for hosts that route tenant data themselves; flows, events and the outbox keep the pool plane.
- The scheduler syncs and polls the pool only when a registered flow is scheduled on the spine, tolerates a plane it cannot resolve or read, and reports the driver's cause.

## 0.7.9 — 2026-10-08

- Fix `plumbus e2e` freezing the frontend dev server partway through a long run. The server's stdout was piped but never read, and `next dev` writes a line there for every request with stdout in blocking mode, so after about 80 KB (roughly 1,000 page loads) the server blocked in that write for good. The test in flight timed out at its 30 s limit and every later test would too, which looked like one random late test failing. The runner now reads and discards that stream; stderr is still relayed as `[frontend]` lines.
- Add prompt caching for Anthropic and Bedrock (#63). Pass `cache: true` (system prompt + tools) or `{ system?, tools?, messages? }` on `ctx.ai.generate`, `generateWithUsage`, `streamGenerate`, or `runToolLoop`, which forwards it to every round. Anthropic requests get `cache_control` on the system prompt, the last tool, and (when asked) the last message; `@plumbus/ai-bedrock` 0.2.2 adds Converse `cachePoint`. OpenAI ignores the option. Without `cache` or the default below, requests are unchanged. Cache reads and writes are reported in `usage.cachedInputTokens` / `usage.cacheWriteTokens` and priced as before.
- Add a prompt-cache default for every call: `AI_PROMPT_CACHE=true` (or sections such as `system,messages`) loads into `aiProviders.cache` (`ai.cache` in single-provider mode), and the API server, workers, and `plumbus mcp serve` pass it to `createAIService({ cache })`. A per-call `cache` overrides it. Other values log a warning and leave caching off.
- Fix multi-turn history in the Anthropic adapter's `stream()`: it now converts `messages` with the same mapping as `complete()`. It used to copy each message as `{ role, content }`, so a `tool` message went out with a role the Messages API does not accept, assistant tool calls were dropped, and thinking blocks kept in `providerState` were not sent back. `stream()` still sends no tools.
- Support the new optional OpenAI Decisions API provider, `@plumbus/ai-decision-openai` 0.2.0 (#72). Register it under `decisions.providers` with a key such as `openai-decisions` (distinct from the `openai` text provider) and select it from `ctx.ai.classify()` / `ctx.ai.decide()`; the classification recipe (`instructions/ai-classification.md`) and `instructions/ai.md` show how. Core now depends on `@plumbus/ai-decision` `~0.2.3` (was `~0.2.2`), the shared version the adapter needs: it adds the transport endpoint path, adapter-declared rounding (two decimals for OpenAI), and `DecisionProviderError.refusedQuestions`. TypeSafe and Laya results are validated exactly as before, and core's decision code is unchanged.
- Bump agent wiring to v19. Every agent format (Copilot, Cursor, AGENTS.md, CLAUDE.md; inline and reference, flat and monorepo) adds a link to `node_modules/@plumbus/ai-decision-openai/instructions/README.md` next to the TypeSafe/Jev and Laya indexes, and the Cursor capability rule names OpenAI Decisions in its classification line. Nothing else changes from v18. Refresh apps with `plumbus init --patch --agent all`; `plumbus doctor` reports older wiring as stale.
- `onCapabilityError` also fires when a capability fails in the worker: flow steps, jobs, and event handlers (#71). It used to run only for HTTP routes, so background failures never reached the hook. Apps that export `onCapabilityError` from `app/server.ts` start receiving these failures without a code change, because the worker started by `plumbus dev`, `plumbus start`, and `plumbus worker` now wires it. A new optional `source` field (`'http' | 'flow' | 'job' | 'event'`) tells them apart. In the worker, `sourceIp` and `userAgent` are undefined and `userId` can be a service identity (`event-worker` for event handlers), so a hook that assumes an HTTP caller should check `source`.
- The hook stays fire-and-forget: errors it throws are logged, and event retries and dead-lettering, job status, and flow step retries and `onFlowError` are unchanged. Each failed attempt fires once, so an event handler that fails on all N delivery attempts fires N times.
- Apps with their own bootstrap pass the hook as `createWorkerPool({ onCapabilityError })`. Flow steps are reported when `stepDeps` comes from `buildStepDeps()`, which now names the capability on failures it ran (an optional `capability` field on the step result). Jobs and event handlers are reported when `createWorkerPool()` registers their consumers; apps that call `registerCapabilityConsumers()` themselves pass it the new `onCapabilityError` option. The payload type is exported as `CapabilityErrorInfo` and replaces the inline types on `ServerConfig` and `RouteGeneratorConfig`; hooks typed against the old shape still compile.
- Add standard pricing for `gpt-6.1-sol` ($2 input / $0.10 cached input / $2.50 cache writes / $10 output per MTok, doubling input and cache and 1.5× output above 272K input tokens), `claude-sonnet-5-5` ($2 / $0.10 / $2.50 five-minute cache writes / $10, flat across the 1M window), and `claude-haiku-5-5` ($0.10 / $0.01 / $0.125 / $0.50 for prompts up to 100,000 tokens; $0.50 / $0.05 / $0.625 / $2.50 above). `gpt-6-astra` now applies its published long-context premium above 272K input tokens ($20 / $2 cached / $25 cache writes / $75), which it lacked; its $1 cached-input rate is now listed explicitly (unchanged). Pricing checked against OpenAI's and Anthropic's pricing pages on 2026-10-08; the other GPT-6 and current Anthropic rows match.
- Add optional `ModelRate.longContextRates`: published rates used above `longContextThreshold` in place of the 2× input/cache and 1.5× output rule, for Haiku 5.5's 5× step at 100,000 tokens. Entries without it are priced as before.
- Price validation retries per attempt: `generateWithValidation` adds up each attempt's adapter cost, else the catalog price of that attempt's own usage, into `ValidatedResponse.cost` and the new `AIValidationError.cost`, and `generate`, `extract`, `classify`, and the streaming validation fallback record that sum. Pricing the summed usage once could cross a long-context threshold no single request crossed, such as two 60K-token Claude Haiku 5.5 attempts billed at its over-100K rates.
- OpenAI usage now carries `cacheWriteTokens` from `cache_write_tokens` for GPT-5.6 and GPT-6 models (Chat Completions, streaming, and Responses), so their cache writes cost the 1.25× input rate OpenAI bills; they were priced as ordinary input. Earlier OpenAI models have no cache-write charge and are unchanged.
- GPT-6 reasoning settings the API rejects now fail with `AIInvalidRequestError` before any I/O instead of an HTTP 400: effort `minimal` on every GPT-6 model, and `{ mode: 'disabled' }` on `gpt-6-astra` and `gpt-6.1-sol`, which have no `none` effort.
- `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`, `gpt-5.5-pro`, `gpt-5.4`, and `gpt-5.4-pro` now apply the long-context prices OpenAI's pricing page lists above 272K input tokens: 2× input, cache reads, and cache writes and 1.5× output for the whole request (`gpt-5.6-terra`: $4 input / $0.40 cached / $18 output instead of $2 / $0.20 / $12). They were priced at the short-context rates at any length.
- Anthropic adapter: Claude Fable 5.1, Mythos 5.1, Fable 5, Mythos 5, Mythos Preview, Opus 5.5, Opus 5, Opus 4.8, Opus 4.7, Sonnet 5.5, Sonnet 5, and Haiku 5.5 return HTTP 400 for any temperature other than 1, thinking on or off, so requests to them failed whenever the adapter's `temperature: 0.7` default was sent (no explicit temperature and no effort or budget reasoning). No temperature is sent to these models any more, neither the default nor one set on a call or a prompt (such as `@plumbus/chat`'s scope check at `0` or the CLI prompt template's `0.7`), as the OpenAI adapter already does for `gpt-5.5` and later. For them, `{ mode: 'disabled' }` is sent as `thinking: { type: 'between_tools' }` on Sonnet 5.5 and fails with `reasoning_disabled_unsupported` on Opus 5.5, Fable 5.1, Mythos 5.1, Fable 5, Mythos 5, and Mythos Preview, which cannot turn thinking off; `{ mode: 'budget' }` fails with `reasoning_budget_unsupported` on all of them except Mythos Preview. Requests to other Claude models, such as `claude-sonnet-4-5`, `claude-haiku-4-5`, and `claude-opus-4-6`, are sent byte for byte as before.

## 0.7.8 — 2026-09-27

- `plumbus dev` and `plumbus start` load an `authenticationRuntime` export from `app/server.ts` (named or on the default export) and pass it to `createServer`, so apps that do not own their bootstrap can use `@plumbus/auth` browser sign-in. Without the export nothing changes. With it, capability routes authenticate through the runtime's composite authenticator (bearer first, then the session cookie) and `routeConfig.authAdapter` is the deny-all adapter, so custom routes in `onRoutesRegistered` should call `routeConfig.requestAuthenticator`.

## 0.7.7 — 2026-09-27

- Add `field.bigint()`: a 64-bit integer column (PostgreSQL `bigint`, read and written as a JS number, safe integers only) for money in minor units and running totals. `field.number()` stays a 32-bit `integer`; test field validation rejects unsafe integers in bigint fields. Docs now state the actual column types (`field.decimal()` is floating point and must not hold money).
- Add `plumbus payments doctor [--live] [--webhook-url] [--fail-on-warning] [--json]`, `plumbus payments webhooks setup --url`, and `plumbus payments catalog sync|check [--json]` (the add-on's billing catalog at the provider; `check` exits 1 when it differs). They load the app's `app/payments/index.ts` export from the new optional `@plumbus/payments` add-on; core does not depend on it.
- Discovery registers exported collections: an exported array, or a plain object without a `name` (for example `export const paymentCapabilities = payments.capabilities`), contributes each capability, entity, event, or flow it contains, one level deep. A resource exported both alone and in a collection is registered once.
- Bump agent wiring to v18: all agent formats reference the `@plumbus/payments` and `@plumbus/payments-stripe` instruction files, and `@plumbus/auth-cognito`'s `attested-sign-in.md` (server-attested sign-in, auth-cognito 0.2.2). Refresh apps with `plumbus init --patch --agent all`.

## 0.7.6 — 2026-09-27

- Fix the event pipeline stalling whenever audit is wired, which the worker pool does by default (#65). Since 0.7.0 `createAuditService` refuses outcomes outside `success | failure | denied`, but the outbox dispatcher and event worker still wrote `pending`, `retry` and `dead_lettered`. Every dispatch left its outbox row in `processing` and no consumer handler ran. Attempts now record no outcome (stored as `success`), `event.dispatch.failed` and `event.consumer.dead_lettered` record `failure`, and a failed dispatch keeps `retry` / `dead_lettered` in a `disposition` metadata field. Apps that rewrote these literals in `dist/` can remove that patch.
- Make dispatch and delivery audit entries best-effort: a failed audit write is logged (worker pool logger, else console) and no longer skips the consumer handler, the publish, or the dead-letter write. Capabilities running inside a consumer still record their own audit.
- Return outbox rows claimed more than five minutes ago (`claimTimeoutMs`) to `pending`, so rows left in `processing` by a stopped dispatcher, including those stranded by this bug, are published after upgrading.
- Log a failed timer-driven outbox poll instead of leaving an unhandled promise rejection.

## 0.7.5 — 2026-09-24

- Fix GPT-6 OpenAI request compatibility: Chat Completions use `max_completion_tokens`, active/default reasoning omits unsupported sampling temperature, and tool calls with GPT-6 default reasoning use the Responses API. Explicitly disabled reasoning stays on Chat Completions and retains configured temperature.

## 0.7.4 — 2026-09-23

- Bump agent wiring to v17 and add a packaged classification recipe covering explicit provider/model selection, defaults, thresholds, and cost recording. All agent formats link the recipe and decision provider instruction indexes; refresh existing apps with `plumbus init --patch --agent all`.

- Let `ctx.ai.classify()` select a registered text or decision provider with optional `provider`/`model`. TypeSafe/Laya classification batches probability questions and returns labels meeting `threshold` (default 0.5), sharing decision validation, security, budgets, cancellation, and one `classify` cost record. Existing calls keep their generative default.

- Audit 20 decision integration failure scenarios with 30 unit/integration/real-HTTP regression cases. Snapshot billing context and isolate ledger observers from caller results. Share one cost-record ID/timestamp between the tracker and persistence hook.

- Add `ctx.ai.decide()` over the shared decision contract, with per-call cost/usage records, tenant/actor attribution, named definitions, security checks over state and questions, budgets, and cancellation forwarding.
- Wire explicit `app/server.ts` decision registration and `app/decisions/` discovery into API and workers. Preserve decision feature flags through service wrappers and add decision responses to `mockAI`.
- Reuse `onAICostRecorded` for successful and failed decision calls, preserving unknown cost as null and retaining known billed metadata after invalid provider answers.
- Depend on `@plumbus/ai-decision@~0.2.2`; vendor adapters remain optional. Keep typecheck fixtures out of production compilation.

## 0.7.2 — 2026-09-23

- Add `claude-opus-5-5` standard pricing: $4 input, $0.20 cached input, $5 five-minute cache writes, and $20 output per million tokens, with no long-context surcharge. Rechecked earlier Opus rates against Anthropic's pricing on 2026-09-23.

- Add standard pricing for `gpt-6-sol` ($2 input / $0.20 cached input / $10 output per MTok) and `gpt-6-luna` ($0.10 / $0.01 / $0.50), including cache writes and the full-request long-context premium above 272K input tokens. Verified against OpenAI documentation on 2026-09-23.

- Support explicit same-call final-answer schema validation with native tools and forward the schema on OpenAI Chat Completions/Responses; malformed output is not retried.
- Install alongside `@plumbus/chat@0.2.2` to use prompt-schema validation for structured custom-agent output. Existing core `0.7.x` peer ranges are unchanged.

## 0.7.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.7.0.

## 0.7.0 — 2026-09-10 — security hardening and fixed pricing

### Upgrade boundary

- This release is an explicit minor-line upgrade. Previous caret ranges exclude it; install the coordinated core 0.7.x family and follow the [migration checklist](../../docs/upgrading-security-release.md). Packages publish to npm’s default `latest` dist-tag.

### Agent instructions

- Bump `AGENT_WIRING_VERSION` from 14 to **16**. Every generated agent format now points to the packaged security release checklist, including inline mode. `plumbus init --patch` upgrades existing managed blocks while retaining app-owned instructions.
- Update packaged auth, audit, RAG, cost, MCP, flow, and deployment guidance to match this release. Sol uses a bundled date-based price window; no runtime price fetching is introduced.

### Fixed

- Bind AI retrieval and accounting to each execution identity; enforce exact RAG tenant namespaces and fail closed on invalid flow auth snapshots.
- Record successful/retried AI spend, reject malformed numeric accounting, and enforce configured budgets when prior prices are unknown. Preserve provider-supplied zero costs and local providers without dollar caps.
- Apply configured redaction to extraction/classification and explainability; substitute prompt values once.
- Reject shared development signing keys, non-expiring JWTs, SAML replay/correlation failures, ambiguous cookies, unsafe scaffold paths, and malformed queue envelopes. Bound JWKS refreshes and billing fetches.
- Make safe HTTP errors unconditional and audit writes idempotent across retries. Keep MCP worker completion compatible with the dependency-object API during rolling upgrades.

### AI pricing and accounting

The fixed OpenAI/Anthropic catalog was refreshed on September 10. The following are changes to the framework's standard-tier estimates; all rates below are **USD per 1 million tokens**, with input/output listed in that order.

| Model | Previous catalog | 0.7.0 catalog |
| --- | --- | --- |
| `gpt-5.6-sol` | $5 / $30 | $4 / $20 before November 22 UTC; $5 / $30 from the cutoff |
| `gpt-6-astra` | Not cataloged | $10 / $50 |
| `gpt-5.6-cyber` | Not cataloged | $12.50 / $75 |
| `claude-fable-5-1` | Not cataloged | $10 / $50; cache reads $0.25 |
| `claude-mythos-5-1` | Not cataloged | $10 / $50; cache reads $0.25 |

- **Static Sol price window:** use $4 input, $0.40 cached input, and $20 output per MTok before `2026-11-22T00:00:00.000Z`; at and after the cutoff use the retained regular $5 / $0.50 / $30 rates. All values and the cutoff are bundled in code; lookups switch using the clock without fetching prices, scheduling jobs, or restarting. The `gpt-5.6` alias and supported dated names share the same window. Existing ledger rows are not repriced.
- **Cutoff interpretation:** [OpenAI documents](https://developers.openai.com/api/docs/models/gpt-5.6-sol) availability at least through November 21, 2026, not a guaranteed expiry. November 22 UTC is this framework's fallback policy. If OpenAI extends the promotion, estimates after that point can be higher until the bundled window is explicitly updated.
- **GPT-5.6 alias and long context:** `gpt-5.6` now resolves to Sol, including supported date-suffixed names. Above 272,000 input tokens, Sol uses 2× input/cache-read rates and 1.5× output rates ($8 / $0.80 / $30 during the special window; $10 / $1 / $45 afterward, for input/cache/output per MTok). The base rates apply at exactly 272,000 tokens. Cyber remains a separate catalog entry.
- **Sonnet 5 stays unchanged at $2 / $10.** Sonnet pricing has no date switch. No runtime pricing fetch is performed. Batch, Flex, and Fast mode pricing are not modeled.
- **Model-specific cache-read rates:** replace the blanket 10%-of-input assumption for the models below. Their base input/output rates are unchanged.

| Model | Previous cache-read estimate / MTok | 0.7.0 cache-read estimate / MTok |
| --- | --- | --- |
| `gpt-4.1` | $0.20 | $0.50 |
| `gpt-4.1-mini` | $0.04 | $0.10 |
| `gpt-4.1-nano` | $0.01 | $0.025 |
| `gpt-4o` | $0.25 | $1.25 |
| `gpt-4o-mini` | $0.015 | $0.075 |
| `o1` | $1.50 | $7.50 |
| `o3` | $0.20 | $0.50 |
| `o3-mini` | $0.11 | $0.55 |
| `o4-mini` | $0.11 | $0.275 |

- **Anthropic usage accounting:** normalized input includes cache-read and cache-write tokens, and streamed final usage retains them. Long-context threshold checks count cached tokens once rather than adding them twice. Preserve positive sub-microdollar estimates instead of rounding them to zero.
- **Manual update tooling:** parse standard/base-context tables, cache rates and footnotes, and effective-dated Anthropic rows; ignore missing prices and non-token units. It reads the effective bundled catalog directly, including Sol's active window, instead of maintaining a duplicate rate snapshot. Legacy entries absent from pricing pages are retained.
- **Free versus unknown:** provider-supplied zero costs remain supported, including with dollar budgets. Unpriced local providers still work without dollar caps; internal ledgers keep unknown costs as `null`, and configured dollar budgets reject unknown prior spend. Released numeric cost APIs remain compatible through the availability flags described below.

See [AI cost tracking and pricing](../../docs/ai/ai-integration.md) for provider overrides, usage normalization, and budget behavior. Bedrock pricing-file validation is documented separately in the [`@plumbus/ai-bedrock` 0.1.1 changelog](../ai-bedrock/CHANGELOG.md).

### Compatibility

- Preserve the released numeric contracts of `calculateModelCost`, generation results, tool-loop totals, and RAG embedding callbacks. Added `estimateModelCost`, `costAvailable`, and `aggregatedCostAvailable` distinguish unknown prices. Framework ledgers still record unknown prices as `null`; configured dollar budgets reject them. Custom ledgers must honor availability flags.
- Finite JWT lifetimes remain issuer-controlled unless `maxTokenLifetimeSeconds` is explicitly configured. `signJwt` still defaults to 24 hours.

### Security migration notes

- This is not a universal drop-in upgrade: configure real authentication credentials; regenerate JWTs without expiry; supply SAML request correlation or explicitly opt into unsolicited assertions; restart/review snapshot-less flows; and ensure audit persistence works. Generic 403/5xx responses no longer disclose private diagnostics.
- No new database schema is introduced. Existing audit/flow/task tables must already be migrated for the current framework line.
- Deploy the updated versions of any installed MCP/chat/voice/API add-ons with core. See [the release migration guide](../../docs/upgrading-security-release.md).

## 0.6.19 — 2026-09-01 — OpenAI reasoning tool-call transport

### Fixed

- **OpenAI reasoning with function tools.** OpenAI caller-tool requests use the Responses API when reasoning is active, when a GPT-5.6 model uses its default reasoning, or when continuing an existing Responses tool round. Stateless continuations request and replay encrypted reasoning output. Explicit disabled reasoning and all compatible non-tool requests retain the existing Chat Completions transport.

## 0.6.18 — 2026-09-01 — provider-aware tool-call AI configuration

### Added

- **Per-call AI provider/model override.** `generate`, `generateWithUsage`, and `streamGenerate` accept `provider` and `model` without changing the registered prompt or global default.
- **Provider-neutral reasoning contract.** `AIReasoningConfig` expresses `disabled`, `effort`, or token `budget` intent. Built-in OpenAI and Anthropic adapters translate the intent to native fields and reject adapter-level incompatibilities with `AIInvalidRequestError`. Custom providers implement the same contract in their own `AIProviderAdapter`.
- **Reasoning capability metadata.** Adapters can expose supported reasoning modes/efforts through `AIProviderCapabilities`.
- **Provider tool continuation state.** Anthropic thinking/redacted-thinking blocks are carried opaquely across tool-result rounds so the Messages API receives the original assistant content unmodified.

### Changed

- Reasoning wire translation lives exclusively in provider adapters. Chat and application code pass intent and contain no provider payload fields or model-name compatibility branches.

### Compatibility

- The exported legacy `ReasoningEffort` remains exactly `'low' | 'medium' | 'high'` and keeps its OpenAI-only behavior. New levels, disabled mode, and Anthropic thinking require the new `reasoning` property.
- Anthropic requests without the new `reasoning` property keep the previous `temperature: 0.7` default and continue to ignore legacy `reasoningEffort`.

## 0.6.17 — 2026-08-16 — `plumbus e2e` server lifecycle hardening

### Changed

- **`AGENT_WIRING_VERSION` bumped to 14.** `plumbus init` references `@plumbus/voice/instructions/continuous-sessions.md` (talk-over re-queue, stitched transcripts, sentence chunker, opt-in backchannel). Pointers are inert when `@plumbus/voice` is not installed. Run **`plumbus init --patch`** on existing projects to refresh the managed wiring block.

### Fixed

- **Empty provider API-key placeholders no longer crash worker boot.** A dotenv line like `AI_ANTHROPIC_API_KEY=` (present but empty, often left alongside a model var) used to produce a provider slot that 0.6.16's boot-time key validation then rejected — `AI provider "anthropic" requires apiKey` before the worker could start. Env discovery now treats an empty key as "slot not configured" and skips it, matching ≤0.6.15's effective behavior. Keyless Bedrock slots are unaffected (separate region-keyed reader).

- **`plumbus e2e` can no longer orphan the frontend dev server on interruption.** The auto-started `next dev` runs as a detached process group, and cleanup previously lived only in a `finally` block — Ctrl-C/SIGTERM on the CLI (the detached group never receives the terminal's signal) or a SIGKILL/crash left an immortal dev server compiling and watching until reboot (reproduced 2026-08-16). Now: SIGINT/SIGTERM/SIGHUP handlers kill the server group before exiting; a tiny detached watchdog reaps the group if the CLI vanishes without cleanup (SIGTERM, then SIGKILL after a 5 s grace; it self-exits when the group is gone); and vitest runs via async `spawn` instead of `execFileSync` so a blocked event loop can't defer the handlers. Normal shutdown is unchanged and verified sufficient: the whole server tree stays in the spawn group and exits within ~3 s of the group SIGTERM.
- **Port preflight** — the command fails fast with cleanup guidance when the target port is already in use (orphaned previous run or a concurrent checkout), instead of silently running the suite against a foreign server and reporting a bogus green (reproduced 2026-08-16 with two checkouts sharing one port).
- **Dev-server heap cap** — the server spawns with `NODE_OPTIONS=--max-old-space-size=4096` (skipped when the caller already sets a cap) plus `NEXT_TELEMETRY_DISABLED=1`. A runaway compile now fails the run loudly instead of pushing the machine into memory-pressure thrash.

## 0.6.16 — 2026-08-12 — Amazon Bedrock provider + agent wiring v13

### Added

- **Amazon Bedrock provider slot** — `createProviderAdapter('bedrock', …)` dynamically loads optional peer `@plumbus/ai-bedrock` (`0.1.x`). Env discovery: `AI_BEDROCK_REGION` (or `AI_BEDROCK_ENABLED` + `AWS_REGION`), `AI_BEDROCK_MODEL`, `AI_BEDROCK_EMBEDDING_MODEL`, `AI_BEDROCK_PRICING_FILE`, timeouts/limits.
- **Provider-supplied AI cost** — optional `cost` on `ProviderResponse` and stream `done` / `usage` events. `createAIService` prefers adapter cost when set (Bedrock package-owned pricing); otherwise uses `calculateModelCost` against the OpenAI/Anthropic catalog.
- **`AIProviderConfig`** — added `region`, `pricingFilePath`, `embeddingModel`, `pricingCacheTtlMs` for Bedrock-style providers. `apiKey` stays a required `string`, so `config.ai.apiKey` still assigns to `string` in existing app bootstrap.
- **`AIProviderSlotConfig`** — new exported type accepted by `createProviderAdapter`: identical to `AIProviderConfig` but with optional `apiKey`, so keyless providers (Bedrock uses the AWS credential chain) need no placeholder key. An `AIProviderConfig` remains assignable to it, so existing calls are unaffected. Env discovery sets `apiKey: ''` on the Bedrock slot.

### Changed

- **`AGENT_WIRING_VERSION` bumped to 13.** `plumbus init` references `@plumbus/ai-bedrock/instructions/pricing.md` (AWS Price List URLs, curl, normalize, ConfigMap) alongside framework + README. Pointers are inert when the package is not installed. Run **`plumbus init --patch`** on existing projects to refresh the managed wiring block.
- **OpenAI SSE stream parser** — when a chunk carries both `content` and `finish_reason` (Bedrock Mantle / some OpenAI-compatible proxies), emit the content delta before `done` so streamed text is not dropped.

## 0.6.15 — 2026-08-10 — migrate rollback hardening + model pricing sync

### Fixed

- **`plumbus migrate rollback` / `rollbackLastMigration`** — history-only rollback is now explicit and safer:
  - Deletes the newest `__drizzle_migrations` row by **id** (not hash), so duplicate hashes cannot wipe unrelated history.
  - Ensures the history table exists first, so an never-migrated database reports `no_migrations` instead of failing on a missing relation.
  - Resolves the journal **tag** best-effort when the SQL file is still present; missing journal/files no longer fail the rollback.
  - Return value is now `MigrationRollbackResult` (`rolledBack`, `hash`, `tag`, `status`). CLI `--json` also reports `"schemaReverted": false` — Drizzle has no down-migrations, so schema objects are not reverted.

### Changed

- **Model pricing catalog** refreshed (2026-08-06 sync): corrected `gpt-5.6-terra` / `gpt-5.6-luna` rates; added specialized OpenAI entries (`chat-latest`, `gpt-5.3-chat-latest`, `gpt-5.2-chat-latest`, `gpt-5.3-codex`, `gpt-5.5-cyber`, `gpt-5-search-api`) and `claude-opus-5`. Standard-tier / short-context rates only; `claude-sonnet-5` introductory pricing noted through 2026-08-31.

## 0.6.14 — 2026-08-03 — AI reasoning, text-mode outputs, Claude agent wiring

### Added

- **`@plumbus/core/errors`** — browser-safe export of `PlumbusError`, `ErrorCode`, and related error helpers. Client packages (e.g. `@plumbus/voice-livekit/client`) must import from this subpath, not the package root — the root pulls the CLI (drizzle-kit / migrate) into the browser graph and breaks Next/Turbopack client builds.
- **`ModelConfig.reasoningEffort`** (`'low' | 'medium' | 'high'`) — optional prompt / override / env-resolver field. OpenAI adapter sends `reasoning_effort` **only when set** (o-series / gpt-5 family); providers without an equivalent ignore it. Misconfigured models that reject the parameter fail loudly (HTTP 400) rather than silently degrading.
- **Bare `z.string()` prompt outputs** — treated as text mode (same contract as single-string-field objects such as `z.object({ content: z.string() })`) for both `generate` and `streamGenerate`, so plain-text prompts do not force JSON / structured-output validation fallbacks.
- **`plumbus init --agent claude`** — writes `CLAUDE.md` from the same generator as `AGENTS.md` (identical body; Claude-specific title and wiring marker). Default `plumbus init` / `--agent all` now includes `claude` alongside `copilot`, `cursor`, and `agents-md`. Claude Code reads `CLAUDE.md` natively and does not load `AGENTS.md`. `plumbus doctor` freshness checks cover generated `CLAUDE.md` the same way as `AGENTS.md`. Run `plumbus init` or `plumbus init --patch` on existing projects to create the file.

### Fixed

- **Flow lease heartbeat** — transient `extendLease` / audit failures during the heartbeat interval are logged and retried on the next tick instead of surfacing as unhandled rejections or incorrectly taking the lease-lost path.

## 0.6.13 — 2026-07-26 — agent wiring version 11

### Changed

- **`AGENT_WIRING_VERSION` bumped to 11.** `plumbus init` now references the five optional voice provider add-on instruction files (`@plumbus/voice-deepdub`, `-soniox`, `-elevenlabs`, `-minimax`, `-livekit`). Pointers are inert when those packages are not installed. Run **`plumbus init --patch`** on existing projects to refresh the managed wiring block. `plumbus doctor` reports files below version 11 as stale.
- **`plumbus voice worker`** dynamically imports `@plumbus/voice-livekit` for agent-dispatch / join-room (no longer calls `loadVoiceAddons` / LiveKit helpers on `@plumbus/voice`).

### Notes

Pairs with `@plumbus/voice` **0.4.0** hard provider-package breakout (explicit `*_REGISTRATION`, transport-agnostic `/token`) — see `docs/upgrading-voice-provider-packages.md`.

## 0.6.12 — 2026-07-26 — agent wiring version 10

### Changed

- **`AGENT_WIRING_VERSION` bumped to 10.** The `@plumbus/auth` instruction pointers generated by `plumbus init` now describe **invitation-only admission via `loginContext`** — so a coding agent asked "the invite flow needs user context, but an invite has no user yet" is routed to `node_modules/@plumbus/auth/instructions/resolvers.md` instead of inventing a workaround. The `configure-runtime.md` pointer mentions the optional `loginContext` step. Requires `@plumbus/auth` **0.1.1+** for the referenced sections; the pointers are inert when auth is not installed.
- Run **`plumbus init --patch`** on existing projects to refresh the managed wiring block. `plumbus doctor` reports files below version 10 as stale and recommends the safest follow-up command.

### Notes

No runtime, API, or wire-format change — the bump only affects generated agent wiring files and the freshness check that reports them. Projects that skip the patch keep working; their agent wiring simply describes the auth resolver pointers as before.

## 0.6.11 — 2026-07-26 — provider-native tool calling

### Added

- **Provider tool protocol** — `AITool`, `AIToolChoice`, `AIToolCall` (discriminated on `argumentsStatus`), `AIToolExecutionOptions`, and `AIProviderCapabilities`. `ChatMessage` is now a union (`user` | `assistant` with optional `toolCalls` | `tool`); the existing `user`/`assistant` construction forms are unchanged.
- **Adapter caller tools** — `createOpenAIAdapter` and `createAnthropicAdapter` implement caller tools natively (OpenAI `tools`/`tool_calls`; Anthropic `tool_use`/`tool_result` + `input_schema`). `AIProviderAdapter.capabilities` is optional; an adapter that omits it is treated as declaring every capability `false`.
- **`generateWithUsage` result overloads** — no-tool callers keep the flat `AIFinalGenerateResult<T>` with unconditional `.data`; tool-enabled config returns the discriminated `AIToolEnabledGenerateResult<T>` (keyed on `finishReason`). `AIGenerateResult` is preserved as a back-compat alias of the flat result; `finishReason` is an additive field existing consumers may ignore.
- **`runToolLoop`** (`src/ai/tool-loop.ts`) — bounded request→tool→observe loop for capability authors. Default `maxRounds` 8, hard maximum 20; the exhausted-loop final request omits **both** `tools` and `toolChoice`. Invalid-argument calls are never executed and surface as a `tool_arguments_invalid` observation.
- **`EntityIndexDefinition.unique`** — `indexes` accepts the legacy `string[][]` form or `{ columns, unique? }`. Additive; existing entity index declarations are unchanged.
- **`FlowService.describe()`** — returns a `FlowDescription` (flow name, input JSON schema, input-schema hash) so callers such as `@plumbus/chat` can bind flows as provider-native tools without reaching into flow internals.
- **`safeJsonStringify`** (exported) — best-effort JSON serialization that never throws (handles circular refs / non-serializable values), used for tool observations and structured logging. **`AIInvalidRequestError`** (exported) — structured `PlumbusError` subclass for provider-rejected/invalid AI requests; existing `catch` blocks are unaffected.
- **`normalizeFinishReason`** — TIER-1 export that maps provider-specific finish reasons onto the framework's canonical set, so tool-loop callers can branch on one vocabulary across adapters.
- **`Repository.updateWhere` (optional conditional/CAS update) + transaction-capable write path** — `Repository` gains the optional `updateWhere` method returning `ConditionalUpdateResult`, surfaced to `@plumbus/chat` for atomic lease-based session mutations. `updateWhere` is **optional** on the `Repository` interface, so pre-existing custom `Repository` implementations still compile; stores that lack it fail closed with `chat.storage_unsupported` — raised on the first turn or confirm that needs a conditional write, not at process start — rather than silently losing conditional semantics.

### Notes

All changes are additive and stay within the `0.6.x` line. Declared add-on peers remain satisfied (`@plumbus/chat` / `@plumbus/chat-ui` keep `0.5.x || 0.6.x`; `@plumbus/voice` keeps `0.6.x`). **`@plumbus/chat` 0.1.11 requires this core line in practice** (≥ 0.6.11) for the tool protocol and `updateWhere` path. No install-time or wire-format break for callers that stay on older chat.

## 0.6.10

### Fixed

- **OpenAI `gpt-5.5+` temperature** — the OpenAI adapter no longer sends `temperature` for `gpt-5.5` and later models (including `-pro` and dated snapshots). Those models only accept the API default (`1`); sending Plumbus's `0.7` default (or any other value) caused HTTP 400 `unsupported_value`. Earlier `gpt-5` lines such as `gpt-5.4-mini` still receive the configured temperature. `max_completion_tokens` mapping for the broader `gpt-5*` / `o*` family is unchanged.

## 0.6.9

### Added (M5 — authentication contract)

- **Request-authentication contract** — `AuthenticationRequest`, `AuthenticationResult`, `RequestAuthenticator`, `wrapAuthAdapter`, and `createCompositeRequestAuthenticator` with bearer-over-cookie precedence.
- **`HttpAuthenticationRuntime`** — optional `createServer({ authenticationRuntime })` seam for session/OIDC packages.
- **`AuthContext.providerId`** — configured provider registration id for multi-provider mechanisms.
- **`AuditWriter`** — injectable audit sink with `createDatabaseAuditWriter`.
- **`parseCookieHeader` and `parseDurationToMs`** — shared HTTP cookie parsing and duration normalization utilities.
- **Migrate `app/schemas/` seam** — `discoverResources` collects extra Drizzle tables for migration generation.
- **`unauthorized` error code** — `UnauthorizedError` maps to HTTP 401.

### Added (M6 — auth packages, docs, agent wiring)

- **`@plumbus/auth` and `@plumbus/auth-cognito` publish steps** — CI publishes both packages after `@plumbus/core`.
- **`docs/auth/`** — full OIDC session runtime documentation (getting started, configuration, providers, CSRF, Cognito, security, testing, migration, deployment).
- **Consumer AI guidance includes auth** — `plumbus init` wires `@plumbus/auth/instructions/*` and `@plumbus/auth-cognito/instructions/*`. `AGENT_WIRING_VERSION` bumped to **9**. Run `plumbus init --patch` on existing projects.

### Changed

- **`auth.secret` no longer required** when a custom `authAdapter` or `authenticationRuntime` is supplied (§22.4).

## 0.6.8

### Added

- **`Repository.aggregate()`** — compute `SUM` / `AVG` / `MIN` / `MAX` / `COUNT` / `COUNT(DISTINCT)` in the database, optionally with `GROUP BY`, instead of loading rows to reduce in memory. Filtering reuses the exact `findMany`/`count` semantics (the `query` equality arg plus `dateFilters`/`search`/`in`/`notEq`), and tenant scoping, soft-delete, and encrypted-field guards all apply. Without `groupBy` it returns one grand-total row (even over an empty scope, where `SUM` is `0`); with `groupBy`, one row per matching group. `orderBy` accepts group columns or aggregate aliases (e.g. `sum_cost`); `limit` is clamped to 1–1000. New public types: `AggregateOptions`, `AggregateRow`, `AggregateValue`. The in-memory test repository (`createInMemoryRepository` / `createTestContext`) mirrors the semantics exactly, so `aggregate()` is unit-testable without a database. Additive and backward compatible — existing repository callers are unaffected, and the release stays within the `0.6.x` line so `@plumbus/ui`/`chat`/`voice` peer ranges remain satisfied.

## 0.6.7

### Added

- **Model pricing catalog** — `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `claude-fable-5`, `claude-mythos-5`, `claude-opus-4-8`, and `claude-sonnet-5` (introductory rate through August 2026).

### Changed

- **`update-model-pricing` fetch script** — parses OpenAI flagship tables with a five-column layout (`input`, `cached`, `cache writes`, `output`); diff output now says "not parsed from page" instead of implying models were removed.

## 0.6.6

### Breaking behavior changes

- **`plumbus translation status` exit code** — exits non-zero when any locale is incomplete (including `--json`). Previously incomplete locales printed a warning but exited 0. Aligns with docs that already recommend wiring the command into CI; update scripts that assumed exit 0.

### Added

- **`computeStatus` / `formatTranslationStatus`** — shared translation coverage util (exported from `@plumbus/core`); used by `plumbus translation status` and `plumbus ui generate`.
- **`plumbus ui generate --skip-locale-parity`** — by default, generate refuses incomplete locale coverage (`exit 1`); the flag warns and continues.

### Changed

- **`plumbus ui generate` / `ui nextjs`** — no longer mirror modules into `.plumbus/generated/ui` when writing to a real frontend out-dir. That path remains only the last-resort default when no frontend directory is detected (or when `--out-dir` points there explicitly).

## 0.6.5

### Breaking behavior changes

Contract-first defaults — no framework-wide legacy mode. Escape hatches are per-app opt-outs; see [Migration stance](../../docs/upgrading-contract-alignment.md#migration-stance-locked).

- **Transactional outbox default ON (A1)** — `action` and `eventHandler` capabilities now run handler + output validation inside a single database transaction so entity writes and `ctx.events.emit()` outbox rows commit or roll back together. Auto-excluded: `kind: 'job'`, `effects.ai: true`, non-empty `effects.external`. Nested failures inside an active transaction re-throw to roll back the parent scope; `ctx.flows.start()` and `ctx.jobs.enqueue()` inside a transaction defer until commit (pre-allocated ids). Nested success capability audits defer until commit. Opt out globally with `execution.transactionalOutbox: false` (or `PLUMBUS_TRANSACTIONAL_OUTBOX=false`), or per capability with `transactional: false`. Migration: [Upgrading for contract alignment](../../docs/upgrading-contract-alignment.md#1-transactional-outbox-default-on-a1).

- **`plumbus api validate` governance signals are advisory** — the command exits 1 only on hard contract findings (manifest, policy, path params, fixtures). Governance rule signals are printed but no longer fail the command unless you pass `--fail-on-governance`. Aligns with the advisory-only governance model. Migration: [Upgrading for contract alignment](../../docs/upgrading-contract-alignment.md#2-plumbus-api-validate-and-governance-signals-a4).

- **AI security `mode: 'block'`** — when `aiProviders.security` or `AI_SECURITY_*` env is configured and `mode` is `block`, classified fields at the warn threshold abort the AI call instead of being redacted. Without explicit security config, classified fields are not scanned. Migration: [Upgrading for contract alignment](../../docs/upgrading-contract-alignment.md#12-ai-security-mode-block-vs-redact-a2).

### Added

- **`aiProviders.security` (opt-in)** — `AISecurityConfig` on multi-provider AI config (`mode`, `warnThreshold`, `redactThreshold`, auto-populated `entities` from the entity registry when security is enabled). Wired through server, worker, and MCP bootstraps only when configured.

- **Structured log masking (A18)** — `maskKeys` on `StructuredLoggerConfig`, exported `getMaskedFields` / `collectMaskedFieldsFromEntities`, and `withLogMasking()` wrapper. Bootstraps derive mask keys from entity field metadata (`maskedInLogs` and sensitive classifications). Redacted values use `***MASKED***` (deep/nested key walk).

- **Consumer encryption key wiring** — API server, worker pool, flow-runner, and event/job consumer contexts pass `PLUMBUS_ENCRYPTION_KEY` into `wireContextDependencies` so `encrypted: true` fields decrypt in handlers.

- **`ctx.jobs.enqueue`** — when `jobQueue` is configured on `createServer`, handlers can enqueue job capabilities via `ctx.jobs.enqueue(name, input)`; calls inside a transactional outbox defer until commit (same as `ctx.flows.start`). Returns a pre-allocated job id immediately so handlers can `await` without deadlocking the transaction; the queue write runs after commit.

- **Structured data/AI errors** — repository tenant/RETURNING failures, encryption config/payload errors, job dispatch validation, and AI security/budget blocks now throw `PlumbusError` subclasses with stable `code` values.

- **ServerConfig.logger** — custom loggers passed to `createServer()` are now used for per-request `ctx.logger` (with masking), not only bootstrap messages.

- **Field encryption at rest (A3)** — AES-256-GCM via `PLUMBUS_ENCRYPTION_KEY`; repository encrypts/decrypts `encrypted: true` string fields with plaintext fallback for legacy rows.

- **Per-request locale resolution (A17)** — `resolveRequestLocale()` in the route generator reads `plumbus-ui-locale` cookie then `Accept-Language`; resolved locale is passed on `DependencyOptions` into `ctx.translations`.

### Behavior fixes

- **Encrypted-field queries rejected** — when `PLUMBUS_ENCRYPTION_KEY` is set, `findMany`/`count` filters, `orderBy`, and `dateFilters` on `encrypted: true` fields throw `DataValidationError` instead of silently matching or sorting ciphertext.

- **Deferred post-commit isolation** — post-commit flow/job/audit callbacks catch and log failures individually so a throwing deferred start does not fail the already-committed capability or skip remaining deferred work.

- **Audit-record masking** — repository audit payloads use deep masking with token `***` (structured logs remain `***MASKED***`).

- **Nested capability audits** — failure audits record immediately inside nested transactions; success audits defer until parent commit.

- **Deferred flow ids** — `ctx.flows.start()` inside a transaction returns the same execution id created after commit.

- **LLM inside open transaction** — first nested invoke of an `effects.ai: true` capability inside an active transaction emits a one-time `ctx.logger.warn` that the parent transaction is held open for the LLM call.

- **HTTP event causation** — capability-triggered HTTP emits restore dynamic `causationId` from the executing capability.

- **`plumbus mcp serve` logs** — capability request logs are structured JSON at `info` minimum level (debug suppressed).

- **`maskedInLogs` in structured log metadata (A18)** — capability request loggers redact masked entity field names in metadata (token `***MASKED***`, nested objects included). Escape hatch: custom logger without `maskKeys`, or omit sensitive keys from metadata.

- **`encryptFieldValue('')` round-trip** — empty plaintext no longer produces an undecryptable ciphertext blob.

- **Invalid `AI_SECURITY_*_THRESHOLD` env values** — bogus thresholds are ignored with a startup warning instead of matching every classified field.

## 0.6.4

### Added

- **`defineTranslation()` typecheck key consistency** — for literal / `as const` message catalogs, TypeScript now rejects locales that do not share the same key set (native diagnostics on the locale attribute). Runtime import-time validation is unchanged. Apps with existing key drift may start failing `tsc` even though they still throw at import time today.

## 0.6.3

### Added

- **`QueryOptions.search`** — OR-of-ILIKE across named entity columns for free-text search (usable via `findMany`/`count`). LIKE metacharacters (`%`, `_`, `\`) in the term are escaped, so the term matches literally rather than as a wildcard pattern.
- **`QueryOptions.in`** — SQL `IN` filter (empty arrays ignored).
- **`QueryOptions.notEq`** — SQL `<>` filter. Under SQL three-valued logic, rows whose column is `NULL` are excluded (matching `<>` semantics); the in-memory test repository mirrors this.
- **Multi-column `QueryOptions.orderBy`** — now accepts a `string` (unchanged) or an array of `{ column, dir? }` sort specs. A spec that omits `dir` falls back to the top-level `orderDir` (then defaults to `desc`).
- **`count`** options widened to accept `search`/`in`/`notEq` so totals match filtered `findMany` queries.
- **`createInMemoryRepository` parity** — the in-memory test double applies `search` (literal, case-insensitive), `in`, `notEq` (NULL-excluding), and multi-column `orderBy` with the same semantics as the SQL repository.
- **`plumbus ui generate --server-locale-cookie`** — pass-through to `@plumbus/ui` for opt-in server-side locale resolution from the `plumbus-ui-locale` cookie.

Additive and backward-compatible: no methods were added to or removed from the public `Repository` interface, and existing `findMany`/`count` behavior is identical for callers that do not pass the new option keys.

## 0.6.1

### Added

- **`plumbus translation new --locale-folders`** — scaffold per-locale message files under `app/translations/en/` and `app/translations/he/` with a thin `defineTranslation()` assembler.
- **`plumbus ui generate --split-locale-bundles`** — pass-through to `@plumbus/ui` to emit per-locale i18n bundles under `i18n/locales/`.

## 0.6.0

### Breaking

- **`AICostRecord.operation` union widened** — the type now includes `transcribe`, `synthesize`, and `transport` in addition to `generate`, `extract`, `classify`, and `embed`. Update exhaustive `switch` statements, persisted filters, and dashboards that assume the previous four-value union.

### Added

- **Voice/media cost operations** — `AICostRecord.operation` now also supports `transcribe`, `synthesize`, and `transport`, and cost rows can carry optional `mediaUsage` (`audioInputSeconds`, `audioOutputSeconds`, `characters`, `connectionMinutes`, `participantMinutes`).
- **`ctx.ai.recordProviderCost(entry, costContext?)`** — public AI service method for recording provider-side spend when a workload does not flow through `generate*`, `extract`, or `classify` (for example STT/TTS/realtime transport). It uses the same in-memory tracker and `onAICostRecorded` hook path as text AI calls.
- **`ctx.ai.checkProviderCostBudget({ estimatedTokens?, estimatedCostUsd? })`** — pre-check shared daily/per-request budgets before voice/media provider work.
- **Media-aware budget pre-checks** — `CostTracker.checkBudget()` now accepts `estimatedCostUsd` so voice/media layers can pre-check shared daily USD caps before opening a session or issuing a provider call.

### Upgrading

- Voice/media integrations should call `ctx.ai.recordProviderCost(...)` instead of importing AI-service internals or maintaining a separate ledger path.
- See [`docs/ai/ai-integration.md`](../../docs/ai/ai-integration.md#upgrading-to-plumbuscore-060) for ledger and budget migration notes.

## 0.5.0

### Added

- **Workers and queues runtime** — unified bootstrap with `PLUMBUS_RUNTIME_ROLE` (`all`, `api`, `worker`), three logical queues (`events`, `flows`, `jobs`), and `plumbus worker start` for split deployments.
- **`job_executions` table** — durable job status, auth snapshot at dequeue, and `GET /api/jobs/:jobId` for polling completion.
- **`eventHandler` auto-registration** — optional `trigger: { event, versionConstraint? }` on `defineCapability`; worker pool wires consumers when set. Manual `ConsumerRegistry` registrations still take precedence for the same id.
- **Optional peer dependencies** — `redis` (durable queues) and `cron-parser` (scheduled flow triggers); in-memory fallbacks with startup warnings when missing.
- **CLI** — `plumbus worker` (health/ready/metrics), `plumbus events` ops (replay, dead-letter), `plumbus flow dead-letter`.
- **Runtime exports** — `resolveRuntimeQueues`, `registerCapabilityConsumers`, `dispatchQueuedJob`, `createJobService`, `registerJobStatusRoute`, `RuntimeRole`, and related helpers.
- **Governance** — advisory rules for split deploy without worker, missing `trigger.event`, and job payload compatibility.
- **`effects.capabilities` + `ctx.capabilities.invoke`** — sanctioned synchronous capability-to-capability composition with declared dependencies, cycle detection, and runtime `dependencyViolation` enforcement.
- **Flow auth snapshot** — `flow_executions.auth_snapshot_json` stores the caller's `AuthContext` at start; step execution restores roles/scopes from the snapshot (not worker `system` auth).
- **`dependencyViolation` error code** — undeclared invoke targets, cycles, missing capabilities, and synchronous job invoke attempts return structured `400` errors with actionable metadata.

### Breaking

- **Canonical capability names only** — registry keys, flow `step.capability`, `effects.capabilities`, `ctx.capabilities.invoke`, generated `RegisteredCapabilityName`, `capability-graph.md`, and MCP manifest tool names use `<domain>.<capabilityName>` (e.g. `billing.approveRefund`). Short local names (`approveRefund`) are no longer valid references outside `defineCapability({ name })`.
- **Flow step auth** — user-triggered flows no longer auto-inject the `system` role on every step. Steps run under the stored auth snapshot; capabilities must list the caller's actual roles (or `public`) — not rely on implicit `system` elevation.
- **Job blocking in flows and invoke** — `kind: 'job'` capabilities cannot run synchronously inside flow steps or via `ctx.capabilities.invoke`; use job dispatch, events, or async consumers instead.
- **Handler `__runtime` invoker stripping** — `invokeCapability`, `resolveCapability`, and `invocationEmitScope` are no longer exposed on handler-visible `ctx.__runtime`; use `ctx.capabilities.invoke` only.

### Changed

- **Worker pool gating** — `plumbus dev` / `plumbus start` start background workers when the app defines events, `eventHandler` or `job` capabilities, or scheduled flows (not only event-triggered flows).
- **HTTP `kind: 'job'`** — when the API wires `jobQueue` (any job capability on `plumbus dev` / `plumbus start`, including `PLUMBUS_RUNTIME_ROLE=api` without a worker), routes return **202** with `{ data: { jobId, status: "accepted" } }` and enqueue via the jobs queue (previously ran synchronously with **200** because `jobQueue` was not wired on the server).
- **Job dispatch** — jobs publish to the dedicated **jobs** queue with a `JobQueuePayload` envelope, not the events queue.
- **Event handler security** — dequeue uses tenant binding from `event_outbox` (fail-closed); trusted replay via `plumbus events` ops.

### Upgrading

See `docs/upgrading-workers.md` in the Plumbus monorepo (not shipped in the npm `instructions/` bundle). Required steps for most apps:

```bash
plumbus migrate generate && plumbus migrate apply
```

Apps with `kind: 'job'` HTTP clients must poll `GET /api/jobs/:jobId` instead of expecting a synchronous **200** body. Split production deploys need Redis (`pnpm add redis`) and a `plumbus worker` process.

For canonical capability names, `effects.capabilities`, and invoke policy, see `docs/upgrading-capability-names.md` in the Plumbus monorepo (not shipped in the npm `instructions/` bundle). Consumer apps also ship `instructions/upgrading-0.5-capabilities.md` (agent-facing checklist). Summary:

1. Update flow `step.capability`, `effects.capabilities`, and `ctx.capabilities.invoke` strings to `<domain>.<name>`.
2. Run `plumbus generate` to refresh `RegisteredCapabilityName`, `mcp-manifest.json`, and `capability-graph.md`.
3. Run `plumbus verify` — `architecture.non-canonical-capability-reference` and related dependency rules flag stale references.
4. Run `plumbus migrate generate && plumbus migrate apply` if upgrading to the `auth_snapshot_json` column for flow executions.

### Developer experience

- **Consumer AI guidance — 0.5 capability upgrade** — new `instructions/upgrading-0.5-capabilities.md` (canonical names, invoke policy, flow auth snapshot, migration checklist). `plumbus init` wires it into Copilot, Cursor, and AGENTS.md. `AGENT_WIRING_VERSION` bumped to **7**. Run `plumbus init --patch` on existing projects.

### Non-breaking (default topology)

- `plumbus dev` and `plumbus start` default to **`PLUMBUS_RUNTIME_ROLE=all`** — API and workers remain colocated.
- In-memory queues remain the default when Redis is not configured.
- `eventHandler` capabilities without `trigger.event` behave as before (manual registration only).
- MCP job tasks without a durable Redis queue still execute in-process.

## 0.4.2

### Added

- **Partner API exposure** — optional `exposeAs: ['api']` and inline `api` metadata on `defineCapability` (operationId, method, path, stability, auth scopes, idempotency, test intent).
- **`@plumbus/api`** — optional peer dependency (version-locked `0.1.x`). Install with `pnpm add @plumbus/api` for manifest validation, OpenAPI/docs export, compatibility diff, test fixtures, and `registerApiRoutes()`.
- **CLI `plumbus api`** — `validate`, `generate openapi`, `generate docs`, `diff`, `test-fixtures validate`. Commands lazy-load `@plumbus/api` and print an install hint when the package is missing.
- **API governance** — advisory rules in `plumbus verify` for partner API surface (missing descriptions, public+test conflicts, etc.).
- **Consumer AI guidance includes partner API** — `plumbus init` wires `@plumbus/api/instructions/*` and `instructions/api.md`. `AGENT_WIRING_VERSION` bumped to **6**.
- **Flow docs** — convention for passing large payloads by reference through flow state (entity id, not inline blobs).
- **Ecosystem READMEs** — sibling packages (`@plumbus/mcp`, `@plumbus/ui`, `@plumbus/chat`, `@plumbus/chat-ui`, `@plumbus/knowledge-base`, `@plumbus/browser-extension`) patch-bumped so npm READMEs list `@plumbus/api`.

### Upgrading existing projects

After `pnpm add @plumbus/api`, refresh agent wiring if your project predates the current template:

```bash
plumbus init --patch --agent agents-md   # or: plumbus init --patch
plumbus doctor
```

### Non-breaking

- Capabilities without `exposeAs: ['api']` behave identically on convention routes and in tests.
- Upgrading `@plumbus/core` does **not** install `@plumbus/api`; install it explicitly when you want a partner-facing API.

## 0.4.0

### Added

- **MCP exposure** — optional `exposeAs: ['mcp']` and `mcp?: { description?, dangerous?, agentTags? }` on capabilities; validation when MCP-exposed; `isMcpExposed()` helper.
- **`@plumbus/core/mcp`** — `buildMcpManifest`, `renderSkillFile`; `plumbus generate` writes `mcp-manifest.json` and `skills/<domain>/<kebab>.md`.
- **`zodInputToJsonSchema()`** — exported from `@plumbus/core` for MCP/OpenAPI-style JSON Schema from Zod inputs.
- **`@plumbus/mcp`** — separate, optional runtime package. Declared as an optional peer dependency of `@plumbus/core` (version-locked `0.4.x`). Install with `pnpm add @plumbus/mcp` when you want to serve capabilities to AI agents; `@plumbus/core` works without it.
- **CLI `plumbus mcp`** — `serve` (stdio / HTTP), `generate`, `list-tools`. `serve` lazy-loads `@plumbus/mcp` and prints a friendly install hint if the package is missing.
- **`PlumbusConfig.mcp.agents`** — static agent token map for MCP auth (see `docs/mcp/agent-authentication.md`).
- **Governance** — advisory rule for MCP-exposed capabilities missing agent-facing descriptions.
- **Consumer AI guidance includes MCP** — `plumbus init` now wires a new `instructions/mcp.md` reference into Copilot, Cursor, and AGENTS.md so coding agents in consumer projects discover `exposeAs: ['mcp']`, `plumbus mcp serve`, and agent auth. Scaffolded capabilities include a commented-out MCP block as a discoverable next step. `AGENT_WIRING_VERSION` bumped to 3.

### Upgrading existing projects

If you ran `plumbus init` on an earlier version, your `.cursor/rules/`, `.github/copilot-instructions.md`, and `AGENTS.md` files were generated against `AGENT_WIRING_VERSION` 2 and do not reference the new MCP instruction. To pick up the MCP guidance (and any future framework-managed additions), run:

```bash
plumbus init --patch       # replaces only the Plumbus-managed block; preserves your edits outside the markers
# or
plumbus agent sync          # same as --patch plus refreshes .plumbus/briefs/project.md
```

Use `--dry-run` to preview, or `--force` to replace the entire file.

### Non-breaking

- Capabilities without `exposeAs: ['mcp']` behave identically on HTTP and in tests.
- Upgrading `@plumbus/core` does **not** install `@plumbus/mcp`; install it explicitly when you want MCP support.
- `plumbus init --patch` only replaces content between the `plumbus:agent-wiring` markers — user-written content outside those markers is preserved.

## Unreleased — security hardening

### Security

- **Flow conditions** use a sandboxed expression evaluator (`evaluateFlowCondition`) instead of `new Function` (no arbitrary JS).
- **`auth.internal` removed as a god-mode bypass** — flow engine uses the `system` role; capabilities must list `system` in `access.roles` (included in scaffold).
- **`define*()` outputs are deep-frozen** (nested plain objects/arrays); Zod schemas and handlers are not frozen.
- **HTTP/SSE errors** expose only whitelisted `metadata` keys (`field`, `hint`, `reason`, `docUrl`, `httpStatus`, `retryAfter`, …); internal errors return a generic message.
- **CLI `.env` load** only runs inside a Plumbus project (`config/app.config.ts` or `plumbus.config.*`).
- **AI env providers** limited to `openai` and `anthropic` only; local Ollama uses `AI_OPENAI_BASE_URL` (no URL validation).
- **`translation import`** rejects paths outside the project root.
- **Workers** no longer set `bypassTenantScope` when `tenantId` is absent.
- **JWT adapter** requires secrets ≥ 32 characters.
- **Hook failures** (`onCapabilityError`, `onAICostRecorded`, process error hooks) are logged instead of swallowed.

### Fixed

- AI explainability `validation.passed` reflects whether validation succeeded on the first attempt.
- `define*()` validation throws `PlumbusError` with `code: validation`.

### Developer experience

- **`AGENT_WIRING_VERSION` 4** — `plumbus init` references `@plumbus/knowledge-base/instructions/*` (conventions, defining-sources, providers, chat-integration, testing, README) alongside core, UI, and chat. Run `plumbus init --patch` to refresh existing agent wiring files.
- Centralized `ErrorHints` / `ErrorDocUrls` for flow conditions, tenant denials, and CLI messages.
- `DatabaseConnection` + `resolveDatabaseConnection()` used by `plumbus start` / `plumbus dev`.
- Migration snapshot parsing covered by unit tests (`migrate-snapshot-schema`).

### Migration notes

| Change | Action |
|--------|--------|
| Flow `if` expressions | Use `state.field` comparisons (`state.amount > 100`). `ctx.state.*` is normalized automatically. No method calls or arbitrary JS. |
| `AI_OLLAMA_*` / other `AI_*_API_KEY` | Use `AI_OPENAI_API_KEY` + `AI_OPENAI_BASE_URL=http://…/v1` |
| Capabilities called from flows | Ensure `access.roles` includes `"system"` |
| `auth.secret` shorter than 32 chars | Lengthen to ≥ 32 characters (HS256 key strength); `createJwtAdapter` now throws on shorter secrets |
| Custom `AI_*` providers in env | Only `openai` and `anthropic` are registered |
| Relying on missing `tenantId` + cross-tenant data in flows | Provide `tenantId` on flow execution or use `access.tenantScoped: false` for admin capabilities |

## 0.3.0

### Upgrade checklist

Read this before bumping to 0.3.0 — there is one mandatory step.

1. **Run migrations.** 0.3.0 adds `lease_owner` and `lease_expires_at` columns
   (plus a `flow_exec_lease_idx` index) to `flow_executions` to support
   lease-based claiming. Workers refuse to start until these exist; the
   startup preflight emits an actionable error pointing at this checklist.

       plumbus migrate generate
       plumbus migrate apply

2. **`AIIncompleteOutputError` is now thrown when a structured-output call
   hits `finish_reason === 'length'` / `'max_tokens'`.** Free-text prompts
   (no `responseSchema`, no `responseFormat: 'json'`) return the partial
   content as before — no behavior change. If you catch this error and
   re-issue with a higher `maxTokens`, no migration is needed.

3. **`AICostRecord` now carries `status` (default `'success'`) and an
   optional `fallbackUsed` boolean.** Reading code is unaffected. If you
   construct `AICostRecord` literals (custom tracker, test fixture), set
   `status` explicitly. The `operation` field keeps the original union —
   `'generate' | 'extract' | 'classify' | 'embed'` — so exhaustive
   `switch` statements continue to compile.

4. **New typed errors exported**: `AIValidationError`,
   `AIIncompleteOutputError`, `AIRefusalError`, `LeaseLostError`,
   `FlowCancelledError`. All extend `Error`; existing `catch` blocks are
   unaffected. The previous "AI output validation failed after N attempts"
   `Error` is now this typed subclass.

5. **Failed AI calls now count toward `dailyCostLimit`.** Sunk provider
   spend on validation-retry loops is real spend; tight ceilings may deny
   retries sooner on failure-heavy workloads. Set `dailyCostLimit` with
   headroom, or install `onAICostRecorded` to persist a ledger and tune.

6. **Default AI request timeout remains 120_000 ms.** Set
   `AIProviderConfig.requestTimeout` if your prompts need longer.

### Added

- `AICostContext` type (in `@plumbus/core` ai module barrel) — optional
  per-call billing metadata (`projectId`, `serviceArea`, `operationName`,
  `relatedEntityType`, `relatedEntityId`) you can pass to every
  `ctx.ai.generate*` / `ctx.ai.extract` / `ctx.ai.classify` /
  `ctx.ai.streamGenerate` call.
- `AIServiceConfig.onAICostRecorded` and
  `ServerConfig.onAICostRecorded(record, costContext, db)` hooks — fired
  after every AI call completes (success *or* failure) and the in-memory
  cost tracker has been updated. Use this to persist a ledger row per
  provider round-trip so sunk spend on retries is visible.
- `AICostRecord.status: 'success' | 'failed' | 'refused' | 'incomplete'`
  and `AICostRecord.errorMessage?: string` — new fields on cost records
  so failures are distinguishable from successes.
- `AICostRecord.fallbackUsed?: boolean` — set when the streaming call
  fell back to a non-streaming retry after the streamed output failed
  validation; both attempts are billed, so this flag is the signal for
  duplicate-billing detection.
- `AICostRecordInput` — explicit input type for `CostTracker.record`,
  keeps `status` optional so pre-0.3.0 call sites keep compiling.
- `AIValidationError` now carries `usage: TokenUsage`, `model: string`,
  and `provider: string` so failure-path cost recording knows what the
  provider actually billed across the retry loop.
- **`ChatMessage` type** and optional **`messages`** on `ctx.ai.generate`,
  `ctx.ai.generateWithUsage`, and **`ctx.ai.streamGenerate`**. When `messages`
  is a non-empty array of `{ role: 'user' | 'assistant', content }` turns,
  OpenAI and Anthropic adapters send the thread natively instead of folding
  everything into a single user message built from `prompt`. The rendered
  prompt description (`buildBasePrompt`) is merged into the provider **`system`**
  instruction so per-turn template context is preserved; `prompt` is not used
  as an extra user turn in that mode. Sub-agents and single-turn callers can
  omit `messages` unchanged.
- Lease-based flow claiming: workers atomically claim flow executions
  with `FOR UPDATE SKIP LOCKED`, hold a lease for the duration of the
  step, and recover crashed-worker rows via expired leases. New
  `flow_executions.lease_owner` / `lease_expires_at` columns.
- `FlowService.heartbeat()` — extends the current flow execution lease
  from inside a long-running step handler.
- `ExecutionContext.signal: AbortSignal` and `workerId: string` — set
  inside flow step execution; cooperative cancellation now flows from
  `flows.cancel()` (and lease loss) through to in-flight AI / HTTP calls.
- Lease-column preflight: `createWorkerPool().start()` probes
  `flow_executions` for the new columns and refuses to start with a
  clear migration prompt when they're missing. Also exported as
  `assertFlowLeaseColumns(db)` for direct use.

### Changed

- `costTracker.record(...)` now ALSO fires on the failure path when usage
  is known (e.g. via `AIValidationError.usage`). Previously the in-memory
  tracker only recorded successful calls, which under-counted sunk spend.
  Consumers who configured `budget.dailyCostLimit` will see failed-call
  tokens start contributing to the daily running total. Tight ceilings
  may deny retries sooner on failure-heavy workloads.
- `AIIncompleteOutputError` is thrown only when the request is in
  structured-output mode (`responseFormat: 'json'` or a `responseSchema`
  is set). Text-mode generations that hit `finish_reason === 'length'`
  return the partial content as in 0.2.x.
- `applyMigrations(config)` now returns `Promise<MigrationApplyResult>`
  (`{ applied, tags }`) instead of `Promise<void>`. Existing callers
  that ignore the return value are unaffected.

### Migration

For consumers upgrading from `0.2.x`:

1. Run `plumbus migrate generate` then `plumbus migrate apply` (mandatory —
   see Upgrade checklist item 1).
2. Existing `costTracker.record({ model, provider, usage, cost, ... })`
   calls without `status` keep compiling and default to `'success'`.
3. Existing `catch (err) { ... }` blocks reading `err.attempts`,
   `err.rawOutput`, or `err.validationMessage` from `AIValidationError`
   are unaffected — the new fields are additive.
4. Existing `ServerConfig` usages without `onAICostRecorded` are
   unaffected — the hook is optional, no hook installed = no behavior
   change.

To opt into the new failure-ledger persistence:

1. Pass `costContext: { projectId, ... }` on your `ctx.ai.*` calls.
2. Install `onAICostRecorded` in `createServer({ ... })` and write the
   `record` (with its `status`) to your persistent ledger.

For chat-style prompts (optional):

- Build `messages` from your transcript (roles `user` / `assistant` only)
  and pass it alongside `input` for template substitution. Ensure the
  **last** message is a `user` turn when the model should reply to the latest
  subject input. No code changes required for consumers that never pass
  `messages`.
