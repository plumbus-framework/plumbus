// ── AI Provider Adapter Interface ──
// Abstract interface for AI provider adapters (OpenAI, Anthropic, etc.)

import { createRequire } from 'node:module';
import { z } from 'zod';
import type { AIProviderSlotConfig } from '../types/config.js';
import type { AIReasoningConfig, ReasoningEffort, ReasoningLevel } from '../types/prompt.js';
import {
  allKnownModels,
  estimateModelCost as calculateModelCost,
  type Kind,
} from './model-pricing.js';
import { AIIncompleteOutputError, AIInvalidRequestError, AIRefusalError } from './refusal.js';

// ── Provider Request ──

// ── Tool-calling protocol (provider-native caller tools) ──

export interface AITool {
  name: string;
  description: string;
  /** JSON Schema object root (from zodToProviderJsonSchema(...).schema). */
  parameters: Record<string, unknown>;
}

export type AIToolChoice = 'auto' | 'none' | { type: 'function'; function: { name: string } };

/** Discriminated on argumentsStatus. Adapters parse at the boundary (§6.4). */
export type AIToolCall =
  | {
      id: string;
      name: string;
      argumentsStatus: 'parsed';
      arguments: unknown;
    }
  | {
      id: string;
      name: string;
      argumentsStatus: 'invalid';
      /** Internal transcript data — MUST NOT reach browser events, audit, or user errors. Bounded. */
      rawArguments: string;
      /** Internal transcript data — MUST NOT reach browser events, audit, or user errors. Bounded. */
      parseError: string;
    };

export interface AIToolExecutionOptions {
  /** Chat tool rounds MUST set this false (§6.2). */
  parallelToolCalls?: boolean;
}

export interface AIProviderCapabilities {
  tools: boolean;
  streamingTools: boolean;
  parallelToolCalls: boolean;
  parallelToolCallControl: boolean;
  namedToolChoice: boolean;
  /** Adapter-level wire support. Individual models may support a subset. */
  reasoning?: {
    modes: readonly AIReasoningConfig['mode'][];
    efforts?: readonly ReasoningLevel[];
  };
}

/** Opaque assistant content that a provider requires on the next tool round. */
export interface ProviderAssistantState {
  provider: string;
  content: unknown;
}

/**
 * A single chat-history turn. Used for native multi-turn requests where the
 * model should see real conversation flow. Optional — when omitted, providers
 * fall back to single-user-message mode built from `ProviderRequest.prompt`.
 * The user/assistant variants remain construction-compatible with existing
 * callers; the `tool` variant carries a tool observation back to the model.
 */
export type ChatMessage =
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: AIToolCall[];
      /** Server-owned continuation state; never serialize into client chat events. */
      providerState?: ProviderAssistantState;
    }
  | { role: 'tool'; content: string; toolCallId: string; name: string };

/**
 * Per-section prompt-cache controls for providers that require explicit cache
 * marks (Anthropic `cache_control`, Bedrock Converse `cachePoint`).
 *
 * Omitted fields are treated as `false`. Prefer `cache: true` for the common
 * case (system + tools).
 */
export interface AICacheConfig {
  /** Cache the system prompt / instructions. */
  system?: boolean;
  /** Cache tool definitions (mark on the last tool). */
  tools?: boolean;
  /** Cache conversation history (mark on the last message). */
  messages?: boolean;
}

/**
 * Prompt-caching option. `true` enables system + tools (not messages).
 * OpenAI ignores this — it caches long prompts automatically.
 */
export type AIPromptCacheOption = boolean | AICacheConfig;

/** Per-section cache flags with every section set. */
type ResolvedAICacheConfig = Required<AICacheConfig>;

/**
 * Resolve a `cache` option into per-section flags.
 * `true` → `{ system: true, tools: true, messages: false }`.
 * `false` / `undefined` / no section enabled → `undefined` (no provider marks).
 */
function resolvePromptCache(
  cache: AIPromptCacheOption | undefined,
): ResolvedAICacheConfig | undefined {
  if (cache === undefined || cache === false) return undefined;
  if (cache === true) return { system: true, tools: true, messages: false };
  const resolved: ResolvedAICacheConfig = {
    system: cache.system === true,
    tools: cache.tools === true,
    messages: cache.messages === true,
  };
  if (!resolved.system && !resolved.tools && !resolved.messages) return undefined;
  return resolved;
}

const ANTHROPIC_CACHE_CONTROL = Object.freeze({ type: 'ephemeral' as const });

/** Attach Anthropic `cache_control` to the last content block of a message. */
function withAnthropicMessageCacheControl(
  message: Record<string, unknown>,
): Record<string, unknown> {
  const content = message.content;
  if (typeof content === 'string') {
    return {
      ...message,
      content: [{ type: 'text', text: content, cache_control: { ...ANTHROPIC_CACHE_CONTROL } }],
    };
  }
  if (!Array.isArray(content) || content.length === 0) return message;
  const blocks = content.map((block, index) => {
    if (index !== content.length - 1 || block == null || typeof block !== 'object') {
      return block;
    }
    return { ...(block as Record<string, unknown>), cache_control: { ...ANTHROPIC_CACHE_CONTROL } };
  });
  return { ...message, content: blocks };
}

/** Apply Anthropic cache marks to a Messages API request body in place. */
function applyAnthropicPromptCache(
  body: Record<string, unknown>,
  cache: ResolvedAICacheConfig,
): void {
  if (cache.system && typeof body.system === 'string' && body.system.length > 0) {
    body.system = [
      {
        type: 'text',
        text: body.system,
        cache_control: { ...ANTHROPIC_CACHE_CONTROL },
      },
    ];
  }

  if (cache.tools && Array.isArray(body.tools) && body.tools.length > 0) {
    const tools = body.tools as Record<string, unknown>[];
    const lastIndex = tools.length - 1;
    const last = tools[lastIndex];
    if (last) {
      tools[lastIndex] = { ...last, cache_control: { ...ANTHROPIC_CACHE_CONTROL } };
    }
  }

  if (cache.messages && Array.isArray(body.messages) && body.messages.length > 0) {
    const messages = body.messages as Record<string, unknown>[];
    const lastIndex = messages.length - 1;
    const last = messages[lastIndex];
    if (last) {
      messages[lastIndex] = withAnthropicMessageCacheControl(last);
    }
  }
}

export interface ProviderRequest {
  /** System prompt / instructions */
  system?: string;
  /**
   * User prompt content. Used as the SOLE user message when `messages` is
   * absent. When `messages` is provided, this field is IGNORED — the messages
   * array is the conversation. Callers passing `messages` may still set
   * `prompt: ''` for type-compat.
   */
  prompt: string;
  /**
   * Optional native multi-turn conversation history. When present, providers
   * send `[system?, ...messages]` to the API instead of `[system?, {role:'user', content: prompt}]`.
   * The LAST entry should be a `user` message (the latest turn). Order is
   * preserved exactly as supplied. Empty array is treated as "no messages"
   * (falls back to single-user mode using `prompt`).
   */
  messages?: ChatMessage[];
  /** Model name override */
  model?: string;
  /** Temperature (0-2) */
  temperature?: number;
  /** Max tokens for response */
  maxTokens?: number;
  /** Provider-neutral reasoning intent translated by the selected adapter. */
  reasoning?: AIReasoningConfig;
  /** @deprecated Use `reasoning`. Retained with its legacy OpenAI-only behavior. */
  reasoningEffort?: ReasoningEffort;
  /** Response format hint */
  responseFormat?: 'text' | 'json';
  /** Provider-compatible JSON Schema for strict structured outputs. */
  responseSchema?: Record<string, unknown>;
  /** Transport used for provider-side structured outputs. Defaults to response_format. */
  structuredOutputTransport?: 'response_format' | 'tool';
  /** Request timeout in milliseconds (default: 120_000) */
  timeout?: number;
  /**
   * External AbortSignal (e.g. `ctx.signal`). When fired, the in-flight
   * fetch(es) for this request abort immediately. Combined with the internal
   * timeout signal via `AbortSignal.any([...])`, so whichever triggers first
   * wins.
   */
  signal?: AbortSignal;
  /**
   * Awaited before the adapter sends the request again, with the HTTP status of the attempt
   * that failed (`undefined` when there was none), so that hard spending limits account for
   * every billable attempt. Throwing stops the retry.
   */
  onRetry?: (statusCode: number | undefined) => Promise<void>;
  /**
   * Deterministic sampling seed. OpenAI-compatible providers (including xAI
   * Grok) honor this parameter: identical `{seed, temperature, model, prompt}`
   * tuples produce the same tokens. Combined with `temperature: 0`, lets
   * callers pin reproducible output for structural-planning prompts. Ignored
   * by providers that do not support it.
   */
  seed?: number;
  /** Provider-native caller tools. When present the adapter forwards them and returns tool calls. */
  tools?: AITool[];
  /** Tool-choice directive forwarded to the provider. */
  toolChoice?: AIToolChoice;
  /** Tool-execution options (e.g. disable parallel tool calls). */
  toolExecution?: AIToolExecutionOptions;
  /**
   * Explicit prompt caching for Anthropic / Bedrock. OpenAI ignores this
   * (automatic caching). `true` caches system + tools; pass an object for
   * per-section control. Shorter prompts may not meet provider minima — the
   * request still succeeds without a cache write.
   */
  cache?: AIPromptCacheOption;
}

