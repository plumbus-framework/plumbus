// ── Multi-Environment Config Loader ──
// Loads PlumbusConfig from environment variables with defaults per environment.
// Secrets from env vars (never hardcoded in source).

import { mergeConfig, parseConfigOverrides, type ConfigOverrides } from './overrides.js';
import { isValidJwtSecret } from '../auth/index.js';
import { ErrorDocUrls, ErrorHints } from '../errors/hints.js';
import type {
  AIProviderConfig,
  AIProvidersConfig,
  AuthAdapterConfig,
  DatabaseConfig,
  Environment,
  ExecutionConfig,
  PlumbusConfig,
  PromptModelOverride,
  QueueConfig,
} from '../types/config.js';
import type { AICacheConfig, AIPromptCacheOption } from '../ai/provider.js';
import type { AISecurityConfig } from '../ai/security.js';
import { FieldClassification } from '../types/enums.js';
import type { FieldClassification as FieldClassificationType } from '../types/enums.js';

// ── Config Loader ──

export interface ConfigLoadOptions extends ConfigOverrides {
  /** Override environment (default: from PLUMBUS_ENV or NODE_ENV) */
  environment?: Environment;
  /** Custom env source (default: process.env) */
  env?: Record<string, string | undefined>;
}

/** Load PlumbusConfig from environment variables */
export function loadConfig(options?: ConfigLoadOptions): PlumbusConfig {
  const { env, ...overrides } = options ?? {};
  const parsed = parseConfigOverrides(overrides);
  const config = mergeConfig(
    loadEnvironmentConfig({ env, environment: options?.environment }, parsed),
    parsed,
  );
  parseConfigOverrides({ environment: config.environment, queue: config.queue });
  return config;
}

export function loadEnvironmentConfig(
  options?: Pick<ConfigLoadOptions, 'env' | 'environment'>,
  // A file or explicit options can supply the fields needed for provider discovery.
  configured: Pick<ConfigOverrides, 'ai' | 'aiProviders'> = {},
): PlumbusConfig {
  const env = options?.env ?? process.env;

  const environment = (options?.environment ??
    env.PLUMBUS_ENV ??
    (env.NODE_ENV === 'test' ? 'development' : env.NODE_ENV) ??
    'development') as Environment;

  return {
    environment,
    database: loadDatabaseConfig(env, environment),
    queue: loadQueueConfig(env, environment),
    execution: loadExecutionConfig(env),
    ...(env.PLUMBUS_ENABLE_SCHEDULER !== undefined || env.PLUMBUS_SCHEDULE_MAX_CATCH_UP
      ? {
          workers: {
            ...(env.PLUMBUS_ENABLE_SCHEDULER !== undefined
              ? { enableScheduler: env.PLUMBUS_ENABLE_SCHEDULER !== 'false' }
              : {}),
            ...(env.PLUMBUS_SCHEDULE_MAX_CATCH_UP
              ? { scheduleMaxCatchUp: Number(env.PLUMBUS_SCHEDULE_MAX_CATCH_UP) }
              : {}),
          },
        }
      : {}),
    ai: loadAIConfig(env, configured.ai),
    aiProviders: readMultiProviderConfig(env, configured.aiProviders),
    auth: loadAuthConfig(env),
    complianceProfiles: loadComplianceProfiles(env),
  };
}

// ── Execution Config ──

function loadExecutionConfig(env: Record<string, string | undefined>): ExecutionConfig {
  const raw = env.PLUMBUS_TRANSACTIONAL_OUTBOX;
  return {
    transactionalOutbox: raw === undefined ? true : raw !== 'false',
  };
}

// ── Database Config ──

