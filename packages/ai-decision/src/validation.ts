import { z } from '@plumbus/core/zod';
import { isDeepStrictEqual } from 'node:util';
import { DecisionProviderError } from './errors/index.js';
import {
  cloneMutableDecisionJson,
  cloneValidDecisionJson,
  INVALID_JSON,
  isWellFormedString,
  jsonRecord,
} from './json.js';
import type {
  DecisionAnswers,
  DecisionDescription,
  DecisionJson,
  DecisionQuestion,
  DecisionQuestions,
  DecisionRequest,
  DecisionResult,
  DecisionState,
  DecisionUsage,
} from './types.js';

const MAX_REQUEST_BYTES = 2 * 1024 * 1024;
/** Byte length of `{"state":` (9) + `,"questions":` (13) + `}` (1). */
const BASE_PAYLOAD_WRAPPER_BYTES = 23;
/** Byte length of `,"model":` (9). */
const MODEL_KEY_BYTES = 9;

/** Shared timeout schema used by HTTP transport config validation. */
export const DecisionTimeoutSchema = z.number().int().min(1).max(300_000);

/**
 * Per-call request/option validators below use direct single-pass checks instead of Zod
 * schemas on the hot path to avoid per-field schema allocations and double property reads
 * while enforcing identical bounds and immutability guarantees.
 */
export function isValidRounding(rounding: unknown): rounding is number | undefined {
  return (
    rounding === undefined ||
    (typeof rounding === 'number' && Number.isFinite(rounding) && rounding > 0 && rounding <= 0.01)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) && !Object.hasOwn(value, '__proto__')
  );
}

function cloneValidDescription(
  value: unknown,
  depth: number,
  freeze: boolean,
): { value: DecisionDescription; containerDepth: number } | typeof INVALID_JSON {
  if (typeof value === 'string') {
    return isWellFormedString(value) ? { value, containerDepth: 0 } : INVALID_JSON;
  }
  if (value === null || typeof value !== 'object') return INVALID_JSON;
  const cloned = cloneValidDecisionJson(value, depth, freeze);
  if (cloned === INVALID_JSON) return INVALID_JSON;
  return cloned as { value: DecisionDescription; containerDepth: number };
}

function cloneValidQuestion(
  value: unknown,
  freeze: boolean,
): DecisionQuestion | typeof INVALID_JSON {
  if (!isPlainRecord(value)) return INVALID_JSON;

  // Validate strict key set and reject unexpected or inherited keys.
  let hasType = false;
  let hasInstructions = false;
  let hasCriteria = false;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (key === 'type') {
      hasType = true;
      continue;
    }
    if (key === 'instructions') {
      hasInstructions = true;
      continue;
    }
    if (key === 'criteria') {
      hasCriteria = true;
      continue;
    }
    return INVALID_JSON;
  }
  if (!hasType || !hasInstructions) return INVALID_JSON;

  const type = value.type;
  if (type !== 'choice' && type !== 'score' && type !== 'probability') return INVALID_JSON;

  // Question root is container #1 (depth 0 -> children start at depth 1).
  const instructions = cloneValidDescription(value.instructions, 1, freeze);
  if (instructions === INVALID_JSON) return INVALID_JSON;

  if (type === 'choice') {
    if (!hasCriteria) return INVALID_JSON;
    const rawCriteria = value.criteria;
    if (!isPlainRecord(rawCriteria)) return INVALID_JSON;
    const criteria: Record<string, DecisionDescription | null> = {};
    let count = 0;
    for (const key in rawCriteria) {
      if (!Object.hasOwn(rawCriteria, key)) continue;
      if (key.length === 0 || !isWellFormedString(key)) return INVALID_JSON;
      count++;
      if (count > 255) return INVALID_JSON;
      const entry = rawCriteria[key];
      if (entry === null) {
        criteria[key] = null;
      } else {
        const desc = cloneValidDescription(entry, 2, freeze);
        if (desc === INVALID_JSON) return INVALID_JSON;
        criteria[key] = desc.value;
      }
    }
    if (count < 2) return INVALID_JSON;
    const out: DecisionQuestion = {
      type: 'choice',
      instructions: instructions.value,
      criteria: freeze ? Object.freeze(criteria) : criteria,
    };
    return freeze ? Object.freeze(out) : out;
  }

  if (type === 'score') {
    if (!hasCriteria) return INVALID_JSON;
    const rawCriteria = value.criteria;
    if (!Array.isArray(rawCriteria)) return INVALID_JSON;
    const len = rawCriteria.length;
    if (len < 2 || len > 10) return INVALID_JSON;
    const criteria: DecisionDescription[] = new Array(len);
    for (let i = 0; i < len; i++) {
      if (!(i in rawCriteria)) return INVALID_JSON;
      const desc = cloneValidDescription(rawCriteria[i], 2, freeze);
      if (desc === INVALID_JSON) return INVALID_JSON;
      criteria[i] = desc.value;
    }
    const out: DecisionQuestion = {
      type: 'score',
      instructions: instructions.value,
      criteria: freeze ? Object.freeze(criteria) : criteria,
    };
    return freeze ? Object.freeze(out) : out;
  }

  // probability
  if (!hasCriteria) {
    const out: DecisionQuestion = {
      type: 'probability',
      instructions: instructions.value,
    };
    return freeze ? Object.freeze(out) : out;
  }

  const rawCriteria = value.criteria;
  if (!isPlainRecord(rawCriteria)) return INVALID_JSON;
  const criteria: { true?: DecisionDescription; false?: DecisionDescription } = {};
  for (const key in rawCriteria) {
    if (!Object.hasOwn(rawCriteria, key)) continue;
    if (key !== 'true' && key !== 'false') return INVALID_JSON;
    const desc = cloneValidDescription(rawCriteria[key], 2, freeze);
    if (desc === INVALID_JSON) return INVALID_JSON;
    criteria[key] = desc.value;
  }
  const out: DecisionQuestion = {
    type: 'probability',
    instructions: instructions.value,
    criteria: freeze ? Object.freeze(criteria) : criteria,
  };
  return freeze ? Object.freeze(out) : out;
}

