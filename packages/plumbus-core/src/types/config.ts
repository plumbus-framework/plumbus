import type { AIPromptCacheOption } from '../ai/provider.js';
import type { AISecurityConfig } from '../ai/security.js';
import type { EventDeliveryOptions } from '../events/index.js';
import type { PolicyProfile } from './enums.js';
import type { AIReasoningConfig, ReasoningEffort } from './prompt.js';
import type { AuthContext } from './security.js';

// ── Database Config ──
export interface DatabaseConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl?: boolean;
  /**
   * Pass `ssl` to the PostgreSQL driver (0.8.5+, default false). In 0.8.x the
   * configured `ssl` is NOT applied unless this is true, so existing plaintext
   * deployments keep working; a one-time warning is logged when `ssl` is set
   * without enforcement. Env: `DATABASE_SSL_ENFORCE=true`.
   */
  sslEnforce?: boolean;
  poolSize?: number;
  /**
   * Pass `poolSize` (and optional pool timeouts) to the PostgreSQL driver
   * (0.8.9+, default false). In 0.8.x the configured `poolSize` is NOT applied
   * unless this is true, so existing deployments keep postgres.js's default
   * pool sizing unless they explicitly opt in. Env: `DATABASE_POOL_ENFORCE=true`.
   */
  poolEnforce?: boolean;
  /** Optional idle connection timeout in seconds (applied only when `poolEnforce` is true). */
  poolIdleTimeoutSec?: number;
  /** Optional connection timeout in seconds (applied only when `poolEnforce` is true). */
  poolConnectTimeoutSec?: number;
}

// ── Queue Config ──
export interface QueueConfig {
  host: string;
  port: number;
  password?: string;
  prefix?: string;
  /** Visibility timeout for Redis queue processing recovery (seconds, default 30). */
  visibilityTimeoutSec?: number;
  url?: string;
  backend?: 'memory' | 'redis';
  pollIntervalMs?: number;
  reclaimIntervalMs?: number;
  startupTimeoutMs?: number;
  operationTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  /**
   * Max concurrent deliveries per Redis queue poller (default: 1).
   * When raising above 1 for transactional event handlers that also write audit
   * rows on the outer pool, set `database.poolEnforce: true` and size
   * `database.poolSize` to at least 2× concurrency.
   */
  concurrency?: number;
}

// ── AI Provider Config ──
export interface AIProviderConfig {
  provider: string;
  /**
   * API key for OpenAI / Anthropic.
   *
   * Providers that authenticate some other way (Bedrock uses the AWS
   * credential chain) carry an empty string here. Use
   * {@link AIProviderSlotConfig} when constructing a provider slot by hand —
   * it makes the field optional so keyless providers need no placeholder.
   */
  apiKey: string;
  model?: string;
  baseUrl?: string;
  maxTokensPerRequest?: number;
  dailyCostLimit?: number;
  /** Request timeout in milliseconds for AI provider calls (default: 120_000) */
  requestTimeout?: number;
  /** AWS region for Bedrock (and similar region-scoped providers). */
  region?: string;
  /** Path to a Bedrock normalized pricing JSON file (`AI_BEDROCK_PRICING_FILE`). */
  pricingFilePath?: string;
  /** Default embedding model id (Bedrock Titan, etc.). */
  embeddingModel?: string;
  /** In-memory TTL for auto-downloaded Bedrock Price List rates. */
  pricingCacheTtlMs?: number;
  /**
   * Default prompt caching (`AI_PROMPT_CACHE`) for the single-provider `ai`
   * block. Slots under `aiProviders.providers` ignore it; set `aiProviders.cache`.
   */
  cache?: AIPromptCacheOption;
}

/**
 * A provider slot as accepted by `createProviderAdapter`.
 *
 * Identical to {@link AIProviderConfig} except that `apiKey` is optional,
 * because not every provider authenticates with one — Bedrock uses the AWS
 * credential chain (IAM / IRSA / instance role). Kept separate so that reading
 * `config.ai.apiKey` still yields a `string`; only the factory input is widened.
 */
