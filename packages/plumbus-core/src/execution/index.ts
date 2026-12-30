// ── Execution Module ──
// Capability execution pipeline: context factory, authorization (deny-by-default),
// capability executor (validate → authorize → execute → audit), idempotent execution
// (executeIdempotent: one run per idempotency key, replayed on retry), and capability registry.
//
// Key exports: executeCapability, createExecutionContext, evaluateAccess, CapabilityRegistry

export { createExecutionContext } from './context-factory.js';
export type { ContextDependencies } from './context-factory.js';

export {
  authorizeCapability,
  executeCapability,
} from './capability-executor.js';
export type {
  CapabilityResult,
  ExecuteCapabilityOptions,
  ExecutionFailure,
  ExecutionResult,
} from './capability-executor.js';

export type { CapabilityErrorInfo } from './capability-error-hook.js';

export {
  capabilityIdempotencyTtlMs,
  executeIdempotent,
  MAX_IDEMPOTENCY_KEY_LENGTH,
} from './execute-idempotent.js';
export type {
  ExecuteIdempotentOptions,
  IdempotentCapabilityResult,
} from './execute-idempotent.js';

export { hasAuthRole } from './auth-roles.js';
export { evaluateAccess } from './authorization.js';
export type { AuthorizationResult } from './authorization.js';

export { CapabilityRegistry } from './capability-registry.js';

export {
  getCanonicalCapabilityName,
  isCanonicalCapabilityName,
} from './canonical-name.js';
export type { CanonicalCapabilityRef } from './canonical-name.js';

export {
  buildCapabilityRuntimeDeps,
  buildDependencyViolationMessage,
  buildRegistryInvoker,
  createCapabilityInvokeService,
  createUnavailableCapabilityService,
} from './capability-invocation.js';
export type {
  DependencyViolationMetadata,
  DependencyViolationReason,
  InternalCapabilityInvoker,
} from './capability-invocation.js';

export { wireContextDependencies } from './context-deps.js';
export type { WireContextDependenciesOptions } from './context-deps.js';

export {
  CapabilityOutputValidationError,
  createTransactionRunner,
  resolveTransactionRunOptions,
  shouldUseTransactionalOutbox,
} from './transactional-outbox.js';
export { createDeferredTransaction, type DeferredTransaction } from './deferred-transaction.js';
export {
  DEFAULT_TRANSACTION_ACQUIRE_TIMEOUT_MS,
  DEFAULT_TRANSACTION_BEGIN,
} from './transaction-defaults.js';
export type {
  DurableDispatchRunnerConfig,
  TransactionRunnerConfig,
} from './transactional-outbox.js';
