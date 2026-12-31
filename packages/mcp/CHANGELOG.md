# @plumbus/mcp changelog

## Unreleased

- Servers with a job queue omit `tasks.cancel`. Cancelling a task running elsewhere returns `task.cancel_unsupported`.
- Before enabling tenantless tasks, migrate existing `mcp_task.tenant_id` columns to allow null values.

## 0.7.6 — 2026-12-30

### Performance & Reliability

- **Composite indexes on `McpTask` entities.** `mcpTaskEntity` now defines `['userId', 'status']` and `mcpTaskEntityWithSessionBinding` defines `['userId', 'status']` and `['userId', 'sessionBinding']`. Existing deployments continue working without migrating, and running `plumbus migrate generate` + `plumbus migrate apply` activates the new indexes (on large tables, consider `CREATE INDEX CONCURRENTLY` because plain `CREATE INDEX` blocks concurrent writes while building).
- **Bounded-concurrency session binding cleanup & parallel task queries.** `clearSessionBinding` clears durable bindings with a process-wide cap of 4 concurrent updates (avoiding PostgreSQL pool starvation when multiple sessions close together), `findLiveTaskIds` batches chunk lookups with bounded concurrency (8), durable `tasks/list` fetches session and unbound pages in parallel, and `tasks/cancel` reuses the row returned by `markStatus`.
- **Single-pass stateful session eviction.** Capacity eviction at `maxSessions` now selects a victim in one pass over active sessions (`O(S + P)`) while preserving exact LRU and per-principal fairness order.
- **Dropped-connection cleanup on `initialize` and SSE streams.** Already-closed sockets bail out before `admitSession` (preventing a disconnected client from evicting a live idle session), and mid-handshake or mid-stream disconnects always release pending reservations and `inFlight` tracking.
- **Concurrent OAuth batch scope checks.** `missingScopeRequirement` now evaluates `isToolAvailable` concurrently across distinct tools in a JSON-RPC batch (up to `MCP_MAX_BATCH_SIZE`, 100 calls at once) while preserving deterministic scope ordering.
- **Registry snapshot caching.** Standard immutable `CapabilityRegistry` instances cache canonical/alias tool lookup indexes, static unique-name and idempotency-field checks, and lazy per-tool JSON Schema definitions (built only after access and `isToolAvailable` filtering, deep-cloned per response, and automatically invalidated when capabilities are added). Transactional idempotency store compatibility is always rechecked live, and custom/subclassed or mutable registries fall back directly to live lookups.
- **O(1) task session-binding eviction and terminal release.** Track force-evicted bindings and per-session terminal/collected bindings in dedicated insertion-ordered indexes instead of scanning all bindings at capacity or during periodic expiry sweeps.
- **Guard `liveAmong` reconciliation against stale binding races.** Capture each unknown binding's object identity before awaiting `liveAmong` in `reserveTaskBinding` so a stale result cannot mark a newly re-reserved binding for the same `taskId` as terminal.
- **Clarify release-order semantics.** Evicted task bindings past `MAX_RETAINED_EVICTED_BINDINGS` are released earliest-evicted first; at `maxLiveTasksPerSession`, collected (delivered) terminal bindings are released in collection order first, followed by other finished bindings in terminal transition order (the order the server learned they finished).

## 0.7.5 — 2026-12-28

Needs `@plumbus/core` 0.8.12 (peer `">=0.8.12 <0.9.0"`).

- **`structuredOutput: true`** publishes each tool's `outputSchema` and returns results as `structuredContent` next to the text. Off by default.
- **Input limits** (`minimum`, `maximum`, …) are published as JSON Schema keywords.
- **Results of idempotent tools are stored with the business writes** when the store supports it. For capabilities with `idempotency.commit: 'transactional'` the server refuses to start with an in-memory store, and refuses a call whose `_meta` key and `idempotencyKey` argument differ.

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

- **Security release.** See [the 0.8.5 security upgrade notes](../../docs/upgrading-0.8.5-security.md) for every opt-in and warning.
- `@modelcontextprotocol/sdk` ^1.32.2 (memory exhaustion, unbounded bodies/batches, task/session advisories, and the vulnerable `proxy-addr`/`hono`/`express` transitive tree), `fastify` ^5.12.8.
- **Fix, stateless Streamable HTTP:** each request is now served by a fresh MCP server and transport. SDK 1.32 refuses to reuse a stateless transport, so the second request on the old shared one failed.
- **Stateful Streamable HTTP (`stateless: false`):** one server and transport per session, bound to the user and tenant that sent `initialize`. A request for that session from any other user or tenant gets `404 Session not found`, and can't read its SSE stream, send on it or DELETE it. Sessions are cleaned up on DELETE, close and `app.close()`. New opt-in `sessionIdleTimeoutMs` closes idle sessions.
- **Tasks:** a task created in a stateful HTTP session is visible to `tasks/get`, `tasks/result`, `tasks/cancel` and `tasks/list` only from that session while it is open. The binding is kept in memory, so there is no `McpTask` schema change or migration. Tasks without a session keep the user + tenant check.
- **Limits (GHSA-46jr-4wx8-v453):** new `McpServerConfig.maxToolInputElements` (default 100 000; `Infinity` disables) refuses oversized `tools/call` arguments with `InvalidParams` before validation. New `maxRequestBodySize` on `registerMcpOnFastify` / `startHttpServer` sets the MCP route body limit and the SDK transport limit; the Fastify body limit still applies.

## 0.7.0 — Stabilization compatibility family

- Upgrade the framework test toolchain to **Vitest 5.0.4** and require Node 22.12+ on the 22.x line, Node 24.x, or Node 26+.

Requires the coordinated core 0.8 family. Follow the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) and the installed `node_modules/@plumbus/core/instructions/stabilization.md`; update installed Plumbus packages together.

- Update Plumbus peers to `@plumbus/core` `0.8.x`. This minor line makes the compatibility change an explicit upgrade.
- Refresh package instructions and compatibility guidance for core 0.8 and agent wiring v21. Runtime APIs in this add-on are unchanged.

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
