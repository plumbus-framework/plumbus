// ── AI Provider Adapter Interface ──
// Abstract interface for AI provider adapters (OpenAI, Anthropic, etc.)

import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type { AIProviderSlotConfig } from '../types/config.js';
import type {
  AIReasoningConfig,
  ReasoningEffort,
  ReasoningEffortOption,
  ReasoningLevel,
} from '../types/prompt.js';
import {
  type AIImageDescriptor,
  type AIImageInput,
  type AIImageInputLimits,
  ANTHROPIC_IMAGE_INPUT_LIMITS,
  type ContentPart,
  estimateAnthropicImageTokens,
  estimateOpenAIImageTokens,
  imageToBase64,
  imageToDataUrl,
  OPENAI_IMAGE_INPUT_LIMITS,
} from './image-input.js';
import {
  allKnownModels,
  estimateModelCost as calculateModelCost,
  type Kind,
} from './model-pricing.js';
import {
  createOpenAIStrictOutputStreamUnwrapper,
  toOpenAIStrictOutputSchema,
  unwrapOpenAIStrictOutput,
} from './openai-strict-schema.js';
import {
  extendProviderCooldown,
  type ProviderCooldownWait,
  ProviderRequestNotSentError,
  parseRetryAfterMs,
  providerCooldownRemainingMs,
  sleepUnlessAborted,
  waitForProviderCooldown,
} from './provider-cooldown.js';
import { markPossiblyBilledFailure } from './provider-failure.js';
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
  /**
   * The adapter sends image content parts (`ProviderRequest.images` and image parts of a user
   * turn). Omitted or `false`: the AI service refuses a request carrying an image with
   * `AIImageInputUnsupportedError` before anything is sent; an image is never dropped. Adapter-level
   * wire support — a model that cannot see images answers with the provider's own error.
   */
  imageInput?: boolean;
  /** Wire limits the AI service checks before sending images (see `AIImageInputLimits`). */
  imageInputLimits?: AIImageInputLimits;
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
  | {
      role: 'user';
      /**
       * A string, or text and image parts. Image parts reach the provider only when its adapter
       * declares `capabilities.imageInput`; otherwise the call is refused before it is sent.
       */
      content: string | ContentPart[];
    }
  | {
      role: 'assistant';
      content: string;
      toolCalls?: AIToolCall[];
      /** Server-owned continuation state; never serialize into client chat events. */
      providerState?: ProviderAssistantState;
    }
  | { role: 'tool'; content: string; toolCallId: string; name: string };

/**
 * OpenAI minimum cache lifetime (`prompt_cache_options.ttl`, GPT-5.6 and later).
 * `'30m'` is OpenAI's default on both APIs; `'12h'` exists on the Responses API
 * only.
 */
export type AIPromptCacheTtl = '30m' | '12h';

/**
 * Prompt-cache controls.
 *
 * `system` / `tools` / `messages` place explicit cache marks for providers that
 * need them (Anthropic `cache_control`, Bedrock Converse `cachePoint`); omitted
 * sections are treated as `false`. OpenAI caches long prompts automatically and
 * ignores the section flags. Prefer `cache: true` for the common case (system +
 * tools).
 *
 * `key` and `ttl` are OpenAI-only; Anthropic and Bedrock ignore them.
 */
export interface AICacheConfig {
  /** Cache the system prompt / instructions. */
  system?: boolean;
  /** Cache tool definitions (mark on the last tool). */
  tools?: boolean;
  /** Cache conversation history (mark on the last message). */
  messages?: boolean;
  /**
   * Stable cache key, sent to OpenAI as `prompt_cache_key` (Chat Completions and
   * Responses). Requests that share a reusable prefix and a key are routed to the
   * same cache; before GPT-5.6 this raises hit rates, from GPT-5.6 it separates
   * cache accounting. Group requests that share a prefix (e.g. per tenant +
   * prompt); keep end-user identifiers out of it. An empty string is not sent.
   */
  key?: string;
  /**
   * Minimum lifetime of the cache entries the request writes, sent to OpenAI as
   * `prompt_cache_options: { ttl }` (OpenAI documents the option for GPT-5.6 and
   * later). `'30m'` is OpenAI's default. `'12h'` is a Responses API value: when
   * the adapter sends the request through Chat Completions (it picks the API per
   * request — see `docs/ai/ai-integration.md`), `'12h'` is not sent, OpenAI
   * applies its `'30m'` default, and the adapter logs one `console.warn` per
   * adapter instance. Omitted → nothing is sent.
   */
  ttl?: AIPromptCacheTtl;
}

/**
 * Prompt-caching option. `true` enables system + tools (not messages) on
 * Anthropic / Bedrock and sends nothing extra to OpenAI, which caches long
 * prompts automatically; pass an object with `key` / `ttl` for OpenAI.
 */
export type AIPromptCacheOption = boolean | AICacheConfig;

/** Per-section cache flags with every section set. */
type ResolvedAICacheConfig = Required<Pick<AICacheConfig, 'system' | 'tools' | 'messages'>>;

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

/**
 * Write OpenAI `prompt_cache_key` and `prompt_cache_options.ttl` from the cache
 * option (Chat Completions and Responses bodies share the field names). The
 * section flags are not OpenAI options; `true` / `false` send nothing. On Chat
 * Completions a `'12h'` ttl, a Responses-only value, is not sent and
 * `onResponsesOnlyTtl` is called instead.
 */
function applyOpenAIPromptCache(
  body: Record<string, unknown>,
  cache: AIPromptCacheOption | undefined,
  api: { kind: 'responses' } | { kind: 'chat'; onResponsesOnlyTtl: (model: string) => void },
): void {
  if (cache === undefined || typeof cache === 'boolean') return;
  if (typeof cache.key === 'string' && cache.key.length > 0) body.prompt_cache_key = cache.key;
  if (cache.ttl === undefined) return;
  if (cache.ttl === '12h' && api.kind === 'chat') {
    api.onResponsesOnlyTtl(String(body.model));
    return;
  }
  body.prompt_cache_options = { ttl: cache.ttl };
}

