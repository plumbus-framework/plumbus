# Security Model

Plumbus enforces **deny-by-default security** at every layer. No capability executes without an explicit access policy, and the framework validates authorization before handler code runs.

## Security Architecture

```
Incoming Request
       │
       ▼
┌──────────────────┐
│ Auth Adapter     │ ← JWT / OIDC / SAML / Custom
│                  │
│ Extract:         │
│ • userId         │
│ • roles          │
│ • scopes         │
│ • tenantId       │
└────────┬─────────┘
         │
┌────────▼─────────┐
│ Access Evaluator │ ← evaluateAccess()
│                  │
│ Check:           │
│ • public?        │
│ • roles match?   │
│ • scopes match?  │
│ • tenant match?  │
│ • svc account?   │
└────────┬─────────┘
         │
    ┌────┼─────┐
    │          │
  Allow      Deny → 403
    │
    ▼
  Handler
```

## Access Policies

Every capability declares an access policy:

```typescript
access: {
  // At least one role required
  roles: ["admin", "billing_manager"],

  // Required OAuth scopes
  scopes: ["billing:read", "billing:write"],

  // Public access (no authentication needed)
  public: true,

  // Restrict to caller's tenant
  tenantScoped: true,

  // Service account access (headless callers)
  serviceAccounts: ["event-worker", "cron-scheduler"],
}
```

### Evaluation Rules

1. If no `access` policy → **deny** (deny-by-default)
2. If `public: true` → **allow** without authentication
3. Caller must be authenticated (`userId` present)
4. If `serviceAccounts` is set and `auth.userId` matches an entry → **allow** (short-circuit; roles, scopes, and tenant checks are skipped)
5. If `tenantScoped: true` → caller must have `tenantId` in `ctx.auth`
6. Check `roles` — caller must have **at least one** listed role (when `roles` is set)
7. Check `scopes` — caller must have **all** listed scopes (when `scopes` is set)

### Flow step auth (auth snapshot)

Flow capability steps run under the **caller's stored auth snapshot**, not the worker's `system` identity. When a flow starts, the framework persists the authorization fields of `AuthContext` in `flow_executions.auth_snapshot_json` and validates and restores them on each step against the execution row actor/tenant.

- **User-triggered flows** (HTTP, API, `ctx.flows.start` from a capability) keep the original caller's `roles`, `scopes`, and `tenantId`. Capabilities invoked by flow steps must allow that identity — the engine does **not** auto-inject `system` on user flows.
- **Scheduled and worker-owned flows** still run under explicit `system` auth from the scheduler or worker bootstrap.

The deprecated `auth.internal` flag is mapped to `system` for compatibility but is no longer a blanket bypass. List `system` in `access.roles` only for capabilities that should run under scheduler/worker automation — not as a shortcut for user-triggered orchestration.