function loadDatabaseConfig(
  env: Record<string, string | undefined>,
  environment: Environment,
): DatabaseConfig {
  const defaults =
    environment === 'development'
      ? {
          host: 'localhost',
          port: 5432,
          database: 'plumbus_dev',
          user: 'postgres',
          password: 'postgres',
        }
      : { host: 'localhost', port: 5432, database: 'plumbus', user: 'plumbus', password: '' };

  const poolIdleTimeoutSec = env.DATABASE_POOL_IDLE_TIMEOUT_SEC
    ? parseInt(env.DATABASE_POOL_IDLE_TIMEOUT_SEC, 10)
    : undefined;
  const poolConnectTimeoutSec = env.DATABASE_POOL_CONNECT_TIMEOUT_SEC
    ? parseInt(env.DATABASE_POOL_CONNECT_TIMEOUT_SEC, 10)
    : undefined;

  return {
    host: env.DATABASE_HOST ?? env.DB_HOST ?? env.PGHOST ?? defaults.host,
    port: parseInt(env.DATABASE_PORT ?? env.DB_PORT ?? env.PGPORT ?? String(defaults.port), 10),
    database: env.DATABASE_NAME ?? env.DB_NAME ?? env.PGDATABASE ?? defaults.database,
    user: env.DATABASE_USER ?? env.DB_USER ?? env.PGUSER ?? defaults.user,
    password: env.DATABASE_PASSWORD ?? env.DB_PASSWORD ?? env.PGPASSWORD ?? defaults.password,
    ssl: env.DATABASE_SSL === 'true' || environment === 'production',
    sslEnforce: env.DATABASE_SSL_ENFORCE === 'true',
    poolSize: parseInt(env.DATABASE_POOL_SIZE ?? (environment === 'production' ? '20' : '5'), 10),
    poolEnforce: env.DATABASE_POOL_ENFORCE === 'true',
    ...(poolIdleTimeoutSec !== undefined && Number.isFinite(poolIdleTimeoutSec)
      ? { poolIdleTimeoutSec }
      : {}),
    ...(poolConnectTimeoutSec !== undefined && Number.isFinite(poolConnectTimeoutSec)
      ? { poolConnectTimeoutSec }
      : {}),
  };
}

// ── Queue Config ──

function loadQueueConfig(
  env: Record<string, string | undefined>,
  environment: Environment,
): QueueConfig {
  return {
    host: env.QUEUE_HOST ?? env.REDIS_HOST ?? 'localhost',
    port: parseInt(env.QUEUE_PORT ?? env.REDIS_PORT ?? '6379', 10),
    password: env.QUEUE_PASSWORD ?? env.REDIS_PASSWORD ?? undefined,
    prefix: env.QUEUE_PREFIX ?? `plumbus:${environment}`,
    url: env.QUEUE_URL ?? env.REDIS_URL,
    backend: env.QUEUE_BACKEND as QueueConfig['backend'],
    ...(env.QUEUE_VISIBILITY_TIMEOUT_SEC
      ? { visibilityTimeoutSec: Number(env.QUEUE_VISIBILITY_TIMEOUT_SEC) }
      : {}),
    ...(env.QUEUE_POLL_INTERVAL_MS ? { pollIntervalMs: Number(env.QUEUE_POLL_INTERVAL_MS) } : {}),
    ...(env.QUEUE_RECLAIM_INTERVAL_MS
      ? { reclaimIntervalMs: Number(env.QUEUE_RECLAIM_INTERVAL_MS) }
      : {}),
    ...(env.QUEUE_STARTUP_TIMEOUT_MS
      ? { startupTimeoutMs: Number(env.QUEUE_STARTUP_TIMEOUT_MS) }
      : {}),
    ...(env.QUEUE_OPERATION_TIMEOUT_MS
      ? { operationTimeoutMs: Number(env.QUEUE_OPERATION_TIMEOUT_MS) }
      : {}),
  };
}

// ── AI Config ──

function loadAIConfig(
  env: Record<string, string | undefined>,
  configured?: ConfigOverrides['ai'],
): PlumbusConfig['ai'] {
  const envKey = env.AI_API_KEY?.trim() ? env.AI_API_KEY : undefined;
  // A lone AI_PROVIDER must not redirect a configured key to a different vendor.
  const provider = (!envKey && configured?.provider) || env.AI_PROVIDER || configured?.provider;
  const apiKey =
    envKey ?? configured?.apiKey ?? (configured?.provider === 'bedrock' ? '' : undefined);

  if (!provider || apiKey === undefined) return undefined;

  return {
    provider,
    apiKey,
    security: loadAiSecurityConfig(env, configured?.security),
    model: env.AI_MODEL ?? undefined,
    baseUrl: env.AI_BASE_URL ?? undefined,
    maxTokensPerRequest: env.AI_MAX_TOKENS ? parseInt(env.AI_MAX_TOKENS, 10) : undefined,
    dailyCostLimit: env.AI_DAILY_COST_LIMIT ? parseFloat(env.AI_DAILY_COST_LIMIT) : undefined,
    requestTimeout: env.AI_REQUEST_TIMEOUT ? parseInt(env.AI_REQUEST_TIMEOUT, 10) : undefined,
    cache: loadPromptCacheConfig(env),
  };
}