/** Compose a request's optional user signal with a timeout, returning a single AbortSignal. */
export function combineRequestSignals(
  userSignal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!userSignal) return timeoutSignal;
  return AbortSignal.any([userSignal, timeoutSignal]);
}

// ── Provider Response ──
export interface ProviderResponse {
  content: string;
  model: string;
  usage: TokenUsage;
  finishReason: string;
  /** Parsed provider tool calls (present when finishReason is 'tool_calls'/'tool_use'). */
  toolCalls?: AIToolCall[];
  /** Opaque assistant content needed to continue a provider-native tool loop. */
  providerState?: ProviderAssistantState;
  /**
   * Optional USD cost computed by the adapter (e.g. `@plumbus/ai-bedrock` from
   * its Price List cache). When set, `createAIService` prefers this over
   * `calculateModelCost` against the hardcoded OpenAI/Anthropic catalog.
   */
  cost?: number;
}

// ── Token Usage ──
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /**
   * The counts do not cover the whole call: the provider left one out (it reads as 0 here), or
   * they were sent before the response was generated. Hard spending limits do not settle with
   * them.
   */
  incomplete?: boolean;
  /** Tokens served from provider cache (charged at reduced rate). */
  cachedInputTokens?: number;
  /** Tokens written to provider cache (charged at an elevated input rate). */
  cacheWriteTokens?: number;
}

// ── Streaming ──
export interface ProviderStreamEvent {
  type: 'content_delta' | 'usage' | 'done' | 'error';
  /** Incremental text chunk (for content_delta) */
  delta?: string;
  /** Token usage (for usage / done events) */
  usage?: TokenUsage;
  /** Finish reason (for done events) */
  finishReason?: string;
  /** Provider tool calls on a done event (streaming tools; unused by built-in adapters this release). */
  toolCalls?: AIToolCall[];
  /** Error message (for error events) */
  error?: string;
  /** What failed (for error events), when the adapter caught it instead of throwing. */
  cause?: unknown;
  /**
   * Optional USD cost on `done` (and optionally `usage`) events. When set,
   * `createAIService` prefers this over `calculateModelCost`.
   */
  cost?: number;
}

// ── Embedding Request ──
export interface EmbeddingRequest {
  texts: string[];
  model?: string;
  signal?: AbortSignal;
  /** See `ProviderRequest.onRetry`. */
  onRetry?: (statusCode: number | undefined) => Promise<void>;
}

// ── Embedding Response ──
export interface EmbeddingResponse {
  embeddings: number[][];
  model: string;
  usage: { totalTokens: number };
  /**
   * USD cost computed from the pricing catalog using `usage.totalTokens` against
   * the model's input rate (embeddings are input-only). `0` for unknown models
   * — same convention as completion-side cost. Optional so that external
   * `AIProviderAdapter` implementations written before this field existed still
   * satisfy the interface; consumers reading `cost` should treat `undefined` as
   * "unknown" (typically by coalescing to `0`).
   */
  cost?: number;
}

// ── Model Listing ──

/**
 * A single model entry returned by `AIProviderAdapter.listModels()`.
 * The id is whatever the provider's `/v1/models` returns; pricing and `kind`
 * are joined from the framework's pricing catalog. Models not in the catalog
 * surface as `kind: 'unknown'` with `null` prices.
 */
export interface ProviderModel {
  /** API identifier (the value to pass as `model` in requests). */
  id: string;
  /** Adapter name (e.g. "openai", "anthropic", or a custom adapter's name). */
  provider: string;
  /** Capability classification, from the pricing catalog. `'unknown'` if not in the catalog. */
  kind: Kind | 'unknown';
  /** USD per 1M input tokens, or `null` if the model is not in the catalog. */
  inputPerMTok: number | null;
  /** USD per 1M output tokens, or `null` if the model is not in the catalog. */
  outputPerMTok: number | null;
  /** Provider-supplied human-readable label (Anthropic exposes this; OpenAI doesn't). */
  displayName?: string;
  /** ISO-8601 creation timestamp when the provider exposes one. */
  createdAt?: string;
  /** Owner/team (OpenAI exposes this; Anthropic doesn't). */
  ownedBy?: string;
}

/**
 * Optional filter passed to `AIProviderAdapter.listModels()`. `kind` accepts a
 * single Kind or an array. When unset, all models are returned (including
 * unknown ones). When set against an official endpoint, unknown-kind models
 * are excluded; against a custom endpoint they are included alongside the
 * filtered matches (see adapter docs).
 */
export interface ListModelsFilter {
  kind?: Kind | Kind[];
}

// ── AI Provider Adapter ──
export interface AIProviderAdapter {
  readonly name: string;

  /**
   * Declared provider capabilities. Optional for backward compat with external
   * adapters: an adapter that omits this MUST be treated by callers as
   * declaring every value `false` (§6.2). Both built-in adapters declare it and
   * implement caller tools natively (C11).
   */
  readonly capabilities?: AIProviderCapabilities;

  /**
   * The adapter awaits `request.onRetry` before every attempt after the first, or never sends a
   * request twice. Hard spending limits refuse an adapter that does not say so, because they
   * could not count its hidden attempts.
   */
  readonly reportsRetries?: boolean;

  /** Model used for completions and streams when the request names none. */
  readonly defaultModel?: string;

  /** The model `embed` uses when the request names none. Hard spending limits price it. */
  readonly defaultEmbeddingModel?: string;

  /** Send a completion request */
  complete(request: ProviderRequest): Promise<ProviderResponse>;

  /**
   * Yield { type: 'done' } on confirmed completion, even for plain text.
   * Usage can follow it. Ending without a completion or error event causes
   * streamGenerate() to throw AIIncompleteOutputError.
   */
  stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent>;

  /** Generate embeddings for texts */
  embed(request: EmbeddingRequest): Promise<EmbeddingResponse>;

  /**
   * List models the provider exposes for this account, joined against the
   * framework's pricing catalog. Optional — custom adapters that don't
   * implement it still satisfy the interface.
   *
   * Filtering rule (see docs for full details):
   * - No filter → all models, including unknown-kind entries.
   * - Filter + official endpoint → only matching kinds; unknowns excluded.
   * - Filter + custom endpoint → matching kinds **plus** all unknowns.
   *
   * On network error / 404 / unsupported endpoint, returns `[]` and emits
   * one `console.warn`; does not throw.
   */
  listModels?(filter?: ListModelsFilter): Promise<ProviderModel[]>;
}

/**
 * Shared logic used by adapter `listModels` implementations: join a list of
 * provider-supplied model entries against the pricing catalog, then apply
 * the kind filter respecting the official-endpoint rule.
 */
export function joinAndFilterModels(args: {
  provider: string;
  entries: Array<{
    id: string;
    displayName?: string;
    createdAt?: string;
    ownedBy?: string;
  }>;
  filter: ListModelsFilter | undefined;
  isOfficial: boolean;
}): ProviderModel[] {
  const catalog = new Map<string, { kind: Kind; inputPerMTok: number; outputPerMTok: number }>(
    allKnownModels()
      .filter(([, rate]) => rate.kind != null)
      .map(([id, rate]) => [
        id,
        {
          kind: rate.kind as Kind,
          inputPerMTok: rate.inputPerMTok,
          outputPerMTok: rate.outputPerMTok,
        },
      ]),
  );

  const joined: ProviderModel[] = args.entries.map((e) => {
    const cat = catalog.get(e.id);
    const model: ProviderModel = {
      id: e.id,
      provider: args.provider,
      kind: cat?.kind ?? 'unknown',
      inputPerMTok: cat?.inputPerMTok ?? null,
      outputPerMTok: cat?.outputPerMTok ?? null,
    };
    if (e.displayName != null) model.displayName = e.displayName;
    if (e.createdAt != null) model.createdAt = e.createdAt;
    if (e.ownedBy != null) model.ownedBy = e.ownedBy;
    return model;
  });

  if (!args.filter?.kind) return joined;

  const allowedKinds = new Set<Kind>(
    Array.isArray(args.filter.kind) ? args.filter.kind : [args.filter.kind],
  );

  return joined.filter((m) => {
    if (m.kind === 'unknown') return !args.isOfficial;
    return allowedKinds.has(m.kind);
  });
}

export class ProviderAPIError extends Error {
  readonly providerName: string;
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly attempts: number;

  constructor(args: {
    providerName: string;
    message: string;
    retryable: boolean;
    attempts: number;
    statusCode?: number;
  }) {
    super(args.message);
    this.name = 'ProviderAPIError';
    this.providerName = args.providerName;
    this.statusCode = args.statusCode;
    this.retryable = args.retryable;
    this.attempts = args.attempts;
  }
}

export function isProviderAPIError(value: unknown): value is ProviderAPIError {
  if (value instanceof ProviderAPIError) return true;
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.name === 'ProviderAPIError' &&
    typeof candidate.message === 'string' &&
    typeof candidate.providerName === 'string' &&
    typeof candidate.retryable === 'boolean' &&
    typeof candidate.attempts === 'number'
  );
}

const retryableStatusCodes = new Set([408, 429, 500, 502, 503, 504]);
const maxProviderAttempts = 3;
const baseRetryDelayMs = 750;
const maxRetryDelayMs = 5_000;

function isRetryableStatusCode(statusCode: number): boolean {
  return retryableStatusCodes.has(statusCode);
}

function parseRetryAfterMs(retryAfterHeader: string | null): number | undefined {
  if (!retryAfterHeader) return undefined;

  const retryAfterSeconds = Number(retryAfterHeader);
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
    return retryAfterSeconds * 1000;
  }

  const retryAt = Date.parse(retryAfterHeader);
  if (Number.isNaN(retryAt)) return undefined;
  return Math.max(retryAt - Date.now(), 0);
}

