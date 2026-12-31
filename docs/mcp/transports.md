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

**Command:** `plumbus mcp serve --http --port $PLUMBUS_MCP_PORT [--host 0.0.0.0]`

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
  | No token | Full list (documented legacy behavior). In production (`NODE_ENV=production`) the first such request logs a one-time warning. With `filterAnonymousDiscovery: true`, only tools an anonymous caller may use. A later minor line will stop listing tools to anonymous callers. | Only tools an anonymous caller may use |
  | Invalid token | Same as no token | `401` challenge |
  | Adapter throws | `401` | `401` challenge |

  `requireDiscoveryAuth: true` turns every "no token" / "invalid token" row into a `401`.

  When the full list would be served to callers without a token (no `oauth`, `requireDiscoveryAuth` and `filterAnonymousDiscovery` off) and the server starts listening on an address other than loopback (for example `startHttpServer`'s default host `0.0.0.0`), one startup warning names `filterAnonymousDiscovery`. The default host is unchanged.

- **Auth:** `Authorization: Bearer <token>`: a JWT signed with the CLI's explicit `AUTH_SECRET`, or an opaque agent key when the runtime uses `createMcpAuthAdapter`.

Remote agents should fetch discovery first, then call tools with Bearer auth.

### Host and Origin validation (DNS rebinding)

One shared guard runs first on the MCP path (every method, before authentication), on the discovery route and on the OAuth protected-resource metadata routes. Refusals are `403` (JSON-RPC error `-32000` on the MCP path). Upgrading needs no configuration: by default it refuses only same-origin browser requests for an unrecognized DNS name arriving on a loopback socket — the localhost rebinding attack, which the server cannot tell apart from a browser using a same-machine reverse proxy that keeps a public `Host`, an `/etc/hosts` alias, or a machine hostname resolving to `127.0.1.1` (list those names in `allowedHosts`).

A request is a **browser request** when it carries `Origin` or a `Sec-Fetch-Site` header (`Sec-Fetch-Mode` alone is not enough: Node's built-in `fetch`, used by the MCP SDK client, sends it, so SDK clients behind a same-host proxy or tunnel are served as non-browser requests). A `Host` is **recognized** when it is a loopback name (`localhost`, any `*.localhost` name — RFC 6761 reserves them and browsers resolve them to loopback themselves, so DNS cannot rebind them — a trailing-dot form such as `localhost.`, `127.x.x.x`, `[::1]`, any port) and the request arrived on a loopback socket (or one without a local IP address, such as a Unix socket); any IP literal such as `0.0.0.0:3001` or `192.168.1.10` (an IP-literal `Host` cannot be DNS rebinding; with `hostCheck: 'strict'` only the socket's own address counts); or the host of `oauth.resource` (an explicit port in the URL must match).

**Default (no `allowedHosts`, `allowedOrigins` or `hostCheck`):**

| Request | Result |
|---------|--------|
| Not a browser (agents, CLIs, servers, proxies' health checks) | Served on any `Host`. An unrecognized `Host` logs one warning per process. |
| Browser, cross-origin (`Origin` differs from `Host`, or `Sec-Fetch-Site: cross-site`/`same-site`) | Served — CORS remains the app's job. |
| Browser, same-origin, recognized `Host` | Served. |
| Browser, same-origin, unrecognized `Host`, **loopback socket** | **`403`** — the localhost DNS-rebinding attack (a page on `attacker.example` whose name now resolves to `127.0.0.1`; the browser treats it as same-origin). |
| Browser, same-origin, unrecognized `Host`, non-loopback socket | Served, one warning per process (it may be your public name, or rebinding to a LAN address — opt into strict mode to refuse). |
| `Origin: null` (sandboxed frame, `file:` page) | Served, like any other cross-origin browser request: an opaque origin is cross-origin to everything and gains nothing from rebinding. |

The only legitimate setup the default refuses: **a browser UI served through a reverse proxy on the same machine** that connects over loopback and forwards the public `Host` (e.g. nginx `proxy_set_header Host $host`). List that name in `allowedHosts` (or `PLUMBUS_MCP_ALLOWED_HOSTS`).

**Opt-in strict settings:**

- **`allowedHosts`** — enforced for **every** request once set (browser or not): the `Host` header (or HTTP/2 `:authority`) must match an entry. `host` matches any port, `host:port` only that port, `*.example.com` any subdomain at any depth but not `example.com` itself; names compare case-insensitively. A bare `*`, a wildcard over an IP, or `allowedHosts: []` fails registration. The list replaces the recognized defaults (include `localhost` if you also want it). Malformed `Host` values (userinfo, paths, non-numeric ports) are refused.
- **`hostCheck: 'strict'`** — without listing names, refuse every request (browser or not) whose `Host` is not recognized.
- **`allowedOrigins`** — once set, a browser `Origin` passes only when it is the request's own origin or listed; anything else is refused. `Origin: null` is handled like any other cross-origin value: refused unless the list contains the entry `'null'`. Requests without `Origin` are never affected.

```typescript
await registerMcpOnFastify(app, config, {
  allowedHosts: ['mcp.example.com'],                  // public name(s) clients use
  allowedOrigins: ['https://inspector.example.com'],  // browser clients on other origins
});
```

The options are validated with Zod at registration; an invalid entry (or an empty `allowedHosts`) fails with a structured `validation` error. When an option is not passed, `registerMcpOnFastify` / `startHttpServer` read it from the environment: `PLUMBUS_MCP_ALLOWED_HOSTS`, `PLUMBUS_MCP_ALLOWED_ORIGINS` (comma-separated), `PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL`, `PLUMBUS_MCP_HOST_CHECK` (`default` | `strict`), `PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY` (`true` | `false`); a variable that is set but empty or invalid fails registration (`readMcpHttpEnv()` exposes the parsing). `createMcpRequestGuard(options)` (with an optional `onWarning` sink) is exported for apps that want the same guard on their own routes; `MCP_REQUEST_GUARD_VERSION` (currently `3`; `3` adds `filterAnonymousDiscovery`) marks a runtime with this guard. `plumbus mcp serve --http` sets the options with `--allowed-host`, `--allowed-origin`, `--max-sessions-per-principal` and `--filter-anonymous-discovery` (or the same variables), and refuses to start when they are given to an installed `@plumbus/mcp` without the guard — see [CLI commands](../cli/commands.md#plumbus-mcp).

### Caching: `Cache-Control: no-store`

Every reply of the MCP endpoint and of `/mcp/discovery` carries `Cache-Control: no-store` — refusals (`401`, `403`, `404` unknown session, `405`, `413`, `503` and the Host/Origin guard's refusals) included, set before the body is parsed. The MCP SDK writes its own `Cache-Control: no-cache, no-transform` on streamed replies; `@plumbus/mcp` rewrites it to `no-store, no-transform` when the SDK writes its headers (0.8.0-beta.7). Each reply answers one caller's token, so no browser or intermediary may keep it. The OAuth protected-resource metadata route keeps its public `max-age=3600`.

### JSON-RPC batches

A batch body larger than 100 messages (`MCP_MAX_BATCH_SIZE`, the MCP SDK's own bound) gets `400` with JSON-RPC `-32600` before any per-message work, including the OAuth scope pre-check and `isToolAvailable`.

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

### Registry snapshot caching

For standard `CapabilityRegistry` instances whose registered capabilities are deeply frozen (as returned by `defineCapability()`), `@plumbus/mcp` caches an internal registry snapshot holding canonical/alias tool indexes, static unique-name and idempotency-field validation state, and lazily compiled per-tool JSON Schema definitions. The snapshot is invalidated automatically whenever a new capability is registered on the registry.

- **Lazy schema conversion after access filtering:** tool schemas are compiled only for capabilities that pass the caller's access policy and `isToolAvailable`, and `tools/list` serializes one frozen definition per tool. A tool whose schema has computed parts (`.default(() => …)`, `z.lazy()`) is converted for every request, so a default computed for one caller is never shown to another.
- **Live store validation:** transactional idempotency store compatibility (`completeInTransaction`, non-in-memory store) is always rechecked live on server creation rather than cached by store reference.
- **Custom or mutable registries:** subclassed registries, registries that override `get`/`getAll`/`register`, and registries holding unfrozen contracts bypass snapshot caching and resolve directly against `registry.get()` / `registry.getAll()` on every request.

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

Optional. Holds claims and results for tools whose capability declares an `idempotency` policy (key from `_meta["dev.plumbus/idempotency-key"]` or the injected `idempotencyKey` argument — see [expose-a-capability.md](./expose-a-capability.md#idempotent-tools-safe-retries)). Without it, the server uses one in-memory store per config object. `registerMcpOnFastify` / `startHttpServer` resolve that store once at registration (`withResolvedIdempotencyStore`), so every request in stateless mode (which builds a fresh server per request) and every session in stateful mode share it, and a retried key replays instead of running twice. The in-memory store is lost on restart and not shared between instances; in production (`PLUMBUS_ENV`/`NODE_ENV` = `production`) `createMcpServer` warns once when idempotent tools exist and the store is missing or in memory. `plumbus mcp serve` passes the `idempotencyStore` export of `app/server.ts` (a store, or `(db) => store`). Share one durable store with `@plumbus/api` so a key used over HTTP replays over MCP.

## Per-request execution

Each `tools/call` creates a fresh `ExecutionContext` via `resolveDependencies(auth, { bypassTenantScope })` (when provided, releasing its lease when the request finishes) or `createDependencies(auth, { bypassTenantScope })` → `createExecutionContext(deps)`, mirroring HTTP route handlers exactly. When `resolveDependencies` is supplied, `dependencies.auth` is used for `evaluateAccess`, `isToolAvailable`, `tools/list`, discovery, OAuth scope checks, and per-caller `server.instructions`, and throwing rejects the request (`PlumbusError` maps via `errorToHttpResponse` on HTTP). The `bypassTenantScope` flag is set per-call from `capability.access?.tenantScoped === false` in the `CallToolRequestSchema` handler — the same rule the HTTP route generator applies. Tenant-scoped capabilities (the default) still enforce tenant isolation.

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
    resolveDependencies: routeConfig.resolveDependencies,
  }, {
    path: '/mcp',                  // default
    discoveryPath: '/mcp/discovery', // default
    stateless: true,               // default — no session affinity
    requireDiscoveryAuth: false,   // default — discovery is unauthenticated
    // maxRequestBodySize: 1_048_576, // optional — route bodyLimit + SDK transport limit
    // sessionIdleTimeoutMs: 1_800_000, // default 30 min, stateful mode only; 0 or false disables
  });
});
```

| Option | Default | Notes |
|---|---|---|
| `path` | `'/mcp'` | The Streamable HTTP endpoint. Accepts all HTTP methods (the transport multiplexes). |
| `discoveryPath` | `'/mcp/discovery'` | `GET` returns `{ manifest, auth }`. Agents typically fetch this first. |
| `stateless` | `true` | When `true`, every request is served by a fresh MCP server + transport (the SDK refuses to reuse a stateless transport). Set `false` for sessions: each `initialize` creates its own server + transport under a UUID session id. |
| `requireDiscoveryAuth` | `false` | When `true`, the discovery route requires a valid Bearer token. Turn this on if the tool *list* itself is sensitive (e.g. you don't want third parties enumerating capability descriptions). |
| `filterAnonymousDiscovery` | `false` | Without `oauth`, a discovery request without a valid token lists only the tools an anonymous caller may invoke: the same access policy and `isToolAvailable` check that filter authenticated discovery and `tools/list` (normally `access.public: true` tools). With `oauth` anonymous discovery is always filtered. Also accepted by `startHttpServer`. Env: `PLUMBUS_MCP_FILTER_ANONYMOUS_DISCOVERY` (`true` \| `false`). |
| `maxRequestBodySize` | unset | Bytes. When set, used as the MCP route's Fastify `bodyLimit` (413 above it) and as the SDK transport's `maxRequestBodySize`. When unset, the Fastify instance `bodyLimit` applies (Fastify default 1 MiB). |
| `sessionIdleTimeoutMs` | `1_800_000` (30 min) | Stateful mode only. Closes a session after this long with no request or stream open, so abandoned sessions are released; the client then gets `404 Session not found` and re-initializes. `0`, `false`, or `Infinity` disables it (sessions live until DELETE or app close). Negative values throw at registration. Values above 2^31−1 ms (`MAX_SESSION_IDLE_TIMEOUT_MS`, about 24.8 days, the longest Node timer) are clamped to it with one warning. Before mcp 0.8 the default was off. |
| `maxSessions` | `1_000` | Stateful mode only. Global session capacity. See [Capacity and eviction](#sessions-stateful-mode); `503` (JSON-RPC `-32000`, `Too many active MCP sessions`) only when no session may be evicted. |
| `maxSessionsPerPrincipal` | `32` (`DEFAULT_MAX_SESSIONS_PER_PRINCIPAL`) | Stateful mode only. Fair share per principal, applied **only at `maxSessions`**: a caller holding this many sessions may then evict only its own idle session; a lighter caller evicts from a heavier principal first, else the least-recently-used idle session of anyone (as before). Below capacity a principal may open any number of sessions. Env: `PLUMBUS_MCP_MAX_SESSIONS_PER_PRINCIPAL`. |
| `sessionEvictionMinIdleMs` | `0` | Stateful mode only. How long a session must have had no request in flight before an `initialize` may evict it. `0`: any idle session (as before). |
| `evictedTaskRetentionMs` | `86_400_000` (24 h, `DEFAULT_EVICTED_TASK_RETENTION_MS`) | Stateful mode only. How long the tasks of a session force-evicted by a sibling of the **same** user + tenant stay hidden from other sessions. `0` releases them at once (the 0.7.3 behaviour). Evictions caused by another principal always release them at once. See [Tasks and jobs](./tasks-and-jobs.md#session-binding-default-in-process-memory-no-migration). |
| `allowedHosts` | unset | `Host` values the MCP path, discovery and OAuth metadata routes answer, enforced for every request once set. Env: `PLUMBUS_MCP_ALLOWED_HOSTS`. See [Host and Origin validation](#host-and-origin-validation-dns-rebinding). |
| `allowedOrigins` | unset | Once set, browser `Origin`s other than the request's own origin and these are refused. Env: `PLUMBUS_MCP_ALLOWED_ORIGINS`. |
| `hostCheck` | `'default'` | `'strict'` refuses unrecognized `Host` names for every client. Env: `PLUMBUS_MCP_HOST_CHECK`. |
| `oauth` | unset (off) | `{ resource, authorizationServers, scopesSupported?, requiredScopes?, resourceDocumentation? }`. Makes the route an OAuth 2.0 protected resource: serves `/.well-known/oauth-protected-resource` (and the path-suffixed form), answers 401 with a `WWW-Authenticate` challenge, refuses missing scopes with `403 insufficient_scope`. Registration fails unless `authAdapter.verifiesAudience` is exactly `resource` (a string, or a one-element array). See [oauth.md](./oauth.md). |

### Sessions (stateful mode)

With `stateless: false`, a session belongs to the user + tenant that sent `initialize`. A request carrying that `mcp-session-id` from any other user or tenant gets `404 Session not found` — it cannot open the session's SSE stream, send on it, or `DELETE` it. `DELETE` (or `app.close()`) closes the session's server and transport. Sessions live in process memory, so multi-instance deployments need session affinity.

Tasks created in a session are visible only from that session; when the session ends cleanly (or is evicted for another principal) they fall back to the user + tenant check, and after an eviction caused by a sibling session of the same user + tenant they stay hidden for `evictedTaskRetentionMs` — see [Tasks and jobs](./tasks-and-jobs.md#ownership).

**Capacity and eviction.** Below `maxSessions` every `initialize` is admitted. At capacity a new `initialize` evicts one *idle* session (no request or SSE stream in flight, idle at least `sessionEvictionMinIdleMs`, default `0`), chosen fairly by principal (user + tenant; every anonymous session counts as its own principal):

1. A caller already holding `maxSessionsPerPrincipal` (default 32) sessions may only evict its own least-recently-used idle session; otherwise `503`.
2. Any other caller evicts the least-recently-used idle session of the principal holding the most sessions, when that principal holds **strictly more** sessions than the caller will after admission.
3. Otherwise the least-recently-used idle session of anyone, as in 0.7.3 — so a server full of fair holders (for example 1,000 principals with one idle session each) still admits new clients.
4. `503` only when no session is evictable (every session has a request or stream in flight, or was active within `sessionEvictionMinIdleMs`).

One principal therefore cannot push out others beyond its fair share; below it, eviction is the 0.7.3 least-recently-used rule. Victim selection runs in a single pass over active sessions (`O(S + P)` without sorting) while preserving the exact LRU and per-principal fairness order. Every anonymous session counts as its own principal, so anonymous callers are each under their share; `sessionEvictionMinIdleMs` protects recently active sessions from any newcomer. When the evicted session belongs to the **same** user + tenant as the caller, its tasks stay hidden from other sessions for `evictedTaskRetentionMs` (default 24 h); when another principal caused the eviction they are released at once, as before (see Tasks and jobs). `sessionIdleTimeoutMs` (off by default) releases walked-away sessions. Concurrent `initialize` requests verify that the socket is still open before evicting any idle session or reserving capacity, and release their pending reservation and in-flight tracking immediately if a client disconnects mid-handshake or mid-stream so dropped connections cannot leak capacity or leave sessions permanently un-evictable.

### Limits

- **Tool arguments:** `McpServerConfig.maxToolInputElements` (default `100_000`, exported as `DEFAULT_MAX_TOOL_INPUT_ELEMENTS`) caps the combined number of array elements and object members in one `tools/call` `arguments` payload. Larger payloads get JSON-RPC `InvalidParams` before validation or execution. `Infinity` disables the check. Applies to every transport.
- **Request body:** see `maxRequestBodySize` above. Fastify's body limit always applies.

### Fail-closed pre-execution hook — `beforeToolCall`

`McpServerConfig.beforeToolCall` is the place for an audit record that must exist for every MCP tool call **before** the capability runs. Unlike `onMcpToolCall` it is fail-closed:

- It is called once per `tools/call` that would otherwise execute — after authentication, the access policy, `isToolAvailable` and the `maxToolInputElements` check (a call refused by any of those never reaches it).
- Inline path: awaited just before `executeCapability` / `executeIdempotent`, before the `requestTimeoutMs` timer is armed.
- Task path (`kind: 'job'` + `_meta.taskMetadata`): awaited after the "authenticated user" and input checks, before anything happens — no task dependencies resolved, no idempotency key claimed, no session binding reserved, no `mcp_task` row created, no job queued. A refusal leaves nothing to clean up.
- It runs inside the request's dependency lease (`resolveDependencies` → `release` runs after it), so database writes use the active lease.
- If it throws or rejects, the capability does not run and the call returns an MCP tool error (`isError: true`), not a JSON-RPC error. A thrown `PlumbusError` maps like any capability error (its code; `errorToHttpResponse` replaces 5xx and `forbidden` messages). Any other error becomes `internal` with the generic message; the original message is logged to stderr only.
- A refusal is still reported to `onMcpToolCall` (`status: 'error'`, the refusal's `errorCode`) and `onCapabilityError`.

`McpBeforeToolCallInfo` carries `capabilityName` (canonical), `domain`, `kind`, `userId`, `tenantId`, `sessionId`, `provider` and `task` (`true` on the task path). Tool arguments are deliberately not passed.

```ts
const config: McpServerConfig = {
  // ... existing fields
  beforeToolCall: async (info) => {
    await auditLedger.append({ action: `mcp.${info.capabilityName}`, actor: info.userId });
  },
};
```

### Per-tool-call observability — `onMcpToolCall`

`McpServerConfig.onMcpToolCall` fires once per `tools/call`, after the underlying `executeCapability` returns (success or error). It fires on both paths:

- The synchronous (inline) `tools/call` path — hook fires immediately before the response.
- The task-augmented path (`kind: 'job'` + `_meta.taskMetadata`) — hook fires in the background `finally`, after the handler resolves and the `mcp_task` row is updated. `durationMs` covers the full handler duration, not the time the original `tools/call` returned.

It also fires for a call refused by `beforeToolCall` (`status: 'error'`).

Errors thrown by the hook are caught and logged to stderr; they never propagate to the MCP client. It is best-effort metrics: a write that fails here is lost after the tool already ran, so records that must exist belong in `beforeToolCall`. Use this to wire latency histograms, per-agent counters, etc.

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

`McpServerConfig.onCapabilityError` fires on the **inline** `tools/call` path when `executeCapability` returns a structured failure (`result.success === false`), and on both paths when `beforeToolCall` refuses a call. It does not fire for failures of task-augmented background jobs (use `onMcpToolCall` with `status: 'error'` there). Same fire-and-forget semantics as `onMcpToolCall`.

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
- `sessionIdleTimeoutMs`: optional idle timeout in ms (closed only when no request/SSE stream is in flight; clamped to 2^31−1 with one warning).
- `maxSessions`: maximum concurrent stateful sessions (default `1_000`). At capacity a new `initialize` evicts an idle session chosen fairly (see [Capacity and eviction](#sessions-stateful-mode)); HTTP `503` only when no session is idle.
- `maxSessionsPerPrincipal`: fair share per user + tenant at capacity (default `32`); no effect below capacity.

`startHttpServer` also accepts `allowedHosts`, `allowedOrigins`, `hostCheck`, `sessionEvictionMinIdleMs` and `evictedTaskRetentionMs` (see [Host and Origin validation](#host-and-origin-validation-dns-rebinding)).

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
