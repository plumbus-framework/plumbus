# @plumbus/core changelog

## 0.8.14 — 2026-12-31

Two fixes for apps that froze under a burst of work. No migration and no new options.

### Fixed

- **A burst of simultaneous write requests no longer freezes the app.** An action holds one PostgreSQL connection for its transaction while its audit rows are written on another. When as many actions arrived at once as the pool has connections (10 by default), none could finish, and the app stopped using the database until a restart, with or without Redis. All capability transactions on one connection pool now share a limit that leaves one connection free (9 at once by default), and the others wait their turn. This covers HTTP and MCP requests, chat, and a worker in the same process. To run more at once, set `database.poolEnforce: true` and raise `database.poolSize`. Loads that worked before run at the same speed; only with `audit.batched`, where a burst could use all 10 connections, does one fewer run at once.
- **A burst of slow event handlers without Redis no longer freezes the worker.** The in-memory queue starts every handler at once. With as many open transactions as the PostgreSQL pool has connections (10 by default), none could write its audit rows, and the app stopped using the database until a restart. Event handlers, jobs and flow steps now keep at most half the pool in open capability transactions, and the others wait their turn. Work without a transaction, such as AI calls, still runs all at once.

## 0.8.13 — 2026-12-30

Performance work across the runtime, CLI and workers, plus fixes. A patch release: new options are off by default, and no migration is required (the new indexes are optional).

### Added

- **`plumbus ui generate --lazy-locales`.** Bundles only the default locale with the client and loads others when shown (needs `@plumbus/ui` 0.9.3+). `--split-locale-bundles` output is unchanged.
- **`plumbus ui generate --query-cache-ttl <ms>`.** Adds validated non-negative integer pass-through (`queryCacheTtlMs`) to `@plumbus/ui` client generation.
- **Compiled server-side translation templates.** `TranslationRegistry` and `createTranslationService` lazily compile and cache ICU MessageFormat templates per locale and key, support exact `=N` plural selectors (`=0`, `=1`, `=-1`), invalidate caches automatically on `register()` / `registerAll()`, preserve `TranslationRegistry` subclass `t()` overrides and spies, and use own-property lookups (`Object.hasOwn`) so prototype placeholder names never leak `Object.prototype`.
- **Lazy CLI command loading.** `createCli()` registers command metadata via `registerLazyCommands()` and dynamically imports heavy command modules only when invoked, preserving full Commander command-tree parity, `--` pass-through arguments, and `plumbus test --all` delegation.
- **Batched outbox dispatch, queue `publishMany`, batched audit writes, and pending-job recovery batching.**
  - Batching applies to durable queues (Redis). With the in-memory queue, or a custom queue without `publishMany`, events are claimed, published and marked one at a time, and pending jobs are published one at a time, as in 0.8.12: such a queue starts a handler as soon as its event is published, and a whole batch would use up the database pool.
  - `createOutboxDispatcher` claims pending and due retry rows in a single `FOR UPDATE SKIP LOCKED` CTE, batches queue publishes via `EventQueue.publishMany`, throttles stale-claim recovery (`max(1000ms, claimTimeoutMs / 4)`), and drains full batches back-to-back only on durable queues (`queuesDurable: true` / `drainWhileFull: true`) while preserving `pollIntervalMs` pacing on non-durable in-memory queues.
  - Events are published in the order they were selected, also when many share a timestamp, and `stop()` on the worker pool waits (up to the shutdown timeout) for the running outbox poll to mark or release its rows before the queue and database close.
  - Every outbox finalization update (`dispatched`, `retry`, `dead_lettered`, and unattempted release to `pending`) is fenced by `status = 'processing' AND dispatched_at = claimTimestamp`; dead-letter transitions and `event_dead_letter` inserts run atomically in one transaction only for IDs matched by the fenced update; `dispatched`, `retry`, and `dead_lettered` DB updates are isolated; pre-publish lease and shutdown abort checks guard batch publishing; per-row fallback stops before `claimTimeoutMs` expires (75% budget) and releases unattempted rows; `plumbus_outbox_pending` counts actual `pending` + `retry` rows on a throttled interval; attempt audits are written as a batch before publishing and terminal outcome audits in `finally`.
  - `EventQueue.publishMany` on `createInMemoryQueue` and `createRedisQueue` (FIFO-preserving 500-envelope `LPUSH` chunks; partial chunk failures throw `QueueBatchPublishError` carrying `publishedCount` and `attemptedCount`, releasing unattempted tail chunks without consuming retries or dead-lettering). The optional `{ shouldContinue }` argument is checked before each chunk, so shutdown or claim-lease expiry stops a batch between chunks; a subscriber that throws synchronously on the in-memory queue is reported with the same counts.
  - `AuditService.recordMany` and `AuditWriter.writeMany` (with stable pre-assigned audit IDs and per-entry failed-index tracking so fallback retries never duplicate already-persisted entries).
  - `publishPendingJobs` eliminates N+1 `SELECT`s via `UPDATE ... RETURNING`, batches publishes via `publishMany`, separates broker publication from bounded-retry DB finalization so confirmed jobs are not immediately republished on transient DB errors, checks lease/abort before batch publish, and `createWorkerPool().stop()` aborts and bounds in-flight pending-job recovery waits.

### Changed

