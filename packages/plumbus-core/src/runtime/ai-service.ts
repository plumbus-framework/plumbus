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
