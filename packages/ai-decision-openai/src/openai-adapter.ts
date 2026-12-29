import {
  createDecisionHttpTransport,
  DecisionJsonSchema,
  DecisionProviderError,
  parseDecisionResponse,
  validateDecisionRequest,
  type DecisionDescription,
  type DecisionHttpConfig,
  type DecisionProviderAdapter,
  type DecisionQuestions,
  type DecisionUsage,
} from '@plumbus/ai-decision';
import { z } from '@plumbus/core/zod';

export interface OpenAIDecisionAdapterConfig
  extends Omit<DecisionHttpConfig, 'baseUrl' | 'apiKey'> {
  apiKey: string;
  /** API prefix, normally https://api.openai.com/v1. */
  baseUrl?: string;
  model?: string;
  /** Input USD / million tokens, keyed by the actual response model ID. */
  inputRates?: Readonly<Record<string, number>>;
}

/**
 * Source: https://developers.openai.com/api/docs/guides/decisions, verified 2026-10-08.
 * Output and cached input are not charged separately. Bundled rates double above
 * 272K input tokens; regional processing is not modeled.
 */
export const OpenAIDecisionInputRates = Object.freeze({ 'gpt-6-luna': 0.1 });

// https://developers.openai.com/api/docs/models/gpt-6-luna: "more than 272K input tokens are priced at 2x".
const LongContextInputTokens = 272_000;
// OpenAI documents no precision; its examples use two decimal places.
const Rounding = 0.01;
const Provider = 'openai-decisions';
const MismatchMessage = 'OpenAI decision answers do not match the question contract';
const EnvelopeErrorMessage = 'Invalid OpenAI decision response envelope';
const LevelKeys = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'] as const;