- **Outbox events after a hard crash, with Redis.** Events are now claimed and published in batches, so a process killed between publishing and marking them can leave up to one batch of new events and one of due retries (100 each by default) to be sent again, where it was one event before. Delivery stays at-least-once, and consumers still skip events they have handled.
- **Loading TypeScript app files.** Files that load at the same time share one `tsx` registration, removed once they are loaded, as in 0.8.12. It also works for ESM apps on Node 22.12–22.17. On Node before 22.22.3 and on 24.0–24.11.0, Node itself loads apps without `"type": "module"`, and other apps whose files it can load, as in 0.8.12.
- **O(L × K) `defineTranslation()` validation and freezing.** Single-pass key parity and string-value validation with fast freezing for validated locale catalogs while still deeply freezing extra properties and undeclared locale catalogs.
- **Cached provider JSON Schema conversion (`zodToProviderJsonSchema`).** Static Zod schemas (including eager combinators such as `.partial()`, `.required()`, `.pick()`, `.omit()`, `.strict()`, `.passthrough()`, and `.describe()`) are cached by schema identity and `keepConstraints` mode, validated on cache hits against live `ZodObject` field references (including `_def.shape` replacement) and enum, native enum, union (including all-enum union members), and tuple backing collections (so mutated shapes or collections recompute cleanly), and copied for each caller, who may change the result. Other in-place `_def` edits (e.g. `checks.push(...)`, `description`, `unknownKeys`) are not tracked. Schemas containing `z.late.object()`, `.extend()`, `.merge()`, `ZodDefault`, `ZodLazy`, `ZodEffects`, `ZodCatch`, Proxy shapes/collections, or accessor-backed object shapes or collections bypass caching and freezing (with cloned object/array defaults, including boolean array defaults) so dynamic getters, defaults, effects, catches, and lazy definitions are re-evaluated on every call without freezing app-owned default values.
- **Hoisted hot-path Zod validation schemas.** `isPermanentFailure`, `isDeferredDelivery`, `mergeConfig` (also rejecting nested own `__proto__` override keys and skipping inherited properties), and `toMcpValidationIssues` reuse module-scoped Zod schemas instead of constructing schemas on every call.
- **Single-load `plumbus doctor`.** `runFullDoctorChecks()` loads app configuration and discovers resources once per invocation and shares them across diagnostic checks.
- **Faster cron evaluation with full `cron-parser` parity.** Standard 5-field cron expressions are validated and compiled once via `cron-parser` into a bounded mask cache with cached timezone offset buckets, delegating DST transition windows and non-standard syntax (`L`, `#`, 6-field seconds) back to `cron-parser`.
- **Batched flow scheduler polling, multi-batch draining, and bulk sync.** `syncSchedules()` and `reconcileSchedules()` batch schedule inserts (up to 1,000 rows per `INSERT`), and `poll()` drains consecutive 50-schedule batches (up to 200 per poll) using a consistent poll-wide cutoff while enforcing per-schedule `maxCatchUp` limits across batches. Inside each held transaction, `poll()` batches overlap checks (`hasRunningBatch`), pre-checks existing catch-up ticks for multi-slot `overlap: 'skip'` schedules, chunks tick and execution inserts (1,000 ticks / 500 executions per statement), and advances schedules via a single bulk `UPDATE ... FROM (VALUES ...)`, followed by a bounded post-commit `engine.wake()` worker pool of 16 concurrent workers.
- **Stopped scheduler `poll()` returns `0`.** Calling `poll()` on a flow scheduler after `stop()` returns `0` until `start()` is called again.
- **Batched `resumeWaitingByEvent()`.** Groups homogeneous waiting executions and updates up to 500 rows per `UPDATE ... RETURNING` (falling back to individual guarded updates on adapters without `.returning()`), waking resumed executions in chunks of 64 and isolating unregistered-flow orphans so valid waiters still resume before reporting the missing flow. If an update fails part-way, executions already resumed are still woken before the error propagates; if the adapter cannot tell which rows a partial update resumed, the call fails instead of reporting cancelled executions as resumed.
- **Atomic Redis delayed flow wake promotion.** `createFlowDelayedPromoter()` drains up to 5,000 due wakes per tick across 100 batches of 50, using a single atomic Lua script when verified against a matching `createRedisQueue` target and falling back to `flowsQueue.publish()` with conditional removal and restoration otherwise. Those conditional writes are atomic Lua scripts on every client with `eval`, including the built-in one. A custom `RedisClient` without `eval` gets a weaker, best-effort guarantee: a deadline rescheduled between its `ZSCORE` check and the following `ZREM` (or plain `ZADD`, if it also lacks `NX`) can be lost from Redis, and the database poll then wakes the flow when it is due.

### Performance

- **TTL-cached dynamic AI overrides, single-pass `maskSensitiveValues()`, Prometheus metrics series-key escaping, and in-memory FTS document token caching.**
  - `wrapAIServiceWithDynamicOverrides()` (and `ServerConfig.aiOverridesCacheTtlMs`, wired through `createServer`, `plumbus start`/`dev`, workers, and voice runtime) caches resolved DB overrides for a validated non-negative TTL (`cacheTtlMs`, default `0` to disable), deep-clones an immutable base config snapshot and prompt override entries so removing overrides reverts cleanly without mutating the root config, and coerces synchronous resolvers/throws safely. With a TTL, concurrent calls share one lookup (for at most a second, so a hung one cannot block later calls); without one, every generation runs the resolver itself, as before. Every generation runs on its own copy of the resolved overrides, so calls that run at the same time in one scope cannot move each other to another provider or model.
  - `maskSensitiveValues()` precomputes a single `Set<string>` lookup for field masking while returning fresh snapshots (cloning plain `Date`/`RegExp` instances, masking `Date`/`RegExp` with own enumerable properties, omitting own `toJSON()` functions, and preserving safe own `__proto__`) so buffered loggers remain isolated from post-log mutations and custom serializers.
  - `createMetricsRegistry()` builds escaped Prometheus label strings once per series key when recording observations instead of re-formatting label maps on every scrape.
  - `evaluateInMemoryTextSearch()` caches per-document tokenized weights per row and search vector in `search-vector.ts` with single-read invalidation, canonically sorted positive query tokens, and a bounded 16-entry extra-vector map (in-memory test repository only).
