import type { DecisionRuntimeConfig } from '@plumbus/ai-decision/types';
// ── Shared Runtime Bootstrap ──
// Deduplicated wiring for plumbus dev, start, and worker commands.

import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AIServiceConfig } from '../ai/ai-service.js';
import { createAIService, singleProviderConfig } from '../ai/ai-service.js';
import type { AICostRecord } from '../ai/cost-tracker.js';
import { createCostTracker } from '../ai/cost-tracker.js';
import type { PromptRegistry } from '../ai/prompt-registry.js';
import { createProviderAdapter } from '../ai/provider.js';
import { buildAISecurityConfig } from '../ai/security.js';
import type { DiscoveredResources, DiscoverResourcesOptions } from '../cli/discover.js';

export type {
  DiscoveredResources,
  DiscoverResourcesOptions,
  DiscoveryDirectory,
  StrictDiscoveryDirectory,
} from '../cli/discover.js';

import type { AISpendLimiter } from '../ai/spend/types.js';
import type { EntityRegistry } from '../data/registry.js';
import { getCanonicalCapabilityName } from '../execution/canonical-name.js';
import { executeCapability } from '../execution/capability-executor.js';
import {
  buildDependencyViolationMessage,
  type DependencyViolationMetadata,
} from '../execution/capability-invocation.js';
import type { CapabilityRegistry } from '../execution/capability-registry.js';
import { evaluateFlowCondition } from '../flows/evaluate-condition.js';
import type { StepExecutorDeps } from '../flows/step-executor.js';
import type { ServerConfig } from '../server/bootstrap.js';
import { wrapAIServiceWithDynamicOverrides } from '../server/bootstrap.js';
import type { McpServerIdentityConfig, PlumbusConfig } from '../types/config.js';
import type { AICostContext, AIService } from '../types/context.js';
import type { EntityDefinition } from '../types/entity.js';
import { CapabilityKind } from '../types/enums.js';
import type { WorkerPoolConfig } from '../worker/bootstrap.js';
import type { OnBootHook } from './app-boot.js';
import type { OnShutdownHook } from './graceful-shutdown.js';
import type { IdempotencyStoreExtension } from './idempotency-store-extension.js';
import type { AISpendLimiterExtension } from './spend-limiter-extension.js';

/** Runtime process role — controls which subsystems start in this process. */
export const RuntimeRole = {
  All: 'all',
  Api: 'api',
  Worker: 'worker',
} as const;

export type RuntimeRole = (typeof RuntimeRole)[keyof typeof RuntimeRole];

export type RuntimeCommand = 'dev' | 'start' | 'worker';

export { STRICT_DISCOVERY_ENV } from './strict-discovery.js';

import { STRICT_DISCOVERY_DIRECTORIES, strictDiscoveryEnabled } from './strict-discovery.js';

/**
 * Discover app resources from app/ directories. A module that fails to import is an error; with
 * `PLUMBUS_STRICT_DISCOVERY=false` (or `strict: []`) it is skipped and reported on stderr.
 */
export async function discoverRuntimeResources(
  options?: DiscoverResourcesOptions,
): Promise<DiscoveredResources> {
  const { discoverResources } = await import('../cli/discover.js');
  const strict = options?.strict ?? (strictDiscoveryEnabled() ? STRICT_DISCOVERY_DIRECTORIES : []);
  return discoverResources(process.cwd(), { ...options, strict });
}

/**
 * Resolve which runtime subsystems run in this process.
 * Defaults preserve backward compatibility: dev and start run API + workers together.
 */
export function resolveRuntimeRole(
  command: RuntimeCommand,
  env: Record<string, string | undefined> = process.env,
): RuntimeRole {
  const explicit = env.PLUMBUS_RUNTIME_ROLE?.toLowerCase();
  if (explicit === 'api' || explicit === 'worker' || explicit === 'all') {
    return explicit;
  }
  if (command === 'worker') {
    return RuntimeRole.Worker;
  }
  return RuntimeRole.All;
}

