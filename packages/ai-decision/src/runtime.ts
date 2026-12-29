/** Execute one validated decision through core's security, budget, and cost hooks. */
import { DecisionRegistry, defineDecision, isValidatedDefinition } from './definition.js';
import { DecisionProviderError } from './errors/index.js';
import type {
  DecisionCall,
  DecisionDefinition,
  DecisionQuestions,
  DecisionRequest,
  DecisionResult,
  DecisionRuntimeConfig,
  DecisionRuntimeHooks,
  DecisionState,
} from './types.js';
import {
  createDispatchedRequest,
  isValidRounding,
  prepareDecisionRequest,
  readDecisionFailureMetadata,
  validateDecisionResult,
} from './validation.js';

/** Byte length of `{"state":` (9) + `,"questions":` (13) + `}` (1). */
const BUDGET_WRAPPER_BYTES = 23;

interface CachedDefinitions {
  readonly snapshot: readonly DecisionDefinition[];
  readonly registry: DecisionRegistry;
}

const definitionsCache = new WeakMap<readonly DecisionDefinition[], CachedDefinitions>();

function getDefinitionsRegistry(
  definitions: readonly DecisionDefinition[] | undefined,
): DecisionRegistry | undefined {
  if (!definitions || definitions.length === 0) return undefined;
  const cached = definitionsCache.get(definitions);
  if (cached !== undefined && cached.snapshot.length === definitions.length) {
    let same = true;
    for (let i = 0; i < definitions.length; i++) {
      if (cached.snapshot[i] !== definitions[i]) {
        same = false;
        break;
      }
    }
    if (same) return cached.registry;
  }

  const registry = new DecisionRegistry();
  let allFrozenValidated = true;
  for (let i = 0; i < definitions.length; i++) {
    const def = definitions[i] as DecisionDefinition;
    if (!isValidatedDefinition(def)) allFrozenValidated = false;
    registry.register(def);
  }
  if (allFrozenValidated) {
    definitionsCache.set(definitions, { snapshot: definitions.slice(), registry });
  }
  return registry;
}

interface ParsedCallMeta {
  readonly provider: string | undefined;
  readonly model: string | undefined;
  readonly decision: string | Record<string, unknown> | undefined;
  readonly questions: Record<string, unknown> | undefined;
}

function parseOptionalBoundedString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= 256 ? trimmed : null;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseCallMeta(call: unknown): ParsedCallMeta | null {
  if (!isObjectRecord(call)) return null;
  const provider = parseOptionalBoundedString(call.provider);
  if (provider === null) return null;
  const model = parseOptionalBoundedString(call.model);
  if (model === null) return null;

  let decision: string | Record<string, unknown> | undefined;
  if (call.decision !== undefined) {
    if (typeof call.decision === 'string') {
      const trimmed = call.decision.trim();
      if (trimmed.length === 0 || trimmed.length > 256) return null;
      decision = trimmed;
    } else if (isObjectRecord(call.decision)) {
      decision = call.decision;
    } else {
      return null;
    }
  }

  let questions: Record<string, unknown> | undefined;
  if (call.questions !== undefined) {
    if (!isObjectRecord(call.questions)) return null;
    questions = call.questions;
  }

  if ((decision !== undefined) === (questions !== undefined)) return null;
  return { provider, model, decision, questions };
}

function isUnchangedSecureResult(
  secured: unknown,
  expectedState: DecisionState,
  expectedQuestions: DecisionQuestions,
): boolean {
  if (!isObjectRecord(secured)) return false;
  const proto = Object.getPrototypeOf(secured);
  if (proto !== Object.prototype && proto !== null) return false;
  if (secured.state !== expectedState || secured.questions !== expectedQuestions) return false;
  for (const key in secured) {
    if (!Object.hasOwn(secured, key)) continue;
    if (key !== 'state' && key !== 'questions') return false;
  }
  return true;
}

