# @plumbus/mcp — Framework

## Release family 0.8.0 (beta)

This package requires an explicit upgrade from its previous minor line. Current Plumbus peers (core 0.9 beta family, npm dist-tag `plumbus-next`): `@plumbus/core` `>=0.9.0-beta.35 <0.10.0`. Install the matching versions of all Plumbus packages the app uses; do not bypass peer checks with `--force` or `--legacy-peer-deps`. Historical feature floors below describe earlier releases, not compatibility with this new family. Read the core `instructions/stabilization.md` checklist and refresh agent wiring with `plumbus init --patch --agent all` (v21).


## Security release guidance (0.6.0)

Read `node_modules/@plumbus/core/instructions/stabilization.md` before upgrading this family. The earlier security fixes remain required. Run `plumbus init --patch --agent all` after installation for wiring **v21**.

Send explicit credentials on every HTTP transport request, including initialization/listing. The HTTP routes (MCP path, discovery, OAuth metadata) share a Host/Origin guard: by default it refuses only DNS-rebinding traffic (a same-origin browser request for an unknown `Host` over loopback; `localhost`, `*.localhost` and loopback IPs are known) and serves other clients as before, including `Origin: null` (treated like any cross-origin value: refused only when `allowedOrigins` is set without a `'null'` entry). Opt into strictness with `allowedHosts` (`host`, `host:port`, `*.example.com`; enforced for every client), `hostCheck: 'strict'`, or `allowedOrigins` on `registerMcpOnFastify` / `startHttpServer` (or `PLUMBUS_MCP_ALLOWED_HOSTS` / `PLUMBUS_MCP_ALLOWED_ORIGINS` / `PLUMBUS_MCP_HOST_CHECK`); a same-machine reverse proxy that forwards a public `Host` to a browser UI must be listed in `allowedHosts` — never disable the guard by other means. Stateful HTTP sessions are admitted freely below `maxSessions`; at capacity an idle session is evicted — first from principals above the caller's share (`maxSessionsPerPrincipal`, default 32, caps what one principal can push out), else the least-recently-used idle one — and `503` only when none is idle. Tasks created in a stateful session are bound to it in process memory (no migration): released to the user + tenant check when the session ends cleanly or another principal's `initialize` evicts it, hidden for `evictedTaskRetentionMs` (default 24 h; `0` = release at once) after a same-principal eviction; `McpServerConfig.maxLiveTasksPerSession` (default 1,000) caps unfinished tasks per session; `durableTaskSessionBinding: true` with `mcpTaskEntityWithSessionBinding` and one migration makes the binding replica-wide. Batches over 100 JSON-RPC messages get `400`. Pass a durable `idempotencyStore` in production; the default in-memory store is shared by every request of one registration. Keyed calls hand the store the caller and the request's database (core ≥ 0.9.0-beta.27), so `createDatabaseIdempotencyStore()` works over MCP as it does on `/api`. Public discovery remains separate. Invalid headers never fall back to `PLUMBUS_MCP_TOKEN`. Validate input through the capability contract and preserve per-call task ownership/tenant boundaries; do not bypass them in custom handlers.

`@plumbus/mcp` is the **MCP runtime** for Plumbus apps. It serves capabilities marked `exposeAs: ['mcp']` to AI agents over stdio or Streamable HTTP. It is an **optional peer** of `@plumbus/core` (version `0.8.0-beta.9` in the core 0.9 beta family, which declares `@plumbus/mcp` `>=0.8.0-beta.0 <0.9.0`).

**`package.json` peer (framework releases):** `"@plumbus/core": ">=0.9.0-beta.35 <0.10.0"` — copy literally; see `packages/plumbus-core/instructions/peer-dependencies.md`.

## Package boundary

| Concern | Owned by |
|---|---|
| `exposeAs` field on `defineCapability` | `@plumbus/core` |
| `plumbus generate` MCP manifest + skill files | `@plumbus/core` |
| `plumbus mcp serve` / `list-tools` / `mcp generate` CLI commands | `@plumbus/core` |
| `createMcpServer` runtime, request handlers, transports | `@plumbus/mcp` |
| `mcpTaskEntity` + task-store for `kind: 'job'` | `@plumbus/mcp` |
| `createTestMcpServer` / `mockMcpClient` test helpers | `@plumbus/mcp/testing` |
| `createMcpAuthAdapter` | `@plumbus/mcp` |

This split lets apps generate the MCP manifest without installing the runtime, and lets the runtime stay swappable.

## Public exports

