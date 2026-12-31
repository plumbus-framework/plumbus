import type { DecisionRuntimeConfig } from '@plumbus/ai-decision/types';
import type { AISpendLimiter } from '../ai/spend/types.js';
// ── Fastify Server Bootstrap ──
// Wires together all runtime components into a running Fastify server:
// config loading, database, queue, registries, routes, auth, audit, health check.

import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AICostRecord } from '../ai/cost-tracker.js';
import { createCostTracker } from '../ai/cost-tracker.js';
import { type AIServiceConfig, createAIService, singleProviderConfig } from '../ai/index.js';
import type { PromptRegistry } from '../ai/prompt-registry.js';
import { createProviderAdapter } from '../ai/provider.js';
import { buildAISecurityConfig } from '../ai/security.js';
import type { RouteGeneratorConfig } from '../api/route-generator.js';
import { registerAllRoutes } from '../api/route-generator.js';
import {
  type BatchedAuditWriter,
  type BatchedAuditWriterOptions,
  createBatchedAuditWriter,
  createDatabaseAuditWriter,
  databaseErrorCode,
} from '../audit/index.js';
import type { AuthAdapter } from '../auth/adapter.js';
import { createJwtAdapter } from '../auth/adapter.js';
import { resolveEncryptionKey } from '../data/field-encryption.js';
import type { EntityRegistry } from '../data/registry.js';
import { DataValidationError } from '../errors/data-errors.js';
import { logHookError } from '../errors/hook-log.js';
import { GENERIC_INTERNAL_MESSAGE } from '../errors/http.js';
import type { ConsumerRegistry } from '../events/consumer-registry.js';
import type { EventQueue } from '../events/queue.js';
import type { EventRegistry } from '../events/registry.js';
import type { CapabilityErrorInfo } from '../execution/capability-error-hook.js';
import { buildCapabilityRuntimeDeps } from '../execution/capability-invocation.js';
import type { CapabilityRegistry } from '../execution/capability-registry.js';
import { wireContextDependencies } from '../execution/context-deps.js';
import type { ContextDependencies } from '../execution/context-factory.js';
import {
  createInvocationEmitScope,
  resolveInvocationCausationId,
} from '../execution/invocation-emit-scope.js';
import { createFlowEngine } from '../flows/engine.js';
import { createFlowService } from '../flows/flow-service.js';
import type { FlowRegistry } from '../flows/registry.js';
import { assertTransactionalIdempotency, type IdempotencyStore } from '../idempotency/index.js';
import { createJobDispatchService } from '../jobs/job-dispatch-service.js';
import { registerJobStatusRoute } from '../jobs/routes.js';
import { JobExecutionSource } from '../jobs/schema.js';
import type { PlumbusMetrics } from '../observability/metrics.js';
import { createStructuredLogger, withLogMasking } from '../observability/metrics.js';
import {
  warnAiSecurityBlockMode,
  warnEncryptedFieldsWithoutKey,
} from '../runtime/startup-warnings.js';
import { createTranslationService, TranslationRegistry } from '../translations/index.js';
import type { AuditWriter } from '../types/audit.js';
import type { AIProvidersConfig, PlumbusConfig } from '../types/config.js';
import type { AICostContext, AIService, LoggerService } from '../types/context.js';
import type { AuthContext } from '../types/security.js';
import type { TranslationDefinition } from '../types/translation.js';
import type { HttpAuthenticationRuntime } from './authentication-runtime.js';
import { createFastify } from './fastify.js';

// ── Server Config ──

const denyAllAuthAdapter: AuthAdapter = {
  authenticate: async () => null,
};