function computeRetryDelayMs(attempt: number, retryAfterHeader: string | null): number {
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  if (retryAfterMs != null) {
    return Math.min(Math.max(retryAfterMs, 0), maxRetryDelayMs);
  }
  return Math.min(baseRetryDelayMs * 2 ** (attempt - 1), maxRetryDelayMs);
}

function buildOpenAIResponseFormat(request: ProviderRequest): Record<string, unknown> | undefined {
  if (request.responseFormat !== 'json') return undefined;
  if (!request.responseSchema) return { type: 'json_object' };
  return {
    type: 'json_schema',
    json_schema: {
      name: 'response',
      strict: true,
      schema: request.responseSchema,
    },
  };
}

const OPENAI_STRUCTURED_OUTPUT_TOOL_NAME = 'return_structured_response';

function shouldUseOpenAIStructuredTool(args: { request: ProviderRequest }): boolean {
  return (
    args.request.structuredOutputTransport === 'tool' &&
    args.request.responseFormat === 'json' &&
    !!args.request.responseSchema
  );
}

function buildOpenAIStructuredOutputTool(schema: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: OPENAI_STRUCTURED_OUTPUT_TOOL_NAME,
      description: 'Return the complete structured response for this request.',
      strict: true,
      parameters: schema,
    },
  };
}

function extractOpenAIMessageContent(message: {
  content: string | null;
  tool_calls?: Array<{
    type?: string;
    function?: { name?: string; arguments?: string };
  }>;
}): string {
  const structuredToolCall = message.tool_calls?.find(
    (toolCall) => toolCall.function?.name === OPENAI_STRUCTURED_OUTPUT_TOOL_NAME,
  );
  const toolArguments = structuredToolCall?.function?.arguments;
  if (typeof toolArguments === 'string' && toolArguments.length > 0) {
    return toolArguments;
  }

  return message.content ?? '';
}

function buildEmptyOpenAIStructuredContentError(args: {
  data: unknown;
  choice: {
    message: {
      content: string | null;
      refusal?: string | null;
      tool_calls?: Array<{
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: string;
  };
}): Error {
  const messageKeys = Object.keys(args.choice.message).join(',');
  const toolCallSummary =
    args.choice.message.tool_calls
      ?.map((toolCall) => {
        const name = toolCall.function?.name ?? 'unknown';
        const argumentLength = toolCall.function?.arguments?.length ?? 0;
        return `${name}:argumentsChars=${argumentLength}`;
      })
      .join('|') ?? 'none';

  return new Error(
    `OpenAI-compatible provider returned empty JSON response content ` +
      `finish_reason=${args.choice.finish_reason} messageKeys=${messageKeys || 'none'} ` +
      `hasRefusal=${args.choice.message.refusal ? 'true' : 'false'} ` +
      `toolCalls=${toolCallSummary}`,
  );
}

/** Marks usage whose raw input or output count is missing. */
function completeness(...counts: unknown[]): { incomplete?: true } {
  return counts.every((count) => typeof count === 'number' && Number.isFinite(count))
    ? {}
    : { incomplete: true };
}

function openAIUsageToTokenUsage(
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  },
  model: string,
): TokenUsage {
  return {
    inputTokens: usage.prompt_tokens,
    outputTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens,
    cachedInputTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
    ...openAICacheWriteUsage(model, usage.prompt_tokens_details?.cache_write_tokens),
    ...completeness(usage.prompt_tokens, usage.completion_tokens),
  };
}

/**
 * OpenAI reports cache writes inside input tokens. GPT-5.6 and later bill them at
 * 1.25x input, as the catalog does; earlier models have no write charge, so their
 * writes stay ordinary input.
 */
function openAICacheWriteUsage(
  model: string,
  cacheWriteTokens: number | undefined,
): Pick<TokenUsage, 'cacheWriteTokens'> {
  if (!cacheWriteTokens || !(isGpt56Family(model) || isGpt6Family(model))) return {};
  return { cacheWriteTokens };
}

function shouldUseOpenAIMaxCompletionTokens(model: string): boolean {
  const normalizedModel = model.trim().toLowerCase();
  return (
    /^(?:o\d|o\d-|o\d\.)/.test(normalizedModel) ||
    normalizedModel.startsWith('gpt-5') ||
    normalizedModel.startsWith('gpt-6')
  );
}

/**
 * `gpt-5.5+` only accept the API default temperature (1). GPT-6 accepts
 * temperature only when reasoning is explicitly disabled. Sending any other
 * value with active/default GPT-6 reasoning returns HTTP 400.
 *
 * Do not broaden this to all `gpt-5*` models — earlier lines such as
 * `gpt-5.4` / `gpt-5.4-mini` still support custom temperature. Token-limit
 * mapping (`max_completion_tokens`) remains a separate, wider check.
 */
function shouldOmitOpenAITemperature(model: string, request: ProviderRequest): boolean {
  const normalizedModel = model.trim().toLowerCase();
  if (/^gpt-5\.(?:[5-9]|\d{2,})(?:$|[-.])/.test(normalizedModel)) return true;
  if (!isGpt6Family(model)) return false;
  return normalizeProviderRequestReasoning(request)?.mode !== 'disabled';
}

function applyOpenAITokenLimit(
  body: Record<string, unknown>,
  model: string,
  maxTokens?: number,
): void {
  if (!maxTokens) return;
  if (shouldUseOpenAIMaxCompletionTokens(model)) {
    body.max_completion_tokens = maxTokens;
    return;
  }
  body.max_tokens = maxTokens;
}

function applyOpenAITemperature(
  body: Record<string, unknown>,
  model: string,
  request: ProviderRequest,
): void {
  if (shouldOmitOpenAITemperature(model, request)) return;
  body.temperature = request.temperature ?? 0.7;
}

function normalizeProviderRequestReasoning(
  request: ProviderRequest,
): AIReasoningConfig | undefined {
  return request.reasoning;
}

function unsupportedReasoning(provider: string, reasoning: AIReasoningConfig): never {
  throw new AIInvalidRequestError({
    reason: `reasoning_${reasoning.mode}_unsupported`,
    message: `AI provider "${provider}" cannot represent reasoning mode "${reasoning.mode}"`,
  });
}

/**
 * GPT-6 models accept no `minimal` effort, and GPT-6 Astra and GPT-6.1 Sol also
 * reject `none`, so disabled reasoning cannot be represented for them.
 */
function assertOpenAIReasoningSupported(model: string, reasoning: AIReasoningConfig): void {
  if (!isGpt6Family(model)) return;
  if (reasoning.mode === 'effort' && reasoning.effort === 'minimal') {
    throw new AIInvalidRequestError({
      reason: 'reasoning_effort_unsupported',
      message: `OpenAI model "${model}" does not support reasoning effort "minimal"; use "low"`,
    });
  }
  if (reasoning.mode === 'disabled' && isGpt6WithoutNoneEffort(model)) {
    throw new AIInvalidRequestError({
      reason: 'reasoning_disabled_unsupported',
      message: `OpenAI model "${model}" cannot disable reasoning; its lowest effort is "low"`,
    });
  }
}

/** Translate provider-neutral reasoning onto OpenAI's top-level `reasoning_effort`. */
function applyOpenAIReasoning(
  body: Record<string, unknown>,
  request: ProviderRequest,
  model: string,
): void {
  const reasoning = normalizeProviderRequestReasoning(request);
  if (!reasoning) {
    if (request.reasoningEffort) body.reasoning_effort = request.reasoningEffort;
    return;
  }
  if (reasoning.mode === 'budget') unsupportedReasoning('openai', reasoning);
  assertOpenAIReasoningSupported(model, reasoning);
  body.reasoning_effort = reasoning.mode === 'disabled' ? 'none' : reasoning.effort;
}

/**
 * Claude models that return HTTP 400 for any non-default `temperature`, `top_p` or
 * `top_k` on every request, thinking on or off. `disabled` is the `thinking` type sent
 * for `{ mode: 'disabled' }` (Sonnet 5.5 takes `between_tools` instead); a model
 * without it cannot turn thinking off. Opus 5, Sonnet 5.5 and Haiku 5.5 accept that
 * type only at effort `high` or below; a disabled request sends no effort, and their
 * defaults are `high` (`medium` on Haiku 5.5). Of these models only Mythos Preview
 * accepts `thinking: { type: 'enabled', budget_tokens }`.
 * Sources: https://platform.claude.com/docs/en/build-with-claude/thinking#sampling-parameters
 * and https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting
 */
const FIXED_SAMPLING_CLAUDE_MODELS: Readonly<
  Record<string, { disabled?: 'disabled' | 'between_tools'; budget?: true }>
> = {
  'fable-5-1': {},
  'mythos-5-1': {},
  'fable-5': {},
  'mythos-5': {},
  'mythos-preview': { budget: true },
  'opus-5-5': {},
  'opus-5': { disabled: 'disabled' },
  'opus-4-8': { disabled: 'disabled' },
  'opus-4-7': { disabled: 'disabled' },
  'sonnet-5-5': { disabled: 'between_tools' },
  'sonnet-5': { disabled: 'disabled' },
  'haiku-5-5': { disabled: 'disabled' },
};

/** Looks up a fixed-sampling Claude model, including dated and platform-prefixed ids. */
function fixedSamplingClaudeModel(
  model: unknown,
): (typeof FIXED_SAMPLING_CLAUDE_MODELS)[string] | undefined {
  if (typeof model !== 'string') return undefined;
  const normalizedModel = model.trim().toLowerCase();
  const id = /(?:^|[./])claude-([a-z]+-(?:\d+(?:-\d{1,2})?|preview))(?=$|[-@:])/.exec(
    normalizedModel,
  )?.[1];
  return id && Object.hasOwn(FIXED_SAMPLING_CLAUDE_MODELS, id)
    ? FIXED_SAMPLING_CLAUDE_MODELS[id]
    : undefined;
}

/** Translate provider-neutral reasoning onto Anthropic Messages API fields. */
function applyAnthropicReasoning(body: Record<string, unknown>, request: ProviderRequest): void {
  const reasoning = normalizeProviderRequestReasoning(request);
  const fixedSampling = fixedSamplingClaudeModel(body.model);
  // These models accept only the API default, so any temperature (Plumbus's 0.7
  // default or a prompt's own) is left out, as for OpenAI gpt-5.5+.
  const temperature = fixedSampling ? undefined : request.temperature;
  if (fixedSampling) {
    delete body.temperature;
    if (reasoning?.mode === 'budget' && !fixedSampling.budget) {
      throw new AIInvalidRequestError({
        reason: 'reasoning_budget_unsupported',
        message: `Anthropic model "${body.model}" does not accept a thinking budget; use an effort`,
      });
    }
    if (reasoning?.mode === 'disabled') {
      if (!fixedSampling.disabled) {
        throw new AIInvalidRequestError({
          reason: 'reasoning_disabled_unsupported',
          message: `Anthropic model "${body.model}" cannot turn thinking off; use effort "low"`,
        });
      }
      body.thinking = { type: fixedSampling.disabled };
      return;
    }
  }
  if (!reasoning) return;
  if (reasoning.mode === 'disabled') {
    body.thinking = { type: 'disabled' };
    return;
  }
  if (reasoning.mode === 'budget') {
    if (!Number.isInteger(reasoning.maxTokens) || reasoning.maxTokens < 1024) {
      throw new AIInvalidRequestError({
        reason: 'reasoning_budget_invalid',
        message: 'Anthropic reasoning budget must be an integer of at least 1024 tokens',
      });
    }
    if (request.maxTokens != null && reasoning.maxTokens >= request.maxTokens) {
      throw new AIInvalidRequestError({
        reason: 'reasoning_budget_exceeds_output_limit',
        message: 'Anthropic reasoning budget must be smaller than maxTokens',
      });
    }
    if (temperature != null && temperature !== 1) {
      throw new AIInvalidRequestError({
        reason: 'reasoning_temperature_conflict',
        message: 'Anthropic thinking requires temperature 1 or an omitted temperature',
      });
    }
    if (temperature == null) delete body.temperature;
    body.thinking = {
      type: 'enabled',
      budget_tokens: reasoning.maxTokens,
      display: 'omitted',
    };
    return;
  }
  if (reasoning.effort === 'minimal') {
    unsupportedReasoning('anthropic', reasoning);
  }
  if (temperature != null && temperature !== 1) {
    throw new AIInvalidRequestError({
      reason: 'reasoning_temperature_conflict',
      message: 'Anthropic adaptive thinking requires temperature 1 or an omitted temperature',
    });
  }
  if (temperature == null) delete body.temperature;
  body.thinking = { type: 'adaptive', display: 'omitted' };
  const outputConfig =
    body.output_config && typeof body.output_config === 'object'
      ? (body.output_config as Record<string, unknown>)
      : {};
  body.output_config = { ...outputConfig, effort: reasoning.effort };
}

function anthropicUsageToTokenUsage(usage: {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}): TokenUsage {
  return {
    inputTokens:
      usage.input_tokens +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0),
    outputTokens: usage.output_tokens,
    totalTokens:
      usage.input_tokens +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0) +
      usage.output_tokens,
    cachedInputTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    ...completeness(usage.input_tokens, usage.output_tokens),
  };
}

