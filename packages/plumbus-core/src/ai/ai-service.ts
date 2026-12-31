import type {
  DecisionQuestions,
  DecisionResult,
  DecisionRuntimeConfig,
  DecisionRuntimeModule,
} from '@plumbus/ai-decision/types';
import { validatedTraceparent } from '../observability/index.js';
import { withDecisionSpendLimits, withSpendLimits } from './spend/guard.js';
import type { AISpendLimiter } from './spend/types.js';
// ── AI Service Implementation ──
// Full ctx.ai implementation: generate, extract, classify, retrieve
// Integrates: provider adapter, prompt registry, validation, cost tracking, security, RAG, explainability

import { z } from 'zod';
import { AIBudgetExceededError, AISecurityBlockedError } from '../errors/data-errors.js';
import { createErrorService } from '../errors/index.js';
import { PlumbusError } from '../errors/plumbus-error.js';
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
import type { AIReasoningConfig, PromptDefinition, ReasoningEffort } from '../types/prompt.js';
import type { AICostRecord, AICostRecordInput, CostTracker } from './cost-tracker.js';
import { type AIExplainabilityTracker, snapshotInput } from './explainability.js';
import { fillPromptTemplate } from './fill-prompt-template.js';
import {
  type AIImageInput,
  base64Length,
  type ContentPart,
  describeImage,
  estimateUnscaledImageTokens,
} from './image-input.js';
import { estimateModelCost as calculateModelCost, findModelRate } from './model-pricing.js';
import { restoreOmittedOptionalProperties } from './openai-strict-schema.js';
import { type PromptOverrideMap, resolvePromptOverride } from './prompt-overrides.js';
import type { PromptRegistry } from './prompt-registry.js';
import { createPromptRegistry } from './prompt-registry.js';
import {
  type AIPromptCacheOption,
  type AIProviderAdapter,
  type AITool,
  type AIToolCall,
  type AIToolChoice,
  type AIToolExecutionOptions,
  assertRequestTimeout,
  type ChatMessage,
  normalizeFinishReason,
  type ProviderAssistantState,
  type ProviderRequest,
  type TokenUsage,
} from './provider.js';
import { isCostFreeProviderFailure } from './provider-failure.js';
import type { RAGPipeline } from './rag/pipeline.js';
import {
  AIImageInputUnsupportedError,
  AIIncompleteOutputError,
  AIInvalidRequestError,
  AIRefusalError,
} from './refusal.js';
import type { AISecurityConfig } from './security.js';
import { checkPromptSecurity } from './security.js';
import { normalizeCost, validateTokenUsage } from './usage-validation.js';
import {
  AIValidationError,
  generateWithValidation,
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

export type AIProviderOperation = 'generate' | 'stream' | 'extract' | 'classify';

/** Privacy-sensitive call context visible only to trusted server extension hooks. */
export interface AIProviderCallContext {
  readonly provider: string;
  readonly operation: AIProviderOperation;
  readonly tenantId?: string;
  readonly actor?: string;
  readonly correlationId?: string;
  readonly traceparent?: string;
  readonly costContext?: AICostContext;
}

export interface AIProviderSpan extends AIProviderCallContext {
  readonly startedAt: string;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
  readonly traceparent?: string;
  readonly errorType?: string;
}

export interface AIProviderConcurrencyConfig {
  /** Immediate per-scope ceiling. Saturation refuses; it never queues or hangs. */
  readonly maxConcurrentCalls: number;
  /** Defaults to provider + tenant + costContext.serviceArea (the package/service boundary). */
  readonly resolveScope?: (context: AIProviderCallContext) => string;
}

interface AIProviderConcurrencyState {
  readonly active: Map<string, number>;
}

/**
 * Output a request without `maxTokens` is assumed to have produced when its usage never came
 * back. Matches the Anthropic adapter's default `max_tokens`.
 */
const UNMETERED_OUTPUT_TOKENS = 4096;

/** One provider attempt as the budget sees it before dispatch. */
interface ProviderAttempt {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** What an attempt had reported by the time it failed (always empty for `complete`). */
interface AttemptReport {
  /** A stream event other than `error` arrived first, so the provider took the request. */
  streamed: boolean;
  /** A `done` event arrived: the provider finished, so the usage it reported is the bill. */
  finished: boolean;
  usage?: TokenUsage;
  cost?: number;
}

/**
 * Spend of one logical call across its provider attempts — validation retries and the
 * streaming fallback reuse the call's resolved provider. Failure rows read it, so a call that
 * died in transit is charged what it may have cost and one that never left is charged nothing.
 */
interface ProviderCallSpend {
  /** Usage of attempts the provider answered, refusals and truncations included. */
  answered: TokenUsage;
  /** USD for those answers; null once one of them could not be priced. */
  answeredCost: number | null;
  /** Attempts that may have reached the provider but whose full usage never came back. */
  unmetered: number;
  /** Usage those attempts reported before they were cut off; already inside the estimate. */
  unmeteredUsage: TokenUsage;
  /**
   * Conservative USD for those attempts: input estimate plus output cap at the model's price,
   * and never less than what the attempt had reported.
   */
  unmeteredEstimate: number;
}

function addUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  // Reasoning tokens are part of outputTokens (and priced there); summed once either side has them.
  const reasoning =
    left.reasoningTokens === undefined && right.reasoningTokens === undefined
      ? undefined
      : (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0);
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    cachedInputTokens: (left.cachedInputTokens ?? 0) + (right.cachedInputTokens ?? 0),
    cacheWriteTokens: (left.cacheWriteTokens ?? 0) + (right.cacheWriteTokens ?? 0),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  };
}

/** Catalog price, or undefined for an unpriced model or usage the catalog rejects. */
function catalogCost(usage: TokenUsage, model: string): number | undefined {
  try {
    return calculateModelCost(usage.inputTokens, usage.outputTokens, model, {
      cachedInputTokens: usage.cachedInputTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
    });
  } catch {
    return undefined;
  }
}

function meterAnsweredAttempt(
  spend: ProviderCallSpend,
  attempt: ProviderAttempt,
  usage: TokenUsage,
  providerCost: number | null,
): void {
  spend.answered = addUsage(spend.answered, usage);
  const cost = providerCost ?? catalogCost(usage, attempt.model) ?? null;
  spend.answeredCost =
    spend.answeredCost == null || cost == null ? null : spend.answeredCost + cost;
}

function meterUnansweredAttempt(
  spend: ProviderCallSpend,
  attempt: ProviderAttempt,
  partial: { usage?: TokenUsage; cost?: number } = {},
): void {
  spend.unmetered += 1;
  if (partial.usage) spend.unmeteredUsage = addUsage(spend.unmeteredUsage, partial.usage);
  // A model with no price adds only what the provider had reported: the rest cannot be
  // estimated. The attempt has already failed; refusing later calls on its account would be a
  // lockout for the rest of the day.
  const estimate =
    catalogCost(
      {
        inputTokens: attempt.inputTokens,
        outputTokens: attempt.outputTokens,
        totalTokens: attempt.inputTokens + attempt.outputTokens,
      },
      attempt.model,
    ) ?? 0;
  // Usage reported mid-stream (Anthropic's opening input count) leaves out the output.
  const reportedSoFar =
    partial.cost ?? (partial.usage ? catalogCost(partial.usage, attempt.model) : undefined) ?? 0;
  spend.unmeteredEstimate += Math.max(estimate, reportedSoFar);
}