export interface ServerConfig {
  /** Durable queue readiness probe supplied by runtime bootstrap. */
  checkQueueReadiness?: () => Promise<void>;
  /** Plumbus framework config */
  config: PlumbusConfig;
  /** Database connection (caller provides; server does not own connection lifecycle) */
  db: PostgresJsDatabase;
  /** Pre-populated registries */
  capabilities: CapabilityRegistry;
  entities: EntityRegistry;
  events: EventRegistry;
  consumers: ConsumerRegistry;
  flows: FlowRegistry;
  /** Discovered translation definitions from app/translations */
  translations?: TranslationDefinition[];
  /** Optional prompt registry for AI schema validation */
  promptRegistry?: PromptRegistry;
  /** Registered decision providers, named definitions, and optional shared AI budget. */
  decisions?: DecisionRuntimeConfig;
  /** Optional custom auth adapter (default: JWT from config) */
  authAdapter?: AuthAdapter;
  /** Optional session/OIDC authentication runtime, e.g. from @plumbus/auth */
  authenticationRuntime?: HttpAuthenticationRuntime;
  /**
   * Idempotency store for `ctx.capabilities.invoke(name, input, { idempotencyKey })` in
   * request handlers (e.g. `createPostgresIdempotencyStore(db)`). Without one, passing a key
   * throws `IdempotencyConfigError`. Pass the same store to `registerApiRoutes` and the MCP
   * server so a key is honored across transports.
   */
  idempotencyStore?: IdempotencyStore;
  /**
   * Hard AI spending limits for every call through `ctx.ai`, e.g.
   * `createPostgresSpendLimiter(db, { limits })`. Give the workers the same one.
   */
  aiSpendLimiter?: AISpendLimiter;
  /**
   * Optional shared AuditWriter for HTTP request audit records (e.g., `createBatchedAuditWriter(db)`).
   * When omitted (and `audit.batched` is not enabled), a single synchronous
   * `createDatabaseAuditWriter(db)` instance is reused across requests so default per-request
   * durability is unchanged. If a caller-supplied writer exposes `flush()` (or `close()`),
   * `server.stop()` drains it cleanly during shutdown.
   */
  auditWriter?: AuditWriter;
  /**
   * Optional audit configuration used when `auditWriter` is not provided directly.
   * Set `batched: true` or pass `BatchedAuditWriterOptions` to use a server-owned
   * `createBatchedAuditWriter(db, ...)` that is automatically closed on `server.stop()`.
   */
  audit?: {
    batched?: boolean | BatchedAuditWriterOptions;
  };
  /** Optional custom logger */
  logger?: LoggerService;
  /** Fastify listen host (default: "0.0.0.0") */
  host?: string;
  /** Fastify listen port (default: 3000) */
  port?: number;
  /**
   * Trust proxy for X-Forwarded-For / X-Forwarded-Proto headers. Passed to Fastify's trustProxy option.
   * Prefer proxy addresses/CIDRs (`'10.0.0.0/8'`, `['127.0.0.1']`) or `true`. A hop count (`number`)
   * is still accepted for compatibility, but Fastify 5.12+ treats it as "trust no proxy" (hop counts
   * cannot verify the immediate peer), so Plumbus logs a warning when one is passed.
   */
  trustProxy?: boolean | string | string[] | number;
  /** Jobs queue for async kind: 'job' capabilities (when API wires jobQueue). */
  jobQueue?: EventQueue;
  /** Expose Prometheus metrics at GET /metrics (colocated role=all deployments). */
  metrics?: PlumbusMetrics;
  /** Called after all capability routes are registered. Use to add custom routes (e.g. streaming). */
  onRoutesRegistered?: (app: FastifyInstance, routeConfig: RouteGeneratorConfig) => void;
  /**
   * Called when a capability execution fails with a non-success result.
   * Use to log errors to a system log table, send alerts, etc.
   * Runs after the error response has been sent — exceptions are caught and logged.
   * Covers HTTP routes (`source: 'http'`); pass the same hook to `createWorkerPool`
   * for flow steps, jobs, and event handlers. `plumbus dev`, `start`, and `worker`
   * pass the `app/server.ts` export to whichever of the two they run.
   */
  onCapabilityError?: (info: CapabilityErrorInfo) => void | Promise<void>;
  /**
   * Called on uncaught exceptions, unhandled rejections, and Fastify-level errors.
   * Use to log process-level crashes that bypass capability/flow hooks.
   * The `source` field indicates origin: 'uncaughtException', 'unhandledRejection', 'fastify', or 'startup'.
   */
  onProcessError?: (info: {
    source: 'uncaughtException' | 'unhandledRejection' | 'fastify' | 'startup';
    message: string;
    stack?: string;
    metadata?: Record<string, unknown>;
    db?: PostgresJsDatabase;
  }) => void | Promise<void>;
  /**
   * Optional async hook to resolve AI config overrides dynamically (e.g. from DB).
   * Called before each AI generate/stream call. The framework passes the DB connection.
   * Return default model/provider and per-prompt overrides.
   * Merges with (and takes priority over) env-based config.
   */
  resolveAiOverrides?: (db: PostgresJsDatabase) => Promise<{
    defaultModel?: string;
    defaultProvider?: string;
    promptOverrides?: Record<
      string,
      {
        provider?: string;
        model?: string;
        temperature?: number;
        maxTokens?: number;
        reasoning?: import('../types/prompt.js').AIReasoningConfig;
        /** @deprecated Use `reasoning`. */
        reasoningEffort?: import('../types/prompt.js').ReasoningEffort;
      }
    >;
  }>;
  /**
   * Optional TTL in milliseconds to cache results from `resolveAiOverrides` across
   * sequential AI calls and `withContext()` clones (default: `0`, no cross-call TTL cache).
   * A positive TTL also shares concurrent lookups. Leave it at zero for
   * caller-specific overrides. Errors are never cached.
   */
  aiOverridesCacheTtlMs?: number;
  /**
   * Called after every AI invocation completes (success or failure) and the
   * in-memory cost tracker has been updated. Use this to persist a ledger
   * row per AI call — the `record` carries `status: 'success' | 'failed'`
   * plus typed structured-output failures (`'refused'`, `'incomplete'`)
   * so sunk provider-side spend on failed retries is visible to billing.
   * The framework passes the DB connection. Hook errors are logged but
   * never propagate to the caller.
   */
  onAICostRecorded?: (
    record: AICostRecord,
    costContext: AICostContext | undefined,
    db: PostgresJsDatabase,
  ) => void | Promise<void>;
  /** Enable provider-side constrained decoding for registered prompt output schemas. */
  enableStrictStructuredOutputs?: boolean;
}

