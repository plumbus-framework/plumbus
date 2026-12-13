# MCP Transports

`@plumbus/mcp` provides two transports. Both use the same `createMcpServer()` handlers and `executeCapability()` pipeline.

CLI startup resolves `PLUMBUS_ENV`, then `NODE_ENV`, defaulting to `development`. Outside development, both transports require configured agents or a valid explicit `AUTH_SECRET`; missing credentials and known development placeholder secrets stop startup. Development without credentials is anonymous and never accepts placeholder-signed JWTs. The CLI currently loads environment variables, not project config files; agent maps require application-owned runtime wiring. See [CLI environment and credentials](./agent-authentication.md#cli-environment-and-credentials).

## stdio

**Command:** `plumbus mcp serve` (default when `--http` is omitted) or `plumbus mcp serve --stdio`

- Uses the MCP SDK `StdioServerTransport`.
- Typical for Claude Desktop, Cursor, and local agent runners that spawn a child process.
- **Auth:** with an application-wired agent-map adapter, set `PLUMBUS_MCP_TOKEN` to a configured agent key (see [agent-authentication.md](./agent-authentication.md)). CLI JWT authentication requires the runner to forward an Authorization header in request metadata.

Example Claude Desktop config fragment for an application-owned runner that supplies an agent-map adapter:

```json
{
  "mcpServers": {
    "my-plumbus-app": {
      "command": "node",
      "args": ["dist/mcp-server.js"],
      "env": {
        "PLUMBUS_MCP_TOKEN": "your-agent-token-key"
      }
    }
  }
}
```

Run from the app project root so resource discovery finds `app/capabilities/`.

## Streamable HTTP

Every request to the MCP transport route authenticates before the SDK takes over the connection, including initialization and tool listing. Missing/invalid credentials (or an adapter that throws) return 401. With the `oauth` option the 401 carries a `WWW-Authenticate` challenge and scopes are checked before execution — see [MCP over OAuth](./oauth.md). The separate discovery document retains its documented public default and `requireDiscoveryAuth` opt-in. An anonymous-only development CLI can use stdio; authenticated HTTP requires credentials.

Tool failures use core's safe error formatter: internal errors use a generic message, forbidden responses do not enumerate policy requirements, and metadata is allowlisted. Detailed errors remain available through server-side error hooks.

**Command:** `plumbus mcp serve --http [--port 3001] [--host 0.0.0.0]`

- MCP endpoint: `POST /mcp` (Streamable HTTP transport).
- **Discovery:** `GET /mcp/discovery` returns manifest + auth hints:

```json
{
  "manifest": { "tools": [ /* ... */ ] },
  "auth": {
    "tokenHeader": "Authorization",
    "tokenScheme": "Bearer"
  }
}
```

  With `oauth` configured, `auth` also has `resourceMetadataUrl`. Which tools the manifest lists depends on the caller:

  | Request | Without `oauth` | With `oauth` |
  |---|---|---|
  | Valid Bearer token | Tools that caller may use (access policy + `isToolAvailable`) | Same |
  | No token | Full list (documented legacy behavior). In production (`NODE_ENV=production`) the first such request logs a one-time warning. A later minor line will stop listing tools to anonymous callers. | Only tools an anonymous caller may use |
  | Invalid token | Same as no token | `401` challenge |
  | Adapter throws | `401` | `401` challenge |

  `requireDiscoveryAuth: true` turns every "no token" / "invalid token" row into a `401`.

- **Auth:** `Authorization: Bearer <token>`: a JWT signed with the CLI's explicit `AUTH_SECRET`, or an opaque agent key when the runtime uses `createMcpAuthAdapter`.

Remote agents should fetch discovery first, then call tools with Bearer auth.

## Embedding in `plumbus start`

MCP is **not** mounted by default on `plumbus start` / `createServer`. Use `plumbus mcp serve` or call `registerMcpOnFastify(app, config)` from `onRoutesRegistered` when you want MCP on the same Fastify instance as HTTP.

## Server identity and instructions

`McpServerConfig.server` sets what `initialize` returns on **every** transport — stateless and stateful Streamable HTTP, stdio, and `createTestMcpServer`:

```ts
const config: McpServerConfig = {
  // ...
  server: {
    name: 'acme-billing',            // serverInfo.name (default 'plumbus-mcp')
    version: '2.1.0',                // serverInfo.version (default: @plumbus/mcp version)
    title: 'Acme Billing',           // serverInfo.title
    websiteUrl: 'https://acme.example',
    icons: [{ src: 'https://acme.example/icon.png', mimeType: 'image/png', sizes: ['48x48'] }],
    instructions: (auth) =>
      auth.roles.includes('admin')
        ? 'You may refund and purge. Confirm amounts before refunding.'
        : 'Read-only billing lookups.',
  },
};
```

- The block is validated with Zod when the server is created (`websiteUrl` must be an absolute http(s) URL, strings non-empty, unknown keys refused); an invalid value throws a structured `validation` error, so `registerMcpOnFastify` fails at startup.
- `name`, `version`, `title`, `websiteUrl` and `icons` are the `Implementation` fields of the installed MCP SDK (1.32). Nothing else is sent.
- `instructions` is a string or a function of the caller. The function runs **per session** in stateful HTTP (the session's server is created after authentication), **per request** in stateless HTTP, and once with the **stdio principal** (what the adapter resolves without a header, e.g. `PLUMBUS_MCP_TOKEN`) on stdio. A function that throws or returns a non-string sends no instructions and logs to stderr; `initialize` still succeeds. Returning `undefined` sends none.
- Compatibility: `createMcpServer(config, { name, version })` still works and those options win over `config.server`. `createMcpServer` is synchronous, so it sends only string `instructions`; use `createMcpServerForCaller(config, auth)` (async) to resolve a function, or `startStdioServer({ config })` on stdio.
- `plumbus mcp serve` passes the `mcpServer` export of `app/server.ts` as `server` (same shape):

```ts
// app/server.ts
export const mcpServer = { name: 'acme-billing', title: 'Acme Billing', instructions: 'Billing tools.' };
```

With `@plumbus/mcp` 0.7.0–0.7.1 installed (no `createMcpServerForCaller` export), `plumbus mcp serve --stdio` from core 0.8.8 falls back to `createMcpServer(config, { name, version })` + `startStdioServer({ server })`, as core 0.8.7 did: only `name` and `version` of `mcpServer` are used there. Upgrade to 0.7.2 for the rest.

`plumbus dev` / `plumbus start` do not mount MCP, so they do not read it; when you mount MCP yourself with `registerMcpOnFastify`, pass `server` in the config.

## Per-caller tool lists

`tools/list` is computed for the caller on every request, on both transports. A tool is listed only when:

1. it has `exposeAs: ['mcp']` and is not `kind: 'eventHandler'` (`isMcpEligible` from `@plumbus/core/mcp` — the same check `tools/call` and the generated manifest use, so an unlisted event handler cannot be called either);
2. `evaluateAccess(cap.access, auth).allowed` is true for the caller (anonymous callers: only what an anonymous principal passes, normally `public: true`; tenant-scoped tools need a `tenantId`);
3. `McpServerConfig.isToolAvailable(cap, auth)`, when set, returns `true`.

Renamed tools (`mcp.name`) are listed under their public name with their `title`, and filtered exactly like the rest; `tools/call` accepts the public or the canonical name and runs under the canonical one (see [expose-a-capability.md](./expose-a-capability.md#public-tool-names-mcpname)).

On stdio the caller is whatever the adapter resolves without a header (for example `PLUMBUS_MCP_TOKEN` with `createMcpAuthAdapter`). The server keeps advertising `tools.listChanged: false`: lists are per caller and computed on request, not pushed.

Lists are a convenience, not the security boundary. Every `tools/call` reruns the access policy, so a client that cached an older list cannot use a permission that was revoked since.

A call to a tool the caller cannot see — its access policy denies the caller, or `isToolAvailable` returns `false` — gets **exactly** the result of an unknown tool name: `{ "code": "not_found", "message": "Tool not found" }` with `isError: true`, by public or canonical name, on the inline and the task path. The check runs before the arguments are read, so there are no validation `issues` and no argument-size error that would reveal the tool's input fields or its existence. `maxToolInputElements` is checked after this, so only callers that can see a tool get the oversized-arguments error. (In `@plumbus/mcp` 0.7.1 and earlier, a denied call returned `forbidden` after input validation.) With `oauth` set, the HTTP-level `insufficient_scope` 403 is sent only for tools the caller could call once it holds the missing scopes; a tool hidden by role, tenant or `isToolAvailable` contributes no scopes, so the call gets the same `not_found` (see [oauth.md](./oauth.md#403--insufficient-scope)).

### `isToolAvailable`

```ts
const config: McpServerConfig = {
  // ...
  isToolAvailable: async (cap, auth) => cap.domain !== 'billing' || (await billingProvider.isUp()),
};
```

Optional. Runs after the access policy, may be async, and receives the caller (or an anonymous context with `provider: 'anonymous'`). Returning `false` hides the tool from `tools/list` and the authenticated discovery document, and `tools/call` answers it with the same `not_found` result as an unknown tool, on both the inline and the task (`kind: 'job'`) path. A hook that throws counts as `false` and is logged to stderr. Capabilities have no dependency model; this hook is how an app hides a tool whose backing service is down.

### `idempotencyStore`

```ts
import { createPostgresIdempotencyStore } from '@plumbus/core';

const config: McpServerConfig = {
  // ...
  idempotencyStore: createPostgresIdempotencyStore(db), // same store as registerApiRoutes
};
```

Optional. Holds claims and results for tools whose capability declares an `idempotency` policy (key from `_meta["dev.plumbus/idempotency-key"]` or the injected `idempotencyKey` argument — see [expose-a-capability.md](./expose-a-capability.md#idempotent-tools-safe-retries)). Without it, the server uses one in-memory store per config object, shared by every HTTP session of that server but lost on restart and not shared between instances; in production (`PLUMBUS_ENV`/`NODE_ENV` = `production`) `createMcpServer` warns once when idempotent tools exist and the store is missing or in memory. `plumbus mcp serve` passes the `idempotencyStore` export of `app/server.ts` (a store, or `(db) => store`). Share one durable store with `@plumbus/api` so a key used over HTTP replays over MCP.

## Per-request execution

Each `tools/call` creates a fresh `ExecutionContext` via `createDependencies(auth, { bypassTenantScope })` → `createExecutionContext(deps)`, mirroring HTTP route handlers exactly. The `bypassTenantScope` flag is set per-call from `capability.access?.tenantScoped === false` in the `CallToolRequestSchema` handler — the same rule the HTTP route generator applies. Tenant-scoped capabilities (the default) still enforce tenant isolation.

Tools with an idempotency policy and a key run through `executeIdempotent` (claim → execute → store) instead of `executeCapability` directly; replays never reach the handler.

Client cancellation: the MCP SDK abort signal is assigned to `ctx.signal`. If `config.requestTimeoutMs` is set, a second abort signal is composed in and fires after the timeout.

Input that fails the tool's Zod schema returns an `isError` result with `issues: [{ path, code }]` (paths and Zod codes only — no messages or received values); see [expose-a-capability.md → Invalid input](./expose-a-capability.md#invalid-input).

## Embedding HTTP transport on your own Fastify app

`registerMcpOnFastify(app, config, mcpOptions?)` mounts the Streamable HTTP transport and discovery route on an existing Fastify instance. Useful when you want MCP on the same port as your HTTP API.

```typescript
import { registerMcpOnFastify } from '@plumbus/mcp';

onRoutesRegistered(async (app, routeConfig) => {
  await registerMcpOnFastify(app, {
    registry,
    db: routeConfig.db,
    authAdapter: routeConfig.authAdapter,
    createDependencies: routeConfig.createDependencies,
  }, {
    path: '/mcp',                  // default
    discoveryPath: '/mcp/discovery', // default
    stateless: true,               // default — no session affinity
    requireDiscoveryAuth: false,   // default — discovery is unauthenticated
    // maxRequestBodySize: 1_048_576, // optional — route bodyLimit + SDK transport limit
    // sessionIdleTimeoutMs: 1_800_000, // optional, stateful mode only
  });
});
```

| Option | Default | Notes |
|---|---|---|
| `path` | `'/mcp'` | The Streamable HTTP endpoint. Accepts all HTTP methods (the transport multiplexes). |
| `discoveryPath` | `'/mcp/discovery'` | `GET` returns `{ manifest, auth }`. Agents typically fetch this first. |
| `stateless` | `true` | When `true`, every request is served by a fresh MCP server + transport (the SDK refuses to reuse a stateless transport). Set `false` for sessions: each `initialize` creates its own server + transport under a UUID session id. |
| `requireDiscoveryAuth` | `false` | When `true`, the discovery route requires a valid Bearer token. Turn this on if the tool *list* itself is sensitive (e.g. you don't want third parties enumerating capability descriptions). |
| `maxRequestBodySize` | unset | Bytes. When set, used as the MCP route's Fastify `bodyLimit` (413 above it) and as the SDK transport's `maxRequestBodySize`. When unset, the Fastify instance `bodyLimit` applies (Fastify default 1 MiB). |
| `sessionIdleTimeoutMs` | unset (off) | Stateful mode only. Closes a session after this long with no request or stream open; the client then gets `404 Session not found` and re-initializes. Set it on servers reachable by many clients so abandoned sessions are released. |
| `oauth` | unset (off) | `{ resource, authorizationServers, scopesSupported?, requiredScopes?, resourceDocumentation? }`. Makes the route an OAuth 2.0 protected resource: serves `/.well-known/oauth-protected-resource` (and the path-suffixed form), answers 401 with a `WWW-Authenticate` challenge, refuses missing scopes with `403 insufficient_scope`. Registration fails unless `authAdapter.verifiesAudience` is exactly `resource` (a string, or a one-element array). See [oauth.md](./oauth.md). |

### Sessions (stateful mode)

With `stateless: false`, a session belongs to the user + tenant that sent `initialize`. A request carrying that `mcp-session-id` from any other user or tenant gets `404 Session not found` — it cannot open the session's SSE stream, send on it, or `DELETE` it. `DELETE` (or `app.close()`) closes the session's server and transport. Sessions live in process memory, so multi-instance deployments need session affinity.

Tasks created in a session are visible only from that session — see [Tasks and jobs](./tasks-and-jobs.md#ownership).

### Limits

- **Tool arguments:** `McpServerConfig.maxToolInputElements` (default `100_000`, exported as `DEFAULT_MAX_TOOL_INPUT_ELEMENTS`) caps the combined number of array elements and object members in one `tools/call` `arguments` payload. Larger payloads get JSON-RPC `InvalidParams` before validation or execution. `Infinity` disables the check. Applies to every transport.
- **Request body:** see `maxRequestBodySize` above. Fastify's body limit always applies.

### Per-tool-call observability — `onMcpToolCall`

`McpServerConfig.onMcpToolCall` fires once per `tools/call`, after the underlying `executeCapability` returns (success or error). It fires on both paths:

- The synchronous (inline) `tools/call` path — hook fires immediately before the response.
- The task-augmented path (`kind: 'job'` + `_meta.taskMetadata`) — hook fires in the background `finally`, after the handler resolves and the `mcp_task` row is updated. `durationMs` covers the full handler duration, not the time the original `tools/call` returned.

Errors thrown by the hook are caught and logged to stderr; they never propagate to the MCP client. Use this to wire latency histograms, per-agent counters, etc.

```ts
const config: McpServerConfig = {
  // ... existing fields
  onMcpToolCall: (info) => {
    metrics.histogram('mcp_tool_call_ms', info.durationMs, {
      capability: info.capabilityName,
      domain: info.domain,
      status: info.status,
    });
  },
};
```

Mirrors `onAICostRecorded` semantics — fire-and-forget, same error policy.

`McpToolCallInfo` fields:

| Field | Description |
|-------|-------------|
| `capabilityName` | Tool / capability name |
| `domain` | Capability domain |
| `durationMs` | Wall time for `executeCapability` on this call |
| `status` | `'success'` or `'error'` |
| `errorCode` | Plumbus error code when `status === 'error'` |
| `userId` | Caller `userId` from auth (often the agent service account) |
| `tenantId` | Caller tenant when set |
| `provider` | `ctx.auth.provider` — usually `'mcp'` or `'anonymous'` |

### Capability errors — `onCapabilityError`

`McpServerConfig.onCapabilityError` fires on the **inline** `tools/call` path when `executeCapability` returns a structured failure (`result.success === false`). It does not fire for task-augmented background jobs (use `onMcpToolCall` with `status: 'error'` there). Same fire-and-forget semantics as `onMcpToolCall`.

## Programmatic API

```typescript
import { createMcpServer, startStdioServer, startHttpServer } from '@plumbus/mcp';

const config = { registry, db, authAdapter, createDependencies, server: { name: 'acme' } };

// stdio from config: resolves per-caller instructions for the stdio principal
await startStdioServer({ config });

// stdio from a server you built (string instructions only)
await startStdioServer({ server: createMcpServer(config) });

// HTTP: takes config (creates its own Fastify + a server per request / session)
const { close } = await startHttpServer({ config, port: 3001 });
```

`startStdioServer` accepts either a `Server` you built or the `McpServerConfig` (plus optional `serverOptions`, `stdin`, `stdout`); `startHttpServer` takes the `McpServerConfig` and constructs its own Fastify instance and servers internally. Use `registerMcpOnFastify` when you need to share a Fastify instance with the rest of your app.

In stateful HTTP mode (`stateless: false`), `registerMcpOnFastify` / `startHttpServer` accept:
- `sessionIdleTimeoutMs`: optional idle timeout in ms (closed only when no request/SSE stream is in flight).
- `maxSessions`: maximum concurrent stateful sessions (default `1_000`, `@plumbus/mcp` 0.7.3+). When capacity is reached on `initialize`, the least-recently-used idle session (no active request or SSE stream) is evicted cleanly; HTTP `503` is returned only if all slots have active in-flight requests.

Framework apps should prefer `plumbus mcp serve`; the package API is for advanced embedding.

## Capabilities advertisement (with tasks)

The server now advertises:

```ts
{
  capabilities: {
    tools: { listChanged: false },
    tasks: {
      list: {},
      cancel: {},
      requests: { tools: { call: {} } },
    },
  },
}
```

`tasks.requests.tools.call` is the signal MCP clients use to enable the "this tools/call may carry taskMetadata" UX. Clients that do not understand the tasks capability simply ignore it; the inline `tools/call` path keeps working.
