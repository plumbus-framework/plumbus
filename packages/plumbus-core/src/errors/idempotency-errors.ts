import { ErrorCode } from '../types/enums.js';
import { PlumbusError } from './plumbus-error.js';

/** Why an idempotency key was refused: different input, or a different principal. */
export type IdempotencyConflictReason = 'payload' | 'principal';

/**
 * The same idempotency key was reused with a different input (or by a different
 * principal). Code `idempotency_conflict`; HTTP 409. Not retryable with the same key.
 */
export class IdempotencyConflictError extends PlumbusError {
  readonly reason: IdempotencyConflictReason;

  constructor(reason: IdempotencyConflictReason, metadata?: Record<string, unknown>) {
    super(
      ErrorCode.IdempotencyConflict,
      reason === 'principal'
        ? 'Idempotency key belongs to a different principal'
        : 'Idempotency key reused with different input',
      { reason, ...metadata },
    );
    this.name = 'IdempotencyConflictError';
    this.reason = reason;
  }
}

/**
 * The call holding an idempotency claim failed or was abandoned before it stored a
 * result, so a caller waiting on it got nothing. Retryable: retrying with the same key
 * runs the operation again. Code `conflict`; HTTP 409; `metadata.retryable === true`.
 */
export class IdempotencyAbortedError extends PlumbusError {
  constructor(metadata?: Record<string, unknown>) {
    super(ErrorCode.Conflict, 'Idempotency claim aborted', {
      retryable: true,
      reason: 'idempotency_aborted',
      ...metadata,
    });
    this.name = 'IdempotencyAbortedError';
  }
}

/**
 * Another call with the same idempotency key is still running and did not finish
 * within the wait limit. Retryable: retry later with the same key.
 * Code `conflict`; HTTP 409; `metadata.retryable === true`.
 */
export class IdempotencyInProgressError extends PlumbusError {
  constructor(metadata?: Record<string, unknown>) {
    super(ErrorCode.Conflict, 'A request with this idempotency key is still in progress', {
      retryable: true,
      reason: 'idempotency_in_progress',
      ...metadata,
    });
    this.name = 'IdempotencyInProgressError';
  }
}

/**
 * Idempotency is misconfigured: a key was passed with no store configured, or an
 * MCP tool's input already declares the reserved `idempotencyKey` argument.
 */
export class IdempotencyConfigError extends PlumbusError {
  constructor(message: string, metadata?: Record<string, unknown>) {
    super(ErrorCode.Internal, message, metadata);
    this.name = 'IdempotencyConfigError';
  }
}

/**
 * The call's idempotency claim was taken over (its lease expired) before its work was
 * committed. The transaction rolls back, so only the new holder's work stands. Retryable: a
 * retry with the same key gets the new holder's result. Code `conflict`; HTTP 409.
 */
export class IdempotencyClaimLostError extends PlumbusError {
  constructor(metadata?: Record<string, unknown>) {
    super(ErrorCode.Conflict, 'Idempotency claim was taken over before the call committed', {
      retryable: true,
      reason: 'idempotency_claim_lost',
      ...metadata,
    });
    this.name = 'IdempotencyClaimLostError';
  }
}

/** Why an idempotency payload could not be hashed. */
export type IdempotencyPayloadErrorReason = 'unsupported_type' | 'circular' | 'too_deep';

/**
 * The (parsed) input of an idempotent call cannot be hashed: it holds a circular reference
 * (`circular`), a `toJSON()` that throws (`unsupported_type`), or `toJSON()` results nested
 * too deep (`too_deep`). Core 0.8.9 and earlier refused the same inputs with a plain
 * `validation` error. The call does not run. `metadata.path` locates the value
 * (`$["items"][0]`); the value itself is never included. Code `validation`; HTTP 400.
 */
export class IdempotencyPayloadError extends PlumbusError {
  readonly reason: IdempotencyPayloadErrorReason;

  constructor(reason: IdempotencyPayloadErrorReason, metadata?: Record<string, unknown>) {
    super(
      ErrorCode.Validation,
      reason === 'circular'
        ? 'Input cannot be hashed for idempotency: it contains a circular reference'
        : reason === 'too_deep'
          ? 'Input cannot be hashed for idempotency: its toJSON() results are nested too deep'
          : 'Input cannot be hashed for idempotency: it contains an unsupported value',
      { reason, ...metadata },
    );
    this.name = 'IdempotencyPayloadError';
    this.reason = reason;
  }
}