const PROMPT_CACHE_SECTIONS = ['system', 'tools', 'messages'] as const;

/**
 * Parse `AI_PROMPT_CACHE`: `true` / `1` (system + tools), `false` / `0`, or a
 * comma-separated list of sections such as `system,messages`.
 */
function loadPromptCacheConfig(
  env: Record<string, string | undefined>,
): AIPromptCacheOption | undefined {
  const raw = env.AI_PROMPT_CACHE?.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  const cache: AICacheConfig = {};
  for (const section of raw.split(',').map((s) => s.trim())) {
    if (!(PROMPT_CACHE_SECTIONS as readonly string[]).includes(section)) {
      console.warn(
        `[plumbus] Invalid AI_PROMPT_CACHE="${raw}" — expected true, false, or a comma-separated list of ${PROMPT_CACHE_SECTIONS.join(', ')}; prompt caching stays off`,
      );
      return undefined;
    }
    cache[section as keyof AICacheConfig] = true;
  }
  return cache;
}

// ── Multi-Provider AI Config ──

const SUPPORTED_AI_PROVIDERS = ['openai', 'anthropic', 'bedrock'] as const;

type SupportedAiProvider = (typeof SUPPORTED_AI_PROVIDERS)[number];

function isSupportedAiProvider(name: string): name is SupportedAiProvider {
  return (SUPPORTED_AI_PROVIDERS as readonly string[]).includes(name);
}

function readOpenAiOrAnthropicConfig(
  env: Record<string, string | undefined>,
  name: 'openai' | 'anthropic',
  configured?: AIProviderConfig,
): AIProviderConfig | undefined {
  const prefix = `AI_${name.toUpperCase()}_`;
  const key = env[`${prefix}API_KEY`];
  const apiKey = key?.trim() ? key : configured?.apiKey;
  // An empty key is a placeholder line, not a configured provider — building a
  // slot from it would fail createProviderAdapter's boot-time key validation.
  if (!apiKey?.trim()) return undefined;

  const maxTokensRaw = env[`${prefix}MAX_TOKENS`];
  const dailyCostRaw = env[`${prefix}DAILY_COST_LIMIT`];
  const timeoutRaw = env[`${prefix}REQUEST_TIMEOUT`];

  return {
    provider: name,
    apiKey,
    model: env[`${prefix}MODEL`] ?? undefined,
    baseUrl: env[`${prefix}BASE_URL`] ?? undefined,
    maxTokensPerRequest: maxTokensRaw != null ? parseInt(maxTokensRaw, 10) : undefined,
    dailyCostLimit: dailyCostRaw != null ? parseFloat(dailyCostRaw) : undefined,
    requestTimeout: timeoutRaw != null ? parseInt(timeoutRaw, 10) : undefined,
  };
}

function readBedrockConfig(
  env: Record<string, string | undefined>,
  configured?: AIProviderConfig,
): AIProviderConfig | undefined {
  const region =
    env.AI_BEDROCK_REGION ||
    (env.AI_BEDROCK_ENABLED === '1' || env.AI_BEDROCK_ENABLED === 'true'
      ? (env.AWS_REGION ?? env.AWS_DEFAULT_REGION)
      : undefined) ||
    configured?.region;
  if (!region && !configured) return undefined;

  const maxTokensRaw = env.AI_BEDROCK_MAX_TOKENS;
  const dailyCostRaw = env.AI_BEDROCK_DAILY_COST_LIMIT;
  const timeoutRaw = env.AI_BEDROCK_REQUEST_TIMEOUT;
  const ttlRaw = env.AI_BEDROCK_PRICING_TTL_MS;

  return {
    provider: 'bedrock',
    // Bedrock authenticates through the AWS credential chain (IAM / IRSA /
    // instance role), never an API key. The slot carries an empty string so
    // that `AIProviderConfig.apiKey` stays a required `string` for readers.
    apiKey: '',
    region,
    model: env.AI_BEDROCK_MODEL ?? undefined,
    embeddingModel: env.AI_BEDROCK_EMBEDDING_MODEL ?? undefined,
    pricingFilePath: env.AI_BEDROCK_PRICING_FILE ?? undefined,
    maxTokensPerRequest: maxTokensRaw != null ? parseInt(maxTokensRaw, 10) : undefined,
    dailyCostLimit: dailyCostRaw != null ? parseFloat(dailyCostRaw) : undefined,
    requestTimeout: timeoutRaw != null ? parseInt(timeoutRaw, 10) : undefined,
    pricingCacheTtlMs: ttlRaw != null ? parseInt(ttlRaw, 10) : undefined,
  };
}