/**
 * Meter an attempt that threw or ended in a provider `error` event. Free when nothing came back
 * and the request never reached the provider or was turned away; the reported usage when the
 * provider answered (refusal, truncation) or had finished; an estimate otherwise.
 */
function meterFailedAttempt(
  spend: ProviderCallSpend,
  attempt: ProviderAttempt,
  failure: unknown,
  dispatched: boolean,
  report: AttemptReport,
): void {
  const errorUsage = getTypedAIErrorUsage(failure);
  if (errorUsage && errorUsage.totalTokens > 0) {
    meterAnsweredAttempt(spend, attempt, errorUsage, null);
    return;
  }
  const reportedSpend = report.usage !== undefined || report.cost !== undefined;
  if (!report.streamed && !reportedSpend && (!dispatched || isCostFreeProviderFailure(failure))) {
    return;
  }
  if (report.finished && reportedSpend) {
    meterAnsweredAttempt(
      spend,
      attempt,
      report.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      report.cost ?? null,
    );
    return;
  }
  meterUnansweredAttempt(spend, attempt, report);
}

function getTypedAIErrorUsage(err: unknown): TokenUsage | undefined {
  if (err instanceof AIRefusalError || err instanceof AIIncompleteOutputError) {
    return err.usage;
  }
  return undefined;
}

// ── Image input ──

/** Every image a provider request carries: `images` (single-prompt mode) and user-turn parts. */
function collectRequestImages(request: ProviderRequest): AIImageInput[] {
  const images: AIImageInput[] = [];
  const multiTurn = request.messages !== undefined && request.messages.length > 0;
  if (multiTurn && request.images && request.images.length > 0) {
    // Adapters read `images` only without `messages`; refusing beats dropping the images.
    throw new AIInvalidRequestError({
      reason: 'images_with_messages',
      message:
        'ProviderRequest.images is sent only with `prompt`; with `messages`, put image parts in the last user turn',
    });
  }
  if (!multiTurn) images.push(...(request.images ?? []));
  for (const message of request.messages ?? []) {
    if (message.role !== 'user' || typeof message.content === 'string') continue;
    for (const part of message.content) {
      if (part.type === 'image') images.push(part);
    }
  }
  return images;
}

/** JSON replacer that leaves image bytes out of the text-size estimate (they are counted apart). */
function withoutImageBytes(_key: string, value: unknown): unknown {
  return value instanceof Uint8Array ? '' : value;
}

function prependUserDescription(basePrompt: string, messages: ChatMessage[]): ChatMessage[] {
  if (basePrompt.trim().length === 0) return messages;
  const first = messages[0];
  if (!first || first.role !== 'user') {
    return [{ role: 'user', content: basePrompt }, ...messages];
  }
  const mergedContent: string | ContentPart[] =
    typeof first.content === 'string'
      ? first.content.length > 0
        ? `${basePrompt}\n\n${first.content}`
        : basePrompt
      : [{ type: 'text', text: basePrompt }, ...first.content];
  return [{ ...first, content: mergedContent }, ...messages.slice(1)];
}

/**
 * The caller's `images` on the last user turn of `messages` (images first, then its text), as a
 * new array; the caller's messages are not changed. Refused when the last turn is not `user`.
 */
function messagesWithImages(
  messages: readonly ChatMessage[],
  images: readonly AIImageInput[],
): ChatMessage[] {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user') {
    throw new AIInvalidRequestError({
      reason: 'images_need_user_turn',
      message: '`images` are added to the last message, which must be a user turn',
    });
  }
  const imageParts: ContentPart[] = images.map((image) => ({
    type: 'image',
    mediaType: image.mediaType,
    data: image.data,
  }));
  const existing: ContentPart[] =
    typeof last.content === 'string'
      ? last.content.length > 0
        ? [{ type: 'text', text: last.content }]
        : []
      : last.content;
  return [...messages.slice(0, -1), { role: 'user', content: [...imageParts, ...existing] }];
}

/** Put a call's `images` on its provider request; no images leaves the request as it is. */
function attachImages(request: ProviderRequest, images: readonly AIImageInput[] | undefined): void {
  if (!images || images.length === 0) return;
  if (request.messages && request.messages.length > 0) {
    request.messages = messagesWithImages(request.messages, images);
  } else {
    request.images = [...images];
  }
}

// ── AI Service Config ──
export interface AIServiceConfig {
  /** Multiple provider adapters keyed by name (e.g. "openai", "anthropic") */
  providers: Record<string, AIProviderAdapter>;
  /** Which provider to use when a prompt doesn't specify one */
  defaultProvider: string;
  /** Explicit decision providers and named definitions; independent of text providers. */
  decisions?: DecisionRuntimeConfig;
  promptRegistry?: PromptRegistry;
  /**
   * Prompt definitions to register for this service. Convenience for hosts
   * that assemble a service by hand (tests, local providers): the registry
   * is built internally, so app code never constructs one itself. Merged
   * onto `promptRegistry` when both are given.
   */
  prompts?: readonly PromptDefinition[];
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
   * Default prompt-caching preference (marks for Anthropic / Bedrock, `key` /
   * `ttl` for OpenAI). Per-call `cache` on generate / streamGenerate
   * overrides this.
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
      /** Provider request timeout in ms; see `ModelConfig.timeoutMs`. */
      timeoutMs?: number;
    }
  > /** Budget enforcement settings */;
  budget?: {
    tenantId?: string;
    actor?: string;
    correlationId?: string;
    traceparent?: string;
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
  /** Per-tenant/provider/package admission applied around each real provider attempt. */
  providerConcurrency?: AIProviderConcurrencyConfig;
  /** Trusted propagation headers, resolved once per provider attempt. */
  resolveProviderHeaders?: (
    context: AIProviderCallContext,
  ) => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>;
  /** Best-effort provider client span export hook. Hook failures never fail the model call. */
  onProviderSpan?: (span: AIProviderSpan) => void | Promise<void>;
  /** @internal Shared by services rebound with `withContext`. */
  _providerConcurrencyState?: AIProviderConcurrencyState;
  /**
   * @internal Per-prompt overrides from `resolveAiOverrides`, replaced before each call by
   * `wrapAIServiceWithDynamicOverrides`. Merged over `promptOverrides` field by field
   * (see `resolvePromptOverride`).
   */
  _dynamicPromptOverrides?: PromptOverrideMap;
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
  model: z.string().trim().min(1).optional(),
  threshold: z.number().finite().min(0).max(1).optional(),
});
const classifyDecisionInputSchema = z.object({
  labels: z.array(z.string().min(1)).min(1).max(256),
  text: z.string(),
});
const classifyOutputSchema = z.array(z.string());

