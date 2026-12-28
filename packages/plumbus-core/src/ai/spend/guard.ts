import type { DecisionProviderAdapter } from '@plumbus/ai-decision/types';
import { AIBudgetExceededError } from '../../errors/index.js';
import { normalizeCost, validateTokenUsage } from '../usage-validation.js';
import { estimateModelCost } from '../model-pricing.js';
import {
  type AIProviderAdapter,
  isProviderAPIError,
  type ProviderRequest,
  type TokenUsage,
} from '../provider.js';
import { type AIImageInput, describeImage } from '../image-input.js';
import { ProviderRequestNotSentError } from '../provider-cooldown.js';
import { AIInvalidRequestError } from '../refusal.js';
import type { AISpendCall, AISpendLimiter } from './types.js';

/** Room for what a provider adds around the request (chat template, tool-use preamble). */
const INPUT_OVERHEAD_TOKENS = 1_000;

/**
 * An image is billed by its dimensions and the model's own rule, not by its size in bytes. This
 * is above what the known models charge for the largest image they accept.
 */
const DEFAULT_MAX_IMAGE_TOKENS = 50_000;

/** Statuses a proxy can answer after the provider already did, and billed, the work. */
const AMBIGUOUS_STATUSES = new Set([408, 424, 502, 504]);

