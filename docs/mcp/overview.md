# MCP Overview

Plumbus capabilities are the contract for business logic. **HTTP** exposes them to browsers and REST clients; **MCP** (Model Context Protocol) exposes selected capabilities to external AI agents as tools.

MCP is **not** a new primitive. It is transport, discovery, and agent authentication on top of the existing `CapabilityContract` and `executeCapability()` pipeline.

## When to use MCP

| Surface | Best for |
|---------|----------|
| HTTP (`plumbus start`) | Humans, web apps, mobile, integrations expecting REST |
| MCP (`plumbus mcp serve`) | Claude Desktop, Cursor, custom agent runners, headless automation |

Use MCP when an agent should call your app with the same validation, access policies, and audit trail as HTTP — without duplicating handlers.

## Opt-in (100% backward compatible)

Capabilities are HTTP-only by default. To expose a tool:

```typescript
defineCapability({
  name: "getRefund",
  kind: "query",
  domain: "billing",
  description: "Fetch refund by id",
  exposeAs: ["mcp"],
  mcp: {
    description: "Look up a refund for billing support agents",
    dangerous: false,
    agentTags: ["billing", "support"],
  },
  // ...input, output, access, effects, handler
});
```

- **`exposeAs: ['mcp']`** is the only opt-in path (no tag-based exposure).
- **`kind: 'job'`** is exposed via MCP Tasks (see [tasks-and-jobs.md](./tasks-and-jobs.md)). **`kind: 'eventHandler'`** cannot be MCP-exposed — event handlers have no caller surface.
- `@plumbus/core` does not install `@plumbus/mcp`; you opt in once per app by installing the runtime (see below).

## Packages

| Package | Role | Install |
|---------|------|---------|
| `@plumbus/core` | Contract fields, `plumbus generate` manifest/skills, CLI `plumbus mcp *` | Always |
| `@plumbus/mcp` | Runtime server (stdio + Streamable HTTP), `createMcpAuthAdapter` | `pnpm add @plumbus/mcp` when you want to serve agents |

`@plumbus/mcp` 0.7.x is an optional peer of core 0.8.x; its required `@plumbus/core` peer is exactly `0.8.x`. In the core 0.9 beta family, `@plumbus/mcp` 0.8 betas are core's optional peer (`>=0.8.0-beta.0 <0.9.0`) and require `@plumbus/core` `>=0.9.0-beta.0 <0.10.0`. `plumbus mcp serve` prints an install hint if the package is missing.

## Two reading paths

- **Conceptual reference** (the files in this folder): overview (here), [expose-a-capability](./expose-a-capability.md), [agent-authentication](./agent-authentication.md), [oauth](./oauth.md), [transports](./transports.md), [tasks-and-jobs](./tasks-and-jobs.md), [skill-files](./skill-files.md).
- **Agent recipes** at [`packages/mcp/instructions/`](../../packages/mcp/instructions/) (ships in the npm tarball at `node_modules/@plumbus/mcp/instructions/`):
  - [`instructions/framework.md`](../../packages/mcp/instructions/framework.md) — package boundary (core vs mcp), public exports, file map, critical rules
  - [`instructions/expose-a-capability.md`](../../packages/mcp/instructions/expose-a-capability.md) — recipe for `exposeAs: ['mcp']` + agent token config
  - [`instructions/tasks.md`](../../packages/mcp/instructions/tasks.md) — `kind: 'job'` via MCP Tasks (`mcpTaskEntity`, `ctx.progress`, cancellation)
  - [`instructions/testing.md`](../../packages/mcp/instructions/testing.md) — `@plumbus/mcp/testing` helpers

The Plumbus-core surface (the `exposeAs` field and `plumbus mcp *` CLI) is also covered in [`node_modules/@plumbus/core/instructions/mcp.md`](../../packages/plumbus-core/instructions/mcp.md).

## Workflow

1. Mark capabilities with `exposeAs: ['mcp']` and configure `access.serviceAccounts` for agents.
2. `plumbus generate` → `.plumbus/generated/mcp-manifest.json` and `skills/<domain>/<name>.md`. (No `@plumbus/mcp` needed for generation.)
3. `pnpm add @plumbus/mcp` once per app — required to start an MCP server.
4. Configure `mcp.agents` in `plumbus.config.ts` (see [agent-authentication.md](./agent-authentication.md)).
5. `plumbus mcp serve --stdio` or `plumbus mcp serve --http --port $PLUMBUS_MCP_PORT`.

