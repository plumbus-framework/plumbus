import type { DecisionRuntimeConfig } from '@plumbus/ai-decision/types';
import type { AISpendLimiter } from '../ai/spend/types.js';
import type { IdempotencyStore as ApiIdempotencyStore } from '../api/idempotency.js';
import type { ProcessErrorClassifier, ProcessErrorHook } from '../runtime/process-errors.js';
import type { AIReasoningConfig, ReasoningEffort } from '../types/prompt.js';

// ── Fastify Server Bootstrap ──
// Wires together all runtime components into a running Fastify server:
// config loading, database, queue, registries, routes, auth, audit, health check.

import type { IncomingMessage } from 'node:http';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type AIServiceConfig, createAIService, singleProviderConfig } from '../ai/ai-service.js';
import type { AICostRecord } from '../ai/cost-tracker.js';
import { createCostTracker } from '../ai/cost-tracker.js';
import type { GovernedArtifactStore } from '../ai/governed-artifacts.js';
import { resolveGovernedArtifactStore } from '../ai/governed-artifacts.js';
import type { PromptRegistry } from '../ai/prompt-registry.js';
import { createProviderAdapter } from '../ai/provider.js';
import { buildAISecurityConfig } from '../ai/security.js';
import { REQUEST_ID_HEADER, type RequestIdOptions, requestIdOf } from '../api/request-id.js';
import type { DependencyOptions, RouteGeneratorConfig } from '../api/route-generator.js';
import { registerAllRoutes } from '../api/route-generator.js';
import { hostApprovalRuntimeExtras } from '../approvals/host-runtime.js';
import type { ApprovalService, AuthorizationProvider } from '../approvals/types.js';
import {
  type BatchedAuditWriter,
  type BatchedAuditWriterOptions,
  createBatchedAuditWriter,
  databaseErrorCode,
} from '../audit/index.js';
import type { AuthAdapter } from '../auth/adapter.js';
import { createJwtAdapter } from '../auth/adapter.js';
import type { CredentialCatalog } from '../credentials/catalog.js';
import { resolveEncryptionKey } from '../data/field-encryption.js';
import { readCeilingPolicyFromConfig } from '../data/read-ceiling.js';
import type { EntityRegistry } from '../data/registry.js';
import { FRAMEWORK_SCHEMA, resolveFrameworkSchema } from '../data/schema-generator.js';
import { logHookError } from '../errors/hook-log.js';
import { GENERIC_INTERNAL_MESSAGE } from '../errors/http.js';
import { DataValidationError, isPlumbusError, PlumbusError } from '../errors/index.js';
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
import {
  type CompiledFlowRegistry,
  resolveCompiledFlowRegistry,
} from '../flows/compiled-registry.js';
import { createFlowEngine, type FlowSpineDispatchConfig } from '../flows/engine.js';
import { createFlowService } from '../flows/flow-service.js';
import type { FlowRegistry } from '../flows/registry.js';
import {
  assertTransactionalIdempotency,
  type IdempotencyStore as CoreIdempotencyStore,
  isInMemoryIdempotencyStore,
} from '../idempotency/index.js';
import { createJobDispatchService } from '../jobs/job-dispatch-service.js';
import { registerJobStatusRoute } from '../jobs/routes.js';
import { JobExecutionSource } from '../jobs/schema.js';
import type { PlumbusMetrics } from '../observability/metrics.js';
import { createStructuredLogger, withLogMasking } from '../observability/metrics.js';
import {
  warnAiSecurityBlockMode,
  warnEncryptedFieldsWithoutKey,
} from '../runtime/startup-warnings.js';
import { acquireDataPlane } from '../tenancy/data-plane-resolver.js';
import type { DataPlaneResolver } from '../tenancy/types.js';
import { createTranslationService, TranslationRegistry } from '../translations/index.js';
import type { AuditWriter } from '../types/audit.js';
import type { PlumbusConfig } from '../types/config.js';
import type { AICostContext, AIService, LoggerService } from '../types/context.js';
import { ErrorCode } from '../types/enums.js';
import type { AuthContext } from '../types/security.js';
import type { TranslationDefinition } from '../types/translation.js';
import type { HttpAuthenticationRuntime } from './authentication-runtime.js';
import { createFastify } from './fastify.js';

// ── Server Config ──

const denyAllAuthAdapter: AuthAdapter = {
  authenticate: async () => null,
};

/**
 * What a request whose auth context carries no tenant resolves to, once a
 * `dataPlaneResolver` is configured.
 *
 * `'refuse'` is the default and the fail-closed choice: with more than one data
 * plane in play there is no safe guess about which database an untenanted
 * request meant, so the request is rejected rather than served from whichever
 * database happens to be at hand. `'control-plane'` opts a deployment into
 * serving those requests from the boot-time `db` — appropriate when untenanted
 * traffic is genuinely control-plane work (sign-up, tenant directory lookups,
 * cluster health) and nothing tenant-scoped lives in that database.
 */
export type UntenantedDataPlanePolicy = 'refuse' | 'control-plane';

