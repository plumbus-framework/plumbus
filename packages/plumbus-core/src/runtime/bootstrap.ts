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

export type { DiscoverResourcesOptions, StrictDiscoveryDirectory } from '../cli/discover.js';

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

import { STRICT_DISCOVERY_DIRECTORIES, STRICT_DISCOVERY_ENV } from './strict-discovery.js';

/**
 * Discover app resources from app/ directories. A module that fails to import is skipped and
 * reported on stderr; with `PLUMBUS_STRICT_DISCOVERY=true` (or `strict`) it is an error.
 */
export async function discoverRuntimeResources(
  options?: DiscoverResourcesOptions,
): Promise<DiscoveredResources> {
  const { discoverResources } = await import('../cli/discover.js');
  const strict =
    options?.strict ??
    (process.env[STRICT_DISCOVERY_ENV]?.trim().toLowerCase() === 'true'
      ? STRICT_DISCOVERY_DIRECTORIES
      : undefined);
  return discoverResources(process.cwd(), { ...options, ...(strict ? { strict } : {}) });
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
      onAICostRecorded: workerOnAICostRecorded,
      enableStrictStructuredOutputs,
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
  | 'onAICostRecorded'
  | 'decisions'
  | 'enableStrictStructuredOutputs'
  | 'authenticationRuntime'
> & {
  onFlowError?: WorkerPoolConfig['onFlowError'];
  onEventDeadLetter?: WorkerPoolConfig['onEventDeadLetter'];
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