/**
 * The provider JSON Schema for one request. The conversion of a static schema is shared by every
 * service, tenant and call; the adapter gets its own copy, which it may change.
 */
function providerSchemaForRequest(schema: z.ZodType, promptName: string): Record<string, unknown> {
  return zodToProviderJsonSchema(schema, { promptName }).schema;
}

const AI_SERVICE_FEATURES = Object.freeze({
  perCallProviderModelReasoning: true as const,
  typedDecisions: true as const,
  imageInput: true as const,
});

function createLazyContextBoundAIService(
  baseConfig: AIServiceConfig,
  concurrencyState: AIProviderConcurrencyState,
  identity: Parameters<NonNullable<AIService['withContext']>>[0],
): AIService {
  let materialized: AIService | undefined;
  const get = (): AIService => {
    if (!materialized) {
      materialized = createAIService({
        ...baseConfig,
        budget: { ...identity },
        _providerConcurrencyState: concurrencyState,
      });
    }
    return materialized;
  };
  return {
    withContext(nextIdentity) {
      return createLazyContextBoundAIService(baseConfig, concurrencyState, nextIdentity);
    },
    features: AI_SERVICE_FEATURES,
    recordProviderCost(entry, costContext) {
      return get().recordProviderCost(entry, costContext);
    },
    checkProviderCostBudget(cfg) {
      return get().checkProviderCostBudget(cfg);
    },
    decide(params) {
      return get().decide(params);
    },
    generate(params) {
      return get().generate(params);
    },
    generateWithUsage: ((params: Parameters<AIService['generateWithUsage']>[0]) =>
      get().generateWithUsage(params as never)) as AIService['generateWithUsage'],
    streamGenerate(params) {
      return get().streamGenerate(params);
    },
    extract(params) {
      return get().extract(params);
    },
    classify(params) {
      return get().classify(params);
    },
    retrieve(params) {
      return get().retrieve(params);
    },
  };
}

/** Operations recorded after the fact by speech layers, not sent through a provider adapter. */
const UNRESERVED_OPERATIONS = new Set<string>(['transcribe', 'synthesize', 'transport']);

