import {
  createDecisionHttpTransport,
  DecisionProviderError,
  parseDecisionResponse,
  toSystemOneQuestions,
  validateDecisionRequest,
  type DecisionHttpConfig,
  type DecisionProviderAdapter,
} from '@plumbus/ai-decision';
import { z } from '@plumbus/core/zod';

export interface LayaDecisionAdapterConfig extends DecisionHttpConfig {
  /** auto routes by language; otherwise selects a configured checkpoint. */
  model?: string;
  language?: string;
  /** Operator-supplied infrastructure estimate. Omit to report unknown cost. */
  costPerRequestUsd?: number;
}

const LayaConfigSchema = z.object({
  model: z.string().trim().min(1).max(256).default('auto'),
  language: z.string().trim().min(1).max(64).optional(),
  costPerRequestUsd: z.number().finite().nonnegative().optional(),
});

function isZodObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) return true;
  return (
    !(value instanceof Date) &&
    !(value instanceof Map) &&
    !(value instanceof Set) &&
    !(value instanceof Promise)
  );
}

/** Exact-parity check for `z.object({ routing: z.object({}) })` without per-call Zod allocation. */
export function hasRoutingIdentity(value: unknown): boolean {
  return isZodObject(value) && isZodObject(value.routing);
}

/** Calls the persistent Python service shipped in this package's service/ directory. */
export function createLayaDecisionAdapter(
  config: LayaDecisionAdapterConfig,
): DecisionProviderAdapter {
  const settings = LayaConfigSchema.safeParse(config);
  if (!settings.success)
    throw new DecisionProviderError(
      'laya',
      'configuration',
      'Invalid Laya model, language, or cost configuration',
    );
  const defaultModel = settings.data.model;
  const language = settings.data.language;
  const cost = settings.data.costPerRequestUsd ?? null;
  const costAvailable = cost !== null;
  const post = createDecisionHttpTransport('laya', config);
  return {
    name: 'laya',
    reportsRetries: true,
    async decide(request) {
      const input = validateDecisionRequest(request, 'laya');
      const start = performance.now();
      const model = input.model ?? defaultModel;
      const wire = await post(
        {
          state: input.state,
          questions: toSystemOneQuestions(input.questions),
          ...(model === 'auto' ? {} : { model }),
          ...(language ? { lang: language } : {}),
        },
        input,
      );
      let result: ReturnType<typeof parseDecisionResponse<typeof input.questions>>;
      try {
        result = parseDecisionResponse(wire, input.questions, 'laya');
      } catch (error) {
        if (error instanceof DecisionProviderError && error.usage && error.model) {
          throw new DecisionProviderError('laya', error.kind, error.message, {
            model: error.model,
            usage: error.usage,
            cost,
          });
        }
        throw error;
      }
      if (!hasRoutingIdentity(result)) {
        throw new DecisionProviderError(
          'laya',
          'invalid_response',
          'Laya response is missing checkpoint routing identity',
          {
            model: result.model,
            usage: result.usage,
            cost,
          },
        );
      }
      return {
        ...result,
        cost,
        costAvailable,
        latencyMs: performance.now() - start,
      };
    },
  };
}
