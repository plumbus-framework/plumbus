# @plumbus/mcp changelog

## 0.8.0-beta.10 — 2026-12-30 — registry snapshot, cleaner disconnects

Peer range unchanged. No migration is required.

- **Fixed:** a client that disconnects during `initialize`, or while `resolveDependencies` runs, releases its reservation and its dependencies. It can no longer push out a live idle session.
- **Fixed:** a tool whose schema has a computed default (`.default(() => …)`) is described per request. Before, `tools/list` could show the value computed for another caller.
- **Faster:** tool lookup and `tools/list` use a snapshot of the registry, which a newly registered capability renews; session eviction and task bindings no longer scan everything.
- **Indexes (optional migration):** `McpTask` gets `(userId, status)` and, with session binding, `(userId, sessionBinding)`.

## 0.8.0-beta.9 — 2026-12-28 — structured results, transactional idempotency

Peer range: `@plumbus/core` `>=0.9.0-beta.35`. No migration. **Behaviour change:** structured results are on by default.

- **Each tool publishes its `outputSchema` and returns results as `structuredContent` next to the text.** Clients that know the schema validate results against it. `structuredOutput: false` sends only text, as before. Tools whose output is not an object, and `job` tools, publish no schema.
- **Input limits** (`minimum`, `maximum`, …) are published as JSON Schema keywords.
- **Results of idempotent tools are stored with the business writes** when the store supports it. For capabilities with `idempotency.commit: 'transactional'` the server refuses to start with an in-memory store, and refuses a call whose `_meta` key and `idempotencyKey` argument differ.

## 0.8.0-beta.8 — 2026-12-22 — keyed tool calls with a database idempotency store

Peer range: `@plumbus/core` `>=0.9.0-beta.27`. No migration.

- **Keyed tool calls pass the request's database and the caller to the idempotency store:** inline calls (through `executeIdempotent`'s `storeOptions`) and `kind: 'job'` task calls alike, with `plane: 'spine'` when the call runs on `McpServerConfig.db` and `'tenant'` otherwise. With `createDatabaseIdempotencyStore()` every keyed MCP write failed with a JSON-RPC internal error ("needs the request database").


## 0.8.0-beta.7 — 2026-12-20 — no-store on every MCP reply

Peer ranges unchanged. No migration.