export type AIProviderSlotConfig = Omit<AIProviderConfig, 'apiKey'> & { apiKey?: string };

// ── Auth Adapter Config ──
export interface AuthAdapterConfig {
  provider: string;
  issuer?: string;
  audience?: string;
  jwksUri?: string;
  secret?: string;
}

// ── Environment ──
export type Environment = 'development' | 'staging' | 'production';

// ── Multi-Provider AI Config ──
export interface AIProvidersConfig {
  /** Which provider to use when a prompt doesn't specify ModelConfig.provider */
  defaultProvider: string;
  /** Default model to use when a prompt doesn't specify one */
  defaultModel?: string;
  /** Provider configs keyed by name (e.g. "openai", "anthropic") */
  providers: Record<string, AIProviderConfig>;
  /** Per-prompt model/provider overrides — keyed by prompt name */
  promptOverrides?: Record<string, PromptModelOverride>;
  /** AI prompt security: entity field classification scanning (default mode: redact) */
  security?: AISecurityConfig;
  /**
   * Default prompt caching for Anthropic / Bedrock calls (`AI_PROMPT_CACHE`).
   * A per-call `cache` overrides it; OpenAI ignores it.
   */
  cache?: AIPromptCacheOption;
}

// ── Prompt Model Override ──
export interface PromptModelOverride {
  provider?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  reasoning?: AIReasoningConfig;
  /** @deprecated Use `reasoning`. */
  reasoningEffort?: ReasoningEffort;
}

// ── MCP agent config ──
export interface McpAgentConfig {
  serviceAccountId: string;
  scopes: string[];
  tenantId?: string;
}

export interface McpConfig {
  agents?: Record<string, McpAgentConfig>;
}

/**
 * MCP server identity sent in the `initialize` result: `serverInfo` (name, version,
 * title, websiteUrl, icons) and `instructions`. Mirrors `McpServerConfig.server` in
 * `@plumbus/mcp`; `plumbus mcp serve` reads it from the `mcpServer` export of
 * app/server.ts. `instructions` may be a function of the caller.
 */
export interface McpServerIdentityConfig {
  name?: string;
  version?: string;
  title?: string;
  websiteUrl?: string;
  icons?: Array<{ src: string; mimeType?: string; sizes?: string[] }>;
  instructions?: string | ((auth: AuthContext) => string | undefined | Promise<string | undefined>);
}

// ── Execution Config ──
export interface ExecutionConfig {
  /**
   * When `false`, disables transactional outbox for all capabilities (global kill switch).
   * Default: `true` (action/eventHandler capabilities run handler + output validation in a DB transaction).
   */
  transactionalOutbox?: boolean;
}

// ── Plumbus Config ──
export interface PlumbusConfig {
  environment: Environment;
  database: DatabaseConfig;
  queue: QueueConfig;
  execution?: ExecutionConfig;
  workers?: {
    eventDelivery?: EventDeliveryOptions;
    enableScheduler?: boolean;
    /**
     * Most runs a `catchUpPolicy: 'catch-up'` schedule starts per poll (default 3); the batch
     * size with `preserveBacklog`. Env: `PLUMBUS_SCHEDULE_MAX_CATCH_UP`.
     */
    scheduleMaxCatchUp?: number;
    /**
     * Opt-in cap on flow executions processed concurrently per worker, across poll cycles and
     * queue wakes. Unset (default): each poll cycle drains its executions one at a time.
     * Lowered to half the PostgreSQL pool when it is larger; set `database.poolEnforce: true`
     * and size `database.poolSize` to at least 2x this value.
     */
    flowConcurrency?: number;
  };
  mcp?: McpConfig;
  /** Single-provider AI config (legacy) */
  ai?: AIProviderConfig & { security?: AISecurityConfig };
  /** Multi-provider AI config — takes precedence over `ai` when set */
  aiProviders?: AIProvidersConfig;
  auth: AuthAdapterConfig;
  complianceProfiles?: (PolicyProfile | string)[];
}