/** The once-per-adapter warning for a `'12h'` ttl on a Chat Completions request. */
function responsesOnlyTtlWarning(): (model: string) => void {
  let warned = false;
  return (model) => {
    if (warned) return;
    warned = true;
    console.warn(
      `[plumbus] OpenAI cache ttl '12h' is a Responses API value; this ${model} request goes through Chat Completions, so the ttl is not sent and OpenAI's '30m' default applies (logged once per adapter)`,
    );
  };
}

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
  /**
   * Images sent with `prompt` in the single user message (ignored when `messages` is set: put
   * image parts in the last user turn instead). Adapters place them before the prompt text.
   */
  images?: AIImageInput[];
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
  /**
   * How long one HTTP attempt of this request may take, in milliseconds, from sending it to the
   * last byte of the answer (streamed answers included); the adapter's `requestTimeout`
   * (default 120_000) when unset. A whole number from 1 to 2_147_483_647. Each retry of a
   * 408/429/5xx answer gets its own. A request this timeout ends fails with a non-retryable
   * `ProviderAPIError` carrying `timeoutMs`.
   */
  timeout?: number;
  /**
   * External AbortSignal (e.g. `ctx.signal`). When fired, the in-flight
   * fetch(es) for this request abort immediately. Combined with the internal
   * timeout signal via `AbortSignal.any([...])`, so whichever triggers first
   * wins: a caller's abort is rethrown as it was raised.
   */
  signal?: AbortSignal;
  /** Trusted host-supplied propagation headers. Provider adapters never accept credential overrides. */
  transportHeaders?: Readonly<Record<string, string>>;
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
   * Prompt caching. Anthropic / Bedrock: explicit marks — `true` caches system +
   * tools; pass an object for per-section control. OpenAI caches automatically
   * and reads only `key` (`prompt_cache_key`) and `ttl`
   * (`prompt_cache_options.ttl`). Shorter prompts may not meet provider minima —
   * the request still succeeds without a cache write.
   */
  cache?: AIPromptCacheOption;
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
  /**
   * Tokens written to the provider's prompt cache, counted inside `inputTokens` (Anthropic
   * `cache_creation_input_tokens`; OpenAI `cache_write_tokens` on Chat Completions and the
   * Responses API). Priced at 1.25× input for Claude and OpenAI GPT-5.6 and later, at the input
   * rate for earlier OpenAI models, which bill no extra for them.
   */
  cacheWriteTokens?: number;
  /**
   * Tokens the model spent reasoning, when the provider reports the split (OpenAI reasoning
   * models, on Chat Completions and the Responses API). Counted inside `outputTokens`, which is
   * what is priced, so never added to a cost again.
   */
  reasoningTokens?: number;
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
  /** Provider tool calls on a done event (streaming tools). */
  toolCalls?: AIToolCall[];
  /** Opaque server-owned state required to continue some provider tool loops (e.g. OpenAI Responses). */
  providerState?: ProviderAssistantState;
  /** Error message (for error events) */
  error?: string;
  /**
   * The error an adapter caught and reported as an `error` event (e.g. the fetch that never
   * connected, or a 4xx answer). The AI service reads it to tell a request the provider never
   * took, which costs nothing, from one that may have been billed; it is not passed on to
   * `streamGenerate` callers.
   */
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
  /**
   * How long one HTTP attempt of this request may take, in milliseconds; the adapter's
   * `requestTimeout` (default 120_000) when unset. Same rules as `ProviderRequest.timeout`.
   */
  timeout?: number;
  /**
   * External AbortSignal (e.g. `ctx.signal`, passed on by `ctx.ai.retrieve` and the RAG
   * pipeline). When it fires the in-flight embedding request(s) abort; as with
   * `ProviderRequest.signal`, the caller's abort is rethrown as raised.
   */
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
  /** Supported reasoning values; null means unknown, [] means unsupported. */
  reasoningEfforts?: readonly ReasoningEffortOption[] | null;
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
   * Input tokens one image costs on `model` by the provider's own rule — the pre-call budget
   * estimate only; the ledger records the provider's reported usage. Optional: the AI service
   * falls back to width × height / 750 at full size.
   */
  estimateImageInputTokens?(image: AIImageDescriptor, model: string): number;

  /**
   * The adapter awaits `request.onRetry` before every attempt after the first, or never sends a
   * request twice. Hard spending limits refuse an adapter that does not say so, because they
   * could not count its hidden attempts.
   */
  readonly reportsRetries?: boolean;

  /** The model `embed` uses when the request names none. Hard spending limits price it. */
  readonly defaultEmbeddingModel?: string;

  /** Send a completion request */
  complete(request: ProviderRequest): Promise<ProviderResponse>;

  /** Stream a completion request, yielding incremental events */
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
/** GPT-6 models whose OpenAI model page documents the `none` effort. */
const GPT6_MODELS_WITH_NONE_EFFORT: readonly string[] = [
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-6.1-terra',
];

/** Published model profiles for official endpoints. Unknown models stay unknown. */
function knownReasoningEfforts(
  provider: string,
  model: string,
): readonly ReasoningEffortOption[] | null {
  if (provider !== 'openai') return null;
  const id = model.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  // https://developers.openai.com/api/docs/guides/latest-model and each model's page.
  // Every GPT-6 model shares the `low`–`max` scale, so a new GPT-6 model gets thinking levels
  // without an entry here. `none` is listed only where OpenAI documents it: offering a level a
  // model rejects would fail the request, while leaving one out only hides an option.
  if (isGpt6Family(id)) {
    const scale: readonly ReasoningEffortOption[] = ['low', 'medium', 'high', 'xhigh', 'max'];
    return GPT6_MODELS_WITH_NONE_EFFORT.includes(id) ? ['none', ...scale] : scale;
  }
  if (['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'].includes(id))
    return ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  if (['gpt-5.2', 'gpt-5.4', 'gpt-5.5'].includes(id))
    return ['none', 'low', 'medium', 'high', 'xhigh'];
  if (id === 'gpt-5.1') return ['none', 'low', 'medium', 'high'];
  if (['gpt-5', 'gpt-5-mini', 'gpt-5-nano'].includes(id))
    return ['minimal', 'low', 'medium', 'high'];
  if (id === 'gpt-5-pro') return ['high'];
  if (['gpt-5.2-pro', 'gpt-5.4-pro'].includes(id)) return ['medium', 'high', 'xhigh'];
  if (['o1', 'o3', 'o3-mini', 'o4-mini'].includes(id)) return ['low', 'medium', 'high'];
  if (/^gpt-4(?:o|\.1)(?:-|$)/.test(id)) return [];
  return null;
}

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
      reasoningEfforts: args.isOfficial ? knownReasoningEfforts(args.provider, e.id) : null,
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
  /**
   * Set when the request's own timeout ended it (`ProviderRequest.timeout`, a prompt's
   * `model.timeoutMs`, or the adapter's `requestTimeout`): the limit that was reached, in
   * milliseconds. Such a failure is not retryable — the provider may have billed the work, and
   * asking again with the same limit usually ends the same way.
   */
  readonly timeoutMs?: number;
  /**
   * Set on a rate-limit failure (429): how long, in milliseconds, the provider asked every caller
   * to stay away. Schedule the next try no earlier than this.
   */
  readonly retryAfterMs?: number;

  constructor(args: {
    providerName: string;
    message: string;
    retryable: boolean;
    attempts: number;
    statusCode?: number;
    timeoutMs?: number;
    retryAfterMs?: number;
    cause?: unknown;
  }) {
    super(args.message, args.cause === undefined ? undefined : { cause: args.cause });
    this.name = 'ProviderAPIError';
    this.providerName = args.providerName;
    this.statusCode = args.statusCode;
    this.retryable = args.retryable;
    this.attempts = args.attempts;
    if (args.timeoutMs !== undefined) this.timeoutMs = args.timeoutMs;
    if (args.retryAfterMs !== undefined) this.retryAfterMs = args.retryAfterMs;
  }
}

/**
 * True for a provider HTTP failure from any adapter: a `ProviderAPIError` instance, or an error
 * of the same shape built by an adapter package with its own copy of core (`@plumbus/ai-bedrock`).
 */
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

/**
 * True when the request's own timeout ended it (`timeoutMs` on the call, a prompt override, the
 * prompt's `model.timeoutMs`, or the adapter's `requestTimeout`): a `ProviderAPIError` carrying
 * the limit reached as `timeoutMs`. Not retryable; raise the timeout rather than asking again.
 */
export function isProviderTimeoutError(
  value: unknown,
): value is ProviderAPIError & { readonly timeoutMs: number } {
  return isProviderAPIError(value) && typeof value.timeoutMs === 'number';
}

const retryableStatusCodes = new Set([408, 429, 500, 502, 503, 504]);
const maxProviderAttempts = 3;
const baseRetryDelayMs = 750;
const maxRetryDelayMs = 5_000;
/**
 * Longest a call waits out a provider's rate-limit cooldown, summed over its attempts. A longer
 * cooldown fails the call with `retryAfterMs` instead, so callers can come back later.
 */
const maxRateLimitWaitMs = 60_000;

function isRetryableStatusCode(statusCode: number): boolean {
  return retryableStatusCodes.has(statusCode);
}

/** Backoff for a 408/5xx answer: the provider's hint or exponential, at most 5 s. */
function computeRetryDelayMs(attempt: number, headers: Headers): number {
  const retryAfterMs = parseRetryAfterMs(headers);
  if (retryAfterMs != null) return Math.min(retryAfterMs, maxRetryDelayMs);
  return Math.min(baseRetryDelayMs * 2 ** (attempt - 1), maxRetryDelayMs);
}

/**
 * True when a 429 body says the account has no credit left (OpenAI's `error.code`
 * `insufficient_quota`). Waiting cannot fix that, so it is neither retried nor a cooldown.
 */
function isQuotaExhausted(body: string): boolean {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; type?: unknown } } | null;
    return (
      parsed?.error?.code === 'insufficient_quota' || parsed?.error?.type === 'insufficient_quota'
    );
  } catch {
    return false;
  }
}