interface ValidatedFrozenQuestionsMeta {
  readonly json: string;
  readonly bytes: number;
}

const validatedFrozenQuestions = new WeakMap<object, ValidatedFrozenQuestionsMeta>();

function cloneValidQuestions<Q extends DecisionQuestions>(
  value: unknown,
  freeze: boolean,
): { questions: Q; json: string; bytes: number } | typeof INVALID_JSON {
  if (value !== null && typeof value === 'object') {
    const cached = validatedFrozenQuestions.get(value as object);
    if (cached !== undefined) {
      return {
        questions: freeze
          ? (value as Q)
          : (cloneMutableDecisionJson(value as unknown as DecisionJson) as unknown as Q),
        json: cached.json,
        bytes: cached.bytes,
      };
    }
  }
  if (!isPlainRecord(value)) return INVALID_JSON;
  const out: Record<string, DecisionQuestion> = {};
  let count = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (key.length === 0 || !isWellFormedString(key)) return INVALID_JSON;
    count++;
    if (count > 256) return INVALID_JSON;
    const question = cloneValidQuestion(value[key], freeze);
    if (question === INVALID_JSON) return INVALID_JSON;
    out[key] = question;
  }
  if (count === 0) return INVALID_JSON;
  const questions = (freeze ? Object.freeze(out) : out) as Q;
  const json = JSON.stringify(questions);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (freeze) {
    validatedFrozenQuestions.set(questions, { json, bytes });
  }
  return { questions, json, bytes };
}

/** Validates, snapshots, and optionally freezes a questions contract (used by defineDecision). */
export function prepareDecisionQuestions<Q extends DecisionQuestions>(
  questions: Q,
  provider: string,
  freeze = false,
): { questions: Q; json: string; bytes: number } {
  try {
    const result = cloneValidQuestions<Q>(questions, freeze);
    // Match defineDecision's 2 MiB payload check with state: '' (JSON.stringify('') === '""', 2 bytes).
    if (
      result !== INVALID_JSON &&
      result.bytes + 2 + BASE_PAYLOAD_WRAPPER_BYTES <= MAX_REQUEST_BYTES
    ) {
      return result;
    }
  } catch {
    // Cyclic/throwing accessors must never leak caller data.
  }
  throw new DecisionProviderError(provider, 'invalid_request', 'Invalid decision request');
}

export interface PreparedDecisionRequest<Q extends DecisionQuestions = DecisionQuestions> {
  readonly request: DecisionRequest<Q>;
  readonly stateBytes: number;
  readonly questionsBytes: number;
}

