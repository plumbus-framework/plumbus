// ── Flows Module ──
// Multi-step workflow engine: state machine, step executor, flow engine,
// triggers, scheduler, dead-letter handling, and flow service (ctx.flow).
// Supports capability steps, conditionals, delays, waits, parallel, and event-emit steps.
//
// Key exports: createFlowEngine, createFlowService, FlowRegistry, simulateFlow (in testing)

// ── Flow Registry ──
export { FlowRegistry } from './registry.js';

// ── Compiled definitions ──
export {
  CompiledFlowRegistry,
  DEFAULT_COMPILED_FLOWS_DIRECTORY,
  RETAINED_COMPILED_FLOWS_SUBDIRECTORY,
  loadCompiledFlowRegistryFromDirectory,
  tryLoadCompiledFlowRegistryFromDirectory,
} from './compiled-registry.js';
export type { PublishCompiledFlowOptions } from './compiled-registry.js';
export {
  COMPILED_FLOW_CONTRACT_VERSION,
  compileFlowDefinition,
  flowDefinitionId,
  hydrateCompiledFlow,
} from './compile-flow.js';
export type { CompileFlowOptions } from './compile-flow.js';
export {
  DEFINITION_STRATEGY_NOT_SUPPORTED,
  DefinitionInFlightStrategy,
  DefinitionStrategyNotSupportedError,
  assertSupportedDefinitionStrategy,
} from './definition-strategy.js';
export type { DefinitionInFlightStrategy as DefinitionInFlightStrategyName } from './definition-strategy.js';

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
  flowStartIntentsTable,
} from './schema.js';

// ── Durable deferred flow starts ──
export {
  claimDueFlowStartIntents,
  FLOW_START_INTENT_GRACE_MS,
  recoverFlowStartIntents,
} from './start-intents.js';
export type { FlowStartIntent } from './start-intents.js';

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
export type {
  AuthorizeFlowAccess,
  FlowAccessOperation,
  FlowAccessRequest,
  FlowClaimFilter,
  FlowDefinitionUnavailableInfo,
  FlowEngineConfig,
  FlowExecutionOwner,
  FlowSpineDispatchConfig,
  PendingFlowExecution,
} from './engine.js';

// ── Flow Triggers ──
export { createFlowTriggerHandler } from './triggers.js';

// ── Flow Scheduler ──
export {
  DEFAULT_SCHEDULE_CATCH_UP_MAX,
  computeNextRun,
  createFlowScheduler,
  planMissedSchedule,
} from './scheduler.js';
export type {
  MissedSchedulePlan,
  ReconcileSchedulesOptions,
  SchedulerConfig,
  ScheduleChange,
  ScheduleReconciliation,
} from './scheduler.js';

// ── Lease check for step transactions ──
export { requireFlowLease, withFlowLease } from './lease.js';

// ── ctx.flow Service ──
export { createFlowService } from './flow-service.js';

// ── Dead Letter ──
export {
  deadLetterFlow,
  replayDeadLetterFlow,
  retryDeadLetteredFlow,
  sweepFailedFlows,
  sweepFailedFlowsSince,
} from './dead-letter.js';
export type {
  OperatorRetryOptions,
  OperatorRetryPlacement,
  OperatorRetryResult,
  ReplayDeadLetterOptions,
  SweepFailedFlowsOptions,
  SweepFailedFlowsResult,
} from './dead-letter.js';

// ── Retention (opt-in sweep of finished framework rows) ──
export {
  FRAMEWORK_RETENTION_CLASSES,
  FRAMEWORK_RETENTION_DEFAULTS,
  pruneFrameworkTables,
  pruneSpineDispatchHints,
  resolveFrameworkRetentionOptions,
} from './retention.js';
export type {
  FrameworkRetentionClass,
  FrameworkRetentionClassOption,
  FrameworkRetentionOptions,
  FrameworkRetentionResult,
  PruneFrameworkTablesOptions,
  ResolvedFrameworkRetentionOptions,
} from './retention.js';

export {
  BUDGET_EXHAUSTED,
  BUDGET_STATE_KEY,
  BudgetExhaustedError,
  chargeExecutionBudget,
  consumeExecutionBudget,
  createExecutionBudgetLedger,
  readExecutionBudget,
  writeExecutionBudget,
} from './budget.js';
export type { ExecutionBudgetAmount, ExecutionBudgetLedger } from './budget.js';

export { validateSchedule } from './cron.js';
