import { z } from 'zod';
import { DataValidationError } from '../errors/index.js';
import type { DecisionRuntimeConfig } from '@plumbus/ai-decision/types';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AIServiceConfig } from '../ai/ai-service.js';
import { createAIService, singleProviderConfig } from '../ai/ai-service.js';
import { buildAISecurityConfig } from '../ai/security.js';
import type { AICostRecord } from '../ai/cost-tracker.js';
import { createCostTracker } from '../ai/cost-tracker.js';
import type { PromptRegistry } from '../ai/prompt-registry.js';
import { createProviderAdapter } from '../ai/provider.js';
import type { EntityDefinition } from '../types/entity.js';
import type { AISpendLimiter } from '../ai/spend/types.js';
import type { EntityRegistry } from '../data/registry.js';
import type { AIProvidersConfig, PlumbusConfig } from '../types/config.js';
import type { AIService, AICostContext } from '../types/context.js';
import type { ServerConfig } from '../server/bootstrap.js';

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

/** Build the AI service for HTTP requests, workers and scoped resource contexts. */
export function buildRuntimeAiService(options: BuildWorkerAiServiceOptions): AIService | undefined {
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

  if (!config.aiProviders && !config.ai && !decisions) return undefined;
  const classifiedEntities = [...(entities?.getAllEntities() ?? []), ...(securityEntities ?? [])];

  const recordCost = onAICostRecorded
    ? (record: AICostRecord, costContext: AICostContext | undefined) =>
        onAICostRecorded(record, costContext, db)
    : undefined;

  if (config.aiProviders) {
    const providerAdapters: AIServiceConfig['providers'] = {};
    for (const [name, provCfg] of Object.entries(config.aiProviders.providers)) {
      providerAdapters[name] = createProviderAdapter(name, provCfg);
    }
    const costTracker = createCostTracker({
      ...sharedProviderBudget(config.aiProviders),
      ...decisions?.budget,
    });
    const serviceConfig: AIServiceConfig = {
      providers: providerAdapters,
      decisions,
      defaultProvider: config.aiProviders.defaultProvider,
      defaultModel: config.aiProviders.defaultModel,
      promptOverrides: config.aiProviders.promptOverrides,
      costTracker,
      spendLimiter,
      promptRegistry,
      onAICostRecorded: recordCost,
      enableStrictStructuredOutputs,
      cache: config.aiProviders.cache,
      security: buildAISecurityConfig(
        classifiedEntities,
        config.aiProviders.security ?? (decisions ? {} : undefined),
      ),
    };
    const aiService = createAIService(serviceConfig);
    if (resolveAiOverrides) {
      return wrapAIServiceWithDynamicOverrides(aiService, serviceConfig, resolveAiOverrides, db, {
        cacheTtlMs: aiOverridesCacheTtlMs,
      });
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
        security: buildAISecurityConfig(
          classifiedEntities,
          config.ai.security ?? (decisions ? {} : undefined),
        ),
        costTracker,
        spendLimiter,
        promptRegistry,
        onAICostRecorded: recordCost,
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
      onAICostRecorded: recordCost,
      security: buildAISecurityConfig(classifiedEntities, {}),
    });
  }

  return undefined;
}

/** The API and workers each share a tracker across providers. Honor every configured cap. */
function sharedProviderBudget(config: AIProvidersConfig) {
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

const dynamicOverridesOptionsSchema = z
  .object({
    cacheTtlMs: z.number().finite().min(0).optional(),
  })
  .optional();

export interface DynamicOverridesOptions {
  /**
   * Cache TTL in milliseconds for resolved dynamic overrides (default: `0`, disabled).
   * Must be a non-negative finite number. Concurrent calls always coalesce onto a single
   * in-flight resolver call, and errors are never cached.
   */
  cacheTtlMs?: number;
}

type DynamicOverridesResult = Awaited<ReturnType<NonNullable<ServerConfig['resolveAiOverrides']>>>;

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

interface DynamicOverridesState {
  cacheTtlMs: number;
  cachedResult?: DynamicOverridesResult;
  expiresAt: number;
  inFlight: Promise<DynamicOverridesResult> | null;
}

function createDynamicOverridesWrapper(
  base: AIService,
  aiServiceConfig: AIServiceConfig,
  resolver: NonNullable<ServerConfig['resolveAiOverrides']>,
  db: PostgresJsDatabase,
  state: DynamicOverridesState,
): AIService {
  async function resolveDynamicOverrides(): Promise<DynamicOverridesResult> {
    if (state.cacheTtlMs > 0 && state.cachedResult !== undefined && Date.now() < state.expiresAt) {
      return state.cachedResult;
    }

    if (!state.inFlight) {
      // Wrap via `Promise.resolve().then(...)` so both synchronous plain-JS resolvers and
      // synchronous throws normalize cleanly into a settled promise and always clear `inFlight`.
      const pending = Promise.resolve()
        .then(() => resolver(db))
        .then((dynamic) => {
          const snapshot = cloneDynamicOverridesResult(dynamic);
          if (state.cacheTtlMs > 0) {
            state.cachedResult = snapshot;
            state.expiresAt = Date.now() + state.cacheTtlMs;
          }
          return snapshot;
        });
      state.inFlight = pending;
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

  async function serviceForCall(): Promise<AIService> {
    const dynamic = await resolveDynamicOverrides();
    // Only the lookup is shared. Capture defaults and scoped identity for the
    // entire generation, even if another call refreshes them during a retry.
    const basePrompts = clonePromptOverrides(aiServiceConfig.promptOverrides);
    return createAIService({
      ...aiServiceConfig,
      defaultProvider: dynamic.defaultProvider || aiServiceConfig.defaultProvider,
      defaultModel: dynamic.defaultModel || aiServiceConfig.defaultModel,
      promptOverrides: dynamic.promptOverrides
        ? { ...basePrompts, ...clonePromptOverrides(dynamic.promptOverrides) }
        : basePrompts,
    });
  }

  return {
    withContext(identity) {
      const scopedConfig = { ...aiServiceConfig, budget: { ...identity } };
      return createDynamicOverridesWrapper(
        createAIService(scopedConfig),
        scopedConfig,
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
      return (await serviceForCall()).generate(params);
    },
    generateWithUsage: (async (config: Parameters<AIService['generateWithUsage']>[0]) => {
      return (await serviceForCall()).generateWithUsage(config);
    }) as AIService['generateWithUsage'],
    async *streamGenerate(params) {
      yield* (await serviceForCall()).streamGenerate(params);
    },
    extract(params) {
      return base.extract(params);
    },
    classify(params) {
      return base.classify(params);
    },
    retrieve(params) {
      return base.retrieve(params);
    },
  };
}

/**
 * Wraps an AI service to call a resolver before generation.
 * The resolver returns dynamic overrides (e.g. from DB) that are merged
 * into the calling scope's private generation config, taking priority over env-based config
 * while leaving `extract()`, `classify()`, and the caller's root config untouched.
 *
 * Concurrent calls (including across `withContext()` clones) coalesce onto a single
 * in-flight resolver call. Optional `options.cacheTtlMs` caches resolved overrides
 * across sequential calls; errors are never cached.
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
  const baseConfig = {
    ...aiServiceConfig,
    promptOverrides: clonePromptOverrides(aiServiceConfig.promptOverrides),
  };
  return createDynamicOverridesWrapper(base, baseConfig, resolver, db, {
    cacheTtlMs: parsed.data?.cacheTtlMs ?? 0,
    expiresAt: 0,
    inFlight: null,
  });
}