function measureValidatedStateBytes(state: DecisionState): number {
  return Buffer.byteLength(JSON.stringify(state), 'utf8');
}

function validateModelOption(value: unknown): string | undefined | typeof INVALID_JSON {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return INVALID_JSON;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return INVALID_JSON;
  return trimmed;
}

function validateTimeoutOption(value: unknown): number | undefined | typeof INVALID_JSON {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 300_000) {
    return INVALID_JSON;
  }
  return value;
}

function validateSignalOption(value: unknown): AbortSignal | undefined | typeof INVALID_JSON {
  if (value === undefined) return undefined;
  return value instanceof AbortSignal ? value : INVALID_JSON;
}

function payloadSizeWithinLimit(
  stateBytes: number,
  questionsBytes: number,
  model: string | undefined,
): boolean {
  let total = BASE_PAYLOAD_WRAPPER_BYTES + stateBytes + questionsBytes;
  if (model !== undefined) {
    total += MODEL_KEY_BYTES + Buffer.byteLength(JSON.stringify(model), 'utf8');
  }
  return total <= MAX_REQUEST_BYTES;
}

/**
 * Internal helper used by `runDecision()` that validates, snapshots into mutable clones
 * (so `hooks.secure` and adapters can safely mutate in place), and measures UTF-8 byte
 * counts once for both the 2 MiB size check and budget estimation.
 */
export function prepareDecisionRequest<Q extends DecisionQuestions>(
  request: DecisionRequest<Q>,
  provider: string,
): PreparedDecisionRequest<Q> {
  try {
    if (request !== null && typeof request === 'object' && !Array.isArray(request)) {
      const model = validateModelOption(request.model);
      const timeoutMs = validateTimeoutOption(request.timeoutMs);
      const signal = validateSignalOption(request.signal);
      if (model !== INVALID_JSON && timeoutMs !== INVALID_JSON && signal !== INVALID_JSON) {
        const stateResult = cloneValidDescription(request.state, 0, false);
        if (stateResult !== INVALID_JSON) {
          const questionsResult = cloneValidQuestions<Q>(request.questions, false);
          if (questionsResult !== INVALID_JSON) {
            const stateBytes = measureValidatedStateBytes(stateResult.value);
            if (payloadSizeWithinLimit(stateBytes, questionsResult.bytes, model)) {
              const onRetry = request.onRetry;
              const prepared: DecisionRequest<Q> = {
                state: stateResult.value,
                questions: questionsResult.questions,
                ...(model !== undefined ? { model } : {}),
                ...(timeoutMs !== undefined ? { timeoutMs } : {}),
                signal,
                ...(typeof onRetry === 'function' ? { onRetry } : {}),
              };
              return {
                request: prepared,
                stateBytes,
                questionsBytes: questionsResult.bytes,
              };
            }
          }
        }
      }
    }
  } catch {
    // Cyclic/deep objects or throwing accessors are not JSON. Never include caller state in errors.
  }
  throw new DecisionProviderError(provider, 'invalid_request', 'Invalid decision request');
}

/**
 * Builds the adapter-owned request object passed to `provider.decide()`.
 * Passes the mutable validated `state` snapshot directly (isolated from caller and
 * `hooks.secure` and safe for adapter in-place operations like sorting) while giving
 * the adapter a separate mutable clone of `questions` so adapter mutations cannot alter
 * the runtime's private validation contract.
 */
export function createDispatchedRequest<Q extends DecisionQuestions>(
  prepared: PreparedDecisionRequest<Q>,
): DecisionRequest<Q> {
  const { request } = prepared;
  const onRetry = request.onRetry;
  return {
    state: request.state,
    questions: cloneMutableDecisionJson(
      request.questions as unknown as DecisionJson,
    ) as unknown as Q,
    ...(request.model !== undefined ? { model: request.model } : {}),
    ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
    signal: request.signal,
    ...(typeof onRetry === 'function' ? { onRetry } : {}),
  };
}

/** Validates and snapshots JSON data into a mutable copy before asynchronous transport work. */
export function validateDecisionRequest<Q extends DecisionQuestions>(
  request: DecisionRequest<Q>,
  provider: string,
): DecisionRequest<Q> {
  return prepareDecisionRequest(request, provider).request;
}

