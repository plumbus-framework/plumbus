import {
  BedrockRuntimeClient,
  ConverseCommand,
  ConverseStreamCommand,
  InvokeModelCommand,
  type ContentBlock,
  type Message,
  type OutputConfig,
  type SystemContentBlock,
  type Tool,
  type ToolConfiguration,
  type ToolChoice,
  type ToolResultContentBlock,
  type ToolUseBlock,
} from '@aws-sdk/client-bedrock-runtime';
import type {
  AIImageDescriptor,
  AIImageInput,
  AIProviderAdapter,
  AITool,
  AIToolCall,
  AIToolChoice,
  ChatMessage,
  ContentPart,
  EmbeddingRequest,
  EmbeddingResponse,
  ListModelsFilter,
  ProviderModel,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamEvent,
  TokenUsage,
} from '@plumbus/core';
import { AIInvalidRequestError } from '@plumbus/core';
import { BEDROCK_DEFAULT_EMBEDDING_MODEL, type BedrockAdapterConfig } from './types.js';
import {
  createPricingStore,
  type BedrockPricingStore,
  normalizeBedrockModelId,
} from './pricing.js';

/** Converse `cachePoint` block (explicit prompt caching). */
const BEDROCK_CACHE_POINT = Object.freeze({ cachePoint: { type: 'default' as const } });

/**
 * `ProviderRequest.cache` (core 0.7.9+), resolved here rather than with a core
 * helper so the adapter still loads on earlier 0.7.x cores (which never set it).
 */
type PromptCacheOption = boolean | { system?: boolean; tools?: boolean; messages?: boolean };

interface PromptCacheSections {
  system: boolean;
  tools: boolean;
  messages: boolean;
}

/** `true` → system + tools; `false` / `undefined` / no section enabled → no marks. */
function resolvePromptCache(cache: PromptCacheOption | undefined): PromptCacheSections | undefined {
  if (cache === undefined || cache === false) return undefined;
  if (cache === true) return { system: true, tools: true, messages: false };
  const sections: PromptCacheSections = {
    system: cache.system === true,
    tools: cache.tools === true,
    messages: cache.messages === true,
  };
  return sections.system || sections.tools || sections.messages ? sections : undefined;
}

/**
 * Claude models that reject Converse `cachePoint` with a ValidationException.
 * Claude 3.5 Sonnet v2 is listed too: AWS lists its explicit caching as
 * Preview, which most accounts cannot use. Every newer Claude model accepts it,
 * so a deny-list stays correct as new ids ship. Matched as a prefix, so
 * `-v1:0` / `:0` suffixes are covered.
 */
const CLAUDE_WITHOUT_CACHE_POINT = [
  'anthropic.claude-3-haiku-20240307',
  'anthropic.claude-3-sonnet-20240229',
  'anthropic.claude-3-opus-20240229',
  'anthropic.claude-3-5-sonnet-20240620',
  'anthropic.claude-3-5-sonnet-20241022',
];

/**
 * Whether to emit `cachePoint` for a model id (any inference-profile prefix
 * such as `us.`, `jp.` or `us-gov.` stripped). Only Claude gets marks: Amazon
 * Nova caches implicitly and other families may reject the block. Skipped
 * marks leave the request valid.
 */
function supportsCachePoint(modelId: string): boolean {
  const id = modelId
    .trim()
    .toLowerCase()
    .replace(/^[a-z-]+\.(?=anthropic\.)/, '');
  if (!id.startsWith('anthropic.claude')) return false;
  return !CLAUDE_WITHOUT_CACHE_POINT.some((oldId) => id.startsWith(oldId));
}

function applyBedrockPromptCache(options: {
  modelId: string;
  request: ProviderRequest;
  messages: Message[];
  system: SystemContentBlock[] | undefined;
  toolConfig: ToolConfiguration | undefined;
}): {
  messages: Message[];
  system: SystemContentBlock[] | undefined;
  toolConfig: ToolConfiguration | undefined;
} {
  const cache = resolvePromptCache(options.request.cache);
  if (!cache || !supportsCachePoint(options.modelId)) {
    return {
      messages: options.messages,
      system: options.system,
      toolConfig: options.toolConfig,
    };
  }
  return {
    system: withBedrockSystemCache(options.system, cache),
    toolConfig: withBedrockToolsCache(options.toolConfig, cache),
    messages: withBedrockMessagesCache(options.messages, cache),
  };
}

function withBedrockSystemCache(
  system: SystemContentBlock[] | undefined,
  cache: PromptCacheSections,
): SystemContentBlock[] | undefined {
  if (!cache.system || !system || system.length === 0) return system;
  return [...system, { ...BEDROCK_CACHE_POINT } as SystemContentBlock];
}

function withBedrockToolsCache(
  toolConfig: ToolConfiguration | undefined,
  cache: PromptCacheSections,
): ToolConfiguration | undefined {
  if (!cache.tools || !toolConfig?.tools || toolConfig.tools.length === 0) return toolConfig;
  return {
    ...toolConfig,
    tools: [...toolConfig.tools, { ...BEDROCK_CACHE_POINT } as Tool],
  };
}

