// ── Idempotent capability execution ──
// The claim → execute → complete/abort sequence both HTTP surfaces (`/api` routes and
// `@plumbus/api` partner routes) run for a declared `api.idempotency`. Each surface maps the
// outcome to its own response shape.

import type {
  CapabilityResult,
  ExecuteCapabilityOptions,
} from '../execution/capability-executor.js';
import type { IdempotencyCompleteOptions } from '../idempotency/index.js';
import {
  IdempotencyAbortedError,
  type IdempotencyPrincipal,
  type IdempotencyStore,
  type IdempotencyStoreOptions,
} from './idempotency.js';

export type IdempotentExecutionOutcome<T> =
  /** The key completed earlier: answer with its stored result (after any re-authorization). */
  | { kind: 'replay'; result: unknown; waited: boolean }
  /** Same key, another principal (409) or another payload (422). */
  | { kind: 'conflict'; reason: 'principal' | 'payload' }
  /** Another request holds a live claim on the key: 409 with `Retry-After`. */
  | { kind: 'in-progress'; retryAfterSeconds: number }
  /** The in-flight request this duplicate waited on failed or aborted: retryable 409. */
  | { kind: 'aborted'; error: IdempotencyAbortedError }
  /** This request ran the capability. */
  | { kind: 'executed'; result: CapabilityResult<T> };

export interface ExecuteIdempotentlyParams<T> {
  store: IdempotencyStore;
  key: string;
  payloadHash: string;
  principal: IdempotencyPrincipal;
  options?: IdempotencyStoreOptions;
  /** Runs the capability; pass the options on to `executeCapability`. */
  execute: (options: ExecuteCapabilityOptions | undefined) => Promise<CapabilityResult<T>>;
  /**
   * Whether an in-flight waiter whose leader aborted claims the key and runs the handler.
   * Defaults to `true` for core `/api` routes; set `false` to return `{ kind: 'aborted' }`
   * (retryable 409) instead of running a failed mutation a second time on a duplicate request.
   */
  retryOnInFlightAbort?: boolean;
}

/**
 * Claim the key, run the capability once, and record the outcome. A store with
 * `completeInTransaction` records success inside the capability's business transaction;
 * when the capability has none (or the store cannot), success is recorded after it returned.
 * A failure or a throw releases the key so the caller may retry. An in-process wait on a
 * request that then failed claims again.
 */
export async function executeIdempotently<T>(
  params: ExecuteIdempotentlyParams<T>,
): Promise<IdempotentExecutionOutcome<T>> {
  const { store, key, payloadHash, principal } = params;
  let claim = await store.claim(key, payloadHash, principal, params.options);
  for (;;) {
    if (claim.status === 'replay') {
      return { kind: 'replay', result: claim.record.result, waited: false };
    }
    if (claim.status === 'conflict') return { kind: 'conflict', reason: claim.reason };
    if (claim.status === 'in-progress') {
      return { kind: 'in-progress', retryAfterSeconds: claim.retryAfterSeconds };
    }
    if (claim.status === 'in-flight') {
      try {
        const record = await claim.wait;
        return { kind: 'replay', result: record.result, waited: true };
      } catch (waitErr) {
        if (!(waitErr instanceof IdempotencyAbortedError)) throw waitErr;
        if (params.retryOnInFlightAbort === false) {
          return { kind: 'aborted', error: waitErr };
        }
        claim = await store.claim(key, payloadHash, principal, params.options);
        continue;
      }
    }
    break;
  }
  // From here on every store call names this request's claim.
  const options: IdempotencyCompleteOptions | undefined =
    claim.token === undefined && claim.leaseToken === undefined
      ? params.options
      : {
          ...params.options,
          ...(claim.token !== undefined ? { claimToken: claim.token } : {}),
          ...(claim.leaseToken !== undefined ? { leaseToken: claim.leaseToken } : {}),
        };

  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  const stopHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  let completedInTransaction = false;
  const completeInTransaction = store.completeInTransaction?.bind(store);
  const executeOptions: ExecuteCapabilityOptions | undefined = completeInTransaction
    ? {
        beforeCommit: async (tx, output) => {
          // Stop renewal before touching the claim row inside the business transaction so a
          // background heartbeat cannot wait on the row lock held by this transaction.
          stopHeartbeat();
          // `false`: the store keeps this key on another database; complete after the call.
          completedInTransaction =
            (await completeInTransaction(tx, key, output, options)) !== false;
          if (!completedInTransaction) startHeartbeat();
        },
      }
    : undefined;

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
      void renewLease(key, options)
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
  startHeartbeat();

  try {
    let result: CapabilityResult<T>;
    try {
      result = await params.execute(executeOptions);
    } catch (execErr) {
      stopHeartbeat();
      await store.abort(key, options);
      throw execErr;
    }
    stopHeartbeat();
    if (result.success) {
      if (!completedInTransaction) await store.complete(key, result.data, options);
      else {
        // The result is committed: this only ends the claim, and must not fail the call.
        await store
          .complete(key, result.data, { ...options, completedInTransaction: true })
          .catch(() => undefined);
      }
    } else {
      await store.abort(key, options);
    }
    return { kind: 'executed', result };
  } finally {
    stopHeartbeat();
    store.release?.(key, options);
  }
}