export function toSystemOneQuestions(questions: DecisionQuestions): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(questions).map(([id, question]) => [
      id,
      { ...question, type: question.type === 'probability' ? 'noul' : question.type },
    ]),
  );
}

const DescriptionSchema: z.ZodType<DecisionDescription> = z
  .custom<DecisionDescription>(() => true)
  .transform((value, ctx): DecisionDescription => {
    const cloned = cloneValidDescription(value, 0, false);
    if (cloned === INVALID_JSON) {
      ctx.addIssue({ code: 'custom', message: 'Expected a valid decision description' });
      return z.NEVER;
    }
    return cloned.value;
  });
const ProbabilitySchema = z.number().finite().min(0).max(1);
const DistributionSchema = jsonRecord(ProbabilitySchema);
const AnswerSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('choice'),
    choice: z.string(),
    probabilities: DistributionSchema,
    confidence: ProbabilitySchema,
  }),
  z.object({
    type: z.literal('score'),
    score: z.number().finite(),
    probabilities: DistributionSchema,
    confidence: ProbabilitySchema,
    legend: jsonRecord(DescriptionSchema),
  }),
  z.object({
    type: z.literal('noul'),
    noul: ProbabilitySchema,
    confidence: ProbabilitySchema.optional(),
  }),
]);
const MetadataSchema = z.object({
  model: z.string().trim().min(1).max(512),
  usage: z.object({
    input_tokens: z.number().int().nonnegative().safe(),
    output_tokens: z.number().int().nonnegative().safe(),
  }),
});
const EnvelopeSchema = MetadataSchema.extend({
  answers: jsonRecord(z.unknown()),
  routing: z
    .object({
      model: z.string().min(1).max(256),
      repo: z.string().min(1).max(512),
      reason: z.string().max(2048),
    })
    .optional(),
});

function sameKeys(actual: object, expected: readonly string[]): boolean {
  return (
    Object.keys(actual).length === expected.length &&
    expected.every((key) => Object.hasOwn(actual, key))
  );
}

/** Rounding allowances; the default fits Laya, which rounds to four decimal places. */
function roundingTolerance(rounding: number | undefined): {
  step: number;
  half: number;
  sumTerms: number;
} {
  // A rounded value is off by at most half a step; 2% slack absorbs float error.
  // A coarse step's sum allowance stops at ten values, or a large choice could sum to 0.
  return rounding === undefined
    ? { step: 0.0001, half: 0.000051, sumTerms: Infinity }
    : { step: rounding * 1.02, half: rounding * 0.51, sumTerms: 10 };
}

