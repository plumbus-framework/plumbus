# MCP Agent Authentication (Design)

This document specifies how external AI agents authenticate to a Plumbus app over MCP. Implementation lives in `@plumbus/mcp` (`createMcpAuthAdapter`); runtime behavior reuses the existing deny-by-default access model.

## AuthContext mapping

Each configured agent token resolves to an `AuthContext`:

| Field | Value |
|-------|--------|
| `userId` | Agent's `serviceAccountId` (not a human user id) |
| `roles` | `[]` (agents use scopes + service accounts, not roles) |
| `scopes` | From config |
| `tenantId` | From config when set |
| `provider` | `'mcp'` |
| `sessionId` | `undefined` |
| `internal` | `false` |

## Access policies (unchanged)

After authentication, core evaluates the capability's access policy. A missing policy denies access. A public policy grants access. Otherwise the caller must be authenticated.

A match between `auth.userId` and `access.serviceAccounts` grants access immediately. Other authenticated callers continue through the tenant, role and scope checks. To restrict a tool to specific agents, enforce that restriction in `isToolAvailable` as well. Tenant-scoped repositories still enforce their own data isolation.

The same evaluation filters `tools/list` and the authenticated discovery document: each caller sees only the tools its policy allows (and that `isToolAvailable` keeps). An agent without a tenant does not see tenant-scoped tools. `tools/call` still rechecks every call. See [transports.md → Per-caller tool lists](./transports.md#per-caller-tool-lists).

**Task requests re-authenticate.** `tasks/get`, `tasks/result`, `tasks/cancel`, and `tasks/list` independently authenticate the caller (same Bearer-token lookup) and additionally enforce task ownership: the caller's `userId` must equal `task.userId`, and tenant isolation applies normally. A leaked token grants only the task scope of the original caller.

## Tenant-scoped tools and tenanted agents

When a capability has `access.tenantScoped: true`:

- The agent's `AuthContext.tenantId` must be set and must match the tenant context used for data access.
- A cross-tenant `tools/call` (agent `tenantId` does not match the tool's tenant scope) is **denied** via existing tenant checks in the data layer and access evaluation.
- Audit records include `provider: 'mcp'` and the service account id so operators can distinguish agent denials from human JWT denials.

### `bypassTenantScope` mirrors the HTTP path

MCP follows the same per-capability rule as the HTTP route generator: when a capability declares `access.tenantScoped: false`, the runtime calls `createDependencies(authContext, { bypassTenantScope: true })` so explicitly cross-tenant capabilities can read across tenants. Tenant-scoped capabilities (the default) still enforce tenant isolation. See `packages/mcp/src/server.ts` and `packages/plumbus-core/src/api/route-generator.ts` — the two paths share this logic verbatim.

## Token carriage

| Transport | Token source |
|-----------|----------------|
| HTTP (Streamable MCP) | `Authorization: Bearer <token>` (opaque agent key, JWT, or an OAuth access token — see [oauth.md](./oauth.md)) |
| stdio | `PLUMBUS_MCP_TOKEN` environment variable |

Both paths use the same lookup table: `PlumbusConfig.mcp.agents`.

## Configuration

Extend `plumbus.config.ts` / `plumbus.config.json`:

```typescript
mcp: {
  agents: {
    "agent-token-key-or-secret": {
      serviceAccountId: "billing-agent",
      scopes: ["billing:read"],
      tenantId: "tenant-uuid", // optional
    },
  },
},
```

v1 is a **static map**; no runtime agent registration API. The MCP runtime accepts this map through `createMcpAuthAdapter({ agents, envToken })`. The current CLI `loadConfig()` reads environment variables and does not import `plumbus.config.ts` / `plumbus.config.json`; for CLI authentication, configure `AUTH_SECRET` and send signed JWTs as Bearer tokens. An agent map must be supplied through application-owned runtime wiring.

`plumbus mcp serve` builds `createMcpAuthAdapter({ agents: config.mcp?.agents ?? {}, envToken: process.env.PLUMBUS_MCP_TOKEN })` when `mcp.agents` is non-empty.

### CLI environment and credentials

Both `plumbus mcp serve --http` and `--stdio` resolve the environment from `PLUMBUS_ENV`, then `NODE_ENV`, defaulting to `development`. The CLI does not force development mode.

- A non-empty `mcp.agents` map takes precedence over JWT authentication.
- Without an agent map, an explicit `AUTH_SECRET` enables HS256 Bearer JWT authentication, including configured `AUTH_ISSUER` / `AUTH_AUDIENCE` checks. The secret must contain at least 32 characters after trimming surrounding whitespace and must not be a known development placeholder.
- Outside development, missing or invalid credentials stop startup before resource discovery or database/queue connections. This applies to both transports.
- In development, an absent secret selects an anonymous adapter that rejects every token. It never verifies JWTs against the public placeholder. Other invalid explicit secrets stop startup.

`PLUMBUS_MCP_TOKEN` is used only with the agent-map adapter; the JWT adapter requires an Authorization header. Existing CLI deployments using the old placeholder must configure credentials for authenticated access.

## Token resolution

Both transports use the same lookup against `mcp.agents`. The implementation is `resolveMcpAgentToken` in [packages/mcp/src/auth/resolve-agent-token.ts](../../packages/mcp/src/auth/resolve-agent-token.ts).

Resolution order:

1. **`Authorization: Bearer <value>` header**, when present (HTTP transport always; stdio when the runner forwards request metadata). If `<value>` is a key in `mcp.agents`, that entry is used.
2. **`envToken`** (passed by `plumbus mcp serve` from `PLUMBUS_MCP_TOKEN`). If the env value is a key in `mcp.agents`, that entry is used.
3. Otherwise `resolveMcpAgentToken` returns `null` and `createMcpAuthAdapter.authenticate` returns `null`.

There is no "secret match" or "opaque secret" branch — the map key **is** the bearer token verbatim. Pick a high-entropy string as the key.

**Examples**

| `mcp.agents` keys | Bearer / `PLUMBUS_MCP_TOKEN` | Result |
|-------------------|------------------------------|--------|
| `{ "dev-agent": { ... } }` | `dev-agent` | Resolves to that agent |
| `{ "sk-live-abc": { ... } }` | `sk-live-abc` | Resolves to that agent |
| `{ "dev-agent": { ... } }` | `wrong` | `null` auth |

### What happens when auth resolves to `null`

Behavior depends on which adapter is in effect and which transport is serving the call:

| Scenario | Adapter resolved by `plumbus mcp serve` | Null-auth behavior |
|---|---|---|
| `config.mcp.agents` has at least one entry | `createMcpAuthAdapter({ agents, envToken })` | Invalid tokens do not authenticate. The tool handler substitutes an anonymous identity; only `access.public: true` tools can execute anonymously. |
| `config.mcp.agents` is empty or unset, with a valid explicit `AUTH_SECRET` | JWT adapter; startup identifies JWT authentication. | Missing or invalid JWTs do not authenticate. Only `access.public: true` tools can execute anonymously. |
| Development with no agent map and an absent secret | Anonymous adapter; startup prints an anonymous-only warning. | All tokens resolve to `null`. Only `access.public: true` tools can execute anonymously. |
| Outside development with no agent map and a missing/invalid secret | Startup fails. | No MCP server starts. |

**Deploy with explicit credentials for any production-shaped surface.** Anonymous startup is for local development only. `plumbus doctor` **fails** on any capability with both `exposeAs: ['mcp']` and `access.public: true` — including read-only tools.

## OAuth access tokens (HTTP)

Remote agents that obtain tokens from your identity provider can use the HTTP transport as an OAuth 2.0 protected resource: pass `oauth` to `registerMcpOnFastify` / `startHttpServer`. The server then publishes RFC 9728 metadata, answers unauthenticated requests with a `WWW-Authenticate` challenge that points to it, and refuses tokens with too few scopes with `403 insufficient_scope`. The auth adapter must verify that the token audience is exactly the MCP resource: `createJwtAdapter` / `createOidcAdapter` with `audience` set to the `oauth.resource` URL only, or a custom adapter declaring `verifiesAudience` as that URL. Registration fails otherwise, including for an adapter that also accepts other audiences. Full reference: [oauth.md](./oauth.md).

The agent-map adapter (`createMcpAuthAdapter`) does not check an audience and cannot be used with `oauth`.

## Audit

Capability audit entries for MCP invocations should record:

- `provider: 'mcp'`
- Service account id as actor (via `userId` / auth context)
- Standard capability name, domain, and outcome

## Threat model

- Treat agent tokens like API keys: rotate, scope minimally, never commit to git.
- Avoid `access.public: true` on any capability with `exposeAs: ['mcp']` — `plumbus doctor` fails on the combination.
- Leaked token grants only the configured scopes and service account visibility.

## Per-request ExecutionContext

Each MCP `tools/call` must:

1. `auth = await authAdapter.authenticate(token)`
2. `deps = createDependencies(auth)` — **once per call** (fresh data/audit/events bindings)
3. `ctx = createExecutionContext(deps)`; set `ctx.signal` from the MCP SDK request `extra.signal` when present
4. `executeCapability(capability, ctx, arguments)`

Do not reuse one `ExecutionContext` across concurrent tool calls. The shared `db` pool comes from server bootstrap; per-call isolation matches [route-generator.ts](../../packages/plumbus-core/src/api/route-generator.ts).

## Out of scope (v1)

- OAuth authorization server inside Plumbus (Plumbus is the protected resource; your identity provider issues tokens — see [oauth.md](./oauth.md))
- Per-tenant agent registration UI
- Agent-specific rate limits

An explicitly supplied invalid Authorization header never falls back to `PLUMBUS_MCP_TOKEN`. Environment-token fallback is for stdio calls with no header. HTTP transport requests must carry explicit credentials even when the server process has an environment token configured.
