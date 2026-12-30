import type {
  DecisionQuestions,
  DecisionResult,
  DecisionRuntimeConfig,
  DecisionRuntimeModule,
} from '@plumbus/ai-decision/types';
import { withDecisionSpendLimits, withSpendLimits } from './spend/guard.js';
import type { AISpendLimiter } from './spend/types.js';
// ── AI Service Implementation ──
// Full ctx.ai implementation: generate, extract, classify, retrieve
// Integrates: provider adapter, prompt registry, validation, cost tracking, security, RAG, explainability

import { z } from 'zod';
import { AIBudgetExceededError, AISecurityBlockedError } from '../errors/data-errors.js';
import { createErrorService } from '../errors/index.js';
import type {
  AICostContext,
  AIDecideConfig,
  AIDocument,
  AIFinalGenerateResult,
  AIGenerateWithUsageConfig,
  AIService,
  AIStreamEvent,
  AIToolCallsGenerateResult,
  AIToolEnabledGenerateResult,
} from '../types/context.js';
import { deepFreeze } from '../types/deep-freeze.js';
import type { AIReasoningConfig, PromptDefinition, ReasoningEffort } from '../types/prompt.js';
import type { AICostRecord, AICostRecordInput, CostTracker } from './cost-tracker.js';
import {
  type AIExplainabilityTracker,
  createReadOnceView,
  snapshotValue,
} from './explainability.js';
import { firstModel } from './model-name.js';
import { estimateModelCost as calculateModelCost, findModelRate } from './model-pricing.js';
import type { PromptRegistry } from './prompt-registry.js';
import {
  type AIPromptCacheOption,
  type AIProviderAdapter,
  type AITool,
  type AIToolCall,
  type AIToolChoice,
  type AIToolExecutionOptions,
  type ChatMessage,
  normalizeFinishReason,
  type ProviderAssistantState,
  type ProviderRequest,
  type TokenUsage,
} from './provider.js';
import type { RAGPipeline } from './rag/pipeline.js';
import { AIIncompleteOutputError, AIInvalidRequestError, AIRefusalError } from './refusal.js';
import type { AISecurityConfig } from './security.js';
import { checkPromptSecurity } from './security.js';
import { normalizeCost, validateTokenUsage } from './usage-validation.js';
import {
  AIValidationError,
  generateWithValidation,
  sumUsage,
  type ValidationRetryConfig,
} from './validation.js';
import { zodToProviderJsonSchema } from './zod-to-provider-schema.js';

// Re-export AICostContext from the public ai module barrel.
export type { AICostContext };

/**
 * Framework-level hook fired after every AI call completes (success or
 * failure) and the in-memory cost tracker has been updated. Consumers wire
 * this in through `ServerConfig.onAICostRecorded` to persist per-call spend
 * to their own ledger (e.g. an app-owned per-project cost ledger).
 */
export type OnAICostRecorded = (
  record: AICostRecord,
  costContext?: AICostContext,
) => Promise<void> | void;

// ── AI Service Config ──
export interface AIServiceConfig {
  /** Multiple provider adapters keyed by name (e.g. "openai", "anthropic") */
  providers: Record<string, AIProviderAdapter>;
  /** Which provider to use when a prompt doesn't specify one */
  defaultProvider: string;
  /** Explicit decision providers and named definitions; independent of text providers. */
  decisions?: DecisionRuntimeConfig;
  promptRegistry?: PromptRegistry;
  costTracker?: CostTracker;
  /**
   * Hard spending limits: every billable call reserves its maximum cost before it is sent, and
   * is refused when a limit has no room, or when its price or maximum is unknown.
   */
  spendLimiter?: AISpendLimiter;
  ragPipeline?: RAGPipeline;
  explainability?: AIExplainabilityTracker;
  security?: AISecurityConfig;
  validation?: ValidationRetryConfig;
  /** Default model name */
  defaultModel?: string /** Per-prompt model/provider overrides from config/env */;
  /** Enable provider-side constrained decoding for JSON-output prompt schemas. */
  enableStrictStructuredOutputs?: boolean;
  /**
   * Default prompt-caching preference for Anthropic / Bedrock. Per-call
   * `cache` on generate / streamGenerate overrides this. OpenAI ignores it.
   */
  cache?: AIPromptCacheOption;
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
    }
  > /** Budget enforcement settings */;
  budget?: {
    tenantId?: string;
    actor?: string;
    /** Flow execution the calls belong to; the `run` scope of spending limits. */
    runId?: string;
  };
  /**
   * Optional framework hook fired after every AI call completes and the
   * in-memory cost tracker has been updated. Used by consumer apps to
   * persist a ledger row per AI call (success or failure). Thrown errors
   * in the hook are caught and logged to stderr but never propagate.
   */
  onAICostRecorded?: OnAICostRecorded;
}

/** Convenience: create config from a single provider (backward compat) */
export function singleProviderConfig(
  provider: AIProviderAdapter,
  rest?: Omit<AIServiceConfig, 'providers' | 'defaultProvider'>,
): AIServiceConfig {
  return {
    providers: { [provider.name]: provider },
    defaultProvider: provider.name,
    ...rest,
  };
}

function resolveReasoningOverride(
  reasoning: AIReasoningConfig | null | undefined,
  inherited: AIReasoningConfig | undefined,
): AIReasoningConfig | undefined {
  if (reasoning !== undefined) return reasoning ?? undefined;
  return inherited;
}

// Module-level WeakMap so `AIService.withContext()` and sibling service instances
// reuse converted Zod→JSON provider schemas for static schemas without leaking
// unreachable schemas. Dynamic schemas (z.lazy, z.default, z.catch, z.effects, or
// accessor-backed object shapes) bypass the cache, live guards invalidate mutated
// `z.late.object()` shapes and mutable union/enum/tuple collections, and cached
// JSON schemas are recursively frozen so custom adapters cannot mutate shared state
// across tenants/services.
interface CachedProviderSchemaEntry {
  schema: Record<string, unknown>;
  shapeGuards?: Array<{
    shapeFn: () => unknown;
    expectedFields: [string, unknown][];
  }>;
  arrayGuards?: Array<{
    source: readonly unknown[];
    expectedItems: unknown[];
  }>;
  recordGuards?: Array<{
    source: Record<string, unknown>;
    expectedEntries: [string, unknown][];
  }>;
}

const sharedResponseSchemaCache = new WeakMap<z.ZodTypeAny, CachedProviderSchemaEntry>();

function freezeJsonSchema<T>(value: T, seen = new Set<object>()): T {
  if (value === null || typeof value !== 'object') return value;
  const obj = value as object;
  if (seen.has(obj)) return value;
  seen.add(obj);
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      freezeJsonSchema(obj[i], seen);
    }
  } else {
    for (const key of Object.keys(obj)) {
      freezeJsonSchema((obj as Record<string, unknown>)[key], seen);
    }
  }
  return Object.freeze(value);
}

interface ProviderSchemaGuards {
  shapeGuards: NonNullable<CachedProviderSchemaEntry['shapeGuards']>;
  arrayGuards: NonNullable<CachedProviderSchemaEntry['arrayGuards']>;
  recordGuards: NonNullable<CachedProviderSchemaEntry['recordGuards']>;
}