- **`Cache-Control: no-store` on every MCP endpoint and discovery reply (`registerMcpOnFastify`):** set in a route-level `onRequest` hook, so refusals (`401`, `403`, `404` unknown session, `405`, `413`, `503` and the Host/Origin guard's refusals) carry it, and rewritten at `writeHead` on replies handed to the MCP SDK, whose own `no-cache, no-transform` becomes `no-store, no-transform`. Every reply answers one caller's token and must not be kept by a browser or an intermediary. The OAuth protected-resource metadata route keeps its public `max-age=3600`.

## 0.8.0-beta.6 — 2026-12-20 — fail-closed pre-execution hook

Peer ranges unchanged. No migration.

- **Fail-closed pre-execution hook (`beforeToolCall`):** new optional `McpServerConfig.beforeToolCall(info: McpBeforeToolCallInfo)` is awaited for every `tools/call` that passed authentication, the access policy, `isToolAvailable` and the input-size check, before the capability runs — inline before `executeCapability` / `executeIdempotent`, and on the `kind: 'job'` task path before an idempotency key is claimed, a task row is created or a job is queued. It runs inside the request's dependency lease. If it throws, the call is refused with an MCP tool error and nothing runs: a `PlumbusError` keeps its code, any other error becomes `internal` with a generic message. The refusal is reported to `onMcpToolCall` (`status: 'error'`) and `onCapabilityError`. `McpBeforeToolCallInfo` (exported) carries the canonical capability name, domain, kind, user, tenant, session, provider and whether it is the task path — never tool arguments. `createTestMcpServer` accepts `beforeToolCall`. Use it for audit records that must exist; `onMcpToolCall` stays best-effort metrics.

## 0.8.0-beta.5 — 2026-12-17 — per-request dependency resolution and stateless HTTP hardening

Peer ranges unchanged. No migration.

- **Per-request dependency resolution (`resolveDependencies`):** resolves caller-specific dependencies and auth context for MCP access checks, tool discovery, instructions, and background task execution, releasing dependency leases once each request settles and mapping resolver errors safely.
- **Stateless Streamable HTTP (`registerMcpOnFastify`):** rejects standalone `GET` SSE streams and `DELETE` requests with `405 Method Not Allowed` (`Allow: POST`) before dependency resolution so idle streams cannot pin a data-plane lease.
- **`onMcpToolCall` observability hook:** awaited before releasing per-request dependencies (both inline and task paths) so database/audit writes run inside the active lease, and now includes `sessionId` when present.

## 0.8.0-beta.4 — 2026-12-14 — security fixes

Peer ranges unchanged. No migration.

- **Anonymous discovery:** opt-in `filterAnonymousDiscovery` (or `PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY=true`) lists only the tools an anonymous caller may invoke. One startup warning names it when the full list is served anonymously on a non-loopback address. `MCP_REQUEST_GUARD_VERSION` is `3`.
- **Task idempotency:** on the task path of `kind: 'job'` tools, a retry with the same idempotency key returns the first task (with its current status) instead of creating and queueing another. Same key with other input fails with `idempotency_conflict`; a task that could not be created or queued releases its key.

## 0.8.0-beta.3 — 2026-12-14 — main 0.7.2–0.7.4 merge and HTTP/task performance pass

**Peer floor raised:** requires `@plumbus/core` `>=0.9.0-beta.22 <0.10.0` (was `>=0.9.0-beta.9 <0.10.0`) for the shared idempotency and MCP tool-name helpers merged from core 0.8.8. No required migration (optional `mcpTaskEntityWithSessionBinding` when enabling `durableTaskSessionBinding`).

- **From main (0.7.2–0.7.4):** remote MCP servers (permission-aware discovery, OAuth protected-resource auth, safe idempotent retries, custom tool names, DNS rebinding guard, fair session capacity, durable task session binding) and memory fixes.
- **Performance:** skipped repeated startup tool/identity validation per stateless HTTP request and stateful session init, collapsed `evictForCapacity` from O(S²) to a single O(S) pass, parallelized `tasks/list` queries with precomputed session-binding buffers, and batched `clearSessionBinding` updates concurrently.
## 0.8.0-beta.2 — 2026-11-09 — security release

- **Requires `@plumbus/core` 0.9.0-beta.9 or later** (peer `">=0.9.0-beta.9 <0.10.0"`, was `">=0.9.0-beta.5 <0.10.0"`). `fastify` ^5.12.8.
- **From main (stable 0.7.1):**
  - stateless Streamable HTTP serves each request with a fresh server and transport (SDK 1.32 refuses to reuse one, so the second request failed);
  - stateful sessions (`stateless: false`) get their own server and transport, bound to the user and tenant that sent `initialize`; anyone else gets `404 Session not found`;
  - a task created in a stateful session is visible only from that session while it is open;
  - `McpServerConfig.maxToolInputElements` (default 100 000) refuses oversized `tools/call` arguments (GHSA-46jr-4wx8-v453), and `maxRequestBodySize` on `registerMcpOnFastify` / `startHttpServer` sets the route and SDK body limits.
- **Idle stateful sessions close after 30 minutes by default** (`sessionIdleTimeoutMs`, opt-in on main). `0` or `Infinity` disables it; before, those values threw `RangeError`. Open streams and requests in flight keep a session alive.

## 0.8.0-beta.1 — 2026-10-25

- **Tool arguments are validated with core's `safeParseBounded`**: an array over its `.max()`, or over `PLUMBUS_INPUT_ARRAY_MAX_ITEMS` without one, is refused before zod walks it (zod GHSA-mrhx-c7xc-m3w5). **Core peer is now `>=0.9.0-beta.5 <0.10.0`.**
- **Patched dependencies:** `@modelcontextprotocol/sdk` `^1.32.2` (was `^1.29.0`; the SDK advisories below 1.32.0), with patched `qs` 6.16.1 (through `express`) and `@hono/node-server` 1.19.17 in the lockfile; a fresh install resolves them from the SDK's ranges, `fastify` `^5.12.7`, `drizzle-orm` `^0.45.2` (dev).

## 0.8.0-beta.0 — 2026-10-14 — core 0.9 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.9 family (core 0.9.x, UI 0.10.x, MCP 0.8.x, voice 0.7.x, other add-ons 0.4.x), published under the branch-named npm dist-tag `plumbus-next`. npm `latest` stays on the 0.8 stabilization family (core 0.8.1, UI 0.9.0, MCP 0.7.0, voice 0.6.0, auth 0.3.1, other add-ons 0.3.0).
- The 0.8 numbers went to that stable family on `main`, so the beta line moved up one minor: 0.8.0-beta.0 follows 0.7.0-beta.0 and contains everything in the previous betas plus the stable changes merged from `main` (stable 0.7.0). Install the whole beta family together and follow the [0.9 upgrade notes](../../docs/upgrading-core-0.9.md) and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md).
- Plumbus peers are now `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`; they stay prerelease-inclusive until the family goes stable.