- **Deduplicated `executeIdempotent` validation & deferred cross-version fallback.** Avoids redundant Zod parses during `executeIdempotent`, detaches plain validated inputs (including binary views within the bounded isolation cap) across `await store.claim()`, verifies non-detachable or oversized binary inputs immediately before invoking the handler (adding an extra hash pass for large binaries that decline isolation), and defers cross-version `v1`/`v2` payload-hash fallback to payload-conflict retries only (an input that changed while the claim was awaited is a conflict).
- **Bulk `createMany` via `jsonb_to_recordset`, write plaintext overlay, and batched schema drift introspection.**
  - `Repository.createMany()` uses `INSERT INTO ... SELECT ... FROM jsonb_to_recordset($1::jsonb) ... RETURNING ...` for eligible batches of ≥ 25 rows (chunked by both row count ≤ 10,000 and UTF-8 byte budget ≤ 4 MiB inside a transaction, with lazy `WeakMap`-cached table metadata, strict JS-type and lone-surrogate parity guards, and automatic fallback to Drizzle `INSERT ... VALUES` for client `$defaultFn`, batches where only some rows set a column (so defaults only the database declares still apply), unsupported column types, NUL characters, or oversized rows).
  - Repository write mutations (`create`, `createMany`, `update`, `updateWhere`) snapshot well-formed pre-encryption plaintext strings synchronously and overlay them onto matching returned ciphertexts to avoid redundant AES-256-GCM decryptions while still decrypting untouched, database-modified, or malformed-surrogate encrypted columns.
  - `inspectFrameworkDrift()` batches `pg_catalog` column introspection across framework tables into a single bulk query instead of per-table column queries.
- **Cached static `flows.describe()`, MCP tool/manifest lookup, registry indexes, and flow condition ASTs; batched bulk event replay.**
  - `createFlowService().describe()`, `buildMcpToolDefinition()`, `zodToMcpInputSchema()`, and `zodToMcpOutputSchema()` cache converted JSON schemas, as long as the schema's shape, its `.default()` values and what its refinements make optional stay the same, and return a copy the caller may change. `buildMcpManifest()` caches eligible capabilities per registry revision, filters authorization and `isToolAvailable` in two phases with a snapshotted role list, and builds tool definitions lazily only for surviving visible tools.
  - `FlowRegistry.getByTriggerEvent()` indexes trigger events for frozen data-only flows (returning fresh array copies), `ConsumerRegistry` caches compiled numeric version constraints and per-event consumer lookups with live mutation guards, and `evaluateFlowCondition()` caches parsed n-ary ASTs (bounded to 1,024 entries / 4,096 chars, wrapping runtime evaluation errors in `FlowConditionError` and evaluating long `||`/`&&` chains iteratively).
  - `replayOutboxEvents()` batches `--from` publishes via `EventQueue.publishMany` (or bounded concurrency fallback) when `--consumer` is omitted, while keeping `--consumer` idempotency clearing sequential per event so publish failures never clear unattempted rows.
- **Flow dead-letter sweep throttling & projection, framework table indexes, opt-in concurrent RAG ingest, and AI schema/decision-runtime caching.**
  - `sweepFailedFlows()` projects only the columns needed for dead-letter archival instead of `SELECT *`, and `createWorkerPool` can throttle empty/partial sweeps with the opt-in `deadLetterSweepIntervalMs` (default `0`, sweep on every flow poll).
  - Added composite and partial indexes on framework tables (`flow_exec_waiting_event_tenant_idx`, `flow_exec_status_created_idx`, `flow_exec_waiting_wake_idx`, `flow_schedules_due_idx`, `flow_dead_letter_failed_at_idx`, `event_dead_letter_failed_at_idx`). **Migration note:** run `plumbus migrate generate` and `plumbus migrate apply` to create the new indexes; Drizzle emits plain `CREATE INDEX` statements that lock writes while building, so large production `flow_executions` tables should build them with `CREATE INDEX CONCURRENTLY` before applying the migration.
  - `createRAGPipeline` adds opt-in `embedConcurrency` (default `1`) for parallel `provider.embed()` batches during `ingest()` with deterministic chunk ordering, bounded sliding-window memory for `insertPerBatch: true`, fail-fast sibling abort on error/cancellation, and serialized `onEmbeddingCost` callbacks.
  - `createAIService` caches converted strict JSON schemas for static `extract()` Zod schemas (with live shape guards; each provider request gets its own copy; dynamic `z.lazy()`, `z.default()`, `z.catch()`, `z.effects()`, and accessor-backed shapes bypass the cache) and memoizes dynamic `@plumbus/ai-decision` runtime loading with automatic retry on failure.
- **Redis queue drain-while-full batching, opt-in delivery concurrency, opt-in bounded consumer fan-out, and single-round-trip atomic job claim.**
  - `createRedisQueue` adds batched Lua claim (`claimBatch`) and drain-while-full scheduling (up to `maxBatchPerTick`, yielding to timers every 10 drains) with opt-in `queue.concurrency` (default `1` to protect transactional PostgreSQL connection pools; configurable via `QueueConfig.concurrency` and `parseConfigOverrides`; set `database.poolEnforce: true` and `database.poolSize >= 2 × concurrency` when raising above `1`), keeping lease renewals alive through graceful `close()`, resetting backoff on any successful delivery, stopping post-claim dispatch on `close()`, and clearing the poll timer when the last subscriber unsubscribes.
  - `createEventWorker` delivers multiple matched consumers per event sequentially by default (`consumerConcurrency: 1`, protecting transactional PostgreSQL connection pools), supports opt-in bounded fan-out via `consumerConcurrency > 1`, serializes concurrent duplicate deliveries for the same `(eventId, consumerId)` to preserve consumer idempotency, normalizes `null` dead-letter payloads to `{}`, and guards `job_executions` dead-lettering to owned valid UUIDs in non-completed states.
  - `JobService.claimForExecution` returns the full claimed row in a single `UPDATE ... RETURNING *` round-trip with optional expected-capability fencing, and the job consumer validates `JobQueuePayload` (including UUID `jobExecutionId` and capability match) before claiming and throws permanent validation/forbidden errors on mismatch, missing auth snapshot, denial, or invalid input so failed jobs dead-letter cleanly on the first attempt without mutating unowned or completed rows.
