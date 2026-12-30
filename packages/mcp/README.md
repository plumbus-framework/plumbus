# @plumbus/mcp

Release **0.8.0-beta.1** belongs to the core 0.9 beta family (npm dist-tag `plumbus-next`; npm `latest` stays on the 0.8 stabilization family). See the [changelog](./CHANGELOG.md), the [0.9 beta upgrade notes](../../docs/upgrading-core-0.9.md), and the [stabilization upgrade guide](../../docs/upgrading-stabilization.md) before updating an existing app.

> **Serve your existing [Plumbus](https://github.com/plumbus-framework/plumbus) capabilities to AI agents over MCP.** Mark a capability with `exposeAs: ['mcp']`, configure agent tokens, and it becomes a callable tool for Claude Desktop, Cursor, custom agent runners — with the **same validation, access policies, and audit pipeline** as your HTTP routes.

[![npm](https://img.shields.io/npm/v/@plumbus/mcp.svg)](https://www.npmjs.com/package/@plumbus/mcp)
[![license](https://img.shields.io/npm/l/@plumbus/mcp.svg)](./LICENSE)
[![peer: @plumbus/core >=0.9.0-beta.35 <0.10.0](https://img.shields.io/badge/peer-%40plumbus%2Fcore%20%3E%3D0.9.0--beta.35%20%3C0.10.0-blue)](https://www.npmjs.com/package/@plumbus/core)
[![MCP spec: tools + tasks](https://img.shields.io/badge/MCP-tools%20%2B%20tasks-7c5cff)](https://modelcontextprotocol.io)

## What is this?

[Plumbus](https://github.com/plumbus-framework/plumbus) is an **AI-native, contract-driven TypeScript application framework**. You declare your app's primitives — capabilities (queries/actions/jobs/event handlers), entities, events, flows, prompts, translations — through `define*()` functions. The framework gives you HTTP routes, Zod validation, deny-by-default security, audit, governance, and AI integration out of the box.

`@plumbus/mcp` is the **MCP (Model Context Protocol) runtime** for that framework. Mark a capability with `exposeAs: ['mcp']`, configure an agent token, and the same handler that backs your `POST /api/billing/get-refund` HTTP route is now a callable MCP tool for Claude Desktop, Cursor, or any MCP client — without writing duplicate code, duplicate auth, or duplicate audit.

If you're not using Plumbus, this package can't be used in isolation. The MCP runtime composes on the framework's `executeCapability` pipeline; it doesn't re-implement tool dispatch from scratch.

## Why?

If you've ever exposed handlers over MCP, you've probably written something like:

- A second auth layer for agent tokens
- A second validation layer for tool inputs
- A second audit hook so you can see what agents did
- A bespoke task model for long-running operations
- A bespoke notification system for progress

Plumbus already has all of that for HTTP. This package routes it through MCP. **One handler, two protocols, one audit log.**

## What you get

| Surface | What it does |
|---|---|
| **`tools/list`, `tools/call`** | Every capability with `exposeAs: ['mcp']` (kinds `query`, `action`, `job`) becomes an MCP tool. Each caller lists only the tools its access policy allows (plus the optional `isToolAvailable` hook); every call is rechecked. Inputs are Zod-validated; access policy enforced; audit recorded. |
| **Tasks** (`tasks/get`, `tasks/result`, `tasks/cancel`, `tasks/list`) | `kind: 'job'` capabilities run as long-running MCP tasks. Clients opt in by sending `_meta.taskMetadata` on `tools/call`. State persists in `mcp_task` (a Plumbus entity). |
| **Progress notifications** | Job handlers call `ctx.progress?.report(...)` → server emits `notifications/progress`. Task state transitions emit `notifications/tasks/status`. |
| **Authentication** | `createMcpAuthAdapter` maps `mcp.agents` bearer tokens → `AuthContext` with `provider: 'mcp'`. Tenant scoping mirrors the HTTP `bypassTenantScope` rule. |
| **OAuth protected resource** (HTTP, opt-in) | `oauth: { resource, authorizationServers, ... }` serves RFC 9728 metadata, answers 401 with a `WWW-Authenticate` challenge, returns `403 insufficient_scope` for missing scopes, and requires an audience-checking adapter. Your identity provider issues the tokens. |
| **Transports** | stdio (Claude Desktop, Cursor) and Streamable HTTP. Discovery route at `GET /mcp/discovery` returns the manifest + auth scheme. |
| **Safe retries** | Tools whose capability declares `idempotency: { mode }` take a key from `_meta["dev.plumbus/idempotency-key"]` or an injected `idempotencyKey` argument; a retry with the same key returns the stored result (via core `executeIdempotent`). `McpServerConfig.idempotencyStore` (share a durable one with `@plumbus/api`). |
| **Pre-execution audit** | `McpServerConfig.beforeToolCall` is awaited before each `tools/call` executes (inline and task paths, after auth/access/availability/size checks, inside the dependency lease). It is fail-closed: a throw refuses the call and the tool never runs. Use it for audit records that must exist. |
| **Observability** | `McpServerConfig.onMcpToolCall` fires per-tool-call (inline + task paths) with `{ capabilityName, durationMs, status, errorCode?, userId?, tenantId?, provider }`. Wire to Datadog, Prometheus, OTel, etc. |
| **Test helpers** (`@plumbus/mcp/testing`) | `createTestMcpServer` + `mockMcpClient` — pre-connected client/server over `InMemoryTransport` for vitest integration tests. |
| **Doctor checks** | `plumbus doctor` validates `mcp.agents` configuration, fails on `access.public: true` + `exposeAs: ['mcp']`, warns on stale generated skill files. |

## Status

MCP 0.8.0-beta.10 (core 0.9 beta family, npm dist-tag `plumbus-next`; npm `latest` is `0.7.x` in the core 0.8 stabilization family) is an optional peer of core and requires the core peer `>=0.9.0-beta.35 <0.10.0`. Implements the MCP transport layer, auth model (including the HTTP transport as an OAuth protected resource), per-caller tool lists, tasks, and the per-tool-call observability hook. An OAuth authorization server, resources, prompts, sampling, elicitation, completions, roots, and logging are out of scope — see [MCP spec coverage](#mcp-spec-coverage).

## Install

```bash
pnpm add @plumbus/mcp@plumbus-next
```

`@plumbus/core` works without `@plumbus/mcp` — `plumbus generate` still produces the MCP manifest and skill files. Install this package only when you want to actually **serve** capabilities to agents. `plumbus mcp serve` prints an install hint if the runtime is missing.

## Quick start

### 1. Mark a capability for MCP

```typescript
import { defineCapability } from '@plumbus/core';
import { z } from '@plumbus/core/zod';

export const getRefund = defineCapability({
  name: 'getRefund',
  kind: 'query',
  domain: 'billing',
  description: 'Fetch a refund by id',

  exposeAs: ['mcp'],
  mcp: { description: 'Look up a refund for billing support agents' },

  input: z.object({ id: z.string() }),
  output: z.object({ id: z.string(), amount: z.number() }),
  access: { serviceAccounts: ['billing-agent'], tenantScoped: true },
  effects: { data: ['Refund'], events: [], external: [], ai: false },
  handler: async (ctx, { id }) => ctx.data.Refund.byId(id),
});
```

### 2. Configure agent tokens

```typescript
// plumbus.config.ts
export default {
  mcp: {
    agents: {
      'sk-billing-agent-7c2f9': {       // map key IS the bearer token verbatim
        serviceAccountId: 'billing-agent',
        scopes: ['billing:read'],
        tenantId: 'tenant-1',           // optional
      },
    },
  },
};
```

There is no separate "secret" field — the map key **is** the token. Pick a high-entropy string.

### 3. (For long-running jobs only) Register `mcpTaskEntity`

```ts
import { mcpTaskEntity } from '@plumbus/mcp';
export const entities = [/* your entities */, mcpTaskEntity];
```

Then `plumbus migrate generate && plumbus migrate apply`.

### 4. Serve

```bash
plumbus mcp serve --stdio                # Claude Desktop, Cursor, local agents
plumbus mcp serve --http --port $PLUMBUS_MCP_PORT   # remote agents via Streamable HTTP
plumbus mcp list-tools                   # debug: list exposed tools
```

For embedding in an existing Fastify app:

```ts
import { registerMcpOnFastify } from '@plumbus/mcp';
import { onRoutesRegistered } from '@plumbus/core';

onRoutesRegistered(async (app, routeConfig) => {
  await registerMcpOnFastify(app, {
    registry,
    db: routeConfig.db,
    authAdapter: routeConfig.authAdapter,
    createDependencies: routeConfig.createDependencies,
  });
});
```

## How requests flow

```
client tools/call
       │
       ▼
 authAdapter.authenticate(token)            ← map-key lookup against mcp.agents
       │
       ▼
 createDependencies(auth, { bypassTenantScope })
       │
       ▼
 executeCapability(cap, ctx, args)          ← full Plumbus pipeline:
       │                                       Zod validation → access policy
       │                                       → handler → audit → output validation
       ▼
 CapabilityResult
       │
       ├─→ inline tools/call               → CallToolResult (text content)
       └─→ task-augmented (kind:'job' + _meta.taskMetadata)
              │
              ▼
         CreateTaskResult                   ← clients poll tasks/get / tasks/result
                                              ← server emits notifications/{progress, tasks/status}
```

This package doesn't re-implement validation, access policy, or audit — they all run inside `executeCapability`, identical to the HTTP path.

## Public API

| Export | Purpose |
|---|---|
| `createMcpServer(config, options?)` | Build an MCP `Server` from a `CapabilityRegistry`. Registers `tools/list`, `tools/call`, and 4 `tasks/*` handlers. `options.name` / `version` win over `config.server`; synchronous, so only string `instructions` are sent. |
| `createMcpServerForCaller(config, auth, options?)` | Async: resolves a per-caller `config.server.instructions` function for `auth` (a throwing hook sends none), then builds the server. Used by the HTTP and stdio transports. |
| `McpServerConfig`, `McpToolCallInfo` | Server config + observability payload shapes. `McpServerConfig.isToolAvailable?: (cap, auth) => boolean \| Promise<boolean>` hides a tool from that caller's `tools/list` and answers its `tools/call` as `not_found`. `McpServerConfig.idempotencyStore?: IdempotencyStore` holds idempotent tool results (default: in-memory per config). `McpServerConfig.server?: McpServerIdentity` sets `{ name, version, title, websiteUrl, icons, instructions }` for `initialize` on every transport; `instructions` may be `(auth) => string \| undefined`. |
| `startStdioServer({ server } \| { config, serverOptions? })` | Run an MCP server on stdio. With `config`, per-caller instructions resolve for the stdio principal (`PLUMBUS_MCP_TOKEN`). Optional `stdin` / `stdout` streams. |
| `startHttpServer({ config, port, host })` | Standalone Fastify + Streamable HTTP MCP server. |
| `registerMcpOnFastify(app, config, mcpOptions?)` | Mount on existing Fastify (`path`, `discoveryPath`, `stateless`, `requireDiscoveryAuth`, `filterAnonymousDiscovery`, `maxRequestBodySize`, `sessionIdleTimeoutMs` — default 30 min idle expiry for stateful sessions, `0` / `false` disables, `maxSessions`, `maxSessionsPerPrincipal`, `sessionEvictionMinIdleMs`, `evictedTaskRetentionMs`, `allowedHosts`, `allowedOrigins`, `hostCheck`, `oauth`; unset host/origin/quota options fall back to `PLUMBUS_MCP_*` variables). Stateless mode serves each request with a fresh server + transport; stateful mode keeps one per session, bound to the user + tenant that initialized it (0.7.1+). |
| `McpOAuthOptions` | Type of the `oauth` option: `{ resource, authorizationServers, scopesSupported?, requiredScopes?, resourceDocumentation? }`. See [`docs/mcp/oauth.md`](../../docs/mcp/oauth.md). |
| `createMcpAuthAdapter({ agents, envToken? })` | `AuthAdapter` mapping bearer tokens → `AuthContext` with `provider: 'mcp'`. |
| `resolveMcpAgentToken(header, agents, envToken)` | Direct token-resolution helper. |
| `parseBearerToken(header)` | Extract the bearer value from an `Authorization` header. |
| `mcpTaskEntity` | Entity for MCP task storage — register in the app entity list when exposing `kind: 'job'` via MCP. |
| `createTestMcpServer`, `mockMcpClient` (from `@plumbus/mcp/testing`) | Test helpers — pre-connected client + server over `InMemoryTransport`. |

## Observability

```ts
const config: McpServerConfig = {
  // ... existing fields
  onMcpToolCall: (info) => {
    metrics.histogram('mcp_tool_call_ms', info.durationMs, {
      capability: info.capabilityName,
      domain: info.domain,
      status: info.status,             // 'success' | 'error'
    });
  },
};
```

Fires on both the inline `tools/call` and the background task path, and for calls refused by `beforeToolCall`. Best-effort — hook errors are logged to stderr and never propagate to the client, so a write that fails here is lost after the tool already ran. Mirrors `onAICostRecorded` from `@plumbus/core`. For audit records that must exist, use the fail-closed `beforeToolCall` (see [`transports.md`](../../docs/mcp/transports.md#fail-closed-pre-execution-hook--beforetoolcall)).

## Key gotchas

- **`mcp.agents` map key IS the bearer token.** Verbatim. No separate "secret" field. Pick a high-entropy string and treat it like an API key.
- **Empty `mcp.agents` triggers an anonymous fallback.** `plumbus mcp serve` falls back to the JWT adapter, and unauthenticated calls resolve to an anonymous `AuthContext` — only `access.public: true` capabilities execute. `plumbus doctor` warns on this combination.
- **`access.public: true` + `exposeAs: ['mcp']` on a destructive capability** is a security footgun. `plumbus doctor` fails on the combo. Never ship this.
- **Apps that expose `kind: 'job'` MUST register `mcpTaskEntity`.** Otherwise `tasks/*` requests throw `McpTask entity not registered`.
- **`kind: 'eventHandler'` cannot be MCP-exposed.** Rejected at `defineCapability()` time — event handlers have no caller surface. A hand-built contract that slips into the registry is neither listed nor callable.
- **Tool lists are per caller.** `tools/list` and the authenticated discovery document show only the tools the caller may use. Without `oauth`, a discovery request **without** a token still gets the full list (logged once in production); set `filterAnonymousDiscovery: true` (only the tools an anonymous caller may invoke), `requireDiscoveryAuth: true`, or configure `oauth` to stop that. Listening on a non-loopback address with the full anonymous list logs one startup warning.
- **`oauth` needs an audience-checking adapter.** `createJwtAdapter` / `createOidcAdapter` with `audience` equal to `oauth.resource`, or a custom adapter declaring `verifiesAudience` as exactly that URL. An adapter that also accepts other audiences is refused. `createMcpAuthAdapter` cannot be combined with `oauth`.
- **Idempotent tools reserve `idempotencyKey`.** The server injects an optional `idempotencyKey` argument into tools with an idempotency policy and strips it before validation; `createMcpServer` throws `IdempotencyConfigError` if such a tool's input already has that field. In production it warns once when idempotent tools use the in-memory store — set `idempotencyStore: createPostgresIdempotencyStore(db)`. On the task path of `kind: 'job'` tools a retry with the same key gets the first task back instead of a new one. See [`docs/core-concepts/idempotency.md`](../../docs/core-concepts/idempotency.md).
- **Public tool names keep the canonical name everywhere else.** `mcp.name` (e.g. `get_refund` for `billing.getRefund`) is what `tools/list`, discovery, the manifest and skill files show; `tools/call` also accepts the canonical name. Audit, `onMcpToolCall`, `onCapabilityError`, tasks and idempotency keys use the canonical name. A name used by two tools fails server creation with `McpToolNameConflictError`.
- **Invalid input lists fields, not values.** A `tools/call` that fails the input schema returns `isError` with `issues: [{ path, code }]` (Zod path + code only).
- **DNS-rebinding guard, compatible by default.** The MCP path, discovery and OAuth metadata routes refuse a same-origin browser request for an unknown `Host` over loopback (`*.localhost` names count as loopback); non-browser and cross-origin clients, including `Origin: null`, are served as before (`allowedOrigins` can refuse them; list `'null'` to keep allowing opaque origins). Opt into strictness with `allowedHosts` (`host`, `host:port`, `*.example.com`), `hostCheck: 'strict'` or `allowedOrigins`, or the `PLUMBUS_MCP_*` variables. A same-machine reverse proxy forwarding a public `Host` to a browser UI must list it in `allowedHosts`. See [`transports.md`](../../docs/mcp/transports.md#host-and-origin-validation-dns-rebinding).
- **Stateful sessions: fair eviction at capacity.** Below `maxSessions` every `initialize` is admitted. At capacity an idle session is evicted: a caller at `maxSessionsPerPrincipal` (default 32) only evicts its own; otherwise the heaviest principal's, if it holds strictly more than the caller will; else the least-recently-used idle session (as in 0.7.3). `503` only when no session is idle. Anonymous sessions are not pooled. `sessionIdleTimeoutMs` stays off by default.
- **Tasks stay bound to their session (no migration).** The binding is in process memory; a clean session end (`DELETE`, idle timeout, shutdown) releases tasks to the user + tenant check, an eviction caused by another principal releases them too, and an eviction caused by the same user + tenant keeps them hidden for `evictedTaskRetentionMs` (default 24 h, `0` = release). `McpServerConfig.maxLiveTasksPerSession` (default 1,000) caps unfinished tasks per session. Opt into a durable, replica-wide binding with `durableTaskSessionBinding: true` + `mcpTaskEntityWithSessionBinding` + one migration. See [`tasks-and-jobs.md`](../../docs/mcp/tasks-and-jobs.md#ownership).
- **`onMcpToolCall` on the task path** fires from a `finally` block after the background handler resolves; `durationMs` reflects total handler time, not the `tools/call` response time.

## MCP spec coverage

| Feature | Status | Notes |
|---|---|---|
| Tools — `tools/list`, `tools/call` | Supported | `query`, `action`, `job` kinds. |
| Tasks — `tasks/get`, `tasks/result`, `tasks/cancel`, `tasks/list` | Supported | For `kind: 'job'` capabilities; persisted in `mcp_task`. |
| `notifications/progress`, `notifications/tasks/status` | Supported | Progress requires `_meta.progressToken` from the client. |
| Pre-execution audit — `beforeToolCall` hook | Supported | Fail-closed; both inline and task paths. |
| Observability — `onMcpToolCall` hook | Supported | Both inline and task paths. |
| Per-caller `tools/list` | Supported | Access policy + optional `isToolAvailable`; calls always rechecked. |
| Idempotent `tools/call` (safe retries) | Supported | `_meta["dev.plumbus/idempotency-key"]` or injected `idempotencyKey` argument. Inline calls replay the stored result; task calls return the first task. |
| OAuth protected resource (HTTP) | Supported (opt-in) | RFC 9728 metadata, `WWW-Authenticate` challenges, `insufficient_scope`. |
| Server identity + per-caller `instructions` | Supported | `McpServerConfig.server` on HTTP (stateless + stateful), stdio and `createTestMcpServer`. |
| Tool `title`, annotations, public names | Supported | `mcp.title`, `mcp.annotations` (merged over derived hints), `mcp.name`. |
| Resources, Sampling, Elicitation, Completions, Roots, Logging | Deferred | Tracked for v0.3+. |
| Prompts | Not planned | `definePrompt` holds system instructions with no access policy; MCP prompts are user-picked templates. |
| OAuth authorization server | Not planned | Your identity provider issues tokens; Plumbus validates them. |

Full matrix and rationale: [`docs/mcp/overview.md`](../../docs/mcp/overview.md#mcp-spec-coverage).

## Documentation

- **Concepts and reference** (in the monorepo): [`docs/mcp/`](../../docs/mcp/)
  - [`overview.md`](../../docs/mcp/overview.md) — spec coverage matrix, packages, workflow
  - [`expose-a-capability.md`](../../docs/mcp/expose-a-capability.md) — opt-in, annotations, governance
  - [`agent-authentication.md`](../../docs/mcp/agent-authentication.md) — token resolution, anonymous fallback, task ownership
  - [`oauth.md`](../../docs/mcp/oauth.md) — the HTTP transport as an OAuth protected resource
  - [`transports.md`](../../docs/mcp/transports.md) — stdio + HTTP, `registerMcpOnFastify`, `beforeToolCall`, `onMcpToolCall`
  - [`tasks-and-jobs.md`](../../docs/mcp/tasks-and-jobs.md) — `kind: 'job'` over MCP Tasks (sequence diagram, wiring, cancellation)
  - [`skill-files.md`](../../docs/mcp/skill-files.md) — generated `.plumbus/generated/skills/` artifacts
- **Agent recipes** (ship in this package, readable from `node_modules/@plumbus/mcp/instructions/`):
  - [`instructions/framework.md`](./instructions/framework.md) — package boundary, public exports, critical rules
  - [`instructions/expose-a-capability.md`](./instructions/expose-a-capability.md) — full recipe with agent token config
  - [`instructions/tasks.md`](./instructions/tasks.md) — `kind: 'job'`, `ctx.progress`, cancellation
  - [`instructions/testing.md`](./instructions/testing.md) — `@plumbus/mcp/testing`

## The Plumbus ecosystem

`@plumbus/mcp` is one package in the Plumbus framework. For the full list of packages and when to use each, see the [Plumbus monorepo README](https://github.com/plumbus-framework/plumbus#packages).

## Links

- **Plumbus framework** — [github.com/plumbus-framework/plumbus](https://github.com/plumbus-framework/plumbus)
- **Full documentation** — [docs/](../../docs/) in the monorepo
- **Top-level README** — [`../../README.md`](../../README.md)
- **MCP specification** — [modelcontextprotocol.io](https://modelcontextprotocol.io)
- **Issues** — [github.com/plumbus-framework/plumbus/issues](https://github.com/plumbus-framework/plumbus/issues)

## License

MIT