async function waitForRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function buildProviderErrorMessage(
  label: string,
  statusCode: number,
  body: string,
  attempts: number,
): string {
  const suffix = attempts > 1 ? ` after ${attempts} attempts` : '';
  const detail = body || 'Request failed';
  return `${label} error (${statusCode})${suffix}: ${detail}`;
}

async function executeRequestWithRetry(args: {
  providerName: string;
  errorLabel: string;
  signal?: AbortSignal;
  onRetry?: (statusCode: number | undefined) => Promise<void>;
  send: () => Promise<Response>;
}): Promise<Response> {
  for (let attempt = 1; attempt <= maxProviderAttempts; attempt++) {
    const response = await args.send();
    if (response.ok) {
      return response;
    }

    const body = await response.text();
    const retryable = isRetryableStatusCode(response.status);
    if (!retryable || attempt === maxProviderAttempts) {
      throw new ProviderAPIError({
        providerName: args.providerName,
        statusCode: response.status,
        retryable,
        attempts: attempt,
        message: buildProviderErrorMessage(args.errorLabel, response.status, body, attempt),
      });
    }

    await waitForRetry(
      computeRetryDelayMs(attempt, response.headers.get('retry-after')),
      args.signal,
    );
    await args.onRetry?.(response.status);
  }

  throw new ProviderAPIError({
    providerName: args.providerName,
    retryable: false,
    attempts: maxProviderAttempts,
    message: `${args.errorLabel} request failed`,
  });
}

// ── Provider tool-calling helpers ──

/** Portable tool-name grammar (C9). The reserved `flow__` prefix is enforced at chat bind time, not here. */
const CALLER_TOOL_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

/** Validate caller-supplied tool definitions: portable name grammar + uniqueness. */
function validateCallerTools(tools: AITool[]): void {
  const seen = new Set<string>();
  for (const tool of tools) {
    if (!CALLER_TOOL_NAME_PATTERN.test(tool.name)) {
      throw new AIInvalidRequestError({
        reason: 'tool_name_invalid',
        message: `Tool name "${tool.name}" does not match ^[A-Za-z][A-Za-z0-9_-]{0,63}$`,
      });
    }
    if (seen.has(tool.name)) {
      throw new AIInvalidRequestError({
        reason: 'duplicate_tool_name',
        message: `Duplicate tool name "${tool.name}"`,
      });
    }
    seen.add(tool.name);
  }
}

/** Normalize a provider-specific finish/stop reason into the framework's vocabulary. */
export function normalizeFinishReason(
  raw: string | undefined,
): 'stop' | 'length' | 'refusal' | 'tool_calls' | 'other' {
  switch (raw) {
    case 'stop':
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'length':
    case 'max_tokens':
      return 'length';
    case 'tool_calls':
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
    case 'content_filter':
      return 'refusal';
    default:
      return 'other';
  }
}

/** Guard used by both adapters: caller tools cannot coexist with the tool-transport structured output (§6.6). */
function assertNoStructuredOutputToolConflict(request: ProviderRequest): void {
  if (request.structuredOutputTransport === 'tool') {
    throw new AIInvalidRequestError({
      reason: 'caller_tools_conflict_with_structured_output_tool',
      message: "Caller tools cannot be combined with structuredOutputTransport: 'tool'.",
    });
  }
}

/** Map framework ChatMessage[] to OpenAI chat-completions messages. */
function toOpenAIMessages(request: ProviderRequest): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  if (request.system) messages.push({ role: 'system', content: request.system });
  if (request.messages && request.messages.length > 0) {
    for (const msg of request.messages) {
      if (msg.role === 'tool') {
        messages.push({ role: 'tool', tool_call_id: msg.toolCallId, content: msg.content });
      } else if (msg.role === 'assistant') {
        const entry: Record<string, unknown> = {
          role: 'assistant',
          content: msg.content.length > 0 ? msg.content : null,
        };
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          entry.tool_calls = msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments:
                tc.argumentsStatus === 'parsed'
                  ? JSON.stringify(tc.arguments ?? {})
                  : tc.rawArguments,
            },
          }));
        }
        messages.push(entry);
      } else {
        messages.push({ role: 'user', content: msg.content });
      }
    }
  } else {
    messages.push({ role: 'user', content: request.prompt });
  }
  return messages;
}

/** Map AIToolChoice to the OpenAI `tool_choice` wire value. */
function buildOpenAIToolChoice(toolChoice: AIToolChoice | undefined): unknown {
  if (toolChoice === undefined) return undefined;
  if (toolChoice === 'auto' || toolChoice === 'none') return toolChoice;
  return { type: 'function', function: { name: toolChoice.function.name } };
}

/** Parse OpenAI tool_calls into framework AIToolCall records (§6.4). */
function parseOpenAIToolCalls(
  toolCalls:
    | Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }>
    | undefined,
): AIToolCall[] {
  if (!toolCalls) return [];
  const result: AIToolCall[] = [];
  for (const tc of toolCalls) {
    const name = tc.function?.name;
    if (!name) continue;
    const id = tc.id ?? crypto.randomUUID();
    const rawArguments = tc.function?.arguments ?? '';
    try {
      const parsed = rawArguments.trim().length === 0 ? {} : JSON.parse(rawArguments);
      result.push({ id, name, argumentsStatus: 'parsed', arguments: parsed });
    } catch (err) {
      result.push({
        id,
        name,
        argumentsStatus: 'invalid',
        rawArguments: rawArguments.slice(0, 4096),
        parseError: (err instanceof Error ? err.message : String(err)).slice(0, 512),
      });
    }
  }
  return result;
}