- **Concurrent flow worker execution, cached step drains, and O(delta) JSONB state/history updates.**
  - Opt-in `flowConcurrency` (`WorkerPoolConfig.flowConcurrency` or `config.workers.flowConcurrency`) makes `createWorkerPool` run claimed flow executions concurrently up to that number, across overlapping poll cycles and queue wakes, refilling freed slots at once. It is lowered to half the PostgreSQL pool, with a warning, because a transactional step needs a second connection for its audit row. Unset, each poll cycle drains its executions one at a time, as before.
  - `createFlowEngine` pre-indexes flow steps for O(1) step and next-step lookup, caches claimed and committed `FlowExecutionRow` snapshots in memory to avoid per-step `SELECT *` JSONB reads while preserving pre-step ownership/cancellation/lease-expiry fencing before running step code, normalizes cached step state to match PostgreSQL JSONB serialization, and appends `step_history` and plain-object `state` deltas via PostgreSQL JSONB `||` (falling back to full `state` writes when a step mutates `ctx.state` in place or writes `undefined` values).
- **OIDC token and JWKS caching (`createOidcAdapter`).** Indexes JWKS keys by `kid` (caching parsed `KeyObject`s per JWK via `WeakMap`) and caches verified Bearer tokens in memory keyed by SHA-256 hash (`tokenCacheTtlSeconds`, default `60`; set `0` to disable). The cache is bounded to 4,096 entries, capped at the token's `exp` claim and JWKS cache expiry, cleared immediately on JWKS refresh, and guarded against stale concurrent repopulation.
- **SAML replay-sweep and DOM parsing optimizations (`createSamlAdapter`).** Caches lazily loaded XML parser/signature dependencies, skips per-request full-map replay sweeps until the earliest tracked expiry is due (or when at the 10,000-entry replay cap), and replaces descendant XPath lookups with direct namespace-checked child traversal.
- **AI `classify()` and `streamGenerate()` hot-path optimizations.** Reuses module-level Zod schemas and a deep-frozen JSON schema for `classify()`, avoids redundant event cloning on `streamGenerate()` chunks when `cost` is absent or already normalized, and skips token-estimation serialization when no token limit is configured.
- **Streaming canonical SHA-256 hashing (`hashIdempotencyPayload`).** Streams the type-tagged canonical UTF-8 payload directly into SHA-256 without allocating a full intermediate canonical JSON string, while remaining byte-for-byte identical to hashing `canonicalIdempotencyJson(value)` (including Unicode in `Map`, `Set`, and symbol keys).
- **Single-pass input parsing in `executeIdempotent`.** Validates the input once, snapshots it into a detached copy before claiming the key so in-process mutations of reference-preserving schemas across async claims cannot reach the handler, and forwards the isolated input to `executeCapability` via a core-private `WeakMap` (never skipping `evaluateAccess`).
- **Faster detached result codecs.** `encodeIdempotencyResult` and `decodeIdempotencyResult` avoid intermediate entry-tuple allocations while continuing to return fresh, mutation-isolated clones and preserving `toJSON()` semantics.
- **O(1) FIFO eviction and O(k log N) expiry pruning in `createInMemoryIdempotencyStore`.** Separates in-flight claims from completed records, tracks completion order with an intrusive doubly-linked FIFO list (avoiding `Map` tombstone scans and never evicting in-flight claims), and indexes finite-TTL entries in a binary min-heap so expiry pruning is O(1) when nothing is expired and never scans permanent records.
- **Zero-allocation `compareDecimals` and safe-integer-accumulated `sumDecimals`.** Plain decimal comparisons run in a single ASCII pass without `BigInt` or substring allocations, and `sumDecimals` (also backing `averageDecimals`) accumulates small scaled values in safe integers with exact `BigInt` flushes, preserving identical semantics and error behavior for non-canonical, invalid, and sparse inputs.
- **Per-request execution hot path.** Replaced eager per-entity `Object.defineProperty` loops in `EntityRegistry.createDataService()` with a lazy `Proxy` (with precomputed per-entity field metadata and full JS Proxy invariants), cached `Set` lookups for frozen data-only `roles` and `serviceAccounts` arrays in `evaluateAccess()`, hoisted Zod claim schemas and cached the derived HMAC key (tracking live `config.secret` rotation) in `createJwtAdapter()`, cached Drizzle table columns and avoided `flatMap` wrapper allocations in `Repository.findMany`/`findManyFields` (preserving shallow-copy isolation), compiled per-route query coercion maps and locale resolvers with mutable `supportedLocales` invalidation in `route-generator.ts`, and accepted precomputed `ReadonlySet<string>` `maskKeys` in `createStructuredLogger()` / `withLogMasking()`.
- **Batched audit writer server wiring & head-pointer queue.** Added opt-in `createServer({ auditWriter, audit: { batched } })` wiring with automatic shutdown draining on `server.stop()` while keeping a shared synchronous `createDatabaseAuditWriter(db)` as the default. `createBatchedAuditWriter()` retries a batch through a short database outage and saves a rejected batch record by record, so one bad record no longer loses the others; the server logs any records that are still lost. Replaced `O(N)` `Array.shift()`/`splice()` in `createBatchedAuditWriter()` with a head-pointer queue shared by `write()` and `writeMany()`, threshold-only draining on batch fills, and backlog-bounded timer flushes.
- **Batched AI spend limiter recovery & warm-path optimization (`createPostgresSpendLimiter`).** Replaced per-row abandoned-reservation recovery loops with a single `FOR UPDATE SKIP LOCKED` CTE plus bulk `UPDATE ... FROM (VALUES ...)`, batched multi-timezone `now() AT TIME ZONE` lookups via `unnest()`, cached committed limit keys in a bounded FIFO set to skip redundant `INSERT ... ON CONFLICT DO NOTHING` round-trips in steady state (always ensuring unknown keys before `FOR UPDATE` locking to preserve deadlock-free key ordering), and added composite `(status, createdAt)`, `(status, dispatchedAt)`, and `(status, settledAt)` indexes on `plumbus_ai_spend_reservation` (existing `aiSpendEntities` deployments should generate and apply a migration).