/** Whether this process should start the background worker pool. */
export function shouldStartWorkerPool(role: RuntimeRole): boolean {
  return role !== RuntimeRole.Api;
}

/** Whether this process should start the HTTP API server. */
export function shouldStartApiServer(role: RuntimeRole): boolean {
  return role !== RuntimeRole.Worker;
}

/**
 * Returns true when any background/async work may exist and the worker pool
 * should run (when role allows).
 */
export function needsWorkerPool(resources: DiscoveredResources): boolean {
  if (resources.events.length > 0) {
    return true;
  }
  for (const flow of resources.flows) {
    if (flow.trigger?.event || flow.schedule) {
      return true;
    }
  }
  for (const cap of resources.capabilities) {
    if (cap.kind === CapabilityKind.EventHandler || cap.kind === CapabilityKind.Job) {
      return true;
    }
  }
  return false;
}

/** True when the API process must publish async jobs (split deploy with role=api). */
export function needsJobQueuePublish(resources: DiscoveredResources): boolean {
  return resources.capabilities.some((cap) => cap.kind === CapabilityKind.Job);
}

/** Build step executor dependencies shared by worker pool and flow engine. */
export function buildStepDeps(capabilities: CapabilityRegistry): StepExecutorDeps {
  return {
    executeCapability: async (capabilityName, ctx, input) => {
      const capability = capabilities.get(capabilityName);
      if (!capability) {
        return {
          success: false,
          error: { code: 'not_found', message: `Capability "${capabilityName}" not found` },
        };
      }
      if (capability.kind === CapabilityKind.Job) {
        const metadata: DependencyViolationMetadata = {
          target: getCanonicalCapabilityName(capability),
          reason: 'unsupportedTargetKind',
          capabilityStack: ctx.__runtime?.capabilityStack ?? [],
        };
        const message = buildDependencyViolationMessage(metadata);
        const error = ctx.errors.dependencyViolation(message, { ...metadata });
        return { success: false, error };
      }
      const result = await executeCapability(capability, ctx, input);
      // Name the capability that ran so the worker pool can report the failure.
      return result.success
        ? result
        : { ...result, capability: { name: capability.name, domain: capability.domain } };
    },
    evaluateCondition: (expression, state) => evaluateFlowCondition(expression, state),
  };
}

export interface BuildWorkerAiServiceOptions {
  config: PlumbusConfig;
  db: PostgresJsDatabase;
  promptRegistry?: PromptRegistry;
  decisions?: DecisionRuntimeConfig;
  entities?: EntityRegistry;
  /** Classification-only metadata; does not register data repositories. */
  securityEntities?: EntityDefinition[];
  onAICostRecorded?: ServerConfig['onAICostRecorded'];
  resolveAiOverrides?: ServerConfig['resolveAiOverrides'];
  aiOverridesCacheTtlMs?: ServerConfig['aiOverridesCacheTtlMs'];
  enableStrictStructuredOutputs?: ServerConfig['enableStrictStructuredOutputs'];
  aiProviderConcurrency?: ServerConfig['aiProviderConcurrency'];
  resolveAIProviderHeaders?: ServerConfig['resolveAIProviderHeaders'];
  onAIProviderSpan?: ServerConfig['onAIProviderSpan'];
  /** Hard AI spending limits; the same limiter the API server uses. */
  spendLimiter?: AISpendLimiter;
}