const OPENAI_RESPONSES_PROVIDER_STATE = 'openai-responses';

interface OpenAIResponsesOutputItem {
  id?: string;
  type?: string;
  role?: string;
  status?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{
    type?: string;
    text?: string;
    refusal?: string;
  }>;
  [key: string]: unknown;
}

interface OpenAIResponsesData {
  status?: string;
  model?: string;
  output?: OpenAIResponsesOutputItem[];
  output_text?: string;
  incomplete_details?: { reason?: string } | null;
  error?: { code?: string; message?: string } | null;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    total_tokens?: number;
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  };
}

function hasOpenAIResponsesContinuation(request: ProviderRequest): boolean {
  return (
    request.messages?.some(
      (message) =>
        message.role === 'assistant' &&
        message.providerState?.provider === OPENAI_RESPONSES_PROVIDER_STATE,
    ) === true
  );
}

function isGpt56Family(model: string): boolean {
  return /^gpt-5\.6(?:$|[-.])/.test(model.trim().toLowerCase());
}

function isGpt6Family(model: string): boolean {
  return /^gpt-6(?:$|[-.])/.test(model.trim().toLowerCase());
}

/** GPT-6 Astra, GPT-6.1 Sol and GPT-6.2 Astra/Sol: lowest reasoning effort is `low`, not `none`. */
function isGpt6WithoutNoneEffort(model: string): boolean {
  return /^gpt-6(?:-astra|\.1-sol|\.2-(?:astra|sol))(?:$|-)/.test(model.trim().toLowerCase());
}

/**
 * From GPT-6.2, the Responses API appends top-level `instructions` after `input`,
 * so a system prompt sent there would follow the conversation and miss the
 * prompt-cache prefix. These models receive it as the first `developer` input item.
 */
function placesOpenAIInstructionsAfterInput(model: string): boolean {
  const match = /^gpt-(\d+)(?:\.(\d+))?(?:$|-)/.exec(model.trim().toLowerCase());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2] ?? 0);
  return major > 6 || (major === 6 && minor >= 2);
}

/**
 * Chat Completions cannot combine function tools with active reasoning on
 * GPT-5.6 or GPT-6. Keep every compatible request on the existing transport,
 * but use Responses for explicit reasoning effort, these families' default
 * reasoning, and continuation rounds that already carry Responses output state.
 */
function shouldUseOpenAIResponses(request: ProviderRequest, model: string): boolean {
  if (hasOpenAIResponsesContinuation(request)) return true;
  if (!request.tools || request.tools.length === 0) return false;

  const reasoning = normalizeProviderRequestReasoning(request);
  if (reasoning?.mode === 'disabled') return false;
  if (reasoning?.mode === 'effort' || request.reasoningEffort !== undefined) return true;
  return reasoning === undefined && (isGpt56Family(model) || isGpt6Family(model));
}

function toOpenAIResponsesInput(request: ProviderRequest): Record<string, unknown>[] {
  if (!request.messages || request.messages.length === 0) {
    return [{ role: 'user', content: request.prompt }];
  }

  const input: Record<string, unknown>[] = [];
  for (const message of request.messages) {
    if (message.role === 'user') {
      input.push({ role: 'user', content: message.content });
      continue;
    }
    if (message.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: message.toolCallId,
        output: message.content,
      });
      continue;
    }
    if (
      message.providerState?.provider === OPENAI_RESPONSES_PROVIDER_STATE &&
      Array.isArray(message.providerState.content)
    ) {
      input.push(...(message.providerState.content as Record<string, unknown>[]));
      continue;
    }
    if (message.content.length > 0) {
      input.push({ role: 'assistant', content: message.content });
    }
    for (const toolCall of message.toolCalls ?? []) {
      input.push({
        type: 'function_call',
        call_id: toolCall.id,
        name: toolCall.name,
        arguments:
          toolCall.argumentsStatus === 'parsed'
            ? JSON.stringify(toolCall.arguments ?? {})
            : toolCall.rawArguments,
      });
    }
  }
  return input;
}

function buildOpenAIResponsesToolChoice(toolChoice: AIToolChoice | undefined): unknown {
  if (toolChoice === undefined) return undefined;
  if (toolChoice === 'auto' || toolChoice === 'none') return toolChoice;
  return { type: 'function', name: toolChoice.function.name };
}

function applyOpenAIResponsesReasoning(
  body: Record<string, unknown>,
  request: ProviderRequest,
  model: string,
): void {
  const reasoning = normalizeProviderRequestReasoning(request);
  if (!reasoning) {
    if (request.reasoningEffort) body.reasoning = { effort: request.reasoningEffort };
    return;
  }
  if (reasoning.mode === 'budget') unsupportedReasoning('openai', reasoning);
  assertOpenAIReasoningSupported(model, reasoning);
  body.reasoning = { effort: reasoning.mode === 'disabled' ? 'none' : reasoning.effort };
}

function openAIResponsesUsageToTokenUsage(
  usage: OpenAIResponsesData['usage'],
  model: string,
): TokenUsage {
  const inputTokens = usage?.input_tokens ?? 0;
  const outputTokens = usage?.output_tokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: usage?.total_tokens ?? inputTokens + outputTokens,
    cachedInputTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
    ...openAICacheWriteUsage(model, usage?.input_tokens_details?.cache_write_tokens),
    ...completeness(usage?.input_tokens, usage?.output_tokens),
  };
}

function extractOpenAIResponsesContent(output: OpenAIResponsesOutputItem[]): {
  content: string;
  refusalText?: string;
} {
  const text: string[] = [];
  let refusalText: string | undefined;
  for (const item of output) {
    if (item.type !== 'message') continue;
    for (const block of item.content ?? []) {
      if (block.type === 'output_text' && typeof block.text === 'string') {
        text.push(block.text);
      } else if (block.type === 'refusal' && typeof block.refusal === 'string') {
        refusalText = block.refusal;
      }
    }
  }
  return { content: text.join(''), ...(refusalText ? { refusalText } : {}) };
}

function parseOpenAIResponsesToolCalls(output: OpenAIResponsesOutputItem[]): AIToolCall[] {
  return parseOpenAIToolCalls(
    output
      .filter((item) => item.type === 'function_call')
      .map((item) => ({
        id: item.call_id ?? item.id,
        type: 'function',
        function: { name: item.name, arguments: item.arguments },
      })),
  );
}