### Fixed

- **ES256 tokens in the core OIDC adapter.** Signatures in the standard JWT form (raw `r||s`, RFC 7518) are accepted; until now only DER ones were, so tokens from standard issuers were refused.
- **Flows that end with a `wait` or `delay` step complete.** They went back to that step every time it was over, and waited again.
- **ISO strings in timestamp fields.** Repository writes accept an ISO string with a time zone; until now the PostgreSQL driver failed with `value.toISOString is not a function`. That error also broke every step of confirming a chat action on PostgreSQL (`@plumbus/chat`): proposing, claiming, completing, rejecting and expiring it.
- **`defaultProvider` in dynamic AI overrides.** An override returned by `resolveAiOverrides` now switches the default provider when the app has configured that provider; until now it had no effect. A provider the app has not configured is still ignored.
- **AI runtime, RAG, SSE, and governance hot-path optimizations and correctness:**
  - `ruleDeepCapabilityChain` now uses a bounded simple-path search stopping at depth 3, accurately flagging depth-3 chains in diamonds/DAGs (including `r -> [b, a], a -> b`) while preventing exponential traversal on cyclic capability graphs. `createGovernanceRuleEngine()` indexes overrides in O(1) per signal with inline severity counts.
  - `createInMemoryVectorStore()` precomputes `Float64Array` vectors and norms on insert with embedding snapshot isolation (on both insert and search results), drops `NaN` / non-finite scores (including zero-vs-overflowing vectors) on both bounded linear top-K (`<= 64`) and min-heap ranking paths, and truncates positive fractional limits (returning `[]` for `<= 0` or `NaN`).
  - `parseSSEStream` frames lines incrementally across decoded chunks to avoid quadratic string concatenation on fragmented streams; structured-output control-character escaping avoids per-character string reallocation when inputs are already clean.
  - `safeJsonStringify` in `tool-loop.ts` uses single-pass `Set`-based cycle detection (never re-invoking property getters on BigInt/circular values or enumerable non-callable `toJSON`, and capturing array length once), and default tool observation truncation uses UTF-16-surrogate-safe binary search with bounded header fallback so both successful and failed envelopes strictly stay within `maxObservationBytes`.
  - `checkPromptSecurity` uses single-pass copy-on-write redaction with `Record` classification lookups; `createAIService` copies the redacted explainability input once, before the provider call, and `createExplainabilityTracker` uses depth-bounded, non-throwing deep snapshots (preserving `Error`, `URL`, and own `__proto__` properties) so in-flight or post-call mutations cannot alter stored entries.
  - `createCostTracker` caches local day bounds to skip repeated date-boundary allocations, and consumes Zod `parsed.data` for record identity, token usage, and budget estimates so accessor-backed inputs are read once.

## 0.8.12 — 2026-12-28

Safer retries, hard AI spending limits, lossless schedules and exact decimals. Every new behaviour is opt-in, no migration is required, and stored schedule fingerprints do not change.

### Added

- **Idempotent results commit with the business writes.** When a keyed call runs in a database transaction the store can reach, `createPostgresIdempotencyStore` stores the result in that transaction (HTTP, MCP and `ctx.capabilities.invoke`, nested calls included), so a crash no longer lets a retry run the work twice. A call whose claim was taken over rolls back with `IdempotencyClaimLostError`. `idempotency.commit: 'transactional'` refuses whatever cannot give that guarantee, at definition, startup or call time, and the generated `/api` routes require its key; `ttl: 'never'` keeps results forever. New optional store method `completeInTransaction`; `executeCapability` takes `{ beforeCommit }`. See `docs/core-concepts/idempotency.md`.
- **Hard AI spending limits.** `createPostgresSpendLimiter` reserves the maximum cost of every billable call before it is sent and settles it with the actual cost, shared by all processes and kept across restarts. Export `aiSpendLimiter` from `app/server.ts` and register `aiSpendEntities`. Provider adapters can report retries (`reportsRetries`, `request.onRetry`) and name their `defaultEmbeddingModel`; one that hides its retries is refused under limits. See `docs/ai/spending-limits.md`.
- **Lossless schedule catch-up and end dates.** `schedule.catchUpPolicy`, `preserveBacklog` and `until`; `ctx.schedule.scheduledFor` tells a run which tick it stands for (dead-letter replays keep it); `workers.scheduleMaxCatchUp` / `PLUMBUS_SCHEDULE_MAX_CATCH_UP` sets the batch size.
- **Step writes only while the worker owns the step.** `defineFlow({ fenceWrites: true })`, `requireFlowLease(ctx)` in one capability, or `withFlowLease(ctx, db, work)` for steps that run outside one.
- **Exact decimals.** `field.decimal({ precision, scale })` is `NUMERIC`, read and written as a string, with exact sums, averages, sorting and paging; `decimalString()` is the matching Zod schema. `field.decimal()` is unchanged.
- **MCP output schemas.** `buildMcpManifest(registry, { outputSchemas: true })` and `plumbus mcp serve --structured-output`.
- **Tenant isolation in test data.** `createTestContext({ entities, enforceTenantScope: true })`; `assertTenantIsolation` applies it when `entities` are given and warns about data without them.