function readProviderConfig(
  env: Record<string, string | undefined>,
  name: SupportedAiProvider,
  configured?: AIProviderConfig,
): AIProviderConfig | undefined {
  if (name === 'bedrock') return readBedrockConfig(env, configured);
  return readOpenAiOrAnthropicConfig(env, name, configured);
}

/** Load openai + anthropic + bedrock provider slots from env. */
export function loadMultiProviderConfig(
  env: Record<string, string | undefined>,
): AIProvidersConfig | undefined {
  return readMultiProviderConfig(env);
}

function readMultiProviderConfig(
  env: Record<string, string | undefined>,
  configured?: Partial<AIProvidersConfig>,
): AIProvidersConfig | undefined {
  const defaultProvider = env.AI_DEFAULT_PROVIDER || configured?.defaultProvider;
  if (!defaultProvider) return undefined;

  const providers: Record<string, AIProviderConfig> = {};
  for (const name of SUPPORTED_AI_PROVIDERS) {
    const config = readProviderConfig(env, name, configured?.providers?.[name]);
    if (config) {
      providers[name] = config;
    }
  }

  // Warn on deprecated dynamic provider env keys (except known slots)
  for (const key of Object.keys(env)) {
    const match = /^AI_([A-Z][A-Z0-9_]*)_API_KEY$/.exec(key);
    if (match?.[1] != null) {
      const name = match[1].toLowerCase();
      if (!isSupportedAiProvider(name)) {
        console.warn(
          `[plumbus] Ignoring ${key}: ${ErrorHints.aiProviderEnv} (${ErrorDocUrls.aiIntegration})`,
        );
      }
    }
  }

  if (!Object.keys(providers).length && !Object.keys(configured?.providers ?? {}).length)
    return undefined;

  return {
    defaultProvider,
    defaultModel: env.AI_DEFAULT_MODEL ?? undefined,
    providers,
    promptOverrides: loadPromptOverrides(env),
    security: loadAiSecurityConfig(env, configured?.security),
    cache: loadPromptCacheConfig(env),
  };
}

function parseFieldClassificationEnv(
  raw: string | undefined,
  envName: string,
): FieldClassificationType | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const values = Object.values(FieldClassification) as string[];
  if (!values.includes(trimmed)) {
    console.warn(
      `[plumbus] Invalid ${envName}="${trimmed}" — expected one of: ${values.join(', ')}`,
    );
    return undefined;
  }
  return trimmed as FieldClassificationType;
}

function loadAiSecurityConfig(
  env: Record<string, string | undefined>,
  configured?: AISecurityConfig,
): AISecurityConfig | undefined {
  const modeRaw = env.AI_SECURITY_MODE?.trim().toLowerCase();
  const warnThreshold = parseFieldClassificationEnv(
    env.AI_SECURITY_WARN_THRESHOLD,
    'AI_SECURITY_WARN_THRESHOLD',
  );
  const redactThreshold = parseFieldClassificationEnv(
    env.AI_SECURITY_REDACT_THRESHOLD,
    'AI_SECURITY_REDACT_THRESHOLD',
  );

  if (!modeRaw && !warnThreshold && !redactThreshold) {
    return undefined;
  }

  if (modeRaw && modeRaw !== 'block' && modeRaw !== 'redact') {
    console.warn(
      `[plumbus] Invalid AI_SECURITY_MODE="${modeRaw}" — expected "block" or "redact"; defaulting to "redact"`,
    );
  }

  return {
    mode: modeRaw ? (modeRaw === 'block' ? 'block' : 'redact') : (configured?.mode ?? 'redact'),
    warnThreshold,
    redactThreshold,
  };
}