/** Build AI service for worker/flow execution (deduplicated from dev/start). */
export function buildWorkerAiService(options: BuildWorkerAiServiceOptions): AIService | undefined {
  const {
    config,
    db,
    promptRegistry,
    decisions,
    entities,
    securityEntities,
    onAICostRecorded,
    resolveAiOverrides,
    aiOverridesCacheTtlMs,
    enableStrictStructuredOutputs,
    aiProviderConcurrency,
    resolveAIProviderHeaders,
    onAIProviderSpan,
    spendLimiter,
  } = options;

  const classifiedEntities = [...(entities?.getAllEntities() ?? []), ...(securityEntities ?? [])];

  const workerOnAICostRecorded = onAICostRecorded
    ? (record: AICostRecord, costContext: AICostContext | undefined) =>
        onAICostRecorded(record, costContext, db)
    : undefined;

  if (config.aiProviders) {
    const providerAdapters: Record<string, ReturnType<typeof createProviderAdapter>> = {};
    for (const [name, provCfg] of Object.entries(config.aiProviders.providers)) {
      providerAdapters[name] = createProviderAdapter(name, provCfg);
    }
    const costTracker = createCostTracker({
      maxTokensPerRequest: Object.values(config.aiProviders.providers)[0]?.maxTokensPerRequest,
      dailyCostLimit: Object.values(config.aiProviders.providers)[0]?.dailyCostLimit,
      ...decisions?.budget,
    });
    const workerAiServiceConfig: AIServiceConfig = {
      providers: providerAdapters,
      decisions,
      defaultProvider: config.aiProviders.defaultProvider,
      defaultModel: config.aiProviders.defaultModel,
      costTracker,
      spendLimiter,
      promptRegistry,
      // PROMPT_{NAME}_* env overrides, as the server applies them; resolveAiOverrides merges over them.
      promptOverrides: config.aiProviders.promptOverrides
        ? { ...config.aiProviders.promptOverrides }
        : undefined,
      onAICostRecorded: workerOnAICostRecorded,
      enableStrictStructuredOutputs,
      providerConcurrency: aiProviderConcurrency,
      resolveProviderHeaders: resolveAIProviderHeaders,
      onProviderSpan: onAIProviderSpan,
      cache: config.aiProviders.cache,
      security: buildAISecurityConfig(
        classifiedEntities,
        config.aiProviders.security ?? (decisions ? {} : undefined),
      ),
    };
    let aiService = createAIService(workerAiServiceConfig);
    if (resolveAiOverrides) {
      aiService = wrapAIServiceWithDynamicOverrides(
        aiService,
        workerAiServiceConfig,
        resolveAiOverrides,
        db,
        aiOverridesCacheTtlMs !== undefined ? { cacheTtlMs: aiOverridesCacheTtlMs } : undefined,
      );
    }
    return aiService;
  }

  if (config.ai) {
    const adapter = createProviderAdapter(config.ai.provider, config.ai);
    const costTracker = createCostTracker({
      maxTokensPerRequest: config.ai.maxTokensPerRequest,
      dailyCostLimit: config.ai.dailyCostLimit,
      ...decisions?.budget,
    });
    return createAIService(
      singleProviderConfig(adapter, {
        decisions,
        security: decisions ? buildAISecurityConfig(classifiedEntities, {}) : undefined,
        costTracker,
        spendLimiter,
        promptRegistry,
        onAICostRecorded: workerOnAICostRecorded,
        enableStrictStructuredOutputs,
        providerConcurrency: aiProviderConcurrency,
        resolveProviderHeaders: resolveAIProviderHeaders,
        onProviderSpan: onAIProviderSpan,
        cache: config.ai.cache,
      }),
    );
  }

  if (decisions) {
    return createAIService({
      providers: {},
      defaultProvider: '',
      decisions,
      costTracker: createCostTracker(decisions.budget),
      spendLimiter,
      onAICostRecorded: workerOnAICostRecorded,
      security: buildAISecurityConfig(classifiedEntities, {}),
    });
  }

  return undefined;
}

export type ServerExtensions = Pick<
  ServerConfig,
  | 'onRoutesRegistered'
  | 'resolveAiOverrides'
  | 'aiOverridesCacheTtlMs'
  | 'onCapabilityError'
  | 'onProcessError'
  | 'classifyProcessError'
  | 'onAICostRecorded'
  | 'onAuditWriteFailure'
  | 'aiProviderConcurrency'
  | 'resolveAIProviderHeaders'
  | 'onAIProviderSpan'
  | 'onTelemetrySpan'
  | 'authorizeFlowAccess'
  | 'decisions'
  | 'enableStrictStructuredOutputs'
  | 'credentials'
  | 'authenticationRuntime'
  | 'bodyLimit'
  | 'requestIds'
  | 'rejectActionsOverGet'
  | 'dataPlaneResolver'
  | 'untenantedDataPlane'
  | 'resolveTenantRef'
  | 'requestDataPlane'
  | 'frameworkSchema'
