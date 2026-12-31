import {
  createDecisionHttpTransport,
  DecisionJsonSchema,
  narrow,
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
  inputRates: narrow(
    DecisionJsonSchema,
    z.record(z.string(), z.number().finite().nonnegative()),
  ).optional(),
});
const ProbabilitySchema = z.number().finite().min(0).max(1);
const TokensSchema = z.number().int().nonnegative().safe();
const MetadataSchema = z.object({
  model: z.string().trim().min(1).max(512),
  usage: z.object({ input_tokens: TokensSchema, output_tokens: TokensSchema }),
});
const EnvelopeSchema = MetadataSchema.extend({ answers: z.array(z.unknown()).max(256) });
const AnswerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('predicate'), name: z.string(), probability: ProbabilitySchema }),
  z.object({
    type: z.literal('choice'),
    name: z.string(),
    choice: z.string(),
    confidence: ProbabilitySchema,
    probabilities: z
      .array(z.object({ value: z.string(), probability: ProbabilitySchema }))
      .max(255),
  }),
  z.object({
    type: z.literal('score'),
    name: z.string(),
    score: z.number().finite(),
    confidence: ProbabilitySchema,
    probabilities: z
      .array(
        z.object({
          value: z.number().int().nonnegative(),
          label: z.string(),
          probability: ProbabilitySchema,
        }),
      )
      .max(10),
  }),
  z.object({ type: z.literal('refusal'), name: z.string().nullable() }),
]);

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

interface ParsedOpenAIWireResponse {
  model: string;
  usage: DecisionUsage;
  wireUsage: { input_tokens: number; output_tokens: number };
  answers: Record<string, unknown>;
  refused: boolean;
  questionKeys: string[];
  fail: (message: string, refusedQuestions?: string[]) => DecisionProviderError;
}

function createWireFailure(
  model: string | undefined,
  usage: DecisionUsage | undefined,
  costFor: (model: string, usage: DecisionUsage) => number | null,
): (message: string, refusedQuestions?: string[]) => DecisionProviderError {
  return (message: string, refusedQuestions?: string[]): DecisionProviderError => {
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
}

/**
 * Validates and normalizes an OpenAI Decisions API response using module-scoped Zod schemas.
 * Parses the full envelope once on the happy path and falls back to the lightweight metadata schema
 * only on envelope failure so billing attribution (`model`, `usage`, `cost`) is preserved on errors.
 */
function parseOpenAIWireResponse(
  wire: unknown,
  questions: DecisionQuestions,
  costFor: (model: string, usage: DecisionUsage) => number | null,
  scoreLabels?: ReadonlyMap<string, readonly string[]>,
): ParsedOpenAIWireResponse {
  const envelope = EnvelopeSchema.safeParse(wire);
  if (!envelope.success) {
    const metadata = MetadataSchema.safeParse(wire);
    const model = metadata.success ? metadata.data.model : undefined;
    const usage: DecisionUsage | undefined = metadata.success
      ? {
          inputTokens: metadata.data.usage.input_tokens,
          outputTokens: metadata.data.usage.output_tokens,
          totalTokens: metadata.data.usage.input_tokens + metadata.data.usage.output_tokens,
        }
      : undefined;
    throw createWireFailure(model, usage, costFor)(EnvelopeErrorMessage);
  }

  const model = envelope.data.model;
  const wireUsage = envelope.data.usage;
  const usage: DecisionUsage = {
    inputTokens: wireUsage.input_tokens,
    outputTokens: wireUsage.output_tokens,
    totalTokens: wireUsage.input_tokens + wireUsage.output_tokens,
  };
  const fail = createWireFailure(model, usage, costFor);

  const rawAnswers = envelope.data.answers;
  const questionKeys = Object.keys(questions);
  if (rawAnswers.length !== questionKeys.length) throw fail(MismatchMessage);

  const answers: Record<string, unknown> = {};
  let namedRefusals: Set<string> | undefined;
  let refused = false;

  for (let i = 0; i < rawAnswers.length; i++) {
    const parsedAnswer = AnswerSchema.safeParse(rawAnswers[i]);
    if (!parsedAnswer.success) throw fail(MismatchMessage);
    const answer = parsedAnswer.data;

    if (answer.type === 'refusal') {
      refused = true;
      // Only a refusal may be unnamed; its question is found by elimination below.
      if (answer.name === null) continue;
      if (
        !Object.hasOwn(questions, answer.name) ||
        Object.hasOwn(answers, answer.name) ||
        namedRefusals?.has(answer.name)
      ) {
        throw fail(MismatchMessage);
      }
      namedRefusals ??= new Set<string>();
      namedRefusals.add(answer.name);
      continue;
    }

    const question = Object.hasOwn(questions, answer.name) ? questions[answer.name] : undefined;
    if (
      question === undefined ||
      Object.hasOwn(answers, answer.name) ||
      namedRefusals?.has(answer.name)
    ) {
      throw fail(MismatchMessage);
    }

    if (answer.type === 'predicate') {
      if (question.type !== 'probability') throw fail(MismatchMessage);
      answers[answer.name] = { type: 'noul', noul: answer.probability };
    } else if (answer.type === 'choice') {
      if (question.type !== 'choice') throw fail(MismatchMessage);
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
      for (let j = 0; j < answer.probabilities.length; j++) {
        const option = answer.probabilities[j];
        if (
          option === undefined ||
          !Object.hasOwn(probabilities, option.value) ||
          probabilities[option.value] !== -1
        ) {
          throw fail(MismatchMessage);
        }
        probabilities[option.value] = option.probability;
      }
      if (answer.probabilities.length < optionCount) {
        for (const key in probabilities) {
          if (probabilities[key] === -1) probabilities[key] = 0;
        }
      }
      answers[answer.name] = {
        type: 'choice',
        choice: answer.choice,
        probabilities,
        confidence: answer.confidence,
      };
    } else {
      if (question.type !== 'score') throw fail(MismatchMessage);
      const levels = question.criteria;
      const expectedLabels = scoreLabels?.get(answer.name);
      const probabilities: Record<string, number> = {};
      const legend: Record<string, DecisionDescription> = {};
      for (let idx = 0; idx < levels.length; idx++) {
        const key = LevelKeys[idx] ?? String(idx);
        const level = levels[idx];
        if (level === undefined) throw fail(MismatchMessage);
        probabilities[key] = -1;
        legend[key] = level;
      }
      for (let j = 0; j < answer.probabilities.length; j++) {
        const level = answer.probabilities[j];
        if (level === undefined) throw fail(MismatchMessage);
        const requested = levels[level.value];
        if (requested === undefined) throw fail(MismatchMessage);
        const expectedLabel =
          expectedLabels !== undefined ? expectedLabels[level.value] : text(requested);
        if (level.label !== expectedLabel) throw fail(MismatchMessage);
        const key = LevelKeys[level.value] ?? String(level.value);
        if (probabilities[key] !== -1) throw fail(MismatchMessage);
        probabilities[key] = level.probability;
      }
      if (answer.probabilities.length < levels.length) {
        for (let idx = 0; idx < levels.length; idx++) {
          const key = LevelKeys[idx] ?? String(idx);
          if (probabilities[key] === -1) probabilities[key] = 0;
        }
      }
      answers[answer.name] = {
        type: 'score',
        score: answer.score,
        probabilities,
        confidence: answer.confidence,
        legend,
      };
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