/** Connection errors raised before anything was sent. */
const NOT_SENT_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function errorCode(error: unknown): string | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    const { code } = current as { code?: unknown };
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** HTTP status of a failed call: ours, the AWS SDK's, or a decision provider's. */
function statusOf(error: unknown): number | undefined {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (isProviderAPIError(current)) return current.statusCode;
    const { $metadata, httpStatus } = current as {
      $metadata?: { httpStatusCode?: unknown };
      httpStatus?: unknown;
    };
    const status = $metadata?.httpStatusCode ?? httpStatus;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

function mayHaveBeenBilled(status: number | undefined): boolean {
  return status === undefined || status < 400 || AMBIGUOUS_STATUSES.has(status);
}

/** Whether the provider certainly did not bill the failed call. */
function wasNotBilled(error: unknown): boolean {
  if (error instanceof AIInvalidRequestError || error instanceof ProviderRequestNotSentError) {
    return true;
  }
  return !mayHaveBeenBilled(statusOf(error)) || NOT_SENT_CODES.has(errorCode(error) ?? '');
}

/** Usage a typed failure carries (a refusal, truncated output); such a call is billed. */
function usageOf(error: unknown): TokenUsage | undefined {
  const usage = (error as { usage?: TokenUsage } | null)?.usage;
  return usage && usage.totalTokens > 0 ? usage : undefined;
}

function refuse(reason: string, call: AISpendCall): never {
  throw new AIBudgetExceededError(reason, {
    provider: call.provider,
    model: call.model,
    operation: call.operation,
  });
}

/** Cost of `usage`, or `undefined` when there is no price. */
function costOf(
  limiter: AISpendLimiter,
  call: AISpendCall,
  usage: { inputTokens: number; outputTokens: number } & Partial<TokenUsage>,
): number | undefined {
  const price = limiter.priceOf?.(call);
  if (price) {
    return 'maxUsdPerCall' in price
      ? price.maxUsdPerCall
      : (usage.inputTokens * price.inputPerMTok + usage.outputTokens * price.outputPerMTok) / 1e6;
  }
  return estimateModelCost(usage.inputTokens, usage.outputTokens, call.model, {
    cachedInputTokens: usage.cachedInputTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
  });
}

/** Whether the known price of a call is zero, whatever it uses. */
function isFree(limiter: AISpendLimiter, call: AISpendCall): boolean {
  return costOf(limiter, call, { inputTokens: 1e6, outputTokens: 1e6 }) === 0;
}

/** How many attempts one reservation covers; refuses an adapter that hides its retries. */
function attemptsOf(
  adapter: { name: string; reportsRetries?: boolean },
  limiter: AISpendLimiter,
  call: AISpendCall,
): number {
  if (adapter.reportsRetries === true) return 1;
  return (
    limiter.unreportedAttempts ??
    refuse(
      `provider "${adapter.name}" does not report its retries, so attempts it repeats cannot be counted; update its package, set reportsRetries on your adapter, or accept the risk with the limiter's unreportedAttempts option`,
      call,
    )
  );
}

/** The most a call can cost; refuses when that is unknown. */
function maximumCost(
  limiter: AISpendLimiter,
  call: AISpendCall,
  inputTokens: number,
  outputTokens: number,
  attempts: number,
): number {
  const plain = costOf(limiter, call, { inputTokens, outputTokens });
  if (plain === undefined) {
    return refuse(
      `no known price for ${call.provider} model "${call.model || 'default'}"; hard spending limits need one (see the limiter's price option)`,
      call,
    );
  }
  // Writing the prompt to the cache costs more than reading it plainly.
  const cached =
    outputTokens > 0
      ? costOf(limiter, call, { inputTokens, outputTokens, cacheWriteTokens: inputTokens })
      : undefined;
  return Math.max(plain, cached ?? 0) * attempts;
}

/** One call under the limits: reserved, sent once, and settled or left held. */
class GuardedCall {
  private id: string | undefined;

  constructor(
    private readonly limiter: AISpendLimiter,
    private readonly call: AISpendCall,
    private readonly maxUsd: number,
  ) {}

  /** Reserve and dispatch; the caller sends right after. */
  async open(): Promise<void> {
    const id = await this.limiter.reserve(this.call, this.maxUsd);
    if (!(await this.limiter.dispatch(id))) {
      refuse('the reservation was given back before the call was sent', this.call);
    }
    this.id = id;
  }

  /**
   * The adapter is about to send again after an error status. When that attempt may have been
   * billed, it stays held and the next one needs a reservation of its own.
   */
  onRetry = async (statusCode: number | undefined): Promise<void> => {
    if (mayHaveBeenBilled(statusCode)) await this.open();
  };

  /** Settle with the actual cost; an unknown cost leaves the maximum held. */
  async succeed(cost: number | null | undefined, usage: TokenUsage | undefined): Promise<void> {
    // A cost computed from incomplete usage is as wrong as the usage.
    if (usage?.incomplete && !isFree(this.limiter, this.call)) return;
    // 0 is what adapters also report without a price, and 0 tokens without usage data: neither
    // says the call was free. Only the price can.
    const known =
      normalizeCost(cost) ||
      (usage && usage.totalTokens > 0 ? costOf(this.limiter, this.call, usage) : undefined) ||
      (isFree(this.limiter, this.call) ? 0 : undefined);
    if (known !== undefined) await this.end((id) => this.limiter.settle(id, known));
  }

  async fail(error: unknown): Promise<void> {
    const usage = usageOf(error);
    if (usage) return this.succeed((error as { cost?: number }).cost, usage);
    if (wasNotBilled(error)) await this.end((id) => this.limiter.release(id));
  }

  /**
   * The provider's answer matters more than the bookkeeping: when the database fails here, the
   * amount stays held, which can only make a limit refuse sooner.
   */
  private async end(write: (id: string) => Promise<unknown>): Promise<void> {
    if (this.id === undefined) return;
    try {
      await write(this.id);
    } catch (err) {
      console.error(
        `[plumbus:ai] Could not settle AI spend reservation ${this.id}; its maximum stays held: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

/** Size of `value` as JSON, without the bytes of its images. */
function utf8Bytes(value: unknown): number {
  const json = JSON.stringify(value, (_key, item: unknown) =>
    item instanceof Uint8Array ? '' : item,
  );
  return Buffer.byteLength(json ?? '', 'utf8');
}

function imagesOf(request: ProviderRequest): AIImageInput[] {
  const images = [...(request.images ?? [])];
  for (const message of request.messages ?? []) {
    if (message.role !== 'user' || typeof message.content === 'string') continue;
    for (const part of message.content) if (part.type === 'image') images.push(part);
  }
  return images;
}

type CallContext = Omit<AISpendCall, 'provider' | 'model'>;

/**
 * Put hard spending limits in front of a provider adapter. Every `complete`, `stream` and
 * `embed` reserves its maximum cost first. `createAIService({ spendLimiter })` does this for
 * all its providers; wrap an adapter yourself to use it elsewhere, for example in a RAG
 * ingestion pipeline.
 */
export function withSpendLimits(
  adapter: AIProviderAdapter,
  limiter: AISpendLimiter,
  context: CallContext & { defaultModel?: string },
): AIProviderAdapter {
  const { defaultModel, ...identity } = context;
  const callFor = (model: string | undefined): AISpendCall => ({
    ...identity,
    provider: adapter.name,
    model: model ?? defaultModel ?? '',
  });

  function prepare(request: ProviderRequest): { guarded: GuardedCall; request: ProviderRequest } {
    const call = callFor(request.model);
    // An adapter treats 0 as "no limit".
    const maxTokens = request.maxTokens || limiter.defaultMaxOutputTokens;
    if (!maxTokens) {
      refuse(
        'the call sets no maxTokens, so it has no maximum cost; set it on the prompt, or set defaultMaxOutputTokens on the limiter',
        call,
      );
    }
    // A token is at least one byte, so the size of the request bounds its input tokens.
    const { signal: _signal, onRetry: _onRetry, ...sent } = request;
    const perImage = limiter.maxImageInputTokens ?? DEFAULT_MAX_IMAGE_TOKENS;
    const imageTokens = imagesOf(request).reduce((total, image) => {
      const estimate = adapter.estimateImageInputTokens?.(describeImage(image), call.model) ?? 0;
      return total + Math.max(perImage, Math.ceil(estimate));
    }, 0);
    const inputTokens = utf8Bytes(sent) + imageTokens + INPUT_OVERHEAD_TOKENS;
    const guarded = new GuardedCall(
      limiter,
      call,
      maximumCost(limiter, call, inputTokens, maxTokens, attemptsOf(adapter, limiter, call)),
    );
    // The model is sent explicitly: what is priced must be what runs.
    return {
      guarded,
      request: { ...request, model: call.model, maxTokens, onRetry: guarded.onRetry },
    };
  }

  return {
    ...adapter,
    name: adapter.name,
    async complete(original) {
      const { guarded, request } = prepare(original);
      await guarded.open();
      try {
        const response = await adapter.complete(request);
        await guarded.succeed(response.cost, validateTokenUsage(response.usage));
        return response;
      } catch (err) {
        await guarded.fail(err);
        throw err;
      }
    },
    async *stream(original) {
      const { guarded, request } = prepare(original);
      await guarded.open();
      let usage: TokenUsage | undefined;
      let cost: number | undefined;
      let ended = false;
      let failed = false;
      try {
        for await (const event of adapter.stream(request)) {
          if (event.usage) usage = validateTokenUsage(event.usage);
          if (event.cost != null) cost = event.cost;
          if (event.type === 'done') ended = true;
          if (event.type === 'error') {
            failed = true;
            // Adapters report a request that never became a stream this way.
            if (event.cause instanceof AIBudgetExceededError) throw event.cause;
            if (event.cause !== undefined) await guarded.fail(event.cause);
          }
          yield event;
        }
      } catch (err) {
        await guarded.fail(err);
        throw err;
      }
      // The final usage is known only when the provider said it was done. A consumer that stops
      // early, an error in the middle, or a connection that just closes leaves the amount held.
      if (ended && !failed) await guarded.succeed(cost, usage);
    },
    async embed(original) {
      // Never the text model of the service: embeddings have a model and a price of their own.
      const call: AISpendCall = {
        ...identity,
        operation: 'embed',
        provider: adapter.name,
        model: original.model ?? adapter.defaultEmbeddingModel ?? '',
      };
      const inputTokens = utf8Bytes(original.texts) + INPUT_OVERHEAD_TOKENS;
      const guarded = new GuardedCall(
        limiter,
        call,
        maximumCost(limiter, call, inputTokens, 0, attemptsOf(adapter, limiter, call)),
      );
      await guarded.open();
      try {
        const response = await adapter.embed({
          ...original,
          model: call.model,
          onRetry: guarded.onRetry,
        });
        const { totalTokens } = response.usage;
        await guarded.succeed(response.cost, {
          inputTokens: totalTokens,
          outputTokens: 0,
          totalTokens,
        });
        return response;
      } catch (err) {
        // An adapter may send one request per text: an error then says nothing about the texts
        // that were embedded, and billed, before it.
        if (original.texts.length === 1) await guarded.fail(err);
        throw err;
      }
    },
  };
}

/** The same for a decision provider, whose price comes from the limiter's `price` option. */
export function withDecisionSpendLimits(
  adapter: DecisionProviderAdapter,
  limiter: AISpendLimiter,
  context: CallContext,
): DecisionProviderAdapter {
  return {
    name: adapter.name,
    ...(adapter.rounding !== undefined ? { rounding: adapter.rounding } : {}),
    async decide(request) {
      const call: AISpendCall = {
        ...context,
        provider: adapter.name,
        model: request.model ?? '',
      };
      const price = limiter.priceOf?.(call);
      if (!price) {
        return refuse(
          `no known price for decision provider "${adapter.name}"; hard spending limits need one (see the limiter's price option)`,
          call,
        );
      }
      const { signal: _signal, onRetry: _onRetry, ...sent } = request;
      // Decision answers are short, but their billed output has no declared cap: only a
      // per-call maximum bounds them when output is priced.
      if (!('maxUsdPerCall' in price) && price.outputPerMTok > 0) {
        return refuse(
          `decision provider "${adapter.name}" has no output cap; give its price as maxUsdPerCall`,
          call,
        );
      }
      const guarded = new GuardedCall(
        limiter,
        call,
        maximumCost(
          limiter,
          call,
          utf8Bytes(sent) + INPUT_OVERHEAD_TOKENS,
          0,
          attemptsOf(adapter, limiter, call),
        ),
      );
      await guarded.open();
      try {
        const result = await adapter.decide({ ...request, onRetry: guarded.onRetry });
        await guarded.succeed(
          result.cost,
          result.usage.totalTokens > 0 ? { ...result.usage } : undefined,
        );
        return result;
      } catch (err) {
        await guarded.fail(err);
        throw err;
      }
    },
  };
}
