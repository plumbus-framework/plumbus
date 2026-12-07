import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  IdempotencyAbortedError,
  IdempotencyConflictError,
  isPlumbusError,
  UnauthorizedError,
} from '../errors/index.js';
import {
  buildIdempotencyStoreKey,
  hashIdempotencyPayload,
  type IdempotencyPrincipal,
  type IdempotencyRecord,
  type IdempotencyStore,
  isAnonymousIdempotencyPrincipal,
  parseIdempotencyTtl,
} from '../idempotency/index.js';
import type { CapabilityContract } from '../types/capability.js';
import type { ExecutionContext } from '../types/context.js';
import { evaluateAccess } from './authorization.js';
import { getCanonicalCapabilityName } from './canonical-name.js';
import {
  type CapabilityResult,
  type ExecutionFailure,
  type ExecutionResult,
  executeCapability,
  recordAudit,
} from './capability-executor.js';

/** Longest idempotency key accepted (characters). */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

export interface ExecuteIdempotentOptions {
  /** The caller's idempotency key: one per logical operation, reused on retry. */
  key: string;
  /** Where claims and results live (shared across transports and instances when durable). */
  store: IdempotencyStore;
  /** Stored-result lifetime. Default: the capability policy `ttl`, else the store default. */
  ttlMs?: number;
}

/** Result of {@link executeIdempotent}: `replayed` is true when the stored result was returned. */
export type IdempotentCapabilityResult<T = unknown> =
  | (ExecutionResult<T> & { replayed: boolean })
  | ExecutionFailure;

/** Stored-result TTL from the capability policy, when it declares one. */
export function capabilityIdempotencyTtlMs(capability: CapabilityContract): number | undefined {
  const ttl = capability.idempotency?.ttl;
  return ttl === undefined ? undefined : parseIdempotencyTtl(ttl);
}

function failure(error: ExecutionFailure['error']): ExecutionFailure {
  return { success: false, error };
}

async function replay<T>(
  ctx: ExecutionContext,
  capability: CapabilityContract,
  canonicalName: string,
  record: IdempotencyRecord,
): Promise<IdempotentCapabilityResult<T>> {
  const current = ctx.__runtime?.correlationId;
  const original = record.correlationId ?? current;
  const replayCtx: ExecutionContext = {
    ...ctx,
    __runtime: { ...ctx.__runtime, correlationId: original },
  };
  await recordAudit(replayCtx, capability, canonicalName, 'success', {
    idempotentReplay: true,
    ...(current !== undefined && current !== original ? { replayCorrelationId: current } : {}),
  });
  return { success: true, data: record.result as T, replayed: true };
}

/**
 * @internal Shared by {@link executeIdempotent} and nested `ctx.capabilities.invoke`.
 * `execute` runs the capability (with the context it is given) when the key is new.
 */
