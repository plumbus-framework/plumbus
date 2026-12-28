import { randomUUID } from 'node:crypto';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { z } from 'zod';
import {
  IdempotencyAbortedError,
  IdempotencyConfigError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  IdempotencyPayloadError,
  isPlumbusError,
  UnauthorizedError,
} from '../errors/index.js';
import {
  buildIdempotencyStoreKey,
  hashIdempotencyPayload,
  type IdempotencyCompleteOptions,
  type IdempotencyPrincipal,
  type IdempotencyRecord,
  type IdempotencyStore,
  type IdempotencyStoreOptions,
  isAnonymousIdempotencyPrincipal,
  legacyIdempotencyPayloadHash,
  parseIdempotencyTtl,
  principalsMatch,
  requiresTransactionalIdempotency,
  transactionalStoreProblem,
} from '../idempotency/index.js';
import type { CapabilityContract } from '../types/capability.js';
import type { ExecutionContext, PendingIdempotentCall } from '../types/context.js';
import { evaluateAccess } from './authorization.js';
import { shouldUseTransactionalOutbox } from './transactional-outbox.js';
import { getCanonicalCapabilityName } from './canonical-name.js';
import {
  type CapabilityResult,
  type ExecuteCapabilityOptions,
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
  /**
   * The input exactly as the transport received it, before any parsing, when `input` is not
   * that (for example `@plumbus/api` hands the capability its already-parsed input, as it
   * did in 0.3.1). The payload hash is computed from `capability.input.parse(hashInput)`, so
   * a key sent over HTTP and retried over MCP hashes the same value even when the input
   * schema transforms it. The capability still runs with `input`. Default: `input`.
   */
  hashInput?: unknown;
  /**
   * Where the call's capability runs its transaction, for a store that keeps keys in a
   * database (`createDatabaseIdempotencyStore`): the `database` and `plane` the core `/api`
   * routes pass for the same call. Without it such a store refuses the claim. The caller's
   * `auth` is always passed (a store that picks the database per caller reads it).
   */
  storeOptions?: Pick<IdempotencyStoreOptions, 'database' | 'plane'>;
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

/**
 * Environment variable choosing the payload hash written to the store: `v1` writes the
 * hash of core 0.8.9 and earlier, for a rolling upgrade in which instances not yet upgraded
 * share the store; anything else (the default) writes `v2`. Both versions are always read.
 */
export const IDEMPOTENCY_HASH_VERSION_ENV = 'PLUMBUS_IDEMPOTENCY_HASH_VERSION';

function writesLegacyHash(): boolean {
  return process.env[IDEMPOTENCY_HASH_VERSION_ENV]?.trim().toLowerCase() === 'v1';
}

/** Stores already warned about (one warning each per process, not per call). */
const legacyMatchWarned = new WeakSet<IdempotencyStore>();
const legacyWriteWarned = new WeakSet<IdempotencyStore>();

function warnOnce(
  warned: WeakSet<IdempotencyStore>,
  store: IdempotencyStore,
  ctx: ExecutionContext,
  message: string,
  meta: Record<string, unknown>,
): void {
  if (warned.has(store)) return;
  warned.add(store);
  ctx.logger.warn(message, meta);
}

/** The other version's hash of the same input, or `undefined` when it cannot be computed. */
function alternateHash(data: unknown, legacyPrimary: boolean): string | undefined {
  try {
    return legacyPrimary ? hashIdempotencyPayload(data) : legacyIdempotencyPayloadHash(data);
  } catch {
    return undefined;
  }
}

function failure(error: ExecutionFailure['error']): ExecutionFailure {
  return { success: false, error };
}

async function replay<T>(
  ctx: ExecutionContext,
  capability: CapabilityContract,
  canonicalName: string,
  record: Pick<IdempotencyRecord, 'result' | 'correlationId'>,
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
 * @internal Why this call would not run in a database transaction, or `undefined` when it would.
 */
export function transactionProblem(
  capability: CapabilityContract,
  ctx: ExecutionContext,
): string | undefined {
  if (!shouldUseTransactionalOutbox(capability, ctx)) {
    return 'it does not run in a transaction (see execution.transactionalOutbox)';
  }
  const runtime = ctx.__runtime;
  if (runtime?.transactionScope === undefined) {
    return runtime?.withTransaction === undefined
      ? 'this context has no database transaction'
      : undefined;
  }
  // Inside a caller's transaction the result is stored with it, and given up with it.
  return runtime.deferredPostCommit === undefined || runtime.deferredRollback === undefined
    ? "its caller's transaction runner provides no deferred and rollback callbacks"
    : undefined;
}

type PendingOutcome = Awaited<PendingIdempotentCall['result']>;

/**
 * @internal Shared by {@link executeIdempotent} and nested `ctx.capabilities.invoke`.
 * `execute` runs the capability (with the context and options it is given) when the key is new.
 */
export async function runIdempotent<T>(
  capability: CapabilityContract,
  ctx: ExecutionContext,
  rawInput: unknown,
  options: ExecuteIdempotentOptions,
  execute: (
    execCtx: ExecutionContext,
    execOptions?: ExecuteCapabilityOptions,
  ) => Promise<CapabilityResult<T>>,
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
  // The hash covers one parse of what the transport received, whatever `rawInput` is.
  const hashed = 'hashInput' in options ? capability.input.safeParse(options.hashInput) : parsed;
  if (!parsed.success || !hashed.success || !evaluateAccess(capability.access, ctx.auth).allowed) {
    const result = await execute(ctx);
    return result.success ? { ...result, replayed: false } : result;
  }

  const principal: IdempotencyPrincipal = {
    userId: ctx.auth.userId,
    tenantId: ctx.auth.tenantId,
  };
  if (isAnonymousIdempotencyPrincipal(principal)) {
    // Keys are scoped to a principal, so an anonymous caller cannot have one. A capability
    // that requires keys refuses the call; otherwise the key is ignored, as over HTTP.
    if (capability.idempotency?.mode === 'required') {
      return failure(
        new UnauthorizedError('Idempotency keys require an authenticated caller', {
          capability: canonicalName,
        }),
      );
    }
    const result = await execute(ctx);
    return result.success ? { ...result, replayed: false } : result;
  }

  // `commit: 'transactional'`: refuse before anything runs when the promise cannot be kept.
  const strict = requiresTransactionalIdempotency(capability);
  if (strict) {
    const problem = transactionalStoreProblem(store) ?? transactionProblem(capability, ctx);
    if (problem !== undefined) {
      return failure(
        new IdempotencyConfigError(
          `"${canonicalName}" declares idempotency.commit 'transactional', but ${problem}`,
          { capability: canonicalName },
        ),
      );
    }
  }

  const storeKey = buildIdempotencyStoreKey(canonicalName, principal, key);
  // Version 2 is written by default. Version 1 is written only when the operator opts in for
  // a rolling upgrade (instances still on core 0.8.9 or earlier only recognise version 1).
  const legacyPrimary = writesLegacyHash();
  let payloadHash: string;
  try {
    payloadHash = legacyPrimary
      ? legacyIdempotencyPayloadHash(hashed.data)
      : hashIdempotencyPayload(hashed.data);
  } catch (err) {
    // Fail closed: an input the hash cannot encode faithfully never runs and never touches
    // the store, so two different inputs can never share a stored result.
    if (err instanceof IdempotencyPayloadError) {
      return failure(
        new IdempotencyPayloadError(err.reason, { ...err.metadata, capability: canonicalName }),
      );
    }
    return failure(
      ctx.errors.validation('Input cannot be hashed for idempotency', {
        capability: canonicalName,
      }),
    );
  }
  const ttlMs = options.ttlMs ?? capabilityIdempotencyTtlMs(capability);

  // Nested inside a transactional parent and sharing its transaction scope: the child's writes
  // only stand once the parent commits, so the result is stored on commit and the claim is
  // released on rollback. A child that does not share the scope (it declares external or AI
  // effects, or is not an action/event handler) has already done its work for good, so its
  // result is stored now: a parent rollback must not let a retry run those effects again.
  const sharedScope = ctx.__runtime?.transactionScope;
  const postCommit = sharedScope ? ctx.__runtime?.deferredPostCommit : undefined;
  const onRollback = sharedScope ? ctx.__runtime?.deferredRollback : undefined;
  let deferred:
    | {
        postCommit: Array<() => Promise<void>>;
        onRollback: Array<() => Promise<void>>;
        pendingCalls: Map<string, PendingIdempotentCall>;
      }
    | undefined;
  if (sharedScope !== undefined && postCommit !== undefined && onRollback !== undefined) {
    // Custom transaction runners may not create the map; the built-in one clears it on commit.
    sharedScope.pendingIdempotency ??= new Map();
    deferred = { postCommit, onRollback, pendingCalls: sharedScope.pendingIdempotency };
  }
  // The claim of a call whose result is stored on commit is written through the parent's
  // transaction when the store can: it then needs no second pool connection (the parent
  // holds one, and a small pool may have no other) and rolls back with the parent.
  const claimTransaction = deferred !== undefined ? sharedScope?.db : undefined;

  // The same key earlier in this transaction: the store holds that call's claim open until
  // commit, so waiting on the store would never end. Answer from the pending call instead.
  for (let pending = deferred?.pendingCalls.get(storeKey); pending !== undefined; ) {
    if (!principalsMatch(pending.principal, principal)) {
      return failure(new IdempotencyConflictError('principal', { capability: canonicalName }));
    }
    if (pending.payloadHash !== payloadHash) {
      return failure(new IdempotencyConflictError('payload', { capability: canonicalName }));
    }
    const outcome = await pending.result;
    if (outcome.status === 'completed') {
      return replay(ctx, capability, canonicalName, outcome);
    }
    if (outcome.status === 'failed') {
      return failure(new IdempotencyAbortedError({ capability: canonicalName }));
    }
    // `released`: the earlier call never ran here (the store answered it); ask the store too.
    pending = deferred?.pendingCalls.get(storeKey);
  }

  // Registered before the claim (no await in between), so a concurrent repeat in this
  // transaction waits for this call instead of for the store's claim.
  let settle: (outcome: PendingOutcome) => void = () => {};
  if (deferred !== undefined) {
    const outcome = new Promise<PendingOutcome>((resolve) => {
      settle = resolve;
    });
    deferred.pendingCalls.set(storeKey, { payloadHash, principal, result: outcome });
  }
  const release = (outcome: PendingOutcome): void => {
    deferred?.pendingCalls.delete(storeKey);
    settle(outcome);
  };

  let claim: Awaited<ReturnType<IdempotencyStore['claim']>>;
  // The same store options the core `/api` routes pass: the caller, and the request's
  // database when the transport knows it.
  const storeArgs = {
    ...(options.storeOptions?.database !== undefined
      ? { database: options.storeOptions.database }
      : {}),
    ...(options.storeOptions?.plane !== undefined ? { plane: options.storeOptions.plane } : {}),
    auth: ctx.auth,
  };
  try {
    const claimArgs = {
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(claimTransaction !== undefined ? { transaction: claimTransaction } : {}),
      ...storeArgs,
    };
    claim = await store.claim(storeKey, payloadHash, principal, claimArgs);
    if (legacyPrimary) {
      warnOnce(
        legacyWriteWarned,
        store,
        ctx,
        `[plumbus:idempotency] ${IDEMPOTENCY_HASH_VERSION_ENV}=v1 writes the version 1 payload hash, which merges some different inputs. Remove it once no instance sharing the store runs core 0.8.9 or earlier.`,
        { capability: canonicalName },
      );
    }
    if (claim.status === 'conflict' && claim.reason === 'payload') {
      // The stored claim or record may hold the other version's hash of this same input: a
      // record written before the upgrade (bare hex, version 1) or, with the variable set to
      // v1, by an upgraded instance. Hashes of different versions never compare equal
      // (version 2 is domain-separated; both are 64 hex chars), so a second claim with the
      // other version only matches a row of that version — it never lets a version 2 row of
      // another input through.
      const alternate = alternateHash(hashed.data, legacyPrimary);
      if (alternate !== undefined) {
        const retried = await store.claim(storeKey, alternate, principal, claimArgs);
        if (retried.status !== 'conflict') {
          claim = retried;
          if (!legacyPrimary) {
            warnOnce(
              legacyMatchWarned,
              store,
              ctx,
              '[plumbus:idempotency] Matched an idempotency record stored with the version 1 payload hash (core 0.8.9 or earlier); such records are accepted until they expire.',
              { capability: canonicalName },
            );
          }
        }
      }
    }
  } catch (err) {
    release({ status: 'released' });
    throw err;
  }
  if (claim.status !== 'new') release({ status: 'released' });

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
  if (claim.status === 'in-progress') {
    return failure(
      new IdempotencyInProgressError({
        capability: canonicalName,
        retryAfterSeconds: claim.retryAfterSeconds,
      }),
    );
  }

  const correlationId = ctx.__runtime?.correlationId ?? randomUUID();
  const execCtx: ExecutionContext = {
    ...ctx,
    __runtime: { ...ctx.__runtime, correlationId },
  };
  const lease = {
    ...(claim.leaseToken !== undefined ? { leaseToken: claim.leaseToken } : {}),
    ...(claim.token !== undefined ? { claimToken: claim.token } : {}),
  };
  // Releasing the claim is best effort: the call's own outcome (its failure or the error it
  // threw) is what the caller needs. A claim left behind expires with its lease.
  const abort = async (rolledBack = false): Promise<void> => {
    try {
      await store.abort(storeKey, {
        ...lease,
        ...(rolledBack && claimTransaction !== undefined ? { transactionRolledBack: true } : {}),
      });
    } catch (err) {
      ctx.logger.warn('Could not release an idempotency claim; it expires with its lease', {
        capability: canonicalName,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // The store is done with this claim once its completion or abort is written: give back what
  // the claim holds (`IdempotencyStore.release`, such as a data-plane lease taken to reach the
  // key's database), once per `new` claim, as the `/api` routes do.
  let released = false;
  const releaseClaim = (): void => {
    if (released) return;
    released = true;
    try {
      store.release?.(storeKey, { ...storeArgs, ...lease });
    } catch (err) {
      ctx.logger.warn('Could not give back what an idempotency claim holds', {
        capability: canonicalName,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };
  // A call whose result is stored when the parent transaction ends releases there instead.
  let releasedByTransaction = false;

  /**
   * The call's writes are in its caller's transaction, without a stored result. The caller may
   * catch the error and carry on; committing then would let a retry write them again.
   */
  const spoilSharedTransaction = (reason: unknown): void => {
    if (sharedScope !== undefined) sharedScope.rollbackOnly ??= { reason };
  };

  const completion: IdempotencyCompleteOptions = {
    ...storeArgs,
    ...(ttlMs !== undefined ? { ttlMs } : {}),
    correlationId,
    ...lease,
  };

  try {
    return await runClaimed();
  } finally {
    if (!releasedByTransaction) releaseClaim();
  }

  async function runClaimed(): Promise<IdempotentCapabilityResult<T>> {
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    const stopHeartbeat = () => {
      if (heartbeatTimer !== undefined) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    };
    const startHeartbeat = () => {
      if (
        !store.renewLease ||
        typeof store.heartbeatIntervalMs !== 'number' ||
        store.heartbeatIntervalMs <= 0
      ) {
        return;
      }
      const renewLease = store.renewLease.bind(store);
      const maxLeaseDurationMs = store.maxLeaseDurationMs ?? 30 * 60_000;
      const deadlineAt = Date.now() + maxLeaseDurationMs;
      let renewing = false;
      heartbeatTimer = setInterval(() => {
        if (Date.now() >= deadlineAt) {
          stopHeartbeat();
          return;
        }
        if (renewing) return;
        renewing = true;
        void renewLease(storeKey, { ...storeArgs, ...lease })
          .then((alive) => {
            if (!alive) stopHeartbeat();
          })
          .catch(() => undefined)
          .finally(() => {
            renewing = false;
          });
      }, store.heartbeatIntervalMs);
      heartbeatTimer.unref?.();
    };

    /** The result is in the business transaction: stored if, and only if, that commits. */
    let storedInTransaction = false;
    const storeInTransaction = async (tx: PostgresJsDatabase, output: unknown): Promise<void> => {
      // The row stays locked until the transaction ends: a renewal would only wait on it.
      stopHeartbeat();
      try {
        storedInTransaction =
          store.completeInTransaction !== undefined &&
          (await store.completeInTransaction(tx, storeKey, output, completion)) !== false;
        if (strict && !storedInTransaction) {
          throw new IdempotencyConfigError(
            `"${canonicalName}" declares idempotency.commit 'transactional', but its result could not be stored in the transaction: the store's table must be reachable from it, and the result must be storable (see maxResultBytes)`,
            { capability: canonicalName },
          );
        }
      } catch (err) {
        spoilSharedTransaction(err);
        throw err;
      }
      if (!storedInTransaction) startHeartbeat();
    };

    startHeartbeat();
    let result: CapabilityResult<T>;
    try {
      result = await execute(execCtx, {
        beforeCommit: storeInTransaction,
        ...(strict ? { requireTransaction: true } : {}),
      });
      if (!result.success && strict) spoilSharedTransaction(result.error);
    } catch (err) {
      if (strict) spoilSharedTransaction(err);
      stopHeartbeat();
      release({ status: 'failed' });
      await abort();
      throw err;
    }
    if (!result.success) {
      stopHeartbeat();
      release({ status: 'failed' });
      await abort();
      return result;
    }

    const complete = async (): Promise<void> => {
      if (!storedInTransaction) {
        await store.complete(storeKey, result.data, completion);
        return;
      }
      try {
        await store.complete(storeKey, result.data, {
          ...completion,
          completedInTransaction: true,
        });
      } catch (err) {
        // The result is committed; this only ends the claim.
        ctx.logger.warn('Could not end an idempotency claim after its result was committed', {
          capability: canonicalName,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    };
    if (deferred !== undefined) {
      settle({ status: 'completed', result: result.data, correlationId });
      // The pending entry answers repeats until the transaction ends; then the store does.
      const pending = deferred;
      releasedByTransaction = true;
      // The claim stays this call's until its parent's transaction ends: the lease keeps being
      // renewed until then, so a slow parent does not let a retry run the call a second time.
      pending.postCommit.push(async () => {
        stopHeartbeat();
        try {
          await complete();
        } finally {
          pending.pendingCalls.delete(storeKey);
          releaseClaim();
        }
      });
      pending.onRollback.push(async () => {
        stopHeartbeat();
        pending.pendingCalls.delete(storeKey);
        try {
          await abort(true);
        } finally {
          releaseClaim();
        }
      });
    } else {
      stopHeartbeat();
      await complete();
    }
    return { ...result, replayed: false };
  }
}

/**
 * Run a capability once per idempotency key, and return the stored result on a retry.
 *
 * The key is scoped to the canonical capability name, tenant and user. The first call claims
 * it, runs `executeCapability`, and stores a successful result (failures are not stored and
 * release the claim). A repeat with the same key and input returns the stored result and
 * writes an audit record with `idempotentReplay: true` under the original correlation ID.
 * A concurrent repeat waits for the first call. The same key with a different input fails
 * with `IdempotencyConflictError` (`idempotency_conflict`, HTTP 409). If the first call fails
 * while a repeat waits, the repeat gets a retryable `IdempotencyAbortedError`.
 *
 * The result is stored in the capability's own transaction when it has one and the store can
 * write through it (`IdempotencyStore.completeInTransaction`): its database work and the
 * stored result then commit together, and a crash never leaves one without the other.
 * Otherwise the result is stored right after the work, and if the process dies in between, the
 * claim's lease expires and a retry runs the handler again. A capability declared
 * `idempotency: { commit: 'transactional' }` refuses the second case.
 *
 * Neither covers work outside the database. Handlers with external effects (payments, e-mail, third-party APIs) should
 * also pass their own idempotency key downstream (for example Stripe's `idempotencyKey`).
 *
 * Anonymous callers cannot hold keys: when the capability's policy is `required` the call
 * fails with `UnauthorizedError`; otherwise the key is ignored and the call runs normally.
 */
export async function executeIdempotent<TInput extends z.ZodTypeAny, TOutput extends z.ZodTypeAny>(
  capability: CapabilityContract<TInput, TOutput>,
  ctx: ExecutionContext,
  input: unknown,
  options: ExecuteIdempotentOptions,
): Promise<IdempotentCapabilityResult<z.infer<TOutput>>> {
  const anyCap = capability as unknown as CapabilityContract;
  return runIdempotent<z.infer<TOutput>>(anyCap, ctx, input, options, (execCtx, execOptions) =>
    executeCapability(capability, execCtx, input, execOptions),
  );
}
