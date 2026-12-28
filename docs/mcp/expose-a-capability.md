# Expose a Capability to MCP

## Contract fields

On `defineCapability()`:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `exposeAs` | `readonly ('mcp' \| 'api')[]` | For MCP | Include `'mcp'` to expose as an MCP tool (`'api'` is the partner HTTP surface — see `@plumbus/api` docs) |
| `mcp` | `McpExposureConfig` | Optional | Agent-facing metadata |

```typescript
export interface McpExposureConfig {
  description?: string;   // Overrides cap.description for agents
  dangerous?: boolean;    // Maps to destructiveHint
  agentTags?: readonly string[];
  name?: string;          // Public tool name (default: canonical `<domain>.<name>`)
  title?: string;         // Human-readable title (`Tool.title`)
  annotations?: {         // Merged over the derived annotations; explicit values win
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
}
```

## Validation (when `exposeAs` includes `'mcp'`)

- Reject `kind: 'eventHandler'`. `kind: 'job'` is supported via MCP Tasks — see [tasks-and-jobs.md](./tasks-and-jobs.md).
- Require `description`, `mcp.description`, or `explanation.summary`.
- `mcp` block is validated with Zod when present (unknown keys are refused). `mcp.name` must match the MCP tool-name format: 1–128 characters of `A–Z a–z 0–9 _ - .`; `defineCapability` throws a validation error (`metadata.field: 'mcp.name'`) otherwise.

## Tool identity

- **MCP tool name:** canonical `<domain>.<capabilityName>` (e.g. `billing.getRefund`) by default — same as the capability registry key and `plumbus generate` manifest `tools[].name`.
- **HTTP path:** `/api/{domain}/{kebab-name}` — unchanged; routes still use kebab-case of the local `name` field.

After upgrading, run `plumbus generate` and update agent configs that referenced short local names. See [Upgrading capability names](../upgrading-capability-names.md).

### Public tool names (`mcp.name`)

Some model APIs reject dots in tool names. Set `mcp.name` to give a tool a different public name:

```typescript
defineCapability({
  name: 'getRefund',
  domain: 'billing',
  exposeAs: ['mcp'],
  mcp: { name: 'get_refund', title: 'Look up a refund' },
  // ...
});
```