function isCacheableProviderZodSchema(
  schema: unknown,
  seen: Set<unknown>,
  guards: ProviderSchemaGuards,
): boolean {
  if (!schema || typeof schema !== 'object') return false;
  if (seen.has(schema)) return true;
  seen.add(schema);
  const def = (schema as { _def?: Record<string, unknown> })._def;
  if (!def || typeof def !== 'object') return false;
  const typeName = def.typeName;
  if (
    typeName === 'ZodLazy' ||
    typeName === 'ZodDefault' ||
    typeName === 'ZodCatch' ||
    typeName === 'ZodEffects' ||
    typeName === 'ZodPromise'
  ) {
    return false;
  }
  if (typeName === 'ZodObject') {
    const shapeFn = def.shape;
    if (typeof shapeFn !== 'function') return false;
    const shape = (shapeFn as () => unknown)();
    if (!shape || typeof shape !== 'object') return false;
    const proto = Object.getPrototypeOf(shape);
    if (proto !== Object.prototype && proto !== null) return false;
    if (Object.getOwnPropertySymbols(shape).length > 0) return false;
    const expectedFields: [string, unknown][] = [];
    for (const key of Object.keys(shape)) {
      const desc = Object.getOwnPropertyDescriptor(shape, key);
      if (!desc || desc.get !== undefined || desc.set !== undefined) return false;
      expectedFields.push([key, desc.value]);
      if (!isCacheableProviderZodSchema(desc.value, seen, guards)) return false;
    }
    guards.shapeGuards.push({ shapeFn: shapeFn as () => unknown, expectedFields });
    if (def.catchall && !isCacheableProviderZodSchema(def.catchall, seen, guards)) return false;
    return true;
  }
  if (typeName === 'ZodArray') {
    return isCacheableProviderZodSchema(def.type, seen, guards);
  }
  if (
    typeName === 'ZodOptional' ||
    typeName === 'ZodNullable' ||
    typeName === 'ZodBranded' ||
    typeName === 'ZodReadonly'
  ) {
    return isCacheableProviderZodSchema(def.innerType ?? def.type, seen, guards);
  }
  if (typeName === 'ZodEnum') {
    if (!Array.isArray(def.values)) return false;
    guards.arrayGuards.push({ source: def.values, expectedItems: [...def.values] });
    return true;
  }
  if (typeName === 'ZodNativeEnum') {
    if (!def.values || typeof def.values !== 'object') return false;
    const source = def.values as Record<string, unknown>;
    const expectedEntries: [string, unknown][] = [];
    for (const key of Object.keys(source)) {
      const desc = Object.getOwnPropertyDescriptor(source, key);
      if (!desc || desc.get !== undefined || desc.set !== undefined) return false;
      expectedEntries.push([key, desc.value]);
    }
    guards.recordGuards.push({ source, expectedEntries });
    return true;
  }
  if (typeName === 'ZodTuple') {
    const items = Array.isArray(def.items) ? def.items : [];
    guards.arrayGuards.push({ source: items, expectedItems: [...items] });
    for (const item of items) {
      if (!isCacheableProviderZodSchema(item, seen, guards)) return false;
    }
    if (def.rest && !isCacheableProviderZodSchema(def.rest, seen, guards)) return false;
    return true;
  }
  if (typeName === 'ZodRecord') {
    if (def.keyType && !isCacheableProviderZodSchema(def.keyType, seen, guards)) return false;
    return isCacheableProviderZodSchema(def.valueType, seen, guards);
  }
  if (typeName === 'ZodMap') {
    return (
      isCacheableProviderZodSchema(def.keyType, seen, guards) &&
      isCacheableProviderZodSchema(def.valueType, seen, guards)
    );
  }
  if (typeName === 'ZodSet') {
    return isCacheableProviderZodSchema(def.valueType, seen, guards);
  }
  if (typeName === 'ZodUnion' || typeName === 'ZodDiscriminatedUnion') {
    const options = Array.isArray(def.options) ? def.options : [];
    guards.arrayGuards.push({ source: options, expectedItems: [...options] });
    for (const opt of options) {
      if (!isCacheableProviderZodSchema(opt, seen, guards)) return false;
    }
    return true;
  }
  if (typeName === 'ZodIntersection') {
    return (
      isCacheableProviderZodSchema(def.left, seen, guards) &&
      isCacheableProviderZodSchema(def.right, seen, guards)
    );
  }
  if (typeName === 'ZodPipeline') {
    return (
      isCacheableProviderZodSchema(def.in, seen, guards) &&
      isCacheableProviderZodSchema(def.out, seen, guards)
    );
  }
  return true;
}

