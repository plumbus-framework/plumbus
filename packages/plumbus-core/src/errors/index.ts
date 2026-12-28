import { ErrorCode } from '../types/enums.js';
import type { ErrorService } from '../types/errors.js';
import { PlumbusError } from './plumbus-error.js';

export { PlumbusError } from './plumbus-error.js';
export {
  AISecurityBlockedError,
  AIBudgetExceededError,
  DataForbiddenError,
  DataInternalError,
  DataValidationError,
  EncryptionConfigError,
  EncryptionPayloadError,
} from './data-errors.js';
export {
  IdempotencyAbortedError,
  IdempotencyClaimLostError,
  IdempotencyConfigError,
  IdempotencyConflictError,
  type IdempotencyConflictReason,
  IdempotencyInProgressError,
  IdempotencyPayloadError,
  type IdempotencyPayloadErrorReason,
} from './idempotency-errors.js';
export { McpToolNameConflictError } from './mcp-errors.js';

function createError(
  code: ErrorCode,
  message: string,
  metadata?: Record<string, unknown>,
): PlumbusError {
  return new PlumbusError(code, message, metadata);
}

export class LeaseLostError extends PlumbusError {
  constructor(message: string, metadata?: Record<string, unknown>) {
    super(ErrorCode.LeaseLost, message, metadata);
    this.name = 'LeaseLostError';
  }
}

/**
 * A flow step this worker was running was abandoned because the worker pool shut down
 * before the step finished (`flowStopTimeoutMs`). It is the step's `ctx.signal` abort
 * reason, and any later attempt by that step to commit its result, extend or release
 * its lease, or finalize the flow is refused with it. The lease is left to expire so
 * another worker re-runs the step. A `LeaseLostError`, so lease-lost handling applies.
 */
export class FlowStepAbandonedError extends LeaseLostError {
  constructor(executionId: string, metadata?: Record<string, unknown>) {
    super(`Flow execution "${executionId}" was abandoned by a shutting-down worker`, {
      executionId,
      reason: 'worker_shutdown',
      ...metadata,
    });
    this.name = 'FlowStepAbandonedError';
  }
}

/**
 * A queue delivery (event handler or job) this worker was handling was abandoned because
 * the worker pool shut down before the handler finished (`flowStopTimeoutMs`). It is the
 * handler's `ctx.signal` abort reason. The worker settles the delivery with it at once
 * without acknowledging the message, marking it processed, dead-lettering it, or writing
 * the job's result, so a durable queue redelivers it after its visibility timeout. A
 * `LeaseLostError`, so lease-lost handling applies.
 */
export class DeliveryAbandonedError extends LeaseLostError {
  constructor(eventId: string, metadata?: Record<string, unknown>) {
    super(`Delivery of "${eventId}" was abandoned by a shutting-down worker`, {
      eventId,
      reason: 'worker_shutdown',
      ...metadata,
    });
    this.name = 'DeliveryAbandonedError';
  }
}

/**
 * True when `reason` (typically `ctx.signal.reason`) says the worker abandoned this work
 * at shutdown: a {@link FlowStepAbandonedError} or {@link DeliveryAbandonedError}.
 */
export function isWorkerAbandonment(reason: unknown): boolean {
  return reason instanceof FlowStepAbandonedError || reason instanceof DeliveryAbandonedError;
}

/**
 * Raised as the AbortSignal reason when a flow step is cancelled via
 * `flows.cancel()`. Surfaced to capability handlers that await cancelable
 * HTTP/AI calls (the DOM `fetch` maps abort to a `DOMException('AbortError')`
 * — the reason is available via `signal.reason`).
 */
export class FlowCancelledError extends PlumbusError {
  constructor(executionId: string, metadata?: Record<string, unknown>) {
    super(ErrorCode.Cancelled, `Flow execution "${executionId}" was cancelled`, {
      executionId,
      ...metadata,
    });
    this.name = 'FlowCancelledError';
  }
}

export class UnauthorizedError extends PlumbusError {
  constructor(message: string, metadata?: Record<string, unknown>) {
    super(ErrorCode.Unauthorized, message, metadata);
    this.name = 'UnauthorizedError';
  }
}

export function createErrorService(): ErrorService {
  return {
    validation: (message, metadata) => createError(ErrorCode.Validation, message, metadata),
    notFound: (message, metadata) => createError(ErrorCode.NotFound, message, metadata),
    forbidden: (message, metadata) => createError(ErrorCode.Forbidden, message, metadata),
    conflict: (message, metadata) => createError(ErrorCode.Conflict, message, metadata),
    internal: (message, metadata) => createError(ErrorCode.Internal, message, metadata),
    dependencyViolation: (message, metadata) =>
      createError(ErrorCode.DependencyViolation, message, metadata),
  };
}

// Duck-type check with instanceof fast-path.
// Accepts both PlumbusError class instances and plain objects with {code, message}
// for backward compatibility with test mocks and manual construction.
export function isPlumbusError(value: unknown): value is PlumbusError {
  if (value instanceof PlumbusError) return true;
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.code === 'string' &&
    typeof obj.message === 'string' &&
    Object.values(ErrorCode).includes(obj.code as ErrorCode)
  );
}