### From the earlier betas

- **Breaking:** `startHttpServer({ port })` requires a port and `plumbus mcp serve --http` takes `--port` or `PLUMBUS_MCP_PORT`; no default listen port is assumed (0.7.0-beta.0). Stable 0.7.0 does not have this change.

### From main

- **Vitest 5.0.4** test toolchain and the Node floor `^22.12.0 || ^24.0.0 || >=26.0.0` (was `>=20.6.0`), with package instructions and compatibility guidance refreshed for core 0.8 and agent wiring v21 (stable 0.7.0).
- Runs on `@plumbus/core` 0.9.0-beta.0, which also carries the stable core 0.8.0 fixes (PLB-01..PLB-10: event delivery policy, Redis startup and claim/reclaim recovery, flow claim fencing, durable scheduler ticks and schedule definitions, retry deadlines and flow dead letters, durable job publication, configuration overrides and app config files) and core 0.8.1's background-loop fixes (scheduler poll, delayed-wake promoter).

## 0.7.4 — 2026-12-13

Security fixes for the Streamable HTTP transport. **No required migration, configuration or code change:** every new protection is on by default only where the attack can be told apart from legitimate traffic, and the stricter behaviour is opt-in. No peer range changes.

### Security

- **DNS rebinding / Host and Origin guard.** 0.7.3 had no Host or Origin check on the MCP path, discovery or OAuth metadata routes. One shared guard now runs on all three. By default it refuses only the rebinding-shaped case: a **browser** request (it carries `Origin` or `Sec-Fetch-Site`; `Sec-Fetch-Mode` alone, which Node's `fetch` and so the MCP SDK client send, is not treated as a browser) that is **same-origin** with a `Host` the server does not recognize (not a loopback name, the socket's IP, the `oauth.resource` host or an `allowedHosts` entry) **arriving on a loopback socket** — the localhost rebinding attack. `localhost`, any `*.localhost` name (RFC 6761: browsers resolve them to loopback themselves), trailing-dot forms and loopback IPs are recognized. Everything else is served as before: non-browser clients on any `Host` (one warning per process for an unrecognized name), cross-origin browser clients (CORS stays the app's job) including `Origin: null` (an opaque origin is cross-origin to everything and gains nothing from rebinding), and same-origin browser requests for an unrecognized name on a non-loopback interface (one warning), and any IP-literal `Host` (it cannot be DNS rebinding; for example the `http://0.0.0.0:<port>` URL the CLI prints). Legitimate setups the default refuses, because they look identical to the attack: a browser UI served through a same-machine reverse proxy that forwards a public `Host` over loopback, an `/etc/hosts` alias for 127.0.0.1, or a machine hostname resolving to `127.0.1.1`, each opened in a browser; list those names in `allowedHosts` / `PLUMBUS_MCP_ALLOWED_HOSTS` / `--allowed-host`. Non-browser clients (including the MCP SDK client) are never affected.
- **Opt-in strict mode.** `allowedHosts` (entries `host`, `host:port`, or `*.example.com` = any subdomain, not the apex; a bare `*` is invalid; empty list is invalid) is enforced for every request once set. `hostCheck: 'strict'` refuses unrecognized names for every client without listing them. `allowedOrigins`, once set, refuses every other browser `Origin`; `null` is handled like any other cross-origin value (refused unless the list contains `'null'`). `registerMcpOnFastify` / `startHttpServer` read `PLUMBUS_MCP_ALLOWED_HOSTS`, `PLUMBUS_MCP_ALLOWED_ORIGINS`, `PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL` and `PLUMBUS_MCP_HOST_CHECK` when the option is not passed, so an app on an older `plumbus` CLI can configure them too. A set-but-empty or invalid variable fails registration. `createMcpRequestGuard`, `McpHostCheck`, `readMcpHttpEnv` and the feature marker `MCP_REQUEST_GUARD_VERSION` (`2`) are exported.
- **Tasks of a force-evicted session stay hidden.** As in 0.7.1–0.7.3, a task created in a stateful HTTP session is visible only from that session (in-process binding; no schema change), and a **clean** session end — client `DELETE`, idle timeout, shutdown — releases its tasks to the user + tenant check so a reconnecting client can still collect results. New: when a session is force-evicted at capacity by an `initialize` of the **same** user + tenant, its tasks stay hidden from every other session (including that sibling) for `evictedTaskRetentionMs` (new option on `registerMcpOnFastify` / `startHttpServer`, default 24 hours; `0` releases them at once, the 0.7.3 behaviour), then fall back to the user + tenant check. An eviction caused by another principal releases them at once, as in 0.7.3 (that principal never had access; the owner reconnects and collects them). Retained bindings of evicted sessions are capped process-wide (100,000).
- **Opt-in durable binding.** `McpServerConfig.durableTaskSessionBinding: true` stores the binding on the row (`McpTask.sessionBinding`, `sha256:` of the session id), so isolation holds on every replica and across restarts. It needs `mcpTaskEntityWithSessionBinding` (instead of `mcpTaskEntity`) and the migration that adds that one nullable column. The default `mcpTaskEntity` is unchanged, so the default path issues no SQL touching that column.
- **Fair session capacity.** At `maxSessions`, an `initialize` used to evict the least-recently-used idle session of anyone, so one principal opening sessions in a loop could cut off everybody else's. Now a caller already at `maxSessionsPerPrincipal` (default 32) may only evict its own idle session (else `503`). Any other caller evicts an idle session of the principal holding the most sessions when that principal holds strictly more than the caller will; otherwise the least-recently-used idle session of anyone, exactly as in 0.7.3. `503` therefore still means no session was evictable, except for a caller at its fair share with none of its own sessions idle. Each anonymous session is its own principal for fairness. **Below capacity nothing changed:** every `initialize` is admitted, however many sessions a principal holds. `sessionEvictionMinIdleMs` (default `0`) can protect recently active sessions from eviction.
- **Oversized batches before the OAuth scope check.** Batches over 100 messages (`MCP_MAX_BATCH_SIZE`, the SDK bound) get `400` before any per-message work; the scope pre-check evaluates each distinct tool once, so `isToolAvailable` runs at most once per tool per request. (The SDK already refused such batches; only the earlier refusal point is new.)

### Fixed

- **Default idempotency in stateless HTTP.** Every stateless request derived a new config and so got an empty in-memory idempotency store: retries with the same key ran their side effects again. Each stateless request now derives its config with `withResolvedIdempotencyStore`, which pins the one default store kept for the caller's config object, so retries replay. The caller's config object is still read live per request (fields set after registration take effect, as in 0.7.3).
- **`sessionIdleTimeoutMs` above 2^31−1 ms.** Node fired such a timer after 1 ms (`TimeoutOverflowWarning`), closing sessions almost at once. The value is now clamped to 2^31−1 ms (`MAX_SESSION_IDLE_TIMEOUT_MS`, about 24.8 days) with one warning; it is not refused.
- **Per-session task cap never exposes a running task.** A session holds at most 1,000 task bindings by default (`MAX_LIVE_TASKS_PER_SESSION`); the new `McpServerConfig.maxLiveTasksPerSession` (positive integer or `Infinity`) raises it. At the cap, 0.7.3 released the binding of any task not running in this process — including queued tasks still running in a worker, which then became visible to sibling sessions. Now terminal bindings are released first (already-collected ones before the rest), and **every** unfinished queued task is re-read by id (100 per query) so ones a worker finished free their slot; a still-running task is never released. If all are running, `tools/call` fails with JSON-RPC `InvalidRequest` as before (message now `task.session_capacity: ...` instead of `Session active task capacity reached ...`); a failed read refuses the call.

### Behaviour changes visible to legitimate clients

- A same-origin browser page reaching a **loopback** socket under a `Host` name the server does not know gets `403` (fix: `allowedHosts`). `Origin: null` is not refused unless `allowedOrigins` is set without a `'null'` entry.
- At global capacity only: a principal at or above `maxSessionsPerPrincipal` sessions can no longer push out other principals' idle sessions (it gets `503` when none of its own is idle). Other callers are admitted whenever any session is idle, as before; a heavier principal's session is chosen before the least-recently-used one.
- After an eviction forced by a sibling session of the same user + tenant, the evicted session's tasks cannot be collected from another session for 24 hours (`evictedTaskRetentionMs: 0` restores 0.7.3).
- A session holding 1,000 unfinished **queued** tasks is refused further tasks (0.7.3 silently released queued tasks' bindings at the cap); raise `maxLiveTasksPerSession` if a client legitimately needs more.

## 0.7.3 — 2026-12-11

Memory-safety and HTTP transport improvements. No database migration and no peer range changes.

### Fixed

- **Eliminated `taskAbortRegistry` leak on queued jobs** and enforced per-session task capacity without evicting active in-process task bindings (tasks in `taskAbortRegistry`; completed or queued-job bindings evicted past 1,000 per session fall back to user + tenant ownership).
- **Bounded stateful HTTP sessions** (`maxSessions`, default 1,000) with LRU eviction of idle sessions (`inFlight === 0`) when full, returning HTTP 503 only when all slots have active in-flight requests/streams, plus cleanup on session close.
- **Deduplicated stateless HTTP auth checks** per request.

## 0.7.2 — 2026-12-08

Requires `@plumbus/core` 0.8.8 (peer `">=0.8.8 <0.9.0"`).

- **Behavior change (security): `forbidden` → `not_found` for tools the caller cannot see.** A `tools/call` to a tool the caller cannot see (access policy denies it, or `isToolAvailable` returns `false`) now returns exactly the unknown-tool result, `{ code: 'not_found', message: 'Tool not found' }` with `isError: true`, by public or canonical name, on the inline and task paths. Previously such calls returned `forbidden` after input validation. The check runs before input validation and the `maxToolInputElements` check, so validation `issues` and size errors no longer reveal a hidden tool's input fields or existence. Clients that branched on `forbidden` must treat `not_found` as "not callable by you". With `oauth`, a hidden tool's scopes are not named in a `403 insufficient_scope` either (see below). See [transports → per-caller tool lists](../../docs/mcp/transports.md#per-caller-tool-lists).
- **Permission-aware discovery.** `tools/list` shows each caller only the tools their access policy allows. New `McpServerConfig.isToolAvailable(cap, auth)` hides and blocks tools at runtime. The `/mcp/discovery` route filters by the caller when a token is sent. Without a token it still returns the full list, and in production it logs a one-time warning; this default becomes strict in the next minor line.
- **Fix:** `tools/call` accepted MCP-exposed `eventHandler` capabilities that `tools/list` hid. Listing and calling now use the same check.
- **Fix:** the discovery route returned 500 when the auth adapter threw; it now returns 401.
- **OAuth protected resource** ([guide](../../docs/mcp/oauth.md)). New `oauth` option on `registerMcpOnFastify` / `startHttpServer`. It serves RFC 9728 metadata and sends `WWW-Authenticate` challenges on 401, and returns 403 `insufficient_scope` naming the scopes needed, checked before the request reaches the MCP SDK (batches included). A tool's scopes count only when the caller would be allowed to call it once it holds them (MCP-eligible, allowed by `isToolAvailable`, and its access policy passes apart from scopes); a tool hidden by role, tenant or `isToolAvailable` adds nothing and the call answers `not_found` like an unknown tool, so the 403 never reveals a hidden tool. Registration fails with a structured `validation` error unless the auth adapter verifies that the token audience is exactly the oauth `resource` (`verifiesAudience` a string equal to it, or a one-element array): an adapter that also accepts other audiences would accept tokens minted for other APIs, so the MCP route needs a dedicated adapter.
- **Safe retries.** Tools whose capability declares `idempotency` accept a key in `params._meta["dev.plumbus/idempotency-key"]` or in an injected optional `idempotencyKey` argument. Retries return the stored result. New `McpServerConfig.idempotencyStore`. Job tasks strip and require the key but don't deduplicate. An anonymous caller's key is ignored (stripped, and the call runs normally) when the policy is `optional`, as over HTTP; `required` refuses anonymous calls with `unauthorized`.
- **Customization.** `McpServerConfig.server` sets name, version, title, website, icons and instructions on every transport (instructions can depend on the caller via `createMcpServerForCaller`). Capabilities can set `mcp.name`, `mcp.title` and `mcp.annotations`; calls accept the public or canonical name, and audit, hooks, tasks and idempotency keys always use the canonical name. Invalid tool input returns `issues: [{ path, code }]` with no internal details.
- `plumbus mcp serve` reads an optional `mcpServer` identity export from `app/server.ts`.

## 0.7.1 — 2026-11-09

## 0.7.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

## 0.7.0-beta.0 — 2026-09-11 — core 0.8 beta family

### Upgrade boundary

- Beta prerelease of the coordinated core 0.8 family (core 0.8.x, UI 0.9.x, MCP 0.7.x, voice 0.6.x, other add-ons 0.3.x), published under the branch-named npm dist-tag `plumbus-next` (`latest` stays on the 0.7 family). Previous caret ranges exclude it; install the whole family together and follow the [0.8 upgrade notes](../../docs/upgrading-core-0.9.md). Internal peers use prerelease-inclusive ranges (for example `>=0.8.0-beta.0 <0.9.0`) until the family goes stable.

### Breaking

- **`startHttpServer({ port })` is required.** `plumbus mcp serve --http` takes `--port` or `PLUMBUS_MCP_PORT`. No default listen port is assumed.

## 0.6.1 — 2026-09-10

### Fixed

- Publish the corrected package README without the added “Release family” banner, using normal `latest` publication. Runtime behavior and peer dependencies are unchanged from 0.6.0.

## 0.6.0 — 2026-09-10

### Upgrade boundary

- This release is an explicit minor-line upgrade. Previous caret ranges exclude it; install the coordinated core 0.7.x family and follow the [migration checklist](../../docs/upgrading-security-release.md). Packages publish to npm’s default `latest` dist-tag.

### Agent instructions

- Updated packaged guidance for the security release and linked the core upgrade checklist. Refresh generated app instructions with `plumbus init --patch` (wiring v16).

### Security

- Require explicit HTTP transport credentials before SDK dispatch; invalid headers never fall back to a server environment token. The separate discovery route retains its configured public default.
- Sanitize capability/task errors, validate task arguments/access before storage or dispatch, and enforce task owner/tenant boundaries, including tenantless jobs.
- Recreate repository bindings per worker completion. `createMcpJobCompletionSync` retains its original dependency-object form and adds a dependency-factory form.

### Compatibility

- HTTP clients must now authenticate initialization/listing as well as calls. Tool names and task payloads are unchanged; error details are intentionally reduced.
- Deploy core 0.7.0 for the coordinated security fixes. Plumbus peers now require the new release family; do not mix these packages with legacy core. [Migration guide](../../docs/upgrading-security-release.md).

## 0.5.1

### Changed

- Peer dependency `@plumbus/core` widened to `0.5.x || 0.6.x` for `@plumbus/core` **0.6.x** compatibility.

## 0.5.0

Version-locked with `@plumbus/core` **0.5.x** via `peerDependencies`.

### Added

- **`jobQueue` on `McpServerConfig`** — when Redis is durable, `kind: 'job'` task dispatch enqueues to the shared jobs queue instead of running in-process only.
- **`createMcpJobCompletionSync`** — worker-side hook to complete MCP task rows when jobs dequeue on a separate worker process.

### Breaking

- **Canonical MCP tool names** — `tools/list` and `tools/call` use `<domain>.<capabilityName>` (e.g. `billing.getRefund`), matching the capability registry and generated manifest. Agents and integrations that called tools by short local `name` must update to canonical names after `plumbus generate`.

### Changed

- **`plumbus mcp serve`** — wires `jobQueue` automatically when `resolveRuntimeQueues` returns `isDurable: true`; without Redis, MCP jobs stay in-process (unchanged from 0.4.x).

### Upgrading

Split deployments (API/MCP + `plumbus worker`) need Redis and `@plumbus/mcp` on the worker when exposing MCP `kind: 'job'` tools. See `docs/mcp/tasks-and-jobs.md` and `docs/upgrading-workers.md`.

## 0.4.1

### Documentation

- README ecosystem table lists `@plumbus/api` (partner external API add-on).

## 0.4.0

`@plumbus/mcp` is **version-locked** to `@plumbus/core` 0.4.x via `peerDependencies` (core lists mcp as an optional peer dependency). Install it explicitly alongside `@plumbus/core` when serving capabilities to AI agents.

### Added

- **`createMcpServer`** — MCP `ListTools` / `CallTool` handlers over `executeCapability()`.
- **`startStdioServer`** — stdio transport with `PLUMBUS_MCP_TOKEN` auth resolution.
- **`startHttpServer`** — Streamable HTTP on `/mcp` plus `GET /mcp/discovery`.
- **`createMcpAuthAdapter`** — maps Bearer tokens and stdio env to `AuthContext` with `provider: 'mcp'`.
- **`registerMcpOnFastify`** — mount MCP on an existing Fastify app.
- Version-locked with `@plumbus/core` 0.4.0; installed transitively via core `dependencies`.
