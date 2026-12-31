// ── Flows Module ──
// Multi-step workflow engine: state machine, step executor, flow engine,
// triggers, scheduler, dead-letter handling, and flow service (ctx.flow).
// Supports capability steps, conditionals, delays, waits, parallel, and event-emit steps.
//
// Key exports: createFlowEngine, createFlowService, FlowRegistry, simulateFlow (in testing)

// ── Flow Registry ──
export { FlowRegistry } from './registry.js';
export { collectBranchNames, mergeExecutionState } from './step-state.js';
export { validateFlowSteps } from './step-validation.js';

// ── Flow State Machine ──
export {
  FlowStatus,
  StepStatus,
  assertTransition,
  isTerminal,
  isValidTransition,
} from './state-machine.js';
export type { StepHistoryEntry } from './state-machine.js';

// ── Flow Schemas (Drizzle tables) ──
export {
  flowDeadLetterTable,
  flowExecutionsTable,
  flowSchedulesTable,
} from './schema.js';

// ── Flow condition evaluation ──
export {
  evaluateFlowCondition,
  FlowConditionError,
  FLOW_CONDITION_SYNTAX_HINT,
  normalizeFlowConditionExpression,
} from './evaluate-condition.js';

// ── Flow Step Executor ──
export { buildHistoryEntry, executeStep } from './step-executor.js';
export type { StepExecutorDeps, StepResult } from './step-executor.js';

// ── Flow Engine ──
export { computeRetryDelay, createFlowEngine, generateWorkerId } from './engine.js';
export type { FlowEngineConfig } from './engine.js';

// ── Flow Triggers ──
export { createFlowTriggerHandler } from './triggers.js';

// ── Flow Scheduler ──
export {
  computeNextRun,
  createFlowScheduler,
  DEFAULT_SCHEDULE_CATCH_UP_MAX,
  planMissedSchedule,
} from './scheduler.js';
export type {
  MissedSchedulePlan,
  ReconcileSchedulesOptions,
  SchedulerConfig,
} from './scheduler.js';

// ── Lease check for step transactions ──
export { requireFlowLease, withFlowLease } from './lease.js';

// ── ctx.flow Service ──
export { createFlowService } from './flow-service.js';

// ── Dead Letter ──
export { deadLetterFlow, sweepFailedFlows, replayDeadLetterFlow } from './dead-letter.js';

export { validateSchedule } from './cron.js';
