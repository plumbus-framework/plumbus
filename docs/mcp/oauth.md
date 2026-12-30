# MCP over OAuth (protected resource)

The Streamable HTTP transport can act as an **OAuth 2.0 protected resource**, following the [MCP authorization spec (2025-11-25)](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) and [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728). MCP clients that support OAuth can then start from the server URL alone: they get a `401`, read the metadata it points to, obtain a token from your authorization server, and retry.

Plumbus **checks** tokens. Your identity provider (Cognito, Auth0, Keycloak, Entra ID, …) **issues** them. Plumbus does not run an authorization server.

This is opt-in. Without `oauth`, the transport behaves exactly as described in [transports.md](./transports.md): bare `401 {"error":"unauthorized"}`, no metadata routes, no scope check before execution.

## Configure

```typescript
import { createOidcAdapter } from '@plumbus/core';
import { registerMcpOnFastify } from '@plumbus/mcp';

const resource = 'https://api.example.com/mcp'; // the URL clients connect to

await registerMcpOnFastify(app, {
  registry,
  db,
  // The adapter must check the token audience against `resource`.
  authAdapter: createOidcAdapter({ issuer: 'https://auth.example.com', audience: resource }),
  createDependencies,
}, {
  path: '/mcp',
  oauth: {
    resource,
    authorizationServers: ['https://auth.example.com'],
    scopesSupported: ['mcp:use', 'reports:read', 'admin:write'], // optional
    requiredScopes: ['mcp:use'],                                  // optional
    resourceDocumentation: 'https://docs.example.com/mcp',        // optional
  },
});
```

`startHttpServer({ config, oauth })` forwards the same option.

| Field | Required | Meaning |
|---|---|---|
| `resource` | yes | Canonical URL of this MCP server as clients address it (absolute http(s), no fragment). Tokens must be issued for this audience. |
| `authorizationServers` | yes | Issuer URLs of the authorization servers that issue tokens for this resource (at least one). |
| `scopesSupported` | no | Advertised as `scopes_supported`. Clients use it to choose which scopes to request. |
| `requiredScopes` | no | Scopes every request to the MCP path must carry. Missing ones produce `403 insufficient_scope`. |
| `resourceDocumentation` | no | Advertised as `resource_documentation`. |

The block is validated with Zod at registration. Scope values must be RFC 6749 scope tokens (no spaces or quotes). A bad value fails registration with a structured `validation` error.

### Audience is mandatory

Without an audience check, a token your identity provider issued for some other API would be accepted here. So, when `oauth` is set, **registration fails** unless the auth adapter declares that it checks the audience and that the **only** audience it accepts is `resource`:

- `createOidcAdapter({ audience: resource, ... })` — declares it automatically.
- `createJwtAdapter({ audience: resource, ... })` — declares it automatically.
- Custom adapter — set `verifiesAudience: resource` (or `[resource]`) on the adapter object, and only if `authenticate` really rejects tokens whose `aud` does not match.

An adapter whose `verifiesAudience` lists other audiences as well (for example `audience: [resource, 'my-api']`) is refused with a structured `validation` error: it would accept a token minted for `my-api` on the MCP route. Give the MCP route a **dedicated** adapter for the MCP resource, separate from the one your other APIs use.

The match is exact: `https://api.example.com/mcp` and `https://api.example.com/mcp/` are different values. Configure your authorization server to put the exact `resource` URL in `aud`. MCP clients send it as the RFC 8707 `resource` parameter on the token request.

## What the server does

### Protected-resource metadata

`GET /.well-known/oauth-protected-resource` and the path-suffixed form for the MCP path (for `/mcp`: `GET /.well-known/oauth-protected-resource/mcp`) return:

```json
{
  "resource": "https://api.example.com/mcp",
  "authorization_servers": ["https://auth.example.com"],
  "scopes_supported": ["mcp:use", "reports:read", "admin:write"],
  "bearer_methods_supported": ["header"],
  "resource_documentation": "https://docs.example.com/mcp"
}
```

The metadata URL Plumbus advertises is built from `resource`: `<origin of resource>/.well-known/oauth-protected-resource<path of resource>`. When `resource` has a different path from the local MCP path (for example behind a reverse proxy that strips a prefix), the document is also served at the suffix of the `resource` path. Make sure your proxy forwards the advertised URL to this server.