// ── Server Instance ──

export interface PlumbusServer {
  /** Underlying Fastify instance */
  app: FastifyInstance;
  /** Start listening */
  start(): Promise<string>;
  /** Graceful shutdown */
  stop(): Promise<void>;
}

/** Create and configure a Plumbus Fastify server */
export function createServer(serverConfig: ServerConfig): PlumbusServer {
  const {
    config,
    db,
    capabilities,
    entities,
    events,
    consumers,
    flows,
    host = '0.0.0.0',
    port = 3000,
    trustProxy,
  } = serverConfig;

  const logger = serverConfig.logger ?? createConsoleLogger(config.environment);
  const translationRegistry = new TranslationRegistry();
  translationRegistry.registerAll(serverConfig.translations ?? []);
  const defaultLocale = serverConfig.translations?.[0]?.defaultLocale ?? 'en';
  const supportedLocales = translationRegistry.getSupportedLocales();
  const resolvedSupportedLocales = supportedLocales.length > 0 ? supportedLocales : [defaultLocale];
  const maskKeys = entities.getMaskedFieldNames();
  const maskKeySet: ReadonlySet<string> | undefined =
    maskKeys.length > 0 ? new Set(maskKeys) : undefined;
  const capRuntime = buildCapabilityRuntimeDeps(capabilities);
  const encryptionKey = resolveEncryptionKey();
  warnEncryptedFieldsWithoutKey(entities, encryptionKey, logger);
  warnAiSecurityBlockMode(config, logger);

  // Auth adapter
  if (
    !config.auth.secret &&
    config.environment !== 'development' &&
    !serverConfig.authAdapter &&
    !serverConfig.authenticationRuntime
  ) {
    throw new Error(
      'auth.secret is required outside development — refusing to start with no secret',
    );
  }
  const useDefaultJwtAdapter =
    !serverConfig.authAdapter && !serverConfig.authenticationRuntime && Boolean(config.auth.secret);
  if (!config.auth.secret && !serverConfig.authAdapter && !serverConfig.authenticationRuntime) {
    logger.warn(
      'No auth.secret configured — development requests are anonymous; configure AUTH_SECRET for JWT authentication.',
    );
  }
  const authAdapter =
    serverConfig.authAdapter ??
    (useDefaultJwtAdapter
      ? createJwtAdapter({
          secret: config.auth.secret ?? '',
          issuer: config.auth.issuer,
          audience: config.auth.audience,
        })
      : denyAllAuthAdapter);

  if (typeof trustProxy === 'number') {
    logger.warn(
      `trustProxy is a hop count (${trustProxy}). Fastify 5.12+ ignores hop counts and trusts no proxy, so X-Forwarded-* headers are not used. Set trustProxy (or TRUST_PROXY) to the proxy addresses/CIDRs, or true.`,
    );
  }

  // Fastify instance
  const app = createFastify({
    logger:
      config.environment !== 'production'
        ? {
            level: config.environment === 'development' ? 'debug' : 'info',
          }
        : {
            level: 'info',
          },
    // Fastify 5.12 types drop `number`; at runtime a number is still accepted and trusts no proxy.
    ...(trustProxy != null && { trustProxy: trustProxy as boolean | string | string[] }),
  });

  // Health check endpoint
  app.get('/health', async () => {
    const authHealth = serverConfig.authenticationRuntime?.describeHealth?.();
    return {
      status: 'ok',
      environment: config.environment,
      timestamp: new Date().toISOString(),
      capabilities: capabilities.getAll().length,
      ...(authHealth ? { components: { auth: authHealth } } : {}),
    };
  });

  // Readiness check (verifies DB is reachable)
  app.get('/ready', async (_req, reply) => {
    try {
      await db.execute(sql`SELECT 1`);
      try {
        await serverConfig.checkQueueReadiness?.();
      } catch {
        reply.status(503);
        return { status: 'not_ready', reason: 'queue unavailable' };
      }
      return { status: 'ready' };
    } catch {
      reply.status(503);
      return { status: 'not_ready', reason: 'database unavailable' };
    }
  });

  if (serverConfig.metrics) {
    app.get('/metrics', async () => serverConfig.metrics?.registry.serialize());
  }

  // AI service wiring
  let aiService: AIService | undefined;

  // Adapt the consumer-facing `onAICostRecorded(record, ctx, db)` into the
  // inner AI-service-level `OnAICostRecorded(record, ctx)` contract by
  // pre-binding the DB. Undefined passes through unchanged.
  const onAICostRecordedAdapter = serverConfig.onAICostRecorded
    ? (record: AICostRecord, costContext: AICostContext | undefined) =>
        serverConfig.onAICostRecorded?.(record, costContext, db)
    : undefined;

  if (config.aiProviders) {
    // Multi-provider setup
    const providerAdapters: Record<string, ReturnType<typeof createProviderAdapter>> = {};
    for (const [name, provCfg] of Object.entries(config.aiProviders.providers)) {
      providerAdapters[name] = createProviderAdapter(name, provCfg);
    }
    const costTracker = createCostTracker({
      ...sharedProviderBudget(config.aiProviders),
      ...serverConfig.decisions?.budget,
    });
    const aiServiceConfig: AIServiceConfig = {
      providers: providerAdapters,
      decisions: serverConfig.decisions,
      defaultProvider: config.aiProviders.defaultProvider,
      defaultModel: config.aiProviders.defaultModel,
      costTracker,
      spendLimiter: serverConfig.aiSpendLimiter,
      promptRegistry: serverConfig.promptRegistry,
      promptOverrides: config.aiProviders.promptOverrides
        ? { ...config.aiProviders.promptOverrides }
        : undefined,
      onAICostRecorded: onAICostRecordedAdapter,
      enableStrictStructuredOutputs: serverConfig.enableStrictStructuredOutputs,
      cache: config.aiProviders.cache,
      security: buildAISecurityConfig(
        entities.getAllEntities(),
        config.aiProviders.security ?? (serverConfig.decisions ? {} : undefined),
      ),
    };
    aiService = createAIService(aiServiceConfig);

    // Wrap AI service with dynamic prompt overrides resolver
    if (serverConfig.resolveAiOverrides) {
      aiService = wrapAIServiceWithDynamicOverrides(
        aiService,
        aiServiceConfig,
        serverConfig.resolveAiOverrides,
        db,
        serverConfig.aiOverridesCacheTtlMs !== undefined
          ? { cacheTtlMs: serverConfig.aiOverridesCacheTtlMs }
          : undefined,
      );
    }

    logger.info(
      `AI service configured with ${Object.keys(providerAdapters).length} providers (default: ${config.aiProviders.defaultProvider})`,
    );
  } else if (config.ai) {
    // Single-provider setup (legacy)
    const adapter = createProviderAdapter(config.ai.provider, config.ai);
    const costTracker = createCostTracker({
      maxTokensPerRequest: config.ai.maxTokensPerRequest,
      dailyCostLimit: config.ai.dailyCostLimit,
      ...serverConfig.decisions?.budget,
    });
    aiService = createAIService(
      singleProviderConfig(adapter, {
        decisions: serverConfig.decisions,
        security: buildAISecurityConfig(
          entities.getAllEntities(),
          config.ai.security ?? (serverConfig.decisions ? {} : undefined),
        ),
        costTracker,
        spendLimiter: serverConfig.aiSpendLimiter,
        promptRegistry: serverConfig.promptRegistry,
        onAICostRecorded: onAICostRecordedAdapter,
        enableStrictStructuredOutputs: serverConfig.enableStrictStructuredOutputs,
        cache: config.ai.cache,
      }),
    );
    logger.info(`AI service configured with single provider: ${config.ai.provider}`);
  }

  if (!aiService && serverConfig.decisions) {
    aiService = createAIService({
      providers: {},
      defaultProvider: '',
      decisions: serverConfig.decisions,
      costTracker: createCostTracker(serverConfig.decisions.budget),
      spendLimiter: serverConfig.aiSpendLimiter,
      onAICostRecorded: onAICostRecordedAdapter,
      security: buildAISecurityConfig(
        entities.getAllEntities(),
        config.aiProviders?.security ?? {},
      ),
    });
  }

  const ownedBatchedAuditWriter: BatchedAuditWriter | undefined =
    !serverConfig.auditWriter && serverConfig.audit?.batched
      ? createBatchedAuditWriter(db, {
          // Error text can contain audited values, so only the code is logged.
          onError: (error, droppedCount) =>
            logger.error('Audit records were lost', {
              droppedCount,
              error:
                databaseErrorCode(error) ?? (error instanceof Error ? error.name : typeof error),
            }),
          ...(typeof serverConfig.audit.batched === 'object' ? serverConfig.audit.batched : {}),
        })
      : undefined;
  const auditWriter: AuditWriter =
    serverConfig.auditWriter ?? ownedBatchedAuditWriter ?? createDatabaseAuditWriter(db);

  // Route generator config
  const requestFlowEngine = createFlowEngine({
    db,
    registry: flows,
    stepDeps: {
      async executeCapability() {
        return {
          success: false,
          error: 'Flow execution is worker-owned in HTTP server bootstrap',
        };
      },
      evaluateCondition() {
        return false;
      },
    },
  });

  const routeConfig: RouteGeneratorConfig = {
    db,
    authAdapter,
    requestAuthenticator: serverConfig.authenticationRuntime?.authenticator,
    defaultLocale,
    supportedLocales: resolvedSupportedLocales,
    createDependencies: (auth: AuthContext, options?): ContextDependencies => {
      const invocationEmitScope = createInvocationEmitScope();
      const locale = options?.locale ?? defaultLocale;
      const requestLogger = serverConfig.logger
        ? withLogMasking(serverConfig.logger, maskKeySet)
        : createStructuredLogger({
            component: 'capability',
            tenantId: auth.tenantId,
            actorId: auth.userId,
            maskKeys: maskKeySet,
          });
      return wireContextDependencies(
        {
          db,
          auth,
          entities,
          events,
          auditWriter,
          bypassTenantScope: options?.bypassTenantScope,
          getCausationId: () => resolveInvocationCausationId(invocationEmitScope),
          encryptionKey,
        },
        {
          flows: createFlowService(requestFlowEngine, auth, flows),
          ...(serverConfig.jobQueue
            ? {
                jobs: createJobDispatchService({
                  db,
                  jobQueue: serverConfig.jobQueue,
                  resolveCapability: (name) => capabilities.get(name),
                  auth,
                  getCorrelationId: () => resolveInvocationCausationId(invocationEmitScope),
                  source: JobExecutionSource.Http,
                }),
              }
            : {}),
          ai: aiService,
          logger: requestLogger,
          config: config as unknown as Record<string, unknown>,
          translations: createTranslationService(translationRegistry, locale),
          invocationEmitScope,
          ...(serverConfig.idempotencyStore
            ? { idempotencyStore: serverConfig.idempotencyStore }
            : {}),
          ...capRuntime,
        },
      );
    },
    onCapabilityError: serverConfig.onCapabilityError,
    jobQueue: serverConfig.jobQueue,
  };

  // Refuse to start when a capability demands a guarantee this server cannot give. The
  // generated routes below run it, so the store is needed here even if @plumbus/api or MCP
  // have their own.
  assertTransactionalIdempotency(capabilities.getAll(), serverConfig.idempotencyStore, {
    transactionalOutbox: config.execution?.transactionalOutbox,
  });

  // Register all capability routes
  registerAllRoutes(app, capabilities.getAll(), routeConfig);

  registerJobStatusRoute(app, {
    db,
    authAdapter,
    requestAuthenticator: serverConfig.authenticationRuntime?.authenticator,
  });

  const authenticationRuntime = serverConfig.authenticationRuntime;
  if (authenticationRuntime) {
    app.register(async (instance) => {
      await authenticationRuntime.initialize();
      await authenticationRuntime.registerRoutes(instance);
    });
    app.addHook('onClose', async () => {
      await authenticationRuntime.close?.();
    });
  }

  // Fastify-level error handler — catches malformed requests, timeouts, uncaught route errors
  {
    const processErrorHook = serverConfig.onProcessError;
    app.setErrorHandler((err, request, reply) => {
      const message = err instanceof Error ? err.message : String(err);
      const stack = err instanceof Error ? err.stack : undefined;
      const statusCode =
        typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 500;
      logger.error(`Fastify error: ${message}`, {
        url: request.url,
        method: request.method,
        statusCode,
      });
      Promise.resolve()
        .then(() =>
          processErrorHook?.({
            source: 'fastify',
            message,
            stack,
            metadata: {
              url: request.url,
              method: request.method,
              statusCode,
              ip: request.ip,
            },
            db,
          }),
        )
        .catch((hookErr) => {
          logHookError('onCapabilityError', hookErr);
        });
      const clientMessage = statusCode >= 500 ? GENERIC_INTERNAL_MESSAGE : message;
      reply.status(statusCode).send({
        error: { code: 'internal', message: clientMessage },
      });
    });
  }

  // Allow consumer to register additional routes (e.g., streaming endpoints)
  if (serverConfig.onRoutesRegistered) {
    serverConfig.onRoutesRegistered(app, routeConfig);
  }

  logger.info(`Registered ${capabilities.getAll().length} capability routes`);

  // Log registration status for other registries.
  // Event consumers, flow triggers, and entity repositories are
  // wired by the caller — the server only handles HTTP route generation.
  if (events.getAll().length > 0) {
    logger.info(
      `${events.getAll().length} events registered (consumer wiring is caller responsibility)`,
    );
  }
  if (consumers.getAll().length > 0) {
    logger.info(
      `${consumers.getAll().length} event consumers registered (wiring is caller responsibility)`,
    );
  }
  if (flows.getAll().length > 0) {
    logger.info(
      `${flows.getAll().length} flows registered (trigger/scheduler wiring is caller responsibility)`,
    );
  }
  if (entities.getAllEntities().length > 0) {
    logger.info(`${entities.getAllEntities().length} entities registered`);
  }

  return {
    app,
    async start() {
      const address = await app.listen({ host, port });
      logger.info(`Plumbus server listening on ${address}`);
      return address;
    },
    async stop() {
      logger.info('Shutting down Plumbus server...');
      let closeError: unknown;
      let hasCloseError = false;
      try {
        await app.close();
      } catch (err) {
        closeError = err;
        hasCloseError = true;
      }
      try {
        if (ownedBatchedAuditWriter) {
          await ownedBatchedAuditWriter.close();
        } else if (serverConfig.auditWriter) {
          const lifecycleWriter = serverConfig.auditWriter as AuditWriter & {
            flush?: () => Promise<void>;
            close?: () => Promise<void>;
          };
          if (typeof lifecycleWriter.flush === 'function') {
            await lifecycleWriter.flush();
          } else if (typeof lifecycleWriter.close === 'function') {
            await lifecycleWriter.close();
          }
        }
      } catch (err) {
        if (!hasCloseError) throw err;
        logger.error('Failed to flush audit writer during server shutdown', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
      if (hasCloseError) throw closeError;
      logger.info('Server stopped');
    },
  };
}

/** The API and workers each share a tracker across providers. Honor every configured cap. */
export function sharedProviderBudget(config: AIProvidersConfig) {
  const providers = Object.values(config.providers);
  function minimum(field: 'maxTokensPerRequest' | 'dailyCostLimit') {
    const values = providers.map((provider) => provider[field]).filter((value) => value != null);
    return values.length ? Math.min(...values) : undefined;
  }
  return {
    maxTokensPerRequest: minimum('maxTokensPerRequest'),
    dailyCostLimit: minimum('dailyCostLimit'),
  };
}

// ── Dynamic Prompt Overrides Wrapper ──

const dynamicOverridesOptionsSchema = z
  .object({
    cacheTtlMs: z.number().finite().min(0).optional(),
  })
  .optional();

export interface DynamicOverridesOptions {
  /**
   * Cache TTL in milliseconds for resolved dynamic overrides (default: `0`, disabled).
   * Must be a non-negative finite number. Only a positive TTL shares in-flight
   * lookups. Errors are never cached.
   */
  cacheTtlMs?: number;
}

type DynamicOverridesResult = Awaited<ReturnType<NonNullable<ServerConfig['resolveAiOverrides']>>>;

interface BaseOverrideSnapshot {
  baseConfig: AIServiceConfig;
  defaultModel: AIServiceConfig['defaultModel'];
  defaultProvider: AIServiceConfig['defaultProvider'];
  promptOverrides: AIServiceConfig['promptOverrides'];
}

interface DynamicOverridesState {
  baseSnapshot: BaseOverrideSnapshot;
  cacheTtlMs: number;
  cachedResult: DynamicOverridesResult | undefined;
  expiresAt: number;
  inFlight: Promise<DynamicOverridesResult> | null;
  inFlightSince: number;
}

/** Later calls stop waiting for a shared override lookup this old and start their own. */
const MAX_SHARED_OVERRIDE_LOOKUP_MS = 1_000;

function clonePromptOverrides(
  overrides: AIServiceConfig['promptOverrides'],
): AIServiceConfig['promptOverrides'] {
  if (!overrides) return undefined;
  const copy: NonNullable<AIServiceConfig['promptOverrides']> = {};
  for (const [key, entry] of Object.entries(overrides)) {
    if (!entry || typeof entry !== 'object') continue;
    copy[key] = {
      ...entry,
      ...(entry.reasoning && typeof entry.reasoning === 'object'
        ? { reasoning: { ...entry.reasoning } }
        : {}),
    };
  }
  return copy;
}

function cloneDynamicOverridesResult(dynamic: DynamicOverridesResult): DynamicOverridesResult {
  if (!dynamic || typeof dynamic !== 'object') return {};
  return {
    ...(dynamic.defaultModel !== undefined ? { defaultModel: dynamic.defaultModel } : {}),
    ...(dynamic.defaultProvider !== undefined ? { defaultProvider: dynamic.defaultProvider } : {}),
    ...(dynamic.promptOverrides !== undefined
      ? { promptOverrides: clonePromptOverrides(dynamic.promptOverrides) }
      : {}),
  };
}

function applyDynamicOverrides(
  targetConfig: AIServiceConfig,
  baseSnapshot: BaseOverrideSnapshot,
  dynamic: DynamicOverridesResult | undefined,
): void {
  // Always compute fresh from the untouched immutable base snapshot so removing an override
  // (e.g. resolver returning `{}`) reverts cleanly to env/base config rather than staying stuck.
  targetConfig.defaultModel = dynamic?.defaultModel || baseSnapshot.defaultModel;
  // An override that names a provider the app has not configured has always been ignored.
  const dynamicProvider = dynamic?.defaultProvider;
  targetConfig.defaultProvider =
    dynamicProvider && Object.hasOwn(targetConfig.providers, dynamicProvider)
      ? dynamicProvider
      : baseSnapshot.defaultProvider;
  const basePrompts = clonePromptOverrides(baseSnapshot.promptOverrides);
  const dynamicPrompts = clonePromptOverrides(dynamic?.promptOverrides);
  if (dynamicPrompts) {
    targetConfig.promptOverrides = {
      ...basePrompts,
      ...dynamicPrompts,
    };
  } else {
    targetConfig.promptOverrides = basePrompts;
  }
}

function createDynamicOverridesWrapper(
  base: AIService,
  generateService: AIService,
  generateConfig: AIServiceConfig,
  resolver: NonNullable<ServerConfig['resolveAiOverrides']>,
  db: PostgresJsDatabase,
  state: DynamicOverridesState,
): AIService {
  async function resolveDynamicOverrides(): Promise<DynamicOverridesResult> {
    if (state.cacheTtlMs > 0 && state.cachedResult !== undefined && Date.now() < state.expiresAt) {
      return state.cachedResult;
    }

    // Without a TTL every call reads its own overrides: a call made after a change sees it, a
    // resolver may depend on its caller (e.g. AsyncLocalStorage), and one that hangs blocks
    // only itself. With a TTL, results are shared anyway, so concurrent calls share a lookup.
    if (state.cacheTtlMs === 0) {
      return cloneDynamicOverridesResult(await resolver(db));
    }

    if (!state.inFlight || Date.now() - state.inFlightSince >= MAX_SHARED_OVERRIDE_LOOKUP_MS) {
      // Wrap via `Promise.resolve().then(...)` so both synchronous plain-JS resolvers and
      // synchronous throws normalize cleanly into a settled promise and always clear `inFlight`.
      const pending: Promise<DynamicOverridesResult> = Promise.resolve()
        .then(() => resolver(db))
        .then((dynamic) => {
          const snapshot = cloneDynamicOverridesResult(dynamic);
          // A lookup that was given up on must not overwrite a newer result.
          if (state.inFlight === pending) {
            state.cachedResult = snapshot;
            state.expiresAt = Date.now() + state.cacheTtlMs;
          }
          return snapshot;
        });
      state.inFlight = pending;
      state.inFlightSince = Date.now();
      pending.then(
        () => {
          if (state.inFlight === pending) state.inFlight = null;
        },
        () => {
          if (state.inFlight === pending) state.inFlight = null;
        },
      );
    }

    return state.inFlight;
  }

  /** Apply this call's overrides and return a service that only this call uses. */
  async function resolveCallService(): Promise<AIService> {
    const dynamic = await resolveDynamicOverrides();
    // Apply to this scope's private config, so `state.baseSnapshot`, the caller's root config
    // and sibling `withContext()` scopes are never mutated. `extract()` and `classify()` do not
    // look overrides up themselves but use the ones a generation in this scope applied.
    applyDynamicOverrides(generateConfig, state.baseSnapshot, dynamic);
    // The call itself runs on a copy: another call in this scope may apply different overrides
    // while this one is still running, and must not move it to another provider or model.
    return createAIService({ ...generateConfig });
  }

  return {
    withContext(identity) {
      const { baseConfig, promptOverrides } = state.baseSnapshot;
      const scopedGenerateConfig: AIServiceConfig = {
        ...baseConfig,
        promptOverrides: clonePromptOverrides(promptOverrides),
        budget: { ...identity },
      };
      const scopedService = createAIService(scopedGenerateConfig);
      return createDynamicOverridesWrapper(
        scopedService,
        scopedService,
        scopedGenerateConfig,
        resolver,
        db,
        state,
      );
    },
    features: base.features,
    decide: (params) => base.decide(params),
    recordProviderCost(entry, costContext) {
      return base.recordProviderCost(entry, costContext);
    },
    checkProviderCostBudget(config) {
      return base.checkProviderCostBudget(config);
    },
    async generate(params) {
      const service = await resolveCallService();
      return service.generate(params);
    },
    generateWithUsage: (async (config: Parameters<AIService['generateWithUsage']>[0]) => {
      const service = await resolveCallService();
      return service.generateWithUsage(config);
    }) as AIService['generateWithUsage'],
    async *streamGenerate(params) {
      const service = await resolveCallService();
      yield* service.streamGenerate(params);
    },
    extract(params) {
      return generateService.extract(params);
    },
    classify(params) {
      return generateService.classify(params);
    },
    retrieve(params) {
      return base.retrieve(params);
    },
  };
}

/**
 * Wraps an AI service to call a resolver before each AI invocation.
 * The resolver returns dynamic overrides (e.g. from DB) that are merged
 * into the calling scope's private config, taking priority over env-based config while
 * leaving the caller's root config untouched.
 *
 * By default every generation runs the resolver itself. `options.cacheTtlMs` shares resolved
 * overrides between calls (including `withContext()` clones) and lets concurrent calls share
 * one lookup; the resolver must then not depend on its caller. Errors are never cached.
 */
export function wrapAIServiceWithDynamicOverrides(
  base: AIService,
  aiServiceConfig: AIServiceConfig,
  resolver: NonNullable<ServerConfig['resolveAiOverrides']>,
  db: PostgresJsDatabase,
  options?: DynamicOverridesOptions,
): AIService {
  const parsed = dynamicOverridesOptionsSchema.safeParse(options);
  if (!parsed.success) {
    throw new DataValidationError('aiOverridesCacheTtlMs must be a non-negative finite number', {
      field: 'aiOverridesCacheTtlMs',
      issues: parsed.error.issues,
    });
  }
  const cacheTtlMs = parsed.data?.cacheTtlMs ?? 0;
  const basePromptOverrides = clonePromptOverrides(aiServiceConfig.promptOverrides);
  const baseSnapshot: BaseOverrideSnapshot = {
    baseConfig: {
      ...aiServiceConfig,
      promptOverrides: basePromptOverrides,
    },
    defaultModel: aiServiceConfig.defaultModel,
    defaultProvider: aiServiceConfig.defaultProvider,
    promptOverrides: basePromptOverrides,
  };
  const rootGenerateConfig: AIServiceConfig = {
    ...baseSnapshot.baseConfig,
    promptOverrides: clonePromptOverrides(basePromptOverrides),
  };
  const state: DynamicOverridesState = {
    baseSnapshot,
    cacheTtlMs,
    cachedResult: undefined,
    expiresAt: 0,
    inFlight: null,
    inFlightSince: 0,
  };
  return createDynamicOverridesWrapper(
    base,
    createAIService(rootGenerateConfig),
    rootGenerateConfig,
    resolver,
    db,
    state,
  );
}

// ── Console Logger ──

function createConsoleLogger(env: string): LoggerService {
  const prefix = `[plumbus:${env}]`;
  return {
    debug(message, metadata) {
      console.debug(`${prefix} ${message}`, metadata ? JSON.stringify(metadata) : '');
    },
    info(message, metadata) {
      console.info(`${prefix} ${message}`, metadata ? JSON.stringify(metadata) : '');
    },
    warn(message, metadata) {
      console.warn(`${prefix} ${message}`, metadata ? JSON.stringify(metadata) : '');
    },
    error(message, metadata) {
      console.error(`${prefix} ${message}`, metadata ? JSON.stringify(metadata) : '');
    },
  };
}