function areProviderSchemaGuardsValid(entry: CachedProviderSchemaEntry): boolean {
  if (entry.shapeGuards) {
    for (const guard of entry.shapeGuards) {
      const shape = guard.shapeFn();
      if (!shape || typeof shape !== 'object') return false;
      const proto = Object.getPrototypeOf(shape);
      if (proto !== Object.prototype && proto !== null) return false;
      if (Object.getOwnPropertySymbols(shape).length > 0) return false;
      const keys = Object.keys(shape);
      if (keys.length !== guard.expectedFields.length) return false;
      for (let i = 0; i < keys.length; i++) {
        const pair = guard.expectedFields[i];
        if (!pair || keys[i] !== pair[0]) return false;
        const desc = Object.getOwnPropertyDescriptor(shape, pair[0]);
        if (
          !desc ||
          desc.get !== undefined ||
          desc.set !== undefined ||
          !Object.is(desc.value, pair[1])
        ) {
          return false;
        }
      }
    }
  }
  if (entry.arrayGuards) {
    for (const guard of entry.arrayGuards) {
      if (guard.source.length !== guard.expectedItems.length) return false;
      for (let i = 0; i < guard.expectedItems.length; i++) {
        if (!Object.is(guard.source[i], guard.expectedItems[i])) return false;
      }
    }
  }
  if (entry.recordGuards) {
    for (const guard of entry.recordGuards) {
      const keys = Object.keys(guard.source);
      if (keys.length !== guard.expectedEntries.length) return false;
      for (let i = 0; i < keys.length; i++) {
        const pair = guard.expectedEntries[i];
        if (!pair || keys[i] !== pair[0]) return false;
        const desc = Object.getOwnPropertyDescriptor(guard.source, pair[0]);
        if (
          !desc ||
          desc.get !== undefined ||
          desc.set !== undefined ||
          !Object.is(desc.value, pair[1])
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

function getCachedProviderJsonSchema(
  schema: z.ZodTypeAny,
  promptName: string,
): Record<string, unknown> {
  const cached = sharedResponseSchemaCache.get(schema);
  if (cached) {
    if (areProviderSchemaGuardsValid(cached)) {
      return cached.schema;
    }
    sharedResponseSchemaCache.delete(schema);
  }
  const guards: ProviderSchemaGuards = { shapeGuards: [], arrayGuards: [], recordGuards: [] };
  const cacheable = isCacheableProviderZodSchema(schema, new Set(), guards);
  const converted = zodToProviderJsonSchema(schema, { promptName });
  if (!cacheable) {
    return converted.schema;
  }
  const frozen = freezeJsonSchema(converted.schema);
  const entry: CachedProviderSchemaEntry = { schema: frozen };
  if (guards.shapeGuards.length > 0) entry.shapeGuards = guards.shapeGuards;
  if (guards.arrayGuards.length > 0) entry.arrayGuards = guards.arrayGuards;
  if (guards.recordGuards.length > 0) entry.recordGuards = guards.recordGuards;
  sharedResponseSchemaCache.set(schema, entry);
  return frozen;
}

let cachedDecisionRuntime: DecisionRuntimeModule | undefined;
let cachedDecisionRuntimePromise: Promise<DecisionRuntimeModule> | undefined;
let decisionRuntimeGeneration = 0;

function defaultLoadDecisionRuntime(): Promise<DecisionRuntimeModule> {
  // Runtime loading keeps the shared package's core error/Zod imports out of initialization.
  const packageName = '@plumbus/ai-decision';
  return import(packageName) as Promise<DecisionRuntimeModule>;
}

/**
 * @internal Memoizes dynamic loading of `@plumbus/ai-decision`, clearing the
 * cached promise on rejection so transient load errors can retry cleanly.
 */
export function loadDecisionRuntime(
  loader: () => Promise<DecisionRuntimeModule> = defaultLoadDecisionRuntime,
): Promise<DecisionRuntimeModule> {
  if (cachedDecisionRuntime) return Promise.resolve(cachedDecisionRuntime);
  if (!cachedDecisionRuntimePromise) {
    const generation = decisionRuntimeGeneration;
    cachedDecisionRuntimePromise = loader().then(
      (mod) => {
        if (generation === decisionRuntimeGeneration) {
          cachedDecisionRuntime = mod;
        }
        return mod;
      },
      (err) => {
        if (generation === decisionRuntimeGeneration) {
          cachedDecisionRuntimePromise = undefined;
        }
        throw err;
      },
    );
  }
  return cachedDecisionRuntimePromise;
}

/** @internal Clears cached `@plumbus/ai-decision` runtime (for tests). */
export function resetDecisionRuntimeCache(): void {
  decisionRuntimeGeneration += 1;
  cachedDecisionRuntime = undefined;
  cachedDecisionRuntimePromise = undefined;
}

const classifyOptionsSchema = z.object({
  provider: z.string().trim().min(1).optional(),
  model: z
    .string()
    .transform((model) => firstModel(model))
    .optional(),
  threshold: z.number().finite().min(0).max(1).optional(),
});

const classifyParamsSchema = z.object({
  labels: z.array(z.string().min(1)).min(1).max(256),
  text: z.string(),
});

const classifyOutputSchema = z.array(z.string());

const classifyOutputJsonSchema = deepFreeze(
  zodToProviderJsonSchema(classifyOutputSchema, {
    promptName: 'classify',
  }).schema,
);

/** Operations recorded after the fact by speech layers, not sent through a provider adapter. */
const UNRESERVED_OPERATIONS = new Set<string>(['transcribe', 'synthesize', 'transport']);

export function createAIService(config: AIServiceConfig): AIService {
  const {
    providers,
    promptRegistry,
    costTracker,
    ragPipeline,
    explainability,
    security,
    onAICostRecorded,
    spendLimiter,
  } = config;

  /** Who a call is for, as spending limits see it. */
  function spendContext(operation: string, costContext: AICostContext | undefined) {
    return {
      operation,
      tenantId: config.budget?.tenantId,
      actor: config.budget?.actor,
      runId: config.budget?.runId,
      ...(costContext ? { costContext } : {}),
      ...(config.defaultModel !== undefined ? { defaultModel: config.defaultModel } : {}),
    };
  }

  function resolveProvider(
    providerName: string | undefined,
    operation: 'generate' | 'extract' | 'classify',
    costContext: AICostContext | undefined,
  ) {
    const name = providerName ?? config.defaultProvider;
    const registered = providers[name];
    if (!registered) {
      const available = Object.keys(providers).join(', ');
      throw new Error(`AI provider "${name}" not configured. Available: ${available}`);
    }

    // One instance per logical call. Mark dispatch *inside* both budget guards:
    // a denied reservation or token check must never create an unknown-cost row.
    let dispatched = false;
    const defaultModel = firstModel(registered.defaultModel);
    // Apply the adapter default only at dispatch. It must not override the
    // response model when pricing a call that left the model unspecified.
    function forDispatch(request: ProviderRequest): ProviderRequest {
      return request.model || !defaultModel ? request : { ...request, model: defaultModel };
    }
    const tracked: AIProviderAdapter = {
      ...registered,
      name: registered.name,
      reportsRetries: registered.reportsRetries,
      defaultModel,
      complete(request) {
        dispatched = true;
        return registered.complete(forDispatch(request));
      },
      stream(request) {
        dispatched = true;
        return registered.stream(forDispatch(request));
      },
      embed: (request) => registered.embed(request),
    };
    const adapter = spendLimiter
      ? withSpendLimits(tracked, spendLimiter, spendContext(operation, costContext))
      : tracked;

    // Keep completed attempts independently of the final error. A validation
    // retry can throw any value, including an error with no accounting fields.
    let responseModel: string | undefined;
    type Attempts = { model: string; usage: TokenUsage; cost: number | null };
    let priced: Attempts | undefined;
    let unpriced: Attempts | undefined;

    function modelFor(request: ProviderRequest) {
      return firstModel(request.model, responseModel, adapter.defaultModel) ?? adapter.name;
    }

    function account(usage: TokenUsage, cost: number | undefined, model: string) {
      const previous = cost == null ? unpriced : priced;
      const total = {
        model,
        usage: previous ? sumUsage(previous.usage, usage) : usage,
        cost: cost == null ? null : (previous?.cost ?? 0) + cost,
      };
      if (cost == null) unpriced = total;
      else priced = total;
    }

    async function recordFailure(
      err: unknown,
      request: ProviderRequest,
      start: number,
      promptName?: string,
      stream?: { usage?: TokenUsage; cost?: number },
    ) {
      // Keep unknown charges separate so a failed retry cannot erase earlier
      // spend, or make an opaque failure look free under a dollar budget.
      const fallbackUsed = stream && (priced || unpriced || dispatched) ? true : undefined;
      const zero = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      if (dispatched && !(err instanceof AIInvalidRequestError)) {
        account(zero, undefined, modelFor(request));
      }
      if (stream) {
        account(
          stream.usage ?? zero,
          stream.cost,
          firstModel(request.model, adapter.defaultModel) ?? adapter.name,
        );
      }
      if (!priced && !unpriced) return;
      const entry = {
        provider: adapter.name,
        promptName,
        operation,
        latencyMs: performance.now() - start,
        status: getTypedAIErrorStatus(err),
        errorMessage: err instanceof Error ? err.message : String(err),
        fallbackUsed,
      };
      for (const attempts of [priced, unpriced]) {
        if (attempts) await recordProviderCost({ ...entry, ...attempts }, costContext, false);
      }
    }

    // Every provider attempt, including validation retries, checks the budget.
    // Skip expensive JSON.stringify token estimation when no costTracker or token limit is active.
    const checkRequest = (request: ProviderRequest): void => {
      if (!costTracker) return;
      if (costTracker.hasTokenLimit === false) {
        checkBudget();
        return;
      }
      const input = JSON.stringify({
        system: request.system,
        prompt: request.prompt,
        messages: request.messages,
        tools: request.tools,
        responseSchema: request.responseSchema,
      });
      checkBudget(Math.ceil(Buffer.byteLength(input, 'utf8') / 4) + (request.maxTokens ?? 0));
    };
    return {
      ...adapter,
      name: adapter.name,
      modelFor,
      recordFailure,
      get dispatched() {
        return dispatched;
      },
      embed: (request) => adapter.embed(request),
      async complete(request) {
        dispatched = false;
        checkRequest(request);
        try {
          const response = await adapter.complete(request);
          validateTokenUsage(response.usage);
          responseModel = response.model;
          const model = modelFor(request);
          const { usage } = response;
          const cost =
            normalizeCost(response.cost) ??
            calculateModelCost(usage.inputTokens, usage.outputTokens, model, usage);
          account(usage, cost, model);
          dispatched = false;
          return { ...response, model, cost };
        } catch (err) {
          if (err instanceof AIRefusalError || err instanceof AIIncompleteOutputError) {
            responseModel = err.model;
            const model = modelFor(request);
            if (err.usage.totalTokens > 0) {
              const { usage } = err;
              account(
                usage,
                calculateModelCost(usage.inputTokens, usage.outputTokens, model, usage),
                model,
              );
              dispatched = false;
            }
            if (!err.model?.trim()) {
              throw err instanceof AIIncompleteOutputError
                ? new AIIncompleteOutputError({ ...err, model })
                : new AIRefusalError({ ...err, model });
            }
          }
          throw err;
        }
      },
      async *stream(request) {
        checkRequest(request);
        for await (const event of adapter.stream(request)) {
          if (event.usage) validateTokenUsage(event.usage);
          if (event.cost === undefined) {
            yield event;
          } else {
            const normalizedCost = normalizeCost(event.cost) ?? undefined;
            yield normalizedCost === event.cost ? event : { ...event, cost: normalizedCost };
          }
        }
        dispatched = false;
      },
    } satisfies AIProviderAdapter & {
      modelFor: typeof modelFor;
      recordFailure: typeof recordFailure;
      readonly dispatched: boolean;
    };
  }

  function getSingleTextFieldName(schema: z.ZodTypeAny): string | undefined {
    const shape = schema instanceof z.ZodObject ? schema.shape : undefined;
    if (!shape) return undefined;
    const keys = Object.keys(shape);
    const firstKey = keys[0];
    if (keys.length === 1 && firstKey && shape[firstKey] instanceof z.ZodString) {
      return firstKey;
    }
    return undefined;
  }

  function getStrictResponseSchema(
    promptName: string,
    promptDef: PromptDefinition | undefined,
  ): Record<string, unknown> | undefined {
    if (!promptDef) return undefined;
    if (!config.enableStrictStructuredOutputs) {
      if (promptDef.requireStrictStructuredOutputs) {
        throw new Error(
          `Prompt "${promptName}" requires provider-side structured outputs, but enableStrictStructuredOutputs is disabled`,
        );
      }
      return undefined;
    }
    if (promptDef.disableStrictStructuredOutputs) {
      if (promptDef.requireStrictStructuredOutputs) {
        throw new Error(
          `Prompt "${promptName}" cannot require strict structured outputs while disableStrictStructuredOutputs is set`,
        );
      }
      return undefined;
    }
    if (getSingleTextFieldName(promptDef.output) || promptDef.output instanceof z.ZodString) {
      if (promptDef.requireStrictStructuredOutputs) {
        throw new Error(
          `Prompt "${promptName}" requires provider-side structured outputs, but single-string output schemas use text mode`,
        );
      }
      return undefined;
    }

    return getCachedProviderJsonSchema(promptDef.output, promptName);
  }

  function getTypedAIErrorStatus(err: unknown): 'refused' | 'incomplete' | 'failed' {
    if (err instanceof AIRefusalError) return 'refused';
    if (err instanceof AIIncompleteOutputError) return 'incomplete';
    return 'failed';
  }

  function getTypedAIErrorUsage(err: unknown): TokenUsage | undefined {
    if (err instanceof AIRefusalError || err instanceof AIIncompleteOutputError) {
      return err.usage;
    }
    return undefined;
  }

  /**
   * Centralized cost recorder: updates the in-memory tracker and fires the
   * optional `onAICostRecorded` hook. Hook errors are swallowed so a
   * misbehaving hook can never break the AI call. The `status` default and
   * id/timestamp generation mirror what `createCostTracker` does internally
   * so the hook gets a fully-formed `AICostRecord`.
   */
  async function recordProviderCost(
    entry: AICostRecordInput,
    costContext: AICostContext | undefined,
    inferCatalogCost = true,
  ): Promise<void> {
    entry = {
      ...entry,
      tenantId: config.budget ? config.budget.tenantId : entry.tenantId,
      actor: config.budget ? config.budget.actor : entry.actor,
      cost:
        (entry.cost == null ? undefined : normalizeCost(entry.cost)) ??
        (inferCatalogCost &&
        entry.operation !== 'decide' &&
        entry.cost == null &&
        entry.usage.totalTokens > 0 &&
        findModelRate(entry.model)
          ? calculateModelCost(entry.usage.inputTokens, entry.usage.outputTokens, entry.model, {
              cachedInputTokens: entry.usage.cachedInputTokens,
              cacheWriteTokens: entry.usage.cacheWriteTokens,
            })
          : null),
    };
    const finalEntry: AICostRecord = {
      ...entry,
      usage: { ...entry.usage },
      ...(entry.mediaUsage ? { mediaUsage: { ...entry.mediaUsage } } : {}),
      cost: normalizeCost(entry.cost),
      status: entry.status ?? 'success',
      id: crypto.randomUUID(),
      timestamp: new Date(),
    };
    costTracker?.record(finalEntry);
    // Speech is billed outside ctx.ai, so it has no reservation; the limits still count it.
    if (spendLimiter && finalEntry.cost != null && UNRESERVED_OPERATIONS.has(entry.operation)) {
      const { defaultModel: _defaultModel, ...identity } = spendContext(
        entry.operation,
        costContext,
      );
      try {
        await spendLimiter.record(
          { ...identity, provider: finalEntry.provider, model: finalEntry.model },
          finalEntry.cost,
        );
      } catch (err) {
        console.error(
          `[plumbus:ai] Could not count ${entry.operation} spend against the limits: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (onAICostRecorded) {
      try {
        await onAICostRecorded(structuredClone(finalEntry), costContext);
      } catch (hookErr) {
        const msg = hookErr instanceof Error ? hookErr.message : String(hookErr);
        console.error(`[plumbus:ai] onAICostRecorded hook threw: ${msg}`);
      }
    }
  }

  function checkBudget(estimatedTokens?: number, estimatedCostUsd?: number): void {
    if (!costTracker) return;
    const result = costTracker.checkBudget({
      tenantId: config.budget?.tenantId,
      estimatedTokens,
      estimatedCostUsd,
    });
    if (!result.allowed) {
      throw new AIBudgetExceededError(result.reason ?? 'budget exceeded');
    }
  }

  function buildPromptText(
    promptName: string,
    input: Record<string, unknown>,
  ): {
    system?: string;
    text: string;
    model?: string;
    provider?: string;
    temperature?: number;
    maxTokens?: number;
    reasoning?: AIReasoningConfig;
    reasoningEffort?: ReasoningEffort;
    appendUnsubstitutedInput?: boolean;
    /**
     * Set of input keys that had a `{{key}}` placeholder in the prompt
     * system or description and were therefore inlined into the provider
     * request. Callers should
     * exclude these from any `Input: ${JSON.stringify(...)}` append to
     * avoid sending the same value twice in one request.
     */
    substitutedKeys: Set<string>;
  } {
    if (!promptRegistry) {
      // No registry — treat promptName as raw prompt text
      return { text: promptName, substitutedKeys: new Set() };
    }
    const def = promptRegistry.get(promptName);
    // Validate input against prompt input schema
    def.input.parse(input);

    // Simple template resolution: replace top-level {{key}} placeholders.
    const substitutedKeys = new Set<string>();
    const renderTemplate = (template: string): string => {
      return template.replace(/\{\{([^{}]+)\}\}/g, (placeholder, key: string) => {
        if (!Object.hasOwn(input, key)) return placeholder;
        substitutedKeys.add(key);
        return String(input[key]);
      });
    };
    const system = def.system ? renderTemplate(def.system) : undefined;
    const text = renderTemplate(def.description ?? promptName);

    // Resolution chain: config/env override → prompt-level → defaults
    // Look up override by prompt name (dots replaced with underscores for env var matching)
    const overrideKey = promptName.toLowerCase().replaceAll('.', '_');
    const override = config.promptOverrides?.[overrideKey] ?? config.promptOverrides?.[promptName];

    return {
      system,
      text,
      model: firstModel(override?.model, def.model?.name),
      provider: override?.provider ?? def.model?.provider,
      temperature: override?.temperature ?? def.model?.temperature,
      maxTokens: override?.maxTokens ?? def.model?.maxTokens,
      reasoning: override?.reasoning ?? def.model?.reasoning,
      reasoningEffort: override?.reasoningEffort ?? def.model?.reasoningEffort,
      appendUnsubstitutedInput: def.appendUnsubstitutedInput,
      substitutedKeys,
    };
  }

  /**
   * Builds the final prompt string the provider sees, given a rendered
   * `promptInfo` (with placeholders already substituted) and the original
   * input object. Any keys that were inlined as `{{key}}` in the description
   * are stripped from the appended `Input: ...` JSON blob to prevent the
   * same value from being sent twice in one HTTP body.
   */
  function buildBasePrompt(
    promptInfo: {
      text: string;
      substitutedKeys?: Set<string>;
      appendUnsubstitutedInput?: boolean;
    },
    inputForAI: Record<string, unknown>,
  ): string {
    if (promptInfo.appendUnsubstitutedInput === false) {
      return promptInfo.text;
    }
    const substituted = promptInfo.substitutedKeys ?? new Set<string>();
    const remaining: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(inputForAI)) {
      if (!substituted.has(key)) {
        remaining[key] = value;
      }
    }
    if (Object.keys(remaining).length === 0) {
      return promptInfo.text;
    }
    return `${promptInfo.text}\n\nInput: ${JSON.stringify(remaining)}`;
  }

  function applyPromptSecurity(input: Record<string, unknown>): {
    inputForAI: Record<string, unknown>;
    securityResult?: ReturnType<typeof checkPromptSecurity>;
  } {
    if (!security) {
      return { inputForAI: input };
    }
    const securityResult = checkPromptSecurity(input, security);
    if (securityResult.blocked) {
      throw new AISecurityBlockedError(securityResult.warnings.map((w) => w.field));
    }
    return {
      inputForAI: securityResult.redactedInput ?? input,
      securityResult,
    };
  }

  // ── Shared generate implementation (returns data + usage) ──
  async function _generateCore(params: {
    prompt: string;
    input: Record<string, unknown>;
    messages?: ChatMessage[];
    validation?: ValidationRetryConfig;
    signal?: AbortSignal;
    costContext?: AICostContext;
    seed?: number;
    tools?: AITool[];
    toolChoice?: AIToolChoice;
    toolExecution?: AIToolExecutionOptions;
    outputValidation?: 'prompt' | 'none';
    provider?: string;
    model?: string;
    reasoning?: AIReasoningConfig | null;
    reasoningEffort?: ReasoningEffort | null;
    cache?: AIPromptCacheOption;
  }): Promise<AIFinalGenerateResult | AIToolCallsGenerateResult> {
    const start = performance.now();

    const inputView = explainability ? createReadOnceView(params.input) : params.input;
    const { inputForAI, securityResult } = applyPromptSecurity(inputView);

    // Budget pre-check
    checkBudget();

    // Build prompt
    const hasPromptDef = promptRegistry?.has(params.prompt);
    const promptInfo = hasPromptDef
      ? buildPromptText(params.prompt, inputForAI)
      : { text: params.prompt, substitutedKeys: new Set<string>() };

    // Resolve provider: per-call > prompt-level > default
    const activeProvider = resolveProvider(
      params.provider ?? ('provider' in promptInfo ? promptInfo.provider : undefined),
      'generate',
      params.costContext,
    );

    // Check if we have a schema to validate against
    const promptDef = hasPromptDef ? promptRegistry?.get(params.prompt) : undefined;
    const singleTextField = promptDef ? getSingleTextFieldName(promptDef.output) : undefined;
    const responseSchema = getStrictResponseSchema(params.prompt, promptDef);

    const basePrompt = buildBasePrompt(promptInfo, inputForAI);
    const explainabilityInput = explainability
      ? snapshotValue(inputForAI, undefined, 0, inputView)
      : undefined;
    const useMultiTurn = Boolean(params.messages && params.messages.length > 0);
    const mergedSystem = useMultiTurn
      ? [promptInfo.system, basePrompt].filter((s) => s && String(s).trim().length > 0).join('\n\n')
      : promptInfo.system;

    const toolsEnabled = params.tools !== undefined;
    const outputValidationNone = params.outputValidation === 'none';
    const validateToolAnswer =
      toolsEnabled && params.outputValidation === 'prompt' && Boolean(promptDef);
    const skipStructuredOutput = (toolsEnabled && !validateToolAnswer) || outputValidationNone;
    const structuredResponseFormat = promptDef && !singleTextField ? 'json' : undefined;
    const resolvedReasoning = resolveReasoningOverride(
      params.reasoning,
      'reasoning' in promptInfo ? promptInfo.reasoning : undefined,
    );
    const resolvedLegacyReasoningEffort =
      params.reasoning === null || params.reasoningEffort === null
        ? undefined
        : (params.reasoningEffort ??
          ('reasoningEffort' in promptInfo ? promptInfo.reasoningEffort : undefined));
    const request: ProviderRequest = {
      system: mergedSystem || undefined,
      prompt: useMultiTurn ? '' : basePrompt,
      messages: params.messages,
      model: firstModel(params.model, promptInfo.model, config.defaultModel),
      temperature: promptInfo.temperature,
      maxTokens: promptInfo.maxTokens,
      reasoning: resolvedReasoning,
      reasoningEffort: resolvedLegacyReasoningEffort,
      responseFormat: skipStructuredOutput ? undefined : structuredResponseFormat,
      responseSchema: skipStructuredOutput ? undefined : responseSchema,
      structuredOutputTransport: skipStructuredOutput
        ? undefined
        : promptDef?.structuredOutputTransport,
      signal: params.signal,
      seed: params.seed,
      cache: params.cache ?? config.cache,
    };
    if (toolsEnabled) {
      request.tools = params.tools;
      if (params.toolChoice !== undefined) request.toolChoice = params.toolChoice;
      if (params.toolExecution !== undefined) request.toolExecution = params.toolExecution;
    }

    let result: any;
    let totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let cost: number | undefined;
    let validationAttempts = 1;
    let validationPassed = true;
    let finalFinishReason: 'stop' | 'length' | 'refusal' | 'other' = 'stop';
    let toolCallsResult: AIToolCall[] | undefined;
    let toolProviderState: ProviderAssistantState | undefined;
    let toolFinishNormalized: 'stop' | 'length' | 'refusal' | 'tool_calls' | 'other' | undefined;

    try {
      if (toolsEnabled) {
        // Default tool rounds remain raw. Explicit prompt validation constrains
        // and validates final answers in this call; tool calls bypass the answer
        // schema and never cause a validation retry or repeated tool action.
        const response = await activeProvider.complete(request);
        result = { content: response.content };
        totalUsage = response.usage;
        cost = response.cost;
        toolCallsResult = response.toolCalls;
        toolProviderState = response.providerState;
        toolFinishNormalized = normalizeFinishReason(response.finishReason);
        if (validateToolAnswer && promptDef && toolFinishNormalized !== 'tool_calls') {
          try {
            if (toolFinishNormalized !== 'stop') {
              throw new AIIncompleteOutputError({
                partialText: response.content,
                finishReason: response.finishReason ?? 'other',
                usage: response.usage,
                model: activeProvider.modelFor(request),
                provider: activeProvider.name,
              });
            }
            const candidate = singleTextField
              ? { [singleTextField]: response.content }
              : JSON.parse(response.content);
            result = promptDef.output.parse(candidate);
          } catch (error) {
            if (error instanceof AIIncompleteOutputError) throw error;
            throw new AIValidationError({
              attempts: 1,
              rawOutput: response.content,
              lastError: error instanceof Error ? error : null,
              usage: response.usage,
              model: activeProvider.modelFor(request),
              provider: activeProvider.name,
            });
          }
        }
      } else if (outputValidationNone) {
        // Explicit no-validation path (no tools): return raw content as data.
        const response = await activeProvider.complete(request);
        result = { content: response.content };
        totalUsage = response.usage;
        cost = response.cost;
        const nf = normalizeFinishReason(response.finishReason);
        finalFinishReason = nf === 'tool_calls' ? 'other' : nf;
      } else if (promptDef) {
        // Use validated generation
        const validated = await generateWithValidation(activeProvider, request, promptDef.output, {
          ...config.validation,
          ...params.validation,
          model: request.model,
          provider: activeProvider.name,
        });
        result = validated.data;
        totalUsage = validated.usage;
        cost = validated.cost;
        validationAttempts = validated.attempts;
        validationPassed = validated.attempts === 1;
        finalFinishReason = 'stop';
      } else {
        // Raw generation
        const response = await activeProvider.complete(request);
        result = response.content;
        totalUsage = response.usage;
        cost = response.cost;
        const nf = normalizeFinishReason(response.finishReason);
        finalFinishReason = nf === 'tool_calls' ? 'other' : nf;
      }
    } catch (err) {
      await activeProvider.recordFailure(
        err,
        request,
        start,
        hasPromptDef ? params.prompt : undefined,
      );
      throw err;
    }

    const latencyMs = performance.now() - start;
    const resolvedModel = activeProvider.modelFor(request);

    // Track cost (success path)
    await recordProviderCost(
      {
        model: resolvedModel,
        provider: activeProvider.name,
        promptName: hasPromptDef ? params.prompt : undefined,
        operation: 'generate',
        usage: totalUsage,
        cost: cost ?? null,
        latencyMs,
        tenantId: config.budget?.tenantId,
        actor: config.budget?.actor,
        status: 'success',
      },
      params.costContext,
      false,
    );

    // Explainability
    if (explainability) {
      explainability.record({
        operation: 'generate',
        promptName: hasPromptDef ? params.prompt : undefined,
        model: resolvedModel,
        provider: activeProvider.name,
        input: explainabilityInput ?? inputForAI,
        output: result,
        usage: totalUsage,
        validation: {
          passed: validationPassed,
          attempts: validationAttempts,
        },
        securityWarnings: securityResult?.warnings.map((w) => w.message),
        actor: config.budget?.actor,
        tenantId: config.budget?.tenantId,
        latencyMs,
      });
    }

    if (
      toolsEnabled &&
      toolFinishNormalized === 'tool_calls' &&
      toolCallsResult &&
      toolCallsResult.length > 0
    ) {
      return {
        finishReason: 'tool_calls',
        toolCalls: toolCallsResult,
        ...(toolProviderState ? { providerState: toolProviderState } : {}),
        usage: totalUsage,
        model: resolvedModel,
        provider: activeProvider.name,
        cost: cost ?? 0,
        costAvailable: cost != null,
      };
    }

    let resolvedFinishReason: 'stop' | 'length' | 'refusal' | 'other' = finalFinishReason;
    if (toolsEnabled && toolFinishNormalized) {
      resolvedFinishReason = toolFinishNormalized === 'tool_calls' ? 'other' : toolFinishNormalized;
    }

    return {
      finishReason: resolvedFinishReason,
      data: result,
      usage: totalUsage,
      model: resolvedModel,
      provider: activeProvider.name,
      cost: cost ?? 0,
      costAvailable: cost != null,
    };
  }

  function generateWithUsage<T extends Record<string, any> = Record<string, any>>(
    config: AIGenerateWithUsageConfig & {
      tools?: undefined;
      toolChoice?: undefined;
      toolExecution?: undefined;
    },
  ): Promise<AIFinalGenerateResult<T>>;
  function generateWithUsage<T extends Record<string, any> = Record<string, any>>(
    config: AIGenerateWithUsageConfig & {
      tools: AITool[];
      toolChoice?: AIToolChoice;
      toolExecution?: AIToolExecutionOptions;
    },
  ): Promise<AIToolEnabledGenerateResult<T>>;
  function generateWithUsage(
    config: AIGenerateWithUsageConfig & {
      tools?: AITool[];
      toolChoice?: AIToolChoice;
      toolExecution?: AIToolExecutionOptions;
    },
  ): Promise<AIFinalGenerateResult | AIToolCallsGenerateResult> {
    return _generateCore(config);
  }

  /** The decision providers, behind the spending limits when there are any. */
  function guardedDecisions(
    operation: string,
    costContext: AICostContext | undefined,
  ): DecisionRuntimeConfig | undefined {
    const { decisions } = config;
    if (!decisions || !spendLimiter) return decisions;
    const { defaultModel: _defaultModel, ...identity } = spendContext(operation, costContext);
    return {
      ...decisions,
      providers: Object.fromEntries(
        Object.entries(decisions.providers).map(([name, provider]) => [
          name,
          withDecisionSpendLimits(provider, spendLimiter, identity),
        ]),
      ),
    };
  }

  async function executeDecision<const Q extends DecisionQuestions>(
    params: AIDecideConfig<Q>,
    operation: 'decide' | 'classify',
    project: (result: DecisionResult<Q>) => unknown = (result) => result.answers,
  ): Promise<DecisionResult<Q>> {
    const costContext = params.costContext ? { ...params.costContext } : undefined;
    const runtime = cachedDecisionRuntime ?? (await loadDecisionRuntime());
    let securedInput: Record<string, unknown> = {};
    let warnings: string[] | undefined;
    let decisionName: string | undefined;
    const result = await runtime.runDecision<Q>(params, guardedDecisions(operation, costContext), {
      secure(input) {
        const inputView = explainability ? createReadOnceView(input) : input;
        const checked = applyPromptSecurity(inputView);
        securedInput = explainability
          ? snapshotValue(checked.inputForAI, undefined, 0, inputView)
          : checked.inputForAI;
        warnings = checked.securityResult?.warnings.map((warning) => warning.message);
        return checked.inputForAI;
      },
      checkBudget,
      async record(record) {
        decisionName = record.decisionName;
        await recordProviderCost(
          {
            ...record,
            operation,
            tenantId: config.budget?.tenantId,
            actor: config.budget?.actor,
          },
          costContext,
          // Native decision prices must not fall back to the text-model catalog.
          false,
        );
      },
    });
    explainability?.record({
      operation,
      decisionName,
      provider: result.provider,
      model: result.model,
      input: securedInput,
      output: project(result),
      usage: result.usage,
      securityWarnings: warnings,
      latencyMs: result.latencyMs,
      tenantId: config.budget?.tenantId,
      actor: config.budget?.actor,
    });
    return result;
  }

  return {
    withContext(identity) {
      return createAIService({ ...config, budget: { ...identity } });
    },
    features: { perCallProviderModelReasoning: true, typedDecisions: true },
    recordProviderCost,

    checkProviderCostBudget(config = {}) {
      checkBudget(config.estimatedTokens, config.estimatedCostUsd);
    },

    decide<const Q extends DecisionQuestions>(
      params: AIDecideConfig<Q>,
    ): Promise<DecisionResult<Q>> {
      return executeDecision<Q>(params, 'decide');
    },

    async generate(params: {
      prompt: string;
      input: Record<string, unknown>;
      messages?: ChatMessage[];
      validation?: ValidationRetryConfig;
      signal?: AbortSignal;
      costContext?: AICostContext;
      seed?: number;
      provider?: string;
      model?: string;
      reasoning?: AIReasoningConfig | null;
      reasoningEffort?: ReasoningEffort | null;
      cache?: AIPromptCacheOption;
    }): Promise<Record<string, any>> {
      const result = await _generateCore(params);
      if (result.finishReason === 'tool_calls') {
        throw new Error(
          'ai.generate(): provider returned tool calls, but generate() does not support tools — use generateWithUsage({ tools }).',
        );
      }
      return result.data;
    },

    generateWithUsage,

    async *streamGenerate(params: {
      prompt: string;
      input: Record<string, unknown>;
      /**
       * Optional native multi-turn conversation history. When supplied, the
       * provider receives `[system?, ...messages]` instead of a single user
       * message built from the rendered prompt. The rendered description
       * (`buildBasePrompt`) is merged into `system` so per-turn context is
       * not lost. Callers should ensure the LAST entry in `messages` is a
       * `user` turn (the latest input).
       */
      messages?: ChatMessage[];
      signal?: AbortSignal;
      costContext?: AICostContext;
      provider?: string;
      model?: string;
      reasoning?: AIReasoningConfig | null;
      reasoningEffort?: ReasoningEffort | null;
      /**
       * Deterministic sampling seed forwarded to providers that support it
       * (OpenAI-compatible, including xAI/Grok). Combined with temperature 0
       * in the prompt definition, produces reproducible output. Silently
       * ignored by providers that do not support seeding.
       */
      seed?: number;
      /**
       * Explicit prompt caching for Anthropic / Bedrock. Overrides the service
       * default when set. OpenAI ignores this option.
       */
      cache?: AIPromptCacheOption;
    }): AsyncIterable<AIStreamEvent> {
      const streamStart = performance.now();
      const inputView = explainability ? createReadOnceView(params.input) : params.input;
      const { inputForAI, securityResult } = applyPromptSecurity(inputView);
      const streamSecurityWarnings = securityResult?.warnings.map((w) => w.message);

      // Budget pre-check
      checkBudget();

      // Build prompt
      const hasPromptDef = promptRegistry?.has(params.prompt);
      const promptInfo = hasPromptDef
        ? buildPromptText(params.prompt, inputForAI)
        : { text: params.prompt, substitutedKeys: new Set<string>() };

      // Resolve provider
      const activeProvider = resolveProvider(
        params.provider ?? ('provider' in promptInfo ? promptInfo.provider : undefined),
        'generate',
        params.costContext,
      );

      // Detect if the output schema is a simple single-string-field object
      // (e.g. z.object({ question: z.string() })). If so, stream plain text
      // so the user sees readable words instead of JSON tokens.
      const promptDef = hasPromptDef ? promptRegistry?.get(params.prompt) : undefined;
      const singleTextField = promptDef ? getSingleTextFieldName(promptDef.output) : undefined;
      // Bare `z.string()` outputs are text mode too — same contract as the
      // non-streaming path, which returns the raw string as `data`.
      const bareTextOutput = promptDef ? promptDef.output instanceof z.ZodString : false;
      const streamTextMode = singleTextField !== undefined || bareTextOutput;
      const responseSchema = getStrictResponseSchema(params.prompt, promptDef);

      const basePrompt = buildBasePrompt(promptInfo, inputForAI);
      const streamExplainabilityInput =
        explainability && streamTextMode && streamSecurityWarnings?.length
          ? snapshotValue(inputForAI, undefined, 0, inputView)
          : undefined;

      // The text-mode brevity hint is the right default for Q&A-style prompts
      // (it stops the model from accidentally wrapping a one-line answer in
      // JSON), but some models read "ONLY the plain text content" as a
      // brevity instruction and collapse long-form outputs into bullet
      // points. Prompts can opt out via `disableTextModeBrevityHint: true`
      // when they own their own length contract in the prompt body.
      const skipTextBrevityHint = promptDef?.disableTextModeBrevityHint === true;

      const useMultiTurn = Boolean(params.messages && params.messages.length > 0);
      const promptForProvider = useMultiTurn
        ? ''
        : streamTextMode
          ? skipTextBrevityHint
            ? basePrompt
            : `${basePrompt}\n\nRespond with ONLY the plain text content. Do NOT wrap your response in JSON or any other format.`
          : !responseSchema && !basePrompt.toLowerCase().includes('json')
            ? `${basePrompt}\n\nRespond with a valid JSON object.`
            : basePrompt;

      const mergedSystem = useMultiTurn
        ? [promptInfo.system, basePrompt]
            .filter((s) => s && String(s).trim().length > 0)
            .join('\n\n')
        : promptInfo.system;

      const resolvedReasoning = resolveReasoningOverride(
        params.reasoning,
        'reasoning' in promptInfo ? promptInfo.reasoning : undefined,
      );
      const resolvedLegacyReasoningEffort =
        params.reasoning === null || params.reasoningEffort === null
          ? undefined
          : (params.reasoningEffort ??
            ('reasoningEffort' in promptInfo ? promptInfo.reasoningEffort : undefined));

      const request: ProviderRequest = {
        system: mergedSystem || undefined,
        prompt: promptForProvider,
        // Native multi-turn: when caller supplies a messages array, providers
        // use it verbatim and ignore `prompt`. Otherwise legacy single-user
        // mode applies.
        messages: params.messages,
        model: firstModel(params.model, promptInfo.model, config.defaultModel),
        temperature: promptInfo.temperature,
        maxTokens: promptInfo.maxTokens,
        reasoning: resolvedReasoning,
        reasoningEffort: resolvedLegacyReasoningEffort,
        responseFormat: streamTextMode ? 'text' : 'json',
        responseSchema: streamTextMode ? undefined : responseSchema,
        structuredOutputTransport: promptDef?.structuredOutputTransport,
        signal: params.signal,
        seed: params.seed,
        cache: params.cache ?? config.cache,
      };

      const resolvedModel = activeProvider.modelFor(request);

      // Stream from provider, collecting full text and usage
      let fullText = '';
      let ended = false;
      let streamUsage: import('../types/context.js').AITokenUsage | undefined;
      let providerFinishReason: string | undefined;
      let streamProviderCost: number | undefined;
      try {
        for await (const event of activeProvider.stream(request)) {
          if (event.type === 'content_delta' && event.delta) {
            fullText += event.delta;
            yield { type: 'delta', text: event.delta };
          } else if (event.type === 'usage' || event.type === 'done') {
            // A finish reason may precede a separate OpenAI usage event.
            if (event.type === 'done') {
              ended = true;
              if (event.finishReason) providerFinishReason = event.finishReason;
            }
            if (event.cost != null) streamProviderCost = event.cost;
            if (event.usage) streamUsage = { ...event.usage };
          } else if (event.type === 'error') {
            await recordProviderCost(
              {
                model: resolvedModel,
                provider: activeProvider.name,
                promptName: hasPromptDef ? params.prompt : undefined,
                operation: 'generate',
                usage: streamUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                cost: streamProviderCost ?? null,
                latencyMs: performance.now() - streamStart,
                tenantId: config.budget?.tenantId,
                actor: config.budget?.actor,
                status: 'failed',
                errorMessage: event.error,
              },
              params.costContext,
            );
            yield { type: 'error', error: event.error };
            return;
          }
        }
      } catch (err) {
        if (!activeProvider.dispatched || err instanceof AIInvalidRequestError) throw err;
        // Transport-level failure mid-stream (fetch error, abort, etc.).
        const errUsage = getTypedAIErrorUsage(err) ??
          streamUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        await recordProviderCost(
          {
            model: resolvedModel,
            provider: activeProvider.name,
            promptName: hasPromptDef ? params.prompt : undefined,
            operation: 'generate',
            usage: errUsage,
            cost: streamProviderCost ?? null,
            latencyMs: performance.now() - streamStart,
            tenantId: config.budget?.tenantId,
            actor: config.budget?.actor,
            status: getTypedAIErrorStatus(err),
            errorMessage: err instanceof Error ? err.message : String(err),
          },
          params.costContext,
        );
        throw err;
      }

      // Compute cost and model info for the done event
      const streamCost =
        streamProviderCost ??
        (streamUsage && findModelRate(resolvedModel)
          ? calculateModelCost(streamUsage.inputTokens, streamUsage.outputTokens, resolvedModel, {
              cachedInputTokens: streamUsage.cachedInputTokens,
              cacheWriteTokens: streamUsage.cacheWriteTokens,
            })
          : undefined);

      const doneBase = {
        usage: streamUsage,
        model: resolvedModel,
        provider: activeProvider.name,
        cost: streamCost,
        costAvailable: streamCost != null,
        finishReason: providerFinishReason,
      };

      if (
        !ended ||
        (request.responseSchema &&
          (providerFinishReason === 'length' || providerFinishReason === 'max_tokens'))
      ) {
        const reason = providerFinishReason ?? 'unexpected EOF';
        const failureUsage = streamUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        await recordProviderCost(
          {
            model: resolvedModel,
            provider: activeProvider.name,
            promptName: hasPromptDef ? params.prompt : undefined,
            operation: 'generate',
            usage: failureUsage,
            cost: streamCost ?? null,
            latencyMs: 0,
            tenantId: config.budget?.tenantId,
            actor: config.budget?.actor,
            status: 'incomplete',
            errorMessage: `stream stopped before completing output: ${reason}`,
          },
          params.costContext,
        );
        throw new AIIncompleteOutputError({
          provider: activeProvider.name,
          model: resolvedModel,
          partialText: fullText,
          usage: failureUsage,
          finishReason: reason,
        });
      }

      // Build the final validated result
      if (streamTextMode) {
        // Plain text mode — wrap the accumulated text in the schema field
        await recordProviderCost(
          {
            model: resolvedModel,
            provider: activeProvider.name,
            promptName: hasPromptDef ? params.prompt : undefined,
            operation: 'generate',
            usage: streamUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            cost: streamCost ?? null,
            latencyMs: performance.now() - streamStart,
            tenantId: config.budget?.tenantId,
            actor: config.budget?.actor,
            status: 'success',
          },
          params.costContext,
        );
        if (explainability && streamSecurityWarnings?.length) {
          explainability.record({
            operation: 'generate',
            promptName: hasPromptDef ? params.prompt : undefined,
            model: resolvedModel,
            provider: activeProvider.name,
            input: streamExplainabilityInput ?? inputForAI,
            output: singleTextField
              ? { [singleTextField]: fullText.trim() }
              : { text: fullText.trim() },
            usage: streamUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            validation: { passed: true, attempts: 1 },
            securityWarnings: streamSecurityWarnings,
            actor: config.budget?.actor,
            tenantId: config.budget?.tenantId,
            latencyMs: performance.now() - streamStart,
          });
        }
        yield {
          type: 'done',
          data: (singleTextField
            ? { [singleTextField]: fullText.trim() }
            : (fullText.trim() as unknown)) as Record<string, unknown>,
          ...doneBase,
        };
      } else if (promptDef) {
        let validatedData: unknown;
        let validationFellBackToNonStreaming = false;
        let fallbackUsage: TokenUsage | undefined;
        let fallbackCost: number | undefined;
        try {
          const parsed = JSON.parse(fullText);
          validatedData = promptDef.output.parse(parsed);
        } catch (parseErr) {
          // Streamed output failed local validation. The default behaviour
          // is to fall back to a non-streaming JSON-mode retry — but that
          // silently doubles the input-token cost of large prompts. Prompts
          // that opt out via `skipStreamValidationFallback` get a hard
          // failure instead, so callers can implement their own recovery.
          if (promptDef.skipStreamValidationFallback) {
            const errMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
            console.error(
              `[stream:${params.prompt}] validation-fallback SKIPPED by prompt config — stream produced invalid JSON (${errMsg}); throwing. streamedChars=${fullText.length} finishReason=${providerFinishReason ?? 'unknown'}`,
            );
            const failureUsage = streamUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
            await recordProviderCost(
              {
                model: resolvedModel,
                provider: activeProvider.name,
                promptName: hasPromptDef ? params.prompt : undefined,
                operation: 'generate',
                usage: failureUsage,
                cost: streamCost ?? null,
                latencyMs: 0,
                tenantId: config.budget?.tenantId,
                actor: config.budget?.actor,
                status: 'failed',
                errorMessage: `stream-validation failed and fallback disabled: ${errMsg}`,
              },
              params.costContext,
            );
            throw new Error(
              `${params.prompt}: streaming JSON validation failed and fallback is disabled — ${errMsg}`,
            );
          }
          // Default path: fall back to a non-streaming JSON-mode retry with
          // full validation+feedback. Hidden cost doubler — log loudly and
          // tag the cost-ledger row so billing can surface how often it
          // fires.
          validationFellBackToNonStreaming = true;
          console.warn(
            `[stream:${params.prompt}] validation-fallback fired — stream produced invalid JSON (${parseErr instanceof Error ? parseErr.message : String(parseErr)}); replaying non-streaming. streamedChars=${fullText.length} finishReason=${providerFinishReason ?? 'unknown'}`,
          );
          try {
            const validated = await generateWithValidation(
              activeProvider,
              { ...request, responseFormat: 'json' },
              promptDef.output,
              { ...config.validation, model: request.model, provider: activeProvider.name },
            );
            validatedData = validated.data;
            fallbackUsage = validated.usage;
            fallbackCost = validated.cost;
          } catch (fallbackErr) {
            await activeProvider.recordFailure(fallbackErr, request, streamStart, params.prompt, {
              usage: streamUsage,
              cost: streamCost,
            });
            throw fallbackErr;
          }
        }
        const successUsage = validationFellBackToNonStreaming
          ? sumUsage(streamUsage, fallbackUsage)
          : (streamUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
        const successCost = validationFellBackToNonStreaming
          ? streamCost != null && fallbackCost != null
            ? streamCost + fallbackCost
            : undefined
          : streamCost;
        await recordProviderCost(
          {
            model: resolvedModel,
            provider: activeProvider.name,
            promptName: hasPromptDef ? params.prompt : undefined,
            operation: 'generate',
            fallbackUsed: validationFellBackToNonStreaming || undefined,
            usage: successUsage,
            cost: successCost ?? null,
            latencyMs: 0,
            tenantId: config.budget?.tenantId,
            actor: config.budget?.actor,
            status: 'success',
          },
          params.costContext,
          false,
        );
        yield {
          type: 'done',
          data: validatedData as Record<string, any>,
          ...doneBase,
          usage: successUsage,
          cost: successCost,
          costAvailable: successCost != null,
          validationFallbackFired: validationFellBackToNonStreaming,
        };
      } else {
        await recordProviderCost(
          {
            model: resolvedModel,
            provider: activeProvider.name,
            promptName: hasPromptDef ? params.prompt : undefined,
            operation: 'generate',
            usage: streamUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            cost: streamCost ?? null,
            latencyMs: 0,
            tenantId: config.budget?.tenantId,
            actor: config.budget?.actor,
            status: 'success',
          },
          params.costContext,
        );
        yield { type: 'done', data: { content: fullText }, ...doneBase };
      }
    },

    async extract(params: {
      schema: z.ZodTypeAny;
      text: string;
      signal?: AbortSignal;
      costContext?: AICostContext;
    }): Promise<Record<string, any>> {
      const start = performance.now();
      const { inputForAI, securityResult } = applyPromptSecurity({ text: params.text });
      const textForAI = String(inputForAI.text);

      checkBudget();

      // extract uses default provider (no prompt-level routing)
      const activeProvider = resolveProvider(undefined, 'extract', params.costContext);

      const systemPrompt =
        'Extract structured data from the following text. Return valid JSON matching the required schema.';
      const request: ProviderRequest = {
        system: systemPrompt,
        prompt: textForAI,
        model: firstModel(config.defaultModel),
        responseFormat: 'json',
        responseSchema: config.enableStrictStructuredOutputs
          ? getCachedProviderJsonSchema(params.schema, 'extract')
          : undefined,
        signal: params.signal,
      };

      let validated: import('./validation.js').ValidatedResponse<Record<string, any>>;
      try {
        validated = (await generateWithValidation(activeProvider, request, params.schema, {
          ...config.validation,
          model: request.model,
          provider: activeProvider.name,
        })) as import('./validation.js').ValidatedResponse<Record<string, any>>;
      } catch (err) {
        await activeProvider.recordFailure(err, request, start);
        throw err;
      }

      const resolvedModel = activeProvider.modelFor(request);
      const latencyMs = performance.now() - start;

      await recordProviderCost(
        {
          model: resolvedModel,
          provider: activeProvider.name,
          operation: 'extract',
          usage: validated.usage,
          cost: validated.cost ?? null,
          latencyMs,
          tenantId: config.budget?.tenantId,
          actor: config.budget?.actor,
          status: 'success',
        },
        params.costContext,
        false,
      );

      if (explainability) {
        explainability.record({
          operation: 'extract',
          model: resolvedModel,
          provider: activeProvider.name,
          input: inputForAI,
          securityWarnings: securityResult?.warnings.map((warning) => warning.message),
          output: validated.data,
          usage: validated.usage,
          validation: { passed: validated.attempts === 1, attempts: validated.attempts },
          actor: config.budget?.actor,
          tenantId: config.budget?.tenantId,
          latencyMs,
        });
      }

      return validated.data;
    },

    async classify(params: Parameters<AIService['classify']>[0]): Promise<string[]> {
      const options = classifyOptionsSchema.safeParse(params);
      if (!options.success) throw createErrorService().validation('Invalid classification options');
      const { provider, model, threshold } = options.data;
      if (provider && config.decisions && Object.hasOwn(config.decisions.providers, provider)) {
        if (Object.hasOwn(providers, provider))
          throw createErrorService().validation(
            'Classification provider is registered in both registries; use distinct names',
          );
        const input = classifyParamsSchema.safeParse(params);
        if (!input.success)
          throw createErrorService().validation(
            'Decision classification requires 1–256 nonempty labels and string text',
          );
        const { labels, text } = input.data;
        const questions = Object.fromEntries(
          labels.map(
            (label, index) =>
              [
                `label_${index}`,
                {
                  type: 'probability' as const,
                  instructions: { label, question: 'Does the label apply to the text?' },
                },
              ] as const,
          ),
        );
        const select = (result: DecisionResult<typeof questions>) =>
          labels.filter(
            (_label, index) =>
              (result.answers[`label_${index}`]?.probability ?? -1) >= (threshold ?? 0.5),
          );
        const result = await executeDecision<typeof questions>(
          {
            state: { text },
            questions,
            provider,
            model,
            signal: params.signal,
            costContext: params.costContext,
          },
          'classify',
          select,
        );
        return select(result);
      }
      if (provider && !Object.hasOwn(providers, provider))
        throw createErrorService().validation('Classification provider is not registered');
      if (threshold !== undefined)
        throw createErrorService().validation(
          'Classification threshold requires a decision provider',
        );
      const start = performance.now();
      const { inputForAI, securityResult } = applyPromptSecurity({ text: params.text });
      const textForAI = String(inputForAI.text);
      const classifyExplainabilityInput = explainability
        ? snapshotValue({ labels: params.labels, ...inputForAI })
        : undefined;

      checkBudget();

      // Text classification retains its existing path, with optional per-call routing.
      const activeProvider = resolveProvider(provider, 'classify', params.costContext);
      const requestedModel = firstModel(model, config.defaultModel);

      const systemPrompt =
        'Classify the following text into one or more of the provided labels. Return a JSON array of matching label strings.';
      const request: ProviderRequest = {
        system: systemPrompt,
        prompt: `Labels: ${JSON.stringify(params.labels)}\n\nText: ${textForAI}`,
        model: requestedModel,
        responseFormat: 'json',
        responseSchema: config.enableStrictStructuredOutputs ? classifyOutputJsonSchema : undefined,
        signal: params.signal,
      };
      let validated: Awaited<ReturnType<typeof generateWithValidation<string[]>>>;
      try {
        validated = await generateWithValidation(activeProvider, request, classifyOutputSchema, {
          ...config.validation,
          model: request.model,
          provider: activeProvider.name,
        });
      } catch (err) {
        await activeProvider.recordFailure(err, request, start);
        throw err;
      }

      const resolvedModel = activeProvider.modelFor(request);
      const latencyMs = performance.now() - start;

      // Filter to only valid labels
      const result = validated.data.filter((l: string) => params.labels.includes(l));

      await recordProviderCost(
        {
          model: resolvedModel,
          provider: activeProvider.name,
          operation: 'classify',
          usage: validated.usage,
          cost: validated.cost ?? null,
          latencyMs,
          tenantId: config.budget?.tenantId,
          actor: config.budget?.actor,
          status: 'success',
        },
        params.costContext,
        false,
      );

      if (explainability) {
        explainability.record({
          operation: 'classify',
          model: resolvedModel,
          provider: activeProvider.name,
          input: classifyExplainabilityInput ?? { labels: params.labels, ...inputForAI },
          securityWarnings: securityResult?.warnings.map((warning) => warning.message),
          output: result,
          usage: validated.usage,
          validation: { passed: validated.attempts === 1, attempts: validated.attempts },
          actor: config.budget?.actor,
          tenantId: config.budget?.tenantId,
          latencyMs,
        });
      }

      return result;
    },

    async retrieve(params: {
      query: string;
      corpus?: string;
      filter?: Record<string, unknown>;
      limit?: number;
      minScore?: number;
      signal?: AbortSignal;
    }): Promise<AIDocument[]> {
      if (!ragPipeline) {
        throw new Error('RAG pipeline not configured — cannot perform retrieval');
      }

      const start = performance.now();
      const query = params.query;

      checkBudget();

      if (spendLimiter && ragPipeline.supportsProviderGuard !== true) {
        throw new AIBudgetExceededError(
          'this RAG pipeline embeds queries outside the hard spending limits; use createRAGPipeline',
        );
      }
      const results = await ragPipeline.retrieve({
        ...(spendLimiter
          ? {
              guardProvider: (provider: AIProviderAdapter) =>
                withSpendLimits(provider, spendLimiter, spendContext('embed', undefined)),
            }
          : {}),
        query,
        tenantId: config.budget?.tenantId,
        corpus: params.corpus,
        filter: params.filter,
        limit: params.limit,
        minScore: params.minScore,
        signal: params.signal,
      });

      const latencyMs = performance.now() - start;

      if (explainability) {
        explainability.record({
          operation: 'retrieve',
          input: { query },
          output: results,
          retrievalSources: results,
          actor: config.budget?.actor,
          tenantId: config.budget?.tenantId,
          latencyMs,
        });
      }

      return results;
    },
  };
}
