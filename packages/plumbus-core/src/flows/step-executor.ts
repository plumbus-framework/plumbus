import { isPermanentFailure } from '../config/index.js';
import type { ExecutionContext } from '../types/context.js';
import { FlowStepType } from '../types/enums.js';
import type { CapabilityStep, ConditionalStep, EventEmitStep, FlowStep } from '../types/flow.js';
import { type StepHistoryEntry, StepStatus } from './state-machine.js';

export interface StepResult {
  status: StepStatus;
  /** Successful capability output that should be merged into flow state */
  data?: unknown;
  /** For condition steps: the chosen branch step name */
  nextStep?: string;
  /** For wait steps: the event we're waiting for */
  waitEvent?: string;
  /** For delay steps: the delay duration string */
  delayDuration?: string;
  /** For parallel steps: the branch names to execute concurrently */
  parallelBranches?: string[];
  /** Error message if the step failed */
  error?: string;
  permanent?: boolean;
}

export interface StepExecutorDeps {
  /** Execute a named capability and return its output */
  executeCapability: (
    capabilityName: string,
    ctx: ExecutionContext,
    input: unknown,
  ) => Promise<{
    success: boolean;
    data?: unknown;
    error?: unknown;
    /**
     * Set by `buildStepDeps` when a resolved capability ran and failed (`error` is then a
     * `PlumbusErrorLike`). The worker pool reports these failures to `onCapabilityError`.
     */
    capability?: { name: string; domain: string };
  }>;
  /** Evaluate a condition expression against the flow state */
  evaluateCondition: (expression: string, state: unknown) => boolean;
}

/**
 * Execute a single flow step. Returns a StepResult describing what happened
 * and what should happen next (next step, wait, delay, parallel branches).
 *
 * @param flowInput — the original flow trigger input (immutable after start)
 * @param state     — the mutable flow state accumulated across steps
 */
export async function executeStep(
  step: FlowStep,
  ctx: ExecutionContext,
  flowInput: unknown,
  state: unknown,
  deps: StepExecutorDeps,
): Promise<StepResult> {
  switch (step.type) {
    case FlowStepType.Capability:
      return executeCapabilityStep(step, ctx, flowInput, state, deps);
    case FlowStepType.Conditional:
      return executeConditionalStep(step, state, deps);
    case FlowStepType.Wait:
      return { status: StepStatus.Completed, waitEvent: step.event };
    case FlowStepType.Delay:
      return { status: StepStatus.Completed, delayDuration: step.duration };
    case FlowStepType.Parallel:
      return { status: StepStatus.Completed, parallelBranches: step.branches };
    case FlowStepType.EventEmit:
      return executeEventEmitStep(step, ctx, flowInput, state);
    default:
      return {
        status: StepStatus.Failed,
        error: `Unknown step type: ${(step as FlowStep).type}`,
      };
  }
}

/**
 * Resolve explicit step inputs, or merge flow input and state when none are declared.
 *
 * Step input values can reference flow input or state via template strings:
 *   `$input.fieldName` — resolves to the corresponding field from flowInput
 *   `$state.fieldName` — resolves to the corresponding field from state
 *   any other value     — used as-is (literal)
 */
function resolveStepPayload(
  stepInput: Record<string, unknown> | undefined,
  flowInput: unknown,
  state: unknown,
): Record<string, unknown> {
  const inputObj = (flowInput && typeof flowInput === 'object' ? flowInput : {}) as Record<
    string,
    unknown
  >;
  const stateObj = (state && typeof state === 'object' ? state : {}) as Record<string, unknown>;

  if (!stepInput) return { ...inputObj, ...stateObj };

  // When step.input is set, only the declared keys are passed (avoids strict Zod rejects).
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stepInput)) {
    if (typeof value === 'string' && value.startsWith('$input.')) {
      resolved[key] = inputObj[value.slice(7)];
    } else if (typeof value === 'string' && value.startsWith('$state.')) {
      resolved[key] = stateObj[value.slice(7)];
    } else {
      resolved[key] = value;
    }
  }

  return resolved;
}

async function executeCapabilityStep(
  step: CapabilityStep,
  ctx: ExecutionContext,
  flowInput: unknown,
  state: unknown,
  deps: StepExecutorDeps,
): Promise<StepResult> {
  try {
    const capInput = resolveStepPayload(step.input, flowInput, state);
    const capabilityName = step.capability ?? step.name;
    const result = await deps.executeCapability(capabilityName, ctx, capInput);
    if (result.success) {
      return { status: StepStatus.Completed, data: result.data };
    }
    return {
      status: StepStatus.Failed,
      permanent: isPermanentFailure(result.error),
      error:
        typeof result.error === 'object' && result.error !== null
          ? JSON.stringify(result.error)
          : String(result.error),
    };
  } catch (err) {
    return {
      status: StepStatus.Failed,
      error: err instanceof Error ? err.message : String(err),
      permanent: isPermanentFailure(err),
    };
  }
}

function executeConditionalStep(
  step: ConditionalStep,
  state: unknown,
  deps: StepExecutorDeps,
): StepResult {
  try {
    return {
      status: StepStatus.Completed,
      nextStep: deps.evaluateCondition(step.if, state) ? step.then : step.else,
    };
  } catch (err) {
    return { status: StepStatus.Failed, error: err instanceof Error ? err.message : String(err) };
  }
}

async function executeEventEmitStep(
  step: EventEmitStep,
  ctx: ExecutionContext,
  flowInput: unknown,
  state: unknown,
): Promise<StepResult> {
  try {
    await ctx.events.emit(step.event, resolveStepPayload(undefined, flowInput, state));
    return { status: StepStatus.Completed };
  } catch (err) {
    return {
      status: StepStatus.Failed,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Build a StepHistoryEntry for audit/persistence.
 */
export function buildHistoryEntry(
  stepName: string,
  result: StepResult,
  startedAt: Date,
  completedAt: Date,
): StepHistoryEntry {
  return {
    step: stepName,
    status: result.status,
    startedAt: startedAt.toISOString(),
    completedAt: completedAt.toISOString(),
    error: result.error,
  };
}
