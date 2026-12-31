# Configuration Reference

Plumbus applications are configured through a typed `PlumbusConfig` object. CLI startup loads `config/app.config.ts`, `.js`, or `.mjs` and merges defaults < file < environment < explicit options. CLI-forced development/production mode wins. Unknown keys and invalid settings fail validation.

## PlumbusConfig

```typescript
interface PlumbusConfig {
  environment: "development" | "staging" | "production";
  database: DatabaseConfig;
  queue: QueueConfig;
  workers?: {
    enableScheduler?: boolean;
    scheduleMaxCatchUp?: number;
    flowConcurrency?: number;
    flowLanes?: FlowLanesConfig; // core 0.9.0-beta.15
    flowStepHistoryLimit?: number; // core 0.9.0-beta.15
    flowSkipDelaysUpToMs?: number; // tests only; refused in production
    eventOutboxPump?: "all" | "none"; // core 0.9.0-beta.15
    outboxPollIntervalMs?: number;
    outboxIdleBackoffMaxMs?: number;
    flowPollIntervalMs?: number;
    schedulerPollIntervalMs?: number;
    eventDelivery?: EventDeliveryOptions;
  };
  execution?: {
    /** Global kill switch for transactional outbox (default: true). Env: PLUMBUS_TRANSACTIONAL_OUTBOX=false */
    transactionalOutbox?: boolean;
    /** false = no audit row for a successful `query` call (default: true). Env: PLUMBUS_AUDIT_SUCCESSFUL_QUERIES=false */
    auditSuccessfulQueries?: boolean;
    /** When an action/event handler opens its transaction (default 'lazy'). Env: PLUMBUS_TRANSACTION_BEGIN */
    transactionBegin?: "lazy" | "eager";
    /** Longest wait (ms) for a pool connection to open it; 0 = no limit (default 10000). Env: PLUMBUS_TRANSACTION_ACQUIRE_TIMEOUT_MS */
    transactionAcquireTimeoutMs?: number;
  };
  data?: {
    /** Rows one repository read may return without { unbounded: true } (default 1000). Env: PLUMBUS_READ_CEILING */
    readCeiling?: number;
    /** 'warn' (default): log reads past it; 'error': refuse them with DataReadCeilingError. Env: PLUMBUS_READ_CEILING_MODE */
    readCeilingMode?: "warn" | "error";
  };
  ai?: AIProviderConfig;               // Single provider (legacy)
  aiProviders?: AIProvidersConfig;      // Multi-provider (takes precedence)
  auth: AuthAdapterConfig;
  complianceProfiles?: string[];
  mcp?: McpConfig;                      // Optional MCP agent registry
}
```

## MCP Configuration

`mcp.agents` registers tokens that AI agents present to call `exposeAs: ['mcp']` capabilities. Required only when serving MCP — `@plumbus/core` works without `@plumbus/mcp` installed.

```typescript
interface McpConfig {
  agents?: Record<string, McpAgentConfig>;
}

interface McpAgentConfig {
  serviceAccountId: string;
  scopes: string[];
  tenantId?: string;
}
```

Each map key is the verbatim Bearer token the agent presents (either over HTTP `Authorization: Bearer <key>` or as `PLUMBUS_MCP_TOKEN` for stdio). Pick a high-entropy string — there is no separate "secret" field.

```typescript
mcp: {
  agents: {
    "sk-billing-agent-7c2f9": {
      serviceAccountId: "billing-agent",
      scopes: ["billing:read"],
      tenantId: "tenant-uuid",
    },
  },
}
```

When `mcp.agents` is empty or unset, `plumbus mcp serve` falls back to the JWT adapter and only `access.public: true` capabilities are callable. See [MCP agent authentication](../mcp/agent-authentication.md) for the full security model.