// Every OpenAI structured-output path is strict, and strict mode refuses optional properties:
// each one goes out as required-but-nullable. The AI service drops the nulls again before the
// prompt's Zod schema validates the answer (`restoreOmittedOptionalProperties`). String formats
// strict mode does not support (`uri`) are left out of the sent schema, and `allOf` is merged
// into one schema; Zod still checks the original. A root that is not an object (an array, a
// union) goes inside a `{ "value": ... }` envelope that `unwrapOpenAIStructuredContent` (or, on a
// stream, `unwrapOpenAIStructuredStream`) takes off the answer again.
function buildOpenAIResponseFormat(request: ProviderRequest): Record<string, unknown> | undefined {
  if (request.responseFormat !== 'json') return undefined;
  if (!request.responseSchema) return { type: 'json_object' };
  return {
    type: 'json_schema',
    json_schema: {
      name: 'response',
      strict: true,
      schema: toOpenAIStrictOutputSchema(request.responseSchema).schema,
    },
  };
}

/** Whether the request's strict structured output went out inside the root envelope. */
function hasOpenAIStructuredEnvelope(request: ProviderRequest): boolean {
  return (
    request.responseFormat === 'json' &&
    !!request.responseSchema &&
    toOpenAIStrictOutputSchema(request.responseSchema).enveloped
  );
}

/** The answer as the caller's schema describes it: out of the root envelope if it was sent in one. */
function unwrapOpenAIStructuredContent(request: ProviderRequest, content: string): string {
  return hasOpenAIStructuredEnvelope(request) ? unwrapOpenAIStrictOutput(content) : content;
}

/** A Chat Completions stream with the root envelope taken out of its text deltas. */
async function* unwrapOpenAIStructuredStream(
  events: AsyncIterable<ProviderStreamEvent>,
): AsyncIterable<ProviderStreamEvent> {
  const unwrapper = createOpenAIStrictOutputStreamUnwrapper();
  let ended = false;
  for await (const event of events) {
    if (event.type === 'content_delta' && typeof event.delta === 'string') {
      const delta = unwrapper.push(event.delta);
      if (delta) yield { ...event, delta };
      continue;
    }
    if (event.type === 'done' && !ended) {
      ended = true;
      const rest = unwrapper.end();
      if (rest) yield { type: 'content_delta', delta: rest };
    }
    yield event;
  }
  if (!ended) {
    const rest = unwrapper.end();
    if (rest) yield { type: 'content_delta', delta: rest };
  }
}

const OPENAI_STRUCTURED_OUTPUT_TOOL_NAME = 'return_structured_response';

function shouldUseOpenAIStructuredTool(args: { request: ProviderRequest }): boolean {
  return (
    args.request.structuredOutputTransport === 'tool' &&
    args.request.responseFormat === 'json' &&
    !!args.request.responseSchema
  );
}

/** The structured-output function; Chat Completions nests it under `function`, Responses does not. */
function openAIStructuredOutputFunction(schema: Record<string, unknown>): Record<string, unknown> {
  return {
    name: OPENAI_STRUCTURED_OUTPUT_TOOL_NAME,
    description: 'Return the complete structured response for this request.',
    strict: true,
    parameters: toOpenAIStrictOutputSchema(schema).schema,
  };
}

function buildOpenAIStructuredOutputTool(schema: Record<string, unknown>): Record<string, unknown> {
  return { type: 'function', function: openAIStructuredOutputFunction(schema) };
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

function openAIUsageToTokenUsage(usage: {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}): TokenUsage {
  const reasoning = usage.completion_tokens_details?.reasoning_tokens;
  const cacheWrites = usage.prompt_tokens_details?.cache_write_tokens;
  return {
    inputTokens: usage.prompt_tokens,
    outputTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens,
    cachedInputTokens: usage.prompt_tokens_details?.cached_tokens ?? 0,
    // Prompt tokens written to the cache, counted inside `prompt_tokens` like cache reads. GPT-5.6
    // and later bill them at 1.25× input (`estimateModelCost`); unread they were priced as
    // ordinary input.
    ...(typeof cacheWrites === 'number' ? { cacheWriteTokens: cacheWrites } : {}),
    // Reasoning models count their thinking inside `completion_tokens`. Without this split a
    // caller that hit `max_completion_tokens` cannot tell a long answer from a long deliberation,
    // and can only guess at which knob to turn.
    ...(typeof reasoning === 'number' ? { reasoningTokens: reasoning } : {}),
    ...completeness(usage.prompt_tokens, usage.completion_tokens),
  };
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

// ── Request deadlines ──

/** The longest delay Node's timers keep: `AbortSignal.timeout` fires at once above it. */
const MAX_REQUEST_TIMEOUT_MS = 2_147_483_647;

/**
 * Where Node's fetch (undici, bundled or installed) keeps the process's dispatcher: undici 7.27+
 * under `.2` (and the same agent under `.1`), earlier versions under `.1` only.
 */
const UNDICI_GLOBAL_DISPATCHERS = [
  Symbol.for('undici.globalDispatcher.2'),
  Symbol.for('undici.globalDispatcher.1'),
];

interface UndiciDispatcher {
  dispatch(options: Record<string, unknown>, handler: unknown): boolean;
  readonly isMockActive?: boolean;
}

function globalUndiciDispatcher(): UndiciDispatcher | undefined {
  for (const key of UNDICI_GLOBAL_DISPATCHERS) {
    const dispatcher = (globalThis as Record<symbol, unknown>)[key];
    if (typeof (dispatcher as Partial<UndiciDispatcher> | undefined)?.dispatch === 'function') {
      return dispatcher as UndiciDispatcher;
    }
  }
  return undefined;
}

/**
 * How far above the request's timeout undici's own limits are set. Undici runs them on coarse
 * timers (a 499 ms tick) that can fire up to half a second before their delay, so limits equal
 * to the timeout beat the request's own timer on a reused connection and the call failed as a
 * bare `fetch failed` instead of the timeout. One second keeps undici's limits strictly behind.
 */
const TRANSPORT_LIMIT_MARGIN_MS = 1_000;

/**
 * Node's fetch gives up by itself after 300 s without response headers, or without the next
 * body chunk (undici's `headersTimeout` / `bodyTimeout`). A non-streamed answer that took longer
 * to generate failed with `fetch failed` (`UND_ERR_HEADERS_TIMEOUT`) whatever the request's
 * timeout allowed. This dispatcher passes each request to the process's dispatcher — a proxy or
 * agent the application installed included — with both limits set just above the request's
 * timeout, so that timeout alone decides. Fetch implementations other than undici ignore
 * `dispatcher`.
 */
function deadlineDispatcher(timeoutMs: number): UndiciDispatcher {
  const transportLimitMs = Math.min(timeoutMs + TRANSPORT_LIMIT_MARGIN_MS, MAX_REQUEST_TIMEOUT_MS);
  return {
    get isMockActive() {
      return globalUndiciDispatcher()?.isMockActive;
    },
    dispatch(options, handler) {
      const dispatcher = globalUndiciDispatcher();
      if (!dispatcher) throw new Error('Node fetch has no global dispatcher');
      return dispatcher.dispatch(
        { ...options, headersTimeout: transportLimitMs, bodyTimeout: transportLimitMs },
        handler,
      );
    },
  };
}

/** What one HTTP attempt passes to `fetch`: its abort signal and transport limits. */
interface RequestTransport {
  signal: AbortSignal;
  /** Undici's `RequestInit.dispatcher`, which the fetch types in this build do not declare. */
  dispatcher: UndiciDispatcher;
}

/** The time one provider request may take, per HTTP attempt, and how its end is reported. */
interface RequestDeadline {
  readonly providerName: string;
  readonly errorLabel: string;
  readonly timeoutMs: number;
  /** HTTP attempts started so far. */
  readonly attempts: number;
  /** Which rate limit this request counts against: see `rateLimitScope`. */
  readonly rateLimitScope: string;
  /** The caller's own signal; it also ends retry and cooldown waits. */
  readonly signal: AbortSignal | undefined;
  /** Starts an HTTP attempt: the caller's signal joined with a fresh timeout. */
  attempt(): RequestTransport;
  /** `error` as callers see it: a `ProviderAPIError` with `timeoutMs` when the timeout ended it. */
  classify(error: unknown): unknown;
}

/** `error` and the errors it wraps (`cause`), outermost first. */
function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth += 1) {
    chain.push(current);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

/** Throws `AIInvalidRequestError` (before any I/O) unless `timeoutMs` is a usable request timeout. */
export function assertRequestTimeout(timeoutMs: number): void {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_REQUEST_TIMEOUT_MS) {
    throw new AIInvalidRequestError({
      reason: 'timeout_invalid',
      message: `AI request timeout must be a whole number of milliseconds from 1 to ${MAX_REQUEST_TIMEOUT_MS}; got ${String(timeoutMs)}`,
    });
  }
}

/**
 * The rate limit a request counts against, used as its cooldown key. Providers set limits per
 * account (API key, OpenAI organization and project) and per model, so a 429 pauses only the
 * calls that share all of them: other models, other keys and other OpenAI-compatible servers
 * keep running. The account part is hashed, so no credential appears in the key.
 */
function rateLimitScope(
  providerName: string,
  args: {
    baseUrl: string;
    apiKey: string;
    model: string;
    headers?: Readonly<Record<string, string>> | undefined;
  },
): string {
  const account = createHash('sha256')
    .update(
      JSON.stringify([
        args.baseUrl,
        args.apiKey,
        args.headers?.['openai-organization'] ?? '',
        args.headers?.['openai-project'] ?? '',
      ]),
    )
    .digest('hex')
    .slice(0, 16);
  return `${providerName}:${account}:${args.model}`;
}

/**
 * Precomputes the SHA-256 account prefix for an adapter's `(baseUrl, apiKey)` pair so normal
 * requests without per-call OpenAI org/project headers avoid hashing on every request.
 */
function createRateLimitScopeResolver(
  providerName: string,
  baseUrl: string,
  apiKey: string,
): (model: string, headers?: Readonly<Record<string, string>>) => string {
  const baseAccount = createHash('sha256')
    .update(JSON.stringify([baseUrl, apiKey, '', '']))
    .digest('hex')
    .slice(0, 16);
  const basePrefix = `${providerName}:${baseAccount}:`;
  return (model, headers) => {
    const org = headers?.['openai-organization'];
    const project = headers?.['openai-project'];
    if (!org && !project) return `${basePrefix}${model}`;
    return rateLimitScope(providerName, { baseUrl, apiKey, model, headers });
  };
}

function createRequestDeadline(args: {
  providerName: string;
  rateLimitScope: string;
  errorLabel: string;
  signal: AbortSignal | undefined;
  timeout: number | undefined;
  defaultTimeout: number;
}): RequestDeadline {
  const timeoutMs = args.timeout ?? args.defaultTimeout;
  assertRequestTimeout(timeoutMs);
  let attempts = 0;
  let timer: AbortSignal | undefined;
  return {
    providerName: args.providerName,
    errorLabel: args.errorLabel,
    timeoutMs,
    get attempts() {
      return attempts;
    },
    rateLimitScope: args.rateLimitScope,
    signal: args.signal,
    attempt() {
      attempts += 1;
      timer = AbortSignal.timeout(timeoutMs);
      return {
        signal: args.signal ? AbortSignal.any([args.signal, timer]) : timer,
        dispatcher: deadlineDispatcher(timeoutMs),
      };
    },
    classify(error) {
      if (!timer?.aborted || isProviderAPIError(error)) return error;
      const chain = errorChain(error);
      const aborted = chain.some((link) => {
        const name = (link as { name?: unknown }).name;
        return link === timer?.reason || name === 'TimeoutError' || name === 'AbortError';
      });
      if (!aborted) return error;
      // The caller's own cancellation is rethrown as raised, unless the timeout fired first.
      if (args.signal?.aborted && !chain.includes(timer.reason)) return error;
      return new ProviderAPIError({
        providerName: args.providerName,
        message: `${args.errorLabel} request timed out after ${timeoutMs} ms`,
        retryable: false,
        attempts,
        timeoutMs,
        cause: error,
      });
    },
  };
}

/** Reads a JSON answer; a body the request's timeout cut off fails as that timeout. */
async function readResponseJson(response: Response, deadline: RequestDeadline): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    throw deadline.classify(error);
  }
}