See [Flows → Capability Step](../core-concepts/flows.md#capability-step) and [Upgrading capability names](../upgrading-capability-names.md).

## MCP agent authentication

External AI agents use MCP (`plumbus mcp serve`) with the same deny-by-default access model as HTTP. Agents authenticate via opaque tokens configured in `plumbus.config.ts` → `mcp.agents`, resolved by `createMcpAuthAdapter` in `@plumbus/mcp`.

Application-owned MCP runtime wiring must supply the agent map; the current CLI loads environment variables rather than importing project config files. CLI callers can authenticate with Bearer JWTs using an explicit `AUTH_SECRET`. `mcp serve` respects `PLUMBUS_ENV` / `NODE_ENV` and refuses to start outside development without configured credentials. Development without credentials is anonymous; the public development secret never authenticates MCP requests. See [CLI environment and credentials](../mcp/agent-authentication.md#cli-environment-and-credentials).

| Transport | Token |
|-----------|--------|
| HTTP | `Authorization: Bearer <token>` |
| stdio | `PLUMBUS_MCP_TOKEN` |

Resolved identity uses `provider: 'mcp'` and `userId` set to the configured `serviceAccountId`. Access then follows `serviceAccounts`, `scopes`, `roles`, and `tenantScoped` on each capability — same `evaluateAccess()` as HTTP.

MCP follows the same per-capability `bypassTenantScope` rule as the HTTP route generator: when `access.tenantScoped: false`, the runtime calls `createDependencies(auth, { bypassTenantScope: true })`. Tenant-scoped capabilities (the default) still enforce tenant isolation. `tools/list` is filtered per caller: it lists only tools whose access policy (`evaluateAccess`) allows that caller and that the optional `isToolAvailable` hook keeps. Every `tools/call` is still rechecked, so a cached list never bypasses a revoked permission. Over HTTP, the transport can also act as an OAuth 2.0 protected resource; see [MCP OAuth](../mcp/oauth.md).

See [MCP agent authentication](../mcp/agent-authentication.md).

## Auth Adapters

### JWT Adapter

JWT verification requires a finite, future `exp`, checks `nbf` and `iat` when present, and optionally enforces an explicit `maxTokenLifetimeSeconds` bound (otherwise finite lifetimes remain issuer-controlled). Tokens without expiration are rejected. `signJwt` rejects reserved claims in `claims`; pass subject, roles, scopes, tenant, issuer, audience, and expiration through their named options. Issuer/audience checks remain configurable for a single trust domain; configure both whenever a signing key serves multiple token purposes, and use separate keys across applications.

No bootstrap injects a public development signing key. Without configured credentials, development HTTP/MCP/voice traffic remains anonymous; outside development startup fails unless a custom authenticator or authentication runtime is supplied where supported. JWT adapters reject known development placeholders and secrets shorter than 32 non-padding characters in every environment. Length checks are not entropy measurements: generate a random secret and store it outside source control.

The JWT adapter verifies HMAC-SHA256 signatures using timing-safe comparison before trusting any token payload. Tokens with invalid, forged, or missing signatures are rejected.

```typescript
import { createJwtAdapter } from "@plumbus/core";

// HS256 only — for RS256/ES256 via JWKS, use createOidcAdapter instead.
const adapter = createJwtAdapter({
  secret: "your-hmac-secret",
  issuer: "https://auth.example.com",
  audience: "my-api",
  claimMapping: {
    userId: "sub",
    roles: "https://my-app.com/roles",
    scopes: "scope",
    tenantId: "https://my-app.com/tenant",
  },
});
```

`audience` also accepts an array; a token is accepted when its `aud` contains at least one of the listed values. An empty array is a configuration error.

### Audience marker — `verifiesAudience`

`AuthAdapter` has an optional readonly `verifiesAudience?: string | readonly string[]`. It declares the audience value(s) the adapter requires in every accepted token. `createJwtAdapter` sets it (as an array) when `audience` is configured, and `createOidcAdapter` always sets it to its `audience`. A custom adapter should set it only when its `authenticate` really rejects tokens for any other audience.

Consumers that must not accept tokens minted for another service read the marker at startup. `@plumbus/mcp` with `oauth` configured refuses to register unless `verifiesAudience` is exactly the OAuth `resource` URL — a string, or a one-element array; an adapter that also accepts other audiences is refused (see [MCP OAuth](../mcp/oauth.md)).

### Custom Claim Mapping

```typescript
interface JwtClaimMapping {
  userId?: string;     // JWT claim → AuthContext.userId
  roles?: string;      // JWT claim → AuthContext.roles
  scopes?: string;     // JWT claim → AuthContext.scopes
  tenantId?: string;   // JWT claim → AuthContext.tenantId
}
```

### Password Utilities

For first-party email/password authentication, use the framework helpers instead of app-local crypto code:

```typescript
import { hashPassword, verifyPassword } from "@plumbus/core";

const passwordHash = await hashPassword(input.password);
const valid = await verifyPassword(input.password, user.passwordHash);
```

`hashPassword()` uses Node.js `scrypt` and stores credentials as `salt:hash`. `verifyPassword()` uses a timing-safe comparison and returns `false` for malformed stored hashes.

### OIDC Adapter

The OIDC adapter validates JWT tokens issued by OpenID Connect providers. It fetches the provider's JWKS public keys and verifies RS256/ES256 signatures.

```typescript
import { createOidcAdapter } from "@plumbus/core";

const adapter = createOidcAdapter({
  issuer: "https://auth.example.com",
  audience: "my-client-id", // expected client ID / API audience
  // jwksUri: "...",           // optional — defaults from OIDC discovery
  // jwksCacheTtl: 3600,       // optional
  // tokenCacheTtlSeconds: 60, // optional, default 60 — verified-token cache TTL (0 disables caching)
  // clockSkewSeconds: 60,     // optional — tolerance for nbf / iat (0.8.5+)
  // requireExp: true,         // optional, default false — reject tokens without numeric exp (0.8.5+)
  // logger,                   // optional — receives one-time security warnings
});
```

Unknown JWKS key IDs share a 30-second refresh cooldown; concurrent lookups share one refresh. Discovery/JWKS requests have a 10-second timeout. Key rotation can take up to the cooldown to become visible.

Verified Bearer tokens are cached in memory by SHA-256 token hash for up to `tokenCacheTtlSeconds` (default `60`; set `0` to disable caching and verify cryptographically on every request). The verified-token cache is bounded to 4,096 entries (FIFO eviction), every entry is capped at the token's `exp` claim and the active JWKS cache expiry, the entire cache clears immediately on JWKS refresh (and concurrent verifications against a superseded JWKS snapshot never repopulate it), and returned `AuthContext` objects are cloned on read so caller mutations cannot poison cached entries.

The adapter:
- Fetches the OIDC discovery document from `{issuer}/.well-known/openid-configuration`
- Retrieves JWKS public keys from the provider's `jwks_uri`
- Verifies RS256/ES256 token signatures using the matching `kid`. ES256 requires a P-256 key and a 64-byte JWS signature (`R || S`). Issuers that previously sent DER signatures must switch to JWS encoding.
- Validates `iss`, `aud`, and `exp` claims
- Rejects tokens whose `nbf` or `iat` lies more than `clockSkewSeconds` (default 60) in the future (0.8.5+)
- Accepts tokens without a numeric `exp` by default (0.8 compatibility) and logs a one-time warning; set `requireExp: true` to reject them
- Maps standard OIDC claims (`sub`, `email`, `roles`) to `AuthContext`

Use this adapter for **stateless bearer** traffic (API clients, MCP, optional `createAuthRuntime({ bearer })` coexistence). It does **not** implement browser login redirects or session cookies.

### `@plumbus/auth` session runtime (optional)

For **browser login** with opaque server sessions, install `@plumbus/auth` and pass `createAuthRuntime()` to `createServer({ authenticationRuntime })` (core **0.6.8+**).

| Concern | Behavior |
|---|---|
| Login | Redirect to IdP (`/auth/login`), callback with code + PKCE |
| Session | HttpOnly `__Host-plumbus_session` cookie — not a JWT |
| CSRF | `GET /auth/session` returns `csrfToken`; mutating requests require `X-CSRF-Token` |
| Authorization | App-owned `resolveAuthorization` → `ctx.auth.roles/scopes/tenantId` on every request |
| Bearer coexistence | Optional bearer adapter checked **before** session cookie |

With `authenticationRuntime` supplied, **`auth.secret` is not required** in Plumbus config for browser deployments.

See [docs/auth/README.md](../auth/README.md) for wiring, Cognito, and migration from JWT/localStorage scaffolding.

### SAML Adapter

`processSamlResponse(encoded, expectedRequestId)` requires an application-owned outstanding request ID by default. Consume that login transaction when handling the callback. The adapter requires at least one `SubjectConfirmation` whose `Method` is exactly `urn:oasis:names:tc:SAML:2.0:cm:bearer` and whose `SubjectConfirmationData` validates `InResponseTo`, `Recipient`, and expiration; it also checks the response `Destination` / `InResponseTo`. Every bearer confirmation must carry exactly one `SubjectConfirmationData`: one with none or several rejects the whole assertion, even next to a valid one. Confirmations with any other method — missing `Method`, holder-of-key, sender-vouches, or anything else — are ignored and never satisfy the check; an assertion carrying only those is rejected. When a holder-of-key (or other) confirmation sits next to a valid bearer confirmation, the bearer one is used. All of these checks — `Issuer`, `Conditions` / `Audience`, the `Subject` and its confirmations, `NameID` and attributes — read only the direct children of the signed, validated `Assertion` element (the assertion must have exactly one `Subject`), never the whole document: a `Subject`, `NameID` or attribute nested in `Advice`, a foreign wrapper element or another assertion is ignored. Standard IdP layouts — Microsoft Entra ID / Azure AD (default namespace), Okta (`saml2:` prefix, several `AttributeStatement`s), Google (signed `Response`, unsigned assertion) — put `Subject`, `Conditions/AudienceRestriction/Audience` and `AttributeStatement` directly under the `Assertion` with a bearer confirmation, and are accepted unchanged. Set `recipient` to the ACS endpoint when it differs from the audience. Conditions use strict finite timestamps without the old five-minute grace.

Assertion IDs are consumed once per adapter instance (bounded to 10,000 unexpired entries, rejecting new assertions when full). Keep the adapter long-lived. For multiple processes/restarts, provide `consumeAssertion` backed by an atomic shared replay store through your integration, or use a dedicated SAML broker with durable replay protection. This callback is synchronous because `processSamlResponse` is synchronous. Bearer or IdP-initiated assertions require explicit `allowUnsolicited: true` and still undergo recipient, expiry, and replay validation; exchange the assertion once for an application session, rather than reusing it on API calls.

The SAML adapter validates SAML 2.0 assertions from enterprise identity providers. It verifies XML signatures using the IdP's X.509 certificate.

```typescript
import { createSamlAdapter } from "@plumbus/core";

const adapter = createSamlAdapter({
  idpCertificate: certPem,
  issuer: "https://idp.example.com",   // expected SAML issuer (IdP entity ID)
  audience: "https://app.example.com", // expected audience (SP entity ID / ACS URL)
});
```

The adapter:
- Decodes and parses base64-encoded SAML responses
- Verifies `RSA-SHA256` XML signatures against the IdP certificate
- Validates `Issuer`, `Audience`, and `NotOnOrAfter` conditions
- Extracts `NameID`, email, roles, and display name from assertions
- Maps SAML attributes to `AuthContext`

### SCIM 2.0 Provisioning

The SCIM service handles user lifecycle management from identity providers. Apps implement a `ScimUserRepository` and wire it to the framework service.

```typescript
import { createScimService } from "@plumbus/core";

const scim = createScimService(
  { bearerToken: "idp-token", baseUrl: "https://app.example.com/scim/v2" },
  userRepository,
);

// Exposes: createUser, getUser, replaceUser, patchUser, deleteUser, listUsers
```

SCIM endpoints authenticate using a bearer token provided by the IdP. The service handles:
- `POST /Users` — create provisioned user
- `GET /Users/:id` — retrieve user
- `PUT /Users/:id` — full user replacement
- `PATCH /Users/:id` — partial updates (supports `replace` operations)
- `DELETE /Users/:id` — deactivate user
- `GET /Users` — paginated user listing

Send `active` as a JSON boolean. POST defaults it to `true` and PUT preserves the existing status when omitted. Strings such as `"false"` return a SCIM 400 error.

PATCH requires a nonempty `Operations` array. Each operation uses `replace` (case-insensitive) with a path of `active` (boolean), `userName` (nonempty string), or `displayName` (string). A pathless replacement accepts `value: { active: false }` or `value: { active: true }`. The service validates the whole array before writing and returns SCIM 400 for malformed or unsupported operations. Send deactivation as a separate PATCH because it calls the repository's `deactivate` method and ends the request without applying other updates.

## Tenant Isolation

Multi-tenancy is enforced at multiple layers:

```
┌────────────────────────────────────────────────┐
│ Layer 1: Access Policy                         │
│ tenantScoped: true → verify caller tenant      │
├────────────────────────────────────────────────┤
│ Layer 2: Data Repository                       │
│ Auto-filter WHERE tenant_id = ctx.auth.tenantId│
├────────────────────────────────────────────────┤
│ Layer 3: Event Routing                         │
│ Events scoped to originating tenant            │
├────────────────────────────────────────────────┤
│ Layer 4: Governance Rules                      │
│ ruleCrossTenantDataAccess detects leaks        │
└────────────────────────────────────────────────┘
```

### Cross-Tenant Admin Access (bypassTenantScope)

Capabilities with `access.tenantScoped: false` automatically bypass data-layer tenant filtering. This allows admin/back-office capabilities to query across all tenants without being restricted to the caller's `tenantId`.

The bypass propagates through the route generator → data service → repositories:
- `createRepository()` accepts `bypassTenantScope?: boolean` — when true, `tenantFilter()` returns `undefined` and `create()` does not auto-inject `tenantId`
- `EntityRegistry.createDataService()` accepts `bypassTenantScope?: boolean` and forwards it to all repositories
- The route generator detects `capability.access.tenantScoped === false` and passes `{ bypassTenantScope: true }` to `createDependencies()`

This is intentional for admin dashboards that need to view/manage data across all tenants while still requiring role-based authorization.

Worker/flow data services no longer bypass tenant scoping automatically when `tenantId` is missing. Flow executions must carry a `tenantId`, or capabilities must declare `access.tenantScoped: false` for explicit cross-tenant admin routes.

## Field-Level Security

### Data Classification

```typescript
fields: {
  name: field.string({ classification: "personal" }),
  ssn: field.string({ classification: "highly_sensitive", encrypted: true }),
  email: field.string({ classification: "personal", maskedInLogs: true }),
}
```

| Classification | Controls Applied |
|---------------|------------------|
| `public` | No restrictions |
| `internal` | Not exposed in public APIs |
| `personal` | PII — masked in logs, governance warns on exposure |
| `sensitive` | Governance recommends `encrypted: true` for at-rest protection; masked in logs when classified |
| `highly_sensitive` | Same as `sensitive`, plus stricter governance — set `encrypted: true` and `maskedInLogs: true` for production |

### Encryption at Rest

Fields marked `encrypted: true` are encrypted before database storage (AES-256-GCM when `PLUMBUS_ENCRYPTION_KEY` is set) and decrypted on read. Legacy plaintext values without the `plumbus:enc:v1:` prefix are returned as-is.

### Log Masking

Fields marked `maskedInLogs: true` (or classified `personal` / `sensitive` / `highly_sensitive`) are automatically redacted in audit logs and structured capability log metadata:

```
// Log output
{ userId: "u-123", email: "***", action: "login" }
```

## Governance Security Rules

The framework includes built-in security governance rules:

| Rule ID | Category | What It Checks |
|---------|----------|---------------|
| `security.capability-access-policy` | security | Capability has no access policy |
| `security.no-tenant-isolation` | security | Tenant-scoped entity missing isolation |
| `security.overly-permissive-roles` | security | Wildcard role `'*'` on a capability |
| `security.cross-tenant-data-access` | security | Capability reads cross-tenant without isolation |
| `privacy.sensitive-field-unencrypted` | privacy | Sensitive field without `encrypted: true` |
| `privacy.missing-field-classification` | privacy | User data fields without classification |
| `privacy.personal-data-in-logs` | privacy | PII fields not marked `maskedInLogs` |
| `privacy.excessive-data-retention` | privacy | Entities without retention policy |

## Audit Integration

Authentication events produce audit records for security monitoring and compliance. The capability executor automatically records audit when `audit` is configured:

```typescript
export const ssoCallback = defineCapability({
  // ...
  audit: {
    enabled: true,
    event: "auth.sso_callback",
  },
  handler: async (ctx, input) => {
    // Explicit failure records with specific reasons
    if (user.active === false) {
      await ctx.audit.record("auth.login_failed", {
        email: input.email,
        externalId: input.externalId,
        reason: "account_inactive",
      });
      throw new Error("User account is inactive");
    }
    // ...
  },
});
```

Audit records include: actor identifier, authentication provider, timestamp, capability name, domain, outcome (success/failure/denied), and any additional metadata.

For testing, use `mockAudit()` to capture and verify audit records:

```typescript
import { mockAudit } from "@plumbus/core/testing";

const audit = mockAudit();
const ctx = createTestContext({ audit });
// ... run capability ...
const failRecord = audit.records.find(r => r.eventType === "auth.login_failed");
expect(failRecord?.metadata?.reason).toBe("invalid_credentials");
```

## Security in AI Operations

AI requests are subject to additional security when `aiProviders.security` is configured (env or config file). Without that block, classified-field scanning is not active — opt in explicitly.

```
ctx.ai.generate() / generateWithUsage() / streamGenerate()
       │
       ▼
┌──────────────────┐
│ Field scan       │ ← Match input keys to entity field classifications
└──────┬───────────┘
       │
┌──────▼───────────┐
│ mode: redact     │ ← Replace at/above redactThreshold → continue
│ mode: block      │ ← Throw when at/above warnThreshold
└──────┬───────────┘
       │
       ▼
  Provider call
```

See [AI Integration → Security Controls](../ai/ai-integration.md#security-controls) for `AISecurityConfig`, thresholds, and env vars.

## Testing Security

```typescript
import {
  assertCapabilityAllowed,
  assertCapabilityDenied,
  assertTenantIsolation,
  adminAuth,
  unauthenticated,
  serviceAccountAuth,
} from "@plumbus/core/testing";

// Test access denied for unauthenticated
await assertCapabilityDenied(createOrder, orderInput, {
  auth: unauthenticated(),
});

// Test access allowed for admin
await assertCapabilityAllowed(createOrder, orderInput, {
  auth: adminAuth("tenant-1"),
});

// Test tenant isolation: compare the two results. `entities` makes the data tenant-aware.
const { sameTenantResult, crossTenantResult } = await assertTenantIsolation(getOrders, {}, "tenant-1", {
  entities: [Order],
  data: { Order: [
    { id: "1", tenantId: "tenant-1" },
    { id: "2", tenantId: "tenant-2" },
  ]},
});
```

## Failure disclosure and legacy state

HTTP, SSE, and MCP capability failures use generic internal-error messages and generic 403 denials; role/scope details stay in server-side diagnostics. The Fastify safe handler is installed even without `onProcessError`, and hook failures cannot replace the client response. Duplicate cookie names are discarded entirely, avoiding first/last-wins ambiguity; unrelated cookies remain available.

Flows with missing, malformed, or actor/tenant-inconsistent auth snapshots fail before a step executes. They must be restarted from a verified caller context; there is no automatic migration to worker/system privileges. New snapshots keep authorization fields and omit session identifiers/timestamps. AI services are rebound to that stored identity for each flow step.

See [Security review remediation](review-remediation.md) for the finding-by-finding resolution and compatibility notes.