Per-call observability: see [MCP transports → onMcpToolCall](../mcp/transports.md#per-tool-call-observability--onmcptoolcall).

### Required entity for MCP-exposed jobs

Apps that expose `kind: 'job'` capabilities via MCP must register `mcpTaskEntity` in their entity list:

```ts
import { mcpTaskEntity } from '@plumbus/mcp';

export const entities = [
  // ... your own entities ...
  mcpTaskEntity,
];
```

Without it, `tasks/*` calls will fail because there is no table to store task state. See [tasks-and-jobs.md](../mcp/tasks-and-jobs.md).

## Database Configuration

```typescript
interface DatabaseConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl?: boolean;
  poolSize?: number;
  poolEnforce?: boolean;                // 0.8.9+, default false — see below
  poolIdleTimeoutSec?: number;          // idle timeout (s); connectPostgresDatabase defaults to 30 (0 disables)
  poolConnectTimeoutSec?: number;       // optional connect timeout (s)
  statementTimeoutMs?: number;          // server-side statement_timeout, main pool only
  idleInTransactionTimeoutMs?: number;  // server-side idle_in_transaction_session_timeout, main pool only
  preparedStatements?: boolean;         // named prepared statements, main pool only; default false
}
```

Environment variables:

```bash
DB_HOST=localhost          # aliases: DATABASE_HOST, PGHOST
DB_PORT=5432               # aliases: DATABASE_PORT, PGPORT
DB_NAME=myapp              # aliases: DATABASE_NAME, PGDATABASE
DB_USER=postgres           # aliases: DATABASE_USER, PGUSER
DB_PASSWORD=secret         # aliases: DATABASE_PASSWORD, PGPASSWORD
DATABASE_SSL=true          # TLS to Postgres; production defaults to true, false turns it off
DATABASE_SSL_ENFORCE=false # 0.8.5+: opt-in TLS enforcement on the 0.8 line (core 0.9 enforces DATABASE_SSL directly)
DATABASE_POOL_SIZE=10      # max connections in this process's main pool (default 10)
DATABASE_POOL_ENFORCE=false # 0.8.9+: true = pass poolSize & optional pool timeouts to postgres.js
DATABASE_POOL_IDLE_TIMEOUT_SEC=20
DATABASE_POOL_CONNECT_TIMEOUT_SEC=15
DATABASE_STATEMENT_TIMEOUT_MS=30000            # optional: server cancels a statement after 30 s
DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS=60000  # optional: server ends a session idle in a transaction for 60 s
DATABASE_PREPARED_STATEMENTS=true              # optional: repeated queries take one round trip instead of two
```

`DATABASE_POOL_SIZE` (`database.poolSize`) is the `max` of the main postgres.js pool that `plumbus start`, `plumbus dev`, `plumbus worker` and the operational CLI commands open; unset, it stays at the driver's default of 10. It must be a whole number of at least 1. It does not size tenant data-plane pools (`openDataPlaneConnection({ maxConnections })`, default 5) or one-off maintenance connections. Before core 0.9.0-beta.1 the value was parsed (default 5, or 20 in production) but never applied, so every process opened up to 10.

`DATABASE_STATEMENT_TIMEOUT_MS` (`database.statementTimeoutMs`) and `DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS` (`database.idleInTransactionTimeoutMs`) are opt-in server-side session timeouts (core 0.9.0-beta.5+). They are sent as the PostgreSQL `statement_timeout` and `idle_in_transaction_session_timeout` startup parameters of every connection in the **main pool** only: `plumbus migrate`'s maintenance connections, `plumbus seed` and `plumbus run` do not get them, so long DDL is never cut. A statement over the limit fails with SQLSTATE `57014` (`query_canceled`); a session that keeps a transaction open and idle past the limit is ended by the server, releasing its locks and its pool slot. Each must be a whole number of milliseconds from 1 to 2147483647; unset keeps the server's own settings. Tenant data-plane pools take the same limits through `openDataPlaneConnection({ statementTimeoutMs, idleInTransactionTimeoutMs })`. A connection pooler that refuses startup parameters (some PgBouncer setups) needs the limits set on the role or database instead.

### Prepared statements

`DATABASE_PREPARED_STATEMENTS=true` (`database.preparedStatements`, default `false`, core 0.9.0-beta.31+) runs repeated queries of the main pool as named prepared statements. Without it, every query with parameters takes two round trips to PostgreSQL: one to parse it and learn its parameter types, one to run it. With it, a query a connection already knows takes one. A tenant data-plane pool takes the same option through `openDataPlaneConnection({ preparedStatements: true })`; each pool is switched on by itself.

- **What is prepared.** A statement is prepared from its second use in the pool on, up to 500 per pool; texts over 16,384 characters never are. Queries built once therefore cost no server memory. Each connection keeps its own copy of a statement until it closes, so watch the database's memory when you switch this on: a 25-column `SELECT` measured about 32 KB, which makes up to about 16 MB per connection at the limit.
- **Plans do not change.** The pool's sessions get `plan_cache_mode = force_custom_plan`, so PostgreSQL still plans each execution for its own parameter values. On a data plane, `sessionSettings: { plan_cache_mode: 'auto' }` overrides it.
- **Requirements.** PostgreSQL 12 or newer. Behind PgBouncer in transaction mode: version 1.21 or newer with `max_prepared_statements` above 0. PgBouncer also refuses the `plan_cache_mode` startup parameter unless it is listed in `ignore_startup_parameters`, and then drops it, so set it on the role or database as well: `ALTER ROLE app SET plan_cache_mode = force_custom_plan`.
- **Migrations while the app runs.** When a migration changes the type of a column a prepared query returns, PostgreSQL refuses the known statement once per connection (`0A000`, "cached plan must not change result type"). Outside a transaction the driver prepares it again and the caller notices nothing; inside one, the transaction fails and has to be retried. Adding a column does not cause this for queries that name their columns.
- `plumbus migrate`, `plumbus seed` and `plumbus run` connections are not affected.

## Execution Configuration

- `execution.transactionalOutbox` (`PLUMBUS_TRANSACTIONAL_OUTBOX`, default `true`) — global kill switch for the transactional outbox; see [execution lifecycle](../architecture/execution-lifecycle.md#transactional-outbox-default-on).
- `execution.auditSuccessfulQueries` (`PLUMBUS_AUDIT_SUCCESSFUL_QUERIES`, default `true`, core 0.9.0-beta.5+) — set `false` to stop writing an audit row for every **successful** `query` capability call, which is most audit volume in a read-heavy app. A query that sets `audit: { enabled: true, event: '...' }` keeps its success row; failed and denied calls of every kind are always recorded; `action`, `eventHandler` and `job` capabilities are unaffected.

- `execution.transactionBegin` (`PLUMBUS_TRANSACTION_BEGIN`, `lazy` | `eager`, default `lazy`) — when an `action` / `eventHandler` capability opens its transaction: `lazy` at the handler's first write (data mutation, event, durable flow start, job), so a handler that writes nothing holds no connection and reads before the first write run outside the transaction; `eager` before the handler runs (earlier releases). A capability's `transactional: 'lazy' | 'eager'` overrides it. See [execution lifecycle](../architecture/execution-lifecycle.md#when-the-transaction-opens).
- `execution.transactionAcquireTimeoutMs` (`PLUMBUS_TRANSACTION_ACQUIRE_TIMEOUT_MS`, default `10000`, `0` = no limit) — longest wait for a pool connection to open a capability's transaction. Past it the call fails with `DataPoolAcquireTimeoutError` (HTTP 503, `Retry-After`) and writes nothing. It bounds opening the transaction only; other queries on a saturated pool still queue in the driver.

## Data Configuration

- `data.readCeiling` (`PLUMBUS_READ_CEILING`, default `1000`) — most rows one repository read (`findMany`, `findManyFields`, `findPage`, `aggregate` groups) returns unless the call passes `{ unbounded: true }`. A whole number of at least 1.
- `data.readCeilingMode` (`PLUMBUS_READ_CEILING_MODE`, `warn` | `error`, default `warn`) — `warn`: a read past the ceiling returns what it did before and is logged with its call site (once a minute per call site); `error`: it is refused with `DataReadCeilingError` and an unlimited read is bounded in SQL (`LIMIT ceiling + 1`). Run with `warn`, fix what the log lists, then switch to `error`. See [data layer → read ceiling](./data-layer.md#read-ceiling).

**Connection pooling (0.8.9+):** `connectPostgresDatabase()` forwards `poolSize` (`DATABASE_POOL_SIZE`) as `max`, defaults `idle_timeout` to 30 seconds so idle main-pool connections scale down (override with `DATABASE_POOL_IDLE_TIMEOUT_SEC`; `0` disables idle closing), and forwards `DATABASE_POOL_CONNECT_TIMEOUT_SEC` when set. Shared maintenance connection options (`postgresConnectionOptions`) still forward `max` / `idle_timeout` / `connect_timeout` only when `DATABASE_POOL_ENFORCE=true` (`database.poolEnforce: true`).

## Runtime Role

Control which subsystems start in the current process:

```bash
PLUMBUS_RUNTIME_ROLE=all     # API + workers (default for plumbus dev / plumbus start)
PLUMBUS_RUNTIME_ROLE=api      # API only — run plumbus worker separately
PLUMBUS_RUNTIME_ROLE=worker   # Workers only (implicit for plumbus worker)
```

See [Workers and Queues](../architecture/workers-and-queues.md).

## Queue Configuration

```typescript
interface QueueConfig {
  host: string;
  port: number;
  password?: string;
  prefix?: string;
  visibilityTimeoutSec?: number;  // Redis visibility timeout (default 30)
  url?: string;
  backend?: "memory" | "redis";
  pollIntervalMs?: number;
  reclaimIntervalMs?: number;
  startupTimeoutMs?: number;
  operationTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  concurrency?: number;           // Max concurrent deliveries per Redis poller (default 1)
}
```

Environment variables:

```bash
QUEUE_HOST=localhost
QUEUE_PORT=6379
QUEUE_PASSWORD=
QUEUE_PREFIX=plumbus
QUEUE_URL=redis://localhost:6379    # preferred — also REDIS_URL
QUEUE_BACKEND=redis                 # force memory or redis
```

The runtime creates three logical queues (`events`, `flows`, `jobs`) sharing the same backend. `plumbus dev` always uses in-memory queues regardless of Redis configuration. Once Redis is selected outside that deliberate development mode, connection/driver failures fail startup; runtime disconnects never switch to memory. Redis readiness covers API and worker processes wired by the CLI.

Timing environment variables are `QUEUE_VISIBILITY_TIMEOUT_SEC`, `QUEUE_POLL_INTERVAL_MS`, `QUEUE_RECLAIM_INTERVAL_MS`, `QUEUE_STARTUP_TIMEOUT_MS`, and `QUEUE_OPERATION_TIMEOUT_MS`. Configure `shutdownTimeoutMs` and `concurrency` (default `1`; when raising above `1` for transactional handlers, set `database.poolEnforce: true` and `database.poolSize` to at least 2× `concurrency`) through the file or programmatic options. Timings must be positive. While a delivery is in flight, the worker renews its lease every `visibilityTimeoutSec / 3`, clamped to Node's maximum timer delay (~24.8 days) — so very large values (for example, a decade-long "never reclaim" timeout used to keep extra pollers from stealing stale messages) do not renew more often than once per ~24.8 days.

### Event delivery and scheduler activation

```typescript
workers: {
  enableScheduler: true, // PLUMBUS_ENABLE_SCHEDULER=false disables it during cutover
  flowConcurrency: 1, // PLUMBUS_FLOW_CONCURRENCY; flow executions one worker pool runs at once
  // Off unless set (core 0.9.0-beta.15): limits on those slots. See flows › Flow lanes.
  flowLanes: {
    reservedUntenanted: 0, // PLUMBUS_FLOW_RESERVED_UNTENANTED; slots tenant flows may not fill
    maxPerTenant: undefined, // PLUMBUS_FLOW_MAX_PER_TENANT
    maxPerFlow: undefined, // PLUMBUS_FLOW_MAX_PER_FLOW
    lanes: {}, // { authoring: { max: 1, domains: ['course-builder'], flows: ['runCourseJudge'] } }
    tenantOrder: "fair", // PLUMBUS_FLOW_TENANT_ORDER: fair | fifo
  },
  flowStepHistoryLimit: 0, // PLUMBUS_FLOW_STEP_HISTORY_LIMIT; 0 = keep every step_history entry
  flowSkipDelaysUpToMs: undefined, // PLUMBUS_FLOW_SKIP_DELAYS_UP_TO_MS; delays at most this many ms are due at once; refused in production
  eventOutboxPump: "all", // PLUMBUS_EVENT_OUTBOX_PUMP: all | none (host relays event_outbox itself)
  outboxPollIntervalMs: 1000, // PLUMBUS_OUTBOX_POLL_INTERVAL_MS
  outboxIdleBackoffMaxMs: 0, // PLUMBUS_OUTBOX_IDLE_BACKOFF_MAX_MS; 0 = every tenant plane every poll
  flowPollIntervalMs: 1000, // PLUMBUS_FLOW_POLL_INTERVAL_MS (≥ 30000 with durable queues)
  schedulerPollIntervalMs: 60000, // PLUMBUS_SCHEDULER_POLL_INTERVAL_MS
  scheduleMaxCatchUp: 3, // PLUMBUS_SCHEDULE_MAX_CATCH_UP; runs a catch-up schedule starts per poll
  flowConcurrency: 8, // Opt-in: flow executions processed at once per worker (default: one per poll cycle)
  eventDelivery: {
    retry: { maxAttempts: 3, backoff: "exponential", baseDelayMs: 1000, maxDelayMs: 30000 },
    unrouted: "deadLetter", // default; "acknowledge" is explicit legacy behavior
    ignoredEventTypes: [], // intentionally unhandled event types
  },
}
```

`eventOutboxPump: 'none'` keeps the worker's dispatcher off every plane's `event_outbox` (it still publishes flow dispatch hints from `dispatch_outbox`); `unrouted` and `ignoredEventTypes` only decide what the event worker does with an event the dispatcher already claimed and marked `dispatched`, so they do not stop the framework taking the rows of a host that relays its own outbox. For a choice per plane export `pumpEventOutbox` from `app/server.ts` (`(tenantRef: string | undefined) => boolean`, `undefined` for the pool's own database) or pass it to `createWorkerPool`; it wins over `eventOutboxPump`. `pool.wakeOutbox(tenantRef?)` makes the dispatcher visit a plane on its next poll even while `outboxIdleBackoffMaxMs` backs it off.

`maxAttempts` counts total calls. A capability's `trigger.retry` overrides the pool policy. Legacy event `maxRetries`/`defaultMaxRetries` also count total calls; legacy flow `retry.attempts` counts retries after the initial call. Do not combine aliases. All workers sharing a queue must have compatible consumer registries; these options do not route between specialized pools.

## Optional Peer Dependencies

Install only when your deployment needs them:

| Package | Purpose |
|---------|---------|
| `redis` | Durable shared queues for production / split deployments |
| `@plumbus/mcp` | MCP server and MCP job completion sync in workers |
| `@plumbus/api` | Partner API contract layer |
| `@plumbus/ai-bedrock` | Amazon Bedrock adapter (AWS SDK; not bundled in core) |

```bash
pnpm add 'redis@^4.7.0'
```

Core 0.8 owns the supported cron parser as a dependency; consumers do not install it.

## AI Provider Configuration

### Single Provider (Legacy)

```typescript
interface AIProviderConfig {
  provider: string;        // "openai" | "anthropic" | "bedrock" | …
  apiKey: string;          // openai/anthropic key; "" for bedrock (IAM auth)
  model?: string;
  baseUrl?: string;
  region?: string;         // bedrock
  pricingFilePath?: string; // bedrock — mounted rates JSON
  embeddingModel?: string;  // bedrock
  pricingCacheTtlMs?: number;
  maxTokensPerRequest?: number;
  dailyCostLimit?: number;
  requestTimeout?: number; // default 120_000 ms
  cache?: boolean | { system?: boolean; tools?: boolean; messages?: boolean; key?: string; ttl?: '30m' | '12h' }; // prompt-cache default (single-provider `ai` only)
}

// Accepted by createProviderAdapter — same shape with an optional apiKey, so
// keyless providers need no placeholder. AIProviderConfig is assignable to it.
type AIProviderSlotConfig = Omit<AIProviderConfig, 'apiKey'> & { apiKey?: string };
```

`apiKey` stays required on `AIProviderConfig` so app bootstrap can keep doing:

```typescript
if (config.ai) createOpenAIAdapter({ apiKey: config.ai.apiKey }); // still a `string`
```

Environment variables:

```bash
AI_PROVIDER=openai
AI_API_KEY=sk-...
AI_MODEL=gpt-4o-mini
AI_BASE_URL=
AI_MAX_TOKENS=4096
AI_DAILY_COST_LIMIT=50
AI_REQUEST_TIMEOUT=120000
AI_PROMPT_CACHE=true            # optional — see Prompt caching below
```

### Multi-Provider

Register multiple AI providers and route prompts to the appropriate one.

```typescript
interface AIProvidersConfig {
  defaultProvider: string;
  defaultModel?: string;
  providers: Record<string, AIProviderConfig>;
  promptOverrides?: Record<string, PromptModelOverride>;
  cache?: boolean | { system?: boolean; tools?: boolean; messages?: boolean; key?: string; ttl?: '30m' | '12h' }; // prompt-cache default
}

interface PromptModelOverride {
  provider?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
}
```

Environment variables follow the pattern `AI_{PROVIDER}_*`:

```bash
AI_DEFAULT_PROVIDER=openai
AI_DEFAULT_MODEL=gpt-4o          # fallback model for all prompts
AI_PROMPT_CACHE=true             # optional — Anthropic / Bedrock prompt-cache default

# OpenAI
AI_OPENAI_API_KEY=sk-...
AI_OPENAI_MODEL=gpt-4o-mini
AI_OPENAI_BASE_URL=             # optional — custom endpoint
AI_OPENAI_MAX_TOKENS=4096
AI_OPENAI_DAILY_COST_LIMIT=50
AI_OPENAI_REQUEST_TIMEOUT=120000

# Anthropic
AI_ANTHROPIC_API_KEY=ant-...
AI_ANTHROPIC_MODEL=claude-sonnet-4-20250514
AI_ANTHROPIC_BASE_URL=           # optional — custom endpoint
AI_ANTHROPIC_MAX_TOKENS=4096
AI_ANTHROPIC_DAILY_COST_LIMIT=50
AI_ANTHROPIC_REQUEST_TIMEOUT=120000

# Amazon Bedrock (requires: pnpm add @plumbus/ai-bedrock)
# Auth is IAM / IRSA — no API key. Cost from Price List or mounted file.
AI_BEDROCK_REGION=us-east-1
AI_BEDROCK_MODEL=anthropic.claude-sonnet-4-5-20250929-v1:0
AI_BEDROCK_EMBEDDING_MODEL=amazon.titan-embed-text-v2:0
# AI_BEDROCK_PRICING_FILE=/config/bedrock-pricing.json   # recommended in k8s
# AI_BEDROCK_PRICING_TTL_MS=86400000
# AI_BEDROCK_REQUEST_TIMEOUT=120000
```

`*_REQUEST_TIMEOUT` (whole ms, 1–2147483647), `*_MAX_TOKENS` (whole tokens, ≥ 0), `*_DAILY_COST_LIMIT` (USD, ≥ 0) and `AI_BEDROCK_PRICING_TTL_MS` (whole ms, ≥ 0) take plain numbers, no unit suffixes; anything else (`15m`, `4k`, `abc`) makes `loadConfig()` throw naming the variable. The same holds for `AI_MAX_TOKENS`, `AI_DAILY_COST_LIMIT` and `AI_REQUEST_TIMEOUT` in single-provider mode.

Env discovery supports **`AI_OPENAI_*`**, **`AI_ANTHROPIC_*`**, and **`AI_BEDROCK_*`**. Other `AI_{NAME}_API_KEY` values are ignored with a warning. Wire Ollama / custom providers programmatically via `createOpenAIAdapter` / `createAIService`. Bedrock lives in a separate package because it needs the AWS SDK — see [Amazon Bedrock](../ai/bedrock.md).

### Per-Prompt Overrides

Override model, provider, temperature, or maxTokens for any specific prompt via env vars:

```bash
# Format: PROMPT_{NAME}_{FIELD}
# Name = prompt name with dots replaced by underscores, UPPERCASED
# Fields: PROVIDER, MODEL, TEMPERATURE, MAX_TOKENS

PROMPT_WRITER_WRITE_CHAPTER_PROVIDER=anthropic
PROMPT_WRITER_WRITE_CHAPTER_MODEL=claude-sonnet-4-20250514
PROMPT_INTERVIEW_EXTRACT_METADATA_MODEL=gpt-4o-mini
```

### Model Resolution Chain

When a prompt is invoked, each field (`provider`, `model`, `temperature`, `maxTokens`, `reasoning`, `timeoutMs`) is resolved on its own, first set wins:

1. **Per-call value** (`provider`, `model`, `reasoning`, `timeoutMs` on `generate` / `generateWithUsage` / `streamGenerate`)
2. **Dynamic override** (`ServerConfig.resolveAiOverrides` → `promptOverrides`, keyed by prompt name or env-style key; the name wins)
3. **Per-prompt env override** (`PROMPT_{NAME}_*`)
4. **Prompt definition** (`model` in `definePrompt`) — if set
5. **Defaults** — `resolveAiOverrides` → `defaultModel` / `defaultProvider`, else `AI_DEFAULT_MODEL` / `AI_DEFAULT_PROVIDER`

`resolveAiOverrides` is asked before each `generate`, `generateWithUsage` and `streamGenerate`; `extract`, `classify` and `decide` do not ask it. Simultaneous calls of one tenant share one lookup; calls of different tenants never do, and a call that names no tenant asks for itself, so the hook may answer for the caller's tenant.

A layer decides only the fields it sets, so a dynamic `{ model }` keeps the prompt's env `MAX_TOKENS` and `TIMEOUT_MS`. See [AI integration](../ai/ai-integration.md#configuration-and-model-resolution).

When `aiProviders` is configured in `PlumbusConfig`, it takes precedence over the legacy single `ai` field.

### Prompt caching (core 0.7.9+)

`AI_PROMPT_CACHE` sets the default `cache` option for every Anthropic / Bedrock call. `loadConfig()` stores it as `aiProviders.cache`, and as `ai.cache` in single-provider mode. The API server and workers pass it to `createAIService({ cache })`; a `cache` set on a call (or on `runToolLoop`) overrides it. Slots under `aiProviders.providers` do not read `cache`.

```bash
AI_PROMPT_CACHE=true                   # system prompt + tools
AI_PROMPT_CACHE=system,tools,messages  # any comma-separated subset
AI_PROMPT_CACHE=false                  # off (same as unset)
```

Any other value logs a warning and leaves caching off. What each section marks, and which models skip it, is in [Prompt caching](../ai/ai-integration.md#prompt-caching-anthropic--bedrock).

The OpenAI-only `key` (`prompt_cache_key`) and `ttl` (`'30m' | '12h'`, `prompt_cache_options.ttl`; `'12h'` on the Responses API only) fields (core 0.9.0-beta.4+) have no environment variable; set them in `config/app.config.ts` under `ai.cache` / `aiProviders.cache`, on `createAIService({ cache })`, or per call. See [OpenAI cache key and ttl](../ai/ai-integration.md#openai-cache-key-and-ttl).

### AI security (opt-in)

Classified-field scanning runs only when `aiProviders.security` is set in config or via env vars below. Omit the block to leave AI calls without entity classification checks (capability `access` policies still apply).

```typescript
interface AIProvidersConfig {
  defaultProvider: string;
  providers: Record<string, AIProviderConfig>;
  security?: {
    mode?: "redact" | "block"; // default redact when security is configured
    warnThreshold?: FieldClassification;
    redactThreshold?: FieldClassification;
    entities?: EntityDefinition[]; // auto-populated from registry when security is active
  };
}
```

Environment variables:

```bash
PLUMBUS_TRANSACTIONAL_OUTBOX=false   # disable transactional outbox globally (default: true)
PLUMBUS_TRANSACTION_BEGIN=eager      # open capability transactions before the handler (default: lazy)
PLUMBUS_TRANSACTION_ACQUIRE_TIMEOUT_MS=10000  # bounded wait for a connection to open one (0 = no limit)
PLUMBUS_READ_CEILING=1000            # most rows per repository read without { unbounded: true }
PLUMBUS_READ_CEILING_MODE=warn       # warn | error

AI_SECURITY_MODE=redact
AI_SECURITY_WARN_THRESHOLD=sensitive
AI_SECURITY_REDACT_THRESHOLD=highly_sensitive
```

### Field encryption

Set `PLUMBUS_ENCRYPTION_KEY` (32-byte hex or base64) to enable AES-256-GCM encryption for entity fields marked `encrypted: true`. Without the key, repositories store and return plaintext (legacy behavior).

```bash
PLUMBUS_ENCRYPTION_KEY=$(openssl rand -hex 32)
```

## Auth Configuration

```typescript
interface AuthAdapterConfig {
  provider: string;    // "jwt" | "clerk" | "auth0" | "custom"
  issuer?: string;
  audience?: string;
  jwksUri?: string;
  secret?: string;
}
```

Environment variables:

```bash
AUTH_PROVIDER=jwt
AUTH_ISSUER=https://auth.example.com
AUTH_AUDIENCE=my-api
AUTH_JWKS_URI=https://auth.example.com/.well-known/jwks.json
AUTH_SECRET=
```

## Loading Configuration

```typescript
import { loadAppConfig, loadConfig, validateConfig } from "@plumbus/core";

// Load from environment
const config = loadConfig();

// Load with explicit environment
const productionConfig = loadConfig({ environment: "production" });

// Load with custom env vars
const customEnvConfig = loadConfig({ env: process.env });

// Merge a validated nested override
const prefixedConfig = loadConfig({ queue: { prefix: "myapp" } });

// Load the application file as CLI startup does
const appConfig = await loadAppConfig();

// Validate
const result = validateConfig(config);
if (!result.valid) {
  console.error("Config errors:", result.errors);
}
if (result.warnings.length > 0) {
  console.warn("Config warnings:", result.warnings);
}
```

### ConfigValidationResult

```typescript
interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}
```

## Example Configuration File

```typescript
// config/app.config.ts (or backend/config/app.config.ts in a monorepo)
export default {
  environment: "development",
  database: {
    host: "localhost",
    port: 5432,
    database: "myapp_dev",
    user: "postgres",
    password: "postgres",
    poolSize: 5,
  },
  queue: {
    host: "localhost",
    port: 6379,
    prefix: "myapp",
  },
  auth: {
    provider: "jwt",
    secret: "dev-secret-change-in-production",
  },
  ai: {
    provider: "openai",
    apiKey: process.env["OPENAI_API_KEY"] ?? "",
    model: "gpt-4o-mini",
    dailyCostLimit: 10,
  },
  // Or use multi-provider:
  // aiProviders: {
  //   defaultProvider: "openai",
  //   providers: {
  //     openai: { apiKey: process.env["OPENAI_API_KEY"] ?? "", model: "gpt-4o-mini" },
  //     anthropic: { apiKey: process.env["ANTHROPIC_API_KEY"] ?? "", model: "claude-sonnet-4-20250514" },
  //   },
  // },
  complianceProfiles: ["soc2", "gdpr"],
};
```

## Server Configuration

The `createServer()` function accepts a `ServerConfig`:

```typescript
interface ServerConfig {
  config: PlumbusConfig;
  db: PostgresJsDatabase;
  capabilities: CapabilityRegistry;
  entities: EntityRegistry;
  events: EventRegistry;
  consumers: ConsumerRegistry;
  flows: FlowRegistry;
  translations?: TranslationDefinition[];
  promptRegistry?: PromptRegistry;
  authAdapter?: AuthAdapter;
  logger?: LoggerService;
  host?: string;           // Default: "0.0.0.0"
  port?: number;           // Default: 3000
  trustProxy?: boolean | string | string[]; // no hop count: Fastify 5.12 trusts no proxy for a number
  requestIds?: { expose?: boolean }; // opt-in request ids on answers; default off
  rejectActionsOverGet?: boolean; // refuse action/job capabilities declared GET; default false (warn)
  jobQueue?: EventQueue;
  metrics?: PlumbusMetrics;
  onRoutesRegistered?: (app, routeConfig) => void;
  onCapabilityError?: (info) => void | Promise<void>;
  onProcessError?: (info: ProcessErrorInfo) => void | Promise<void>; // start/dev/worker keep running after it
  classifyProcessError?: (error: unknown) => string | undefined; // names a known-harmless error
  resolveAiOverrides?: (db) => Promise<{ defaultModel?; defaultProvider?; promptOverrides? }>;
  aiOverridesCacheTtlMs?: number; // Default: 0 (every generation runs the resolver itself and keeps its own result)
  onAICostRecorded?: (record, costContext, db) => void | Promise<void>;
  // Told when an audit record of work already done could not be written (final: false while
  // it is retried, true when lost); default an error-level log line. Also `export const
  // onAuditWriteFailure` in app/server.ts (server and worker) and `createWorkerPool({ onAuditWriteFailure })`.
  onAuditWriteFailure?: (failure: AuditWriteFailure) => void; // core 0.9.0-beta.16
  aiProviderConcurrency?: AIProviderConcurrencyConfig;
  resolveAIProviderHeaders?: (context) => Record<string, string> | Promise<Record<string, string>>;
  onAIProviderSpan?: (span: AIProviderSpan) => void | Promise<void>;
  enableStrictStructuredOutputs?: boolean;
  credentials?: CredentialCatalog;
  idempotencyStore?: IdempotencyStore; // for ctx.capabilities.invoke(name, input, { idempotencyKey })
}
```

### Request ids (`requestIds`, opt-in, core 0.9.0-beta.9+)

Off by default: answers are byte-for-byte what they were. `requestIds: { expose: true }` (or `export const requestIds = { expose: true };` from `app/server.ts` for `plumbus dev` / `start`) gives each request one id — the caller's well-formed `x-request-id` / `x-correlation-id`, else a UUID — sent as the `x-request-id` header and as `error.requestId` in every refusal and error body (capability routes, SSE error events, the error handler, and other routes' JSON `{ error }` bodies through an `onSend` hook), and used as Fastify's `reqId`, the audit `correlationId` and `onCapabilityError`'s `requestId`. The option is also on the `routeConfig` given to `onRoutesRegistered`, so `@plumbus/api` 0.4.0-beta.5+ `registerApiRoutes` follows it. Whatever the setting, a malformed caller correlation id is never written to the audit row. See [Request ids](../security/security-model.md#request-ids).

### Actions and jobs served as GET (`rejectActionsOverGet`, opt-in)

An `action` or `job` capability may declare `api.method: 'GET'`, and its core `/api` route then answers `GET`. Cookie CSRF protection (`@plumbus/auth` sessions) covers only POST/PUT/PATCH/DELETE, so a cross-site link or image can trigger such a route with the visitor's session cookie. At startup, `registerAllRoutes` names every such route (`GET /api/<domain>/<kebab-name> (<domain>.<name>)`) in one warning: `[plumbus] Action or job capabilities are exposed via GET (rejectActionsOverGet: false)`. With `rejectActionsOverGet: true` (on `createServer`, on the `routeConfig` given to `registerAllRoutes`, or `export const rejectActionsOverGet = true;` from `app/server.ts` for `plumbus dev` / `start`), startup instead throws a `validation` `PlumbusError` (`metadata.reason: 'action-over-get'`, `metadata.routes`) and no route is registered. `@plumbus/api`'s `registerApiRoutes` has its own option of the same name for the partner surface.

A declared `api.idempotency.required` applies to an action or job route whichever method it is served with; only a `query` served as `GET` skips the key.

### AI provider admission and trace hooks

`aiProviderConcurrency`, `resolveAIProviderHeaders` and `onAIProviderSpan` wrap every real provider attempt made through `ctx.ai` (validation retries and streams included). Export them from `app/server.ts` and `plumbus dev` / `start` / `worker` wire them into the request AI service and the worker pool alike; `createAIService` accepts the same three as `providerConcurrency`, `resolveProviderHeaders` and `onProviderSpan`. The concurrency ceiling is an immediate per-scope admission (provider + tenant + `costContext.serviceArea` unless `resolveScope` says otherwise) shared by every identity-bound service, and saturation throws `ai-provider-concurrency-exhausted` rather than queueing. It applies to API requests as well as to workers, and the API server and the worker pool each count their own calls, also when one process runs both (up to core 0.9.0-beta.31, `plumbus dev` / `start` gave these hooks to the worker pool only). Header resolution feeds `ProviderRequest.transportHeaders` and refuses credential and content-type headers. Span export is best effort: a throwing hook never changes the model-call result. See [AI integration](../ai/ai-integration.md#provider-admission-and-trace-propagation).

### `idempotencyStore`

Store used by `ctx.capabilities.invoke(name, input, { idempotencyKey })` in request handlers. Without one, passing a key throws `IdempotencyConfigError`. Under `plumbus dev`, `plumbus start` and `plumbus mcp serve`, export it from `app/server.ts` — either a store or a factory receiving the app database — and the CLI wires it into request contexts and the MCP server:

```typescript
// app/server.ts
import { createPostgresIdempotencyStore } from "@plumbus/core";

export const idempotencyStore = (db) => createPostgresIdempotencyStore(db);
```

`@plumbus/api` routes take the store separately (`registerApiRoutes(..., { idempotencyStore })`) or inherit `routeConfig.idempotencyStore`. The durable store needs `idempotencyEntity` in the entity list. In production give it its own small pool (`createPostgresIdempotencyStore(drizzle(postgres(url, { max: 2 })))`) so nested keyed calls never wait for a connection held by their parent's transaction; see [the durable store](../core-concepts/idempotency.md#stores). See [Idempotency](../core-concepts/idempotency.md).

### `onBoot` Hook

Export `onBoot` from `app/server.ts` for the app's process setup. It runs once per process in every runtime role — `plumbus dev`, `plumbus start` (`PLUMBUS_RUNTIME_ROLE` `all`, `api`, `worker`) and `plumbus worker` — after the database connects and before the HTTP server or the worker pool starts:

```typescript
import type { AppBootContext } from "@plumbus/core";

export async function onBoot({ role, servesHttp, runsWorkers, config, db, resources, logger }: AppBootContext) {
  installTenantRouter({ db, database: config.database }); // workers resolve tenant planes through it
  if (runsWorkers) startSweeps();
}
```

`resources` carries the `DiscoveredResources` already loaded for this process, so boot setup that needs capability or prompt metadata does not have to run `discoverRuntimeResources()` a second time. A throw stops startup. Use `onRoutesRegistered` only for what needs Fastify or the route configuration (request hooks, extra routes): it runs only in processes that serve HTTP, after `onBoot`, and never in a worker-only process.

### `onShutdown` Hook

Export `onShutdown` from `app/server.ts` to close resources the framework does not own — a tenant router and its pools, extra database clients, SDK clients. `plumbus start` and `plumbus worker` call it once on `SIGTERM` / `SIGINT`, after HTTP has drained and the worker pool has stopped, before queues and the main database close:

```typescript
import type { ShutdownContext } from "@plumbus/core";

export async function onShutdown({ signal, deadlineAt, remainingMs }: ShutdownContext) {
  await tenantRouter.close(); // finish within remainingMs()
}
```

The hook shares `PLUMBUS_SHUTDOWN_TIMEOUT_MS` with the rest of the shutdown; a hook still running at the drain deadline is abandoned and the process exits with code 1 once queues and the database are closed. A throwing hook is logged and the shutdown continues. See [Graceful shutdown](../../packages/plumbus-core/instructions/deployment.md#graceful-shutdown).

### `onCapabilityError` Hook

Optional fire-and-forget callback invoked whenever a capability returns a failure result: from an HTTP route, a flow step, a job, or an event handler. HTTP routes call it **after** the error response is sent, so it never delays the response. In the worker it never changes what happens next: event retries and dead-lettering, the job's failed status, and flow step retries and `onFlowError` run as before. Errors thrown or rejected by the hook are logged (`[plumbus] Hook "onCapabilityError" failed: …`) and never propagate.

Export an `onCapabilityError` function from `app/server.ts` and `plumbus dev`, `plumbus start`, and `plumbus worker` wire it into whichever of the API and the worker pool they run:

```typescript
// app/server.ts
import type { ServerConfig } from "@plumbus/core";

export const onCapabilityError: NonNullable<ServerConfig['onCapabilityError']> = async (info) => {
  // info contains: capabilityName, domain, errorCode, errorMessage,
  //                metadata?, userId?, tenantId?, sourceIp?, userAgent?, db?, source?,
  //                requestId? (HTTP, only under `requestIds: { expose: true }`: the id the
  //                refusal body and x-request-id header carried)
  await writeToMyErrorTable(info);
};
```

The callback additionally exposes **non-enumerable**, in-memory diagnostic properties:

- `originalError?: unknown`: the actual thrown value, including an Error's original stack and
  cause. It is absent for non-throwing validation/access failures and serialized/cached results
  whose exception no longer exists. Do not fabricate a replacement throw-site stack.
- `diagnostics?`: correlation ID, canonical capability call chain, capability kind/version,
  flow/step/worker coordinates when present, and HTTP method/registered route/status or job/event
  identifiers. Event `initiatingActor` comes from the persisted outbox; `userId` still identifies
  the executing service account. Tenant/user IDs retain their existing meanings.

Read these properties explicitly. Spreading or JSON-serializing `info` intentionally does not
copy them. Likewise, failure results, HTTP responses, idempotency records, job failure JSON,
flow checkpoints/history and dead letters do not acquire raw exceptions or stacks. Apps must
apply their privacy policy before forwarding diagnostic data to a shared error tracker.

`onFlowError` also exposes `originalError` and `diagnostics` for the terminal live attempt,
including parallel-branch failures and runner finalization. Its diagnostic coordinates include
correlation, failed operation and the stored definition version/digest when available. Retry
attempts do not retain old errors: the final callback receives the current attempt's error.
An old persisted failure does not gain a stack after a process restart; rerun under authorized
recovery or request a sanitized reproduction fixture instead.

See [agent-readable failure evidence](observability.md#agent-readable-failure-evidence).

The payload type is exported as `CapabilityErrorInfo`. `source` tells you where the capability ran:

| `source` | Where | `userId` / `tenantId` |
|----------|-------|-----------------------|
| `'http'` | Generated HTTP route | The caller; `sourceIp` and `userAgent` come from the request |
| `'flow'` | Flow step (including parallel branches) | The caller stored when the flow started |
| `'job'` | `kind: 'job'` capability run by the worker | The caller stored when the job was queued |
| `'event'` | `kind: 'eventHandler'` capability run by the worker | The handler's first service account (or `event-worker`) and the event's tenant |

`sourceIp` and `userAgent` are always undefined outside HTTP. With tenant data planes,
`db` is the request's resolved database for HTTP failures and the executing unit's
resolved database for worker failures; a flow hook receives the plane selected for
the initiating identity. This also applies to failures of HTTP capabilities using
idempotency. See [Tenant Data Planes](tenant-data-planes.md).

The worker reports each failed attempt. An event handler that fails on all N delivery attempts fires the hook N times before the event is dead-lettered, and a flow step retried through the flow's `retry.attempts` fires once per failed attempt. A failed job fires once: it is marked failed and not run again. A step that fails after its flow was cancelled, or after its lease moved to another worker, is not reported: the engine discards that attempt.

Only failures returned by the capability pipeline are reported: input validation, access policy, handler errors, and invalid output. Rejections before the capability runs are not: HTTP authentication failures, the input and access checks before an HTTP job is queued, the event-handler and job consumers' own payload and access checks, and a flow step that names an unknown capability or a job. Nested `ctx.capabilities.invoke()` calls do not fire the hook. MCP tool calls are not covered either; `@plumbus/mcp` has its own `onCapabilityError`. Neither are routes registered by `@plumbus/api` `registerApiRoutes()`.

`createServer()` covers HTTP routes only. With your own bootstrap, pass the same function to `createWorkerPool({ onCapabilityError })` for flow steps, jobs, and event handlers. Flow steps are reported when `stepDeps` comes from `buildStepDeps()`. Jobs and event handlers are reported when `createWorkerPool()` registers their consumers (`capabilities`, `entities`, and `eventRegistry` set); if you call `registerCapabilityConsumers()` yourself, pass `onCapabilityError` to it.

When the server is already connected to PostgreSQL, the same live Drizzle connection is also passed into framework callbacks and custom route hooks. Consumer apps can use that `db` handle instead of opening a second ad hoc database client from `app/server.ts`.

When `createServer()` is started through `plumbus dev` or `plumbus start`, the framework also binds discovered `app/translations/*` catalogs into each HTTP execution context. That means generated capability routes and custom `app/server.ts` routes can safely call `ctx.translations.t('errors.someKey')` without falling back to the raw translation key.

> **Authentication requirement:** outside development, supply `auth.secret`, a custom `authAdapter`, or an `authenticationRuntime` (for example `@plumbus/auth`). With none configured, staging/production startup fails. Development without authentication wiring is anonymous with a warning; no fallback JWT secret is created.

The server wires capability routes automatically. Event consumers, flow triggers, and entity repositories are the caller's responsibility to wire into the application lifecycle.

```typescript
import { createServer, loadConfig } from "@plumbus/core";

const server = createServer({
  config: loadConfig(),
  db,
  capabilities: capabilityRegistry,
  entities: entityRegistry,
  events: eventRegistry,
  consumers: consumerRegistry,
  flows: flowRegistry,
  promptRegistry,
  port: Number(process.env.PLUMBUS_START_PORT),
});

await server.start();
```

## Worker Pool Configuration

CLI startup (`plumbus dev` / `plumbus start`, role `all`) starts the worker pool when background work is registered. `plumbus worker` runs a dedicated pool; role `api` leaves workers to a separate process. The runtime selects the configured shared backend outside deliberate development/memory mode. The settings below are programmatic `WorkerPoolConfig` options; application files expose `workers.enableScheduler`, `workers.flowConcurrency`, `workers.eventDelivery` and the poll intervals (`workers.outboxPollIntervalMs`, `workers.outboxIdleBackoffMaxMs`, `workers.flowPollIntervalMs`, `workers.schedulerPollIntervalMs`; core 0.9.0-beta.13+, each also an environment variable), while the other pool settings are supplied to `createWorkerPool()` or the documented worker environment variables.

No manual wiring is required. The following config options are available when using `createWorkerPool()` directly:

```typescript
interface WorkerPoolConfig {
  config: PlumbusConfig;
  db: PostgresJsDatabase;
  queue: EventQueue;
  jobsQueue?: EventQueue;
  flowsQueue?: EventQueue;
  queuesDurable?: boolean;
  consumers: ConsumerRegistry;
  flows: FlowRegistry;
  stepDeps: StepExecutorDeps;
  capabilities?: CapabilityRegistry;
  entities?: EntityRegistry;
  createDataService?: (auth?: AuthContext) => DataService;
  eventRegistry?: EventRegistry;
  aiService?: AIService;
  audit?: AuditService;
  logger?: LoggerService;
  metrics?: PlumbusMetrics;
  onMcpJobComplete?: (jobId, result, payload?, error?) => Promise<void>;
  onFlowError?: (info) => void | Promise<void>;
  /** The app's check for ctx.flows calls on another actor's execution (core 0.9.0-beta.10+). */
  authorizeFlowAccess?: AuthorizeFlowAccess;
  onFlowDefinitionUnavailable?: (info: FlowDefinitionUnavailableInfo) => void | Promise<void>;
  onCapabilityError?: (info: CapabilityErrorInfo) => void | Promise<void>;
  onEventDeadLetter?: (info: EventDeadLetterInfo) => void | Promise<void>;
  eventDelivery?: EventDeliveryOptions;
  outboxPollIntervalMs?: number;      // Default: config.workers.outboxPollIntervalMs, else 1000
  outboxIdleBackoffMaxMs?: number;    // Default: config.workers.outboxIdleBackoffMaxMs, else 0 (off)
  schedulerPollIntervalMs?: number;   // Default: config.workers.schedulerPollIntervalMs, else 60000
  scheduleMaxCatchUp?: number;        // Default: config.workers.scheduleMaxCatchUp, else 3
  flowPollIntervalMs?: number;        // Default: config.workers.flowPollIntervalMs, else 1000
  enableDispatcher?: boolean;         // Default: true
  enableEventWorker?: boolean;        // Default: true
  enableScheduler?: boolean;          // Default: true
  enableFlowRunner?: boolean;         // Default: true
  flowLeaseDurationMs?: number;       // Default: 300000 (5 min)
  flowHeartbeatIntervalMs?: number;   // Default: flowLeaseDurationMs / 3
  flowCancelCheckIntervalMs?: number; // Default: 5000 (core 0.9.0-beta.33); 0 = off
  flowClaimBatchSize?: number;        // Default: 50 (claims per runner slot before the next poll)
  flowConcurrency?: number;           // Default: config.workers.flowConcurrency, else 1
  deadLetterSweepIntervalMs?: number; // Default: ten flow polls, at most a minute; 0 = every flow poll. A full batch (100) is followed by another on the next poll
  flowStopTimeoutMs?: number;         // 0.8.9+: max ms to wait for in-flight flow steps during stop() (default: queue.shutdownTimeoutMs or 10000); steps still running are then abandoned and fenced (see workers-and-queues.md#worker-shutdown-and-abandoned-flow-steps)
}
```

Additional hooks (`onQueuesClose`, `redisClient`, `flowsPrefix`, `refreshQueueDepths`, `onFlowStepEnqueue`) are available for durable split deployments — see `packages/plumbus-core/src/worker/bootstrap.ts`. Per-unit data-plane resolution (`dataPlaneResolver`, `listTenantRefs`, `untenantedDataPlane`, `unitDataPlane`, `resolveTenantRef`) is documented in [Tenant Data Planes](tenant-data-planes.md); `plumbus start` / `dev` / `worker` take those from `app/server.ts` exports, and a host that supplies a resolver must not also supply `createDataService`.

The poll intervals take the pool option first, then `config.workers` (which the environment variables `PLUMBUS_OUTBOX_POLL_INTERVAL_MS`, `PLUMBUS_OUTBOX_IDLE_BACKOFF_MAX_MS`, `PLUMBUS_FLOW_POLL_INTERVAL_MS` and `PLUMBUS_SCHEDULER_POLL_INTERVAL_MS` fill), then the default. Under a data-plane resolver every outbox poll visits each listed tenant plane in turn; `outboxIdleBackoffMaxMs` lets planes with an empty outbox be visited less often, at the cost of that much extra latency for the first event on an idle plane. See [Tenant data planes: what polling every tenant costs](tenant-data-planes.md#what-polling-every-tenant-costs-and-how-to-tune-it).

The pool auto-registers a `plumbus:flow-trigger` consumer that maps incoming events to flow starts via `createFlowTriggerHandler`.

### Flow lease tuning

The flow runner uses lease-based row claiming (`FOR UPDATE SKIP LOCKED`) so multiple workers sharing the same database never execute the same step twice. The defaults are suitable for most deployments; tune these only when you have a specific reason to.

- **`flowLeaseDurationMs`** (default `300_000` = 5 min) — Upper bound on how long a worker can hold a claim without heartbeating. If a worker crashes, another worker can reclaim the row after this window elapses. Raise it if you run steps longer than the heartbeat interval can reliably cover (e.g. suspended VMs, long GC pauses); lower it to reduce crash-recovery latency.
- **`flowHeartbeatIntervalMs`** (default `flowLeaseDurationMs / 3`) — How often a running worker automatically extends its lease. The 3× safety margin tolerates two missed ticks before the lease is considered expired.
- **`flowCancelCheckIntervalMs`** (default `5000`; core 0.9.0-beta.33) — How often a running step looks whether another process cancelled its execution or took it over: one primary-key read, no write. It bounds how long a cancelled step keeps calling a model. `0` turns it off; the next heartbeat notices then.
- **`flowClaimBatchSize`** (default `50`) — How many executions one runner slot claims, one after another, before it waits for the next poll. Each claim locks a single execution right before it runs, so nothing waits behind a slow step under a lease.
- **`flowConcurrency`** (default `1`; core 0.9.0-beta.11+) — How many flow executions one worker pool runs at the same time. Set it in `config/app.config.ts` as `workers.flowConcurrency`, with `PLUMBUS_FLOW_CONCURRENCY`, or as the `createWorkerPool({ flowConcurrency })` option (the pool option wins, then the environment, then the file). A whole number from 1 to 256; anything else fails startup. See [Flow runner concurrency](#flow-runner-concurrency).
- **Mixed releases** — A worker that claims an execution it cannot run with its own definitions releases it for another worker instead of failing it, and counts `plumbus_flow_definition_unavailable_total` (see `onFlowDefinitionUnavailable` below).
- **Worker identity** — Each worker auto-generates a unique `workerId` of the form `<hostname>:<pid>:<short-uuid>` via `generateWorkerId()`. The pool does not expose a `workerId` knob on `WorkerPoolConfig`; if you need stable identity for observability, pass a `workerId` directly when constructing the engine with `createFlowEngine()`.

### Flow runner concurrency

The polling flow runner has `flowConcurrency` slots. Each slot claims one execution (`claimNext(1)`), drains it step after step under that claim's lease token, and as soon as it finishes claims the next, without waiting for the other slots or for the poll interval. A long flow therefore holds one slot while the others keep claiming. An idle pool sends one claim query per poll; a slot that claims work starts another free slot, so a burst fills every slot within a few claims. The pool dead-letter sweep runs on a poll tick only when a slot is free, and never beside itself.

Every per-execution guarantee holds per slot: lease fencing with the claim's token, heartbeats while a step runs, the `maxStepsPerCycle` cap (1000 steps per drain), failing the execution through `markFailedFromRunner` when its run throws, releasing an execution whose definition this worker lacks, and the per-execution data plane under a `dataPlaneResolver`. On shutdown, `stop({ deadlineAt })` waits for every slot's running step, logs the ids of all executions it waits for, and releases each one for another worker; executions still running at the deadline are logged by id and abandoned to lease expiry. `pool.flowExecutionsInFlight` lists the executions the slots are draining.

**Default `1`.** One execution at a time per pool, exactly as before the setting existed. Before raising it, check:

- **AI provider concurrency.** `aiProviderConcurrency` refuses a call over its limit (`ai-provider-concurrency-exhausted`); it does not queue it. More flows in parallel can push AI-heavy steps over that limit, and the refused step fails or retries. Keep `flowConcurrency` at or below what the AI limit allows for the flows that call AI at once.
- **Database connections.** Each running step can hold connections from the process pool (`DATABASE_POOL_SIZE`, default 10) for its queries and transactions, plus the heartbeat. Size the pool for `flowConcurrency` steps beside the API (role `all`) and the other workers.
- **Flows that assumed one at a time per process.** Several workers could always run flows at once, so flows should already be safe in parallel; check in-process state that was not.

The queue-driven flow step consumer (durable queues without a `dataPlaneResolver`) is separate: it runs the executions the flows queue wakes, as the queue backend delivers them, and is not counted in `flowConcurrency`.

### `onFlowDefinitionUnavailable` Hook

Core 0.9.0-beta.2+. A worker calls this when it releases a claimed flow execution because it does not have that execution's definition. This happens during a rolling deploy when old and new workers share a database. The execution stays runnable for a worker that has the definition, and is re-claimed and released again about once a minute until one does. Nothing in the database marks the wait, so use this hook to alert an operator.

Export it from `app/server.ts`; `plumbus start` (role `all` or `worker`), `plumbus dev` and `plumbus worker` pass it to the worker pool. With your own bootstrap, pass it to `createWorkerPool({ onFlowDefinitionUnavailable })`.

```typescript
// app/server.ts
import type { FlowDefinitionUnavailableInfo } from "@plumbus/core";

export const onFlowDefinitionUnavailable = async (info: FlowDefinitionUnavailableInfo) => {
  // info: executionId, flowName, reason, workerId, definitionVersion?
  await alertOperators(`Flow ${info.flowName} waits for a worker that has it (${info.reason})`);
};
```

`reason` is one of:

- `flow-not-registered`: this process does not register the flow.
- `compiled-version-missing`: the pinned compiled version is not in this process's compiled registry.
- `compiled-digest-mismatch`: the pinned version is present with a different digest.
- `step-not-found`: with live definitions, the execution's current step is not in this definition.

The hook runs after the worker counts `plumbus_flow_definition_unavailable_total`, once for each release. It is fire-and-forget: a hook that throws or rejects is logged (`onFlowDefinitionUnavailable hook failed`) and never changes the release.



## Core 0.8 configuration resolution

`loadConfig({ queue: { prefix: 'app' } })` applies validated nested overrides. `loadAppConfig()` also imports `config/app.config.ts`/`.js`/`.mjs` (named `config` or default), as used by CLI API/worker/operational startup. Precedence: defaults < file < environment < explicit options; CLI-forced environment wins. Unknown keys are errors.

Queue tuning: `pollIntervalMs`, `visibilityTimeoutSec`, `reclaimIntervalMs`, `startupTimeoutMs`, `operationTimeoutMs`, `shutdownTimeoutMs`, `concurrency`, `url`, `backend`, `prefix`. `QUEUE_PREFIX` works across all three queues. `workers.enableScheduler` (or `PLUMBUS_ENABLE_SCHEDULER=false`) controls scheduler startup. `workers.flowConcurrency` (or `PLUMBUS_FLOW_CONCURRENCY`, default 1) sets how many flow executions one pool runs at once. `workers.eventDelivery` contains `retry`, `unrouted: 'deadLetter' | 'acknowledge'`, and `ignoredEventTypes`. `retry.maxAttempts` counts total calls. `onEventDeadLetter` is an `app/server.ts` worker extension hook.

See [stabilization](../upgrading-stabilization.md) for defaults, legacy retry aliases, migrations, and durable dispatch/replay guarantees.

The CLI wires Redis into API readiness automatically. Custom `createServer` bootstrap can supply `checkQueueReadiness: queues.pingRedis`. Within Redis connection settings, a URL takes precedence over separate host/port credentials. TypeScript config compilation loads lazily when an actual config file is read.

### Optional sampled execution telemetry (unreleased)

`onTelemetrySpan` reports allowlisted request/capability/worker timings and opaque context, without
awaiting network delivery. See [privacy, sampling and required migrations](telemetry.md).