> & {
  onFlowError?: WorkerPoolConfig['onFlowError'];
  /**
   * Called when a worker released a claimed flow execution because it lacks that execution's
   * definition (`export const onFlowDefinitionUnavailable`), after the worker's own metric.
   */
  onFlowDefinitionUnavailable?: WorkerPoolConfig['onFlowDefinitionUnavailable'];
  /** Called after an event delivery is dead-lettered (`export const onEventDeadLetter`). */
  onEventDeadLetter?: WorkerPoolConfig['onEventDeadLetter'];
  /** Tenant planes for the flow scheduler, from `app/server.ts` (`export const schedulePlanes`). */
  schedulePlanes?: WorkerPoolConfig['schedulePlanes'];
  /**
   * Tenant references the worker pool's outbox dispatcher and scheduler pump when the host
   * exports a `dataPlaneResolver` (`export const listTenantRefs`). Tenants resolved for
   * claimed work are pumped as well.
   */
  listTenantRefs?: WorkerPoolConfig['listTenantRefs'];
  /**
   * Where a claimed unit's repositories live under a host `dataPlaneResolver`
   * (`export const workerDataPlane`): the resolved tenant plane, or the control plane for a
   * host that routes tenant data itself. Flows are placed on the tenant plane either way.
   */
  workerDataPlane?: WorkerPoolConfig['unitDataPlane'];
  /**
   * Opt-in retention of finished framework rows, run by the worker pool
   * (`export const frameworkRetention = { keepDays: 30 }`, or `true` for the defaults).
   */
  frameworkRetention?: WorkerPoolConfig['frameworkRetention'];
  /**
   * Whether the worker's outbox dispatcher publishes `event_outbox` rows, per plane
   * (`export const pumpEventOutbox = (tenantRef) => …` or a boolean). Wins over
   * `workers.eventOutboxPump`.
   */
  pumpEventOutbox?: WorkerPoolConfig['pumpEventOutbox'];
  /**
   * Closes host-owned resources on shutdown (`export const onShutdown` / `export async function
   * onShutdown`): a tenant router, extra pools, SDK clients. `plumbus start` and `plumbus worker`
   * call it after HTTP is drained and the workers stopped, before queues and the main database
   * close, within `PLUMBUS_SHUTDOWN_TIMEOUT_MS`.
   */
  onShutdown?: OnShutdownHook;
  /**
   * The app's process setup (`export async function onBoot(ctx)`): run once per process in
   * every role — `plumbus dev`, `plumbus start` (all, api, worker), `plumbus worker` — before the
   * HTTP server or the worker pool starts. A throw stops startup.
   */
  onBoot?: OnBootHook;
  /**
   * `idempotencyStore` export of app/server.ts: a store, or a factory receiving the app
   * database (e.g. `(db) => createPostgresIdempotencyStore(db)`).
   */
  idempotencyStore?: IdempotencyStoreExtension;
  /**
   * `aiSpendLimiter` export of app/server.ts: a limiter, or a factory receiving the app
   * database (e.g. `(db) => createPostgresSpendLimiter(db, { limits })`).
   */
  aiSpendLimiter?: AISpendLimiterExtension;
  /**
   * `mcpServer` export of app/server.ts: MCP server identity (name, version, title,
   * websiteUrl, icons, instructions) used by `plumbus mcp serve`.
   */
  mcpServer?: McpServerIdentityConfig;
};

export {
  type IdempotencyStoreExtension,
  resolveIdempotencyStoreExtension,
} from './idempotency-store-extension.js';
export {
  type AISpendLimiterExtension,
  resolveAISpendLimiterExtension,
} from './spend-limiter-extension.js';