// \u2500\u2500 Prompt Model Overrides \u2500\u2500

/** Scan for PROMPT_{NAME}_* env vars and build per-prompt model overrides */
export function loadPromptOverrides(
  env: Record<string, string | undefined>,
): Record<string, PromptModelOverride> | undefined {
  const overrides: Record<string, PromptModelOverride> = {};

  // Scan for PROMPT_{NAME}_PROVIDER or PROMPT_{NAME}_MODEL patterns
  const promptNames = new Set<string>();
  for (const key of Object.keys(env)) {
    const match = /^PROMPT_([A-Z][A-Z0-9_]*)_(PROVIDER|MODEL|TEMPERATURE|MAX_TOKENS)$/.exec(key);
    if (match?.[1] != null) {
      promptNames.add(match[1].toLowerCase());
    }
  }

  for (const name of promptNames) {
    const prefix = `PROMPT_${name.toUpperCase()}_`;
    const tempRaw = env[`${prefix}TEMPERATURE`];
    const maxTokensRaw = env[`${prefix}MAX_TOKENS`];

    overrides[name] = {
      provider: env[`${prefix}PROVIDER`] ?? undefined,
      model: env[`${prefix}MODEL`] ?? undefined,
      temperature: tempRaw != null ? parseFloat(tempRaw) : undefined,
      maxTokens: maxTokensRaw != null ? parseInt(maxTokensRaw, 10) : undefined,
    };
  }

  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

// ── Auth Config ──

function loadAuthConfig(env: Record<string, string | undefined>): AuthAdapterConfig {
  return {
    provider: env.AUTH_PROVIDER ?? 'jwt',
    issuer: env.AUTH_ISSUER ?? undefined,
    audience: env.AUTH_AUDIENCE ?? undefined,
    jwksUri: env.AUTH_JWKS_URI ?? undefined,
    secret: env.AUTH_SECRET ?? undefined,
  };
}

// ── Compliance Profiles ──

function loadComplianceProfiles(env: Record<string, string | undefined>): string[] | undefined {
  const raw = env.PLUMBUS_COMPLIANCE_PROFILES;
  if (!raw) return undefined;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// ── Config Validation ──

export interface ConfigValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/** Validate a PlumbusConfig for completeness and correctness */
export function validateConfig(config: PlumbusConfig): ConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // Database
  if (!config.database.host) errors.push('database.host is required');
  if (!config.database.database) errors.push('database.database is required');
  if (!config.database.user) errors.push('database.user is required');
  if (config.environment === 'production' && !config.database.password) {
    errors.push('database.password is required in production');
  }
  if (config.environment === 'production' && !config.database.ssl) {
    warnings.push('database.ssl should be enabled in production');
  }

  // Auth
  const devPlaceholderSecrets = [
    'development-secret',
    'development-secret-placeholder-32chars-min',
  ];
  if (
    config.environment === 'production' &&
    config.auth.secret != null &&
    devPlaceholderSecrets.includes(config.auth.secret)
  ) {
    errors.push('auth.secret must be changed from default in production');
  }
  if (config.environment === 'production' && !config.auth.secret && !config.auth.jwksUri) {
    if (config.auth.provider === 'custom') {
      warnings.push(
        "auth.provider is 'custom' — the server must supply an authAdapter or authenticationRuntime",
      );
    } else {
      errors.push('auth.secret or auth.jwksUri is required in production');
    }
  }

  if (config.auth.secret != null && !isValidJwtSecret(config.auth.secret)) {
    errors.push(
      'auth.secret must be at least 32 non-padding characters and must not be a development placeholder',
    );
  }

  // AI (optional but validate if present)
  if (config.ai) {
    if (!config.ai.apiKey) errors.push('ai.apiKey is required when AI is configured');
    if (!config.ai.provider) errors.push('ai.provider is required when AI is configured');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