/** Validates provider wire answers against the original question contract. */
export function parseDecisionResponse<Q extends DecisionQuestions>(
  value: unknown,
  questions: Q,
  provider: string,
  /** `rounding`: the provider's decimal step when coarser than four decimals (OpenAI: 0.01). */
  options: { rounding?: number } = {},
): Omit<DecisionResult<Q>, 'cost' | 'costAvailable' | 'latencyMs'> {
  if (!isValidRounding(options.rounding))
    throw new DecisionProviderError(provider, 'configuration', 'Invalid decision rounding');
  const { step, half, sumTerms } = roundingTolerance(options.rounding);
  const envelope = EnvelopeSchema.safeParse(value);
  if (!envelope.success) {
    const metadata = MetadataSchema.safeParse(value);
    const usage = metadata.success
      ? {
          inputTokens: metadata.data.usage.input_tokens,
          outputTokens: metadata.data.usage.output_tokens,
          totalTokens: metadata.data.usage.input_tokens + metadata.data.usage.output_tokens,
        }
      : undefined;
    throw new DecisionProviderError(
      provider,
      'invalid_response',
      'Invalid decision response envelope',
      metadata.success && usage && Number.isSafeInteger(usage.totalTokens)
        ? { model: metadata.data.model, usage }
        : {},
    );
  }
  const { model, answers, routing } = envelope.data;
  const usage: DecisionUsage = {
    inputTokens: envelope.data.usage.input_tokens,
    outputTokens: envelope.data.usage.output_tokens,
    totalTokens: envelope.data.usage.input_tokens + envelope.data.usage.output_tokens,
  };
  const invalid = () =>
    new DecisionProviderError(
      provider,
      'invalid_response',
      'Decision answers do not match the question contract',
      { usage, model },
    );
  if (!Number.isSafeInteger(usage.totalTokens) || !sameKeys(answers, Object.keys(questions)))
    throw invalid();
  const entries: [string, unknown][] = [];
  for (const [id, question] of Object.entries(questions)) {
    const parsed = AnswerSchema.safeParse(answers[id]);
    if (!parsed.success) throw invalid();
    const answer = parsed.data;
    if (question.type === 'probability' && answer.type === 'noul') {
      entries.push([
        id,
        {
          type: 'probability',
          probability: answer.noul,
          ...(answer.confidence === undefined ? {} : { confidence: answer.confidence }),
        },
      ]);
      continue;
    }
    if (answer.type === 'noul' || question.type === 'probability' || answer.type !== question.type)
      throw invalid();
    const keys =
      question.type === 'choice'
        ? Object.keys(question.criteria)
        : question.criteria.map((_, i) => String(i));
    const values = Object.values(answer.probabilities);
    // Each value carries its own rounding error. Tolerance scales with option count.
    const tolerance = Math.max(step, Math.min(keys.length, sumTerms) * half);
    if (
      !sameKeys(answer.probabilities, keys) ||
      Math.abs(values.reduce((a, b) => a + b, 0) - 1) > tolerance
    )
      throw invalid();
    if (answer.type === 'choice') {
      const chosen = answer.probabilities[answer.choice];
      if (
        !Object.hasOwn(answer.probabilities, answer.choice) ||
        chosen === undefined ||
        chosen + step < Math.max(...values)
      )
        throw invalid();
    } else {
      if (answer.score < 0 || answer.score > keys.length - 1 || !sameKeys(answer.legend, keys))
        throw invalid();
      const expected = keys.reduce(
        (sum, key, index) => sum + index * (answer.probabilities[key] ?? 0),
        0,
      );
      // Rounding error is weighted by the ordinal index, plus the score's own rounding.
      const scoreTolerance = half * (1 + (keys.length * (keys.length - 1)) / 2);
      if (Math.abs(answer.score - expected) > scoreTolerance) throw invalid();
      if (
        question.type !== 'score' ||
        !keys.every((key, index) => isDeepStrictEqual(answer.legend[key], question.criteria[index]))
      )
        throw invalid();
    }
    entries.push([id, answer]);
  }
  return {
    answers: Object.fromEntries(entries) as DecisionAnswers<Q>,
    provider,
    model,
    usage,
    ...(routing ? { routing } : {}),
  };
}

const UsageSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().safe(),
    outputTokens: z.number().int().nonnegative().safe(),
    totalTokens: z.number().int().nonnegative().safe(),
  })
  .refine((usage) => usage.totalTokens === usage.inputTokens + usage.outputTokens);

/** Preserves only valid billing metadata, including when the answers are malformed. */
export const DecisionFailureMetadataSchema = z.object({
  model: z.string().trim().min(1).max(512),
  usage: UsageSchema,
  cost: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
});

const FailureModelSchema = z.string().trim().min(1).max(512);
const FailureCostSchema = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable();

/** A malformed cost must not discard separately valid model/token metadata. */
export function readDecisionFailureMetadata(value: unknown): {
  model?: string;
  usage?: DecisionUsage;
  cost?: number | null;
} {
  // Errors from custom SDKs may expose throwing accessors. A broken field must
  // neither suppress the ledger row nor discard other valid billing metadata.
  const isRecord = value !== null && (typeof value === 'object' || typeof value === 'function');
  const read = (key: string): unknown => {
    if (!isRecord) return undefined;
    try {
      return (value as Record<string, unknown>)[key];
    } catch {
      return undefined;
    }
  };
  const model = FailureModelSchema.safeParse(read('model'));
  const usage = UsageSchema.safeParse(read('usage'));
  const cost = FailureCostSchema.safeParse(read('cost'));
  return {
    ...(model.success ? { model: model.data } : {}),
    ...(usage.success ? { usage: usage.data } : {}),
    ...(cost.success ? { cost: read('costAvailable') === false ? null : cost.data } : {}),
  };
}

const PublicResultSchema = DecisionFailureMetadataSchema.extend({
  provider: z.string().min(1).max(256),
  answers: jsonRecord(z.unknown()),
  cost: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
  costAvailable: z.boolean(),
  latencyMs: z.number().finite().nonnegative(),
  routing: EnvelopeSchema.shape.routing,
}).refine((result) => result.costAvailable === (result.cost !== null));

