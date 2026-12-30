// ── Bounded Provider-Native Tool Loop ──
// Runs a provider tool-calling conversation to a non-tool final answer:
// each round asks the model (with tools), executes the returned tool calls,
// feeds observations back, and repeats until the model answers or the round
// budget is exhausted. On exhaustion it makes ONE final request that omits
// BOTH `tools` and `toolChoice` (C2 — never toolChoice:'none'), then returns
// that flat final result. This is the CORE loop (maxRounds default 8, hard
// cap 20). @plumbus/chat MUST NOT call this loop — it runs its own tool loop
// with maxToolRounds default 5 (C10).

import type {
  AICostContext,
  AIFinalGenerateResult,
  AIService,
  AITokenUsage,
} from '../types/context.js';
import type {
  AIPromptCacheOption,
  AITool,
  AIToolCall,
  AIToolChoice,
  AIToolExecutionOptions,
  ChatMessage,
} from './provider.js';

/** Observation code emitted (never executed) for a provider tool call whose arguments could not be parsed (§6.4). */
const TOOL_ARGUMENTS_INVALID_CODE = 'tool_arguments_invalid';
/** Observation code emitted when a parsed tool call's executor throws. Internal error detail is NEVER serialized. */
const TOOL_EXECUTION_FAILED_CODE = 'tool_execution_failed';

/** Default round budget when the caller omits `maxRounds` (C10). */
const DEFAULT_MAX_ROUNDS = 8;
/** Hard ceiling on rounds regardless of caller input (C10). */
const HARD_MAX_ROUNDS = 20;
/** Default observation byte cap when the caller omits `maxObservationBytes`. */
const DEFAULT_MAX_OBSERVATION_BYTES = 8192;
/** Floor for the observation byte cap so the smallest valid-JSON envelope always fits. */
const MIN_MAX_OBSERVATION_BYTES = 512;

export interface RunToolLoopParams {
  /** Registered prompt NAME (C8), not prompt text. */
  prompt: string;
  input: Record<string, unknown>;
  messages?: ChatMessage[];
  tools: AITool[];
  toolChoice?: AIToolChoice;
  toolExecution?: AIToolExecutionOptions;
  /** Executor only ever receives parsed calls; invalid-argument calls are never executed (§6.4, §7.7). */
  execute: (call: Extract<AIToolCall, { argumentsStatus: 'parsed' }>) => Promise<unknown>;
  formatObservation?: (args: {
    call: AIToolCall;
    outcome: { ok: true; value: unknown } | { ok: false; code: string; error?: unknown };
  }) => string;
  /** Default 8; hard maximum 20 (C10). Chat MUST NOT call this loop (chat uses maxToolRounds default 5). */
  maxRounds?: number;
  /** Observation byte cap; truncation preserves a valid JSON envelope. */
  maxObservationBytes?: number;
  signal?: AbortSignal;
  costContext?: AICostContext;
  seed?: number;
  /**
   * Provider request timeout in ms for every round, the final request included (each gets its
   * own); overrides the prompt's `model.timeoutMs`, as on `generateWithUsage`.
   */
  timeoutMs?: number;
  /** Prompt caching (Anthropic / Bedrock marks, OpenAI `key` / `ttl`), forwarded to every round and the final request. */
  cache?: AIPromptCacheOption;
}

export interface RunToolLoopResult<T = Record<string, unknown>> {
  /** Loop resolves to a non-tool final. C2: after exhausting rounds, the ONE final request
   *  OMITS BOTH `tools` and `toolChoice` (never toolChoice:'none'). */
  final: AIFinalGenerateResult<T>;
  messages: ChatMessage[];
  rounds: number;
  aggregatedUsage: AITokenUsage;
  aggregatedCost: number;
  aggregatedCostAvailable?: boolean;
}

let fallbackEncoder: TextEncoder | undefined;

/** UTF-8 byte length of a string. */
function byteLength(value: string): number {
  if (typeof Buffer !== 'undefined') {
    return Buffer.byteLength(value, 'utf8');
  }
  if (!fallbackEncoder) {
    fallbackEncoder = new TextEncoder();
  }
  return fallbackEncoder.encode(value).length;
}