function withBedrockMessagesCache(messages: Message[], cache: PromptCacheSections): Message[] {
  if (!cache.messages || messages.length === 0) return messages;
  const lastIndex = messages.length - 1;
  const last = messages[lastIndex];
  if (!last) return messages;
  const content = [...(last.content ?? []), { ...BEDROCK_CACHE_POINT } as ContentBlock];
  const next = messages.slice();
  next[lastIndex] = { ...last, content };
  return next;
}

function combineAbort(
  userSignal: AbortSignal | undefined,
  timeoutSignal: AbortSignal,
): AbortSignal {
  if (!userSignal) return timeoutSignal;
  return AbortSignal.any([userSignal, timeoutSignal]);
}

/** The longest delay Node's timers keep: `AbortSignal.timeout` fires at once above it. */
const MAX_REQUEST_TIMEOUT_MS = 2_147_483_647;

/**
 * Returns `timeoutMs` when it is a usable request timeout; otherwise throws core's
 * `AIInvalidRequestError` (`reason: 'timeout_invalid'`) before any I/O, as core's OpenAI and
 * Anthropic adapters do. `AbortSignal.timeout` would throw a bare `RangeError` for `-1`, `1.5`
 * or `NaN`, end the request at once for `0`, and fire after 1 ms above 2 147 483 647.
 */
function checkedRequestTimeout(timeoutMs: number): number {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_REQUEST_TIMEOUT_MS) {
    throw new AIInvalidRequestError({
      reason: 'timeout_invalid',
      message: `AI request timeout must be a whole number of milliseconds from 1 to ${MAX_REQUEST_TIMEOUT_MS}; got ${String(timeoutMs)}`,
    });
  }
  return timeoutMs;
}

/**
 * One request's deadline: the caller's signal joined with the request's timeout
 * (`ProviderRequest.timeout`, else the adapter's `requestTimeout`).
 */
function requestDeadline(userSignal: AbortSignal | undefined, timeoutMs: number) {
  const timer = AbortSignal.timeout(timeoutMs);
  const signal = combineAbort(userSignal, timer);
  /** The timeout, not the caller, ended the request: the joined signal keeps the first reason. */
  const timedOut = () => timer.aborted && signal.reason === timer.reason;
  return {
    signal,
    timedOut,
    /**
     * The error to report. When the timeout, not the caller, ended the request: core's
     * `ProviderAPIError` with `timeoutMs`, built by shape (core recognises it with
     * `isProviderAPIError`). Not retryable — Bedrock may have billed the work, and asking again
     * with the same limit usually ends the same way. Decided by the signals, not the error's
     * shape: before the answer the AWS SDK throws an `AbortError`, but an event stream it cuts
     * off fails as a broken stream.
     */
    classify(err: unknown): Error {
      if (!timedOut()) return mapBedrockError(err);
      return Object.assign(
        new Error(`Bedrock request timed out after ${timeoutMs} ms`, { cause: err }),
        {
          name: 'ProviderAPIError',
          providerName: 'bedrock',
          retryable: false,
          attempts: 1,
          timeoutMs,
        },
      );
    },
  };
}

function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function mapUsage(
  raw:
    | {
        inputTokens?: number;
        outputTokens?: number;
        totalTokens?: number;
        cacheReadInputTokens?: number;
        cacheWriteInputTokens?: number;
      }
    | undefined,
): TokenUsage {
  if (!raw) return emptyUsage();
  const incomplete = raw.inputTokens == null || raw.outputTokens == null;
  const inputTokens = raw.inputTokens ?? 0;
  const outputTokens = raw.outputTokens ?? 0;
  const cacheRead = raw.cacheReadInputTokens ?? 0;
  const cacheWrite = raw.cacheWriteInputTokens ?? 0;
  const usage: TokenUsage = {
    inputTokens,
    outputTokens,
    // Bedrock reports cache tokens OUTSIDE `inputTokens`, so the fallback total
    // has to add them back in (AWS: total input = input + cacheRead + cacheWrite).
    totalTokens: raw.totalTokens ?? inputTokens + outputTokens + cacheRead + cacheWrite,
    ...(incomplete ? { incomplete } : {}),
  };
  if (raw.cacheReadInputTokens != null && raw.cacheReadInputTokens > 0) {
    usage.cachedInputTokens = raw.cacheReadInputTokens;
  }
  if (raw.cacheWriteInputTokens != null && raw.cacheWriteInputTokens > 0) {
    usage.cacheWriteTokens = raw.cacheWriteInputTokens;
  }
  return usage;
}

type RetryReport = ProviderRequest['onRetry'];