The metadata routes sit behind the same Host/Origin guard as the MCP path and discovery ([transports.md → Host and Origin validation](./transports.md#host-and-origin-validation-dns-rebinding)). The host of `resource` is always a recognized host (also under `hostCheck: 'strict'`); if you set `allowedHosts`, list it there too.

### 401 — missing or invalid token

```
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp", error="invalid_token"
```

`error="invalid_token"` is present when a token was sent but rejected (bad signature, expired, wrong issuer, wrong audience, adapter threw). It is omitted when no token was sent.

### 403 — insufficient scope

Before the request is handed to the MCP SDK, the route reads the JSON-RPC body it already parsed. The scopes the request needs are:

- `oauth.requiredScopes`, on **every** request (including `initialize`, `tools/list`, SSE `GET`, and `DELETE`);
- plus, for each `tools/call` in the body, the tool's `access.scopes`.

A tool's scopes count only when the caller could call it once it holds them: the tool is MCP-eligible, `isToolAvailable` allows it for this caller, and its access policy passes when evaluated with the caller's identity plus the tool's scopes. So a tool's scopes do not count when its policy is `public: true` or the caller's `userId` is listed in `access.serviceAccounts` (`evaluateAccess` skips the scope check there too), nor when the caller would be refused anyway for a role, tenant, authentication, or `isToolAvailable`. Such a tool, like an unknown tool name, adds nothing; the call reaches the handler and fails as `not_found`. A 403 never reveals that a hidden tool exists or which scopes it needs.

If the token lacks any of them:

```
HTTP/1.1 403 Forbidden
WWW-Authenticate: Bearer error="insufficient_scope", scope="mcp:use reports:read", resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/mcp"
```

`scope` lists **every** scope the request needs (the union, not only the missing ones), so a client can request a token that covers the whole operation. A JSON-RPC batch gets **one** 403 whose `scope` covers all of its calls. A batch over 100 messages (the SDK bound, `MCP_MAX_BATCH_SIZE`) is refused with `400` before any scope work. Each distinct tool in a batch is evaluated once, and `isToolAvailable` runs **concurrently** across the batch (up to 100 calls at once, bounded by `MCP_MAX_BATCH_SIZE`) while collecting the resulting scopes in deterministic message order.

Only scopes are refused here. Roles, service accounts, tenant scoping, and `isToolAvailable` are enforced when the call is handled, as for any other call: a caller they deny gets the same `isError` `not_found` result as an unknown tool name (see [transports.md → Per-caller tool lists](./transports.md#per-caller-tool-lists)).

### Discovery document

`GET /mcp/discovery` behaves like this with `oauth` set:

| Request | Response |
|---|---|
| No token | `200`, only the tools an anonymous caller may use (normally `public: true` tools). `requireDiscoveryAuth: true` turns this into a `401` challenge without `error`. |
| Valid token | `200`, the tools that caller may use. |
| Invalid token, or the adapter threw | `401` with `error="invalid_token"` challenge. |

`auth.resourceMetadataUrl` in the response points to the metadata document:

```json
{
  "manifest": { "tools": [] },
  "auth": {
    "tokenHeader": "Authorization",
    "tokenScheme": "Bearer",
    "resourceMetadataUrl": "https://api.example.com/.well-known/oauth-protected-resource/mcp"
  }
}
```

## Client flow

1. Client calls `POST /mcp` without a token → `401` with `resource_metadata`.
2. Client fetches the metadata, picks an authorization server from `authorization_servers`, and reads its RFC 8414 / OIDC metadata.
3. Client obtains a token (authorization code + PKCE for user-facing hosts, `client_credentials` for headless agents), sending `resource=<your resource URL>`.
4. Client retries with `Authorization: Bearer <token>`.
5. If a call needs more scopes → `403 insufficient_scope` naming them; the client can request a new token with those scopes.

The `@modelcontextprotocol/sdk` client does steps 1–4 automatically when its `StreamableHTTPClientTransport` is given an `authProvider` (for example `ClientCredentialsProvider` from `@modelcontextprotocol/sdk/client/auth-extensions.js`). The package test suite runs this flow end to end against a fake authorization server.

## Testing your setup

```bash
curl -i -X POST https://api.example.com/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
# → 401 with WWW-Authenticate: Bearer resource_metadata="…"

curl https://api.example.com/.well-known/oauth-protected-resource/mcp
```

## Related

- [Transports](./transports.md) — all `registerMcpOnFastify` options
- [Agent authentication](./agent-authentication.md) — agent-map tokens and JWT adapters
- [Security model → auth adapters](../security/security-model.md#auth-adapters) — `verifiesAudience`