export function createAIService(config: AIServiceConfig): AIService {
  const {
    providers,
    promptRegistry: configuredPromptRegistry,
    prompts,
    costTracker,
    ragPipeline,
    explainability,
    security,
    onAICostRecorded,
    spendLimiter,
  } = config;
  const promptRegistry =
    prompts !== undefined
      ? (() => {
          const registry = configuredPromptRegistry ?? createPromptRegistry([]);
          for (const prompt of prompts) {
            if (!registry.has(prompt.name)) registry.register(prompt);
          }
          return registry;
        })()
      : configuredPromptRegistry;
  // Keyed by the per-call wrapper `resolveProvider` returns, so each logical call has its own.
  const providerCallSpend = new WeakMap<AIProviderAdapter, ProviderCallSpend>();
  const concurrencyState = config._providerConcurrencyState ?? {
    active: new Map<string, number>(),
  };
  // Dynamic-override wrappers retain the original config object; attach the runtime so every
  // identity-bound service created from it competes for the same slots.
  config._providerConcurrencyState = concurrencyState;

  function callContext(
    provider: string,
    operation: AIProviderOperation,
    costContext?: AICostContext,
  ): AIProviderCallContext {
    const tp = validatedTraceparent(config.budget?.traceparent);
    return {
      provider,
      operation,
      ...(config.budget?.tenantId ? { tenantId: config.budget.tenantId } : {}),
      ...(config.budget?.actor ? { actor: config.budget.actor } : {}),
      ...(tp ? { traceparent: tp } : {}),
      ...(config.budget?.correlationId ? { correlationId: config.budget.correlationId } : {}),
      ...(costContext ? { costContext } : {}),
    };
  }

  function acquireProviderSlot(context: AIProviderCallContext): () => void {
    const policy = config.providerConcurrency;
    if (!policy) return () => undefined;
    if (!Number.isSafeInteger(policy.maxConcurrentCalls) || policy.maxConcurrentCalls < 1) {
      throw new Error('AI provider concurrency maxConcurrentCalls must be a positive integer');
    }
    const scope =
      policy.resolveScope?.(context) ??
      [
        context.provider,
        context.tenantId ?? 'platform',
        context.costContext?.serviceArea ?? 'default',
      ].join(':');
    const active = concurrencyState.active.get(scope) ?? 0;
    if (active >= policy.maxConcurrentCalls) {
      throw new PlumbusError(
        'conflict',
        'AI provider concurrency is exhausted for this tenant and package',
        {
          failureCode: 'ai-provider-concurrency-exhausted',
          reason: 'ai-provider-concurrency-exhausted',
          provider: context.provider,
          limit: policy.maxConcurrentCalls,
          retryAfterSeconds: 1,
        },
      );
    }
    concurrencyState.active.set(scope, active + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (concurrencyState.active.get(scope) ?? 1) - 1;
      if (remaining <= 0) concurrencyState.active.delete(scope);
      else concurrencyState.active.set(scope, remaining);
    };
  }

  async function trustedProviderHeaders(
    context: AIProviderCallContext,
  ): Promise<Readonly<Record<string, string>>> {
    const headers = (await config.resolveProviderHeaders?.(context)) ?? {};
    const projected: Record<string, string> = {};
    for (const [name, value] of Object.entries(headers)) {
      const lower = name.toLowerCase();
      if (
        ['authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'content-type'].includes(
          lower,
        )
      ) {
        throw new Error(`AI provider propagation header "${name}" is reserved`);
      }
      projected[lower] = String(value);
    }
    return projected;
  }

  async function reportProviderSpan(
    context: AIProviderCallContext,
    startedAt: Date,
    durationMs: number,
    status: 'ok' | 'error',
    traceparent: string | undefined,
    error?: unknown,
  ): Promise<void> {
    if (!config.onProviderSpan) return;
    try {
      await config.onProviderSpan({
        ...context,
        startedAt: startedAt.toISOString(),
        durationMs,
        status,
        traceparent: validatedTraceparent(traceparent),
        ...(status === 'error'
          ? { errorType: error instanceof Error ? error.name : 'UnknownError' }
          : {}),
      });
    } catch {
      // Observability must never turn a provider answer into an application failure.
    }
  }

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
    operation: AIProviderOperation,
    costContext?: AICostContext,
  ): AIProviderAdapter {
    // Read at call time: `resolveAiOverrides` may replace the default provider between calls.
    const name = providerName ?? config.defaultProvider;
    const registered = providers[name];
    // Innermost, so that a call the checks below refuse never holds an amount.
    const adapter =
      registered && spendLimiter
        ? withSpendLimits(registered, spendLimiter, spendContext(operation, costContext))
        : registered;
    if (!adapter) {
      const available = Object.keys(providers).join(', ');
      throw new Error(`AI provider "${name}" not configured. Available: ${available}`);
    }
    const context = callContext(adapter.name, operation, costContext);
    const providerLabel = adapter.name;
    const spend: ProviderCallSpend = {
      answered: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      answeredCost: 0,
      unmetered: 0,
      unmeteredUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      unmeteredEstimate: 0,
    };
    // Every provider attempt, including validation retries, checks the budget.
    const checkRequest = (request: ProviderRequest): ProviderAttempt => {
      // The same model the call's ledger rows carry, so unpriced spend is matched to it.
      const model = request.model ?? providerLabel;
      const images = collectRequestImages(request);
      let imageTokens = 0;
      let imageWireBytes = 0;
      const limits = adapter.capabilities?.imageInputLimits ?? {};
      if (images.length > 0) {
        // Never sent to a provider that cannot take them, and never dropped.
        if (adapter.capabilities?.imageInput !== true) {
          throw new AIImageInputUnsupportedError({ provider: providerLabel, model });
        }
        if (limits.maxImages !== undefined && images.length > limits.maxImages) {
          throw new AIInvalidRequestError({
            reason: 'too_many_images',
            message: `${images.length} images exceed provider "${providerLabel}"'s limit of ${limits.maxImages} per request`,
          });
        }
        images.forEach((image, index) => {
          const described = describeImage(image, `image ${index + 1}`);
          if (limits.maxImageBytes !== undefined && described.byteLength > limits.maxImageBytes) {
            throw new AIInvalidRequestError({
              reason: 'image_too_large',
              message: `image ${index + 1} is ${described.byteLength} bytes; provider "${providerLabel}" accepts at most ${limits.maxImageBytes}`,
            });
          }
          const estimated = adapter.estimateImageInputTokens?.(described, model);
          imageTokens +=
            typeof estimated === 'number' && Number.isFinite(estimated) && estimated >= 0
              ? Math.ceil(estimated)
              : estimateUnscaledImageTokens(described.width, described.height);
          imageWireBytes += base64Length(described.byteLength);
        });
      }
      const computeTextBytes = (): number => {
        const payload = {
          system: request.system,
          prompt: request.prompt,
          messages: request.messages,
          tools: request.tools,
          responseSchema: request.responseSchema,
        };
        const input =
          images.length > 0 ? JSON.stringify(payload, withoutImageBytes) : JSON.stringify(payload);
        return Buffer.byteLength(input, 'utf8');
      };
      let cachedInputTokens: number | undefined;
      const computeInputTokens = (): number => {
        if (cachedInputTokens === undefined) {
          // Image bytes are priced by the provider's image rule, not as text.
          cachedInputTokens = Math.ceil(computeTextBytes() / 4) + imageTokens;
        }
        return cachedInputTokens;
      };
      if (images.length > 0 && limits.maxRequestBytes !== undefined) {
        const textBytes = computeTextBytes();
        if (textBytes + imageWireBytes > limits.maxRequestBytes) {
          throw new AIInvalidRequestError({
            reason: 'request_too_large',
            message: `the request with its images is about ${textBytes + imageWireBytes} bytes; provider "${providerLabel}" accepts at most ${limits.maxRequestBytes}`,
          });
        }
        cachedInputTokens = Math.ceil(textBytes / 4) + imageTokens;
      }
      if (costTracker) {
        const estimatedTokens =
          costTracker.hasTokenLimit !== false
            ? computeInputTokens() + (request.maxTokens ?? 0)
            : undefined;
        checkBudget(estimatedTokens, undefined, {
          provider: providerLabel,
          model,
        });
      }
      const cap = request.maxTokens;
      return {
        model,
        get inputTokens() {
          return computeInputTokens();
        },
        outputTokens:
          cap !== undefined && Number.isSafeInteger(cap) && cap > 0 ? cap : UNMETERED_OUTPUT_TOKENS,
      };
    };
    const wrapper: AIProviderAdapter = {
      ...adapter,
      name: adapter.name,
      embed: (request) => adapter.embed(request),
      async complete(request) {
        const attempt = checkRequest(request);
        const release = acquireProviderSlot(context);
        const startedAt = new Date();
        let traceparent: string | undefined;
        // Refusals above (budget, concurrency) and header failures never reach the provider.
        let dispatched = false;
        try {
          const transportHeaders = await trustedProviderHeaders(context);
          traceparent = transportHeaders.traceparent;
          // An already-fired abort makes the adapter's fetch reject without opening a connection.
          dispatched = !request.signal?.aborted;
          const response = await adapter.complete({ ...request, transportHeaders });
          validateTokenUsage(response.usage);
          meterAnsweredAttempt(spend, attempt, response.usage, normalizeCost(response.cost));
          await reportProviderSpan(
            context,
            startedAt,
            Date.now() - startedAt.getTime(),
            'ok',
            traceparent,
          );
          return { ...response, cost: normalizeCost(response.cost) ?? undefined };
        } catch (error) {
          meterFailedAttempt(spend, attempt, error, dispatched, {
            streamed: false,
            finished: false,
          });
          await reportProviderSpan(
            context,
            startedAt,
            Date.now() - startedAt.getTime(),
            'error',
            traceparent,
            error,
          );
          throw error;
        } finally {
          release();
        }
      },
      async *stream(request) {
        const attempt = checkRequest(request);
        const release = acquireProviderSlot(context);
        const startedAt = new Date();
        let traceparent: string | undefined;
        let dispatched = false;
        let metered = false;
        const reported: AttemptReport = { streamed: false, finished: false };
        try {
          const transportHeaders = await trustedProviderHeaders(context);
          traceparent = transportHeaders.traceparent;
          dispatched = !request.signal?.aborted;
          for await (const event of adapter.stream({ ...request, transportHeaders })) {
            if (event.usage) reported.usage = validateTokenUsage(event.usage);
            const cost = normalizeCost(event.cost) ?? undefined;
            if (cost !== undefined) reported.cost = cost;
            if (event.type === 'error') {
              // Built-in adapters report a failed fetch (never connected, 4xx) as an opening
              // error event carrying the caught error. Metered before the yield: the caller
              // stops at a provider error event, so this generator never resumes past it.
              if (!metered) {
                metered = true;
                meterFailedAttempt(spend, attempt, event.cause, dispatched, reported);
              }
            } else {
              reported.streamed = true;
              if (event.type === 'done') reported.finished = true;
            }
            yield cost === event.cost ? event : { ...event, cost };
          }
          if (!metered) {
            metered = true;
            // A stream that ended normally without usage still cost something: estimate it.
            if (reported.usage === undefined && reported.cost === undefined) {
              meterUnansweredAttempt(spend, attempt);
            } else {
              meterAnsweredAttempt(
                spend,
                attempt,
                reported.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                reported.cost ?? null,
              );
            }
          }
          await reportProviderSpan(
            context,
            startedAt,
            Date.now() - startedAt.getTime(),
            'ok',
            traceparent,
          );
        } catch (error) {
          if (!metered) meterFailedAttempt(spend, attempt, error, dispatched, reported);
          await reportProviderSpan(
            context,
            startedAt,
            Date.now() - startedAt.getTime(),
            'error',
            traceparent,
            error,
          );
          throw error;
        } finally {
          release();
        }
      },
    };
    providerCallSpend.set(wrapper, spend);
    return wrapper;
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

    return providerSchemaForRequest(promptDef.output, promptName);
  }

  function getTypedAIErrorStatus(err: unknown): 'refused' | 'incomplete' | 'failed' {
    if (err instanceof AIRefusalError) return 'refused';
    if (err instanceof AIIncompleteOutputError) return 'incomplete';
    return 'failed';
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
    const { estimatedCost: rawEstimate, ...rest } = entry;
    const estimatedCost = normalizeCost(rawEstimate);
    entry = {
      ...rest,
      tenantId: config.budget ? config.budget.tenantId : entry.tenantId,
      actor: config.budget ? config.budget.actor : entry.actor,
      cost:
        (entry.cost == null ? undefined : normalizeCost(entry.cost)) ??
        // An estimate means part of the call's spend is unknown; pricing only the answered
        // usage would present the call as fully priced.
        (inferCatalogCost &&
        estimatedCost == null &&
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
    const cost = normalizeCost(entry.cost);
    const finalEntry: AICostRecord = {
      ...entry,
      usage: { ...entry.usage },
      ...(entry.mediaUsage ? { mediaUsage: { ...entry.mediaUsage } } : {}),
      cost,
      ...(cost == null && estimatedCost != null ? { estimatedCost } : {}),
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
        await onAICostRecorded(
          structuredClone(finalEntry),
          costContext || config.budget?.traceparent
            ? { ...costContext, traceparent: validatedTraceparent(config.budget?.traceparent) }
            : undefined,
        );
      } catch (hookErr) {
        const msg = hookErr instanceof Error ? hookErr.message : String(hookErr);
        console.error(`[plumbus:ai] onAICostRecorded hook threw: ${msg}`);
      }
    }
  }

  function sumUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage {
    return addUsage(
      a ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      b ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    );
  }

  /**
   * Usage and cost for the ledger row of a logical call that failed, from the attempts its
   * resolved provider metered: everything the provider answered (including validation attempts
   * a later transport error would otherwise drop) and, while any attempt's usage never came
   * back, an `estimatedCost` in place of a cost so dollar budgets stay enforced. A call whose
   * attempts never reached the provider, or were turned away, costs zero.
   */
  function failedCallCost(
    provider: AIProviderAdapter,
    usage: TokenUsage,
    model: string,
  ): Pick<AICostRecordInput, 'usage' | 'cost' | 'estimatedCost'> {
    const spend = providerCallSpend.get(provider);
    if (!spend) {
      return { usage, cost: usage.totalTokens > 0 ? (catalogCost(usage, model) ?? null) : null };
    }
    // The provider's view covers every attempt, including usage a cut-off stream had reported;
    // the call site's own figure only shows on the row if it is larger.
    const metered = addUsage(spend.answered, spend.unmeteredUsage);
    const rowUsage = metered.totalTokens >= usage.totalTokens ? metered : usage;
    if (spend.unmetered === 0) {
      return {
        usage: rowUsage,
        cost: rowUsage === metered ? spend.answeredCost : (catalogCost(usage, model) ?? null),
      };
    }
    // Usage of the cut-off attempts is already inside their estimate; do not price it twice.
    return {
      usage: rowUsage,
      cost: null,
      ...(spend.answeredCost != null
        ? { estimatedCost: spend.answeredCost + spend.unmeteredEstimate }
        : {}),
    };
  }

  function checkBudget(
    estimatedTokens?: number,
    estimatedCostUsd?: number,
    scope?: { provider: string; model: string },
  ): void {
    if (!costTracker) return;
    const result = costTracker.checkBudget({
      tenantId: config.budget?.tenantId,
      estimatedTokens,
      estimatedCostUsd,
      ...scope,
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
    timeoutMs?: number;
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

    // Single-pass {{key}} fill. Values are literal: `$` patterns and
    // nested `{{otherKey}}` inside a value are not interpreted.
    const systemFilled = def.system ? fillPromptTemplate(def.system, input) : undefined;
    const textFilled = fillPromptTemplate(def.description ?? promptName, input);
    const substitutedKeys = new Set<string>([
      ...(systemFilled?.substitutedKeys ?? []),
      ...textFilled.substitutedKeys,
    ]);
    const system = systemFilled?.text;
    const text = textFilled.text;

    // Field by field: resolveAiOverrides → PROMPT_{NAME}_* env → prompt definition → defaults
    // (per-call values are applied over this by the caller). Each layer is looked up by the
    // prompt's own name and by its env-style key (`report.summarize` → `report_summarize`), the
    // name winning when both set a field.
    const override = resolvePromptOverride(promptName, [
      config.promptOverrides,
      config._dynamicPromptOverrides,
    ]);
    // `reasoning` and its deprecated shorthand `reasoningEffort` are one setting: an override
    // that sets either replaces the definition's pair (adapters prefer `reasoning` when both are
    // sent, so mixing them would let the definition's `reasoning` beat the override).
    const reasoningSource =
      override?.reasoning != null || override?.reasoningEffort != null ? override : def.model;

    return {
      system,
      text,
      model: override?.model ?? def.model?.name ?? config.defaultModel,
      provider: override?.provider ?? def.model?.provider,
      temperature: override?.temperature ?? def.model?.temperature,
      maxTokens: override?.maxTokens ?? def.model?.maxTokens,
      reasoning: reasoningSource?.reasoning,
      reasoningEffort: reasoningSource?.reasoningEffort,
      timeoutMs: override?.timeoutMs ?? def.model?.timeoutMs,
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
    timeoutMs?: number;
    cache?: AIPromptCacheOption;
    images?: readonly AIImageInput[];
  }): Promise<AIFinalGenerateResult | AIToolCallsGenerateResult> {
    const start = performance.now();

    const { inputForAI, securityResult } = applyPromptSecurity(params.input);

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
    const resolvedModel =
      params.model ?? promptInfo.model ?? config.defaultModel ?? activeProvider.name;

    // Budget pre-check, scoped to the model so unpriced spend elsewhere does not refuse it.
    // A refusal here leaves no ledger row.
    checkBudget(undefined, undefined, { provider: activeProvider.name, model: resolvedModel });

    // Check if we have a schema to validate against
    const promptDef = hasPromptDef ? promptRegistry?.get(params.prompt) : undefined;
    const singleTextField = promptDef ? getSingleTextFieldName(promptDef.output) : undefined;
    const responseSchema = getStrictResponseSchema(params.prompt, promptDef);

    const basePrompt = buildBasePrompt(promptInfo, inputForAI);
    const explainabilityInput = explainability ? snapshotInput(inputForAI) : undefined;
    const useMultiTurn = Boolean(params.messages && params.messages.length > 0);
    const placeDescriptionInUser = useMultiTurn && promptDef?.descriptionPlacement === 'user';
    const mergedSystem =
      useMultiTurn && !placeDescriptionInUser
        ? [promptInfo.system, basePrompt]
            .filter((s) => s && String(s).trim().length > 0)
            .join('\n\n')
        : promptInfo.system;
    const requestMessages: ChatMessage[] | undefined =
      placeDescriptionInUser && params.messages
        ? prependUserDescription(basePrompt, params.messages)
        : params.messages;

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
      messages: requestMessages,
      model: params.model ?? promptInfo.model ?? config.defaultModel,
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
    // Per call → prompt override → prompt definition; unset keeps the adapter's requestTimeout.
    const timeoutMs =
      params.timeoutMs ?? ('timeoutMs' in promptInfo ? promptInfo.timeoutMs : undefined);
    if (timeoutMs !== undefined) {
      assertRequestTimeout(timeoutMs);
      request.timeout = timeoutMs;
    }
    if (toolsEnabled) {
      request.tools = params.tools;
      if (params.toolChoice !== undefined) request.toolChoice = params.toolChoice;
      if (params.toolExecution !== undefined) request.toolExecution = params.toolExecution;
    }
    attachImages(request, params.images);

    let result: any;
    let totalUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
    let providerCost: number | undefined;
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
        providerCost = response.cost;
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
                model: resolvedModel,
                provider: activeProvider.name,
              });
            }
            const candidate = singleTextField
              ? { [singleTextField]: response.content }
              : JSON.parse(response.content);
            result = promptDef.output.parse(
              request.responseSchema
                ? restoreOmittedOptionalProperties(candidate, request.responseSchema)
                : candidate,
            );
          } catch (error) {
            if (error instanceof AIIncompleteOutputError) throw error;
            throw new AIValidationError({
              attempts: 1,
              rawOutput: response.content,
              lastError: error instanceof Error ? error : null,
              usage: response.usage,
              model: resolvedModel,
              provider: activeProvider.name,
            });
          }
        }
      } else if (outputValidationNone) {
        // Explicit no-validation path (no tools): return raw content as data.
        const response = await activeProvider.complete(request);
        result = { content: response.content };
        totalUsage = response.usage;
        providerCost = response.cost;
        const nf = normalizeFinishReason(response.finishReason);
        finalFinishReason = nf === 'tool_calls' ? 'other' : nf;
      } else if (promptDef) {
        // Use validated generation
        const validated = await generateWithValidation(activeProvider, request, promptDef.output, {
          ...config.validation,
          ...params.validation,
          model: resolvedModel,
          provider: activeProvider.name,
        });
        result = validated.data;
        totalUsage = validated.usage;
        providerCost = validated.cost;
        validationAttempts = validated.attempts;
        validationPassed = validated.attempts === 1;
        finalFinishReason = 'stop';
      } else {
        // Raw generation
        const response = await activeProvider.complete(request);
        result = response.content;
        totalUsage = response.usage;
        providerCost = response.cost;
        const nf = normalizeFinishReason(response.finishReason);
        finalFinishReason = nf === 'tool_calls' ? 'other' : nf;
      }
    } catch (err) {
      // Failure-path cost recording: capture whatever usage we know about
      // (from AIValidationError, or what the provider metered per attempt)
      // so the sunk provider-side spend is still visible to budgets and ledgers.
      const latencyMs = performance.now() - start;
      const failureUsage: TokenUsage =
        err instanceof AIValidationError
          ? err.usage
          : (getTypedAIErrorUsage(err) ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
      const errorMessage = err instanceof Error ? err.message : String(err);
      await recordProviderCost(
        {
          model: resolvedModel,
          provider: activeProvider.name,
          promptName: hasPromptDef ? params.prompt : undefined,
          operation: 'generate',
          ...failedCallCost(activeProvider, failureUsage, resolvedModel),
          latencyMs,
          tenantId: config.budget?.tenantId,
          actor: config.budget?.actor,
          status: getTypedAIErrorStatus(err),
          errorMessage,
        },
        params.costContext,
      );
      throw err;
    }

    const latencyMs = performance.now() - start;

    const cost =
      providerCost ??
      calculateModelCost(totalUsage.inputTokens, totalUsage.outputTokens, resolvedModel, {
        cachedInputTokens: totalUsage.cachedInputTokens,
        cacheWriteTokens: totalUsage.cacheWriteTokens,
      });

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
    );

    // Explainability
    if (explainability) {
      explainability.record({
        operation: 'generate',
        promptName: hasPromptDef ? params.prompt : undefined,
        model: promptInfo.model ?? config.defaultModel,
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
        const checked = applyPromptSecurity(input);
        securedInput = explainability ? snapshotInput(checked.inputForAI) : checked.inputForAI;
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
      return createLazyContextBoundAIService(config, concurrencyState, identity);
    },
    features: AI_SERVICE_FEATURES,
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
      timeoutMs?: number;
      cache?: AIPromptCacheOption;
      images?: readonly AIImageInput[];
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
      /** Per-call provider request timeout in ms; covers the whole stream. */
      timeoutMs?: number;
      /**
       * Deterministic sampling seed forwarded to providers that support it
       * (OpenAI-compatible, including xAI/Grok). Combined with temperature 0
       * in the prompt definition, produces reproducible output. Silently
       * ignored by providers that do not support seeding.
       */
      seed?: number;
      /**
       * Prompt caching: explicit marks for Anthropic / Bedrock; OpenAI reads only
       * `key` / `ttl`. Overrides the service default when set.
       */
      cache?: AIPromptCacheOption;
      /** Images for the user turn; see `generate({ images })`. */
      images?: readonly AIImageInput[];
      /** Optional caller tools for providers that support streaming tool calls. */
      tools?: import('./provider.js').AITool[];
      toolChoice?: import('./provider.js').AIToolChoice;
      toolExecution?: import('./provider.js').AIToolExecutionOptions;
    }): AsyncIterable<AIStreamEvent> {
      const streamStart = performance.now();
      const { inputForAI, securityResult } = applyPromptSecurity(params.input);
      const streamSecurityWarnings = securityResult?.warnings.map((w) => w.message);

      // Build prompt
      const hasPromptDef = promptRegistry?.has(params.prompt);
      const promptInfo = hasPromptDef
        ? buildPromptText(params.prompt, inputForAI)
        : { text: params.prompt, substitutedKeys: new Set<string>() };

      // Resolve provider
      const activeProvider = resolveProvider(
        params.provider ?? ('provider' in promptInfo ? promptInfo.provider : undefined),
        'stream',
        params.costContext,
      );
      const resolvedModel =
        params.model ?? promptInfo.model ?? config.defaultModel ?? activeProvider.name;

      // Budget pre-check, scoped to the model; a refusal here leaves no ledger row.
      checkBudget(undefined, undefined, { provider: activeProvider.name, model: resolvedModel });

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
          ? snapshotInput(inputForAI)
          : undefined;

      // The text-mode brevity hint is the right default for Q&A-style prompts
      // (it stops the model from accidentally wrapping a one-line answer in
      // JSON), but some models read "ONLY the plain text content" as a
      // brevity instruction and collapse long-form outputs into bullet
      // points. Prompts can opt out via `disableTextModeBrevityHint: true`
      // when they own their own length contract in the prompt body.
      const skipTextBrevityHint = promptDef?.disableTextModeBrevityHint === true;

      const useMultiTurn = Boolean(params.messages && params.messages.length > 0);
      const placeDescriptionInUser = useMultiTurn && promptDef?.descriptionPlacement === 'user';
      const promptForProvider = useMultiTurn
        ? ''
        : streamTextMode
          ? skipTextBrevityHint
            ? basePrompt
            : `${basePrompt}\n\nRespond with ONLY the plain text content. Do NOT wrap your response in JSON or any other format.`
          : !responseSchema && !basePrompt.toLowerCase().includes('json')
            ? `${basePrompt}\n\nRespond with a valid JSON object.`
            : basePrompt;

      const mergedSystem =
        useMultiTurn && !placeDescriptionInUser
          ? [promptInfo.system, basePrompt]
              .filter((s) => s && String(s).trim().length > 0)
              .join('\n\n')
          : promptInfo.system;
      const requestMessages: ChatMessage[] | undefined =
        placeDescriptionInUser && params.messages
          ? prependUserDescription(basePrompt, params.messages)
          : params.messages;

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
        messages: requestMessages,
        model: params.model ?? promptInfo.model ?? config.defaultModel,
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
      if (params.tools !== undefined) {
        request.tools = params.tools;
        if (params.toolChoice !== undefined) request.toolChoice = params.toolChoice;
        if (params.toolExecution !== undefined) request.toolExecution = params.toolExecution;
      }
      // Per call → prompt override → prompt definition; unset keeps the adapter's requestTimeout.
      // The non-streaming validation fallback below reuses this request, timeout included.
      const timeoutMs =
        params.timeoutMs ?? ('timeoutMs' in promptInfo ? promptInfo.timeoutMs : undefined);
      if (timeoutMs !== undefined) {
        assertRequestTimeout(timeoutMs);
        request.timeout = timeoutMs;
      }
      attachImages(request, params.images);

      // Stream from provider, collecting full text and usage
      let fullText = '';
      let streamUsage: import('../types/context.js').AITokenUsage | undefined;
      let providerFinishReason: string | undefined;
      let streamProviderCost: number | undefined;
      let streamToolCalls: import('./provider.js').AIToolCall[] | undefined;
      let streamProviderState: ProviderAssistantState | undefined;
      try {
        for await (const event of activeProvider.stream(request)) {
          if (event.type === 'content_delta' && event.delta) {
            fullText += event.delta;
            yield { type: 'delta', text: event.delta };
          } else if (event.type === 'usage' && event.usage) {
            streamUsage = {
              inputTokens: event.usage.inputTokens,
              outputTokens: event.usage.outputTokens,
              totalTokens: event.usage.totalTokens,
              cachedInputTokens: event.usage.cachedInputTokens,
              cacheWriteTokens: event.usage.cacheWriteTokens,
              ...(event.usage.reasoningTokens !== undefined
                ? { reasoningTokens: event.usage.reasoningTokens }
                : {}),
            };
            if (event.cost != null) streamProviderCost = event.cost;
          } else if (event.type === 'done') {
            // Capture the provider's finish_reason so downstream callers can
            // distinguish natural completion ('stop') from truncation
            // ('length') — essential when diagnosing short-output compression
            // vs a hit max_tokens ceiling.
            if (event.finishReason) {
              providerFinishReason = event.finishReason;
            }
            if (event.toolCalls && event.toolCalls.length > 0) {
              streamToolCalls = event.toolCalls;
            }
            if (event.providerState) {
              streamProviderState = event.providerState;
            }
            if (event.cost != null) streamProviderCost = event.cost;
            if (event.usage) {
              streamUsage = {
                inputTokens: event.usage.inputTokens,
                outputTokens: event.usage.outputTokens,
                totalTokens: event.usage.totalTokens,
                cachedInputTokens: event.usage.cachedInputTokens,
                cacheWriteTokens: event.usage.cacheWriteTokens,
                ...(event.usage.reasoningTokens !== undefined
                  ? { reasoningTokens: event.usage.reasoningTokens }
                  : {}),
              };
            }
          } else if (event.type === 'error') {
            // Provider-reported mid-stream error — record whatever usage we
            // have so the sunk spend is visible, then yield error to caller.
            await recordProviderCost(
              {
                model: resolvedModel,
                provider: activeProvider.name,
                promptName: hasPromptDef ? params.prompt : undefined,
                operation: 'generate',
                ...failedCallCost(
                  activeProvider,
                  streamUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
                  resolvedModel,
                ),
                latencyMs: 0,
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
        // Transport-level failure mid-stream (fetch error, abort, etc.).
        const errUsage = getTypedAIErrorUsage(err) ??
          streamUsage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
        await recordProviderCost(
          {
            model: resolvedModel,
            provider: activeProvider.name,
            promptName: hasPromptDef ? params.prompt : undefined,
            operation: 'generate',
            ...failedCallCost(activeProvider, errUsage, resolvedModel),
            latencyMs: 0,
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
        request.responseSchema &&
        (providerFinishReason === 'length' || providerFinishReason === 'max_tokens')
      ) {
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
            errorMessage: `stream stopped before completing structured output: ${providerFinishReason}`,
          },
          params.costContext,
        );
        throw new AIIncompleteOutputError({
          provider: activeProvider.name,
          model: resolvedModel,
          partialText: fullText,
          usage: failureUsage,
          finishReason: providerFinishReason,
        });
      }

      if (providerFinishReason === 'tool_calls' && streamToolCalls && streamToolCalls.length > 0) {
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
        yield {
          type: 'done',
          ...doneBase,
          toolCalls: streamToolCalls,
          ...(streamProviderState ? { providerState: streamProviderState } : {}),
        };
        return;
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
          // Same null-to-absent step as non-streaming validation: OpenAI strict mode streams an
          // omitted optional property as null.
          validatedData = promptDef.output.parse(
            request.responseSchema
              ? restoreOmittedOptionalProperties(parsed, request.responseSchema)
              : parsed,
          );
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
                ...failedCallCost(activeProvider, failureUsage, resolvedModel),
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
              { ...config.validation, model: resolvedModel, provider: activeProvider.name },
            );
            validatedData = validated.data;
            fallbackUsage = validated.usage;
            fallbackCost =
              validated.cost ??
              calculateModelCost(
                validated.usage.inputTokens,
                validated.usage.outputTokens,
                resolvedModel,
                validated.usage,
              );
          } catch (fallbackErr) {
            // Bill the caller for the combined streamUsage + whatever the
            // fallback provider ate before giving up (AIValidationError
            // carries the accumulated retry usage since A1).
            const fallbackErrorUsage =
              fallbackErr instanceof AIValidationError
                ? fallbackErr.usage
                : (getTypedAIErrorUsage(fallbackErr) ?? {
                    inputTokens: 0,
                    outputTokens: 0,
                    totalTokens: 0,
                  });
            const combinedUsage = sumUsage(streamUsage, fallbackErrorUsage);
            await recordProviderCost(
              {
                model: resolvedModel,
                provider: activeProvider.name,
                promptName: hasPromptDef ? params.prompt : undefined,
                operation: 'generate',
                ...failedCallCost(activeProvider, combinedUsage, resolvedModel),
                latencyMs: 0,
                tenantId: config.budget?.tenantId,
                actor: config.budget?.actor,
                status: getTypedAIErrorStatus(fallbackErr),
                errorMessage:
                  fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
              },
              params.costContext,
            );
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
      prompt?: string;
      signal?: AbortSignal;
      costContext?: AICostContext;
      timeoutMs?: number;
      images?: readonly AIImageInput[];
    }): Promise<Record<string, any>> {
      const start = performance.now();
      const { inputForAI, securityResult } = applyPromptSecurity({ text: params.text });
      const textForAI = String(inputForAI.text);

      // extract uses default provider (no prompt-level routing)
      const activeProvider = resolveProvider(undefined, 'extract', params.costContext);
      const resolvedModel = config.defaultModel ?? activeProvider.name;

      checkBudget(undefined, undefined, { provider: activeProvider.name, model: resolvedModel });

      const hasImages = params.images !== undefined && params.images.length > 0;
      const baseInstruction = hasImages
        ? 'Extract structured data from the following images and text. Return valid JSON matching the required schema.'
        : 'Extract structured data from the following text. Return valid JSON matching the required schema.';
      // The caller's instructions follow the framework's own.
      const callerInstructions = params.prompt?.trim();
      const systemPrompt = callerInstructions
        ? `${baseInstruction}\n\n${callerInstructions}`
        : baseInstruction;
      const request: ProviderRequest = {
        system: systemPrompt,
        prompt: textForAI,
        model: config.defaultModel,
        responseFormat: 'json',
        responseSchema: config.enableStrictStructuredOutputs
          ? providerSchemaForRequest(params.schema, 'extract')
          : undefined,
        signal: params.signal,
      };
      // Unset keeps the adapter's requestTimeout; each validation retry gets its own.
      if (params.timeoutMs !== undefined) {
        assertRequestTimeout(params.timeoutMs);
        request.timeout = params.timeoutMs;
      }
      attachImages(request, params.images);

      let validated: import('./validation.js').ValidatedResponse<Record<string, any>>;
      try {
        validated = (await generateWithValidation(activeProvider, request, params.schema, {
          ...config.validation,
          model: resolvedModel,
          provider: activeProvider.name,
        })) as import('./validation.js').ValidatedResponse<Record<string, any>>;
      } catch (err) {
        const latencyMs = performance.now() - start;
        const failureUsage: TokenUsage =
          err instanceof AIValidationError
            ? err.usage
            : (getTypedAIErrorUsage(err) ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
        await recordProviderCost(
          {
            model: resolvedModel,
            provider: activeProvider.name,
            operation: 'extract',
            ...failedCallCost(activeProvider, failureUsage, resolvedModel),
            latencyMs,
            tenantId: config.budget?.tenantId,
            actor: config.budget?.actor,
            status: getTypedAIErrorStatus(err),
            errorMessage: err instanceof Error ? err.message : String(err),
          },
          params.costContext,
        );
        throw err;
      }

      const latencyMs = performance.now() - start;

      await recordProviderCost(
        {
          model: resolvedModel,
          provider: activeProvider.name,
          operation: 'extract',
          usage: validated.usage,
          cost:
            validated.cost ??
            calculateModelCost(
              validated.usage.inputTokens,
              validated.usage.outputTokens,
              resolvedModel,
              validated.usage,
            ) ??
            null,
          latencyMs,
          tenantId: config.budget?.tenantId,
          actor: config.budget?.actor,
          status: 'success',
        },
        params.costContext,
      );

      if (explainability) {
        explainability.record({
          operation: 'extract',
          model: config.defaultModel,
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
        const input = classifyDecisionInputSchema.safeParse(params);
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
            timeoutMs: params.timeoutMs,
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
        ? snapshotInput({ labels: params.labels, ...inputForAI })
        : undefined;

      // Text classification retains its existing path, with optional per-call routing.
      const activeProvider = resolveProvider(provider, 'classify', params.costContext);
      const requestedModel = model ?? config.defaultModel;
      const resolvedModel = requestedModel ?? activeProvider.name;

      checkBudget(undefined, undefined, { provider: activeProvider.name, model: resolvedModel });

      const systemPrompt =
        'Classify the following text into one or more of the provided labels. Return a JSON array of matching label strings.';
      const request: ProviderRequest = {
        system: systemPrompt,
        prompt: `Labels: ${JSON.stringify(params.labels)}\n\nText: ${textForAI}`,
        model: requestedModel,
        responseFormat: 'json',
        responseSchema: config.enableStrictStructuredOutputs
          ? providerSchemaForRequest(classifyOutputSchema, 'classify')
          : undefined,
        signal: params.signal,
      };
      // Unset keeps the adapter's requestTimeout; each validation retry gets its own.
      if (params.timeoutMs !== undefined) {
        assertRequestTimeout(params.timeoutMs);
        request.timeout = params.timeoutMs;
      }

      let validated: Awaited<ReturnType<typeof generateWithValidation<string[]>>>;
      try {
        validated = await generateWithValidation(activeProvider, request, classifyOutputSchema, {
          ...config.validation,
          model: resolvedModel,
          provider: activeProvider.name,
        });
      } catch (err) {
        const latencyMs = performance.now() - start;
        const failureUsage: TokenUsage =
          err instanceof AIValidationError
            ? err.usage
            : (getTypedAIErrorUsage(err) ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
        await recordProviderCost(
          {
            model: resolvedModel,
            provider: activeProvider.name,
            operation: 'classify',
            ...failedCallCost(activeProvider, failureUsage, resolvedModel),
            latencyMs,
            tenantId: config.budget?.tenantId,
            actor: config.budget?.actor,
            status: getTypedAIErrorStatus(err),
            errorMessage: err instanceof Error ? err.message : String(err),
          },
          params.costContext,
        );
        throw err;
      }

      const latencyMs = performance.now() - start;

      // Filter to only valid labels
      const result = validated.data.filter((l: string) => params.labels.includes(l));

      await recordProviderCost(
        {
          model: resolvedModel,
          provider: activeProvider.name,
          operation: 'classify',
          usage: validated.usage,
          cost:
            validated.cost ??
            calculateModelCost(
              validated.usage.inputTokens,
              validated.usage.outputTokens,
              resolvedModel,
              validated.usage,
            ) ??
            null,
          latencyMs,
          tenantId: config.budget?.tenantId,
          actor: config.budget?.actor,
          status: 'success',
        },
        params.costContext,
      );

      if (explainability) {
        explainability.record({
          operation: 'classify',
          model: requestedModel,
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
      timeoutMs?: number;
    }): Promise<AIDocument[]> {
      if (!ragPipeline) {
        throw new Error('RAG pipeline not configured — cannot perform retrieval');
      }

      const start = performance.now();
      const query = params.query;

      checkBudget();
      if (params.timeoutMs !== undefined) assertRequestTimeout(params.timeoutMs);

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
        ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        ...(params.signal !== undefined ? { signal: params.signal } : {}),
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
