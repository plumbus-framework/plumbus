// ── Flow Simulator ──
// Simulate flow execution in-memory without requiring a database or queue.
// Walks through steps sequentially, tracking state and step history.

import type { CapabilityRegistry } from '../execution/capability-registry.js';
import { FlowStatus, type StepHistoryEntry, StepStatus } from '../flows/state-machine.js';
import {
  buildHistoryEntry,
  executeStep,
  type StepExecutorDeps,
  type StepResult,
} from '../flows/step-executor.js';
import { buildStepDeps } from '../runtime/bootstrap.js';
import type { ExecutionContext } from '../types/context.js';
import type { FlowDefinition, FlowStep, ParallelStep } from '../types/flow.js';
import {
  createTestContext,
  getCachedCapabilityRegistry,
  type TestContextOptions,
} from './context.js';

const stepDepsCache = new WeakMap<CapabilityRegistry, StepExecutorDeps>();

function getCachedStepDeps(registry: CapabilityRegistry): StepExecutorDeps {
  let deps = stepDepsCache.get(registry);
  if (!deps) {
    deps = buildStepDeps(registry);
    stepDepsCache.set(registry, deps);
  }
  return deps;
}

// ── Simulation Result ──

export interface FlowSimulationResult {
  /** Final flow status */
  status: FlowStatus;
  /** Ordered history of step executions */
  history: StepHistoryEntry[];
  /** Final state after all steps */
  state: unknown;
  /** Step results indexed by step name */
  stepResults: Map<string, StepResult>;
  /** Error message if the flow failed */
  error?: string;
}

// ── Simulation Options ──

export interface SimulateFlowOptions extends TestContextOptions {
  /** Pre-built execution context */
  ctx?: ExecutionContext;
  /** Custom step executor deps (defaults: capabilities always succeed, conditions always true) */
  stepDeps?: Partial<StepExecutorDeps>;
  /** Maximum steps to execute (prevents infinite loops, default: 100) */
  maxSteps?: number;
  /** Override capability results by step name */
  capabilityResults?: Record<string, { success: boolean; data?: unknown; error?: unknown }>;
  /** Override condition evaluations by condition expression */
  conditionResults?: Record<string, boolean>;
}

/**
 * Simulate a flow execution in-memory, step by step.
 *
 * Usage:
 * ```ts
 * const result = await simulateFlow(myFlow, { orderId: "123" });
 * expect(result.status).toBe("completed");
 * expect(result.history).toHaveLength(3);
 * ```
 */