export async function runIdempotent<T>(
  capability: CapabilityContract,
  ctx: ExecutionContext,
  rawInput: unknown,
  options: ExecuteIdempotentOptions,
  execute: (execCtx: ExecutionContext) => Promise<CapabilityResult<T>>,
): Promise<IdempotentCapabilityResult<T>> {
  const canonicalName = getCanonicalCapabilityName(capability);
  const { key, store } = options;

  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return failure(
      ctx.errors.validation(
        `Idempotency key must be a non-empty string of at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
        { capability: canonicalName },
      ),
    );
  }

  // Invalid input and denied access never touch the store; the executor reports (and audits)
  // them exactly as for a call without a key. A stored result is only replayed to a caller
  // that is still allowed to run the capability.
  const parsed = capability.input.safeParse(rawInput);
  if (!parsed.success || !evaluateAccess(capability.access, ctx.auth).allowed) {
    const result = await execute(ctx);
    return result.success ? { ...result, replayed: false } : result;
  }

  const principal: IdempotencyPrincipal = {
    userId: ctx.auth.userId,
    tenantId: ctx.auth.tenantId,
  };
  if (isAnonymousIdempotencyPrincipal(principal)) {
    return failure(
      new UnauthorizedError('Idempotency keys require an authenticated caller', {
        capability: canonicalName,
      }),
    );
  }

  const storeKey = buildIdempotencyStoreKey(canonicalName, principal, key);
  let payloadHash: string;
  try {
    payloadHash = hashIdempotencyPayload(parsed.data);
  } catch (err) {
    return failure(
      ctx.errors.validation('Input cannot be hashed for idempotency', {
        capability: canonicalName,
        reason: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  const ttlMs = options.ttlMs ?? capabilityIdempotencyTtlMs(capability);
  const claim = await store.claim(
    storeKey,
    payloadHash,
    principal,
    ttlMs !== undefined ? { ttlMs } : undefined,
  );

  if (claim.status === 'replay') {
    return replay(ctx, capability, canonicalName, claim.record);
  }
  if (claim.status === 'conflict') {
    return failure(new IdempotencyConflictError(claim.reason, { capability: canonicalName }));
  }
  if (claim.status === 'in-flight') {
    let record: IdempotencyRecord;
    try {
      record = await claim.wait;
    } catch (err) {
      return failure(
        isPlumbusError(err) ? err : new IdempotencyAbortedError({ capability: canonicalName }),
      );
    }
    return replay(ctx, capability, canonicalName, record);
  }

  const correlationId = ctx.__runtime?.correlationId ?? randomUUID();
  const execCtx: ExecutionContext = {
    ...ctx,
    __runtime: { ...ctx.__runtime, correlationId },
  };
  const lease = claim.leaseToken !== undefined ? { leaseToken: claim.leaseToken } : {};
  const abort = (): Promise<void> => store.abort(storeKey, lease);

  let result: CapabilityResult<T>;
  try {
    result = await execute(execCtx);
  } catch (err) {
    await abort();
    throw err;
  }
  if (!result.success) {
    await abort();
    return result;
  }

  const complete = (): Promise<void> =>
    store.complete(storeKey, result.data, {
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      correlationId,
      ...lease,
    });
  // Nested inside a transactional parent and sharing its transaction scope: the child's writes
  // only stand once the parent commits, so the result is stored on commit and the claim is
  // released on rollback. A child that does not share the scope (it declares external or AI
  // effects, or is not an action/event handler) has already done its work for good, so its
  // result is stored now: a parent rollback must not let a retry run those effects again.
  const sharedScope = ctx.__runtime?.transactionScope;
  const postCommit = sharedScope ? ctx.__runtime?.deferredPostCommit : undefined;
  const onRollback = sharedScope ? ctx.__runtime?.deferredRollback : undefined;
  if (postCommit && onRollback) {
    postCommit.push(complete);
    onRollback.push(abort);
  } else {
    await complete();
  }
  return { ...result, replayed: false };
}

/**
 * Run a capability at most once per idempotency key.
 *
 * The key is scoped to the canonical capability name, tenant and user. The first call claims
 * it, runs `executeCapability`, and stores a successful result (failures are not stored and
 * release the claim). A repeat with the same key and input returns the stored result and
 * writes an audit record with `idempotentReplay: true` under the original correlation ID.
 * A concurrent repeat waits for the first call. The same key with a different input fails
 * with `IdempotencyConflictError` (`idempotency_conflict`, HTTP 409). If the first call fails
 * while a repeat waits, the repeat gets a retryable `IdempotencyAbortedError`.
 * Anonymous callers cannot use keys (`UnauthorizedError`).
 */
export async function executeIdempotent<TInput extends z.ZodTypeAny, TOutput extends z.ZodTypeAny>(
  capability: CapabilityContract<TInput, TOutput>,
  ctx: ExecutionContext,
  input: unknown,
  options: ExecuteIdempotentOptions,
): Promise<IdempotentCapabilityResult<z.infer<TOutput>>> {
  const anyCap = capability as unknown as CapabilityContract;
  return runIdempotent<z.infer<TOutput>>(anyCap, ctx, input, options, (execCtx) =>
    executeCapability(capability, execCtx, input),
  );
}
