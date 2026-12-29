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
      return wrapAIServiceWithDynamicOverrides(aiService, serviceConfig, resolveAiOverrides, db);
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

/**
 * Resolve overrides before each generation, including streaming.
 * The resolver returns dynamic overrides (e.g. from DB) that are merged
 * into the AI service config, taking priority over env-based config.
 */
export function wrapAIServiceWithDynamicOverrides(
  base: AIService,
  aiServiceConfig: AIServiceConfig,
  resolver: NonNullable<ServerConfig['resolveAiOverrides']>,
  db: PostgresJsDatabase,
): AIService {
  async function serviceForCall(): Promise<AIService> {
    const dynamic = await resolver(db);
    // Provider selection is captured at construction. Keep overrides local to this
    // invocation while sharing the adapters, cost tracker and scoped identity.
    return createAIService({
      ...aiServiceConfig,
      defaultProvider: dynamic.defaultProvider || aiServiceConfig.defaultProvider,
      defaultModel: dynamic.defaultModel || aiServiceConfig.defaultModel,
      promptOverrides: dynamic.promptOverrides
        ? { ...aiServiceConfig.promptOverrides, ...dynamic.promptOverrides }
        : aiServiceConfig.promptOverrides,
    });
  }

  return {
    withContext(identity) {
      const scopedConfig = { ...aiServiceConfig, budget: { ...identity } };
      return wrapAIServiceWithDynamicOverrides(
        createAIService(scopedConfig),
        scopedConfig,
        resolver,
        db,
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