/** Redirects one credentialed request follows at most, the same cap `fetch` applies. */
const MAX_CREDENTIAL_REDIRECTS = 20;

/**
 * `fetch` for a request that carries a provider credential in a custom header (`x-api-key`).
 * `fetch` drops `Authorization` when a redirect leaves the origin but re-sends every custom
 * header, so it would hand the key to whatever host the redirect names. This follows only
 * redirects that stay on the request's origin and can be re-sent unchanged (307/308, or any
 * redirect of a GET); every other redirect, including every redirect to another origin, comes
 * back as the 3xx response itself, which callers report as a failed request.
 */
export async function fetchKeepingCredentialOrigin(
  input: string | URL,
  init: RequestInit,
): Promise<Response> {
  let target = input;
  for (let hop = 0; ; hop += 1) {
    const response = await fetch(target, { ...init, redirect: 'manual' });
    if (!(response.status >= 300 && response.status < 400) || hop === MAX_CREDENTIAL_REDIRECTS) {
      return response;
    }
    const resendable =
      response.status === 307 || response.status === 308 || (init.method ?? 'GET') === 'GET';
    const location = response.headers.get('location');
    const current = new URL(target);
    let next: URL;
    try {
      next = new URL(location ?? '', current);
    } catch {
      return response;
    }
    if (!resendable || location === null || next.origin !== current.origin) return response;
    await response.body?.cancel().catch(() => {});
    target = next.href;
  }
}