### Fixed

- **A module that cannot load is no longer skipped silently.** Each one is reported on stderr with its file, the class of the error and its position, `app/server.ts` included. `PLUMBUS_DISCOVERY_ERROR_DETAILS=true` adds the message. `PLUMBUS_STRICT_DISCOVERY=true` stops `plumbus start`, `dev`, `worker` and `mcp serve` instead.
- **MCP input schemas publish limits.** `minimum`, `maximum`, `maxLength`, `maxItems` and the others are JSON Schema keywords instead of words in the description. Schemas sent to AI providers are unchanged.
- **`plumbus migrate generate` against a database in use** left out the framework tables that database already had, so the migration failed on an empty one. They are now created with `IF NOT EXISTS`.
- **`sweepExpiredIdempotencyKeys` could delete a result that was being stored** when the call had outlived its lease. It now skips rows in use and checks again before deleting.
- **Schedules that cannot start yet no longer hold back others.** A poll looks past them instead of stopping at the first 50 due rows.
- **`plumbus create`** writes the version of the CLI that runs it.
- **Vite 7.3.8** (`^7.3.8`): 7.3.7 let anyone run code through a development server that is exposed to the network (GHSA-p4f5-76q4-ffq7).

### Upgrade

Update `@plumbus/core`, and `@plumbus/mcp` 0.7.5 / `@plumbus/api` 0.3.4 if you use them. Nothing else is required. With hard spending limits, also update `@plumbus/ai-bedrock` to 0.3.2 and the decision adapters to 0.3.1. Regenerated MCP manifests differ by the new limit keywords.

## 0.8.11 — 2026-12-14

Extended PostgreSQL entity indexes (GIN/GiST/Hash, allowlisted operator classes, structured partial indexes) and declarative full-text search (`searchVectors` + `textSearch`). No required database migration and no breaking changes; legacy plain B-tree/unique indexes and peer ranges are unchanged.

### Added

- **Extended entity indexes (`EntityIndexDefinition`).** `indexes` on `defineEntity()` now supports `method` (`'btree' | 'gin' | 'gist' | 'hash'`), allowlisted PostgreSQL operator classes (`gin_trgm_ops`, `gist_trgm_ops`, `jsonb_ops`, `jsonb_path_ops`, `text_pattern_ops`, `varchar_pattern_ops` — per-column or as an index-level shorthand), structured partial-index predicates via `where` (e.g. `{ deletedAt: null }`, `{ active: true }`, `{ archivedAt: { isNotNull: true } }`), and optional `name`. `defineEntity()` validates method/opclass/field-type compatibility, enum values in `where`, single-column limits for `hash`, and rejects `encrypted: true` fields on trigram and pattern indexes. Non-btree, opclass, and partial indexes embed an 8-character hash of their canonical definition into the index name (`<base>_<hash8>`) so both `plumbus migrate generate` and `plumbus migrate push` detect `where` and `opclass` changes reliably; legacy plain B-tree indexes keep their exact existing names and 0.8.x behavior.
- **PostgreSQL extension handling for trigram indexes (`pg_trgm`).** `plumbus migrate generate` prepends `CREATE EXTENSION IF NOT EXISTS "pg_trgm";` (with a statement breakpoint) when a migration creates a trigram index, `plumbus migrate push` ensures required extensions before pushing, `applyMigrations()` attaches an actionable managed-PostgreSQL hint on SQLSTATE `42501` / `42704` / `0A000` extension failures, and `plumbus doctor` (`checkRequiredPostgresExtensions`) verifies required extensions when entities declare them. Exported `collectRequiredExtensions` from `@plumbus/core/sdk`.
- **Declarative full-text search (`searchVectors` + `textSearch`).** Entities can declare `searchVectors?: Record<string, { config, columns, indexName? }>` using any built-in PostgreSQL 15+ text-search configuration (`SearchConfig`) and 1–8 `string`/`enum` columns with optional `'A' | 'B' | 'C' | 'D'` weights (`SearchWeight`). Each vector compiles to a GIN expression index (`<table>_<vector>_fts_<hash8>`) with `coalesce("col", '')` and zero synthetic table columns, avoiding table rewrites, heap bloat, and leakage into `SELECT *`, `.returning()`, audit logs, or generated entity types. `encrypted: true` fields are rejected.
- **Full-text query API across `findMany`, `findManyFields`, `count`, and `aggregate`.** Pass `textSearch: { vector, query, mode?: 'websearch' | 'plain' | 'phrase' }` (default `'websearch'`) with tenant isolation, soft-delete, and encrypted-field guards applied automatically. When `orderBy` is omitted, results default to `ts_rank(...) DESC, id ASC`; passing `orderBy` skips `ts_rank` (preventing collisions with entity fields named `rank`). Unknown vectors, invalid modes, NUL bytes, and queries over 1,024 characters fail with `DataValidationError`; empty/whitespace queries are no-ops.
- **Deterministic in-memory `textSearch` in `@plumbus/core/testing`.** `createTestContext({ entities })` automatically wires `entity.searchVectors` into `createInMemoryRepository` (also configurable via `InMemoryRepositoryOptions`), supporting `websearch` (`AND`, `OR`, `"quoted phrases"`, `-negation`), `plain`, `phrase`, and weighted ranking with `simple`-style tokenization.
- **Idempotent `DROP INDEX IF EXISTS` rewriting** in `framework-migration-rewriter.ts` so FTS and hashed index swaps stay idempotent across partial-state databases.