```ts
// from '@plumbus/mcp'
createMcpServer(config, options?)          // builds an MCP Server from a CapabilityRegistry
McpServerConfig                            // { registry, db, authAdapter, createDependencies, resolveDependencies?, jobQueue?, beforeToolCall?, onCapabilityError?, onMcpToolCall?, requestTimeoutMs?, maxToolInputElements? }
ResolvedMcpDependencies                    // { dependencies, db, release? } — structurally matches RouteGeneratorConfig.resolveDependencies
McpBeforeToolCallInfo                      // payload passed to beforeToolCall (no tool arguments)
McpToolCallInfo                            // payload passed to onMcpToolCall
CreateMcpServerOptions                     // { name?, version? }

createMcpAuthAdapter({ agents, envToken })  // AuthAdapter that maps Bearer/env tokens to AuthContext
resolveMcpAgentToken(header, agents, env)
parseBearerToken(authorizationHeader)

registerMcpOnFastify(app, config, opts?)   // mount MCP HTTP transport on an existing Fastify app
startHttpServer(opts)                       // standalone Fastify + MCP HTTP server
startStdioServer({ server })                // run an MCP server over stdio
RegisterMcpOnFastifyOptions, StartHttpServerOptions // incl. sessionIdleTimeoutMs (clamped to 2^31−1), maxSessionsPerPrincipal, sessionEvictionMinIdleMs, evictedTaskRetentionMs, allowedHosts, allowedOrigins, hostCheck
DEFAULT_MAX_SESSIONS_PER_PRINCIPAL          // 32 (fair share at capacity)
DEFAULT_EVICTED_TASK_RETENTION_MS           // 24 h (tasks of a same-principal forced eviction stay hidden)
MAX_SESSION_IDLE_TIMEOUT_MS                 // 2^31−1 (larger sessionIdleTimeoutMs is clamped, one warning)
MAX_LIVE_TASKS_PER_SESSION                  // 1,000 (default McpServerConfig.maxLiveTasksPerSession)
readMcpHttpEnv                              // parse PLUMBUS_MCP_ALLOWED_HOSTS / _ALLOWED_ORIGINS / _MAX_SESSIONS_PER_PRINCIPAL / _HOST_CHECK
McpRequestGuardOptions, McpHostCheck        // { allowedHosts?, allowedOrigins?, resourceUrls?, hostCheck?, onWarning? }
createMcpRequestGuard, MCP_REQUEST_GUARD_VERSION // same Host/Origin guard for app routes; feature marker

mcpTaskEntity                               // register in app entity list when exposing kind:'job' via MCP
mcpTaskEntityWithSessionBinding             // instead of mcpTaskEntity, only with durableTaskSessionBinding: true (+ migration)
createMcpJobCompletionSync                  // worker hook: mark MCP task complete after queued job finishes

// from '@plumbus/mcp/testing'
createTestMcpServer({ capabilities, entities?, auth?, beforeToolCall?, onMcpToolCall?, ... })
mockMcpClient()                             // pre-paired client + transport, unconnected
```

## File map (`src/`)

```
src/
├── index.ts                    # public barrel
├── server.ts                   # createMcpServer — registers ListTools/CallTool + 4 task handlers
├── types.ts                    # McpServerConfig, McpBeforeToolCallInfo, McpToolCallInfo
├── auth/
│   ├── mcp-auth-adapter.ts     # createMcpAuthAdapter
│   ├── parse-bearer.ts         # parseBearerToken
│   └── resolve-agent-token.ts  # map-key lookup against mcp.agents
├── transports/
│   ├── http.ts                 # registerMcpOnFastify + startHttpServer + discovery route + session quotas
│   ├── oauth.ts                # protected-resource metadata, scope pre-check, batch bound
│   ├── request-guard.ts        # Host/Origin (DNS-rebinding) guard shared by MCP, discovery + OAuth metadata routes
│   └── stdio.ts                # startStdioServer
├── tasks/
│   ├── mcp-task-entity.ts      # mcpTaskEntity (register in app entity list)
│   ├── task-store.ts           # createTask, markStatus, recordProgress, getByIdScoped
│   └── job-completion.ts       # createMcpJobCompletionSync (queued-worker path)
└── testing/
    ├── create-test-mcp-server.ts
    └── mock-mcp-client.ts
```

## Critical rules

1. **Capability runtime is unchanged.** Every MCP `tools/call` goes through the same `executeCapability` pipeline as HTTP — validation, access policy, audit. The MCP layer is a thin adapter; it never re-implements those.
2. **Per-call `ExecutionContext`.** `resolveDependencies(auth, { bypassTenantScope })` (when set, calling `release` when done) or `createDependencies(auth, { bypassTenantScope })` is called per request; the resulting `ctx` is not reused across concurrent calls. Access checks, `isToolAvailable`, `tools/list`, discovery, and per-caller `server.instructions` all evaluate against the resolved `dependencies.auth`.
3. **`@plumbus/core` has no static imports from `@plumbus/mcp`.** Core loads the package only via guarded `import()` in `mcp-serve-context.ts` and `start-worker-pool.ts`. `plumbus doctor` MCP checks use the filesystem only (`node_modules/@plumbus/mcp/package.json`).
4. **`access.public: true` + `exposeAs: ['mcp']` fails doctor.** Any MCP-exposed capability with `access.public: true` is flagged — not limited to destructive kinds.
5. **`bypassTenantScope` mirrors HTTP.** When `access.tenantScoped === false`, the runtime calls `createDependencies(auth, { bypassTenantScope: true })`. Tenant-scoped capabilities (the default) still enforce tenant isolation.
6. **Background task path is independent.** A task-augmented `tools/call` returns inline with `{ task: { taskId, status: 'working', ... } }`; the actual `executeCapability` runs in a separate background `ExecutionContext` with its own `ctx.signal` (the AbortController) and `ctx.progress`. State persists to the `mcp_task` row.
7. **Audit records that must exist go in `beforeToolCall`, never in `onMcpToolCall`.** `beforeToolCall` is fail-closed: it is awaited after authentication, the access policy, `isToolAvailable` and the input-size check, and before the capability runs (inline) or the task is created (task path); if it throws, the tool does not run and the call is refused (`PlumbusError` keeps its code, anything else becomes `internal`). `onMcpToolCall` is best-effort metrics: it runs after the tool, and its errors are only logged.
8. **Every MCP endpoint and discovery reply is `Cache-Control: no-store`** (refusals included; the SDK's streamed `no-cache` is rewritten to `no-store, no-transform`). An app adds no cache header of its own for these routes.

## Where to look for more

Conceptual reference and the full spec coverage matrix: `docs/mcp/` in the Plumbus monorepo (`overview.md`, `expose-a-capability.md`, `agent-authentication.md`, `transports.md`, `tasks-and-jobs.md`, `skill-files.md`).