async function executeRequestWithRetry(args: {
  deadline: RequestDeadline;
  onRetry?: (statusCode: number | undefined) => Promise<void>;
  send: (transport: RequestTransport) => Promise<Response>;
}): Promise<Response> {
  const { deadline } = args;
  // One cooldown per rate limit in this process: a 429 pauses every caller that shares it.
  const cooldownKey = deadline.rateLimitScope;
  let rateLimitWaitedMs = 0;
  // Whether an earlier attempt of this call may have been billed (a 408/5xx answer; a 429 is free).
  let possiblyBilled = false;
  // After a possibly billed attempt the call is not free, however it ends.
  const fail = (error: unknown): unknown =>
    possiblyBilled ? markPossiblyBilledFailure(error) : error;
  for (let attempt = 1; attempt <= maxProviderAttempts; attempt++) {
    let gate: ProviderCooldownWait;
    try {
      gate = await waitForProviderCooldown(cooldownKey, {
        maxWaitMs: maxRateLimitWaitMs - rateLimitWaitedMs,
        signal: deadline.signal,
      });
    } catch (error) {
      // Cancelled at the gate: this attempt was never sent, so the call is free unless an earlier one may have been billed.
      if (possiblyBilled) throw fail(deadline.classify(error));
      throw new ProviderRequestNotSentError(
        `${deadline.errorLabel} request cancelled before it was sent`,
        error,
      );
    }
    rateLimitWaitedMs += gate.waitedMs;
    if (gate.state === 'closed') {
      throw fail(
        new ProviderAPIError({
          providerName: deadline.providerName,
          statusCode: 429,
          retryable: true,
          attempts: attempt - 1,
          retryAfterMs: gate.retryAfterMs,
          message: `${deadline.errorLabel} is rate limited; retry after ${gate.retryAfterMs} ms`,
        }),
      );
    }

    let response: Response;
    let body: string;
    try {
      response = await args.send(deadline.attempt());
      if (response.ok) {
        return response;
      }
      body = await response.text();
    } catch (error) {
      throw fail(deadline.classify(error));
    }

    const quotaExhausted = response.status === 429 && isQuotaExhausted(body);
    const retryable = isRetryableStatusCode(response.status) && !quotaExhausted;
    if (response.status === 429 && !quotaExhausted) {
      extendProviderCooldown(
        cooldownKey,
        parseRetryAfterMs(response.headers) ??
          Math.min(baseRetryDelayMs * 2 ** (attempt - 1), maxRetryDelayMs),
      );
    }
    if (!retryable || attempt === maxProviderAttempts) {
      const retryAfterMs =
        response.status === 429 && retryable ? providerCooldownRemainingMs(cooldownKey) : 0;
      throw fail(
        new ProviderAPIError({
          providerName: deadline.providerName,
          statusCode: response.status,
          retryable,
          attempts: attempt,
          ...(retryAfterMs > 0 ? { retryAfterMs } : {}),
          message: buildProviderErrorMessage(deadline.errorLabel, response.status, body, attempt),
        }),
      );
    }

    // A 429 waits at the cooldown gate above; other retryable answers back off here.
    if (response.status !== 429) {
      possiblyBilled = true;
      try {
        await sleepUnlessAborted(computeRetryDelayMs(attempt, response.headers), deadline.signal);
      } catch (error) {
        throw fail(deadline.classify(error));
      }
    }
    try {
      await args.onRetry?.(response.status);
    } catch (error) {
      throw fail(error);
    }
  }

  throw fail(
    new ProviderAPIError({
      providerName: deadline.providerName,
      retryable: false,
      attempts: maxProviderAttempts,
      message: `${deadline.errorLabel} request failed`,
    }),
  );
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

/**
 * The single user turn built from `prompt` and `images`: the prompt string itself without
 * images, else the images followed by the prompt text (an empty prompt adds no text part).
 */
export function promptUserContent(
  prompt: string,
  images: readonly AIImageInput[] | undefined,
): string | ContentPart[] {
  if (!images || images.length === 0) return prompt;
  const parts: ContentPart[] = images.map((image) => ({
    type: 'image',
    mediaType: image.mediaType,
    data: image.data,
  }));
  if (prompt.length > 0) parts.push({ type: 'text', text: prompt });
  return parts;
}

/** OpenAI Chat Completions user content: `text` and `image_url` (data URL) parts. */
function toOpenAIChatUserContent(content: string | ContentPart[]): unknown {
  if (typeof content === 'string') return content;
  return content.map((part) =>
    part.type === 'text'
      ? { type: 'text', text: part.text }
      : { type: 'image_url', image_url: { url: imageToDataUrl(part) } },
  );
}

/** OpenAI Responses API user content: `input_text` and `input_image` (data URL) parts. */
function toOpenAIResponsesUserContent(content: string | ContentPart[]): unknown {
  if (typeof content === 'string') return content;
  return content.map((part) =>
    part.type === 'text'
      ? { type: 'input_text', text: part.text }
      : { type: 'input_image', image_url: imageToDataUrl(part) },
  );
}

/** Anthropic Messages user content: `text` and `image` (`source.base64`) blocks. */
function toAnthropicUserContent(content: string | ContentPart[]): unknown {
  if (typeof content === 'string') return content;
  return content.map((part) =>
    part.type === 'text'
      ? { type: 'text', text: part.text }
      : {
          type: 'image',
          source: { type: 'base64', media_type: part.mediaType, data: imageToBase64(part) },
        },
  );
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
        messages.push({ role: 'user', content: toOpenAIChatUserContent(msg.content) });
      }
    }
  } else {
    messages.push({
      role: 'user',
      content: toOpenAIChatUserContent(promptUserContent(request.prompt, request.images)),
    });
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
    output_tokens_details?: { reasoning_tokens?: number };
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
 * GPT-5.6 or GPT-6 ("Function tools with reasoning_effort are not supported for
 * gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses or
 * set reasoning_effort to 'none'."). Keep every compatible request on the existing
 * transport. Caller tools use Responses for explicit reasoning effort, these families'
 * default reasoning, and continuation rounds that already carry Responses output
 * state. The structured-output tool of `structuredOutputTransport: 'tool'` is one
 * forced call with no continuation, so it moves only where Chat Completions refuses
 * it: these families with reasoning not disabled. On other models (o-series, earlier
 * gpt-5 lines, an OpenAI-compatible `baseUrl` that may have no `/responses`) it stays
 * on Chat Completions, with its reasoning effort, as before.
 */
function shouldUseOpenAIResponses(request: ProviderRequest, model: string): boolean {
  if (hasOpenAIResponsesContinuation(request)) return true;
  const reasoning = normalizeProviderRequestReasoning(request);
  if (reasoning?.mode === 'disabled') return false;
  const chatRefusesToolsUnderReasoning = isGpt56Family(model) || isGpt6Family(model);
  if (request.tools && request.tools.length > 0) {
    if (reasoning?.mode === 'effort' || request.reasoningEffort !== undefined) return true;
    return reasoning === undefined && chatRefusesToolsUnderReasoning;
  }
  return shouldUseOpenAIStructuredTool({ request }) && chatRefusesToolsUnderReasoning;
}

function toOpenAIResponsesInput(request: ProviderRequest): Record<string, unknown>[] {
  if (!request.messages || request.messages.length === 0) {
    return [
      {
        role: 'user',
        content: toOpenAIResponsesUserContent(promptUserContent(request.prompt, request.images)),
      },
    ];
  }

  const input: Record<string, unknown>[] = [];
  for (const message of request.messages) {
    if (message.role === 'user') {
      input.push({ role: 'user', content: toOpenAIResponsesUserContent(message.content) });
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

function openAIResponsesUsageToTokenUsage(usage: OpenAIResponsesData['usage']): TokenUsage {
  const inputTokens = usage?.input_tokens ?? 0;
  const outputTokens = usage?.output_tokens ?? 0;
  const reasoning = usage?.output_tokens_details?.reasoning_tokens;
  const cacheWrites = usage?.input_tokens_details?.cache_write_tokens;
  return {
    inputTokens,
    outputTokens,
    totalTokens: usage?.total_tokens ?? inputTokens + outputTokens,
    cachedInputTokens: usage?.input_tokens_details?.cached_tokens ?? 0,
    // As on Chat Completions: the share of `input_tokens` written to the cache.
    ...(typeof cacheWrites === 'number' ? { cacheWriteTokens: cacheWrites } : {}),
    // As on Chat Completions (`openAIUsageToTokenUsage`): the reasoning share of `output_tokens`,
    // which already counts it and is what is priced.
    ...(typeof reasoning === 'number' ? { reasoningTokens: reasoning } : {}),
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

function buildOpenAIResponsesBody(
  request: ProviderRequest,
  model: string,
  options: { stream?: boolean } = {},
): { body: Record<string, unknown>; structuredToolSchema: Record<string, unknown> | undefined } {
  if (request.tools && request.tools.length > 0) {
    assertNoStructuredOutputToolConflict(request);
    validateCallerTools(request.tools);
  }
  // `structuredOutputTransport: 'tool'` under active reasoning: the same forced strict function
  // as on Chat Completions, in the Responses tool shape (its fields sit on the tool itself).
  const structuredToolSchema = shouldUseOpenAIStructuredTool({ request })
    ? request.responseSchema
    : undefined;

  const input = toOpenAIResponsesInput(request);
  const systemAsInput = Boolean(request.system) && placesOpenAIInstructionsAfterInput(model);
  const body: Record<string, unknown> = {
    model,
    input: systemAsInput ? [{ role: 'developer', content: request.system }, ...input] : input,
    store: false,
    include: ['reasoning.encrypted_content'],
  };
  if (options.stream) body.stream = true;
  if (request.system && !systemAsInput) body.instructions = request.system;
  applyOpenAITemperature(body, model, request);
  applyOpenAIResponsesReasoning(body, request, model);
  applyOpenAIPromptCache(body, request.cache, { kind: 'responses' });
  if (request.maxTokens) body.max_output_tokens = request.maxTokens;
  if (structuredToolSchema) {
    body.tools = [{ type: 'function', ...openAIStructuredOutputFunction(structuredToolSchema) }];
    body.tool_choice = { type: 'function', name: OPENAI_STRUCTURED_OUTPUT_TOOL_NAME };
  } else if (request.responseFormat === 'json') {
    body.text = {
      format: request.responseSchema
        ? {
            type: 'json_schema',
            name: 'response',
            strict: true,
            schema: toOpenAIStrictOutputSchema(request.responseSchema).schema,
          }
        : { type: 'json_object' },
    };
  }
  if (request.tools && request.tools.length > 0) {
    // `strict: false` keeps caller tools as they are on Chat Completions. With `strict` omitted,
    // Responses "will attempt to normalize your schema into strict mode when possible", and does
    // so by listing every property as required: an optional argument the user never gave
    // (`unit` of `get_weather`) came back filled in (`"unit": "celsius"`), and the app's input
    // check cannot tell it from a real one.
    body.tools = request.tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    }));
    const toolChoice = buildOpenAIResponsesToolChoice(request.toolChoice);
    if (toolChoice !== undefined) body.tool_choice = toolChoice;
    if (request.toolExecution?.parallelToolCalls === false) body.parallel_tool_calls = false;
  }
  return { body, structuredToolSchema };
}

async function completeOpenAIResponses(args: {
  request: ProviderRequest;
  model: string;
  baseUrl: string;
  apiKey: string;
  defaultTimeout: number;
  resolveRateLimitScope?: (model: string, headers?: Readonly<Record<string, string>>) => string;
}): Promise<ProviderResponse> {
  const { request, model } = args;
  const { body, structuredToolSchema } = buildOpenAIResponsesBody(request, model);
  const serializedBody = JSON.stringify(body);

  const deadline = createRequestDeadline({
    providerName: 'openai',
    rateLimitScope: args.resolveRateLimitScope
      ? args.resolveRateLimitScope(model, request.transportHeaders)
      : rateLimitScope('openai', {
          baseUrl: args.baseUrl,
          apiKey: args.apiKey,
          model,
          headers: request.transportHeaders,
        }),
    errorLabel: 'OpenAI Responses API',
    signal: request.signal,
    timeout: request.timeout,
    defaultTimeout: args.defaultTimeout,
  });
  const response = await executeRequestWithRetry({
    deadline,
    onRetry: request.onRetry,
    send: (transport) =>
      fetch(`${args.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          ...request.transportHeaders,
          'Content-Type': 'application/json',
          Authorization: `Bearer ${args.apiKey}`,
        },
        body: serializedBody,
        ...transport,
      }),
  });
  const data = (await readResponseJson(response, deadline)) as OpenAIResponsesData;
  const usage = openAIResponsesUsageToTokenUsage(data.usage);
  const output = data.output ?? [];
  const extracted = extractOpenAIResponsesContent(output);
  const structuredArguments = structuredToolSchema
    ? output.find(
        (item) => item.type === 'function_call' && item.name === OPENAI_STRUCTURED_OUTPUT_TOOL_NAME,
      )?.arguments
    : undefined;
  const content = unwrapOpenAIStructuredContent(
    request,
    typeof structuredArguments === 'string' && structuredArguments.length > 0
      ? structuredArguments
      : extracted.content || data.output_text || '',
  );
  const responseModel = data.model ?? model;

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

  // The structured-output call is the answer, not a tool call for the caller to run.
  const toolCalls = structuredToolSchema ? [] : parseOpenAIResponsesToolCalls(output);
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

function buildOpenAIResponsesStreamError(message: string, code?: string): ProviderStreamEvent {
  let statusCode: number | undefined;
  let retryable = false;
  if (code === 'rate_limit_exceeded') {
    statusCode = 429;
    retryable = true;
  } else if (code === 'insufficient_quota') {
    statusCode = 429;
    retryable = false;
  } else if (
    code === 'server_error' ||
    code === 'service_unavailable' ||
    code === 'overloaded' ||
    code === 'internal_error'
  ) {
    statusCode = 503;
    retryable = true;
  } else if (code === 'invalid_request_error' || code === 'context_length_exceeded') {
    statusCode = 400;
    retryable = false;
  }
  return {
    type: 'error',
    error: message,
    cause: new ProviderAPIError({
      providerName: 'openai',
      message,
      statusCode,
      retryable,
      attempts: 1,
    }),
  };
}

const OPENAI_RESPONSES_HANDLED_EVENTS: ReadonlySet<string> = new Set([
  'response.output_text.delta',
  'response.completed',
  'response.incomplete',
  'response.failed',
  'error',
]);

function createOpenAIResponsesSSEParser(options: {
  model: string;
  structuredTool: boolean;
}): (eventType: string, data: string) => ProviderStreamEvent | ProviderStreamEvent[] | null {
  return (eventType: string, data: string) => {
    if (data.length === 0 || (data.charCodeAt(0) <= 32 && data.trim().length === 0)) return null;
    // Skip JSON.parse entirely for high-frequency or large ignored Responses SSE frames
    // (e.g. response.output_text.done, response.output_item.done, reasoning deltas).
    if (
      eventType !== '' &&
      !OPENAI_RESPONSES_HANDLED_EVENTS.has(eventType) &&
      !(options.structuredTool && eventType === 'response.function_call_arguments.delta')
    ) {
      return null;
    }
    try {
      const parsed = JSON.parse(data) as {
        type?: string;
        delta?: string;
        response?: OpenAIResponsesData;
        error?: { message?: string; code?: string };
        code?: string;
        message?: string;
      };
      const kind = parsed.type ?? eventType;
      if (kind === 'response.output_text.delta') {
        return typeof parsed.delta === 'string' && parsed.delta.length > 0
          ? { type: 'content_delta', delta: parsed.delta }
          : null;
      }
      if (kind === 'response.function_call_arguments.delta' && options.structuredTool) {
        return typeof parsed.delta === 'string' && parsed.delta.length > 0
          ? { type: 'content_delta', delta: parsed.delta }
          : null;
      }
      if (kind === 'response.completed') {
        const resp = parsed.response ?? {};
        const usage = openAIResponsesUsageToTokenUsage(resp.usage);
        const output = resp.output ?? [];
        const extracted = extractOpenAIResponsesContent(output);
        if (extracted.refusalText) {
          return {
            type: 'error',
            error: extracted.refusalText,
            cause: new AIRefusalError({
              provider: 'openai',
              model: resp.model ?? options.model,
              refusalText: extracted.refusalText,
              usage,
            }),
          };
        }
        const toolCalls = options.structuredTool ? [] : parseOpenAIResponsesToolCalls(output);
        if (toolCalls.length > 0) {
          return [
            { type: 'usage', usage },
            {
              type: 'done',
              finishReason: 'tool_calls',
              usage,
              toolCalls,
              providerState: { provider: OPENAI_RESPONSES_PROVIDER_STATE, content: output },
            },
          ];
        }
        return [
          { type: 'usage', usage },
          { type: 'done', finishReason: 'stop', usage },
        ];
      }
      if (kind === 'response.incomplete') {
        const resp = parsed.response ?? {};
        const usage = openAIResponsesUsageToTokenUsage(resp.usage);
        const reason = resp.incomplete_details?.reason;
        const finishReason =
          reason === 'max_output_tokens'
            ? 'length'
            : reason === 'content_filter'
              ? 'content_filter'
              : 'other';
        return [
          { type: 'usage', usage },
          { type: 'done', finishReason, usage },
        ];
      }
      if (kind === 'response.failed') {
        const err = parsed.response?.error;
        return buildOpenAIResponsesStreamError(
          `OpenAI Responses API failed: ${err?.message ?? err?.code ?? 'unknown error'}`,
          err?.code,
        );
      }
      if (kind === 'error') {
        return buildOpenAIResponsesStreamError(
          parsed.error?.message ?? parsed.message ?? 'OpenAI Responses API stream error',
          parsed.error?.code ?? parsed.code,
        );
      }
      return null;
    } catch (err) {
      const label = eventType || 'event';
      const detail = err instanceof Error ? err.message : String(err);
      return {
        type: 'error',
        error: `Malformed OpenAI Responses SSE ${label}: ${detail}`,
        cause: err,
      };
    }
  };
}

async function* streamOpenAIResponses(args: {
  request: ProviderRequest;
  model: string;
  baseUrl: string;
  apiKey: string;
  defaultTimeout: number;
  resolveRateLimitScope?: (model: string, headers?: Readonly<Record<string, string>>) => string;
}): AsyncIterable<ProviderStreamEvent> {
  const { request, model } = args;
  const { body, structuredToolSchema } = buildOpenAIResponsesBody(request, model, { stream: true });
  const serializedBody = JSON.stringify(body);

  const deadline = createRequestDeadline({
    providerName: 'openai',
    rateLimitScope: args.resolveRateLimitScope
      ? args.resolveRateLimitScope(model, request.transportHeaders)
      : rateLimitScope('openai', {
          baseUrl: args.baseUrl,
          apiKey: args.apiKey,
          model,
          headers: request.transportHeaders,
        }),
    errorLabel: 'OpenAI Responses API',
    signal: request.signal,
    timeout: request.timeout,
    defaultTimeout: args.defaultTimeout,
  });
  let resp: Response;
  try {
    resp = await executeRequestWithRetry({
      deadline,
      onRetry: request.onRetry,
      send: (transport) =>
        fetch(`${args.baseUrl}/responses`, {
          method: 'POST',
          headers: {
            ...request.transportHeaders,
            'Content-Type': 'application/json',
            Authorization: `Bearer ${args.apiKey}`,
          },
          body: serializedBody,
          ...transport,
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

  const events = parseSSEStream(
    resp,
    createOpenAIResponsesSSEParser({ model, structuredTool: Boolean(structuredToolSchema) }),
    deadline,
  );
  yield* hasOpenAIStructuredEnvelope(request) ? unwrapOpenAIStructuredStream(events) : events;
}

/** Map framework ChatMessage[] to Anthropic messages (tool_use / tool_result blocks). */
function toAnthropicMessages(request: ProviderRequest): Record<string, unknown>[] {
  if (!request.messages || request.messages.length === 0) {
    return [
      {
        role: 'user',
        content: toAnthropicUserContent(promptUserContent(request.prompt, request.images)),
      },
    ];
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
      out.push({ role: 'user', content: toAnthropicUserContent(msg.content) });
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
  /**
   * Wire transport selection:
   * - `'auto'` (default): uses Chat Completions unless caller tools under active
   *   reasoning, structured-output tool transport on GPT-5.6+/6+, or a Responses
   *   continuation requires `/v1/responses`.
   * - `'responses'`: routes all `complete()` and `stream()` calls through
   *   `/v1/responses` (enabling Responses-only features such as `cache.ttl: '12h'`
   *   even on non-tool prompts).
   */
  api?: 'auto' | 'responses';
}

export function createOpenAIAdapter(config: OpenAIAdapterConfig): AIProviderAdapter {
  const defaultModel = config.model ?? 'gpt-4o';
  const defaultEmbeddingModel = config.embeddingModel ?? 'text-embedding-3-small';
  const baseUrl = config.baseUrl ?? 'https://api.openai.com/v1';
  const defaultTimeout = config.requestTimeout ?? 120_000;
  const forceResponsesApi = config.api === 'responses';
  const warnResponsesOnlyTtl = responsesOnlyTtlWarning();
  const resolveRateLimitScope = createRateLimitScopeResolver('openai', baseUrl, config.apiKey);

  return {
    name: 'openai',
    reportsRetries: true,
    defaultEmbeddingModel,
    capabilities: {
      tools: true,
      // Advertised only when `api: 'responses'` guarantees `/v1/responses` for every stream call;
      // in `'auto'` mode, Chat Completions streaming does not stream caller tools, though
      // `stream()` still routes requests requiring Responses (e.g. GPT-5.6+/6+ structured tool
      // transport or active reasoning with tools) through `/v1/responses`.
      streamingTools: forceResponsesApi,
      parallelToolCalls: true,
      parallelToolCallControl: true,
      namedToolChoice: true,
      reasoning: {
        modes: ['disabled', 'effort'],
        efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      },
      imageInput: true,
      imageInputLimits: OPENAI_IMAGE_INPUT_LIMITS,
    },

    estimateImageInputTokens(image) {
      return estimateOpenAIImageTokens(image.width, image.height);
    },

    async complete(request: ProviderRequest): Promise<ProviderResponse> {
      const model = request.model ?? defaultModel;
      if (forceResponsesApi || shouldUseOpenAIResponses(request, model)) {
        return completeOpenAIResponses({
          request,
          model,
          baseUrl,
          apiKey: config.apiKey,
          defaultTimeout,
          resolveRateLimitScope,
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
      applyOpenAIPromptCache(body, request.cache, {
        kind: 'chat',
        onResponsesOnlyTtl: warnResponsesOnlyTtl,
      });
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

      const serializedBody = JSON.stringify(body);
      const deadline = createRequestDeadline({
        providerName: 'openai',
        rateLimitScope: resolveRateLimitScope(model, request.transportHeaders),
        errorLabel: 'OpenAI API',
        signal: request.signal,
        timeout: request.timeout,
        defaultTimeout,
      });
      const resp = await executeRequestWithRetry({
        deadline,
        onRetry: request.onRetry,
        send: (transport) =>
          fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
              ...request.transportHeaders,
              'Content-Type': 'application/json',
              Authorization: `Bearer ${config.apiKey}`,
            },
            body: serializedBody,
            ...transport,
          }),
      });

      const data = (await readResponseJson(resp, deadline)) as {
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
      const usage = openAIUsageToTokenUsage(data.usage);
      const content = unwrapOpenAIStructuredContent(
        request,
        extractOpenAIMessageContent(choice.message),
      );
      if (choice.message.refusal) {
        throw new AIRefusalError({
          provider: 'openai',
          model: data.model,
          refusalText: choice.message.refusal,
          usage,
        });
      }
      if (request.tools && request.tools.length > 0 && choice.finish_reason === 'tool_calls') {
        return {
          content,
          model: data.model,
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
          model: data.model,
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
        model: data.model,
        usage,
        finishReason: choice.finish_reason,
      };
    },

    async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
      const model = request.model ?? defaultModel;
      if (forceResponsesApi || shouldUseOpenAIResponses(request, model)) {
        yield* streamOpenAIResponses({
          request,
          model,
          baseUrl,
          apiKey: config.apiKey,
          defaultTimeout,
          resolveRateLimitScope,
        });
        return;
      }
      const messages: Array<{ role: string; content: unknown }> = [];
      if (request.system) {
        messages.push({ role: 'system', content: request.system });
      }
      // Multi-turn path: when `messages` is supplied, append them verbatim.
      // Single-turn path (legacy): single user message from `prompt`.
      if (request.messages && request.messages.length > 0) {
        for (const msg of request.messages) {
          messages.push({
            role: msg.role,
            content: msg.role === 'user' ? toOpenAIChatUserContent(msg.content) : msg.content,
          });
        }
      } else {
        messages.push({
          role: 'user',
          content: toOpenAIChatUserContent(promptUserContent(request.prompt, request.images)),
        });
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
      applyOpenAIPromptCache(body, request.cache, {
        kind: 'chat',
        onResponsesOnlyTtl: warnResponsesOnlyTtl,
      });
      const responseFormat = buildOpenAIResponseFormat(request);
      if (responseFormat) {
        body.response_format = responseFormat;
      }
      if (typeof request.seed === 'number') {
        body.seed = request.seed;
      }

      const serializedBody = JSON.stringify(body);
      const deadline = createRequestDeadline({
        providerName: 'openai',
        rateLimitScope: resolveRateLimitScope(model, request.transportHeaders),
        errorLabel: 'OpenAI API',
        signal: request.signal,
        timeout: request.timeout,
        defaultTimeout,
      });
      let resp: Response;
      try {
        resp = await executeRequestWithRetry({
          deadline,
          onRetry: request.onRetry,
          send: (transport) =>
            fetch(`${baseUrl}/chat/completions`, {
              method: 'POST',
              headers: {
                ...request.transportHeaders,
                'Content-Type': 'application/json',
                Authorization: `Bearer ${config.apiKey}`,
              },
              body: serializedBody,
              ...transport,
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

      const events = parseSSEStream(resp, parseOpenAISSEChunk, deadline);
      yield* hasOpenAIStructuredEnvelope(request) ? unwrapOpenAIStructuredStream(events) : events;
    },

    async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
      const body = {
        model: request.model ?? defaultEmbeddingModel,
        input: request.texts,
      };

      const serializedBody = JSON.stringify(body);
      const deadline = createRequestDeadline({
        providerName: 'openai',
        rateLimitScope: resolveRateLimitScope(body.model),
        errorLabel: 'OpenAI Embedding API',
        signal: request.signal,
        timeout: request.timeout,
        defaultTimeout,
      });
      const resp = await executeRequestWithRetry({
        deadline,
        onRetry: request.onRetry,
        send: (transport) =>
          fetch(`${baseUrl}/embeddings`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${config.apiKey}`,
            },
            body: serializedBody,
            ...transport,
          }),
      });

      const data = (await readResponseJson(resp, deadline)) as {
        data: Array<{ embedding: number[] }>;
        model: string;
        usage: { total_tokens: number };
      };

      const totalTokens = data.usage.total_tokens;
      return {
        embeddings: data.data.map((d) => d.embedding),
        model: data.model,
        usage: { totalTokens },
        cost: calculateModelCost(totalTokens, 0, data.model),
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
  const defaultModel = config.model ?? 'claude-sonnet-4-20250514';
  const baseUrl = config.baseUrl ?? 'https://api.anthropic.com/v1';
  const defaultTimeout = config.requestTimeout ?? 120_000;
  const resolveRateLimitScope = createRateLimitScopeResolver('anthropic', baseUrl, config.apiKey);

  return {
    name: 'anthropic',
    reportsRetries: true,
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
      imageInput: true,
      imageInputLimits: ANTHROPIC_IMAGE_INPUT_LIMITS,
    },

    estimateImageInputTokens(image) {
      return estimateAnthropicImageTokens(image.width, image.height);
    },

    async complete(request: ProviderRequest): Promise<ProviderResponse> {
      const messages = toAnthropicMessages(request);
      const body: Record<string, unknown> = {
        model: request.model ?? defaultModel,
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

      const serializedBody = JSON.stringify(body);
      const deadline = createRequestDeadline({
        providerName: 'anthropic',
        rateLimitScope: resolveRateLimitScope(String(body.model)),
        errorLabel: 'Anthropic API',
        signal: request.signal,
        timeout: request.timeout,
        defaultTimeout,
      });
      const resp = await executeRequestWithRetry({
        deadline,
        onRetry: request.onRetry,
        send: (transport) =>
          fetchKeepingCredentialOrigin(`${baseUrl}/messages`, {
            method: 'POST',
            headers: {
              ...request.transportHeaders,
              'Content-Type': 'application/json',
              'x-api-key': config.apiKey,
              'anthropic-version': '2023-06-01',
            },
            body: serializedBody,
            ...transport,
          }),
      });

      const data = (await readResponseJson(resp, deadline)) as {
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
      const text = data.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text ?? '')
        .join('');

      if (data.stop_reason === 'refusal') {
        throw new AIRefusalError({
          provider: 'anthropic',
          model: data.model,
          refusalText: text || 'Request refused by Anthropic',
          usage,
        });
      }
      if (request.tools && request.tools.length > 0 && data.stop_reason === 'tool_use') {
        const response: ProviderResponse = {
          content: text,
          model: data.model,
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
          model: data.model,
          partialText: text,
          usage,
          finishReason: data.stop_reason,
        });
      }

      return {
        content: text,
        model: data.model,
        usage,
        finishReason: data.stop_reason,
      };
    },

    async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
      const messages = toAnthropicMessages(request);
      const body: Record<string, unknown> = {
        model: request.model ?? defaultModel,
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

      const serializedBody = JSON.stringify(body);
      const deadline = createRequestDeadline({
        providerName: 'anthropic',
        rateLimitScope: resolveRateLimitScope(String(body.model)),
        errorLabel: 'Anthropic API',
        signal: request.signal,
        timeout: request.timeout,
        defaultTimeout,
      });
      let resp: Response;
      try {
        resp = await executeRequestWithRetry({
          deadline,
          onRetry: request.onRetry,
          send: (transport) =>
            fetchKeepingCredentialOrigin(`${baseUrl}/messages`, {
              method: 'POST',
              headers: {
                ...request.transportHeaders,
                'Content-Type': 'application/json',
                'x-api-key': config.apiKey,
                'anthropic-version': '2023-06-01',
              },
              body: serializedBody,
              ...transport,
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
      for await (const event of parseSSEStream(resp, parseAnthropicSSEChunk, deadline)) {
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
          const resp = await fetchKeepingCredentialOrigin(url, {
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

/**
 * The most bytes a provider stream may send without ending a line, 32 MiB. One SSE line carries
 * one event's data; the largest legitimate one, the Responses API's `response.completed` with the
 * whole response in it, stays far below this. A stream past it fails with a `ProviderAPIError`.
 */
export const MAX_SSE_PENDING_LINE_BYTES = 32 * 1024 * 1024;

type SSEChunkParser = (
  eventType: string,
  data: string,
) => ProviderStreamEvent | ProviderStreamEvent[] | null;

async function* parseSSEStream(
  resp: Response,
  parseChunk: SSEChunkParser,
  deadline: RequestDeadline,
): AsyncIterable<ProviderStreamEvent> {
  if (!resp.body) {
    yield { type: 'error', error: 'No response body for streaming' };
    return;
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // UTF-8 bytes received since the last line ended.
  let pendingBytes = 0;
  let currentEvent = '';
  let reachedEof = false;
  const failOversizedLine = (): ProviderAPIError =>
    new ProviderAPIError({
      providerName: deadline.providerName,
      message: `${deadline.errorLabel} stream sent more than ${MAX_SSE_PENDING_LINE_BYTES} bytes without ending a line`,
      retryable: false,
      attempts: deadline.attempts,
    });

  try {
    while (true) {
      // The request's timeout covers the whole stream: a cut-off read fails as that timeout.
      const { done, value } = await reader.read().catch((error: unknown) => {
        throw deadline.classify(error);
      });
      if (done) {
        reachedEof = true;
        break;
      }

      pendingBytes += value.byteLength;
      const decoded = decoder.decode(value, { stream: true });
      if (decoded.length === 0) continue;
      // Searched before it is appended: reading `buffer` would join a long line anew at each chunk.
      const newline = decoded.indexOf('\n');
      let nlIdx = newline === -1 ? -1 : buffer.length + newline;
      buffer += decoded;
      if (nlIdx === -1) {
        if (pendingBytes > MAX_SSE_PENDING_LINE_BYTES) throw failOversizedLine();
        continue;
      }

      let lineStart = 0;
      while (nlIdx !== -1) {
        const lineEnd =
          nlIdx > lineStart && buffer.charCodeAt(nlIdx - 1) === 13 ? nlIdx - 1 : nlIdx;
        if (lineEnd === lineStart) {
          currentEvent = '';
        } else if (buffer.startsWith('event: ', lineStart)) {
          currentEvent = buffer.slice(lineStart + 7, lineEnd).trim();
        } else if (buffer.startsWith('data: ', lineStart)) {
          const data = buffer.slice(lineStart + 6, lineEnd);
          if (data === '[DONE]') {
            yield { type: 'done' };
            return;
          }

          const event = parseChunk(currentEvent, data);
          if (event) {
            if (Array.isArray(event)) {
              for (const e of event) yield e;
            } else {
              yield event;
            }
          }
        }
        lineStart = nlIdx + 1;
        nlIdx = buffer.indexOf('\n', lineStart);
      }
      buffer = lineStart < buffer.length ? buffer.slice(lineStart) : '';
      // The rest arrived in this chunk, after its last line break.
      pendingBytes = Buffer.byteLength(buffer);
      if (pendingBytes > MAX_SSE_PENDING_LINE_BYTES) throw failOversizedLine();
    }
  } finally {
    if (!reachedEof) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

function parseOpenAISSEChunk(
  _eventType: string,
  data: string,
): ProviderStreamEvent | ProviderStreamEvent[] | null {
  try {
    const parsed = JSON.parse(data) as {
      choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
      usage?: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
        prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
        completion_tokens_details?: { reasoning_tokens?: number };
      };
    };

    // Usage-only chunk (sent when stream_options.include_usage is true)
    if (
      parsed.usage &&
      (!parsed.choices || parsed.choices.length === 0 || !parsed.choices[0]?.delta?.content)
    ) {
      return { type: 'usage', usage: openAIUsageToTokenUsage(parsed.usage) };
    }

    const choice = parsed.choices?.[0];
    if (!choice) return null;

    // Bedrock Mantle (and some gateways) put the last text delta on the same
    // chunk as finish_reason. Emit content first so callers still see deltas.
    const content = choice.delta?.content;
    const finishReason = choice.finish_reason;
    if (content && finishReason) {
      return [
        { type: 'content_delta', delta: content },
        { type: 'done', finishReason },
      ];
    }
    if (content) return { type: 'content_delta', delta: content };
    if (finishReason) return { type: 'done', finishReason };
    return null;
  } catch {
    return null;
  }
}

function parseAnthropicSSEChunk(eventType: string, data: string): ProviderStreamEvent | null {
  if (
    eventType !== 'content_block_delta' &&
    eventType !== 'message_delta' &&
    eventType !== 'message_start'
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;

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