### Upgrade

1. Update `@plumbus/core` to `0.8.11`. No migration is required for existing entities.
2. Optional: add trigram (`gin_trgm_ops`), JSONB (`jsonb_path_ops`), partial (`where`), or `searchVectors` definitions to your entities and run `plumbus migrate generate` + `plumbus migrate apply`. On managed PostgreSQL instances where the migration role cannot run `CREATE EXTENSION`, pre-install `pg_trgm` with a privileged role before applying trigram indexes.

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

GPT-6.2 Astra and GPT-6.2 Sol support, plus pricing updates for GPT-6 Cyber, GPT-6 Rosalind and GPT-5.6 Sol. No database migration, no API changes; peer ranges are unchanged.

### Added

- **GPT-6.2 Astra and GPT-6.2 Sol are priced.** `gpt-6.2-astra` costs $8 input, $0.40 cached input, $10 cache writes and $40 output per MTok; `gpt-6.2-sol` costs $2 / $0.10 / $2.50 / $10. Both double input and cache and charge 1.5× output above 272K input tokens. `gpt-6-cyber` (trusted access) is also priced: $20 / $2 / $25 / $100, with the same premium. Source: [OpenAI pricing](https://developers.openai.com/api/docs/pricing), checked 2026-11-18.

### Changed

- **GPT-6.2 reasoning rules.** Like GPT-6 Astra and GPT-6.1 Sol, `gpt-6.2-astra` and `gpt-6.2-sol` have no `none` effort: `{ mode: 'disabled' }` and effort `minimal` now fail with `AIInvalidRequestError` before any I/O instead of an HTTP 400.
- **GPT-6.2 system prompts on the Responses API.** From GPT-6.2, OpenAI places top-level `instructions` after `input`. For `gpt-6.2-*` and later, Plumbus now sends the system prompt as the first `developer` input item, so it precedes the conversation and stays in the prompt-cache prefix. Earlier models and Chat Completions are unchanged.
- **GPT-5.6 Sol promotion extended.** OpenAI extended Sol's promotional pricing until November 30, 2026. The bundled $4 / $0.40 cached / $20 window (also for the `gpt-5.6` alias and dated names) now ends on November 29, 2026 (`2026-11-29`, a plain date with no timezone) instead of `2026-11-22T00:00:00.000Z`; regular $5 / $0.50 / $30 rates apply from then. Ledger rows already written at regular rates on releases before this one are not repriced.
- **GPT-6 Rosalind promotional pricing.** `gpt-6-rosalind` costs $10 / $1 cached / $50 per MTok before January 1, 2027 UTC (OpenAI guarantees the promotion at least through December 31, 2026), then reverts to the regular $15 / $1.50 / $75.

### Upgrade

1. Update `@plumbus/core` to `0.8.7`. Nothing else is required.
2. If you send `{ mode: 'disabled' }` or effort `minimal` to `gpt-6.2-astra` or `gpt-6.2-sol`, use effort `low`; those requests now fail locally (OpenAI rejected them before).
3. Ledger rows already written are not repriced; only new calls use the updated rates and the new GPT-5.6 Sol cutoff.

## 0.8.6 — 2026-11-15

Schedule reconciliation can no longer stop a schedule without anyone noticing ([#94](https://github.com/plumbus-framework/plumbus/issues/94)). No database migration. Existing calls keep working; the only check that is on by default affects apps with a flow module that already fails to import.

### Fixed

- **`plumbus flow schedule sync` no longer tombstones the schedule of a flow that failed to import.** Discovery used to skip any file under `app/flows/` that threw on import (a bad dependency, a configuration error at module scope). The flow dropped out of the registry, `sync --apply` marked its schedule `removed`, and the schedule stopped firing with no error. The command now loads flows strictly and fails with `Unable to load flow module: <file>`. The underlying error message is not printed, because module-scope errors can contain secrets; import the file directly to see it.

### Added

- **Approving removals:** `reconcileSchedules({ apply, expectedRevision, allowRemove })`. `allowRemove` is a list of flow names, or `true` for any. The CLI equivalent is `plumbus flow schedule sync --apply --expected-revision <revision> --allow-remove <flows>` (comma-separated, or `'*'` quoted so the shell does not expand it). A value other than `true` or an array of names is rejected.
- **Opt-in refusal of unapproved removals:** `createFlowScheduler({ requireRemovalApproval: true })`, or `PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL=true` when the option is omitted. An apply that would remove a schedule not covered by `allowRemove` then throws a `DataValidationError` that names the flows, and writes nothing.
- **Strict discovery:** `discoverRuntimeResources({ strict })` takes the directories whose import failures throw instead of being skipped, e.g. `{ strict: ['flows'] }`. Without the option nothing changes, and `decisions/` stays strict as before.
- New exported types: `ReconcileSchedulesOptions`, `DiscoverResourcesOptions`, `StrictDiscoveryDirectory`.

### Changed

- An apply that removes a schedule without approval still removes it, and now logs `Schedule reconciliation removed schedules without approval` with the flow names.
- `plumbus flow schedule sync` prints each removal to stderr (`⚠ Would remove schedule: <flow>` in a preview, marked `(approved)` when `--allow-remove` covers it; `⚠ Removed schedule: <flow>` after an apply). Stdout is still only the JSON result.
- Resource discovery also skips `*.spec.ts` / `*.spec.js` files and anything under a `__tests__/` directory, as it already skipped `*.test.*` and `.d.ts`. Test files cannot be imported outside the test runner.
- `plumbus dev`, `plumbus start` and `plumbus worker` discover resources exactly as before; a flow module that fails to import is still skipped there.
- Agent instructions (`instructions/flows.md`, `cli.md`, `stabilization.md`) explain the import failure, `--allow-remove`, the warning and the opt-in refusal, and tell agents to fix an incomplete registry rather than approve an unexpected removal.

### Upgrade

1. If `schedule sync` now fails with `Unable to load flow module`, fix that module, or rename it to `*.test.ts` / `*.spec.ts` or move it under `__tests__/` if it is a test. Before 0.8.6 a broken flow module's schedule would have been removed.
2. Where your deployment removes schedules on purpose, add `--allow-remove <flows>` (or `allowRemove`) so the removal is explicit and logs no warning.
3. Apps that embed instructions with inline agent wiring (`plumbus init --inline`) pick up the updated text after `plumbus init --patch --agent all`. Reference wiring reads it from `node_modules` and needs nothing.
4. Optionally set `PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL=true` (or `requireRemovalApproval: true`) to refuse unapproved removals instead of warning.

See [CLI commands](../../docs/cli/commands.md#plumbus-flow-schedule-sync) and [flows](../../docs/core-concepts/flows.md).

## 0.8.5 — 2026-11-09

- **Security release.** See [the 0.8.5 security upgrade notes](../../docs/upgrading-0.8.5-security.md) for every opt-in and warning.
- **Dependencies:** `fastify` ^5.12.8 (authentication/validation bypass advisories), `drizzle-orm` ^0.45.2 (identifier escaping), `@xmldom/xmldom` ^0.9.12 and `xml-crypto` ^6.4.0 (which brings `@xmldom/xmldom` 0.8.15) for SAML XML parsing. `zod` stays on 3.x: its advisory (GHSA-mrhx-c7xc-m3w5) is fixed only in zod 4, which is Plumbus 0.9.
- **Fastify 5.12 and `trustProxy`:** a hop count (`trustProxy: 2`) now means "trust no proxy" in Fastify, because a hop count cannot verify the immediate peer. The `number` type is still accepted and Plumbus logs a warning; use the proxy addresses/CIDRs or `true`.
- **Flows, event resume is tenant-scoped (on by default):** an event resumes only executions waiting in its own tenant, and a tenantless event only tenantless ones. Before, any tenant's event could resume another tenant's waiting flow and replace its state, and later steps then ran under the victim's stored authorization. `resumeWaitingByEvent(eventType, signal, { tenantId })` takes the scope. Calls without it keep the old behaviour and log a one-time warning. `createFlowEngine()` also exposes `getExecutionOwner(id)`.
- **Flows, `ctx.flows.resume()` / `cancel()` / `status()` (on by default):** another tenant's execution answers with the same "not found" error as an unknown id. System callers without a tenant are unchanged. New opt-in `enforceExecutionOwnership` engine option (or `PLUMBUS_FLOW_ENFORCE_OWNERSHIP=true`) restricts these calls to the actor that started the execution. With it off, acting on another actor's execution logs a one-time warning.
- **Jobs, `GET /api/jobs/:jobId` (on by default):** a caller whose token has a `tenantId` only sees jobs of that tenant, even with the `admin`/`system` role. Other tenants' jobs return `404`, exactly like a missing job. Only `admin`/`system` callers without a `tenantId` (platform staff) see across tenants. An owner whose token lacks the tenant no longer matches every tenant.
- **OIDC:** `createOidcAdapter()` rejects tokens whose `nbf` or `iat` is more than `clockSkewSeconds` (new, default 60) in the future. Tokens without a numeric `exp` are still accepted, but log a one-time warning; new opt-in `requireExp: true` rejects them. New optional `logger`.
- **PostgreSQL TLS:** earlier releases never passed the configured `ssl` to postgres.js, and production defaults to `ssl: true`. Set `DATABASE_SSL_ENFORCE=true` (or `database.sslEnforce: true`) to actually use TLS for the server/worker pool and `plumbus migrate` / `seed` / `run`. It stays off by default in 0.8.x so plaintext deployments keep connecting. When `ssl` is set without enforcement, a one-time warning says the connection is not using TLS.
- **CLI:** `plumbus api validate` now prints API security findings and includes them in `--json` as `security`, with a new `securityFailsCommand` field. New `--fail-on-security` exits 1 on error-severity findings. Without the flag they stay advisory in 0.8, and a notice says so.
- `plumbus ui generate --split-client`, `--dedupe-queries` and `--server-messages` (opt-in; need `@plumbus/ui` 0.9.1+, and say so instead of silently writing the old layout). `--split-client` writes one module per endpoint and hook behind the same `lib/client.ts` / `hooks/hooks.ts` imports, so a page bundles only the endpoints it calls; `--dedupe-queries` shares concurrent identical GETs; `--server-messages` keeps translation catalogs out of the browser bundle. See [CLI commands](../../docs/cli/commands.md) and [translations](../../docs/core-concepts/translations.md).

## 0.8.4 — 2026-11-02

- **`@plumbus/core/testing` loads Playwright only when a test uses a browser.** `chromium`, `firefox` and `webkit` are still exported from it and behave the same; Playwright (about 280 modules) now loads the first time one of them is used, not when the entry is imported. Unit test files import this entry too, and with Vitest's default isolation each file loads it again, so every file paid for Playwright without opening a browser. Importing the entry now takes about 0.77 s instead of 1.26 s, roughly 0.5 s saved per unit test file.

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