export interface ServerConfig {
  /** Durable queue readiness probe supplied by runtime bootstrap. */
  checkQueueReadiness?: () => Promise<void>;
  /** Plumbus framework config */
  config: PlumbusConfig;
  /**
   * Database connection (caller provides; server does not own connection lifecycle).
   *
   * With no `dataPlaneResolver` this is the database every request uses. With
   * one, it is the control plane: readiness probes, the job-status route, AI
   * override/cost hooks and the process-error hook keep addressing it, and
   * requests reach it only under `untenantedDataPlane: 'control-plane'`.
   */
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
   * Optional host credential catalog. Names, types, refs, and public labels
   * only — secret values stay in the host resolver until `reveal`. Omitted:
   * existing hosts boot unchanged. The catalog is retained on the returned
   * server; it is never logged.
   */
  credentials?: CredentialCatalog;
  /**
   * Optional governed prompt/policy artifact store. Omitted: existing hosts
   * boot unchanged. Retained on the returned server; never logged.
   */
  artifacts?: GovernedArtifactStore;
  /**
   * Directory for the filesystem governed artifact store. Used when `artifacts`
   * is omitted. An explicit path is created if missing. Omitted:
   * `{cwd}/.plumbus/governed-artifacts` is opened when that directory exists.
   */
  artifactsDirectory?: string;
  /**
   * Hard AI spending limits for every call through `ctx.ai`, e.g.
   * `createPostgresSpendLimiter(db, { limits })`. Give the workers the same one.
   */
  aiSpendLimiter?: AISpendLimiter;
  /**
   * Shared AuditWriter for HTTP request audit records (e.g. `createBatchedAuditWriter(db)`), used
   * whichever data plane a request resolves to. When omitted (and `audit.batched` is not enabled)
   * every request writes to its own database, inside its transaction, as always. A writer given
   * here writes outside that transaction. If it exposes `flush()` (or `close()`), `server.stop()`
   * drains it during shutdown.
   */
  auditWriter?: AuditWriter;
  /**
   * Audit configuration used when `auditWriter` is not provided. Set `batched: true` or pass
   * `BatchedAuditWriterOptions` to use a server-owned `createBatchedAuditWriter(db, ...)` that is
   * closed on `server.stop()`: records are written shortly after the request, outside its
   * transaction. A request on another data plane than `db` keeps writing there directly.
   */
  audit?: {
    batched?: boolean | BatchedAuditWriterOptions;
  };
  /** Optional custom logger */
  logger?: LoggerService;
  /** Fastify listen host (default: "0.0.0.0") */
  host?: string;
  /** Fastify listen port. Required to call `start()` — no default is assumed. */
  port?: number;
  /**
   * Trust proxy for X-Forwarded-For / X-Forwarded-Proto headers. Passed to Fastify's trustProxy option:
   * `true`, or the proxies' IP/CIDR as a string or list. A hop count is not accepted: Fastify 5.12
   * trusts nothing for a number, because a hop count cannot check who sent the request.
   */
  trustProxy?: boolean | string | string[];
  /**
   * Largest request body the server accepts, in bytes. Passed to Fastify's `bodyLimit`.
   *
   * Fastify's default is 1 MiB, which is right for an API of JSON capability calls and wrong the
   * moment one capability carries a file: an application that accepts a 10 MiB upload as a base64
   * field answers `413` to every file above ~700 KB and never reaches its own quota check. Left
   * unset, the default stands.
   */
  bodyLimit?: number;
  /**
   * Request ids on answers. Omitted or `{ expose: false }` (the default): answers, log lines and
   * Fastify's request ids are exactly what they were. `{ expose: true }`: each request gets one id
   * — the caller's well-formed `x-request-id` / `x-correlation-id`, else a UUID — named in the
   * `x-request-id` response header, as `error.requestId` in every refusal and error body
   * (capability routes, SSE error events, the error handler, and other routes' error bodies via an
   * `onSend` hook), as Fastify's `reqId` in log lines, as the audit `correlationId` and as
   * `onCapabilityError`'s `requestId`. `plumbus dev` / `start` read `export const requestIds` from
   * `app/server.ts`. See `docs/sdk-reference/configuration.md`.
   */
  requestIds?: RequestIdOptions;
  /**
   * What happens to an `action` or `job` capability declared `api.method: 'GET'` (cookie CSRF
   * protection covers only POST/PUT/PATCH/DELETE). `false` (the default): the route is served
   * and a warning names it at startup. `true`: `createServer` throws a `validation`
   * `PlumbusError` (`reason: 'action-over-get'`) naming it. `plumbus dev` / `start` read
   * `export const rejectActionsOverGet` from `app/server.ts`.
   */
  rejectActionsOverGet?: boolean;
  /** Jobs queue for async kind: 'job' capabilities (when API wires jobQueue). */
  jobQueue?: EventQueue;
  /**
   * Store for `api.idempotency` claims on the `/api` surface and
   * `ctx.capabilities.invoke(name, input, { idempotencyKey })` in request handlers
   * (e.g. `createPostgresIdempotencyStore(db)` or `createDatabaseIdempotencyStore(...)`).
   * Unset: one in-memory store per server for `/api` claims, and nested idempotent calls
   * throw `IdempotencyConfigError`. Pass the same store to `registerApiRoutes` and the MCP
   * server so a key is honored across transports.
   */
  idempotencyStore?: ApiIdempotencyStore | CoreIdempotencyStore;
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
   * Called on uncaught exceptions, unhandled rejections, Fastify-level errors and failed scripts.
   * The place to report process-level errors that bypass capability/flow hooks (logs, alerts,
   * Sentry). `plumbus start`, `dev` and `worker` keep running after an uncaught exception or
   * unhandled rejection and report it here with a `severity`; see `installKeepAliveProcessHandlers`.
   */
  onProcessError?: ProcessErrorHook;
  /**
   * Names an error the app knows to be harmless (reported as a `warning`), or returns `undefined`.
   * Read by `plumbus start`, `dev` and `worker` from `app/server.ts`.
   */
  classifyProcessError?: ProcessErrorClassifier;
  /**
   * Optional async hook to resolve AI config overrides dynamically (e.g. from DB).
   * Called before each AI generate/stream call. The framework passes the DB connection.
   * Return default model/provider and per-prompt overrides; each answer replaces the last.
   * Takes priority over env-based config field by field: for each prompt a field is taken
   * from the per-call value, else this hook's override, else `PROMPT_{NAME}_*` env, else the
   * prompt definition, else the defaults (this hook's, else `AI_DEFAULT_*`). Key
   * `promptOverrides` by the prompt's name (`report.summarize`) or its env-style key
   * (`report_summarize`); the name wins when both are present.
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
        reasoning?: AIReasoningConfig;
        /** @deprecated Use `reasoning`. */
        reasoningEffort?: ReasoningEffort;
        /** Provider request timeout in ms; see `ModelConfig.timeoutMs`. */
        timeoutMs?: number;
      }
    >;
  }>;
  /**
   * How long an answer of `resolveAiOverrides` is reused, in milliseconds (default `0`: every AI
   * call asks). Answers are kept per tenant and errors are never cached; see
   * `DynamicOverridesOptions.cacheTtlMs`.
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
  /**
   * Told when an audit record of work already done could not be written to the audit table
   * (`export const onAuditWriteFailure` in `app/server.ts`): `final: false` while it is retried
   * in the background, `final: true` when it is lost. Use it to count or raise an alert. Replaces the default error-level
   * log line for those services. Must not throw (a throw is ignored).
   */
  onAuditWriteFailure?: (failure: import('../audit/service.js').AuditWriteFailure) => void;
  onAICostRecorded?: (
    record: AICostRecord,
    costContext: AICostContext | undefined,
    db: PostgresJsDatabase,
  ) => void | Promise<void>;
  /** Immediate per-tenant/provider/package admission for outbound AI calls. */
  aiProviderConcurrency?: import('../ai/ai-service.js').AIProviderConcurrencyConfig;
  /** Trusted outbound propagation headers for each provider attempt. */
  resolveAIProviderHeaders?: import('../ai/ai-service.js').AIServiceConfig['resolveProviderHeaders'];
  /** Best-effort provider client span exporter. */
  /** Vendor-neutral, sampled identifiers/timings only; never awaited on execution. */
  onTelemetrySpan?: import('../observability/index.js').TelemetrySpanHook;
  /**
   * The app's say on `ctx.flows` calls about an execution another actor of the same tenant
   * started (`export const authorizeFlowAccess` in `app/server.ts`). See `AuthorizeFlowAccess`.
   */
  authorizeFlowAccess?: import('../flows/engine.js').AuthorizeFlowAccess;
  onAIProviderSpan?: import('../ai/ai-service.js').AIServiceConfig['onProviderSpan'];
  /** Enable provider-side constrained decoding for registered prompt output schemas. */
  enableStrictStructuredOutputs?: boolean;
  /**
   * Resolve each request's database from its tenant instead of using `db` for
   * all of them.
   *
   * Omitted (the default) the server behaves exactly as it always has: one
   * boot-time connection, dependencies built synchronously, nothing extra
   * awaited per request. Supplied, every request's auth context is mapped to a
   * tenant reference (`resolveTenantRef`, `auth.tenantId` by default), that
   * reference is resolved to a data plane, and the request's repositories,
   * events, audit, transactions and job dispatch are all wired against the
   * resolved handle's database. A reference the resolver does not recognise
   * fails the request — no path substitutes another tenant's database.
   */
  dataPlaneResolver?: DataPlaneResolver;
  /** Policy for requests carrying no tenant reference. Default: `'refuse'`. */
  untenantedDataPlane?: UntenantedDataPlanePolicy;
  /**
   * What `dataPlaneResolver` resolves for a request.
   *
   * `'resolved'` (the default) is the full mode described above: repositories, events,
   * audit, transactions, job dispatch and the flows a request starts all go to the resolved
   * plane. `'control-plane'` keeps every request's repositories on `db` — for a host that
   * routes tenant data itself, through its own connections — and still places the **flows**
   * a request starts on the tenant plane the resolver names, with the spine holding only the
   * opaque dispatch hint. Either way a capability that declared `tenantScoped: false` runs
   * against `db`: control-plane work reads control-plane tables whatever tenant the request
   * was bound to.
   */
  requestDataPlane?: 'resolved' | 'control-plane';
  /** The framework schema tenant planes carry (PLUMBUS_FRAMEWORK_SCHEMA). Default: resolveFrameworkSchema(). Drives the flow engine's durable-dispatch qualification and the outbox dispatcher's pump. */
  frameworkSchema?: string;
  /**
   * Map an auth context to the reference `dataPlaneResolver` is keyed by.
   * Defaults to `auth.tenantId`. Override when the resolver is keyed by
   * something the host derives instead (a region-qualified reference, a slug).
   */
  resolveTenantRef?: (auth: AuthContext) => string | undefined;
  /**
   * Optional approval service for the capability-pipeline gate.
   * Omitted: existing hosts boot unchanged (consequential caps fail closed
   * only when they declare `riskTier: 'consequential'`).
   */
  approvals?: ApprovalService;
  /**
   * Host authorization revalidation after an approval wait.
   * Do not invent a production provider here — the host application supplies it.
   * Harness tests may pass `createAllowAllAuthorizationProvider`.
   */
  authorizationProvider?: AuthorizationProvider;
  /**
   * Compiled flow definitions. When set, HTTP start/inspect
   * pins the same signed JSON the worker consumes.
   */
  compiledRegistry?: CompiledFlowRegistry;
  /**
   * Directory of `plumbus compile-flows` JSON. Used when `compiledRegistry`
   * is omitted. An explicit path that is missing, empty, or tampered fails
   * closed. Omitted: `{cwd}/.plumbus/compiled-flows` is loaded when it has JSON.
   */
  compiledFlowsDirectory?: string;
}

