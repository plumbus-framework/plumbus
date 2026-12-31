# Upgrading to core 0.9 (beta)

Core 0.9 is the beta line of the next coordinated release family. It carries breaking changes, so every package moves to a new minor line and the family is first published as **`-beta.N` prereleases under a branch-named npm dist-tag** (`plumbus-next` while it is tagged from that branch).

The 0.8 numbers now belong to the stable **stabilization family** published from `main` to npm `latest`: core 0.8.1, UI 0.9.0, MCP 0.7.0, voice 0.6.0, auth 0.3.1 and the other add-ons 0.3.0 (see [the stabilization guide](./upgrading-stabilization.md)). The beta line, published until now as core `0.8.0-beta.N`, therefore moved up one minor: core **0.9**, UI **0.10**, MCP **0.8**, voice **0.7** and the other add-ons **0.4**, still under the `plumbus-next` dist-tag. This release is prepared on **2026-10-14** as repository release **`v0.9.0-beta.0`**. `latest` keeps pointing at the stable 0.8 family until the beta is promoted.

Core 0.9.0-beta.0 contains everything in the 0.8.0-beta.N line plus every stable change merged from `main`: the core 0.8.0 stabilization (PLB-01 to PLB-10), core 0.8.1, auth 0.3.1 and the Vitest 5.0.4 toolchain. See [Included in v0.9.0-beta.0](#included-in-v090-beta0).

## v0.9.0-beta.44 (2026-12-30): performance and fixes of stable 0.8.13

Prepared for repository release `v0.9.0-beta.44` under npm dist-tag `plumbus-next`. Every package advances except `@plumbus/auth-cognito` and `@plumbus/ai-decision-typesafe`: `@plumbus/core` **0.9.0-beta.36**, `@plumbus/ui` **0.10.0-beta.13**, `@plumbus/mcp` **0.8.0-beta.10**, `@plumbus/voice` **0.7.0-beta.5**, `@plumbus/api` **0.4.0-beta.12**, `@plumbus/chat` **0.4.0-beta.11**, `@plumbus/payments` **0.4.0-beta.5** and the others as listed in their changelogs. Peer ranges unchanged.

**Check before upgrading:**

- **Voice:** update `@plumbus/voice` and its provider packages together. Recorded voice costs go down, because a turn no longer includes the usage of earlier turns.
- **Events:** after a hard crash up to 100 events can be sent again instead of one. Consumers must already accept repeats.
- **Generated UI:** regenerate the client. `dedupeQueries` no longer shares requests during server rendering, and GET requests send no `Content-Type`.
- **Tokens:** `createOidcAdapter()` remembers a verified token for up to 60 seconds. Set `tokenCacheTtlSeconds: 0` if revoked keys must take effect at once.

New: [full-text search](./core-concepts/entities.md#full-text-search-core-090-beta36) on entities, as in stable core 0.8.11.

Index definitions written for core 0.8 (`method`, `opclass`, `{ column, opclass }`, object `where`) work unchanged and keep their names, so moving up rebuilds nothing. Trigram indexes get the `pg_trgm` extension from `plumbus migrate generate` and `plumbus migrate push`. Details: [entity indexes](./sdk-reference/data-layer.md#entity-indexes-beyond-plain-fields-core-090-beta17).

Two entries with the same explicit index `name` on one entity are now refused by `defineEntity`.

No migration is required. `plumbus migrate generate` adds indexes for flows, schedules, dead letters, chat, payments, MCP tasks and spending limits; on large tables create them with `CREATE INDEX CONCURRENTLY` first.

## v0.9.0-beta.43 (2026-12-28): safer retries, spending limits, lossless schedules, exact decimals

Prepared for repository release `v0.9.0-beta.43` under npm dist-tag `plumbus-next`. Nine packages: `@plumbus/core` **0.9.0-beta.35**, `@plumbus/mcp` **0.8.0-beta.9**, `@plumbus/api` **0.4.0-beta.11**, `@plumbus/ai-bedrock` **0.4.0-beta.3**, `@plumbus/ai-decision` **0.4.0-beta.3**, `@plumbus/ai-decision-openai` and `-typesafe` **0.4.0-beta.2**, `@plumbus/ai-decision-laya` **0.4.0-beta.1**, and the new `@plumbus/storage` **0.4.0-beta.0**. mcp and api need this core.

**Check before upgrading:**

- **Modules that never loaded now stop the app.** `plumbus start`, `dev`, `worker` and `mcp serve` fail on a module under `app/` that cannot be imported. Fix or remove it, or set `PLUMBUS_STRICT_DISCOVERY=false` to skip it as before.
- **MCP clients get structured results.** A client may validate each result against the published `outputSchema`. Turn it off with `structuredOutput: false` or `plumbus mcp serve --no-structured-output`.
- **MCP manifests change:** limits such as `maximum` are keywords now. Generate them again and commit them.

No migration, unless you turn on the [spending limits](ai/spending-limits.md) (two tables). Everything else is opt-in; the core changelog lists it, with the fixes to `findPage` and `migrate push`.

## v0.9.0-beta.25 (2026-12-14): security fixes

Prepared for repository release `v0.9.0-beta.25` under npm dist-tag `plumbus-next`. Seven packages advance: `@plumbus/core` **0.9.0-beta.22 → 0.9.0-beta.23**, `@plumbus/mcp` **0.8.0-beta.3 → 0.8.0-beta.4**, `@plumbus/chat` **0.4.0-beta.9 → 0.4.0-beta.10**, `@plumbus/payments` **0.4.0-beta.3 → 0.4.0-beta.4**, `@plumbus/payments-stripe` **0.4.0-beta.1 → 0.4.0-beta.2**, `@plumbus/ui` **0.10.0-beta.8 → 0.10.0-beta.9** and `@plumbus/voice-livekit` **0.4.0-beta.4 → 0.4.0-beta.5**. Every other package stays. Peer ranges unchanged. No required migration; the behaviour changes below are what an upgrading app may notice.

- **`@plumbus/core`:**
  - An `action`/`job` declared `api.method: 'GET'` logs a startup warning (`rejectActionsOverGet: true` refuses it), and its `api.idempotency.required` now applies.
  - A queued `job` with `api.idempotency.required` replays the first `202`/`jobId` for a retry with the same key.
  - Approval digests and HTTP idempotency fingerprints keep `bigint` (and, for approvals, `Date`, `Map`, `Set`, `URL`, `RegExp`) values apart. Plain JSON is unchanged. Pending approvals whose input holds such a value must be requested again.
  - A worker dead-letters a queued job whose stored tenant differs from the message's.
  - The final audit-failure log names only record ids and actions.
  - Anthropic credentials never follow a cross-origin redirect.
  - Provider SSE lines are capped at 32 MiB.
  - `plumbus mcp serve --filter-anonymous-discovery` is available.
- **`@plumbus/mcp`:**
  - Opt-in `filterAnonymousDiscovery` (`MCP_REQUEST_GUARD_VERSION` 3).
  - The task path of `kind: 'job'` tools creates one task per idempotency key and returns it on retry.
- **`@plumbus/chat`:**
  - Sessions and pending actions are bound to the tenant.
  - Per-user budgets and user cooldowns count per tenant.
  - `streamDeltas` reparsing is bounded.
- **`@plumbus/payments` / `@plumbus/payments-stripe`:**
  - Seller-account webhooks no longer bind a pending charge or subscription that is not provably theirs; they are deferred and retried.
  - A fee mismatch is skipped and audited.
  - A direct charge's webhook that arrives before `createCharge` returns fails once and applies on retry.
- **`@plumbus/ui`:** the generated `dedupeQueries` client never shares an in-flight GET across credentials.
- **`@plumbus/voice-livekit`:**
  - The agent worker processes only its bound participant.
  - The browser accepts agent events and audio only from an agent participant. An agent with a custom identity and no agent grant needs `agentIdentity`.
- **Dependencies and CI:**
  - Hono resolves to 4.13.27 (five advisories fixed).
  - The Protocol A CI job pins its actions to commit SHAs.

## v0.9.0-beta.24 (2026-12-14): main 0.8.8–0.8.10 merge (remote MCP, security & memory fixes) and framework performance pass

Prepared for repository release `v0.9.0-beta.24` under npm dist-tag `plumbus-next`. Twenty packages advance (`@plumbus/core` **0.9.0-beta.21 → 0.9.0-beta.22**, `@plumbus/mcp` **0.8.0-beta.2 → 0.8.0-beta.3**, `@plumbus/api` **0.4.0-beta.7 → 0.4.0-beta.8**, `@plumbus/chat` **0.4.0-beta.8 → 0.4.0-beta.9**, `@plumbus/auth` **0.4.0-beta.2 → 0.4.0-beta.3**, `@plumbus/ui` **0.10.0-beta.7 → 0.10.0-beta.8**, `@plumbus/voice` **0.7.0-beta.3 → 0.7.0-beta.4**, `@plumbus/payments` **0.4.0-beta.2 → 0.4.0-beta.3**, `@plumbus/payments-stripe` **0.4.0-beta.0 → 0.4.0-beta.1**, `@plumbus/voice-livekit` **0.4.0-beta.3 → 0.4.0-beta.4**, `@plumbus/voice-soniox` **0.4.0-beta.2 → 0.4.0-beta.3**, and `ai-bedrock`, `ai-decision`, `auth-cognito`, `chat-ui`, `knowledge-base`, `voice-deepdub`, `voice-elevenlabs`, `voice-minimax`, `voice-openai` to **0.4.0-beta.2**). Peer floor raised: `@plumbus/mcp` `0.8.0-beta.3` and `@plumbus/api` `0.4.0-beta.8` now require `@plumbus/core` `>=0.9.0-beta.22 <0.10.0` (they import the idempotency and MCP tool-name helpers merged from core 0.8.8). No required migration unless opting into `@plumbus/auth` migration `0002` (`loginStartLimit`) or `@plumbus/mcp` `durableTaskSessionBinding`.

- **From `main` (`0.8.8`–`0.8.10`):** remote MCP servers (permission-aware discovery, OAuth protected-resource auth, safe idempotent retries, custom tool names, DNS rebinding guard, fair session capacity, durable task session binding); `@plumbus/auth` login-start rate limiting, key-id validation, and PostgreSQL store hardening; Tier 2 memory & GC leak fixes across core, chat, voice, auth, MCP, payments, and add-ons.
- **Performance (Pass 1 & Pass 2):**
  - `@plumbus/core`: lazy transaction/repository routing, O(1) idempotency pruning and streaming `hashPayload` / `digestApprovalInput`, single-SQL fair `FlowLaneTracker` claims, fixed `FlowEngine` `flow.lease.expired` audit noise and `lastWrittenStep` leak, collapsed `retention.ts` table/clock probes, `WeakMap`-cached `toOpenAIStrictOutputSchema`/`restoreOmittedOptionalProperties`/`hydrateCompiledFlow`, incremental O(N) SSE stream parsing, governed artifact LRU cache, batched approvals invalidation/expiration, hoisted server/worker deps, callback-style `requestId` hooks, and singleflight `resolveAiOverrides`.
  - `@plumbus/chat`: O(N) `streamDeltas` incremental JSON parsing, bounded summarization `listTurns` queries, `WeakMap`-cached tool schema compilation, clamped `truncateJson`, skipped unused `answerObs` in agent mode, removed redundant confirm-resume lease renewal, and concurrent budget aggregations.
  - `@plumbus/api`, `@plumbus/auth`, `@plumbus/mcp`, `@plumbus/payments`, `@plumbus/voice`, `@plumbus/voice-soniox`: eliminated redundant partner route input parses and cached query coercion/tenant boundaries; O(1) auth callback duplicate checks; O(1) MCP alias resolution and O(S) `evictForCapacity`; lazy payment webhook contexts and concurrent tenant lookups; cached voice provider catalogs, clearable transcription timeout controllers, and zero-copy `Uint8Array` Soniox uploads with pre-filtered pagination.

## v0.9.0-beta.22 (2026-12-10): multi-turn `descriptionPlacement`, OpenAI Responses streaming, incremental chat `streamDeltas`, extended `ChatUsage`

Prepared for repository release `v0.9.0-beta.22` under npm dist-tag `plumbus-next`. Two packages change: `@plumbus/core` **0.9.0-beta.19 → 0.9.0-beta.20** and `@plumbus/chat` **0.4.0-beta.6 → 0.4.0-beta.7**. Every other package stays. Peer ranges unchanged. No migration. Everything is opt-in; an app that changes nothing behaves as before.

- **`PromptDefinition.descriptionPlacement` (`@plumbus/core`):** set `descriptionPlacement: 'user'` on multi-turn prompts so `system` stays strictly `prompt.system` (preserving prompt-cache prefixes) and the rendered `description` is prepended as the leading `user` message before `messages`. See [AI integration › prompt caching](./ai/ai-integration.md#prompt-caching-anthropic--bedrock).
- **OpenAI `/v1/responses` streaming and `api: 'responses'` (`@plumbus/core`):** `createOpenAIAdapter().stream()` now streams `/v1/responses` SSE (text deltas, full usage including `cachedInputTokens`/`cacheWriteTokens`/`reasoningTokens`, `toolCalls`, and `providerState`); `createOpenAIAdapter({ api: 'responses' })` routes all `complete()` and `stream()` calls through `/v1/responses` so Responses-only options such as `cache: { ttl: '12h' }` work without caller tools.
- **`defineChat({ streamDeltas })` and extended `ChatUsage` (`@plumbus/chat`):** opt into token-level `message.delta` streaming from structured JSON outputs (`true` or `{ gate?, extractText? }`) with automatic `message.replaced` reconciliation; `turn.completed.usage` now preserves provider-reported `cachedInputTokens`, `cacheWriteTokens`, and `reasoningTokens`. See [defining chats › incremental structured-output streaming](./chat/defining-chats.md#incremental-structured-output-streaming-streamdeltas).

## v0.9.0-beta.21 (2026-12-04): entities without mutation audit, a light test entry, test schemas, short flow delays in tests

Prepared for repository release `v0.9.0-beta.21` under npm dist-tag `plumbus-next`. One package changes: `@plumbus/core` **0.9.0-beta.18 → 0.9.0-beta.19**. Every other package stays. Peer ranges unchanged. No migration. Everything is opt-in; an app that changes nothing behaves as before.

- **`defineEntity({ audit: 'none' })`:** the repository writes no audit row for that entity's creates, updates and deletes (single or set-based). For bookkeeping the app keeps for its own machinery, whose every write would otherwise be a ledger row nobody acts on; audit the act that caused the writes where it happens. A cross-tenant refusal is still recorded. See [entities](../packages/plumbus-core/instructions/entities.md).
- **`@plumbus/core/testing/light`:** `describe`, `it`, `expect`, `vi` and the four hooks without loading the framework. Use it in test files that need nothing else and in every `setupFiles` module. `setDefaultReadCeiling({ maxRows?, mode? })` (also from the root) sets the read ceiling of repositories built without a policy; a setup file can make direct repositories refuse over-ceiling reads with `{ mode: 'error' }`. See [testing › the light entry](../packages/plumbus-core/instructions/testing.md#the-light-entry-plumbuscoretestinglight).
- **Test schemas in a shared test database** (`@plumbus/core/testing`): `createTestSchema`, `dropTestSchema`, `recreateTestSchema`, `emptyTestDatabase`, `setTestSearchPath`, `setTestRoleSearchPath`, `testTableName` and the statement forms, so tests that share one kept database work in a schema of their own instead of a database per run. `hasMigrationHistory(db)` (root) checks for the migration history table without creating it.
- **`workers.flowSkipDelaysUpToMs`** (`PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS`): a flow delay step at most that long is due at once; it still parks and schedules its wake, longer delays wait in full. For tests; refused in production. See [flows › delay step](./core-concepts/flows.md).

## v0.9.0-beta.20 (2026-11-25): thinking levels for every GPT-6 model

Prepared for repository release `v0.9.0-beta.20` under npm dist-tag `plumbus-next`. One package changes: `@plumbus/core` **0.9.0-beta.17 → 0.9.0-beta.18**. Every other package stays. Peer ranges unchanged. No migration. (Repository release `v0.9.0-beta.19` published core 0.9.0-beta.17 with a test-only change.)

- **Fixed:** `ProviderModel.reasoningEfforts` from `listModels()` was `null` for `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-cyber` and `gpt-6-rosalind`, so a thinking-level picker built from it was empty for those models. Every `gpt-6*` model now reports `low` to `max`; `none` only for `gpt-6-sol`, `gpt-6-luna` and `gpt-6.1-terra`, where OpenAI documents it. Request validation is unchanged. See [AI integration](./ai/ai-integration.md).

## v0.9.0-beta.18 (2026-11-24): uploads, entity indexes beyond fields, hand-written migrations, `withAuditWriter`; audit outbox removed

Prepared for repository release `v0.9.0-beta.18` under npm dist-tag `plumbus-next`. Three packages change: `@plumbus/core` **0.9.0-beta.16 → 0.9.0-beta.17**, `@plumbus/api` **0.4.0-beta.6 → 0.4.0-beta.7**, `@plumbus/ui` **0.10.0-beta.6 → 0.10.0-beta.7**. Peer ranges unchanged. Consumer agents: [`instructions/upgrading-uploads-indexes-and-migrations.md`](../packages/plumbus-core/instructions/upgrading-uploads-indexes-and-migrations.md).

**Breaking (beta): the audit outbox of v0.9.0-beta.17 is removed.** `createAuditOutbox`, `runWithAuditOutbox`, `relayAuditOutbox`, `auditOutboxTable`, `auditOutboxDdl`, `AUDIT_OUTBOX_TABLE`, `workers.auditOutboxRelayIntervalMs` / `PLUMBUS_AUDIT_OUTBOX_RELAY_INTERVAL_MS` and the `audit_outbox` framework table are gone. An app that used it:

1. Builds its own with `withAuditWriter(ctx.audit, writer)`: the writer inserts each success record (it carries its `id`) into a table of the app's own in the transaction, and after the commit the app hands the records to `createDatabaseAuditWriter(ledgerDb).writeMany(events)` (an id it already holds is ignored) and deletes them; a scheduled flow relays leftovers. See [tenant data planes › audit records of work in a transaction the app opens](./sdk-reference/tenant-data-planes.md#audit-records-of-work-in-a-transaction-the-app-opens-withauditwriter).
2. Drains the old table first: keep the old relay running (or copy the rows to the new table) until `SELECT count(*) FROM audit_outbox` is 0 on every database.
3. Runs `plumbus migrate generate`: in a stream that created `audit_outbox` it emits `DROP TABLE "audit_outbox" CASCADE`. Apply it after step 2. A stream that never generated it gets no change.

An app that never called these is not affected; its next `generate` of a stream generated with beta.16 drops the empty table.

**Fixed without a change on your side:** `plumbus start` / `plumbus dev` hand `export const onAuditWriteFailure` to the API server too (it reached only the worker); `plumbus generate`'s OpenAPI describes streamed answers as `application/octet-stream`; a generated migration file always sorts after every journal entry and creates the schemas it uses (`CREATE SCHEMA IF NOT EXISTS`; a new app's first stream failed on an empty database); split UI client modules import only the helpers they call.

### Uploads

`streamedUploadInput({ maxBytes, contentTypes? })` as one input field: the body arrives as bytes, read while sent, after access and `authorize`; other fields from `x-plumbus-input` (base64url JSON) or the query string; 413 past `maxBytes`, 415 for another type. Adopt:

```ts
input: z.object({ invoiceId: z.string(), file: streamedUploadInput({ maxBytes: 50 * 1024 * 1024 }) }),
handler: async (ctx, input) => { for await (const chunk of input.file) await sink.write(chunk); return { ok: true }; },
```

Client: `await attachInvoiceScan({ invoiceId }, { body: file })`. Remove base64 fields and raise nothing else: the route's body limit does not apply to an upload, `maxBytes` does. Details: [capabilities › taking a file](./core-concepts/capabilities.md#taking-a-file-streamed-uploads).

### Entity indexes beyond fields

Framework columns (`createdAt`, `updatedAt`, `id`, `tenantId`), `columnOptions` (order, nulls, operator class), `expressions` (with `name`), `where` (partial), `using` gin/gist/hash/brin:

```ts
{ columns: ['tenantId', 'createdAt'], columnOptions: { createdAt: { order: 'desc' } } },
{ columns: [], expressions: ['lower(display_name)'], name: 'customer_display_name_lower_idx' },
{ columns: ['state'], where: "state = 'pending'", name: 'invoice_pending_idx' },
{ columns: ['displayName'], columnOptions: { displayName: { opclass: 'gin_trgm_ops' } }, using: 'gin', name: 'customer_display_name_trgm_idx' },
```

Entries written for core 0.8 (`method`, `opclass`, object `where`) work as they are. Then `plumbus migrate generate`. Details: [data layer › entity indexes beyond plain fields](./sdk-reference/data-layer.md#entity-indexes-beyond-plain-fields-core-090-beta17).

### Hand-written migrations

`plumbus migrate new <name> [--no-transaction]` for an extension, a trigger, an index on a framework table or table storage settings: write the SQL, `plumbus migrate apply`. Details: [data layer › hand-written migrations](./sdk-reference/data-layer.md#hand-written-migrations-plumbus-migrate-new-core-090-beta17).

### Root exports

`AuditWriteFailure`, `AuditSuccessHold`, `recordAfterEffects`, `holdAuditSuccess`, `AUDIT_RETRY_DELAYS_MS`, `withAuditWriter` and the upload names.

## v0.9.0-beta.17 (2026-11-23): streamed answers, audit outbox for tenant-plane work, per-row bulk insert audit, `notIn`, audit failure hook, dead letters on tenant planes

Prepared for repository release `v0.9.0-beta.17` under npm dist-tag `plumbus-next`. Three packages change: `@plumbus/core` **0.9.0-beta.15 → 0.9.0-beta.16**, `@plumbus/api` **0.4.0-beta.5 → 0.4.0-beta.6**, `@plumbus/ui` **0.10.0-beta.5 → 0.10.0-beta.6**. Every other package stays. Peer ranges unchanged: the `@plumbus/api` and `@plumbus/ui` changes detect a streamed answer structurally and do nothing with a core that has none. Consumer agents: [`instructions/upgrading-streams-and-audit-outbox.md`](../packages/plumbus-core/instructions/upgrading-streams-and-audit-outbox.md).

**Upgrade:** install `@plumbus/core@0.9.0-beta.16` (and `@plumbus/api@0.4.0-beta.6`, `@plumbus/ui@0.10.0-beta.6` where used; dist-tag `plumbus-next`), then run `plumbus migrate generate` for every migration stream (spine and tenant streams alike) and apply it: it adds the framework table `audit_outbox` (empty until something uses it).

**Behaviour changes**
- `plumbus migrate generate` emits `audit_outbox` (additive; 23 framework tables).
- A `failure`/`denied` record that a transaction's audit binding could not write after the transaction ended is reported through the audit service's `onWriteFailure` (`final: true`; default log line `[plumbus] audit record lost …`) instead of its own `console.error` line.
- A custom `Repository` implementation now receives `notIn` among the filters and a second argument to `createMany`; it must apply `notIn` or refuse it.

### Streamed capability answers

A capability that answers with a file declares `output: streamedBodyOutput` and returns `streamedBody(source, { contentType, contentLength?, fileName? })`; the route sends the bytes while the client reads them, so the answer is never held in memory and can exceed any JSON body. Authentication, access, `authorize` and the audit row run as for any capability. Adopt:

```ts
output: streamedBodyOutput,
handler: async (ctx, input) => {
  const file = await openArchive(input.id);                 // Readable or async iterable of bytes
  return streamedBody(file.body, { contentType: 'application/zip', contentLength: file.size, fileName: file.name });
},
```

Remove `api.idempotency.required` and MCP exposure from such a capability (both are refused). The generated client (`plumbus ui generate`) returns the `Response` for it: `const blob = await (await downloadArchive(input)).blob()`. Details: [capabilities › answering with bytes](./core-concepts/capabilities.md#answering-with-bytes-streamed-answers).

### Audit outbox for work on a tenant plane (removed in v0.9.0-beta.18)

For a host whose requests audit on the spine while its handlers write on a tenant plane in their own transaction: `runWithAuditOutbox(ctx.audit, handle.db, (tx, audit) => …)` (or `createAuditOutbox(ctx.audit)` → `bind(tx)` inside, `flush(handle.db)` after the commit) keeps each success record in `audit_outbox` in that transaction and delivers it to the spine after the commit. No spine connection is held during the tenant transaction, a rolled-back write leaves no record, and a record the spine does not take survives a crash and is delivered by the worker relay. Turn the relay on with `PLUMBUS_AUDIT_OUTBOX_RELAY_INTERVAL_MS=60000` (or `workers.auditOutboxRelayIntervalMs`). Details: [tenant data planes › audit records of tenant-plane work](./sdk-reference/tenant-data-planes.md#audit-records-of-tenant-plane-work-audit-outbox).

### Repository: `createMany` per-row audit, `notIn`

- `createMany(records, { audit: 'per-row' })` writes one `<Entity>.create` audit row per record (as `create()`), inserted together. Default: one summary row, as before.
- `notIn: { field: values }` excludes rows holding any of the values (`<> ALL`, one array parameter), on every read and set-based write. An empty list excludes nothing; NULL columns do not match (as `notEq`).

### `onAuditWriteFailure`

Export `onAuditWriteFailure(failure)` from `app/server.ts` (or pass it to `createServer` / `createWorkerPool`) to count or alert on audit records of finished work that could not be written: `final: false` while retried in the background or kept for the outbox relay, `final: true` when lost. It replaces the default error log line for the services the framework builds.

```ts
// app/server.ts
export function onAuditWriteFailure(failure: AuditWriteFailure): void {
  metrics.increment('audit_write_failures', { final: String(failure.final) });
  if (failure.final) alerts.raise('audit-record-lost', { records: failure.events.length });
}
```

### Dead letters on tenant planes

`plumbus events dead-letter list --tenant <ref>` / `--all-tenants`, `resolve <id> --tenant <ref>`, and the new `resolve-all` (`--event-type`, `--consumer`, `--before`, or `--every`) reach tenant planes through `app/server.ts`'s `dataPlaneResolver` and `listTenantRefs`. To settle a pile nobody will redeliver so retention can remove it: `plumbus events dead-letter resolve-all --event-type <type> --all-tenants --note "…"`. From code: `resolveEventDeadLetters(db, filter, { actor, note })`.

## v0.9.0-beta.16 (2026-11-23): flow lanes, event and job retention, bounded flow rows, set-based writes, idempotency records on the tenant's plane, success audit rows, connection ceiling

Prepared for repository release `v0.9.0-beta.16` under npm dist-tag `plumbus-next`. One package
changes: `@plumbus/core` **0.9.0-beta.14 → 0.9.0-beta.15**. Every other package and all peer
ranges stay unchanged. Behaviour changes are listed under "On upgrade" (flows) and in the
success audit rows and `in` list sections below.
Consumer agents: [`instructions/upgrading-set-writes-and-audit.md`](../packages/plumbus-core/instructions/upgrading-set-writes-and-audit.md).

**Upgrade:** install `@plumbus/core@0.9.0-beta.15` (dist-tag `plumbus-next`), then run
`plumbus migrate generate` and apply the generated migration: the seven framework indexes
(below) and the `request_idempotency` framework table (see idempotency records).

**Installing with npm needs npm 11+.** npm 10 (bundled with Node 22) fails to install
`@plumbus/core` without a lockfile with `Cannot read properties of null (reading 'edgesOut')`.
This is an npm 10 bug triggered by Vitest's optional peers, and earlier core releases hit it too.
Build backend images on `node:24-alpine` (npm 11), or run `npm install -g npm@11` first on a
Node 22 image; see [deployment](../packages/plumbus-core/instructions/deployment.md). pnpm is
not affected.

### Core: flow lanes, event and job retention, bounded flow rows

**On upgrade (no setting needed)**

- **The failed-flow sweep reads only recent failures.** After one full pass per process it reads
  failed executions updated since its last complete pass (less five minutes). Serve it with the
  new index (below); without it the window falls back to the existing status index.
- **A flow step writes only what it changed:** `state` is left out of the update when the step
  did not change it, `step_history` when it added no entry.
- **Fix: claims after a release for a missing definition.** A worker that released an execution
  because it lacked its definition sent its 60-second skip list to PostgreSQL as a tuple
  (`malformed array literal`), so every claim it made in that window failed. Fixed.

**Opt in**

| Need | Setting | Docs |
|------|---------|------|
| One tenant or one long flow must not take every runner slot; spine sweeps need a slot (#26, #118) | `workers.flowLanes: { reservedUntenanted, maxPerTenant, maxPerFlow, lanes, tenantOrder }` or `PLUMBUS_FLOW_RESERVED_UNTENANTED`, `PLUMBUS_FLOW_MAX_PER_TENANT`, `PLUMBUS_FLOW_MAX_PER_FLOW`, `PLUMBUS_FLOW_TENANT_ORDER` | [flows › flow lanes](./core-concepts/flows.md#multi-worker-safety--leasing) |
| Prune `event_outbox`, `event_idempotency`, `event_dead_letter`, `job_executions` (#30, #51, #84, #157, #44) | `frameworkRetention: { keepDays, eventOutbox, eventIdempotency, eventDeadLetter, jobExecutions }` (each `true` or `{ keepDays }`) | [flows › retention](./core-concepts/flows.md#operations-claim-indexes-and-retention-of-finished-rows) |
| Settle event dead letters so retention can delete them | `plumbus events dead-letter resolve <id>`, `resolveEventDeadLetter(db, id, { actor, resolution, note })`; `retry` now marks the row `retried` | [events › resolving dead letters](./core-concepts/events.md#resolving-dead-letters-core-090-beta15) |
| Bound `step_history` of looping flows (#205) | `workers.flowStepHistoryLimit` / `PLUMBUS_FLOW_STEP_HISTORY_LIMIT` (e.g. 200) | [flows › history](./core-concepts/flows.md#flow-execution-history) |
| Keep the framework off a host-relayed `event_outbox` (#200) | `workers.eventOutboxPump: 'none'` / `PLUMBUS_EVENT_OUTBOX_PUMP=none`, or `export const pumpEventOutbox = (tenantRef) => boolean` | [configuration](./sdk-reference/configuration.md#event-delivery-and-scheduler-activation) |
| Ask for an early outbox visit under `outboxIdleBackoffMaxMs` | `pool.wakeOutbox(tenantRef?)` | same |

**Migration.** Seven new indexes on framework tables, for every database the app migrates (spine
and tenant planes): `flow_exec_failed_idx`, `flow_exec_updated_idx` (#166: `updated_at DESC, id
DESC` for newest-first lists), `event_outbox_dispatched_idx`, `event_idempotency_processed_idx`,
`event_dead_letter_unresolved_idx`, `event_dead_letter_resolved_idx`, `job_exec_finished_idx`.
Run `plumbus migrate generate`; the generated file holds only these `CREATE INDEX IF NOT EXISTS`
statements. On large tables make it non-transactional before applying it:

```sql
-- plumbus:no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS "event_outbox_dispatched_idx" ON "event_outbox" USING btree ("dispatched_at") WHERE status = 'dispatched';
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "event_idempotency_processed_idx" ON "event_idempotency" USING btree ("processed_at");
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "event_dead_letter_unresolved_idx" ON "event_dead_letter" USING btree ("event_id") WHERE (metadata->>'resolvedAt') IS NULL;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "event_dead_letter_resolved_idx" ON "event_dead_letter" USING btree (("metadata"->>'resolvedAt')) WHERE (metadata->>'resolvedAt') IS NOT NULL;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "flow_exec_failed_idx" ON "flow_executions" USING btree ("updated_at") WHERE status = 'failed';
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "flow_exec_updated_idx" ON "flow_executions" USING btree ("updated_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "job_exec_finished_idx" ON "job_executions" USING btree ("completed_at") WHERE status IN ('completed', 'failed', 'dead_lettered');
```

A retention class whose index is missing on a database is skipped there (warning
`Framework retention skipped tables whose index is missing`), so turning a class on before the
migration does not scan the table.

**New exports:** `FlowLaneKind`, `FRAMEWORK_RETENTION_CLASSES`, `sweepFailedFlowsSince`,
`resolveEventDeadLetter`, `EventDeadLetterResolution`, `createTransactionRunner`,
`readPendingMigrations`; types `FlowLanesConfig`, `FlowLaneDefinition`, `FlowTenantOrder`,
`FlowLaneSnapshot`, `FlowLaneFull`, `FlowLaneEntry`, `FlowClaimFilter`, `FrameworkRetentionClass`,
`FrameworkRetentionClassOption`, `SweepFailedFlowsOptions`, `SweepFailedFlowsResult`,
`ResolveEventDeadLetterOptions`, `TransactionRunnerConfig`, `PendingMigration`. Additive API:
`claimNext(batchSize, filter?)`, `FlowEngineConfig.stepHistoryLimit`, `WorkerPoolConfig.flowLanes`
/ `flowStepHistoryLimit` / `pumpEventOutbox`, `WorkerPool.flowLanes` / `wakeOutbox`,
`DispatcherConfig.pumpEventOutbox`, metrics `plumbus_flow_lane_running` and
`plumbus_flow_lanes_full`.

### Core: set-based repository writes and narrower reads

Additive except where marked. No migration is required; `plumbus migrate generate` emits one new
framework table (below).

- **`deleteMany(query, { limit, …filters, orderBy?, audit? })` and
  `updateMany(query, values, { … })`** change at most `limit` matching rows in one statement and
  return `{ count, ids }`. `limit` is required. Audited per row by default — the same rows a loop of
  `delete(id)` / `update(id, …)` writes, inserted in one multi-row `INSERT` per 1000 — or with one
  summary row per statement (`audit: 'summary'`: count and masked filter, no ids). They are writes
  for lazily opened capability transactions. Optional on the `Repository` type; the Drizzle and
  in-memory repositories have them. See [data layer](./sdk-reference/data-layer.md#deletemanyquery-options--updatemanyquery-values-options--set-based-writes).
- **`contains: { jsonField: value }`** filter (`col @> $1::jsonb`) on every read and set-based
  write; a non-json field is refused. Entities declare a GIN `jsonb_path_ops` index with
  `indexes: [{ columns: ['assetIds'], using: 'gin' }]` (`plumbus migrate generate` emits it;
  build it `CONCURRENTLY` on a large table).
- **`in` lists are one array parameter** (`col = ANY($1::uuid[])`) for uuid, text, varchar,
  integer, numeric, real/double and boolean columns. A list past 65,535 values no longer fails, and
  every length shares one statement. SQL text changes; results do not. Timestamps, json and
  host-named enum columns keep one parameter per value.
- **`update(id, values, { returning: false })`** reads back only `id` and resolves `undefined`.
  The signature is one generic method, so custom `Repository` implementations still compile.
- **`createRepository` returns `FrameworkRepository<T>`**, where `findManyFields`, `exists`,
  `findPage`, `updateWhere`, `deleteMany` and `updateMany` are not optional — a host's own data
  surface over the repository reaches keyset paging without `!`.
- `count`, `exists`, `aggregate` and `findPage` take `QueryFilters` (the four filters plus
  `contains`). New `AuditService.recordMany` (optional) and `AuditWriter.writeMany` (optional);
  `recordAuditBatch(service, entries)` falls back to `record` per entry.
- Projection (`findManyFields`), `exists`, `count` and keyset `findPage` already existed
  (beta.13 and earlier); nothing changes for them.

### Core: idempotency records on the database the host chooses

- **`createDatabaseIdempotencyStore({ resolveDatabase })`** decides per request where an
  `Idempotency-Key` record is kept: `({ principal, auth, plane, database }) => ({ database, plane,
  schema?, release? }) | undefined`. A host with `requestDataPlane: 'control-plane'` returns the
  tenant's plane so stored answers stay off the control plane. When the target is not the
  request's database, the completion is written right after the capability returns instead of
  inside its transaction (the crash window of a capability without a transaction).
  `IdempotencyStore.completeInTransaction` may resolve `false` ("complete after"), and the new
  optional `IdempotencyStore.release` is called once per claimed request: by `executeIdempotently`
  (`/api` routes) and, from core 0.9.0-beta.29, by `executeIdempotent` (MCP tool calls,
  `@plumbus/api` partner routes, nested `ctx.capabilities.invoke`), after the completion or abort,
  or when the parent transaction commits or rolls back. `resolveDatabase` is also asked when the
  caller has no request database (a nested invoke): its `database` is then absent.
  The core `/api` routes pass `auth` in the store options.
- **`request_idempotency` is a generated framework table** (`core_plumbus.request_idempotency`,
  in `FRAMEWORK_TABLE_NAMES`): the next `plumbus migrate generate` adds it to every stream you
  generate, an app's own tenant stream included. A database that already has it in `core_plumbus`
  (from `migrations/durable-tenant/0003` or `requestIdempotencyDdl('core_plumbus')`) is recognised
  by the generator's drift check when it can reach that database; otherwise `plumbus migrate apply`
  refuses the duplicate `CREATE TABLE` and you regenerate with the database reachable. The spine's
  shipped table stays unqualified (`migrations/spine/0001`); to use the generated one there pass
  `spineSchema: 'core_plumbus'`. New export `createRequestIdempotencyTable(schema?)`.

### Core: success audit rows

**Behaviour change.** No migration.

- **In the transaction.** An `action` / `eventHandler` with a framework transaction and the
  default audit service writes its `capability.<name>` success row inside that transaction, on
  its connection, before commit (it was inserted after commit on a second pool checkout). It
  commits with the work; a failed insert rolls the work back and the call fails, instead of
  failing a call whose work had already committed. Audit row content is unchanged; the row's
  timestamp is now before the commit rather than after it.
- **After the work, never failing the call.** The success row of an action, event handler or job
  without a framework transaction (`transactional: false`, AI or external effects, `job`, the
  outbox kill switch), with a custom audit service, or nested and written after its parent
  committed, no longer throws `Audit persistence failed` when it cannot be written. It is retried
  in the background with the same id (1 s, 5 s, 30 s, 2 min, 10 min) and reported each time —
  by default an error-level log line `[plumbus] audit record could not be written; retrying in
  the background`, and `[plumbus] audit record lost …` after the last retry. Both lines name only
  each record's `id` and `action` — never its metadata, actor or tenant; an `onWriteFailure` hook
  receives the full records as `failure.events`.
  Alert on that line, or pass `createAuditService({ onWriteFailure, retryDelaysMs })`. A row is
  lost only if the process dies before a retry lands. A held success record of a lazily opened
  transaction that never opened is written the same way. **Queries** keep writing their success
  row before the answer and fail when it cannot be written; `denied` and `failure` rows are
  unchanged (written at once, a failed write fails the call).
- **`audit: { event, deferSuccess: true }`** (opt-in) on a capability without a framework
  transaction holds all its success rows (repository writes, events, `ctx.audit`, its own row)
  until the handler ends, then writes them in one batch — for a handler running its own tenant
  transaction, which otherwise waited for an audit insert on a second connection.
- **`audit: { event, success: false }`** (opt-in) drops only the success row of an action;
  denied and failed calls, and its data rows, are still recorded.
- New exports from `audit/`: `recordAfterEffects`, `holdAuditSuccess`, `AUDIT_RETRY_DELAYS_MS`,
  types `AuditWriteFailure`, `AuditSuccessHold`; `AuditServiceConfig.retryDelaysMs`,
  `onWriteFailure`.

### Core: one connection ceiling across data planes, per-pool session settings

Opt-in; nothing changes unless set.

- **`createPooledDataPlaneResolver({ maxTotalConnections, connectionWaitMs })`**: one ceiling on
  server connections across every plane the resolver opens. `connect` receives
  `request.connectionBudget` and must pass it to `openDataPlaneConnection({ connectionBudget })`
  (a plane opened without it is refused). With no free slot the resolver closes the least
  recently used unleased plane, then waits `connectionWaitMs` (default `capacityWaitMs`), then
  refuses with **`DataPlaneConnectionBudgetError`** (HTTP 503). Leased planes keep their
  connections; idle connections keep their slot until the pool's idle timeout.
  `stats().connections` reports `{ max, open, waiting }`. See
  [tenant data planes](./sdk-reference/tenant-data-planes.md#one-ceiling-on-connections-across-planes-maxtotalconnections).
- **`openDataPlaneConnection({ sessionSettings: { jit: 'off' } })`**: run-time parameters for every
  session of the pool, sent in the startup packet.

### Core: smaller changes

- **`dropDataPlane`** refuses new connections, then drops with `DROP DATABASE … WITH (FORCE)`
  (PostgreSQL 13+; older servers terminate then drop). `terminateConnections: false` is a plain
  drop that fails on attached sessions and leaves the database accepting connections. New step
  name `refuse-connections` in `DataPlaneStepName` (a `switch` over every step name needs the
  new case).
- **`withRequestAdmissionLock(db, key, work, { mode: 'shared', lockTimeoutMs })`**: a shared
  variant on the same lock id, and a bounded wait (`RequestAdmissionLockTimeoutError`, HTTP 503).
  Default unchanged (exclusive, no timeout). An app that derived the lock id itself
  (`hashtextextended('plumbus/admission:' || key, 0)`) can use `mode: 'shared'` instead.
- **`ApprovalStore.getRequests(ids)`** (optional; SQL and memory stores): many requests by id in
  one statement with one array parameter.

## v0.9.0-beta.15 (2026-11-20): image input in `ctx.ai`

Prepared for repository release `v0.9.0-beta.15` under npm dist-tag `plumbus-next`. Two packages
change: `@plumbus/core` **0.9.0-beta.13 → 0.9.0-beta.14** and `@plumbus/ai-bedrock`
**0.4.0-beta.0 → 0.4.0-beta.1**. Every other package and all peer ranges stay unchanged.
Additive; no migration.

- **Image input.** `images` on `ctx.ai.generate`, `generateWithUsage`, `streamGenerate` and
  `extract`; a user turn's `content` may be text and image parts. OpenAI (Chat Completions and
  Responses), Anthropic and Bedrock Converse send them natively. A provider adapter without
  `capabilities.imageInput` refuses with `AIImageInputUnsupportedError` before sending. Images
  count toward the size guard and the budget estimate by each provider's image rule. See
  [AI integration → Image input](./ai/ai-integration.md#image-input).
- **`extract({ prompt })` is honoured.** It was accepted and ignored; it is now sent after the
  framework's extraction instruction. Review calls that passed a `prompt` they did not mean.
- **Testing:** `mockAI` accepts images; new `mockAIProvider` and `blankPng` in
  `@plumbus/core/testing`.

## v0.9.0-beta.14 (2026-11-20): many tenants, bounded reads, lazy transactions, stable 0.8.6 / 0.8.7 merged

Prepared for repository release `v0.9.0-beta.14` under npm dist-tag `plumbus-next`. Three packages
change: `@plumbus/core` **0.9.0-beta.12 → 0.9.0-beta.13**, `@plumbus/ui` **0.10.0-beta.4 →
0.10.0-beta.5** and `@plumbus/chat` **0.4.0-beta.5 → 0.4.0-beta.6**. Every other package and all peer
ranges stay unchanged. Core behaviour changes by default (data-plane capacity waits, migration lock
timeouts, read ceiling warnings, exact `limit`, empty `in`, lazy capability transactions); each is
called out below. A database migration is needed only for the new approval index.

### Core: database load with many tenants, approval reads, safe migrations

Additive on the public API; three behaviours change by default and are called out.

**Data-plane leases.** `createPooledDataPlaneResolver` gains `acquire(tenantRef, { waitMs?,
signal?, purpose? })` returning a lease, `stats()`, the `capacityWaitMs` option and
`DataPlaneCapacityError`; `withDataPlane` / `acquireDataPlane` wrap any resolver. A leased plane
is never closed; `cacheSize` is now a strict ceiling on open pools.
- *Behaviour change:* when every open plane is leased, `resolve()` / `acquire()` wait up to
  `capacityWaitMs` (10 s) and then throw `DataPlaneCapacityError` (HTTP 503) instead of closing a
  plane in use. `invalidate` on a leased plane closes it after the last release instead of at once.
- The framework leases every plane it uses, and the outbox dispatcher, scheduler (including
  `plumbus flow schedule sync`), tenant sweeps and retention walk `listTenantRefs` one plane at a
  time. A tenant that fails to resolve no longer stops the outbox poll for every tenant.
- **Host action:** a host that exports its own `dataPlaneResolver` wrapping the pooled resolver
  must forward `acquire` (and may use `options.purpose`), or it keeps only the protection of
  `resolve()`. See [Tenant data planes: leases](./sdk-reference/tenant-data-planes.md#leases-and-the-connection-ceiling).
- New config: `workers.outboxPollIntervalMs`, `workers.outboxIdleBackoffMaxMs` (default 0, off),
  `workers.flowPollIntervalMs`, `workers.schedulerPollIntervalMs`, with
  `PLUMBUS_OUTBOX_POLL_INTERVAL_MS`, `PLUMBUS_OUTBOX_IDLE_BACKOFF_MAX_MS`,
  `PLUMBUS_FLOW_POLL_INTERVAL_MS`, `PLUMBUS_SCHEDULER_POLL_INTERVAL_MS`.

**Approval store reads.** `ApprovalStore` gains optional `findRequests`, `listAllRequests`
(paged) and `expireRequests`; the SQL and memory stores implement them and the approval service
uses them, so no approval call reads the whole `approval_request` table. `listRequests()` is
deprecated (still works). New partial index `approval_request_live_idx`: run
`plumbus migrate generate` and apply it; on a large table make that generated file a
`-- plumbus:no-transaction` migration with `CREATE INDEX CONCURRENTLY IF NOT EXISTS`. See
[Approvals: store reads](./core-concepts/approvals.md#store-reads-core-090-beta13).

**Migration runner.** *Behaviour change:* every migration statement runs under
`lock_timeout = 5s`, retried 3 times with a doubling delay, then `MigrationLockTimeoutError`
(`lockTimeoutMs: 0` / `--lock-timeout 0` restores waiting forever). A waiting concurrent run now
polls for the migration lock. New `-- plumbus:no-transaction` migrations run statement by
statement outside a transaction for `CREATE INDEX CONCURRENTLY`, are recorded only after their
last statement, drop indexes a failed concurrent build left invalid, and are never recorded while
an invalid index exists (`MigrationInvalidIndexError`, `listInvalidIndexes`). See
[Data layer: migrations](./sdk-reference/data-layer.md#lock-timeout-and-retry-core-090-beta13).

### Core: bounded repository reads, capability transactions opened at the first write

Both changes alter behaviour for every application. No migration (no schema change). Consumer agents: follow
[`instructions/upgrading-bounded-reads-lazy-transactions.md`](../packages/plumbus-core/instructions/upgrading-bounded-reads-lazy-transactions.md).

#### Repository reads are bounded

- **Read ceiling.** One `findMany` / `findManyFields` / `findPage` / `aggregate` returns at most
  `data.readCeiling` rows (`PLUMBUS_READ_CEILING`, default **1000**) unless it passes
  `{ unbounded: true }`. `data.readCeilingMode` (`PLUMBUS_READ_CEILING_MODE`) decides what a read
  past it does: **`warn` (default)** returns what it returned before and logs the read with its
  call site (once a minute per call site); `error` bounds the read in SQL and throws
  `DataReadCeilingError` (`reason: 'read-ceiling-exceeded'`). A read is never cut short: `warn`
  returns everything asked for, `error` refuses. Run with `warn`, fix the reads the log lists, then
  switch to `error`.
- **Breaking: `limit` is honoured exactly.** `limit: 500` returns 500 rows (it returned 100 without
  saying so); `limit: 0` returns none (it returned one); a negative or fractional `limit` throws
  `DataValidationError`. A `limit` above the ceiling is honoured and logged (`warn`) or refused
  before any query (`error`). In `warn` mode nothing caps a caller-supplied `limit` any more, so
  bound page sizes in capability input schemas. `aggregate`'s silent cap at 1000 group rows goes
  the same way.
- **Breaking: an empty `in` list matches no rows.** It used to drop the filter and match every row,
  so "rows for none of these ids" answered "every row". Leave the key out when a filter is optional.
- **New:** `exists(query, options)` (`SELECT 1 … LIMIT 1`) and keyset paging
  `findPage(query, { limit, orderBy, after })` → `{ rows, nextCursor }`, on the Drizzle and the
  in-memory repositories (optional on the `Repository` type). `EntityRegistry.configureReadCeiling`,
  `createReadCeilingPolicy`, `readCeilingPolicyFromConfig`, `createRepository({ readCeiling })`,
  `createInMemoryRepository(rows, { readCeiling })`, `createTestContext({ readCeiling })`.
- Repositories an app builds with `createRepository` directly use the framework default policy
  unless given `readCeiling` (`entities.getReadCeiling()` follows the host).

#### Capability transactions open at the first write

- **Behaviour change: lazy by default.** An action or event handler's transaction opens at its
  first data write, event, durable flow start or job enqueue, not before the handler runs. A handler
  that writes nothing opens no transaction and holds no pool connection; one that writes late holds
  it only from then on. Everything written in the transaction still commits or rolls back together;
  a throw or invalid output rolls it all back; nested capabilities share it.
- **What is different:** reads before the first write run on the pool, outside the transaction.
  Under `READ COMMITTED` (PostgreSQL's default; the framework sets no isolation level) this is not
  observable through `ctx.data`. At `REPEATABLE READ`/`SERIALIZABLE`, or for code that used the
  internal `ctx.__runtime.transactionScope.db` (now `undefined` until the transaction opens;
  `acquire()` opens it), use `transactional: 'eager'` on the capability or
  `execution.transactionBegin: 'eager'` (`PLUMBUS_TRANSACTION_BEGIN=eager`) for the app.
  `ctx.audit.record` success records made before the open are held and written with the outcome an
  eager transaction would give them; the HTTP idempotency completion of a handler that opened no
  transaction is written after the call.
- **Bounded wait for a connection.** Opening the transaction waits at most
  `execution.transactionAcquireTimeoutMs` (`PLUMBUS_TRANSACTION_ACQUIRE_TIMEOUT_MS`, default
  **10 000**, `0` = no limit), then fails with `DataPoolAcquireTimeoutError` (HTTP 503,
  `Retry-After: 1`, `reason: 'pool-acquire-timeout'`); nothing is written and the late connection is
  given back at once. This bounds opening capability transactions only; other queries on a saturated
  pool still wait in the driver's queue.
- `transactional` accepts `'lazy' | 'eager'` beside `true | false`. New exports:
  `DataReadCeilingError`, `DataPoolAcquireTimeoutError`, `createDeferredTransaction`,
  `resolveTransactionRunOptions`, `DEFAULT_TRANSACTION_BEGIN`, `DEFAULT_TRANSACTION_ACQUIRE_TIMEOUT_MS`,
  types `Page`, `PageOptions`, `DataConfig`, `ExecutionConfig`, `ReadCeilingPolicy`, `ReadCeilingEvent`,
  `ReadCeilingConfig`. `WithTransactionFn` takes an optional second argument (`{ begin, acquireTimeoutMs }`);
  a custom runner that ignores it opens eagerly, which stays correct.

**To restore the earlier transaction behaviour without code changes:** `PLUMBUS_TRANSACTION_BEGIN=eager`
and `PLUMBUS_TRANSACTION_ACQUIRE_TIMEOUT_MS=0`. The empty-`in` and exact-`limit` fixes have no switch.

### Merged from main: core 0.8.6 and 0.8.7, chat 0.3.4, UI 0.9.1

- **Schedule removals need approval (core 0.8.6).** `plumbus flow schedule sync` loads `app/flows/`
  strictly and fails with `Unable to load flow module: <file>` instead of removing the schedule of a
  flow that failed to import. Approve intended removals with `--allow-remove <flows>` (or `'*'`) /
  `reconcileSchedules({ allowRemove })`. An unapproved removal still applies and logs a warning;
  `requireRemovalApproval: true` on `createFlowScheduler()` (or
  `PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL=true`) refuses it and writes nothing. With schedule
  planes, a refusing apply checks every plane's removals before writing to any plane, and the
  warning names each plane's `tenantRef`. See [flows](./core-concepts/flows.md).
- **GPT-6.2 Astra and Sol (core 0.8.7):** priced, no `none` effort, system prompt sent as the first
  `developer` input item on the Responses API; GPT-5.6 Sol and GPT-6 Rosalind promotional windows
  updated. See [AI integration](./ai/ai-integration.md).
- **Chat (0.3.4):** Path B tools accept canonical `<domain>.<name>` capability names, and a staged
  chat with `scopePreflight: false` keeps its own `off_topic` refusals.
- **UI (0.9.1):** opt-in `--split-client`, `--dedupe-queries` and `serverMessages` generator modes.
  Split output covers the same API-only surface as the single-file client and keeps envelope
  unwrapping, idempotency keys and `keepalive`.

**Upgrade:** install `@plumbus/core@0.9.0-beta.13`, and `@plumbus/ui@0.10.0-beta.5` /
`@plumbus/chat@0.4.0-beta.6` where used, from `plumbus-next`. Run `plumbus migrate generate` for
`approval_request_live_idx`. Follow
[`instructions/upgrading-bounded-reads-lazy-transactions.md`](../packages/plumbus-core/instructions/upgrading-bounded-reads-lazy-transactions.md).
If `schedule sync` now fails with `Unable to load flow module`, fix that module; add
`--allow-remove` where a deployment removes schedules on purpose.

## v0.9.0-beta.13 (2026-11-16): chat `regenerate` verdict and `answerOf`

Prepared for repository release `v0.9.0-beta.13` under npm dist-tag `plumbus-next`. One package
changes: `@plumbus/chat` **0.4.0-beta.4 → 0.4.0-beta.5**. `@plumbus/core` stays at
**0.9.0-beta.12** (this repository release has no core of the same number), and every other package
and all peer ranges stay unchanged. No migration. Both additions are opt-in:

- `validateReply` may return `{ decision: 'regenerate', feedback, code, fallback }`: the model is asked
  again within the same turn, through `ctx.ai`, bounded by `maxRegenerations` (default 1); past it, or
  when the call fails, the `fallback` is persisted. Regeneration calls count in the turn's usage, cost
  and caps (`turn.completed.regenerations`).
- `defineChat({ answerOf })` lets a custom prompt supply its answer text from its own output shape
  instead of the base `answer` field.

See the [`@plumbus/chat` changelog](../packages/chat/CHANGELOG.md) and
[defining-chats](./chat/defining-chats.md#validate-before-persist-validatereply).

## v0.9.0-beta.12 (2026-11-16): earlier releases' flow definitions kept for their executions, `keepalive` on generated client calls

Prepared for repository release `v0.9.0-beta.12` under npm dist-tag `plumbus-next`. Two packages
change: `@plumbus/core` **0.9.0-beta.11 → 0.9.0-beta.12** and `@plumbus/ui` **0.10.0-beta.3 →
0.10.0-beta.4**. Every other package and all peer ranges stay unchanged. No migration.

### UI: `keepalive` on generated client calls

Generated client functions and flow triggers accept `keepalive?: boolean` and pass it to `fetch`, and a
generated mutation hook's `mutate(input, request?)` forwards `headers`, `signal` and `keepalive`. A
page that is closing can send one last small write through the same typed call (credentials, CSRF or
bearer header, `Idempotency-Key` included). Additive; regenerate the client to use it. See the
[`@plumbus/ui` changelog](../packages/ui/CHANGELOG.md).

### Core: current and retained compiled flow definitions

An execution is pinned to the compiled version it started on. After a deploy, a worker of the new
build can run it only if the build still has that version; and the version a *new* execution
started on used to be whichever file loaded last, in file-name order (`x@1.9.0` won over
`x@1.10.0`). Now:

- New executions start on each flow's **current** version: a top-level file of
  `.plumbus/compiled-flows`, i.e. what this build compiled. Two versions of one flow there are
  refused at load.
- Earlier releases' versions are **retained** under `.plumbus/compiled-flows/retained/`, written by
  `plumbus compile-flows --retain <earlier build's compiled-flows dir> [...]`. They run only the
  executions pinned to them.
- `plumbus compile-flows` replaces the previous build's top-level files (a bumped version no longer
  leaves the old file behind). A changed flow needs a new `version`: `--retain` refuses an earlier
  definition that differs under the same id and version.

**What to check when upgrading:** if your build copied older compiled files into the top level of
`.plumbus/compiled-flows`, boot now refuses two versions of one flow; build with `--retain`
instead. `CompiledFlowRegistry.getLatest` is a deprecated alias of the new `getCurrent`. An app on an
earlier core ignores `retained/`. See the [core changelog](../packages/plumbus-core/CHANGELOG.md).

## v0.9.0-beta.11 (2026-11-12): flow runner concurrency, chat reply validation

Prepared for repository release `v0.9.0-beta.11` under npm dist-tag `plumbus-next`. Three packages
change: `@plumbus/core` **0.9.0-beta.10 → 0.9.0-beta.11**, `@plumbus/chat` **0.4.0-beta.3 →
0.4.0-beta.4** and `@plumbus/chat-ui` **0.4.0-beta.0 → 0.4.0-beta.1**. Every other package and all
peer ranges stay unchanged.

The chat additions are opt-in (reply validation before persist, client actions, multi-turn
evaluations, read-only query tools, a request-context seam on `registerChatRoutes`) and need no
migration unless you adopt `chatTurnWithReplyMetadataEntity`. Two changes apply without opting in:
`history.includeLastTurns` now sends the newest turns (it sent the oldest), and apps that override
the `chat.summarize.history` prompt must take its new input `{ conversationData,
languageInstruction }`. Custom `ChatSessionStore.listTurns(…, { limit })` implementations must
return the newest `limit` turns. See the [`@plumbus/chat` changelog](../packages/chat/CHANGELOG.md)
and [`@plumbus/chat-ui` changelog](../packages/chat-ui/CHANGELOG.md).

### Core: flow runner concurrency

Until now a worker pool ran one flow execution at a time: a long flow held back every other flow
on that worker until it ended. `workers.flowConcurrency` gives the runner that many independent
slots:

```ts
// config/app.config.ts
export default { workers: { flowConcurrency: 4 } };
// or PLUMBUS_FLOW_CONCURRENCY=4
```

**The default stays `1`, so nothing changes without the setting.** Before raising it, keep it
within `aiProviderConcurrency` (an AI call over that limit is refused, not queued) and size
`DATABASE_POOL_SIZE` for it. Shutdown waits for every slot's running step and names each
execution in the log. No migration. See
[Flow runner concurrency](sdk-reference/configuration.md#flow-runner-concurrency).

## v0.9.0-beta.10 (2026-11-09): the app decides on another actor's flow execution

Prepared for repository release `v0.9.0-beta.10` under npm dist-tag `plumbus-next`. Only
`@plumbus/core` changes, from **0.9.0-beta.9** to **0.9.0-beta.10**; every other package and all
peer ranges stay unchanged.

beta.9 made `ctx.flows.resume` / `cancel` / `terminate` / `status` refuse every caller but the
actor who started the execution, with one opt-out that turns the rule off for the whole process.
Apps whose own authorization already decides who may see or stop a run — a teacher reading the
status of the run a student's submission started, an operator cancelling a stuck run — can now
answer that case themselves and keep the rule on:

```ts
// app/server.ts
export const authorizeFlowAccess: AuthorizeFlowAccess = async ({ auth, operation, executionId, flowName, owner }) =>
  myAuthorization.mayActOnRun(auth, { operation, executionId, flowName, startedBy: owner.actor });
```

It is asked only where the ownership rule would refuse a caller of the execution's own tenant
or a caller without a tenant (a platform operator, with the execution's tenant on `owner`); a
caller of another tenant (or a tenant's caller on a tenantless execution), the starting actor
and untenanted `system` callers are decided
exactly as in beta.9. `true` or `{ allowed: true }` allows; anything else or a
throw is the usual "not found". Without the export nothing changes. No migration. See
[Flows → Resume, cancel and status access](core-concepts/flows.md#resume-cancel-and-status-access).

## v0.9.0-beta.9 (2026-11-09): security release, opt-in request ids, Cognito attribute writes

Prepared for repository release `v0.9.0-beta.9` under npm dist-tag `plumbus-next`.
Packages: `@plumbus/core` **0.9.0-beta.9**, `@plumbus/api` **0.4.0-beta.5**,
`@plumbus/ui` **0.10.0-beta.3**, `@plumbus/auth-cognito` **0.4.0-beta.1**,
`@plumbus/chat` **0.4.0-beta.3**, `@plumbus/mcp` **0.8.0-beta.2**, `@plumbus/voice`
**0.7.0-beta.3**, `@plumbus/voice-livekit` **0.4.0-beta.3**, `@plumbus/auth` **0.4.0-beta.2**
(opt-in `errorReturnToParam`: a failed login callback redirects to `errorPath` with the
login's validated `returnTo`). Chat, MCP, voice and voice-livekit
now peer on core `>=0.9.0-beta.9 <0.10.0`, and voice-livekit on voice `>=0.7.0-beta.3 <0.8.0`:
install the family together.

### Security release

This release carries the stable [0.8.5 security release](upgrading-0.8.5-security.md) (merged
from `main`) and the 0.9 follow-ups. Everything main made **opt-in** for 0.8.5 is **on by
default** here, and the beta line fixes further issues of its own. **Migrate first:**
`durable-tenant/0005_approval_tenant_binding` adds `approval_request.tenant_id` (generate and
apply migrations as usual).

From main, on by default (no opt-out needed): tenant-scoped event resume; `ctx.flows` calls on
another tenant's execution answer "not found"; job status stays in the caller's tenant; OIDC
rejects future `nbf` / `iat`; MCP per-request and per-session transports with session-bound
tasks and `maxToolInputElements`; chat sessions bound to their chat; no raw internal errors to
chat or voice clients; streamed voice upload limits; a bounded in-memory idempotency store;
`next` ^16.4.5, `fastify` ^5.12.8, MCP SDK ^1.32.2. Postgres TLS needs nothing: this line has
always applied the configured `ssl`, so `DATABASE_SSL_ENFORCE` does not exist here.

**Breaking defaults, with their opt-outs:**

| Package | New default | Opt-out |
|---|---|---|
| core | `ctx.flows.resume` / `cancel` / `terminate` / `status` act only on the caller's own executions | `enforceExecutionOwnership: false` or `PLUMBUS_FLOW_ENFORCE_OWNERSHIP=false` |
| core | `createOidcAdapter` rejects tokens without a numeric `exp` | `requireExp: false` |
| core | `plumbus api validate` exits 1 on error-severity security findings | `--no-fail-on-security` |
| core | Idempotency-required `/api` routes answer callers without a user id with `401` | none (send a user identity) |
| core | `createApprovalService` without `authorization` refuses every decision | `authorization: createAllowAllAuthorizationProvider()` |
| api | `registerApiRoutes` refuses an `action` on `GET` | `rejectActionsOverGet: false` |
| chat | cookie auth without `csrfSecret` + `externalBaseUrl` is a startup error | `requireBrowserSecurity: false` |
| voice | cookie auth without `csrfSecret` + `externalBaseUrl` is a startup error | `requireBrowserSecurity: false` |
| voice | session tokens only via `Sec-WebSocket-Protocol`, each once | `rejectQuerySessionToken: false`, `singleUseSessionTokens: false` |
| voice | without `externalBaseUrl`, production `wsUrl` is a same-origin path, never built from `Host` | `wsUrlFromRequestHeaders: true` |
| auth-cognito | `ensureAttestedUserPool` rewrites a weaker same-named app client | `reconcileClient: false` |
| mcp | stateful sessions close after 30 minutes idle | `sessionIdleTimeoutMs: 0` |
| ui | generated auth uses the `session` transport | `--auth-transport bearer` |

**Fixed on the beta line:**

- **Approvals:** bound to the tenant and flow execution they were requested for
  (`requestApproval` needs `tenantId`, `findByExecutionId` takes `{ tenantId, executionId }`), so
  one tenant's or execution's approval never satisfies another's gate; reject and
  changes-requested go through the authorization provider like approve; an approval past
  `expiresAt` counts as expired when it is used; of two racing decisions exactly one applies and
  the other throws `ApprovalDecisionConflictError`. Custom `ApprovalStore` implementations must
  add `decideRequest` and `transitionRequest`.
- **`@plumbus/api` idempotent replays** run the capability's current access policy and
  `authorize` before returning a stored result; the same key under changed roles or scopes is
  `422 idempotency_conflict`.
- **`@plumbus/voice-livekit`'s browser session** sends the voice CSRF header on `/token`.

### Opt-in features

- **Request ids** (`createServer({ requestIds: { expose: true } })` or
  `export const requestIds = { expose: true }` from `app/server.ts`): `x-request-id` on every
  answer, `error.requestId` in every refusal and error body, the same id as Fastify `reqId`,
  audit `correlationId` and `onCapabilityError` `requestId`. `@plumbus/api` follows the option on
  the route config; generated clients (`@plumbus/ui`) read it into `PlumbusApiError.requestId`.
  Regardless of the option, a malformed caller `x-correlation-id` / `x-request-id` is no longer
  written to the audit `correlationId`. See [Request ids](security/security-model.md#request-ids).
- **Cognito profile attributes** (`@plumbus/auth-cognito/server`): `createCognitoPoolDirectory`
  gains `getUserAttributes`, `listUserAttributes` and `updateUserAttributes`. Writes are refused
  unless the directory is created with `writableAttributes` (standard profile attributes and
  `custom:*` only). See [Cognito](auth/cognito.md#administering-a-hosted-login-pools-users).

## v0.9.0-beta.8 (2026-11-03): sampled execution telemetry

Prepared for repository release `v0.9.0-beta.8` under npm dist-tag `plumbus-next`.
Only `@plumbus/core` changes, from **0.9.0-beta.7** to **0.9.0-beta.8**; every
other package and all peer ranges stay unchanged.

- **Migrate before starting the new runtime, even when telemetry is off.** Run
  `plumbus migrate generate` and review the additive nullable text `traceparent`
  columns on `flow_executions`, `flow_start_intents`, `event_outbox` and
  `job_executions`. Apply through the existing migration stream on the spine and
  every affected tenant plane (`plumbus migrate apply --database <name>` or
  `applyDataPlaneMigrations`) before activating beta.8 API and worker processes.
  Old rows stay null; no business/auth JSON is rewritten. Opaque dispatch hints
  and Protocol A state gain no fields.
- **Optional `onTelemetrySpan`** reports sampled request, capability and worker-step
  spans. The host supplies valid W3C context and owns head sampling, bounded
  buffering, export and shutdown flushing. Core adds no collector or vendor SDK.
  Nested capabilities and persisted flows/events/jobs retain execution context;
  invalid, absent or unsampled carriers produce no span reports.
- **Privacy and isolation:** reports contain only validated trace context, canonical
  code names, timing, structured outcomes and allowlisted codes. Identity, business
  data, raw errors and AI content are excluded; callback failures never delay or
  fail execution. Existing diagnostic hooks retain their own contracts.

See [sampled execution telemetry](sdk-reference/telemetry.md) for the hook contract,
propagation and migration details. Application migrations and collector read-back
still require consumer staging validation.

## v0.9.0-beta.7 (2026-11-02): provider rate limits, stable 0.8.3 merged

Packages: `@plumbus/core` 0.9.0-beta.7; `@plumbus/voice` 0.7.0-beta.2, `@plumbus/chat` 0.4.0-beta.2, `@plumbus/payments` 0.4.0-beta.2 and `@plumbus/voice-soniox` 0.4.0-beta.2 (each needs core `>=0.9.0-beta.7`); `@plumbus/voice-livekit` 0.4.0-beta.2 (core `>=0.9.0-beta.7`, voice `>=0.7.0-beta.2`); `@plumbus/voice-deepdub`, `-elevenlabs`, `-minimax` and `-openai` 0.4.0-beta.1 (peers unchanged). Upgrade core, voice and these add-ons together. No database change.

- **A 429 now pauses every call in the process to the same model on the same account (API key, plus OpenAI organization / project headers) and server** for the full `Retry-After` the provider gave (no 5 s cap any more). A call waits out up to 60 s of cooldown; beyond that it fails at once with a retryable `ProviderAPIError` carrying `retryAfterMs`. See [Transient Provider Failures](ai/ai-integration.md#transient-provider-failures).
- **Out-of-credit 429s** (`insufficient_quota`) are no longer retried and are `retryable: false`.
- **Retry waits end on the caller's `signal`.** Before, an aborted call still slept out the backoff.
- **Soniox:** a 429 starts a cooldown for that Soniox endpoint and API key; requests made during it are refused without being sent. The `rate_limit` error now carries `retryAfterMs` in its metadata. Nothing is re-sent inside a call, so come back after `retryAfterMs` (a flow `delay` step, for example).
- **Action:** if your own code retries provider 429s on a fixed schedule, read `retryAfterMs` instead. A schedule shorter than the cooldown is answered 429 without reaching the provider.
- **From stable core 0.8.2:** Redis queue lease renewal is clamped to Node's maximum timer delay (~24.8 days). Before, a very large `queue.visibilityTimeoutSec` (a decade-long "never reclaim" value) overflowed the timer, which then fired every 1 ms: about 1,000 renew calls per second per in-flight delivery. No action needed.
- **From stable core 0.8.3 / voice 0.6.1:** a runtime-only entry `@plumbus/core/sdk` (the root still exports everything; `createExecutionContext` stays on `@plumbus/core/runtime` and is not on `/sdk`), typed `findManyFields` projection (optional on `Repository`), `voice build` / `voice worker --compiled`, opt-in `app/voice/runtime.ts` resources, lazily loaded Fastify/SAML/cron, `@plumbus/voice/session`, `@plumbus/chat/session`, `@plumbus/payments/entities`, voice `interruptions.whileWriting: 'restart'`, and Deepdub dropping a cancelled reply's queued audio. See [worker footprint](voice/worker-footprint.md).
- **Action:** none for existing apps. Code that hosts a transport keeps importing `createExecutionContext` from `@plumbus/core/runtime`. To shrink voice workers, follow [worker footprint](voice/worker-footprint.md). Scoped voice mode (`app/voice/runtime.ts`) does not route tenant data planes and rejects `resolveAIProviderHeaders`, `aiProviderConcurrency` and `onAIProviderSpan`: apps that use any of them stay on the legacy path. See [not supported in scoped mode](voice/worker-footprint.md).

## v0.9.0-beta.6 (2026-10-26): zod 4

`@plumbus/core` 0.9.0-beta.6 moves to `zod` `^4.6.7`, and `@plumbus/core/zod` re-exports zod 4. Packages released with it, each requiring core `>=0.9.0-beta.6`: `@plumbus/ui` 0.10.0-beta.2, `@plumbus/api` 0.4.0-beta.4, `@plumbus/ai-decision`, `ai-decision-openai`, `ai-decision-typesafe`, `auth`, `chat`, `payments`, `knowledge-base`, `browser-extension` and `voice-soniox` 0.4.0-beta.1, `@plumbus/voice` 0.7.0-beta.1. No database change.

- **Upgrade them together.** The earlier betas of these add-ons call zod 3 APIs at load time and their peer ranges still admit core beta.6; with core beta.6 and, say, `@plumbus/auth` 0.4.0-beta.0 the app fails to start.
- **Generated output does not change.** OpenAPI contracts, the JSON Schema sent to models (structured output and tool parameters), the generated client and hooks come out as under zod 3 (`zodToJsonSchemaObject` keeps zod-to-json-schema's shape). Form hints become more exact for `.refine()`d fields and objects. Regenerate (`plumbus generate`, your contract, SDK and UI steps) and review the diff anyway.
- **Your own schemas** need zod 4's changes; see the core changelog's "Action for apps" list: `z.record(z.string(), value)`, no `z.ZodEffects` (`.refine()` keeps the type), `.prefault()` where `.default()` relied on parsing its value, `z.strictObject(shape, { error })` for a strict message, `z.ipv4()` / `z.cidrv4()` …, `z.ZodType<Output, Input>`, issue shapes (`origin`, `invalid_format`), and `.guid()` for zod 3's lenient `.uuid()` (zod 4's `.uuid()` refuses an identifier without RFC 9562 version and variant bits).
- `safeParseBounded` keeps guarding capability input; zod 4 still walks an array with no `.max()` in full.

## v0.9.0-beta.5 (2026-10-25): 401 for anonymous callers, patched dependencies

Four packages change: `@plumbus/core` 0.9.0-beta.5, `@plumbus/api` 0.4.0-beta.3, `@plumbus/ui` 0.10.0-beta.1 and `@plumbus/mcp` 0.8.0-beta.1. `@plumbus/api` and `@plumbus/mcp` now need core `>=0.9.0-beta.5` (they call `safeParseBounded`). Database: new framework indexes, applied by `plumbus migrate generate` + `apply` (see below).

- **Behaviour change: servers no longer exit on an uncaught exception or unhandled rejection.** `plumbus start`, `dev` and `worker` report it to `onProcessError` (new `severity`: `warning` / `error` / `critical` for a repeating error) and keep serving. Name known-harmless errors with the new `classifyProcessError` export in `app/server.ts`. Wrap one-shot app scripts in `runScript` so they report and exit non-zero.
- **Behaviour change: no credentials is `401`.** On a server without `authenticationRuntime`, a non-public capability called with no credentials was refused `403 forbidden`; it is now `401 unauthorized`, as it already was with an authenticator. A signed-in caller who lacks the role still gets `403`. Update tests or clients that expected `403` for an anonymous call.
- **Security floors.** `next` `^16.4.3` (critical image-optimizer RCE, GHSA-2464-fhr4-w9xw), `fastify` `^5.12.7`, `@xmldom/xmldom` `^0.9.12`, `xml-crypto` `^6.4.0`, `drizzle-orm` `^0.45.2`, `@modelcontextprotocol/sdk` `^1.32.2`. Refresh your lockfile when you take the family, so the transitive fixes (`fast-uri`, `sharp`, `postcss`) arrive too.
- **`trustProxy` hop counts are gone.** Fastify 5.12 trusts no proxy for a numeric `trustProxy`; `createServer` no longer types it. Pass `true` or the proxies' IP/CIDR.
- **Audit inside a transaction uses the transaction's connection.** With the default audit service, mutation, emit and `ctx.audit.record` rows inside a transactional capability no longer check out a second pool connection (a saturated pool hung forever). **Behaviour change:** when such a transaction rolls back, only its `failure`/`denied` audit records are kept (re-written after the rollback); its `success` records are dropped. `<Entity>.tenant_denied` is now recorded with `outcome: 'denied'`. A custom audit service or writer is unchanged.
- **Opt-in database timeouts.** `DATABASE_STATEMENT_TIMEOUT_MS` / `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` (`database.statementTimeoutMs` / `idleInTransactionTimeoutMs`) set the main pool's server-side `statement_timeout` / `idle_in_transaction_session_timeout`; migrate connections are not affected. `openDataPlaneConnection` takes the same two options.
- **Fewer audit rows for reads (opt-in).** `execution.auditSuccessfulQueries: false` (`PLUMBUS_AUDIT_SUCCESSFUL_QUERIES=false`) skips the success row of `query` capabilities unless they set `audit: { enabled: true, event }`; failures and denials are always recorded.
- **Claim indexes (action: migrate).** Every framework claim query now has a partial index matching its predicate (`flow_exec_runnable_idx`, `dispatch_outbox_unpublished_idx`, `opaque_dispatch_runnable_idx`, `job_exec_dispatch_pending_idx`, plus `dispatch_outbox_spine_row_idx` and `opaque_dispatch_execution_idx`), and the flow and spine claims write their states as literals so a generic prepared plan can use them. Run `plumbus migrate generate` and `plumbus migrate apply` (one `CREATE INDEX IF NOT EXISTS` per index on every database the app migrates). Under tenant data planes, apply `migrations/spine/0002_claim_and_retention_indexes.sql` on the spine; hosts that provision `core_plumbus` from the shipped journal apply `migrations/durable-tenant/0004_claim_and_retention_indexes.sql`. On large tables build the same indexes `CONCURRENTLY` first: the migration's statements block writes while they build. Full list: [Flows: claim indexes and retention](core-concepts/flows.md#operations-claim-indexes-and-retention-of-finished-rows).
- **Retention of finished framework rows (opt-in).** `export const frameworkRetention = { keepDays: 30 }` (or `true`) from `app/server.ts`, or `createWorkerPool({ frameworkRetention })`, makes the worker prune completed/cancelled flow executions, their finished durable state and spine hints, acknowledged outbox rows, side-effect evidence and old schedule ticks every hour, in bounded batches, on the pool, the spine and every listed tenant plane. Failed executions, dead letters, audit, event and job tables are kept. Without the export nothing is deleted.
- **The idempotency sweep keeps up.** `request_idempotency` expiry now loops in batches until nothing expired is left (capped at 50 × 1000 rows or 5 s per run, then again after a minute) instead of deleting 1000 rows an hour. New store options `sweepIntervalMs` and `sweep`; no action needed.
- **zod advisory GHSA-mrhx-c7xc-m3w5 closed on zod 3.** Capability input is now validated with `safeParseBounded`: an array over its `.max()`, or over `PLUMBUS_INPUT_ARRAY_MAX_ITEMS` (default 10 000) where the schema sets no limit, is refused with one `400 validation` issue before zod walks it. **Action:** give arrays that legitimately exceed 10 000 items their own `.max(n)`. `pnpm audit` still lists zod 3.25.x by version; record an exception with this reason.
- **Still open:** `@plumbus/voice-livekit` keeps `@livekit/agents` 1.9.0 and its `sharp` 0.35.4: the agents releases that carry `sharp` 0.35.5 need `@livekit/rtc-node` 1.x.

## v0.9.0-beta.4 (2026-10-21): OpenAI prompt-cache key

Only `@plumbus/core` changes (0.9.0-beta.4). Every other package stays where beta.3 left it, and no peer range changes. No database change.

- **New: `cache: { key, ttl }` for OpenAI.** `key` is sent as `prompt_cache_key` and `ttl` (`'30m' | '12h'`) as `prompt_cache_options: { ttl }`, on Chat Completions and the Responses API; Anthropic and Bedrock ignore both. `'12h'` is a Responses API value: on a request the adapter sends through Chat Completions it is not sent (OpenAI's `'30m'` default applies) and one warning is logged per adapter. Calls that set neither send the same request as before. Keep end-user identifiers out of the key. See [OpenAI cache key and ttl](ai/ai-integration.md#openai-cache-key-and-ttl).
- **No action needed.** Existing `cache` values keep their meaning.

## v0.9.0-beta.3 (2026-10-18): wake a sleeping flow now

Only `@plumbus/core` changes (0.9.0-beta.3). Every other package stays where beta.2 left it, and no peer range changes. No database change.

- **New: `ctx.flows.wake(executionId)`.** Makes an execution that sleeps in a `delay` step due now, so a worker runs its next step at once. A retry backoff is left alone (`reason: 'retry-backoff'`). The step still runs as the identity that started the flow, not as the caller. Only executions of the caller's own tenant can be woken; any other id is refused with `notFound`. A race is a result (`woken: false`, `reason`), never an error. Inside a capability transaction the wake runs after commit and its outcome, a refusal included, is only logged through the capability's logger. See [Waking a delayed flow](core-concepts/flows.md#waking-a-delayed-flow).
- **Action only for hand-written `FlowService` objects.** `FlowService` has a new required method, `wake`. Test doubles typed `FlowService` must add it; `mockFlows()` and `createTestContext()` already have it.

## v0.9.0-beta.2 (2026-10-16): the host hears about flows its workers cannot run

Two packages change: `@plumbus/core` 0.9.0-beta.2 and `@plumbus/api` 0.4.0-beta.2. Every other package stays where beta.1 left it. No database change.

- **New optional hook:** `export const onFlowDefinitionUnavailable = (info) => …` in `app/server.ts` is called whenever a worker releases a flow execution it cannot run with its own definitions (beta.1's version-aware claim). Use it to raise an operator alert; the worker's metric alone cannot be read by the app. A throwing or rejecting hook is logged and never changes the release. Nothing to do if you do not need it.
- **`@plumbus/api` 0.4.0-beta.2: peer floor only.** Its core peer is now `>=0.9.0-beta.1 <0.10.0`. 0.4.0-beta.1 needs core 0.9.0-beta.1 (`executeIdempotently`) but still accepted beta.0, so npm installed a pair that failed at load time. No code change.

## v0.9.0-beta.1 (2026-10-15): horizontally scaled deployments

Prepared for repository release **`v0.9.0-beta.1`**. Only two packages change; every other package stays on its 0.9 beta.0 version.

| Package | Beta | What it adds |
| --- | --- | --- |
| `@plumbus/core` | 0.9.0-beta.1 | Migration advisory lock and unique history hash; `DATABASE_POOL_SIZE` applied; graceful shutdown (`PLUMBUS_SHUTDOWN_TIMEOUT_MS`, `PLUMBUS_SHUTDOWN_DRAIN_DELAY_MS`, `/ready` 503 first, `onShutdown` hook); durable deferred flow start (`flow_start_intents`); version-aware claim (`definition-unavailable` releases instead of failures); the dispatch-hint double-claim fix; the database idempotency store; the `onBoot` hook for every runtime role |
| `@plumbus/api` | 0.4.0-beta.1 | Partner routes use the core server's idempotency store; 422 for a reused key with another payload, 409 + `Retry-After` while a key is in progress. Needs core 0.9.0-beta.1 |

Actions for an app on 0.9.0-beta.0 (details in the [core changelog](../packages/plumbus-core/CHANGELOG.md)):

1. **Migrations.** Run `plumbus migrate generate` and `apply` for `flow_start_intents` (on the control plane and, for tenant data planes, on every plane whose project generates framework tables). The next `migrate apply` on each database also adds the unique index on `drizzle.__drizzle_migrations.hash`, collapsing duplicate history rows first. Concurrent applies now wait for each other.
2. **Pool size.** `DATABASE_POOL_SIZE` now sets the main pool's `max` (default 10 — what every process used before). Set it from your connection budget.
3. **Shutdown.** Set `PLUMBUS_SHUTDOWN_TIMEOUT_MS` below the container's termination grace period and `PLUMBUS_SHUTDOWN_DRAIN_DELAY_MS` to at least the load balancer's deregistration delay; export `onShutdown` from `app/server.ts` to close host resources.
4. **Idempotency across copies.** Export `idempotencyStore = createDatabaseIdempotencyStore()` from `app/server.ts` and create `request_idempotency` on the spine and on every tenant plane (`migrations/spine/0001_request_idempotency.sql`, `migrations/durable-tenant/0003_request_idempotency.sql`, or `requestIdempotencyDdl()`). Clients that relied on `409` for a reused key with another payload now get `422`.
5. **Mixed-release workers.** Nothing to do: a worker without an execution's definition releases it. Watch `plumbus_flow_definition_unavailable_total`.
6. **API / worker split: move process setup to `onBoot`.** A worker-only process (`plumbus worker`, or `plumbus start` with `PLUMBUS_RUNTIME_ROLE=worker`) never calls `onRoutesRegistered`; it only runs in processes that serve HTTP. Move everything the workers also need out of `onRoutesRegistered` into `export async function onBoot({ command, role, servesHttp, runsWorkers, config, db, logger })`, which runs once in every process before HTTP or the worker pool starts: data-plane routers the exported `dataPlaneResolver` relies on, stores and sinks that flow steps write to, runtime and release checks, background sweeps. Keep in `onRoutesRegistered` only what needs the Fastify instance or the route configuration (request hooks, extra routes, request-scoped dependency wrapping). Close what `onBoot` opened in `onShutdown`, which runs in every process too.

| Hook | `plumbus dev` | `start` role `all` | `start` role `api` | `start` role `worker` / `plumbus worker` |
| --- | --- | --- | --- | --- |
| `onBoot` | yes, first | yes, first | yes, first | yes, first |
| `onRoutesRegistered` | yes | yes | yes | **no** |
| `onShutdown` | — | yes | yes | yes |

## Which upgrade applies

### From a 0.8.0-beta.N install

Move every installed Plumbus package to its 0.9 beta in one dependency change (see [Installing the beta](#installing-the-beta)); never mix `0.8.0-beta.N` and `0.9.0-beta.N` packages. The beta-specific breaking changes in [Breaking changes in this family](#breaking-changes-in-this-family) are the ones you already applied for the 0.8 beta. The stabilization changes are new to the beta line with this release, so also follow the [stabilization guide](./upgrading-stabilization.md):

- **Vitest 5.0.4 and the Node floor.** Core ships Vitest 5.0.4 and Vite `^7.3.7` and requires Node `^22.12.0 || ^24.0.0 || >=26.0.0`. Update developer machines, CI and container images, and app-owned E2E configs; see the [Vitest migration guide](./upgrading-vitest.md). `plumbus doctor` reports an unsupported Node.
- **Database migrations and a coordinated cutover.** Generate and apply migrations before starting new processes: flow claim tokens, wait metadata and replay provenance; schedule definitions and ticks; durable pending job publication fields. A host with tenant data planes applies them to the control plane and to every tenant plane (`plumbus migrate apply --database <name>` or `applyDataPlaneMigrations`). Drain old flow-mutating API processes, workers and schedulers first; old and new workers must not process the same queues.
- **Beta behaviour that changed with the stabilization fixes.** Existing `flow_schedules` rows on every plane are skipped until `plumbus flow schedule sync --apply --expected-revision <revision>`. The command follows the worker's plane precedence (`dataPlaneResolver` before `schedulePlanes`); with tenant planes it reconciles the pool when a flow is scheduled on `spine`, plus each tenant the host lists (the `listTenantRefs` export with `dataPlaneResolver`, `schedulePlanes.listTenantRefs` otherwise); a tenant the worker only resolved for claimed work is not reconciled. A host that exports `dataPlaneResolver` without `listTenantRefs` must add the `listTenantRefs` export before the cutover when any scheduled flow is on `tenants` (the default when `schedule.plane` is unset); otherwise the command fails and the existing tenant schedules stay skipped. `plumbus flow dead-letter retry` creates a new replay execution; pass `--in-place` for the former reset of the same execution. Flows without a declared `backoff` retry exponentially (1 s base, 60 s cap) instead of every second, and budget exhaustion fails without retries. A runner that lost its lease no longer fails the execution. See the [core changelog](../packages/plumbus-core/CHANGELOG.md) entry for 0.9.0-beta.0.
- **Schedule reconciliation.** Startup seeds only the initial schedule set. Preview `plumbus flow schedule sync`, then apply with `plumbus flow schedule sync --apply --expected-revision <revision>`; inspect with `plumbus flow schedule list --json`.
- **Config file loading.** CLI startup and operational commands load `config/app.config.ts`, `.js` or `.mjs`; a file that used to be ignored now takes effect. Unknown keys fail validation.
- **Event delivery defaults.** An event without a matching local consumer is dead-lettered (`unrouted`) by default. List intentional no-consumer events in `workers.eventDelivery.ignoredEventTypes`, or set `unrouted: 'acknowledge'`.
- **Redis selection.** Once Redis is selected, a startup failure never falls back to memory; install `redis@^4.7.0` for Redis deployments. `cron-parser` is a core dependency now; do not install it for core.
- **Agent wiring refresh.** The 0.8.0-beta.N line shipped wiring v19; this release ships **v21** (`AGENTS.md` canonical, `CLAUDE.md` imports it, stabilization and deployment guidance linked). Run `plumbus init --patch --agent all`, then `plumbus doctor`.

### From the stable 0.8 family (npm `latest`)

The stabilization changes already apply to your app. Moving to the beta means the breaking changes this runbook documents for the beta line: apply every row of [Breaking changes in this family](#breaking-changes-in-this-family), review [Additive in this family](#additive-in-this-family) and its database notes, and select the beta for every installed Plumbus package (see [Installing the beta](#installing-the-beta)). Never mix stable 0.8-family packages with 0.9 beta packages. Run `plumbus init --patch --agent all` and `plumbus doctor` afterwards.

An app still on the 0.7 family follows the [stabilization guide](./upgrading-stabilization.md) first and then this section.

## Packages to publish

Prepared on **2026-10-14** for repository release **`v0.9.0-beta.0`**. The stable `latest` values below were verified against npm on that date. All 24 packages receive a new beta version: the 0.8 beta numbers are taken by the stable family, and every package has to leave both the stable 0.8-family ranges and the 0.8.0-beta.N ranges. Each package's beta contains everything in its stable `latest` version (the stable changes were merged from `main`) plus what the last column lists.

| Package | Stable (npm latest, 2026-10-14) | Beta | What the beta adds |
| --- | --- | --- | --- |
| `@plumbus/core` | 0.8.1 | 0.9.0-beta.0 (replaces 0.8.0-beta.10) | The whole 0.8.0-beta.N line: tenant data-plane routing with spine hints and schedule planes, compiled-flow reload, approval request cancellation, credential catalog (`./credentials`), request admission and idempotency (`./admission`), OpenAPI 3.1 from `plumbus generate`, AI provider admission and trace propagation, per-prompt and per-call request timeouts, strict structured-output and failed-call budget fixes, database connections that honour `ssl`, the four-tier action-risk vocabulary, explicit listen ports and `ctx.flows.terminate`; plus the tenant delay wake fix prepared as 0.8.0-beta.11 |
| `@plumbus/ui` | 0.9.0 | 0.10.0-beta.0 (replaces 0.9.0-beta.1) | Fetch clients, hooks and form hints only for `exposeAs: ['api']` capabilities; flow triggers only for descriptors with an explicit `startPath` |
| `@plumbus/mcp` | 0.7.0 | 0.8.0-beta.0 (replaces 0.7.0-beta.0) | `startHttpServer({ port })` and `plumbus mcp serve --http` require an explicit port |
| `@plumbus/voice` | 0.6.0 | 0.7.0-beta.0 (replaces 0.6.0-beta.1) | Server-only uploaded-file transcription runtime and cost recording (prepared as 0.6.0-beta.2, never published); see [file transcription](voice/file-transcription.md) |
| `@plumbus/ai-bedrock` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.1) | Timeouts reported as timeout errors, per-call embedding timeout and cancellation |
| `@plumbus/api` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.0) | OpenAPI 3.1 conversion shared with core |
| `@plumbus/auth` | 0.3.1 | 0.4.0-beta.0 (replaces 0.3.0-beta.0) | Beta peer range only (includes the auth 0.3.1 audit fix) |
| `@plumbus/auth-cognito` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.2) | Pool-provisioning concurrency guidance; auth peer `>=0.4.0-beta.0 <0.5.0` |
| `@plumbus/browser-extension` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.1) | Scaffolding filtered to the served HTTP surface (explicit `startPath`) |
| `@plumbus/chat` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.1) | Beta peer ranges only |
| `@plumbus/chat-ui` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.0) | Beta peer ranges only |
| `@plumbus/knowledge-base` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.0) | Beta peer range only |
| `@plumbus/voice-deepdub` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.1) | Beta peer ranges only |
| `@plumbus/voice-elevenlabs` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.0) | Beta peer ranges only |
| `@plumbus/voice-livekit` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.2) | Beta peer ranges only |
| `@plumbus/voice-minimax` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.0) | Beta peer ranges only |
| `@plumbus/voice-openai` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.1) | `gpt-realtime-whisper` priced at $0.017 per minute |
| `@plumbus/voice-soniox` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.1) | Async file transcription (`SONIOX_FILE_TRANSCRIPTION_REGISTRATION`, prepared as 0.3.0-beta.2, never published) |
| `@plumbus/ai-decision` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.1) | Beta peer range only; core depends on it as `~0.4.0-beta.0` |
| `@plumbus/ai-decision-typesafe` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.1) | Shared contracts `~0.4.0-beta.0` |
| `@plumbus/ai-decision-laya` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.1) | Shared contracts `~0.4.0-beta.0` |
| `@plumbus/ai-decision-openai` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.0) | Shared contracts `~0.4.0-beta.0` |
| `@plumbus/payments` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.0) | Webhooks on the core runtime subpath with asynchronous tenant resolution (see [payment webhook data planes](payments/webhooks.md#tenant-data-planes)) |
| `@plumbus/payments-stripe` | 0.3.0 | 0.4.0-beta.0 (replaces 0.3.0-beta.0) | Beta peer ranges only; payments peer `>=0.4.0-beta.0 <0.5.0` |

All 24 packages move outside their previous caret range, including add-ons whose only change is the peer literal: every add-on peers on core, and a `0.8.x` peer would reject core 0.9. Canonical peer literals are in [peer dependencies](../packages/plumbus-core/instructions/peer-dependencies.md).

Core has a regular dependency on `@plumbus/ai-decision` (the shared decision contracts); in this release it is `~0.4.0-beta.0`, and the TypeSafe, Laya and OpenAI decision adapters depend on the same range. The publish workflow publishes that package before core; a core 0.9.0-beta.0 install cannot resolve until `@plumbus/ai-decision@0.4.0-beta.0` is on npm. The TypeSafe, Laya, and OpenAI adapters stay optional installs.

## Included in v0.9.0-beta.0

- **The 0.8.0-beta.N line**, unchanged in behaviour: everything published up to core 0.8.0-beta.10 (see [Included in v0.8.0-beta.10](#included-in-v080-beta10) and the core changelog), the breaking and additive changes below.
- **Prepared but never published on the 0.8 beta line, folded in here:** core 0.8.0-beta.11 corrects tenant delay hint scheduling without a schema or public API change (the next hint releases the previous lease and carries the persisted wake time; original flow authorization is preserved); voice 0.6.0-beta.2 and voice-soniox 0.3.0-beta.2 add [uploaded-file transcription](voice/file-transcription.md).
- **Stable changes merged from `main`:** core 0.8.0 (PLB-01 to PLB-10: event retry policy and `onEventDeadLetter`, bounded Redis startup, flow claim tokens and fenced wait signals, durable scheduler ticks, dead letters for unrouted events, Redis claim/reclaim/renew, persisted flow retry deadlines with flow dead letters and `plumbus flow dead-letter list|retry`, schedule definitions with core-owned cron parsing and `plumbus flow schedule sync|list`, durable job publication from flows, nested config overrides and `config/app.config.*` loading), core 0.8.1 (the delayed-wake promoter and scheduler poll catch and log failures), auth 0.3.1 (auth audit rows are saved and failed writes say why; the expiry sweep no longer rejects), Vitest 5.0.4 with the Node floor, agent wiring v21 with `AGENTS.md` canonical, and the core instruction `stabilization.md`.

## Prerelease peers

Semver ranges such as `0.9.x` do not match `0.9.0-beta.0`. During the beta every internal peer therefore uses a closed range, for example `">=0.9.0-beta.0 <0.10.0"` for core. That range accepts the betas and every later stable `0.9.N`, and still rejects the stable 0.8 family and the earlier `0.8.0-beta.N` prereleases. The other lines use the same shape: core's optional MCP peer is `">=0.8.0-beta.0 <0.9.0"`, voice providers peer on `">=0.7.0-beta.0 <0.8.0"`, and peers on the 0.4 add-ons (core's optional `@plumbus/api` and `@plumbus/ai-bedrock`; `@plumbus/knowledge-base`, `@plumbus/chat`, `@plumbus/auth` and `@plumbus/payments` from their dependants) use `">=0.4.0-beta.0 <0.5.0"`. The stable release replaces those literals with the plain `0.9.x` / `0.8.x` / `0.7.x` / `0.4.x` form in the same commit that removes the `-beta` suffixes.

## Installing the beta

Select the beta family explicitly for every installed Plumbus package in one dependency change:

```bash
npm install @plumbus/core@plumbus-next @plumbus/ui@plumbus-next @plumbus/voice@plumbus-next @plumbus/voice-livekit@plumbus-next
```

Do not mix beta packages with the stable 0.8 family (or the 0.7 family, or the earlier 0.8.0-beta.N prereleases), and do not use `--force` or `--legacy-peer-deps` to hide a mixed-family error. Existing lockfiles that pin `^0.8.x` or `0.8.0-beta.N` are unaffected until you select the beta. Use Node `^22.12.0 || ^24.0.0 || >=26.0.0`.

## Breaking changes in this family

These are the breaking changes of the beta line relative to the stable families. The stabilization changes (migrations, schedule sync, event delivery defaults, config file loading, Vitest 5 and the Node floor) are described in the [stabilization guide](./upgrading-stabilization.md); a stable 0.8 install has already applied them.

| Area | Who needs to act | Required action |
| --- | --- | --- |
| Action-risk vocabulary | Capabilities declaring `actionRisk: 'read-only'` | Use `analytical`. `read-only` is a retired value and `defineCapability` rejects it. `prohibited` is normative: the approval gate refuses prohibited capabilities outright and they cannot be exposed as MCP tools or API routes. |
| Listen ports | Apps relying on default ports 3000/3001 | `plumbus e2e --port`, `plumbus worker --health-port`, `plumbus mcp serve --http --port`, `createServer({ port })`, and `startHttpServer({ port })` require an explicit port (or the matching `PLUMBUS_*_PORT` variable). |
| `plumbus ui generate` | Projects without a detected frontend, and frontends that called a generated `start{Flow}` function | Pass `--out-dir`; `.plumbus/generated/ui` is no longer a silent default. Fetch clients, hooks, and form hints are emitted only for `exposeAs: ['api']` capabilities. Since ui 0.9.0-beta.1 a `start{Flow}` trigger is emitted only for a flow descriptor with an explicit `startPath`; discovered flows no longer get a phantom `/api/{domain}/{flow}/start` client. Start flows through an API-exposed capability (`ctx.flows.start`) and call its ordinary client. The browser-extension scaffold (0.3.0-beta.1) applies the same filter to its background registry and popup. |
| `plumbus generate` | Tooling that parsed the generated OpenAPI 3.0 document | `.plumbus/generated/openapi.json` is OpenAPI 3.1.0 with JSON Schema 2020-12 nullables. Leftover `.plumbus/generated/clients/` trees are deleted on the next run. |
| Flow compensations | Executions whose stored auth snapshot is missing or invalid | Compensations run as the verified initiating identity, never as the worker. An invalid snapshot records a failed `compensate` history entry and a `flow.compensation_skipped` audit event for operator review. |
| 403 error bodies | Clients that read a refusal reason from a 403 | The message is always `Access denied` and every metadata key is dropped except `reason`. Put the operational code the client may act on in `metadata.reason` at the throw site; nothing else about a 403 reaches the caller. |
| Audit writer refusals | Custom `AuditWriter` implementations | A writer that throws a `PlumbusError` is refusing the record: `AuditService.record` rethrows it as is, with no retry and no `Audit persistence failed` wrapper. Any other error is still retried three times and then wrapped. |
| Reasoning configuration | Apps that used the widened legacy `reasoningEffort` values | Use the provider-neutral `reasoning` config from the 0.7 family. `REASONING_EFFORTS` / `ReasoningEffortOption` remain the vocabulary of `ProviderModel.reasoningEfforts` metadata. |
| Access before input parsing | Clients and tests that expected `400` for malformed input from a caller the capability's static policy rejects | Since core 0.8.0-beta.5 roles, scopes, tenant and principal checks run before the Zod input parse, for capability execution and HTTP queued jobs alike: a statically denied caller gets `403` (audit outcome `denied`, no schema issues) whether or not the input is well-formed. The input-aware `authorize(ctx, input)` hook still runs after parsing and still sees the transformed input. See [security model](security/security-model.md#authorization-and-validation-ordering). |
| Database TLS | Production hosts whose Postgres has no TLS, or a certificate Node does not trust | Since core 0.8.0-beta.8 the server and worker connection, `plumbus seed`, `plumbus run` and `migrate`'s maintenance connections actually use the configured `ssl` (production defaults to it); before, they connected in plain text whatever the configuration said. A Postgres without TLS: set `DATABASE_SSL=false` (production now honours it, with a warning). A private CA (Amazon RDS, self-hosted): add it with `NODE_EXTRA_CA_CERTS`. |

### Additive in this family

| Area | Who it is for | What changed |
| --- | --- | --- |
| Request ids (opt-in) | Hosts that want a support reference on failures | Since core 0.9.0-beta.9, `createServer({ requestIds: { expose: true } })` / `export const requestIds = { expose: true }` gives every answer an `x-request-id` header and every refusal/error body an `error.requestId`; the same id is the Fastify log `reqId`, the capability audit `correlationId` and `onCapabilityError` `info.requestId`. A caller's well-formed `x-request-id` / `x-correlation-id` is kept, a malformed one replaced with a UUID. Off by default: nothing changes on the wire. Regardless of the option, a malformed caller correlation id is no longer written to the audit `correlationId`. `@plumbus/ui` 0.10.0-beta.3 puts the id on `PlumbusApiError.requestId`; `@plumbus/api` 0.4.0-beta.5 uses it for its envelopes when the route config carries the option. With it on, clients that compared whole error bodies must allow the new field. See [Request ids](security/security-model.md#request-ids). |
| Host data-plane resolver | Hosts that route tenant data themselves and want flow state on the tenant plane | `app/server.ts` may export `dataPlaneResolver`, `listTenantRefs`, `untenantedDataPlane`, `requestDataPlane`, `workerDataPlane` and `resolveTenantRef`; `plumbus dev` / `start` / `worker` pass them to `createServer` and the worker pool. Request-side flow engines then carry `spineDispatch`, so a flow a request starts is written to the tenant plane with an opaque hint on the control plane. `FlowSpineDispatchConfig.untenanted: 'control-plane'` lets control-plane flows (no tenant) stay classic spine rows claimed beside the tenant hints; `requestDataPlane: 'control-plane'` keeps request repositories on the boot connection, and `workerDataPlane: 'control-plane'` does the same for claimed units (`WorkerPoolConfig.unitDataPlane`). Under `'resolved'`, a `tenantScoped: false` capability now reads the control plane even for a tenant-bound request. `retryDeadLetteredFlow` takes an optional `placement` (`{ spineDb, coreSchema? }`) that reopens a tenant-placed execution and publishes a fresh spine hint (`republished` on the result); `engine.cancel` and the runner's failure finaliser close the durable state of a tenant-placed execution, and a claim drops the hint of a terminal row instead of reviving it. Follow-up hints between drained steps are published under the running worker's lease; acknowledged hints close their outbox rows; the outbox pump publishes only never-published rows (it used to re-ready every unacknowledged row on each poll, clearing live leases); a hint whose plane fails to resolve is dead-lettered after `maxClaimAttempts` claims; the worker's engine now carries `untenanted` on its spine dispatch, so control-plane rows are claimed beside the hints. Since core 0.9.0-beta.0 an ordinary `delay` step of a tenant-placed flow publishes its next hint with the persisted wake time and releases the previous lease, so the step is claimed when due rather than after the lease expires. Under resolved worker planes (a resolver with `workerDataPlane`/`unitDataPlane` left at `resolved`), a flow step on a tenant-plane unit cannot enqueue jobs yet: `ctx.jobs.enqueue()` throws `Job queue not configured on this execution context` and the step fails. Flow steps on the control plane (no resolver, `workerDataPlane: 'control-plane'`, untenanted control-plane work) keep the 0.8 flow job wiring. See [Tenant Data Planes](sdk-reference/tenant-data-planes.md). |
| AI provider admission and trace propagation | Hosts that meter or trace outbound model calls | `app/server.ts` may export `aiProviderConcurrency` (immediate per-scope ceiling, default scope provider + tenant + `costContext.serviceArea`; saturation throws `ai-provider-concurrency-exhausted` with `retryAfterSeconds: 1`, never queues), `resolveAIProviderHeaders` (trusted W3C `traceparent` / `tracestate` for every provider attempt, reaching the adapter as `ProviderRequest.transportHeaders`; credential and content-type headers are refused) and `onAIProviderSpan` (best-effort client-span export). `createAIService` takes the same as `providerConcurrency` / `resolveProviderHeaders` / `onProviderSpan`; `withContext` accepts `correlationId` and flow workers bind the persisted flow correlation id. See [AI integration](ai/ai-integration.md#provider-admission-and-trace-propagation). |
| `ctx.flows.terminate` | Operator recovery capabilities | `FlowService` exposes the engine's `terminate(executionId)`: abort and close as `cancelled` without compensations, beside `cancel`, which runs every declared compensation. See [Flows](core-concepts/flows.md#cancellation). |
| Approval request cancellation | Hosts with human-approval workflows | `ApprovalService.cancel({ requestId, auth, reason })` withdraws a still-pending request after human-actor and host-authorization revalidation, records cancellation evidence, and atomically cancels linked open/claimed human tasks without writing an approval decision. Tenant durable migration `0002_approval_cancellation.sql` adds the evidence columns. See [Approvals](core-concepts/approvals.md). |
| Typed decisions and classification | Apps that call TypeSafe/Jev or self-hosted Laya decision providers | Since core 0.8.0-beta.6, `ctx.ai.decide()` runs a decision adapter over the shared `@plumbus/ai-decision` contract with security checks, budgets, cancellation and per-call cost records through `onAICostRecorded`, and `ctx.ai.classify()` takes optional `provider` / `model` to route labels to a text provider or a decision adapter (labels at or above `threshold`, default 0.5). Register providers with `export const decisions = { providers, defaultProvider }` in `app/server.ts`; named definitions live under `app/decisions/`. Install the matching adapter from the version table explicitly. Agent wiring v17 first linked the classification recipe; the 0.8.0-beta.10 release provided v19 and this release provides v21. Refresh with `plumbus init --patch --agent all`. See [Decision providers](ai/decision-providers.md). |
| Server-attested Cognito sign-in | Apps that keep their own passwordless sign-in (magic links, passkeys) and want Cognito as the user directory and token issuer | Since auth-cognito 0.3.0-beta.1, `@plumbus/auth-cognito/server` creates attested user pools and their users and signs a person in from the server through custom auth answered with an HMAC attestation; `./triggers` is the matching dependency-free Lambda for the Define/Create/Verify triggers, and `./testing` provides `startFakeCognito()`. These subpaths bring the AWS SDK and `jose`; the root `cognito()` export is unchanged. See [Server-attested sign-in](auth/cognito.md#server-attested-sign-in-passwordless-apps). |
| Events audit vocabulary | Every host | The dispatcher and the event worker record their audit with the outcomes `createAuditService` accepts (`success` / `failure` / `denied`); `event.dispatch.attempt`, `event.consumer.attempt` and `event.consumer.skipped` carry no outcome, `event.dispatch.failed` and `event.consumer.dead_lettered` are `failure` (the former adds `disposition: retry \| dead_lettered`). Before, they wrote `pending` / `retry` / `dead_lettered` / `skipped`, which the audit service refused — so with the real audit service every dispatch attempt threw, and one plane's rejected poll escaped the timer and ended the worker process. The outbox poll now contains a failing plane and keeps polling the others. Since core 0.8.0-beta.7 these audit entries are best-effort (a failed audit write is logged to the optional `logger` and never blocks a publish, a consumer handler or a dead-letter write), and each poll returns `event_outbox` rows stuck in `processing` for longer than `claimTimeoutMs` (default 5 minutes) to `pending`. |
| Uploaded-file transcription | Apps that transcribe recorded audio or video files on the server | Since voice 0.7.0-beta.0, `@plumbus/voice` provides bounded server-only file transcription contracts, explicit provider registration and actual token/media cost recording; `@plumbus/voice-soniox` 0.4.0-beta.0 registers the Soniox async adapter with `SONIOX_FILE_TRANSCRIPTION_REGISTRATION`. The app's capabilities and flows keep durable state, rights, reservations and recovery. See [File transcription](voice/file-transcription.md). |

Database changes: the stabilization migrations are **required** for every 0.9 beta install, whether you come from the 0.8 beta or the 0.7 family — flow claim tokens, wait metadata and replay provenance, schedule definitions and ticks, and durable pending job publication fields (see the [stabilization guide](./upgrading-stabilization.md#upgrade-and-rollback)). The beta-line schema additions are opt-in: a host enabling spine dispatch needs the framework's `opaque_dispatch` table on its control plane (`migrations/spine/0000_opaque_dispatch.sql`) and the `core_plumbus` durable tables on each tenant plane (the generator already emits them). Hosts that store approval requests and want `ApprovalService.cancel` need `migrations/durable-tenant/0002_approval_cancellation.sql` on each tenant plane. The tenant delay fix and file transcription add no framework schema.

## Publication

The three identifiers serve different purposes:

| Identifier | Meaning for this release |
| --- | --- |
| Git tag `v0.9.0-beta.0` | The repository snapshot for this release; pushing it starts `.github/workflows/publish.yml`. Earlier `v0.8.0-beta.*` tags and the stable `v0.8.0` / `v0.8.1` tags from `main` remain unchanged. |
| Package version | Each package's immutable `package.json` version, as listed above. Add-ons do not all become `0.9.0-beta.0`. |
| npm dist-tag `plumbus-next` | The movable install alias for each package's beta version. `latest` stays on the stable 0.8 family. |

Run the local checks on Node `^22.12.0 || ^24.0.0 || >=26.0.0` (the publish workflow uses Node 24). Before running them, provide a reachable, isolated PostgreSQL test
database with password authentication. Set `PLUMBUS_TEST_PG_HOST`,
`PLUMBUS_TEST_PG_PORT` (required), `PLUMBUS_TEST_PG_DATABASE`,
`PLUMBUS_TEST_PG_USER`, and `PLUMBUS_TEST_PG_PASSWORD` for that database; do not
point tests at application data. The stabilization integration fixtures also start
their own `redis-server` and PostgreSQL 16 processes: install both, and set
`PLUMBUS_TEST_POSTGRES_BIN` when the PostgreSQL binaries are not in
`/usr/lib/postgresql/16/bin`. See the [testing guide](testing/testing-guide.md).
Prepare and validate from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm format:check
pnpm build
pnpm typecheck
pnpm test
```

Also complete the packed npm consumer checks in the
[security release runbook](./upgrading-security-release.md#release-preparation-checks)
using **all 24 packages** in this family; the historical runbook's 18-package count
is not the package set for this release.
The generic `scripts/bump-version.sh` only handles core, UI and voice and accepts
stable `patch`/`minor`/`major` bumps; it does not prepare this beta release.

After the checks pass, review `git status` and `git diff` on `plumbus-next` and
confirm that only the intended changes and release documentation are present. The
operator sequence for this release:

```bash
git add -A
git commit -m "chore(release): prepare v0.9.0-beta.0"
git push origin plumbus-next
git tag -a v0.9.0-beta.0 -m "Plumbus core 0.9 beta 0"
git push origin refs/tags/v0.9.0-beta.0
```

Agents need explicit per-command approval for these Git writes under `AGENTS.md`.
Never move or reuse an existing release tag. Push the branch before the tag: the
workflow derives the npm dist-tag from a remote branch containing the tagged
commit. A commit contained in `main` publishes under `latest`; a commit contained
only in `plumbus-next` publishes under `plumbus-next`. A tagged commit on no remote
branch fails instead of choosing an alias. Keep this beta release off `main` until
promotion is intended.

The workflow installs with the frozen lockfile and runs lint, format check, build,
typecheck and tests before publication, with PostgreSQL, PostgreSQL 16 binaries
and Redis available for database and queue tests. It publishes all 24 packages in
dependency order, including shared decision contracts before core and adapters and
payments before its Stripe provider. For each package, it checks npm for that exact
version: an existing version is skipped; a missing version is published under the
resolved dist-tag. Therefore publishing again cannot replace an existing version's
contents. A skipped package's dist-tags are not changed by the workflow.

Watch the **Publish to npm** workflow and wait for its successful completion, then
verify the registry:

```bash
gh run list --workflow publish.yml --limit 5
npm view @plumbus/core@plumbus-next version
npm view @plumbus/ui@plumbus-next version
npm view @plumbus/mcp@plumbus-next version
npm view @plumbus/voice@plumbus-next version
npm view @plumbus/ai-decision@plumbus-next version
npm view @plumbus/ai-decision-typesafe@plumbus-next version
npm view @plumbus/ai-decision-laya@plumbus-next version
npm view @plumbus/ai-bedrock@plumbus-next version
npm view @plumbus/auth@plumbus-next version
npm view @plumbus/auth-cognito@plumbus-next version
npm view @plumbus/voice-livekit@plumbus-next version
npm view @plumbus/voice-soniox@plumbus-next version
npm view @plumbus/ai-decision-openai@plumbus-next version
npm view @plumbus/payments@plumbus-next version
npm view @plumbus/payments-stripe@plumbus-next version
npm view @plumbus/core dist-tags --json
```

Expect the package versions in the table, with core `plumbus-next` at
`0.9.0-beta.0` and core `latest` still at `0.8.1` for this release. Install the beta
explicitly in consumers; include every Plumbus package the app already uses and
only the optional providers it needs. For example, a core app using OpenAI
Decisions installs:

```bash
pnpm add @plumbus/core@plumbus-next @plumbus/ai-decision-openai@plumbus-next
pnpm exec plumbus init --patch --agent all
pnpm exec plumbus doctor
```

Promoting the beta to `latest` is a separate release decision after the entire
family and consumer staging checks pass.

## History of the 0.8.0-beta line

The beta line was published as core `0.8.0-beta.0` through `0.8.0-beta.10` (UI
`0.9.0-beta.N`, MCP `0.7.0-beta.N`, voice `0.6.0-beta.N`, add-ons `0.3.0-beta.N`)
under `plumbus-next`, with peers such as `">=0.8.0-beta.0 <0.9.0"`. Those versions
stay on npm; they are superseded by the 0.9 beta family and must not be mixed with
it. The sections below are the release record of that line; do not run their
commands again.

### Packages in v0.8.0-beta.10

Prepared on **2026-10-12** for repository release `v0.8.0-beta.10` and published
by the retry under repository tag `v0.8.0-beta.11`. The `latest` values were the
0.7 family on that date.

| Package | Previous (latest) | Beta |
| --- | --- | --- |
| `@plumbus/core` | 0.7.9 | 0.8.0-beta.10 (beta.5 + core 0.7.2–0.7.6 from `main`: typed decisions through `ctx.ai.decide()`, `ctx.ai.classify()` provider/model routing, agent wiring v17, structured answers with native tools, Claude Opus 5.5 and GPT-6 pricing, GPT-6 request compatibility, best-effort event pipeline audit and stale outbox claim release; generated OpenAPI documents a declared `api.method`; beta.8: database connections honour `ssl`; beta.9: GPT-6 reasoning levels, 2026-10-01 price sync with `claude-sonnet-5-5` and the 272K long-context premium on every OpenAI model priced that way; beta.10: the main integration and AI timeout, strict-output and failed-call budget fixes below) |
| `@plumbus/ui` | 0.8.1 | 0.9.0-beta.1 (beta.0 + flow triggers only for descriptors with an explicit `startPath`) |
| `@plumbus/mcp` | 0.6.1 | 0.7.0-beta.0 |
| `@plumbus/voice` | 0.5.2 | 0.6.0-beta.1 (beta.0 + voice 0.5.2: `resolveSttContext`, `tts.responseMode: 'reply'`, STT error recovery, `transcript.maxChars`); 0.6.0-beta.2 (file transcription) was staged locally and is published as 0.7.0-beta.0 |
| `@plumbus/ai-bedrock` | 0.2.2 | 0.3.0-beta.1 (prompt caching, timeout errors and embedding cancellation) |
| `@plumbus/api` | 0.2.1 | 0.3.0-beta.0 |
| `@plumbus/auth` | 0.2.1 | 0.3.0-beta.0 |
| `@plumbus/auth-cognito` | 0.2.2 | 0.3.0-beta.2 (beta.1: server-attested sign-in through `./server`, `./triggers`, `./testing`; beta.2: pool-provisioning concurrency guidance) |
| `@plumbus/browser-extension` | 0.2.1 | 0.3.0-beta.1 (beta.0 + scaffolding filtered to the served HTTP surface) |
| `@plumbus/chat` | 0.2.2 | 0.3.0-beta.1 (beta.0 + chat 0.2.2: structured custom-agent output through `onAgentOutput`) |
| `@plumbus/chat-ui` | 0.2.1 | 0.3.0-beta.0 |
| `@plumbus/knowledge-base` | 0.2.1 | 0.3.0-beta.0 |
| `@plumbus/voice-deepdub` | 0.2.2 | 0.3.0-beta.1 (beta.0 + default model `dd-etts-3.3`) |
| `@plumbus/voice-elevenlabs` | 0.2.1 | 0.3.0-beta.0 |
| `@plumbus/voice-livekit` | 0.2.3 | 0.3.0-beta.2 (beta.1: 20 ms PCM framing and text streams for events above 15 KiB; beta.2: compatible LiveKit native dependencies) |
| `@plumbus/voice-minimax` | 0.2.1 | 0.3.0-beta.0 |
| `@plumbus/voice-openai` | 0.2.1 | 0.3.0-beta.1 (beta.0 + `gpt-realtime-whisper` at $0.017 per minute) |
| `@plumbus/voice-soniox` | 0.2.2 | 0.3.0-beta.1 (beta.0 + per-session recognition context, STT error callback); 0.3.0-beta.2 (async file transcription) was staged locally and is published as 0.4.0-beta.0 |
| `@plumbus/ai-decision` | 0.2.3 | 0.3.0-beta.1 (beta.0 joined with core 0.8.0-beta.6; beta.1 adds endpoint paths and rounding support for OpenAI Decisions) |
| `@plumbus/ai-decision-typesafe` | 0.2.3 | 0.3.0-beta.1 |
| `@plumbus/ai-decision-laya` | 0.2.3 | 0.3.0-beta.1 |
| `@plumbus/ai-decision-openai` | 0.2.0 | 0.3.0-beta.0 (OpenAI Decisions API provider) |
| `@plumbus/payments` | 0.2.2 | 0.3.0-beta.0 (payment capabilities, billing, entities, events and webhooks) |
| `@plumbus/payments-stripe` | 0.2.2 | 0.3.0-beta.0 (Stripe provider; payments peer `>=0.3.0-beta.0 <0.4.0`) |

Since 0.8.0-beta.6 core has had a regular dependency on `@plumbus/ai-decision` (`~0.3.0-beta.0`, the shared decision contracts); core 0.8.0-beta.10 and the decision adapters of that release depend on `~0.3.0-beta.1`, which includes OpenAI rounding support.

### Included in v0.8.0-beta.10

This release published the later main-line fixes and features below together with
the branch's AI fixes, using the package versions above. The stable release numbers
in changelogs record where main-line changes originated; this release kept the
0.8-beta peer ranges.

- Core includes the stable 0.7.7–0.7.9 additions: `field.bigint()`, exported collection
  discovery, payments CLI commands, `authenticationRuntime` loading from
  `app/server.ts`, agent wiring v19, OpenAI Decisions integration, prompt caching,
  per-attempt validation cost accounting, and updated model compatibility and pricing.
  Later main fixes include capability error hooks for flow/job/event execution and
  draining the e2e dev server's output. Existing beta security, tenant data planes,
  credential hooks, strict-output handling, request timeouts and failed-call budgets
  are retained.
- `@plumbus/ai-decision-openai`, `@plumbus/payments`, and `@plumbus/payments-stripe`
  join as `0.3.0-beta.0`, with the same `plumbus-next` publication tag as the rest of
  the family. Install them explicitly only when used; never mix their stable
  versions with the beta family. The shared decision package includes endpoint-path and
  rounding support for OpenAI.
- Payment webhooks resolve tenant dependencies asynchronously. Seller-account
  routing and platform-object fallback lookups still require rows visible on the
  control plane; they do not scan tenant databases. Hosts must separately wire
  outbox dispatch and payment consumers for each database holding payment data;
  the default consumers stay on their configured database. See
  [payment webhook data planes](payments/webhooks.md#tenant-data-planes) before
  placing payment entities on separate planes.
- Bedrock includes Converse prompt caching; Cognito includes hosted-directory
  helpers and the guidance to provision a pool from one place; LiveKit retains its
  20 ms PCM framing and stream fixes while pinning compatible native dependencies
  (`@livekit/agents` 1.9.0 and `@livekit/rtc-node` ^0.13.34).

Refresh consumer-agent wiring with `plumbus init --patch --agent all`. See
[decision providers](ai/decision-providers.md), [payments](payments/README.md),
[AI integration](ai/ai-integration.md), and the
[capability error hook](sdk-reference/configuration.md#oncapabilityerror-hook).

### Original beta.10 attempt (historical)

The following sequence created the original release tag. It is retained as history;
do not run it again. [Retry after beta.10](#retry-after-beta10) records the
corrected release.

```bash
git add -A
git commit -m "chore(release): prepare v0.8.0-beta.10"
git push origin plumbus-next
git tag -a v0.8.0-beta.10 -m "Plumbus core 0.8 beta 10"
git push origin refs/tags/v0.8.0-beta.10
```

### Retry after beta.10

The [original publish run](https://github.com/plumbus-framework/plumbus/actions/runs/38216103657)
used **Node 24.21.0** and failed two fetch-dispatcher tests after lint, format,
build and typecheck passed. All 24 publication steps were skipped, and npm checks
confirmed that none of the ten planned new package versions was published. Those
package versions remained valid for the retry, including core **`0.8.0-beta.10`**.

Rerunning the old tag's workflow tests its original commit, not the corrected
branch. Never move or recreate `v0.8.0-beta.10`. After the fixes passed the checks
on Node 24, the operator sequence used a fresh repository tag:

```bash
git add -A
git commit -m "fix(test): support Node 24 fetch dispatchers"
git push origin plumbus-next
git tag -a v0.8.0-beta.11 -m "Retry core 0.8 beta release"
git push origin refs/tags/v0.8.0-beta.11
```

The repository tag advanced to identify the corrected snapshot; the package
versions in the table and the `plumbus-next` npm dist-tag stayed as planned
(core `plumbus-next` at `0.8.0-beta.10`).

### Prepared as 0.8.0-beta.11 (never published)

Core `0.8.0-beta.11`, voice `0.6.0-beta.2` and voice-soniox `0.3.0-beta.2` were
staged locally after the retry and never reached npm. Core `0.8.0-beta.11` corrects
tenant delay hint scheduling without a schema or public API change: the next hint
releases the previous lease and carries the persisted wake time; original flow
authorization is preserved. The voice packages add uploaded-file transcription.
These changes ship in core `0.9.0-beta.0`, voice `0.7.0-beta.0` and voice-soniox
`0.4.0-beta.0`.