async function completeOpenAIResponses(args: {
  request: ProviderRequest;
  model: string;
  baseUrl: string;
  apiKey: string;
  defaultTimeout: number;
}): Promise<ProviderResponse> {
  const { request, model } = args;
  if (request.tools && request.tools.length > 0) {
    assertNoStructuredOutputToolConflict(request);
    validateCallerTools(request.tools);
  }

  const input = toOpenAIResponsesInput(request);
  const systemAsInput = Boolean(request.system) && placesOpenAIInstructionsAfterInput(model);
  const body: Record<string, unknown> = {
    model,
    input: systemAsInput ? [{ role: 'developer', content: request.system }, ...input] : input,
    store: false,
    include: ['reasoning.encrypted_content'],
  };
  if (request.system && !systemAsInput) body.instructions = request.system;
  applyOpenAITemperature(body, model, request);
  applyOpenAIResponsesReasoning(body, request, model);
  if (request.maxTokens) body.max_output_tokens = request.maxTokens;
  if (request.responseFormat === 'json') {
    body.text = {
      format: request.responseSchema
        ? { type: 'json_schema', name: 'response', strict: true, schema: request.responseSchema }
        : { type: 'json_object' },
    };
  }
  if (request.tools && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
    const toolChoice = buildOpenAIResponsesToolChoice(request.toolChoice);
    if (toolChoice !== undefined) body.tool_choice = toolChoice;
    if (request.toolExecution?.parallelToolCalls === false) body.parallel_tool_calls = false;
  }

  const response = await executeRequestWithRetry({
    providerName: 'openai',
    errorLabel: 'OpenAI Responses API',
    signal: request.signal,
    onRetry: request.onRetry,
    send: () =>
      fetch(`${args.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${args.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: combineRequestSignals(request.signal, request.timeout ?? args.defaultTimeout),
      }),
  });
  const data = (await response.json()) as OpenAIResponsesData;
  const usage = openAIResponsesUsageToTokenUsage(data.usage, model);
  const output = data.output ?? [];
  const extracted = extractOpenAIResponsesContent(output);
  const content = extracted.content || data.output_text || '';
  const responseModel = data.model?.trim() || model;

  if (data.status === 'failed' || data.error) {
    throw new ProviderAPIError({
      providerName: 'openai',
      retryable: false,
      attempts: 1,
      message: `OpenAI Responses API failed: ${data.error?.message ?? data.error?.code ?? 'unknown error'}`,
    });
  }
  if (extracted.refusalText) {
    throw new AIRefusalError({
      provider: 'openai',
      model: responseModel,
      refusalText: extracted.refusalText,
      usage,
    });
  }

  const toolCalls = parseOpenAIResponsesToolCalls(output);
  if (toolCalls.length > 0) {
    return {
      content,
      model: responseModel,
      usage,
      finishReason: 'tool_calls',
      toolCalls,
      providerState: { provider: OPENAI_RESPONSES_PROVIDER_STATE, content: output },
    };
  }

  const finishReason =
    data.status === 'incomplete' && data.incomplete_details?.reason === 'max_output_tokens'
      ? 'length'
      : data.status === 'completed'
        ? 'stop'
        : 'other';
  return { content, model: responseModel, usage, finishReason };
}

/** Map framework ChatMessage[] to Anthropic messages (tool_use / tool_result blocks). */
function toAnthropicMessages(request: ProviderRequest): Record<string, unknown>[] {
  if (!request.messages || request.messages.length === 0) {
    return [{ role: 'user', content: request.prompt }];
  }
  const out: Record<string, unknown>[] = [];
  for (const msg of request.messages) {
    if (msg.role === 'tool') {
      const block = { type: 'tool_result', tool_use_id: msg.toolCallId, content: msg.content };
      const last = out[out.length - 1];
      if (last && last.role === 'user' && Array.isArray(last.content)) {
        (last.content as unknown[]).push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
    } else if (msg.role === 'assistant') {
      if (msg.providerState?.provider === 'anthropic' && Array.isArray(msg.providerState.content)) {
        out.push({ role: 'assistant', content: msg.providerState.content });
        continue;
      }
      const blocks: Record<string, unknown>[] = [];
      if (msg.content.length > 0) blocks.push({ type: 'text', text: msg.content });
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.argumentsStatus === 'parsed' ? (tc.arguments ?? {}) : {},
          });
        }
      }
      out.push({ role: 'assistant', content: blocks.length > 0 ? blocks : msg.content });
    } else {
      out.push({ role: 'user', content: msg.content });
    }
  }
  return out;
}

/** Map AIToolChoice + execution options to the Anthropic `tool_choice` wire value. */
function buildAnthropicToolChoice(
  toolChoice: AIToolChoice | undefined,
  toolExecution: AIToolExecutionOptions | undefined,
): Record<string, unknown> | undefined {
  const disableParallel = toolExecution?.parallelToolCalls === false;
  if (toolChoice === undefined && !disableParallel) return undefined;
  let base: Record<string, unknown>;
  if (toolChoice === undefined || toolChoice === 'auto') base = { type: 'auto' };
  else if (toolChoice === 'none') base = { type: 'none' };
  else base = { type: 'tool', name: toolChoice.function.name };
  if (disableParallel && base.type !== 'none') base.disable_parallel_tool_use = true;
  return base;
}

/** Parse Anthropic tool_use content blocks into framework AIToolCall records. */
function parseAnthropicToolUse(
  content: Array<{ type: string; id?: string; name?: string; input?: unknown }>,
): AIToolCall[] {
  return content
    .filter((c) => c.type === 'tool_use')
    .map((c) => ({
      id: c.id ?? crypto.randomUUID(),
      name: c.name ?? '',
      argumentsStatus: 'parsed' as const,
      arguments: c.input ?? {},
    }));
}

// ── OpenAI Adapter ──
export interface OpenAIAdapterConfig {
  apiKey: string;
  model?: string;
  embeddingModel?: string;
  baseUrl?: string;
  /** Request timeout in milliseconds (default: 120_000) */
  requestTimeout?: number;
}

export function createOpenAIAdapter(config: OpenAIAdapterConfig): AIProviderAdapter {
  const defaultModel = config.model?.trim() || 'gpt-4o';
  const defaultEmbeddingModel = config.embeddingModel?.trim() || 'text-embedding-3-small';
  const baseUrl = config.baseUrl ?? 'https://api.openai.com/v1';
  const defaultTimeout = config.requestTimeout ?? 120_000;

  return {
    name: 'openai',
    reportsRetries: true,
    defaultModel,
    defaultEmbeddingModel,
    capabilities: {
      tools: true,
      streamingTools: false,
      parallelToolCalls: true,
      parallelToolCallControl: true,
      namedToolChoice: true,
      reasoning: {
        modes: ['disabled', 'effort'],
        efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      },
    },

    async complete(request: ProviderRequest): Promise<ProviderResponse> {
      const model = request.model?.trim() || defaultModel;
      if (shouldUseOpenAIResponses(request, model)) {
        return completeOpenAIResponses({
          request,
          model,
          baseUrl,
          apiKey: config.apiKey,
          defaultTimeout,
        });
      }
      const messages = toOpenAIMessages(request);

      const body: Record<string, unknown> = {
        model,
        messages,
      };
      applyOpenAITemperature(body, model, request);
      applyOpenAIReasoning(body, request, model);
      applyOpenAITokenLimit(body, model, request.maxTokens);
      if (request.tools && request.tools.length > 0) {
        assertNoStructuredOutputToolConflict(request);
        validateCallerTools(request.tools);
        const responseFormat = buildOpenAIResponseFormat(request);
        if (responseFormat) body.response_format = responseFormat;
        body.tools = request.tools.map((t) => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        }));
        const callerToolChoice = buildOpenAIToolChoice(request.toolChoice);
        if (callerToolChoice !== undefined) body.tool_choice = callerToolChoice;
        if (request.toolExecution?.parallelToolCalls === false) {
          body.parallel_tool_calls = false;
        }
      } else {
        const structuredToolSchema = shouldUseOpenAIStructuredTool({ request })
          ? request.responseSchema
          : undefined;
        if (structuredToolSchema) {
          body.tools = [buildOpenAIStructuredOutputTool(structuredToolSchema)];
          body.tool_choice = {
            type: 'function',
            function: { name: OPENAI_STRUCTURED_OUTPUT_TOOL_NAME },
          };
        } else {
          const responseFormat = buildOpenAIResponseFormat(request);
          if (responseFormat) {
            body.response_format = responseFormat;
          }
        }
      }
      if (typeof request.seed === 'number') {
        body.seed = request.seed;
      }

      const resp = await executeRequestWithRetry({
        providerName: 'openai',
        errorLabel: 'OpenAI API',
        signal: request.signal,
        onRetry: request.onRetry,
        send: () =>
          fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${config.apiKey}`,
            },
            body: JSON.stringify(body),
            signal: combineRequestSignals(request.signal, request.timeout ?? defaultTimeout),
          }),
      });

      const data = (await resp.json()) as {
        choices: Array<{
          message: {
            content: string | null;
            refusal?: string | null;
            tool_calls?: Array<{
              id?: string;
              type?: string;
              function?: { name?: string; arguments?: string };
            }>;
          };
          finish_reason: string;
        }>;
        model: string;
        usage: {
          prompt_tokens: number;
          completion_tokens: number;
          total_tokens: number;
          prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
        };
      };

      const choice = data.choices[0];
      if (!choice) throw new Error('OpenAI returned no choices');
      const usage = openAIUsageToTokenUsage(data.usage, model);
      const responseModel = data.model?.trim() || model;
      const content = extractOpenAIMessageContent(choice.message);
      if (choice.message.refusal) {
        throw new AIRefusalError({
          provider: 'openai',
          model: responseModel,
          refusalText: choice.message.refusal,
          usage,
        });
      }
      if (request.tools && request.tools.length > 0 && choice.finish_reason === 'tool_calls') {
        return {
          content,
          model: responseModel,
          usage,
          finishReason: 'tool_calls',
          toolCalls: parseOpenAIToolCalls(choice.message.tool_calls),
        };
      }
      // Only treat `finish_reason === 'length'` as a hard failure when the
      // caller asked for structured JSON output. For free-text generation,
      // a `length` finish is a partial-success: return what we have rather
      // than discarding tokens the caller already paid for.
      if (
        choice.finish_reason === 'length' &&
        (request.responseFormat === 'json' || !!request.responseSchema)
      ) {
        throw new AIIncompleteOutputError({
          provider: 'openai',
          model: responseModel,
          partialText: content,
          usage,
          finishReason: choice.finish_reason,
        });
      }
      if (request.responseFormat === 'json' && content.trim().length === 0) {
        throw buildEmptyOpenAIStructuredContentError({ data, choice });
      }
      return {
        content,
        model: responseModel,
        usage,
        finishReason: choice.finish_reason,
      };
    },

    async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
      const model = request.model?.trim() || defaultModel;
      const messages: Array<{ role: string; content: string }> = [];
      if (request.system) {
        messages.push({ role: 'system', content: request.system });
      }
      // Multi-turn path: when `messages` is supplied, append them verbatim.
      // Single-turn path (legacy): single user message from `prompt`.
      if (request.messages && request.messages.length > 0) {
        for (const msg of request.messages) {
          messages.push({ role: msg.role, content: msg.content });
        }
      } else {
        messages.push({ role: 'user', content: request.prompt });
      }

      const body: Record<string, unknown> = {
        model,
        messages,
        stream: true,
        stream_options: { include_usage: true },
      };
      applyOpenAITemperature(body, model, request);
      applyOpenAIReasoning(body, request, model);
      applyOpenAITokenLimit(body, model, request.maxTokens);
      const responseFormat = buildOpenAIResponseFormat(request);
      if (responseFormat) {
        body.response_format = responseFormat;
      }
      if (typeof request.seed === 'number') {
        body.seed = request.seed;
      }

      let resp: Response;
      try {
        resp = await executeRequestWithRetry({
          providerName: 'openai',
          errorLabel: 'OpenAI API',
          signal: request.signal,
          onRetry: request.onRetry,
          send: () =>
            fetch(`${baseUrl}/chat/completions`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${config.apiKey}`,
              },
              body: JSON.stringify(body),
              signal: combineRequestSignals(request.signal, request.timeout ?? defaultTimeout),
            }),
        });
      } catch (error) {
        yield {
          type: 'error',
          error: error instanceof Error ? error.message : String(error),
          cause: error,
        };
        return;
      }

      yield* parseSSEStream(resp, (eventType, data) => parseOpenAISSEChunk(eventType, data, model));
    },

    async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
      const body = {
        model: request.model?.trim() || defaultEmbeddingModel,
        input: request.texts,
      };

      const resp = await executeRequestWithRetry({
        providerName: 'openai',
        errorLabel: 'OpenAI Embedding API',
        signal: request.signal,
        onRetry: request.onRetry,
        send: () =>
          fetch(`${baseUrl}/embeddings`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${config.apiKey}`,
            },
            body: JSON.stringify(body),
            signal: combineRequestSignals(request.signal, defaultTimeout),
          }),
      });

      const data = (await resp.json()) as {
        data: Array<{ embedding: number[] }>;
        model: string;
        usage: { total_tokens: number };
      };

      const totalTokens = data.usage.total_tokens;
      const responseModel = data.model?.trim() || body.model;
      return {
        embeddings: data.data.map((d) => d.embedding),
        model: responseModel,
        usage: { totalTokens },
        cost: calculateModelCost(totalTokens, 0, responseModel),
      };
    },

    async listModels(filter?: ListModelsFilter): Promise<ProviderModel[]> {
      const isOfficial = baseUrl === 'https://api.openai.com/v1';
      try {
        const resp = await fetch(`${baseUrl}/models`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${config.apiKey}` },
          signal: AbortSignal.timeout(defaultTimeout),
        });
        if (!resp.ok) {
          await resp.body?.cancel?.().catch(() => {});
          console.warn(
            `[plumbus] OpenAI listModels: ${baseUrl}/models returned ${resp.status} ${resp.statusText}; returning empty list`,
          );
          return [];
        }
        const data = (await resp.json()) as {
          data?: Array<{ id: string; created?: number; owned_by?: string }>;
        };
        if (!Array.isArray(data.data)) {
          console.warn(
            `[plumbus] OpenAI listModels: ${baseUrl}/models returned unexpected response shape; returning empty list`,
          );
          return [];
        }
        const entries = data.data.map((m) => {
          const e: { id: string; createdAt?: string; ownedBy?: string } = { id: m.id };
          if (typeof m.created === 'number') {
            e.createdAt = new Date(m.created * 1000).toISOString();
          }
          if (typeof m.owned_by === 'string') {
            e.ownedBy = m.owned_by;
          }
          return e;
        });
        return joinAndFilterModels({ provider: 'openai', entries, filter, isOfficial });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[plumbus] OpenAI listModels: ${baseUrl}/models failed (${msg}); returning empty list`,
        );
        return [];
      }
    },
  };
}