// ── Server Instance ──

export interface PlumbusServer {
  /** Underlying Fastify instance */
  app: FastifyInstance;
  /** Start listening */
  start(): Promise<string>;
  /** Graceful shutdown: marks the server shutting down, then closes Fastify (in-flight requests finish). */
  stop(): Promise<void>;
  /**
   * From now on `/ready` answers 503 (`reason: 'shutting down'`) while every other route keeps
   * serving, so a load balancer takes the process out of rotation before `stop()` closes HTTP.
   */
  markShuttingDown?(): void;
  /** Host credential catalog when `createServer({ credentials })` was given. */
  credentials?: CredentialCatalog;
  /** Governed artifact store when one was passed or auto-loaded from disk. */
  artifacts?: GovernedArtifactStore;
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
    port,
    trustProxy,
    bodyLimit,
  } = serverConfig;
  const exposeRequestIds = serverConfig.requestIds?.expose === true;

  const logger = serverConfig.logger ?? createConsoleLogger(config.environment);
  // Bound every repository read by the host's `data` configuration (the read ceiling).
  entities.configureReadCeiling(
    readCeilingPolicyFromConfig(config.data, (message, metadata) => logger.warn(message, metadata)),
  );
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
    ...(trustProxy != null && { trustProxy }),
    ...(bodyLimit != null && { bodyLimit }),
    // Under `requestIds.expose`, Fastify's `reqId` in every request log line is the request id
    // the answer carries, so the id a person reads to support finds this request's log lines.
    ...(exposeRequestIds && { genReqId: (raw: IncomingMessage) => requestIdOf(raw) }),
  });

  // Under `requestIds.expose`, every answer names its request id, and every refusal or error body
  // carries it as `error.requestId` — including answers from routes that build their own error
  // body (job status, the authentication runtime, an app's own routes, the error handler below).
  if (exposeRequestIds) {
    const handledErrorBodies = new WeakSet<object>();
    app.addHook('onRequest', (request, reply, done) => {
      reply.header(REQUEST_ID_HEADER, requestIdOf(request));
      if (typeof done === 'function') {
        done();
      }
    });
    app.addHook('preSerialization', (request, reply, payload, done) => {
      let nextPayload = payload;
      if (
        reply.statusCode >= 400 &&
        typeof payload === 'object' &&
        payload !== null &&
        !Array.isArray(payload)
      ) {
        const error = (payload as { error?: unknown }).error;
        if (typeof error === 'object' && error !== null && !Array.isArray(error)) {
          handledErrorBodies.add(request);
          if (!('requestId' in error)) {
            nextPayload = { ...payload, error: { ...error, requestId: requestIdOf(request) } };
          }
        }
      }
      if (typeof done === 'function') {
        done(null, nextPayload);
        return;
      }
      return nextPayload as never;
    });
    app.addHook('onSend', (request, reply, payload, done) => {
      const nextPayload =
        reply.statusCode >= 400 && typeof payload === 'string' && !handledErrorBodies.has(request)
          ? errorPayloadWithRequestId(payload, requestIdOf(request))
          : payload;
      if (typeof done === 'function') {
        done(null, nextPayload);
        return;
      }
      return nextPayload as never;
    });
  }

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

  // Readiness check (verifies DB is reachable); 503 from the moment shutdown begins.
  let shuttingDown = false;
  app.get('/ready', async (_req, reply) => {
    if (shuttingDown) {
      reply.status(503);
      return { status: 'not_ready', reason: 'shutting down' };
    }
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
      maxTokensPerRequest: Object.values(config.aiProviders.providers)[0]?.maxTokensPerRequest,
      dailyCostLimit: Object.values(config.aiProviders.providers)[0]?.dailyCostLimit,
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
      providerConcurrency: serverConfig.aiProviderConcurrency,
      resolveProviderHeaders: serverConfig.resolveAIProviderHeaders,
      onProviderSpan: serverConfig.onAIProviderSpan,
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
        security: serverConfig.decisions
          ? buildAISecurityConfig(entities.getAllEntities(), {})
          : undefined,
        costTracker,
        spendLimiter: serverConfig.aiSpendLimiter,
        promptRegistry: serverConfig.promptRegistry,
        onAICostRecorded: onAICostRecordedAdapter,
        providerConcurrency: serverConfig.aiProviderConcurrency,
        resolveProviderHeaders: serverConfig.resolveAIProviderHeaders,
        onProviderSpan: serverConfig.onAIProviderSpan,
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
  /** The opt-in writer for a request on `requestDb`; undefined keeps the request's own database. */
  const auditWriterFor = (requestDb: PostgresJsDatabase): AuditWriter | undefined =>
    serverConfig.auditWriter ?? (requestDb === db ? ownedBatchedAuditWriter : undefined);

  // Route generator config
  // Flow steps are executed by the worker process, never by the HTTP server;
  // the engine here exists so capabilities can start and inspect flows.
  const httpFlowStepDeps = {
    async executeCapability() {
      return {
        success: false,
        error: 'Flow execution is worker-owned in HTTP server bootstrap',
      };
    },
    evaluateCondition() {
      return false;
    },
  };
  const artifacts = resolveGovernedArtifactStore({
    artifacts: serverConfig.artifacts,
    artifactsDirectory: serverConfig.artifactsDirectory,
  });
  const compiledRegistry = resolveCompiledFlowRegistry({
    compiledRegistry: serverConfig.compiledRegistry,
    compiledFlowsDirectory: serverConfig.compiledFlowsDirectory,
  });
  /**
   * Flows a request starts are placed where the resolver says the tenant's state lives
   * (`spineDispatch`): the execution row on the tenant plane, an opaque hint on `db`, the
   * spine. Without a resolver an engine writes its own `db`, as it always has.
   */
  const requestSpineDispatch: FlowSpineDispatchConfig | undefined = serverConfig.dataPlaneResolver
    ? {
        db,
        resolver: serverConfig.dataPlaneResolver,
        untenanted: serverConfig.untenantedDataPlane ?? 'refuse',
        // The host's framework schema (PLUMBUS_FRAMEWORK_SCHEMA): the flow engine qualifies
        // the tenant's durable tables (execution_state, dispatch_outbox) with it, and the
        // outbox dispatcher's pump reads the same tables. One resolution for every writer
        // and reader — the host's name, else PLUMBUS_FRAMEWORK_SCHEMA, else the framework
        // default — or the pump reads a schema the engine never wrote.
        coreSchema: serverConfig.frameworkSchema ?? resolveFrameworkSchema() ?? FRAMEWORK_SCHEMA,
      }
    : undefined;
  const requestFlowEngine = createFlowEngine({
    db,
    registry: flows,
    authorizeFlowAccess: serverConfig.authorizeFlowAccess,
    stepDeps: httpFlowStepDeps,
    compiledRegistry,
    spineDispatch: requestSpineDispatch,
  });

  /**
   * One flow engine per data plane. A flow started by a capability belongs in
   * the same database as the rows that capability wrote, so an engine bound to
   * the boot connection cannot be reused for a resolved tenant. Keyed weakly so
   * an engine is collected with the connection it wraps.
   */
  const flowEnginesByDataPlane = new WeakMap<
    PostgresJsDatabase,
    ReturnType<typeof createFlowEngine>
  >();
  flowEnginesByDataPlane.set(db, requestFlowEngine);

  function flowEngineFor(dataPlaneDb: PostgresJsDatabase): ReturnType<typeof createFlowEngine> {
    const existing = flowEnginesByDataPlane.get(dataPlaneDb);
    if (existing) return existing;
    const engine = createFlowEngine({
      db: dataPlaneDb,
      registry: flows,
      authorizeFlowAccess: serverConfig.authorizeFlowAccess,
      stepDeps: httpFlowStepDeps,
      compiledRegistry,
      spineDispatch: requestSpineDispatch,
    });
    flowEnginesByDataPlane.set(dataPlaneDb, engine);
    return engine;
  }

  const approvalExtras = hostApprovalRuntimeExtras(serverConfig);

  function buildRequestDependencies(
    requestDb: PostgresJsDatabase,
    auth: AuthContext,
    options?: DependencyOptions,
  ): ContextDependencies {
    const invocationEmitScope = createInvocationEmitScope();
    const locale = options?.locale ?? defaultLocale;
    // One wrapper per request: a handler that changes its `ctx.logger` must not reach others.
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
        db: requestDb,
        auth,
        entities,
        events,
        bypassTenantScope: options?.bypassTenantScope,
        getCausationId: () => resolveInvocationCausationId(invocationEmitScope),
        encryptionKey,
        auditWriter: auditWriterFor(requestDb),
        onAuditWriteFailure: serverConfig.onAuditWriteFailure,
      },
      {
        flows: createFlowService(flowEngineFor(requestDb), auth, flows),
        ...(serverConfig.jobQueue
          ? {
              jobs: createJobDispatchService({
                db: requestDb,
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
          ? { idempotencyStore: serverConfig.idempotencyStore as CoreIdempotencyStore }
          : {}),
        ...capRuntime,
        ...approvalExtras,
        ...(artifacts ? { artifacts } : {}),
      },
    );
  }

  const dataPlaneResolver = serverConfig.dataPlaneResolver;
  const untenantedDataPlane = serverConfig.untenantedDataPlane ?? 'refuse';
  const resolveTenantRef = serverConfig.resolveTenantRef ?? ((auth: AuthContext) => auth.tenantId);
  const requestDataPlane = serverConfig.requestDataPlane ?? 'resolved';

  /**
   * The request's tenant plane, leased until the response ends (`release`), so a plane a
   * request is using is never closed to make room for another tenant.
   */
  async function resolveRequestDb(
    resolver: DataPlaneResolver,
    auth: AuthContext,
  ): Promise<{ db: PostgresJsDatabase; release?: () => void }> {
    const tenantRef = resolveTenantRef(auth);
    if (!tenantRef) {
      // Fail closed. With several data planes in play there is no safe guess
      // about which one an untenanted request meant.
      if (untenantedDataPlane === 'control-plane') return { db };
      throw new PlumbusError(
        ErrorCode.Forbidden,
        'This deployment resolves a database per tenant and the request carries no tenant reference',
        { reason: 'untenanted-request' },
      );
    }
    const lease = await acquireDataPlane(resolver, tenantRef, { purpose: 'request' });
    return { db: lease.handle.db, release: () => lease.release() };
  }

  const routeConfig: RouteGeneratorConfig = {
    db,
    authAdapter,
    requestAuthenticator: serverConfig.authenticationRuntime?.authenticator,
    defaultLocale,
    supportedLocales: resolvedSupportedLocales,
    createDependencies: (auth: AuthContext, options?): ContextDependencies =>
      buildRequestDependencies(db, auth, options),
    ...(dataPlaneResolver && requestDataPlane === 'resolved'
      ? {
          resolveDependencies: async (auth: AuthContext, options?) => {
            // `bypassTenantScope` is the route generator's word for a capability that declared
            // `tenantScoped: false`: control-plane work, which reads control-plane tables
            // whatever tenant the request happens to be bound to.
            const plane = options?.bypassTenantScope
              ? { db }
              : await resolveRequestDb(dataPlaneResolver, auth);
            try {
              return {
                dependencies: buildRequestDependencies(plane.db, auth, options),
                db: plane.db,
                ...(plane.release ? { release: plane.release } : {}),
              };
            } catch (error) {
              plane.release?.();
              throw error;
            }
          },
        }
      : {}),
    onCapabilityError: serverConfig.onCapabilityError,
    onTelemetrySpan: serverConfig.onTelemetrySpan,
    jobQueue: serverConfig.jobQueue,
    ...(serverConfig.idempotencyStore
      ? { idempotencyStore: serverConfig.idempotencyStore as ApiIdempotencyStore }
      : {}),
    ...(exposeRequestIds ? { requestIds: { expose: true } } : {}),
    ...(serverConfig.rejectActionsOverGet === true ? { rejectActionsOverGet: true } : {}),
  };

  // Refuse to start when a capability demands a guarantee this server cannot give. The
  // generated routes below run it, so the store is needed here even if @plumbus/api or MCP
  // have their own.
  assertTransactionalIdempotency(
    capabilities.getAll(),
    serverConfig.idempotencyStore as CoreIdempotencyStore | undefined,
    { transactionalOutbox: config.execution?.transactionalOutbox },
  );

  // A process-local store forgets keys on restart and never sees a retry that reaches another
  // copy: fine for development, wrong for any deployment that runs (or replaces) copies.
  if (
    (config.environment === 'production' || config.environment === 'staging') &&
    (!serverConfig.idempotencyStore ||
      ('kind' in serverConfig.idempotencyStore &&
        serverConfig.idempotencyStore.kind === 'memory') ||
      isInMemoryIdempotencyStore(serverConfig.idempotencyStore as CoreIdempotencyStore)) &&
    capabilities.getAll().some((capability) => capability.api?.idempotency?.required === true)
  ) {
    logger.warn(
      'Idempotency-Key records are kept in process memory: a retry that reaches another process, or arrives after a restart, runs the request again. Supply a database store (createDatabaseIdempotencyStore, `export const idempotencyStore` in app/server.ts).',
    );
  }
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
      // Transport-level refusals are client mistakes, not server faults: Fastify names them
      // with statusCode (415 unsupported media type, 400 malformed JSON body). Answering them
      // as 'internal' hid a request-shape mistake behind an outage-looking answer and leaked
      // the framework prose to the wire.
      const requestId = exposeRequestIds ? requestIdOf(request) : undefined;
      const idField = requestId ? { requestId } : {};
      if (statusCode < 500 && !isPlumbusError(err)) {
        reply.status(statusCode).send({
          error: {
            code: statusCode === 415 ? 'unsupported-media-type' : 'validation',
            message,
            ...idField,
          },
        });
        return;
      }
      logger.error(`Fastify error: ${message}`, {
        url: request.url,
        method: request.method,
        statusCode,
        ...idField,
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
              ...idField,
            },
            db,
          }),
        )
        .catch((hookErr) => {
          logHookError('onCapabilityError', hookErr);
        });
      const clientMessage = statusCode >= 500 ? GENERIC_INTERNAL_MESSAGE : message;
      reply.status(statusCode).send({
        error: { code: 'internal', message: clientMessage, ...idField },
      });
    });
  }

  // Allow consumer to register additional routes (e.g., streaming endpoints)
  if (serverConfig.onRoutesRegistered) {
    serverConfig.onRoutesRegistered(app, routeConfig);
  }

  logger.info(`Registered ${capabilities.getAll().length} capability routes`);

  if (dataPlaneResolver) {
    logger.info(
      requestDataPlane === 'resolved'
        ? `Per-request data-plane resolution enabled (untenanted requests: ${untenantedDataPlane})`
        : `Flows started by requests are placed on tenant planes; repositories stay on the control plane (untenanted flows: ${untenantedDataPlane})`,
    );
  }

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
    credentials: serverConfig.credentials,
    artifacts,
    async start() {
      if (port == null) {
        throw new Error(
          'createServer({ port }) is required to listen. No default listen port is assumed.',
        );
      }
      const address = await app.listen({ host, port });
      logger.info(`Plumbus server listening on ${address}`);
      return address;
    },
    markShuttingDown() {
      shuttingDown = true;
    },
    async stop() {
      shuttingDown = true;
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

// ── Dynamic Prompt Overrides Wrapper ──

const dynamicOverridesOptionsSchema = z
  .object({ cacheTtlMs: z.number().finite().min(0).optional() })
  .optional();

export interface DynamicOverridesOptions {
  /**
   * How long an answer of the resolver is reused, in milliseconds (default `0`: every call asks,
   * and simultaneous calls of one tenant share one lookup). Answers are kept per tenant, and one
   * for all calls that name no tenant, so with a TTL the resolver must not tell those calls apart
   * some other way (the request's host, say). Errors are never cached.
   */
  cacheTtlMs?: number;
}

type DynamicAiOverrides = Awaited<ReturnType<NonNullable<ServerConfig['resolveAiOverrides']>>>;

/**
 * The lookups of a wrapped service and every `withContext()` service derived from it, by the
 * tenant the calls are for: a resolver may answer for the caller's tenant, so tenants never
 * share an answer.
 */
interface OverrideLookups {
  cacheTtlMs: number;
  inflight: Map<string, { answer: Promise<DynamicAiOverrides>; since: number }>;
  cached: Map<string, { answer: DynamicAiOverrides; expiresAt: number }>;
}

/** Later calls stop waiting for a shared override lookup this old and start their own. */
const MAX_SHARED_OVERRIDE_LOOKUP_MS = 1_000;
/** Tenants whose overrides are kept under a cache TTL; the oldest answer goes first. */
const MAX_CACHED_OVERRIDE_TENANTS = 1_000;

/** A copy the resolver cannot change afterwards by mutating the object it returned. */
function cloneDynamicOverrides(dynamic: DynamicAiOverrides | null | undefined): DynamicAiOverrides {
  if (!dynamic || typeof dynamic !== 'object') return {};
  const { defaultModel, defaultProvider, promptOverrides } = dynamic;
  if (!promptOverrides) return { defaultModel, defaultProvider };
  const prompts: NonNullable<DynamicAiOverrides['promptOverrides']> = {};
  for (const [name, entry] of Object.entries(promptOverrides)) {
    if (!entry || typeof entry !== 'object') continue;
    prompts[name] = entry.reasoning
      ? { ...entry, reasoning: { ...entry.reasoning } }
      : { ...entry };
  }
  return { defaultModel, defaultProvider, promptOverrides: prompts };
}

/**
 * Wraps an AI service to call a resolver before each AI invocation.
 * The resolver's answer replaces the previous one each time and sits above the
 * configured (env) values without changing them: `defaultModel` / `defaultProvider`
 * fall back to the configured ones when it sets none (or names a provider the app has not
 * configured), and its `promptOverrides` are merged over the `PROMPT_{NAME}_*` env overrides
 * field by field, per prompt (see `resolvePromptOverride`). Per-call values still win over both.
 * `aiServiceConfig` itself is left as it is.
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
  return wrapWithDynamicOverrides(base, aiServiceConfig, resolver, db, {
    cacheTtlMs: parsed.data?.cacheTtlMs ?? 0,
    inflight: new Map(),
    cached: new Map(),
  });
}

function wrapWithDynamicOverrides(
  baseOrFactory: AIService | (() => AIService),
  aiServiceConfig: AIServiceConfig,
  resolver: NonNullable<ServerConfig['resolveAiOverrides']>,
  db: PostgresJsDatabase,
  lookups: OverrideLookups,
  features?: AIService['features'],
): AIService {
  let materialized: AIService | undefined =
    typeof baseOrFactory === 'function' ? undefined : baseOrFactory;
  const getBase = (): AIService => {
    if (!materialized) {
      materialized = (baseOrFactory as () => AIService)();
    }
    return materialized;
  };
  const resolvedFeatures =
    features ?? (typeof baseOrFactory === 'function' ? undefined : baseOrFactory.features);
  /** The service of the last call that asked, for the methods that do not (`extract`, `classify`). */
  let lastAnswered: AIService | undefined;

  async function lookUpOverrides(): Promise<DynamicAiOverrides> {
    // A call that names no tenant asks for itself: the hook may know its tenant another way (the
    // request's host, say), and two public requests can be for two tenants. A blank id names none.
    const tenantId = aiServiceConfig.budget?.tenantId;
    const named = tenantId !== undefined && tenantId.trim() !== '';
    const { cacheTtlMs, cached, inflight } = lookups;
    if (!named && cacheTtlMs === 0) return cloneDynamicOverrides(await resolver(db));
    const key = named ? tenantId : '';

    if (cacheTtlMs > 0) {
      const hit = cached.get(key);
      if (hit && Date.now() < hit.expiresAt) return hit.answer;
    }
    // Coalesce concurrent override lookups across the root service and request-scoped
    // `withContext()` wrappers so N simultaneous AI calls of one tenant share one resolver query.
    const running = inflight.get(key);
    if (running && Date.now() - running.since < MAX_SHARED_OVERRIDE_LOOKUP_MS) {
      return running.answer;
    }
    // An async function, so a resolver that answers or throws synchronously settles the same way.
    const answer = (async () => cloneDynamicOverrides(await resolver(db)))();
    inflight.set(key, { answer, since: Date.now() });
    try {
      const overrides = await answer;
      // A lookup that was given up on must not overwrite a newer answer.
      if (cacheTtlMs > 0 && inflight.get(key)?.answer === answer) {
        cached.delete(key);
        cached.set(key, { answer: overrides, expiresAt: Date.now() + cacheTtlMs });
        if (cached.size > MAX_CACHED_OVERRIDE_TENANTS) {
          for (const oldest of cached.keys()) {
            cached.delete(oldest);
            break;
          }
        }
      }
      return overrides;
    } finally {
      if (inflight.get(key)?.answer === answer) inflight.delete(key);
    }
  }

  /**
   * Asks for the overrides and answers a service that holds them for one call. The call runs on
   * its own answer: another call on this service may get the next one before this call reads it.
   */
  async function serviceForCall(): Promise<AIService> {
    const dynamic = await lookUpOverrides();
    const provider = dynamic.defaultProvider;
    const answered = createAIService({
      ...aiServiceConfig,
      defaultModel: dynamic.defaultModel || aiServiceConfig.defaultModel,
      defaultProvider:
        provider && Object.hasOwn(aiServiceConfig.providers, provider)
          ? provider
          : aiServiceConfig.defaultProvider,
      _dynamicPromptOverrides: dynamic.promptOverrides,
    });
    lastAnswered = answered;
    return answered;
  }

  return {
    withContext(identity) {
      const scopedConfig = { ...aiServiceConfig, budget: { ...identity } };
      return wrapWithDynamicOverrides(
        () => createAIService(scopedConfig),
        scopedConfig,
        resolver,
        db,
        lookups,
        resolvedFeatures,
      );
    },
    features: resolvedFeatures,
    decide: (params) => getBase().decide(params),
    recordProviderCost(entry, costContext) {
      return getBase().recordProviderCost(entry, costContext);
    },
    checkProviderCostBudget(config) {
      return getBase().checkProviderCostBudget(config);
    },
    async generate(params) {
      return (await serviceForCall()).generate(params);
    },
    generateWithUsage: (async (config: Parameters<AIService['generateWithUsage']>[0]) => {
      return (await serviceForCall()).generateWithUsage(config);
    }) as AIService['generateWithUsage'],
    async *streamGenerate(params) {
      yield* (await serviceForCall()).streamGenerate(params);
    },
    extract(params) {
      return (lastAnswered ?? getBase()).extract(params);
    },
    classify(params) {
      return (lastAnswered ?? getBase()).classify(params);
    },
    retrieve(params) {
      return getBase().retrieve(params);
    },
  };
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

/**
 * A refusal or error payload with `error.requestId` added when the route left it out.
 *
 * Only a JSON object with an `error` object is touched; any other payload (a stream, a buffer, a
 * non-JSON or non-error body) is returned as it was, as is a body that already names an id.
 */
export function errorPayloadWithRequestId(payload: unknown, requestId: string): unknown {
  if (typeof payload !== 'string' || !payload.startsWith('{') || !payload.includes('"error"')) {
    return payload;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return payload;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return payload;
  const error = (parsed as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null || Array.isArray(error)) return payload;
  if ('requestId' in error) return payload;
  return JSON.stringify({ ...parsed, error: { ...error, requestId } });
}