/** What the SDK's commands share, as far as adding a middleware goes. */
interface CommandWithMiddleware {
  middlewareStack: {
    add(
      middleware: (next: (args: any) => Promise<any>) => (args: any) => Promise<any>,
      options: { step: 'finalizeRequest'; priority: 'low'; name: string; override: boolean },
    ): void;
  };
}

/**
 * The AWS SDK retries by itself. This runs inside its retry loop, once per attempt, and reports
 * every attempt after the first before it is sent.
 */
function reportRetries<C extends CommandWithMiddleware>(command: C, onRetry: RetryReport): C {
  if (!onRetry) return command;
  let attempts = 0;
  let status: number | undefined;
  command.middlewareStack.add(
    (next) => async (args) => {
      attempts += 1;
      if (attempts > 1) await onRetry(status);
      try {
        return await next(args);
      } catch (err) {
        status = (err as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
          ?.httpStatusCode;
        throw err;
      }
    },
    { step: 'finalizeRequest', priority: 'low', name: 'plumbusReportRetries', override: true },
  );
  return command;
}

function mapBedrockError(err: unknown): Error {
  if (err instanceof Error) {
    const name = err.name;
    if (name === 'ValidationException' || name === 'AccessDeniedException') {
      return new Error(`Bedrock request failed (${name}): ${err.message}`, { cause: err });
    }
    return err;
  }
  return new Error(String(err));
}

/**
 * Map a Plumbus tool choice onto Converse. Returns `undefined` for `auto` /
 * unset so the field is omitted: `toolChoice` support is model-dependent on
 * Bedrock and sending an explicit `{ auto: {} }` makes models that only accept
 * `tools` reject the request, while omitting it is the same semantics.
 * `'none'` never reaches here — the caller omits `toolConfig` entirely.
 */
function toToolChoice(choice: AIToolChoice | undefined): ToolChoice | undefined {
  if (typeof choice === 'object' && choice?.type === 'function') {
    return { tool: { name: choice.function.name } };
  }
  return undefined;
}

function toBedrockTools(tools: AITool[]): Tool[] {
  return tools.map(
    (t) =>
      ({
        toolSpec: {
          name: t.name,
          description: t.description,
          inputSchema: { json: t.parameters },
        },
      }) as Tool,
  );
}

/** Shared Converse / ConverseStream toolConfig. `toolChoice: 'none'` omits tools. */
function buildToolConfig(request: ProviderRequest): ToolConfiguration | undefined {
  if (!request.tools || request.tools.length === 0) return undefined;
  if (request.toolChoice === 'none') return undefined;
  const config: ToolConfiguration = { tools: toBedrockTools(request.tools) };
  const toolChoice = toToolChoice(request.toolChoice);
  if (toolChoice) config.toolChoice = toolChoice;
  return config;
}

function parseToolUse(block: ToolUseBlock): AIToolCall {
  const id = block.toolUseId ?? `tool_${block.name ?? 'unknown'}`;
  const name = block.name ?? '';
  try {
    return {
      id,
      name,
      argumentsStatus: 'parsed',
      arguments: block.input ?? {},
    };
  } catch (err) {
    return {
      id,
      name,
      argumentsStatus: 'invalid',
      rawArguments: JSON.stringify(block.input ?? {}),
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

function assistantContentFromToolCalls(toolCalls: AIToolCall[]): ContentBlock[] {
  return toolCalls.map(
    (tc) =>
      ({
        toolUse: {
          toolUseId: tc.id,
          name: tc.name,
          input: tc.argumentsStatus === 'parsed' ? tc.arguments : {},
        },
      }) as ContentBlock,
  );
}

/** Converse rejects empty text blocks; a turn must carry something. */
const EMPTY_TEXT_PLACEHOLDER = '(no content)';

function toolResultBlock(msg: Extract<ChatMessage, { role: 'tool' }>): ContentBlock {
  const toolResult: ToolResultContentBlock = { text: msg.content || EMPTY_TEXT_PLACEHOLDER };
  return {
    toolResult: {
      toolUseId: msg.toolCallId,
      content: [toolResult],
    },
  } as ContentBlock;
}

/** Converse `image.format` for each image media type core sends. */
const BEDROCK_IMAGE_FORMAT = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
} as const;

/** Converse image block: `image.format` and the raw bytes in `source.bytes` (not base64). */
function imageBlock(image: AIImageInput): ContentBlock {
  const format = BEDROCK_IMAGE_FORMAT[image.mediaType];
  if (format === undefined) {
    // Core checks media types before dispatch; refuse rather than send a block Converse rejects.
    throw new AIInvalidRequestError({
      reason: 'image_media_type_unsupported',
      message: `Bedrock Converse does not accept image media type ${String(image.mediaType)}`,
    });
  }
  return { image: { format, source: { bytes: image.data } } } as ContentBlock;
}

/** A user turn's content as Converse blocks: text and image parts in order, never empty. */
function userContentBlocks(content: string | ContentPart[]): ContentBlock[] {
  if (typeof content === 'string') return [{ text: content || EMPTY_TEXT_PLACEHOLDER }];
  const blocks: ContentBlock[] = [];
  for (const part of content) {
    if (part.type === 'image') blocks.push(imageBlock(part));
    else if (part.text.length > 0) blocks.push({ text: part.text });
  }
  return blocks.length > 0 ? blocks : [{ text: EMPTY_TEXT_PLACEHOLDER }];
}

/**
 * Image-token estimate for the pre-call budget check (the ledger keeps Bedrock's reported usage):
 * Anthropic models follow Anthropic's rule (scaled to a 1568 px long edge and about 1600 tokens,
 * then width × height / 750); other models are estimated at width × height / 750 at full size.
 */
export function estimateBedrockImageTokens(image: AIImageDescriptor, modelId: string): number {
  const { width, height } = image;
  const anthropic = modelId.includes('anthropic.');
  const scale = anthropic
    ? Math.min(1, 1568 / Math.max(width, height), Math.sqrt((1600 * 750) / (width * height)))
    : 1;
  return Math.ceil((width * scale * (height * scale)) / 750);
}

function toBedrockMessages(request: ProviderRequest): Message[] {
  if (!request.messages || request.messages.length === 0) {
    const images = request.images ?? [];
    if (images.length === 0) {
      return [{ role: 'user', content: [{ text: request.prompt || EMPTY_TEXT_PLACEHOLDER }] }];
    }
    const content: ContentPart[] = images.map((image) => ({ type: 'image', ...image }));
    if (request.prompt) content.push({ type: 'text', text: request.prompt });
    return [{ role: 'user', content: userContentBlocks(content) }];
  }

  const messages: Message[] = [];
  for (let i = 0; i < request.messages.length; i++) {
    const msg = request.messages[i];
    if (!msg) continue;

    if (msg.role === 'tool') {
      // Converse requires every toolResult for one assistant turn to arrive in a
      // SINGLE following user message (and roles to alternate), while the core
      // tool loop emits one `tool` message per call. Coalesce the whole run —
      // otherwise parallel tool calls produce consecutive user turns with
      // partial result sets, which Bedrock rejects.
      const content: ContentBlock[] = [];
      while (i < request.messages.length) {
        const next = request.messages[i];
        if (next?.role !== 'tool') break;
        content.push(toolResultBlock(next));
        i++;
      }
      i--; // step back onto the last consumed entry for the outer loop
      messages.push({ role: 'user', content });
      continue;
    }

    if (msg.role === 'user') {
      messages.push({ role: 'user', content: userContentBlocks(msg.content) });
      continue;
    }

    const content: ContentBlock[] = [];
    if (msg.content) content.push({ text: msg.content });
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      content.push(...assistantContentFromToolCalls(msg.toolCalls));
    }
    messages.push({
      role: 'assistant',
      content: content.length > 0 ? content : [{ text: EMPTY_TEXT_PLACEHOLDER }],
    });
  }
  return messages;
}

/**
 * Modeled ConverseStream failures. They arrive as union members on the event
 * stream (never thrown), so they must be inspected explicitly.
 */
function streamEventError(event: {
  internalServerException?: { message?: string };
  modelStreamErrorException?: { message?: string };
  validationException?: { message?: string };
  throttlingException?: { message?: string };
  serviceUnavailableException?: { message?: string };
}): string | null {
  if (event.internalServerException) {
    return `Bedrock request failed (InternalServerException): ${event.internalServerException.message ?? 'stream terminated by service'}`;
  }
  if (event.modelStreamErrorException) {
    return `Bedrock request failed (ModelStreamErrorException): ${event.modelStreamErrorException.message ?? 'stream terminated by service'}`;
  }
  if (event.validationException) {
    return `Bedrock request failed (ValidationException): ${event.validationException.message ?? 'stream terminated by service'}`;
  }
  if (event.throttlingException) {
    return `Bedrock request failed (ThrottlingException): ${event.throttlingException.message ?? 'stream terminated by service'}`;
  }
  if (event.serviceUnavailableException) {
    return `Bedrock request failed (ServiceUnavailableException): ${event.serviceUnavailableException.message ?? 'stream terminated by service'}`;
  }
  return null;
}

const serializedBedrockSchemaCache = new WeakMap<Record<string, unknown>, string>();

function serializeBedrockSchema(schema: Record<string, unknown>): string {
  const cached = serializedBedrockSchemaCache.get(schema);
  if (cached !== undefined) return cached;
  const serialized = JSON.stringify(schema);
  serializedBedrockSchemaCache.set(schema, serialized);
  return serialized;
}

/**
 * Converse `outputConfig.textFormat` for provider-side structured outputs.
 *
 * Opt-in (`structuredOutputs: 'native'`): support is model-dependent, and a
 * model that does not accept `outputConfig` fails the whole request, so the
 * default stays on core's validate-and-repair path. Returns undefined when the
 * caller did not ask for a schema.
 */
function buildOutputConfig(
  request: ProviderRequest,
  mode: 'off' | 'native',
): OutputConfig | undefined {
  if (mode !== 'native') return undefined;
  if (!request.responseSchema) return undefined;
  // The tool transport routes the schema through toolConfig instead; forwarding
  // both would double-constrain the response.
  if (request.structuredOutputTransport === 'tool') return undefined;
  return {
    textFormat: {
      type: 'json_schema',
      structure: {
        // Converse takes the schema as a JSON *string*, not an object.
        jsonSchema: { name: 'response', schema: serializeBedrockSchema(request.responseSchema) },
      },
    },
  };
}

const COHERE_MODEL_RE = /(^|\.)cohere\./i;
const COHERE_MAX_BATCH_SIZE = 96;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function isCohereEmbeddingModel(modelId: string): boolean {
  return COHERE_MODEL_RE.test(modelId);
}

/**
 * InvokeModel embedding request body. Titan takes one text per call
 * (`inputText`); Cohere takes a batch (up to 96 texts) plus an `input_type` discriminator.
 */
function embeddingBody(modelId: string, text: string, inputType: string): Record<string, unknown> {
  if (isCohereEmbeddingModel(modelId)) {
    return { texts: [text], input_type: inputType };
  }
  return { inputText: text };
}

/** Titan returns `embedding`; Cohere returns `embeddings` (one per input text). */
function parseEmbeddingResponse(body: unknown): { embedding: number[]; tokens: number } {
  const parsed = JSON.parse(textDecoder.decode(body as Uint8Array)) as {
    embedding?: number[];
    embeddings?: number[][] | { float?: number[][] };
    inputTextTokenCount?: number;
  };
  if (parsed.embedding) {
    return { embedding: parsed.embedding, tokens: parsed.inputTextTokenCount ?? 0 };
  }
  const cohere = Array.isArray(parsed.embeddings) ? parsed.embeddings : parsed.embeddings?.float;
  const first = cohere?.[0];
  if (first) {
    return { embedding: first, tokens: parsed.inputTextTokenCount ?? 0 };
  }
  throw new Error('Bedrock embedding response missing embedding vector');
}

function parseCohereBatchEmbeddingResponse(
  body: unknown,
  expectedCount: number,
): { embeddings: number[][]; tokens: number } {
  const parsed = JSON.parse(textDecoder.decode(body as Uint8Array)) as {
    embeddings?: number[][] | { float?: number[][] };
    inputTextTokenCount?: number;
  };
  const cohere = Array.isArray(parsed.embeddings) ? parsed.embeddings : parsed.embeddings?.float;
  if (!Array.isArray(cohere) || cohere.length < expectedCount) {
    throw new Error('Bedrock embedding response missing embedding vectors');
  }
  return {
    embeddings: cohere.slice(0, expectedCount),
    tokens: parsed.inputTextTokenCount ?? 0,
  };
}

function extractTextAndTools(content: ContentBlock[] | undefined): {
  text: string;
  toolCalls: AIToolCall[];
} {
  let text = '';
  const toolCalls: AIToolCall[] = [];
  for (const block of content ?? []) {
    if (block.text) text += block.text;
    if (block.toolUse) toolCalls.push(parseToolUse(block.toolUse));
  }
  return { text, toolCalls };
}

function mapStopReason(reason: string | undefined): string {
  switch (reason) {
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
    // Ran out of room, same class as max_tokens for callers.
    case 'model_context_window_exceeded':
      return 'length';
    // Core normalizes 'content_filter'/'refusal' to 'refusal'; the Converse
    // spellings would otherwise fall through to 'other' and look like an
    // unknown state rather than a blocked response.
    case 'content_filtered':
    case 'guardrail_intervened':
      return 'refusal';
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    default:
      return reason ?? 'stop';
  }
}

function filterModels(
  entries: Array<{
    id: string;
    rate: { inputPerMTok: number; outputPerMTok: number; kind?: string };
  }>,
  filter: ListModelsFilter | undefined,
): ProviderModel[] {
  const joined: ProviderModel[] = entries.map((e) => ({
    id: e.id,
    provider: 'bedrock',
    kind: (e.rate.kind as ProviderModel['kind']) ?? 'unknown',
    inputPerMTok: e.rate.inputPerMTok,
    outputPerMTok: e.rate.outputPerMTok,
  }));
  if (!filter?.kind) return joined;
  const allowed = new Set(Array.isArray(filter.kind) ? filter.kind : [filter.kind]);
  return joined.filter((m) => m.kind !== 'unknown' && allowed.has(m.kind as never));
}

/**
 * Create an Amazon Bedrock {@link AIProviderAdapter}.
 *
 * Sync factory: pricing warms on first request (or immediately if you call
 * the returned adapter after awaiting a manual warm — see package docs).
 * When `pricingFilePath` is set, auto-download is skipped.
 */
export function createBedrockAdapter(config: BedrockAdapterConfig): AIProviderAdapter {
  const defaultModel = config.defaultModel ?? 'anthropic.claude-sonnet-4-5-20250929-v1:0';
  const defaultEmbeddingModel = config.defaultEmbeddingModel ?? BEDROCK_DEFAULT_EMBEDDING_MODEL;
  const defaultTimeout = config.requestTimeout ?? 120_000;
  const embedConcurrency = Math.max(1, config.embedConcurrency ?? 4);
  const inputType = config.embeddingInputType ?? 'search_document';
  const structuredOutputs = config.structuredOutputs ?? 'off';

  const client =
    config.runtimeClient ??
    new BedrockRuntimeClient({
      region: config.region,
      credentials: config.credentials,
      endpoint: config.endpoint,
    });

  const pricing: BedrockPricingStore =
    config.pricingStore ??
    createPricingStore({
      region: config.region,
      pricingFilePath: config.pricingFilePath,
      pricingCacheTtlMs: config.pricingCacheTtlMs,
      pricingRefreshTimeoutMs: config.pricingRefreshTimeoutMs,
    });

  const shouldWarmOnCreate = config.warmPricingOnCreate !== false && config.pricingStore == null;
  if (shouldWarmOnCreate) {
    // Kick off warm without blocking factory; methods await the same promise.
    void pricing.warm().catch((err) => {
      console.warn(
        `[plumbus/ai-bedrock] pricing warm failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  async function ensurePricing(): Promise<void> {
    // Always warm before inference / listModels so file mode and auto-download
    // work even when warmPricingOnCreate is false (tests / smokes).
    try {
      await pricing.warm();
    } catch (err) {
      if (config.pricingFilePath) {
        throw err instanceof Error
          ? err
          : new Error(`Failed to load Bedrock pricing file: ${String(err)}`);
      }
      // Auto-download failures already warn inside the store.
    }
  }

  return {
    name: 'bedrock',
    reportsRetries: true,
    defaultEmbeddingModel,
    capabilities: {
      tools: true,
      streamingTools: true,
      parallelToolCalls: true,
      parallelToolCallControl: false,
      namedToolChoice: true,
      imageInput: true,
      // Converse: at most 20 images, each at most 3.75 MB.
      imageInputLimits: { maxImages: 20, maxImageBytes: 3_750_000 },
    },

    estimateImageInputTokens(image, model) {
      return estimateBedrockImageTokens(image, model);
    },

    async complete(request: ProviderRequest): Promise<ProviderResponse> {
      const timeoutMs = checkedRequestTimeout(request.timeout ?? defaultTimeout);
      await ensurePricing();
      const modelId = request.model ?? defaultModel;
      const rawMessages = toBedrockMessages(request);
      const rawSystem: SystemContentBlock[] | undefined = request.system
        ? [{ text: request.system }]
        : undefined;
      const rawToolConfig: ToolConfiguration | undefined = buildToolConfig(request);
      const { messages, system, toolConfig } = applyBedrockPromptCache({
        modelId,
        request,
        messages: rawMessages,
        system: rawSystem,
        toolConfig: rawToolConfig,
      });

      const inferenceConfig: { maxTokens?: number; temperature?: number } = {};
      if (request.maxTokens != null) inferenceConfig.maxTokens = request.maxTokens;
      if (request.temperature != null) inferenceConfig.temperature = request.temperature;

      const deadline = requestDeadline(request.signal, timeoutMs);
      try {
        const out = await client.send(
          reportRetries(
            new ConverseCommand({
              modelId,
              messages,
              system,
              inferenceConfig:
                Object.keys(inferenceConfig).length > 0 ? inferenceConfig : undefined,
              toolConfig,
              outputConfig: buildOutputConfig(request, structuredOutputs),
            }),
            request.onRetry,
          ),
          { abortSignal: deadline.signal },
        );

        const { text, toolCalls } = extractTextAndTools(out.output?.message?.content);
        const usage = mapUsage(out.usage);
        const finishReason = mapStopReason(out.stopReason);
        const cost = pricing.calculateCost(modelId, usage);

        const response: ProviderResponse = {
          content: text,
          model: modelId,
          usage,
          finishReason,
        };
        // Left unset when no rate is known so core falls back instead of
        // recording unpriced spend as $0.
        if (cost != null) response.cost = cost;
        if (toolCalls.length > 0) {
          response.toolCalls = toolCalls;
        }
        return response;
      } catch (err) {
        throw deadline.classify(err);
      }
    },

    async *stream(request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
      const timeoutMs = checkedRequestTimeout(request.timeout ?? defaultTimeout);
      await ensurePricing();
      const modelId = request.model ?? defaultModel;
      const rawMessages = toBedrockMessages(request);
      const rawSystem: SystemContentBlock[] | undefined = request.system
        ? [{ text: request.system }]
        : undefined;
      const inferenceConfig: { maxTokens?: number; temperature?: number } = {};
      if (request.maxTokens != null) inferenceConfig.maxTokens = request.maxTokens;
      if (request.temperature != null) inferenceConfig.temperature = request.temperature;
      const rawToolConfig = buildToolConfig(request);
      const { messages, system, toolConfig } = applyBedrockPromptCache({
        modelId,
        request,
        messages: rawMessages,
        system: rawSystem,
        toolConfig: rawToolConfig,
      });

      let usage = emptyUsage();
      let finishReason = 'stop';
      const toolCalls: AIToolCall[] = [];
      /** Accumulate streamed tool-use input JSON by content-block index. */
      const toolInputByIndex = new Map<number, { id: string; name: string; raw: string }>();

      /** Whether the stream reached `messageStop`, i.e. the model finished its answer. */
      let stopped = false;
      const deadline = requestDeadline(request.signal, timeoutMs);
      try {
        const out = await client.send(
          reportRetries(
            new ConverseStreamCommand({
              modelId,
              messages,
              system,
              inferenceConfig:
                Object.keys(inferenceConfig).length > 0 ? inferenceConfig : undefined,
              toolConfig,
              outputConfig: buildOutputConfig(request, structuredOutputs),
            }),
            request.onRetry,
          ),
          { abortSignal: deadline.signal },
        );

        if (!out.stream) {
          yield { type: 'error', error: 'Bedrock ConverseStream returned no stream' };
          return;
        }

        for await (const event of out.stream) {
          // ConverseStream models its failures as members of the event union
          // rather than throwing, so an unhandled one would end the loop and be
          // reported as a clean `done` with truncated content.
          const streamError = streamEventError(event);
          if (streamError) {
            yield { type: 'error', error: streamError };
            return;
          }
          if (event.contentBlockDelta?.delta?.text) {
            yield { type: 'content_delta', delta: event.contentBlockDelta.delta.text };
          }
          const blockIndex = event.contentBlockStart?.contentBlockIndex;
          if (event.contentBlockStart?.start?.toolUse) {
            const tu = event.contentBlockStart.start.toolUse;
            const id = tu.toolUseId ?? `tool_${tu.name ?? 'unknown'}`;
            const name = tu.name ?? '';
            const idx = blockIndex ?? toolInputByIndex.size;
            toolInputByIndex.set(idx, { id, name, raw: '' });
          }
          if (event.contentBlockDelta?.delta?.toolUse?.input != null) {
            const idx = event.contentBlockDelta.contentBlockIndex ?? -1;
            const entry = toolInputByIndex.get(idx);
            if (entry) {
              entry.raw += String(event.contentBlockDelta.delta.toolUse.input);
            }
          }
          if (event.contentBlockStop && event.contentBlockStop.contentBlockIndex != null) {
            const entry = toolInputByIndex.get(event.contentBlockStop.contentBlockIndex);
            if (entry) {
              try {
                toolCalls.push({
                  id: entry.id,
                  name: entry.name,
                  argumentsStatus: 'parsed',
                  arguments: entry.raw ? (JSON.parse(entry.raw) as Record<string, unknown>) : {},
                });
              } catch (err) {
                toolCalls.push({
                  id: entry.id,
                  name: entry.name,
                  argumentsStatus: 'invalid',
                  rawArguments: entry.raw,
                  parseError: err instanceof Error ? err.message : String(err),
                });
              }
              toolInputByIndex.delete(event.contentBlockStop.contentBlockIndex);
            }
          }
          if (event.metadata?.usage) {
            usage = mapUsage(event.metadata.usage);
            yield { type: 'usage', usage };
          }
          if (event.messageStop) stopped = true;
          if (event.messageStop?.stopReason) {
            finishReason = mapStopReason(event.messageStop.stopReason);
          }
        }
        // A stream the timeout cut off may just end: report the timeout, not a truncated answer.
        if (!stopped && deadline.timedOut()) throw deadline.signal.reason;

        // Flush any tool starts that never got a contentBlockStop (name-only stubs).
        for (const entry of toolInputByIndex.values()) {
          if (!toolCalls.some((t) => t.id === entry.id)) {
            toolCalls.push({
              id: entry.id,
              name: entry.name,
              argumentsStatus: 'parsed',
              arguments: {},
            });
          }
        }

        const cost = pricing.calculateCost(modelId, usage);
        const done: ProviderStreamEvent = {
          type: 'done',
          usage,
          finishReason,
        };
        if (cost != null) done.cost = cost;
        if (toolCalls.length > 0) done.toolCalls = toolCalls;
        yield done;
      } catch (err) {
        yield {
          type: 'error',
          error: deadline.classify(err).message,
          cause: err,
        };
      }
    },

    async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
      const timeoutMs = checkedRequestTimeout(request.timeout ?? defaultTimeout);
      // An already-cancelled request loads no pricing and calls nothing.
      request.signal?.throwIfAborted();
      await ensurePricing();
      const modelId = request.model ?? defaultEmbeddingModel;
      const embeddings: number[][] = new Array<number[]>(request.texts.length);
      let totalTokens = 0;

      async function embedOne(text: string, index: number): Promise<void> {
        // Each InvokeModel call is one request and gets the whole timeout; the caller's
        // signal aborts every one in flight.
        const deadline = requestDeadline(request.signal, timeoutMs);
        const out = await client
          .send(
            reportRetries(
              new InvokeModelCommand({
                modelId,
                contentType: 'application/json',
                accept: 'application/json',
                body: textEncoder.encode(JSON.stringify(embeddingBody(modelId, text, inputType))),
              }),
              request.onRetry,
            ),
            { abortSignal: deadline.signal },
          )
          .catch((err: unknown) => {
            throw deadline.classify(err);
          });
        const parsed = parseEmbeddingResponse(out.body);
        embeddings[index] = parsed.embedding;
        totalTokens += parsed.tokens;
      }

      async function embedCohereBatch(texts: string[], startIndex: number): Promise<void> {
        const deadline = requestDeadline(request.signal, timeoutMs);
        const out = await client
          .send(
            reportRetries(
              new InvokeModelCommand({
                modelId,
                contentType: 'application/json',
                accept: 'application/json',
                body: textEncoder.encode(JSON.stringify({ texts, input_type: inputType })),
              }),
              request.onRetry,
            ),
            { abortSignal: deadline.signal },
          )
          .catch((err: unknown) => {
            throw deadline.classify(err);
          });
        const parsed = parseCohereBatchEmbeddingResponse(out.body, texts.length);
        for (let offset = 0; offset < parsed.embeddings.length; offset += 1) {
          const vec = parsed.embeddings[offset];
          if (vec) embeddings[startIndex + offset] = vec;
        }
        totalTokens += parsed.tokens;
      }

      try {
        if (isCohereEmbeddingModel(modelId)) {
          // Cohere accepts up to 96 texts per InvokeModel call.
          const batches: Array<{ texts: string[]; startIndex: number }> = [];
          for (let i = 0; i < request.texts.length; i += COHERE_MAX_BATCH_SIZE) {
            batches.push({
              texts: request.texts.slice(i, i + COHERE_MAX_BATCH_SIZE),
              startIndex: i,
            });
          }
          let cursor = 0;
          const workers = Math.min(embedConcurrency, batches.length);
          await Promise.all(
            Array.from({ length: workers }, async () => {
              while (cursor < batches.length) {
                // Once the caller cancels, no further batch is sent.
                request.signal?.throwIfAborted();
                const batch = batches[cursor++];
                if (!batch) break;
                await embedCohereBatch(batch.texts, batch.startIndex);
              }
            }),
          );
        } else {
          // Titan accepts one text per InvokeModel call, so a corpus ingest is N
          // round trips — run a bounded number concurrently while keeping output
          // order aligned with `request.texts`.
          const queue = request.texts.map((text, index) => ({ text, index }));
          let cursor = 0;
          const workers = Math.min(embedConcurrency, queue.length);
          await Promise.all(
            Array.from({ length: workers }, async () => {
              while (cursor < queue.length) {
                // Once the caller cancels, no further text is sent.
                request.signal?.throwIfAborted();
                const item = queue[cursor++];
                if (!item) break;
                await embedOne(item.text, item.index);
              }
            }),
          );
        }
      } catch (err) {
        // The caller's reason from the check above, as raised (an already-aborted signal
        // rejects the same way); mapping would turn a non-Error reason into a new Error.
        if (request.signal?.aborted && err === request.signal.reason) throw err;
        throw mapBedrockError(err);
      }

      const cost = pricing.calculateCost(modelId, {
        inputTokens: totalTokens,
        outputTokens: 0,
      });

      const response: EmbeddingResponse = {
        embeddings,
        model: modelId,
        usage: { totalTokens },
      };
      if (cost != null) response.cost = cost;
      return response;
    },

    async listModels(filter?: ListModelsFilter): Promise<ProviderModel[]> {
      // Contract (AIProviderAdapter): never throw — warn once and return [].
      // Inference still fails loudly on a bad pricing file; only discovery is
      // degraded, since a missing rate is not a reason to break model listing.
      try {
        await ensurePricing();
      } catch (err) {
        console.warn(
          `[plumbus/ai-bedrock] listModels could not load pricing: ${err instanceof Error ? err.message : String(err)}`,
        );
        return [];
      }
      const entries = pricing.listRates().map(({ id, rate }) => ({
        id,
        rate: {
          inputPerMTok: rate.inputPerMTok,
          outputPerMTok: rate.outputPerMTok,
          kind: rate.kind,
        },
      }));
      // Prefer family keys (dedupe versioned duplicates from file).
      const byFamily = new Map<string, (typeof entries)[number]>();
      for (const e of entries) {
        const family = normalizeBedrockModelId(e.id);
        if (!byFamily.has(family)) byFamily.set(family, { ...e, id: family });
      }
      return filterModels([...byFamily.values()], filter);
    },
  };
}