`tools/list` returns, with **canonical** names (`<domain>.<capabilityName>`) unless a capability sets a public `mcp.name`, the MCP-exposed tools **the caller may use**: those its access policy allows and that the optional `isToolAvailable` hook keeps. Each caller gets its own list; **every `tools/call` is rechecked** regardless of what was listed. See [transports → per-caller tool lists](./transports.md#per-caller-tool-lists), [expose-a-capability](./expose-a-capability.md#tool-identity) and [upgrading capability names](../upgrading-capability-names.md).

Agents retry. Give `action` / `job` capabilities an `idempotency` policy and a retried `tools/call` with the same key returns the first call's result instead of running again — see [expose-a-capability → idempotent tools](./expose-a-capability.md#idempotent-tools-safe-retries) and [Idempotency](../core-concepts/idempotency.md).

The server identifies itself in `initialize` with `McpServerConfig.server` (name, version, title, websiteUrl, icons) on every transport, and can send `instructions` — a string, or a function resolved per caller. See [transports → server identity](./transports.md#server-identity-and-instructions).

For remote agents, the HTTP transport can act as an OAuth 2.0 protected resource (MCP authorization spec 2025-11-25): see [oauth.md](./oauth.md).

## Related docs

- [Expose a capability](./expose-a-capability.md)
- [Agent authentication](./agent-authentication.md)
- [MCP over OAuth](./oauth.md)
- [Transports](./transports.md)
- [Skill files](./skill-files.md)
- [Tasks and jobs](./tasks-and-jobs.md)

---

## MCP spec coverage

Plumbus implements a subset of the MCP spec. The matrix documents what is supported and what is deferred. Items marked deferred can be added incrementally without breaking changes.

| Spec feature | Status | Notes |
|---|---|---|
| Tools — `tools/list` | Supported | `query` / `action` / `job` capabilities with `exposeAs: ['mcp']`, filtered per caller by access policy and `isToolAvailable`. |
| Authorization — OAuth protected resource (HTTP) | Supported (opt-in) | RFC 9728 metadata, `WWW-Authenticate` challenges, `403 insufficient_scope`, mandatory audience check. Plumbus does not issue tokens. See [oauth.md](./oauth.md). |
| Tools — `tools/call` | Supported | Runs through the standard `executeCapability` pipeline; keyed calls to idempotent tools go through `executeIdempotent` (key in `_meta["dev.plumbus/idempotency-key"]` or the injected `idempotencyKey` argument). |
| Pre-execution audit — `beforeToolCall` | Supported | Optional fail-closed `McpServerConfig` hook awaited before each `tools/call` executes (inline and task paths); a throw refuses the call. See [transports.md → beforeToolCall](./transports.md#fail-closed-pre-execution-hook--beforetoolcall). |
| Observability — `onMcpToolCall` | Supported | Optional `McpServerConfig` hook after each `tools/call` (inline and task paths). See [transports.md → Per-tool-call observability](./transports.md#per-tool-call-observability--onmcptoolcall). |
| Tasks — `tools/call` with task metadata | Supported | No separate `tasks/call` RPC — same `tools/call` with `_meta.taskMetadata` ({} is enough). `kind: 'job'` capabilities return a task instead of an inline result. |
| Tasks — `tasks/get` / `tasks/result` / `tasks/cancel` / `tasks/list` | Supported | Persisted in the `mcp_task` entity. |
| `notifications/progress` | Supported (in-process path) | Emitted when a job handler calls `ctx.progress.report(...)` on the **in-process** task path. On the queued-worker path (`jobQueue`/Redis + `plumbus worker`), `ctx.progress` is undefined and no progress notifications are emitted — clients poll `tasks/get`. |
| `notifications/tasks/status` | Supported (in-process path) | Emitted on task state transitions for in-process tasks. **Not emitted** for queued-worker jobs — poll `tasks/get` instead. |
| Resources — `resources/list` / `resources/read` | Deferred | Plumbus entities and translations would map here. |
| Prompts — `prompts/list` / `prompts/get` | Not planned | `definePrompt` prompts are not exposed as MCP prompts: they hold system instructions and have no access policy, so exposing them would leak those instructions, and MCP prompts are user-selected templates, which is a different purpose. |
| Server identity / `instructions` in `initialize` | Supported | `McpServerConfig.server`; per-caller `instructions` functions. See [transports.md](./transports.md#server-identity-and-instructions). |
| Tool `title` / annotations | Supported | `mcp.title`; `mcp.annotations` merged over the derived `readOnlyHint` / `destructiveHint`. |
| Sampling — `sampling/createMessage` | Deferred | Server→client LLM access. |
| Elicitation — `elicitation/request` | Deferred | Server-requested user input mid-tool-call. |
| Completions — `completion/complete` | Deferred | Argument autocompletion for tool inputs. |
| Roots — `roots/list` | Deferred | Filesystem roots from the client. |
| Logging — `logging/setLevel` / `notifications/message` | Deferred | Server logging to the client. |
| List-changed notifications | Deferred | Server-pushed catalog change events. `listChanged: false`; lists are computed per caller on each request. |

End-to-end: [tasks-and-jobs.md](./tasks-and-jobs.md).