export async function simulateFlow(
  flow: FlowDefinition,
  input: unknown,
  options?: SimulateFlowOptions,
): Promise<FlowSimulationResult> {
  const ctx = options?.ctx ?? createTestContext(options);
  const maxSteps = options?.maxSteps ?? 100;

  // Build reverse lookup: capability name → step name (for capabilityResults matching)
  const capToStepName = new Map<string, string>();
  for (const step of flow.steps) {
    if (step.type === 'capability' && 'capability' in step && step.capability) {
      capToStepName.set(step.capability as string, step.name);
    }
  }

  // When capabilities are registered, reuse the cached registry and step deps
  let registryStepDeps: StepExecutorDeps | undefined;
  if (options?.capabilities && options.capabilities.length > 0) {
    const { registry } = getCachedCapabilityRegistry(options.capabilities);
    registryStepDeps = getCachedStepDeps(registry);
  }

  // Build step deps with configurable results
  const stepDeps: StepExecutorDeps = {
    executeCapability:
      options?.stepDeps?.executeCapability ??
      registryStepDeps?.executeCapability ??
      (async (name) => {
        // Match by capability name first, then fall back to step name
        const stepName = capToStepName.get(name);
        return (
          options?.capabilityResults?.[name] ??
          (stepName ? options?.capabilityResults?.[stepName] : undefined) ?? {
            success: true,
            data: {},
          }
        );
      }),
    evaluateCondition:
      options?.stepDeps?.evaluateCondition ??
      ((expression) => {
        if (options?.conditionResults?.[expression] !== undefined) {
          return options.conditionResults[expression] ?? true;
        }
        return true;
      }),
  };

  // Build step lookup
  const stepMap = new Map<string, FlowStep>();
  for (const step of flow.steps) {
    stepMap.set(step.name, step);
  }

  // Collect branch step names to skip during linear iteration
  const branchNames = new Set<string>();
  for (const step of flow.steps) {
    if (step.type === 'parallel' && 'branches' in step) {
      for (const b of (step as ParallelStep).branches) branchNames.add(b);
    }
  }

  const history: StepHistoryEntry[] = [];
  const stepResults = new Map<string, StepResult>();
  const flowInput = input;
  let state: unknown = flow.state
    ? (() => {
        const parsed = flow.state.safeParse({});
        return parsed.success ? parsed.data : {};
      })()
    : input;
  let executedCount = 0;

  // Start with the first step
  let currentStepIndex = 0;

  while (currentStepIndex < flow.steps.length && executedCount < maxSteps) {
    const step = flow.steps[currentStepIndex];
    if (!step) break;

    // Skip branch steps — they are executed by their parent parallel step
    if (branchNames.has(step.name)) {
      currentStepIndex++;
      continue;
    }

    executedCount++;

    const startedAt = ctx.time.now();
    const result = await executeStep(step, ctx, flowInput, state, stepDeps);
    const completedAt = ctx.time.now();

    const entry = buildHistoryEntry(step.name, result, startedAt, completedAt);
    history.push(entry);
    stepResults.set(step.name, result);
    state = mergeFlowState(state, result.data);

    // Handle step failure
    if (result.status === StepStatus.Failed) {
      return {
        status: FlowStatus.Failed,
        history,
        state,
        stepResults,
        error: result.error,
      };
    }

    // Handle flow control
    if (result.waitEvent) {
      // Flow is waiting for an event — stop simulation
      return {
        status: FlowStatus.Waiting,
        history,
        state,
        stepResults,
      };
    }

    if (result.delayDuration) {
      // In simulation, skip delays and continue to next step
      currentStepIndex++;
      continue;
    }

    if (result.parallelBranches) {
      // Execute parallel branches sequentially in simulation
      for (const branchName of result.parallelBranches) {
        const branchStep = stepMap.get(branchName);
        if (branchStep) {
          executedCount++;
          const bStart = ctx.time.now();
          const bResult = await executeStep(branchStep, ctx, flowInput, state, stepDeps);
          const bEnd = ctx.time.now();
          history.push(buildHistoryEntry(branchName, bResult, bStart, bEnd));
          stepResults.set(branchName, bResult);
          state = mergeFlowState(state, bResult.data);

          if (bResult.status === StepStatus.Failed) {
            return {
              status: FlowStatus.Failed,
              history,
              state,
              stepResults,
              error: bResult.error,
            };
          }
        }
      }
      currentStepIndex++;
      continue;
    }

    if (result.nextStep) {
      // Conditional branch — jump to the named step
      const nextIndex = flow.steps.findIndex((s) => s.name === result.nextStep);
      if (nextIndex >= 0) {
        currentStepIndex = nextIndex;
        continue;
      }
      // Named step not found — treat as completion of conditional
      currentStepIndex++;
      continue;
    }

    // Normal completion — advance to next step
    currentStepIndex++;
  }

  if (executedCount >= maxSteps) {
    return {
      status: FlowStatus.Failed,
      history,
      state,
      stepResults,
      error: `Exceeded maximum step limit (${maxSteps})`,
    };
  }

  return {
    status: FlowStatus.Completed,
    history,
    state,
    stepResults,
  };
}

function mergeFlowState(currentState: unknown, stepData: unknown): unknown {
  if (stepData === undefined) {
    return currentState;
  }

  if (
    currentState &&
    typeof currentState === 'object' &&
    !Array.isArray(currentState) &&
    stepData &&
    typeof stepData === 'object' &&
    !Array.isArray(stepData)
  ) {
    return {
      ...(currentState as Record<string, unknown>),
      ...(stepData as Record<string, unknown>),
    };
  }

  return stepData;
}