export async function runDecision<Q extends DecisionQuestions>(
  call: DecisionCall<Q>,
  config: DecisionRuntimeConfig | undefined,
  hooks: DecisionRuntimeHooks,
): Promise<DecisionResult<Q>> {
  const parsedCall = parseCallMeta(call);
  if (!config || parsedCall === null)
    throw new DecisionProviderError(
      'decision',
      'configuration',
      'Configure decision providers and supply a decision or questions',
    );
  const registry = getDefinitionsRegistry(config.definitions);
  const definition =
    parsedCall.decision === undefined
      ? undefined
      : defineDecision(
          typeof parsedCall.decision === 'string'
            ? registry?.has(parsedCall.decision)
              ? registry.get(parsedCall.decision)
              : config.registry
                ? config.registry.get(parsedCall.decision)
                : new DecisionRegistry().get(parsedCall.decision)
            : (call.decision as DecisionDefinition),
        );
  const providerKey = parsedCall.provider ?? definition?.provider ?? config.defaultProvider;
  const provider =
    providerKey && Object.hasOwn(config.providers, providerKey)
      ? config.providers[providerKey]
      : undefined;
  if (!provider)
    throw new DecisionProviderError(
      'decision',
      'configuration',
      'Decision provider is not registered',
    );
  // Adapter identity belongs to this dispatch, even if its owner replaces metadata later.
  const providerName = provider.name;
  const rounding = provider.rounding;
  if (!isValidRounding(rounding))
    throw new DecisionProviderError(
      providerName,
      'configuration',
      'Decision provider rounding must be a positive step of at most 0.01',
    );
  const model = parsedCall.model ?? definition?.model ?? config.defaultModel;
  let state: unknown;
  try {
    state = definition?.state ? definition.state.parse(call.state) : call.state;
  } catch {
    throw new DecisionProviderError(
      providerName,
      'invalid_request',
      'State does not match the decision schema',
    );
  }
  // Validate/snapshot before security scanning, and scan structured questions too.
  const prepared = prepareDecisionRequest(
    {
      state: state as DecisionState,
      questions: (definition?.questions ?? call.questions) as Q,
      model,
      signal: call.signal,
      timeoutMs: call.timeoutMs,
    },
    providerName,
  );
  const secured = hooks.secure({
    state: prepared.request.state,
    questions: prepared.request.questions,
  });
  const finalPrepared = isUnchangedSecureResult(
    secured,
    prepared.request.state,
    prepared.request.questions,
  )
    ? prepared
    : prepareDecisionRequest(
        { ...prepared.request, ...secured } as DecisionRequest<Q>,
        providerName,
      );
  const input = finalPrepared.request;
  if (input.signal?.aborted)
    throw new DecisionProviderError(
      providerName,
      'cancelled',
      'Decision cancelled before dispatch',
    );
  hooks.checkBudget(
    Math.ceil((finalPrepared.stateBytes + finalPrepared.questionsBytes + BUDGET_WRAPPER_BYTES) / 4),
  );

  const started = performance.now();
  let result: DecisionResult<Q>;
  try {
    // Keep the validation contract separate from the adapter-owned request object.
    const dispatched = createDispatchedRequest(finalPrepared);
    result = validateDecisionResult(
      await provider.decide(dispatched),
      input.questions,
      providerName,
      { rounding },
    );
  } catch (error) {
    const metadata = readDecisionFailureMetadata(error);
    await hooks.record({
      provider: providerName,
      model: metadata.model ?? model ?? 'unknown',
      decisionName: definition?.name,
      usage: metadata.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      cost: metadata.cost ?? null,
      latencyMs: performance.now() - started,
      status: 'failed',
      // Provider messages may contain caller content or HTTP response bodies.
      errorMessage:
        error instanceof DecisionProviderError
          ? `Decision provider ${error.kind}`
          : 'Decision provider failed',
    });
    throw error;
  }
  await hooks.record({
    provider: providerName,
    model: result.model,
    decisionName: definition?.name,
    usage: result.usage,
    cost: result.cost,
    latencyMs: performance.now() - started,
    status: 'success',
  });
  return result;
}