/**
 * JSON.stringify that never throws on cyclic references (replaced with the
 * string "[Circular]") or BigInt values (rendered as their decimal string).
 * Duplicate non-cyclic object references (DAG siblings) serialize normally.
 * Uses native JSON.stringify semantics for Date (ISO), toJSON, and
 * function/symbol omission so output is always valid JSON.
 * A top-level `undefined` serializes to "null".
 */
export function safeJsonStringify(value: unknown): string {
  if (value === undefined) return 'null';
  const seen = new Set<object>();

  function serialize(val: unknown): string {
    if (val === undefined) return 'null';
    if (val === null || typeof val !== 'object') {
      if (typeof val === 'bigint') return JSON.stringify(val.toString());
      const encoded = JSON.stringify(val);
      return encoded ?? 'null';
    }
    if (seen.has(val)) return '"[Circular]"';

    const toJson = (val as { toJSON?: unknown }).toJSON;
    if (typeof toJson === 'function') {
      seen.add(val);
      try {
        return serialize(toJson.call(val));
      } finally {
        seen.delete(val);
      }
    }

    seen.add(val);
    try {
      if (Array.isArray(val)) {
        const len = val.length;
        const parts: string[] = new Array(len);
        for (let i = 0; i < len; i++) {
          const el = val[i];
          if (el === undefined || typeof el === 'function' || typeof el === 'symbol') {
            parts[i] = 'null';
          } else {
            parts[i] = serialize(el);
          }
        }
        return `[${parts.join(',')}]`;
      }

      const record = val as Record<string, unknown>;
      const keys = Object.keys(record);
      const parts: string[] = [];
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i] as string;
        // Reuse the `toJSON` value already read above so an enumerable
        // non-callable `toJSON` getter is never invoked twice.
        const prop = key === 'toJSON' ? toJson : record[key];
        if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
          continue;
        }
        parts.push(`${JSON.stringify(key)}:${serialize(prop)}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      seen.delete(val);
    }
  }

  try {
    return serialize(value);
  } catch {
    return 'null';
  }
}

function isSplitSurrogateBoundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return false;
  const prev = text.charCodeAt(index - 1);
  const next = text.charCodeAt(index);
  return prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

/**
 * Find the longest UTF-16 prefix of `text` (never splitting a surrogate pair)
 * whose `JSON.stringify(...)` encoding fits within `maxEncodedBytes` UTF-8 bytes.
 */
function encodeTruncatedJsonString(text: string, maxEncodedBytes: number): string {
  if (maxEncodedBytes <= 2) return '""';
  const full = JSON.stringify(text);
  if (byteLength(full) <= maxEncodedBytes) return full;

  // Each UTF-16 code unit encodes to at least 1 byte inside JSON quotes.
  let lo = 0;
  let hi = Math.min(text.length, maxEncodedBytes - 2);
  let best = '""';

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const candidateLen = isSplitSurrogateBoundary(text, mid) ? mid - 1 : mid;
    const encoded = JSON.stringify(text.slice(0, candidateLen));
    if (byteLength(encoded) <= maxEncodedBytes) {
      best = encoded;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return best;
}

/**
 * Water-fill UTF-8 byte budgets across `fields` so short fields (e.g. tool name
 * or error code) stay intact while oversized fields (e.g. a 512-char `callId`
 * or `resultPreview`) share the remaining budget without exceeding `totalBudget`.
 */
function encodeBoundedJsonFields(fields: string[], totalBudget: number): string[] {
  const items = fields.map((text, index) => {
    const full = JSON.stringify(text);
    return { index, text, full, fullBytes: byteLength(full) };
  });
  items.sort((a, b) => a.fullBytes - b.fullBytes);

  const encoded = new Array<string>(fields.length);
  let remainingBudget = totalBudget;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as (typeof items)[number];
    const remainingCount = items.length - i;
    const share = Math.floor(remainingBudget / remainingCount);
    if (item.fullBytes <= share) {
      encoded[item.index] = item.full;
      remainingBudget -= item.fullBytes;
    } else {
      const truncated = encodeTruncatedJsonString(item.text, share);
      encoded[item.index] = truncated;
      remainingBudget -= byteLength(truncated);
    }
  }
  return encoded;
}

/**
 * Default observation: a `{ type:'untrusted_tool_result', ... }` envelope that
 * is ALWAYS valid JSON, cycle-safe, BigInt-safe, and bounded to `maxBytes`.
 * Failure observations carry only a generic `code` — internal error detail is
 * never serialized into the transcript. Oversized successful results are
 * downgraded to a `{ truncated:true, resultPreview:<string> }` envelope that
 * still parses as JSON. If the header fields themselves exceed `maxBytes`,
 * oversized header fields are truncated safely so the envelope never exceeds
 * `maxBytes`.
 */
function defaultFormatObservation(
  args: {
    call: AIToolCall;
    outcome: { ok: true; value: unknown } | { ok: false; code: string; error?: unknown };
  },
  maxBytes: number,
): string {
  const cap = Math.max(maxBytes, MIN_MAX_OBSERVATION_BYTES);
  const header = {
    type: 'untrusted_tool_result' as const,
    toolCallId: args.call.id,
    name: args.call.name,
  };

  if (!args.outcome.ok) {
    // Error detail (args.outcome.error) is intentionally NOT serialized.
    const full = safeJsonStringify({ ...header, ok: false, code: args.outcome.code });
    if (byteLength(full) <= cap) return full;

    const skeletonBytes = byteLength(
      '{"type":"untrusted_tool_result","toolCallId":,"name":,"ok":false,"code":,"truncated":true}',
    );
    const [encId, encName, encCode] = encodeBoundedJsonFields(
      [args.call.id, args.call.name, args.outcome.code],
      cap - skeletonBytes,
    );
    return `{"type":"untrusted_tool_result","toolCallId":${encId},"name":${encName},"ok":false,"code":${encCode},"truncated":true}`;
  }

  const value = args.outcome.value;
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    const omitted = safeJsonStringify({ ...header, ok: true });
    if (byteLength(omitted) <= cap) return omitted;

    const skeletonBytes = byteLength(
      '{"type":"untrusted_tool_result","toolCallId":,"name":,"ok":true,"truncated":true}',
    );
    const [encId, encName] = encodeBoundedJsonFields(
      [args.call.id, args.call.name],
      cap - skeletonBytes,
    );
    return `{"type":"untrusted_tool_result","toolCallId":${encId},"name":${encName},"ok":true,"truncated":true}`;
  }

  const raw = safeJsonStringify(value);
  const okEnvelope = safeJsonStringify({ ...header, ok: true });
  const okPrefix = okEnvelope.slice(0, -1);
  // `,"result":` (10 bytes) + `}` (1 byte) = 11 ASCII bytes
  if (byteLength(okPrefix) + 11 + byteLength(raw) <= cap) {
    return `${okPrefix},"result":${raw}}`;
  }

  const truncPrefix = `${okPrefix},"truncated":true,"resultPreview":`;
  const prefixBytes = byteLength(truncPrefix);
  // If header fits with room for at least `""}` (3 ASCII bytes), preserve header verbatim.
  if (prefixBytes + 3 <= cap) {
    const encodedPreview = encodeTruncatedJsonString(raw, cap - prefixBytes - 1);
    return `${truncPrefix}${encodedPreview}}`;
  }

  // Header itself exceeded `cap`: bound header fields and `resultPreview` together.
  const skeletonBytes = byteLength(
    '{"type":"untrusted_tool_result","toolCallId":,"name":,"ok":true,"truncated":true,"resultPreview":}',
  );
  const [encId, encName, encPreview] = encodeBoundedJsonFields(
    [args.call.id, args.call.name, raw],
    cap - skeletonBytes,
  );
  return `{"type":"untrusted_tool_result","toolCallId":${encId},"name":${encName},"ok":true,"truncated":true,"resultPreview":${encPreview}}`;
}

/** Add one provider usage record into the running aggregate (mutates `acc`). */
function addUsage(acc: AITokenUsage, next: AITokenUsage): void {
  acc.inputTokens += next.inputTokens;
  acc.outputTokens += next.outputTokens;
  acc.totalTokens += next.totalTokens;
  if (next.cachedInputTokens != null) {
    acc.cachedInputTokens = (acc.cachedInputTokens ?? 0) + next.cachedInputTokens;
  }
  if (next.cacheWriteTokens != null) {
    acc.cacheWriteTokens = (acc.cacheWriteTokens ?? 0) + next.cacheWriteTokens;
  }
  if (next.reasoningTokens != null) {
    acc.reasoningTokens = (acc.reasoningTokens ?? 0) + next.reasoningTokens;
  }
}

/**
 * Run the bounded provider-native tool loop against `ai.generateWithUsage`.
 * `outputValidation:'none'` is passed on every request — tool rounds do NOT
 * validate against a prompt output schema.
 */
export async function runToolLoop<T extends Record<string, any> = Record<string, unknown>>(
  ai: AIService,
  params: RunToolLoopParams,
): Promise<RunToolLoopResult<T>> {
  const maxRounds = Math.max(1, Math.min(params.maxRounds ?? DEFAULT_MAX_ROUNDS, HARD_MAX_ROUNDS));
  const maxObservationBytes = Math.max(
    params.maxObservationBytes ?? DEFAULT_MAX_OBSERVATION_BYTES,
    MIN_MAX_OBSERVATION_BYTES,
  );
  // Custom formatter is trusted to bound its own output; the default enforces the cap.
  const formatObservation =
    params.formatObservation ??
    ((a: {
      call: AIToolCall;
      outcome: { ok: true; value: unknown } | { ok: false; code: string; error?: unknown };
    }) => defaultFormatObservation(a, maxObservationBytes));

  // Copy the caller's history — the loop never mutates the input array.
  const messages: ChatMessage[] = params.messages ? [...params.messages] : [];
  const aggregatedUsage: AITokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let aggregatedCost = 0;
  let aggregatedCostAvailable = true;

  for (let round = 1; round <= maxRounds; round++) {
    const result = await ai.generateWithUsage<T>({
      prompt: params.prompt,
      input: params.input,
      messages,
      tools: params.tools,
      toolChoice: params.toolChoice,
      toolExecution: params.toolExecution,
      outputValidation: 'none',
      signal: params.signal,
      costContext: params.costContext,
      seed: params.seed,
      timeoutMs: params.timeoutMs,
      cache: params.cache,
    });
    addUsage(aggregatedUsage, result.usage);
    aggregatedCost += result.cost ?? 0;
    aggregatedCostAvailable =
      aggregatedCostAvailable && result.costAvailable !== false && result.cost != null;

    if (result.finishReason !== 'tool_calls') {
      return {
        final: result,
        messages,
        rounds: round,
        aggregatedUsage,
        aggregatedCost,
        aggregatedCostAvailable,
      };
    }

    // Append the assistant turn carrying the tool calls, then one tool
    // observation per call, in provider order.
    const toolCalls = result.toolCalls;
    messages.push({
      role: 'assistant',
      content: '',
      toolCalls,
      ...(result.providerState ? { providerState: result.providerState } : {}),
    });

    for (const call of toolCalls) {
      let observation: string;
      if (call.argumentsStatus === 'invalid') {
        // Invalid-argument calls are NEVER executed (§6.4, §7.7).
        observation = formatObservation({
          call,
          outcome: { ok: false, code: TOOL_ARGUMENTS_INVALID_CODE },
        });
      } else {
        try {
          const value = await params.execute(call);
          observation = formatObservation({ call, outcome: { ok: true, value } });
        } catch (error) {
          observation = formatObservation({
            call,
            outcome: { ok: false, code: TOOL_EXECUTION_FAILED_CODE, error },
          });
        }
      }
      messages.push({
        role: 'tool',
        content: observation,
        toolCallId: call.id,
        name: call.name,
      });
    }
  }

  // Rounds exhausted → ONE final request OMITTING BOTH tools and toolChoice (C2).
  const final = await ai.generateWithUsage<T>({
    prompt: params.prompt,
    input: params.input,
    messages,
    outputValidation: 'none',
    signal: params.signal,
    costContext: params.costContext,
    seed: params.seed,
    timeoutMs: params.timeoutMs,
    cache: params.cache,
  });
  addUsage(aggregatedUsage, final.usage);
  aggregatedCost += final.cost ?? 0;
  aggregatedCostAvailable =
    aggregatedCostAvailable && final.costAvailable !== false && final.cost != null;

  return {
    final,
    messages,
    rounds: maxRounds,
    aggregatedUsage,
    aggregatedCost,
    aggregatedCostAvailable,
  };
}