const PublicProbabilitySchema = z.object({
  type: z.literal('probability'),
  probability: ProbabilitySchema,
  confidence: ProbabilitySchema.optional(),
});

/** Validates normalized results from any adapter, including custom implementations. */
export function validateDecisionResult<Q extends DecisionQuestions>(
  value: unknown,
  questions: Q,
  provider: string,
  options: { rounding?: number } = {},
): DecisionResult<Q> {
  if (!isValidRounding(options.rounding))
    throw new DecisionProviderError(provider, 'configuration', 'Invalid decision rounding');
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new DecisionProviderError(
      provider,
      'invalid_response',
      'Invalid normalized decision result',
      readDecisionFailureMetadata(value),
    );
  }

  // Snapshot and parse billing metadata immediately as each field is read so
  // subsequent getters (e.g. `answers`) cannot mutate `usage` before failure capture
  // or trigger re-reads of getter-backed adapter properties.
  const readField = (key: string): { ok: true; value: unknown } | { ok: false } => {
    try {
      return { ok: true, value: (value as Record<string, unknown>)[key] };
    } catch {
      return { ok: false };
    }
  };
  const safeParseField = <T>(
    field: { ok: true; value: unknown } | { ok: false },
    schema: z.ZodType<T>,
  ) => {
    if (!field.ok) return null;
    try {
      return schema.safeParse(field.value);
    } catch {
      return null;
    }
  };
  const modelField = readField('model');
  const parsedModel = safeParseField(modelField, FailureModelSchema);
  const usageField = readField('usage');
  const parsedUsage = safeParseField(usageField, UsageSchema);
  const costField = readField('cost');
  const parsedCost = safeParseField(costField, FailureCostSchema);
  const costAvailableField = readField('costAvailable');
  const failureMetadata: { model?: string; usage?: DecisionUsage; cost?: number | null } = {
    ...(parsedModel?.success ? { model: parsedModel.data } : {}),
    ...(parsedUsage?.success ? { usage: parsedUsage.data } : {}),
    ...(parsedCost?.success
      ? {
          cost:
            costAvailableField.ok && costAvailableField.value === false ? null : parsedCost.data,
        }
      : {}),
  };

  const providerField = readField('provider');
  const answersField = readField('answers');
  const latencyMsField = readField('latencyMs');
  const routingField = readField('routing');

  const invalid = () =>
    new DecisionProviderError(
      provider,
      'invalid_response',
      'Invalid normalized decision result',
      failureMetadata,
    );

  if (
    !providerField.ok ||
    !modelField.ok ||
    !usageField.ok ||
    !costField.ok ||
    !costAvailableField.ok ||
    !answersField.ok ||
    !latencyMsField.ok ||
    !routingField.ok ||
    !parsedModel?.success ||
    !parsedUsage?.success ||
    !parsedCost?.success
  ) {
    throw invalid();
  }

  try {
    const parsed = PublicResultSchema.safeParse({
      provider: providerField.value,
      model: parsedModel.data,
      usage: parsedUsage.data,
      cost: parsedCost.data,
      costAvailable: costAvailableField.value,
      latencyMs: latencyMsField.value,
      answers: answersField.value,
      routing: routingField.value,
    });
    if (!parsed.success || parsed.data.provider !== provider) throw invalid();
    const result = parsed.data;
    const answers = Object.fromEntries(
      Object.entries(result.answers).map(([id, answer]) => {
        if (questions[id]?.type !== 'probability') return [id, answer];
        const probability = PublicProbabilitySchema.safeParse(answer);
        if (!probability.success) throw invalid();
        return [
          id,
          {
            type: 'noul',
            noul: probability.data.probability,
            confidence: probability.data.confidence,
          },
        ];
      }),
    );
    const normalized = parseDecisionResponse(
      {
        model: result.model,
        usage: { input_tokens: result.usage.inputTokens, output_tokens: result.usage.outputTokens },
        answers,
        routing: result.routing,
      },
      questions,
      provider,
      options,
    );
    return {
      ...normalized,
      cost: result.cost,
      costAvailable: result.costAvailable,
      latencyMs: result.latencyMs,
    };
  } catch {
    throw invalid();
  }
}