const OpenAIConfigSchema = z.object({
  apiKey: z.string().min(1),
  model: z.string().trim().min(1).max(256).default('gpt-6-luna'),
  inputRates: DecisionJsonSchema.pipe(z.record(z.number().finite().nonnegative())).optional(),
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

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const text = (value: DecisionDescription): string =>
  typeof value === 'string' ? value : JSON.stringify(value);

function toOpenAIQuestions(questions: DecisionQuestions): {
  payload: unknown[];
  scoreLabels: Map<string, string[]> | undefined;
} {
  const payload: unknown[] = [];
  let scoreLabels: Map<string, string[]> | undefined;
  for (const [name, question] of Object.entries(questions)) {
    const instructions = text(question.instructions);
    if (question.type === 'choice') {
      const choices: { value: string; description?: string }[] = [];
      for (const [value, description] of Object.entries(question.criteria)) {
        choices.push(description === null ? { value } : { value, description: text(description) });
      }
      payload.push({
        type: 'choice',
        name,
        instructions,
        choices,
      });
    } else if (question.type === 'score') {
      const labels: string[] = [];
      const levels: { label: string }[] = [];
      for (let i = 0; i < question.criteria.length; i++) {
        const item = question.criteria[i];
        if (item === undefined) continue;
        const label = text(item);
        labels.push(label);
        levels.push({ label });
      }
      scoreLabels ??= new Map<string, string[]>();
      scoreLabels.set(name, labels);
      payload.push({
        type: 'score',
        name,
        instructions,
        levels,
      });
    } else {
      const criteria = question.criteria;
      let fullInstructions = instructions;
      if (criteria !== undefined) {
        if (criteria.true !== undefined) {
          fullInstructions += `\nTrue when: ${text(criteria.true)}`;
        }
        if (criteria.false !== undefined) {
          fullInstructions += `\nFalse when: ${text(criteria.false)}`;
        }
      }
      payload.push({
        type: 'predicate',
        name,
        instructions: fullInstructions,
      });
    }
  }
  return { payload, scoreLabels };
}

export interface ParsedOpenAIWireResponse {
  model: string;
  usage: DecisionUsage;
  wireUsage: { input_tokens: number; output_tokens: number };
  answers: Record<string, unknown>;
  refused: boolean;
  questionKeys: string[];
  fail: (message: string, refusedQuestions?: string[]) => DecisionProviderError;
}

/**
 * Single-pass structural validator and normalizer for the OpenAI Decisions API response.
 * Extracts valid billing metadata (`model`, `usage`) before validating `answers` so
 * envelope and answer failures retain cost attribution identically to the prior Zod checks.
 */
export function parseOpenAIWireResponse(
  wire: unknown,
  questions: DecisionQuestions,
  costFor: (model: string, usage: DecisionUsage) => number | null,
  scoreLabels?: ReadonlyMap<string, readonly string[]>,
): ParsedOpenAIWireResponse {
  let model: string | undefined;
  let usage: DecisionUsage | undefined;
  let wireUsage: { input_tokens: number; output_tokens: number } | undefined;
  const isWireObject = isZodObject(wire);

  if (isWireObject) {
    const rawModel = wire.model;
    const rawUsage = wire.usage;
    if (typeof rawModel === 'string' && isZodObject(rawUsage)) {
      const trimmed = rawModel.trim();
      const inputTokens = rawUsage.input_tokens;
      const outputTokens = rawUsage.output_tokens;
      if (
        trimmed.length >= 1 &&
        trimmed.length <= 512 &&
        isTokenCount(inputTokens) &&
        isTokenCount(outputTokens)
      ) {
        model = trimmed;
        wireUsage = { input_tokens: inputTokens, output_tokens: outputTokens };
        usage = {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        };
      }
    }
  }

  const fail = (message: string, refusedQuestions?: string[]): DecisionProviderError => {
    const refusal = refusedQuestions === undefined ? {} : { refusedQuestions };
    if (model === undefined || usage === undefined || !Number.isSafeInteger(usage.totalTokens))
      return new DecisionProviderError(Provider, 'invalid_response', message, refusal);
    const cost = costFor(model, usage);
    return new DecisionProviderError(Provider, 'invalid_response', message, {
      model,
      usage,
      cost: cost === null || Number.isNaN(cost) ? null : cost,
      ...refusal,
    });
  };

  if (
    !isWireObject ||
    model === undefined ||
    usage === undefined ||
    wireUsage === undefined ||
    !Array.isArray(wire.answers) ||
    wire.answers.length > 256
  ) {
    throw fail(EnvelopeErrorMessage);
  }

  const rawAnswers = wire.answers;
  const questionKeys = Object.keys(questions);
  if (rawAnswers.length !== questionKeys.length) throw fail(MismatchMessage);

  const answers: Record<string, unknown> = {};
  let namedRefusals: Set<string> | undefined;
  let refused = false;

  for (let i = 0; i < rawAnswers.length; i++) {
    const raw = rawAnswers[i];
    if (!isZodObject(raw)) throw fail(MismatchMessage);
    const type = raw.type;
    const name = raw.name;

    if (type === 'refusal') {
      if (name !== null && typeof name !== 'string') throw fail(MismatchMessage);
      refused = true;
      // Only a refusal may be unnamed; its question is found by elimination below.
      if (name === null) continue;
      if (
        !Object.hasOwn(questions, name) ||
        Object.hasOwn(answers, name) ||
        namedRefusals?.has(name)
      ) {
        throw fail(MismatchMessage);
      }
      namedRefusals ??= new Set<string>();
      namedRefusals.add(name);
      continue;
    }

    if (typeof name !== 'string') throw fail(MismatchMessage);
    const question = Object.hasOwn(questions, name) ? questions[name] : undefined;
    if (question === undefined || Object.hasOwn(answers, name) || namedRefusals?.has(name)) {
      throw fail(MismatchMessage);
    }

    if (type === 'predicate') {
      const probability = raw.probability;
      if (!isProbability(probability) || question.type !== 'probability')
        throw fail(MismatchMessage);
      answers[name] = { type: 'noul', noul: probability };
    } else if (type === 'choice') {
      const choice = raw.choice;
      const confidence = raw.confidence;
      const rawProbs = raw.probabilities;
      if (
        question.type !== 'choice' ||
        typeof choice !== 'string' ||
        !isProbability(confidence) ||
        !Array.isArray(rawProbs) ||
        rawProbs.length > 255
      ) {
        throw fail(MismatchMessage);
      }
      // Omitted options have zero probability; unknown or repeated options are errors.
      // Sentinel -1 detects duplicates without allocating a Set (valid probabilities are in [0, 1]).
      const probabilities: Record<string, number> = {};
      let optionCount = 0;
      for (const key in question.criteria) {
        if (Object.hasOwn(question.criteria, key)) {
          probabilities[key] = -1;
          optionCount++;
        }
      }
      for (let j = 0; j < rawProbs.length; j++) {
        const option = rawProbs[j];
        if (!isZodObject(option)) throw fail(MismatchMessage);
        const optValue = option.value;
        const optProb = option.probability;
        if (
          typeof optValue !== 'string' ||
          !isProbability(optProb) ||
          !Object.hasOwn(probabilities, optValue) ||
          probabilities[optValue] !== -1
        ) {
          throw fail(MismatchMessage);
        }
        probabilities[optValue] = optProb;
      }
      if (rawProbs.length < optionCount) {
        for (const key in probabilities) {
          if (probabilities[key] === -1) probabilities[key] = 0;
        }
      }
      answers[name] = {
        type: 'choice',
        choice,
        probabilities,
        confidence,
      };
    } else if (type === 'score') {
      const score = raw.score;
      const confidence = raw.confidence;
      const rawProbs = raw.probabilities;
      if (
        question.type !== 'score' ||
        typeof score !== 'number' ||
        !Number.isFinite(score) ||
        !isProbability(confidence) ||
        !Array.isArray(rawProbs) ||
        rawProbs.length > 10
      ) {
        throw fail(MismatchMessage);
      }
      const levels = question.criteria;
      const expectedLabels = scoreLabels?.get(name);
      const probabilities: Record<string, number> = {};
      const legend: Record<string, DecisionDescription> = {};
      for (let idx = 0; idx < levels.length; idx++) {
        const key = LevelKeys[idx] ?? String(idx);
        const level = levels[idx];
        if (level === undefined) throw fail(MismatchMessage);
        probabilities[key] = 0;
        legend[key] = level;
      }
      let seenMask = 0;
      let seenOverflow: Set<number> | undefined;
      for (let j = 0; j < rawProbs.length; j++) {
        const level = rawProbs[j];
        if (!isZodObject(level)) throw fail(MismatchMessage);
        const val = level.value;
        const label = level.label;
        const prob = level.probability;
        if (
          typeof val !== 'number' ||
          !Number.isInteger(val) ||
          val < 0 ||
          typeof label !== 'string' ||
          !isProbability(prob)
        ) {
          throw fail(MismatchMessage);
        }
        const requested = levels[val];
        if (requested === undefined) throw fail(MismatchMessage);
        const expectedLabel = expectedLabels !== undefined ? expectedLabels[val] : text(requested);
        if (label !== expectedLabel) throw fail(MismatchMessage);
        if (val < 31) {
          const bit = 1 << val;
          if ((seenMask & bit) !== 0) throw fail(MismatchMessage);
          seenMask |= bit;
        } else {
          seenOverflow ??= new Set<number>();
          if (seenOverflow.has(val)) throw fail(MismatchMessage);
          seenOverflow.add(val);
        }
        probabilities[LevelKeys[val] ?? String(val)] = prob;
      }
      answers[name] = {
        type: 'score',
        score,
        probabilities,
        confidence,
        legend,
      };
    } else {
      throw fail(MismatchMessage);
    }
  }

  return { model, usage, wireUsage, answers, refused, questionKeys, fail };
}

/** Creates an OpenAI Decisions API (`POST /v1/decisions`) adapter without the OpenAI SDK. */
export function createOpenAIDecisionAdapter(
  config: OpenAIDecisionAdapterConfig,
): DecisionProviderAdapter {
  const settings = OpenAIConfigSchema.safeParse(config);
  if (!settings.success)
    throw new DecisionProviderError(
      Provider,
      'configuration',
      'OpenAI requires an API key and valid model/pricing configuration',
    );
  const defaultModel = settings.data.model;
  const configuredRates = settings.data.inputRates ?? {};
  const rates: Record<string, number> = {
    ...OpenAIDecisionInputRates,
    ...settings.data.inputRates,
  };
  const post = createDecisionHttpTransport(
    Provider,
    {
      ...config,
      apiKey: settings.data.apiKey,
      baseUrl: config.baseUrl === undefined ? 'https://api.openai.com/v1' : config.baseUrl,
    },
    { path: 'decisions' },
  );

  // Dated snapshots (gpt-6-luna-2026-10-01) inherit the alias rate; other unknown models stay unpriced.
  const pricedAs = (model: string): string | undefined => {
    if (Object.hasOwn(rates, model)) return model;
    const alias = /^(.+)-\d{4}-\d{2}-\d{2}$/.exec(model)?.[1];
    return alias !== undefined && Object.hasOwn(rates, alias) ? alias : undefined;
  };
  const costFor = (model: string, usage: DecisionUsage): number | null => {
    const priced = pricedAs(model);
    const rate = priced === undefined ? undefined : rates[priced];
    if (priced === undefined || rate === undefined) return null;
    // Configured rates are flat; bundled rates double for long prompts, as OpenAI bills them.
    const long =
      !Object.hasOwn(configuredRates, priced) && usage.inputTokens > LongContextInputTokens;
    const cost = (usage.inputTokens / 1_000_000) * rate * (long ? 2 : 1);
    return Number.isFinite(cost) && (cost > 0 || usage.inputTokens === 0 || rate === 0)
      ? cost
      : Number.NaN;
  };

  return {
    name: Provider,
    rounding: Rounding,
    reportsRetries: true,
    async decide(request) {
      const input = validateDecisionRequest(request, Provider);
      const start = performance.now();
      const { payload, scoreLabels } = toOpenAIQuestions(input.questions);
      const wire = await post(
        {
          model: input.model ?? defaultModel,
          input: text(input.state),
          questions: payload,
        },
        input,
      );

      const parsed = parseOpenAIWireResponse(wire, input.questions, costFor, scoreLabels);

      // Check the answered questions first, so a malformed answer is never reported as a refusal.
      let answered: typeof input.questions;
      if (!parsed.refused) {
        answered = input.questions;
      } else {
        const subset: Record<string, DecisionQuestions[string]> = {};
        for (let i = 0; i < parsed.questionKeys.length; i++) {
          const key = parsed.questionKeys[i];
          if (key !== undefined && Object.hasOwn(parsed.answers, key)) {
            const q = input.questions[key];
            if (q !== undefined) subset[key] = q;
          }
        }
        answered = subset as typeof input.questions;
      }

      let result: ReturnType<typeof parseDecisionResponse<typeof input.questions>>;
      try {
        result = parseDecisionResponse(
          { model: parsed.model, usage: parsed.wireUsage, answers: parsed.answers },
          answered,
          Provider,
          { rounding: Rounding },
        );
      } catch (error) {
        if (error instanceof DecisionProviderError) throw parsed.fail(MismatchMessage);
        throw error;
      }
      // Every other question has exactly one answer, so the unanswered ones were refused.
      if (parsed.refused) {
        const refusedQuestions: string[] = [];
        for (let i = 0; i < parsed.questionKeys.length; i++) {
          const key = parsed.questionKeys[i];
          if (key !== undefined && !Object.hasOwn(parsed.answers, key)) {
            refusedQuestions.push(key);
          }
        }
        throw parsed.fail('OpenAI refused to answer a decision question', refusedQuestions);
      }
      const cost = costFor(result.model, result.usage);
      if (cost !== null && Number.isNaN(cost))
        throw new DecisionProviderError(
          Provider,
          'configuration',
          'OpenAI cost estimate cannot be represented',
          { usage: result.usage, model: result.model },
        );
      return {
        ...result,
        cost,
        costAvailable: cost !== null,
        latencyMs: performance.now() - start,
      };
    },
  };
}