// ── Anthropic Adapter ──
export interface AnthropicAdapterConfig {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  /** Request timeout in milliseconds (default: 120_000) */
  requestTimeout?: number;
}

export function createAnthropicAdapter(config: AnthropicAdapterConfig): AIProviderAdapter {
  const defaultModel = config.model?.trim() || 'claude-sonnet-4-20250514';
  const baseUrl = config.baseUrl ?? 'https://api.anthropic.com/v1';
  const defaultTimeout = config.requestTimeout ?? 120_000;

  return {
    name: 'anthropic',
    reportsRetries: true,
    defaultModel,
    capabilities: {
      tools: true,
      streamingTools: false,
      parallelToolCalls: true,
      parallelToolCallControl: true,
      namedToolChoice: true,
      reasoning: {
        modes: ['disabled', 'effort', 'budget'],
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
    },

    async complete(request: ProviderRequest): Promise<ProviderResponse> {
      const messages = toAnthropicMessages(request);
      const body: Record<string, unknown> = {
        model: request.model?.trim() || defaultModel,
        messages,
        max_tokens: request.maxTokens ?? 4096,
        temperature: request.temperature ?? 0.7,
      };
      if (request.system) body.system = request.system;
      if (request.responseFormat === 'json' && request.responseSchema) {
        body.output_config = {
          format: {
            type: 'json_schema',
            schema: request.responseSchema,
          },
        };
      }
      applyAnthropicReasoning(body, request);
      if (request.tools && request.tools.length > 0) {
        assertNoStructuredOutputToolConflict(request);
        validateCallerTools(request.tools);
        body.tools = request.tools.map((t) => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters,
        }));
        const callerToolChoice = buildAnthropicToolChoice(
          request.toolChoice,
          request.toolExecution,
        );
        if (callerToolChoice !== undefined) body.tool_choice = callerToolChoice;
      }
      const promptCache = resolvePromptCache(request.cache);
      if (promptCache) applyAnthropicPromptCache(body, promptCache);

      const resp = await executeRequestWithRetry({
        providerName: 'anthropic',
        errorLabel: 'Anthropic API',
        signal: request.signal,
        onRetry: request.onRetry,
        send: () =>
          fetch(`${baseUrl}/messages`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': config.apiKey,
              'anthropic-version': '2023-06-01',
            },
            body: JSON.stringify(body),
            signal: combineRequestSignals(request.signal, request.timeout ?? defaultTimeout),
          }),
      });

      const data = (await resp.json()) as {
        content: Array<{
          type: string;
          text?: string;
          id?: string;
          name?: string;
          input?: unknown;
        }>;
        model: string;
        usage: {
          input_tokens: number;
          output_tokens: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
        stop_reason: string;
      };

      const usage = anthropicUsageToTokenUsage(data.usage);
      const responseModel = data.model?.trim() || request.model?.trim() || defaultModel;
      const text = data.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text ?? '')
        .join('');

      if (data.stop_reason === 'refusal') {
        throw new AIRefusalError({
          provider: 'anthropic',
          model: responseModel,
          refusalText: text || 'Request refused by Anthropic',
          usage,
        });
      }
      if (request.tools && request.tools.length > 0 && data.stop_reason === 'tool_use') {
        const response: ProviderResponse = {
          content: text,
          model: responseModel,
          usage,
          finishReason: 'tool_use',
          toolCalls: parseAnthropicToolUse(data.content),
        };
        if (
          data.content.some(
            (block) => block.type === 'thinking' || block.type === 'redacted_thinking',
          )
        ) {
          response.providerState = { provider: 'anthropic', content: data.content };
        }
        return response;
      }
      // Mirror the OpenAI adapter: only throw on max_tokens when the caller
      // requested structured JSON output. Free-text completions should return
      // the partial content.
      if (
        data.stop_reason === 'max_tokens' &&
        (request.responseFormat === 'json' || !!request.responseSchema)
      ) {
        throw new AIIncompleteOutputError({
          provider: 'anthropic',
          model: responseModel,
          partialText: text,
          usage,
          finishReason: data.stop_reason,
        });
      }

      return {
        content: text,
        model: responseModel,
        usage,
        finishReason: data.stop_reason,
      };
    },

    async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
      const messages = toAnthropicMessages(request);
      const body: Record<string, unknown> = {
        model: request.model?.trim() || defaultModel,
        messages,
        max_tokens: request.maxTokens ?? 4096,
        temperature: request.temperature ?? 0.7,
        stream: true,
      };
      if (request.system) body.system = request.system;
      if (request.responseFormat === 'json' && request.responseSchema) {
        body.output_config = {
          format: {
            type: 'json_schema',
            schema: request.responseSchema,
          },
        };
      }
      applyAnthropicReasoning(body, request);
      const promptCache = resolvePromptCache(request.cache);
      if (promptCache) applyAnthropicPromptCache(body, promptCache);

      let resp: Response;
      try {
        resp = await executeRequestWithRetry({
          providerName: 'anthropic',
          errorLabel: 'Anthropic API',
          signal: request.signal,
          onRetry: request.onRetry,
          send: () =>
            fetch(`${baseUrl}/messages`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-api-key': config.apiKey,
                'anthropic-version': '2023-06-01',
              },
              body: JSON.stringify(body),
              signal: combineRequestSignals(request.signal, request.timeout ?? defaultTimeout),
            }),
        });
      } catch (error) {
        yield {
          type: 'error',
          error: error instanceof Error ? error.message : String(error),
          cause: error,
        };
        return;
      }

      let initialUsage: TokenUsage | undefined;
      for await (const event of parseSSEStream(resp, parseAnthropicSSEChunk)) {
        if (event.type === 'usage' && event.usage) {
          initialUsage = event.usage;
          // Counted when the response began.
          event.usage = { ...event.usage, incomplete: true };
        }
        if (event.type === 'done' && event.usage) {
          event.usage = initialUsage
            ? {
                ...initialUsage,
                outputTokens: event.usage.outputTokens,
                totalTokens: initialUsage.inputTokens + event.usage.outputTokens,
              }
            : { ...event.usage, incomplete: true };
        }
        yield event;
      }
    },

    async embed(): Promise<EmbeddingResponse> {
      // Anthropic doesn't have a public embedding API
      // Users should pair with an embedding-capable provider for RAG
      throw new Error(
        'Anthropic does not provide an embedding API. Use an OpenAI-compatible provider for embeddings.',
      );
    },

    async listModels(filter?: ListModelsFilter): Promise<ProviderModel[]> {
      const isOfficial = baseUrl === 'https://api.anthropic.com/v1';
      const entries: Array<{ id: string; displayName?: string; createdAt?: string }> = [];
      let afterId: string | undefined;
      try {
        // Anthropic /models is paginated via `has_more` / `last_id` + `after_id` query param.
        // Cap iterations defensively so a misbehaving API doesn't loop forever.
        for (let page = 0; page < 20; page++) {
          const url = new URL(`${baseUrl}/models`);
          url.searchParams.set('limit', '100');
          if (afterId) url.searchParams.set('after_id', afterId);
          const resp = await fetch(url, {
            method: 'GET',
            headers: {
              'x-api-key': config.apiKey,
              'anthropic-version': '2023-06-01',
            },
            signal: AbortSignal.timeout(defaultTimeout),
          });
          if (!resp.ok) {
            await resp.body?.cancel?.().catch(() => {});
            console.warn(
              `[plumbus] Anthropic listModels: ${url} returned ${resp.status} ${resp.statusText}; returning ${entries.length === 0 ? 'empty' : 'partial'} list`,
            );
            if (entries.length === 0) return [];
            break;
          }
          const data = (await resp.json()) as {
            data?: Array<{ id: string; display_name?: string; created_at?: string }>;
            has_more?: boolean;
            last_id?: string | null;
          };
          if (!Array.isArray(data.data)) {
            console.warn(
              `[plumbus] Anthropic listModels: ${url} returned unexpected response shape; returning ${entries.length === 0 ? 'empty' : 'partial'} list`,
            );
            if (entries.length === 0) return [];
            break;
          }
          for (const m of data.data) {
            const e: { id: string; displayName?: string; createdAt?: string } = { id: m.id };
            if (typeof m.display_name === 'string') e.displayName = m.display_name;
            if (typeof m.created_at === 'string') e.createdAt = m.created_at;
            entries.push(e);
          }
          if (!data.has_more || !data.last_id) break;
          afterId = data.last_id;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[plumbus] Anthropic listModels: ${baseUrl}/models failed (${msg}); returning ${entries.length === 0 ? 'empty' : 'partial'} list`,
        );
        if (entries.length === 0) return [];
      }
      return joinAndFilterModels({ provider: 'anthropic', entries, filter, isOfficial });
    },
  };
}

// ── Shared SSE Stream Parser ──

type SSEChunkParser = (
  eventType: string,
  data: string,
) => ProviderStreamEvent | ProviderStreamEvent[] | null;

async function* parseSSEStream(
  resp: Response,
  parseChunk: SSEChunkParser,
): AsyncIterable<ProviderStreamEvent> {
  if (!resp.body) {
    yield { type: 'error', error: 'No response body for streaming' };
    return;
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  const pendingParts: string[] = [];
  let currentEvent = '';
  let reachedEof = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }

      const text = decoder.decode(value, { stream: true });
      if (text.length === 0) continue;

      let start = 0;
      let nl = text.indexOf('\n', start);
      if (nl === -1) {
        pendingParts.push(text);
        continue;
      }

      while (nl !== -1) {
        let line: string;
        if (pendingParts.length > 0) {
          if (nl > start) {
            pendingParts.push(text.slice(start, nl));
          }
          line = pendingParts.join('');
          pendingParts.length = 0;
        } else {
          line = text.slice(start, nl);
        }

        if (!line.trim()) {
          currentEvent = '';
        } else if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          const data = line.slice(5).trim();
          if (data === '[DONE]') {
            yield { type: 'done' };
            return;
          }

          const event = parseChunk(currentEvent, data);
          if (event) {
            if (Array.isArray(event)) {
              for (const part of event) {
                yield part;
                if (part.type === 'error') return;
              }
            } else {
              yield event;
              if (event.type === 'error') return;
            }
          }
        }

        start = nl + 1;
        nl = text.indexOf('\n', start);
      }

      if (start < text.length) {
        pendingParts.push(text.slice(start));
      }
    }
  } finally {
    if (!reachedEof) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

const streamError = z.union([z.string(), z.object({ message: z.string() })]);

function providerStreamError(error: unknown, fallback: string): ProviderStreamEvent {
  const parsed = streamError.safeParse(error);
  const message = parsed.success
    ? typeof parsed.data === 'string'
      ? parsed.data
      : parsed.data.message
    : undefined;
  return { type: 'error', error: message || fallback };
}

function parseOpenAISSEChunk(
  eventType: string,
  data: string,
  model: string,
): ProviderStreamEvent | ProviderStreamEvent[] | null {
  try {
    const parsed = JSON.parse(data) as {
      error?: unknown;
      choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
      usage?: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
        prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
      };
    };

    if (parsed.error != null || eventType === 'error') {
      return providerStreamError(parsed.error ?? parsed, 'OpenAI stream error');
    }

    const choice = parsed.choices?.[0];
    const events: ProviderStreamEvent[] = [];
    // Bedrock Mantle (and some gateways) put the last text delta on the same
    // chunk as finish_reason. Emit content first so callers still see deltas.
    if (choice?.delta?.content) {
      events.push({ type: 'content_delta', delta: choice.delta.content });
    }
    if (choice?.finish_reason) {
      events.push({ type: 'done', finishReason: choice.finish_reason });
    }
    // Gateways may combine usage with the final choice or send it afterwards.
    if (parsed.usage) {
      events.push({ type: 'usage', usage: openAIUsageToTokenUsage(parsed.usage, model) });
    }

    if (events.length === 0) return null;
    if (events.length === 1) return events[0] ?? null;
    return events;
  } catch {
    return null;
  }
}

function parseAnthropicSSEChunk(eventType: string, data: string): ProviderStreamEvent | null {
  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;

    if (eventType === 'error' || parsed.type === 'error') {
      return providerStreamError(parsed.error ?? parsed, 'Anthropic stream error');
    }
    switch (eventType) {
      case 'content_block_delta': {
        const delta = parsed.delta as { type?: string; text?: string } | undefined;
        if (delta?.type === 'text_delta' && delta.text) {
          return { type: 'content_delta', delta: delta.text };
        }
        return null;
      }
      case 'message_delta': {
        const delta = parsed.delta as { stop_reason?: string } | undefined;
        const usage = parsed.usage as { output_tokens?: number } | undefined;
        return {
          type: 'done',
          finishReason: delta?.stop_reason ?? 'end_turn',
          usage:
            usage?.output_tokens != null
              ? {
                  inputTokens: 0,
                  outputTokens: usage.output_tokens,
                  totalTokens: usage.output_tokens,
                }
              : undefined,
        };
      }
      case 'message_start': {
        const message = parsed.message as
          | {
              usage?: {
                input_tokens: number;
                output_tokens: number;
                cache_read_input_tokens?: number;
                cache_creation_input_tokens?: number;
              };
            }
          | undefined;
        if (message?.usage) {
          return {
            type: 'usage',
            usage: anthropicUsageToTokenUsage(message.usage),
          };
        }
        return null;
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

// ── Provider Factory ──

/**
 * Create a provider adapter by name from a provider config entry.
 *
 * Takes {@link AIProviderSlotConfig} (optional `apiKey`) so keyless providers
 * such as Bedrock can be constructed without a placeholder key. An
 * `AIProviderConfig` is assignable to it, so existing callers are unaffected.
 */
export function createProviderAdapter(
  name: string,
  providerConfig: AIProviderSlotConfig,
): AIProviderAdapter {
  switch (name) {
    case 'openai': {
      if (providerConfig.apiKey == null || providerConfig.apiKey === '') {
        throw new Error('AI provider "openai" requires apiKey');
      }
      return createOpenAIAdapter({
        apiKey: providerConfig.apiKey,
        model: providerConfig.model,
        baseUrl: providerConfig.baseUrl,
        requestTimeout: providerConfig.requestTimeout,
        embeddingModel: providerConfig.embeddingModel,
      });
    }
    case 'anthropic': {
      if (providerConfig.apiKey == null || providerConfig.apiKey === '') {
        throw new Error('AI provider "anthropic" requires apiKey');
      }
      return createAnthropicAdapter({
        apiKey: providerConfig.apiKey,
        model: providerConfig.model,
        baseUrl: providerConfig.baseUrl,
        requestTimeout: providerConfig.requestTimeout,
      });
    }
    case 'bedrock': {
      return createBedrockAdapterFromPeer(providerConfig);
    }
    default:
      throw new Error(
        `Unsupported AI provider "${name}". Supported: "openai", "anthropic", "bedrock".`,
      );
  }
}

function createBedrockAdapterFromPeer(providerConfig: AIProviderSlotConfig): AIProviderAdapter {
  const region = providerConfig.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION;
  if (region == null || region === '') {
    throw new Error('AI provider "bedrock" requires region (set AI_BEDROCK_REGION or AWS_REGION).');
  }

  let createBedrockAdapter: (config: {
    region: string;
    defaultModel?: string;
    defaultEmbeddingModel?: string;
    requestTimeout?: number;
    pricingFilePath?: string;
    pricingCacheTtlMs?: number;
  }) => AIProviderAdapter;

  try {
    // Sync resolve — mirrors optional @plumbus/mcp peer loading.
    const require = createRequire(import.meta.url);
    const mod = require('@plumbus/ai-bedrock') as {
      createBedrockAdapter: typeof createBedrockAdapter;
    };
    createBedrockAdapter = mod.createBedrockAdapter;
  } catch {
    throw new Error(
      'AI provider "bedrock" requires @plumbus/ai-bedrock. Run: pnpm add @plumbus/ai-bedrock',
    );
  }

  return createBedrockAdapter({
    region,
    defaultModel: providerConfig.model,
    defaultEmbeddingModel: providerConfig.embeddingModel,
    requestTimeout: providerConfig.requestTimeout,
    pricingFilePath: providerConfig.pricingFilePath,
    pricingCacheTtlMs: providerConfig.pricingCacheTtlMs,
  });
}