- `tools/list`, the discovery document, `plumbus generate`'s `mcp-manifest.json` and skill files show the **public** name. The manifest keeps the canonical name as `canonicalName` (present only when it differs).
- `tools/call` accepts the public name **and** the canonical name (`billing.getRefund` keeps working for existing clients), but only the public name is listed.
- Everything behind the call uses the **canonical** name: execution, audit rows (`capability.billing.getRefund`), `beforeToolCall` / `onMcpToolCall` / `onCapabilityError` (`capabilityName`), task rows (`capabilityName`), idempotency store keys, and OAuth scope checks. This matches how `@plumbus/chat` 0.3.4 offers a portable provider tool name while keeping the canonical name for resolution and pending actions.
- Names must be unique: every MCP tool claims its canonical name and its public name, and a name claimed by two tools (two equal `mcp.name`s, or an `mcp.name` equal to another tool's canonical name) fails `buildMcpManifest`, `plumbus generate` and server creation (`createMcpServer`, `registerMcpOnFastify`) with `McpToolNameConflictError` (code `validation`, `metadata.reason: 'mcp_tool_name_conflict'`). A tool may set `mcp.name` to its own canonical name.
- Access policies and `isToolAvailable` apply to renamed tools exactly as to others; the hook receives the capability contract, not the name.

### Titles and annotations

`mcp.title` is sent as the tool's `title` in `tools/list` and the manifest. `mcp.annotations` is merged over the derived annotations — explicit values win, unset keys keep the derived value:

| Annotation | Derived value | Override |
|---|---|---|
| `readOnlyHint` | `kind === 'query'` | `mcp.annotations.readOnlyHint` |
| `destructiveHint` | `mcp.dangerous ?? false` | `mcp.annotations.destructiveHint` |
| `idempotentHint`, `openWorldHint`, `title` | not derived (omitted) | set explicitly |

Annotations are hints for clients; they never change what the server enforces.

## Access for agents

Agents authenticate as **service accounts** (see [agent-authentication.md](./agent-authentication.md)). Example:

```typescript
access: {
  serviceAccounts: ["billing-agent"],
  scopes: ["billing:read"],
  tenantScoped: true,
},
```

Avoid `public: true` on destructive MCP tools.

The access policy also decides what each caller **sees**: `tools/list` and the authenticated discovery document list only the tools whose policy allows that caller. A caller without a tenant does not see `tenantScoped: true` tools; `tenantScoped: false` tools are still listed when the rest of the policy passes. `tools/call` rechecks every call, so a revoked permission takes effect even for a client holding an old list; a call the policy denies answers exactly like an unknown tool (`not_found`, no validation issues), so the tool's existence and input fields stay hidden. Apps can additionally hide tools at runtime with `McpServerConfig.isToolAvailable` (see [transports.md](./transports.md#istoolavailable)).

`access.scopes` doubles as the OAuth scope requirement when the HTTP transport runs with `oauth`: a `tools/call` whose token lacks them gets `403 insufficient_scope` before execution (see [oauth.md](./oauth.md)).

## Generated manifest shape

`plumbus generate` writes `.plumbus/generated/mcp-manifest.json` with every eligible tool (no per-caller filtering). `buildMcpManifest(registry, { auth, isToolAvailable })` from `@plumbus/core/mcp` returns the filtered list for one caller; without options its output is unchanged:

```json
{
  "tools": [
    {
      "name": "billing.getRefund",
      "description": "Look up a refund for billing support agents",
      "inputSchema": { "type": "object", "properties": { "id": { "type": "string" } } },
      "agentTags": ["billing", "support"],
      "annotations": {
        "destructiveHint": false,
        "readOnlyHint": true
      }
    }
  ]
}
```

- `inputSchema` comes from `zodToMcpInputSchema(cap.input)`, the structured-output converter `zodToProviderJsonSchema` with one difference: limits such as `minimum`, `maximum` and `maxItems` stay JSON Schema keywords (core 0.9.0-beta.35+; earlier releases only described them in words). An intersection of objects is one object, and a tuple is an array of its item schemas with the order and length in the description (not `items: [...]`/`prefixItems`); see [Strict Structured Outputs](../ai/ai-integration.md#strict-structured-outputs). Tools with an `idempotency` policy also get the optional `idempotencyKey` argument (see below). The capability's Zod input schema still validates each call.
- `readOnlyHint` is `true` when `kind === 'query'`; explicit `mcp.annotations` win (see [Titles and annotations](#titles-and-annotations)).
- `outputSchema` describes the result: see [Structured results](#structured-results). `buildMcpManifest` and `plumbus generate` add it only when asked for (`outputSchemas: true`).
- `title` and `canonicalName` appear only when `mcp.title` / `mcp.name` are set.
- `agentTags` appear in the manifest and skill files, not in the MCP SDK `ListTools` payload (unless folded into description).

## Structured results

A result is JSON text and, next to it, `structuredContent`. The server publishes each tool's `outputSchema`, made from the capability's `output` (mcp 0.8.0-beta.9+, core 0.9.0-beta.35+). To send only the text, as earlier releases did:

```typescript
createMcpServer({ ...config, structuredOutput: false });
```

or `plumbus mcp serve --no-structured-output` (`PLUMBUS_MCP_STRUCTURED_OUTPUT=false`).

Clients that know the schema validate every result against it and refuse one that does not match. To avoid false refusals the schema leaves out what validators judge differently from Zod: `format`, `pattern`, `multipleOf`, `minLength`, and `additionalProperties: false`. A value with no fixed JSON form (a `transform`, `.catch()` or `z.custom()`) is left open and optional.

MCP allows only objects here. A tool whose output is an array or a plain value keeps its text result, and a `job` publishes no schema because it can answer with its task.

## Idempotent tools (safe retries)

Agents retry tool calls after timeouts and lost responses far more often than people retry forms. Give `action` (or `job`) capabilities an idempotency policy so a retry returns the first call's result instead of running again:

```typescript
defineCapability({
  name: 'chargeCard',
  domain: 'billing',
  kind: 'action',
  exposeAs: ['mcp'],
  idempotency: { mode: 'required', ttl: '24h' },
  // ...
});
```

**Where the key comes from** (first match wins):

1. `params._meta["dev.plumbus/idempotency-key"]` on the `tools/call` request — for clients that can set `_meta`.
2. An optional `idempotencyKey` string argument. Most agent hosts don't let the model set `_meta`, so the server injects this argument into the `inputSchema` of every tool whose capability has a policy. Its description tells the model to generate a unique value per logical operation and send the same value again when retrying that operation.

The argument is removed before Zod validation and before hashing, so it never reaches the handler and strict input schemas still accept the call. If both are sent, `_meta` wins and the argument is ignored; a capability with `idempotency.commit: 'transactional'` refuses the call when they differ ([why](../core-concepts/idempotency.md#stored-with-the-business-writes)). Keys are never derived from the input — two identical calls without a key are two operations.

**Results:**

| Situation | `tools/call` result |
|---|---|
| First call with a key | Runs; a successful result is stored |
| Retry, same key and input | Stored result (audit row with `idempotentReplay: true`) |
| Concurrent duplicate | Waits for the first call and returns its result |
| Same key, different input | `isError`, `{ "code": "idempotency_conflict", … }` |
| `mode: 'required'`, no key | `isError` validation result naming `idempotencyKey` |
| Key from an anonymous caller, `mode: 'required'` | `isError`, `{ "code": "unauthorized", … }` |
| Key from an anonymous caller, `mode: 'optional'` | The key is stripped and ignored; the call runs normally, without deduplication (as over HTTP). |

Keys are scoped to the canonical tool name, tenant and user, so another user's identical key runs independently, and a key first used over HTTP (`@plumbus/api`, `Idempotency-Key` header) replays over MCP when both share one store.

**Startup checks:** `createMcpServer` throws `IdempotencyConfigError` when an idempotent tool's input already declares a top-level `idempotencyKey` field (rename it). In production it warns once when idempotent tools use the in-memory store — set `McpServerConfig.idempotencyStore` (see [transports.md](./transports.md#idempotencystore)).

The task path of `kind: 'job'` tools (`taskMetadata`) strips the key and enforces `mode: 'required'` but does not deduplicate — see [tasks-and-jobs.md](./tasks-and-jobs.md#idempotency-keys). Full model: [Idempotency](../core-concepts/idempotency.md).

## Invalid input

When `tools/call` arguments fail the tool's Zod input schema — on the inline path and on the task path of `kind: 'job'` tools — the result is `isError` with a JSON body that lists each failing field:

```json
{
  "code": "validation",
  "message": "Invalid input",
  "issues": [
    { "path": ["amount"], "code": "too_small" },
    { "path": ["card", "last4"], "code": "too_big" }
  ]
}
```

`path` is the Zod issue path and `code` the Zod issue code. Zod messages, received values, stack traces and every other issue field are left out. `issues` describes the tool **input** only: a validation error raised inside a handler is returned without it. The HTTP API (`@plumbus/api`, generated routes) is unchanged and does not return issue paths.

## CLI

| Command | Purpose |
|---------|---------|
| `plumbus generate` | Manifest + skill files (with all other generate outputs) |
| `plumbus mcp generate` | MCP artifacts only |
| `plumbus mcp list-tools` | Print tool names and descriptions |

## Governance

An advisory governance rule warns when MCP-exposed capabilities lack an agent-facing description.

## Exposing a `kind: 'job'` capability

Long-running operations (report generation, batch processing, slow external calls) are exposed as MCP tasks. The same `defineCapability({ kind: 'job', exposeAs: ['mcp'] })` works — the runtime returns a task instead of an inline result when the client opts in with `taskMetadata`.

Required wiring: register `mcpTaskEntity` in the app's entity list. See [tasks-and-jobs.md](./tasks-and-jobs.md) for the full sequence diagram, `ctx.progress.report` usage, and cancellation semantics.
