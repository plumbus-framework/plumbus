import { randomUUID } from 'node:crypto';
import { and, eq, getTableName, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import {
  IdempotencyAbortedError,
  IdempotencyClaimLostError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
} from '../errors/index.js';
import { idempotencyKeysTable } from './entity.js';
import {
  decodeIdempotencyResult,
  encodeIdempotencyResult,
  type IdempotencyAbortOptions,
  type IdempotencyClaimResult,
  type IdempotencyCompleteOptions,
  type IdempotencyPrincipal,
  type IdempotencyRecord,
  type IdempotencyStore,
  idempotencyStoreKeyCapability,
} from './store.js';

/** Default lease on an in-flight claim (30 s). A crashed holder's claim is taken over after it. */
export const DEFAULT_IDEMPOTENCY_LEASE_MS = 30_000;
/** Default time another instance waits for an in-flight claim before a retryable error (30 s). */
export const DEFAULT_IDEMPOTENCY_WAIT_TIMEOUT_MS = 30_000;
/** Default largest stored result, in bytes of JSON (256 KiB). Larger results are not stored. */
export const DEFAULT_IDEMPOTENCY_MAX_RESULT_BYTES = 256 * 1024;
/** Default lifetime of a completed durable record (24 hours). */
export const DEFAULT_POSTGRES_IDEMPOTENCY_TTL_MS = 86_400_000;
/**
 * Default longest wait for one store query on the store's own database (10 s), connection
 * acquisition included. Past it the call fails with a retryable `IdempotencyInProgressError`.
 */
export const DEFAULT_IDEMPOTENCY_ACQUIRE_TIMEOUT_MS = 10_000;

export interface PostgresIdempotencyStoreOptions {
  /** Lease on an in-flight claim, refreshed by a heartbeat while the call runs. Default 30 s. */
  leaseMs?: number;
  /** Heartbeat interval. Default a third of `leaseMs`. */
  heartbeatMs?: number;
  /** How long a duplicate waits for the in-flight call before a retryable error. Default 30 s. */
  waitTimeoutMs?: number;
  /** First polling delay while waiting; doubles up to `maxPollIntervalMs`. Default 50 ms. */
  pollIntervalMs?: number;
  /** Largest polling delay. Default 1 s. */
  maxPollIntervalMs?: number;
  /**
   * Largest result stored, in bytes of its JSON. A larger result is returned to the caller
   * but not stored, and the claim is released, so a retry runs again. Default 256 KiB.
   */
  maxResultBytes?: number;
  /** TTL for completed records when the caller gives none. Default 24 h. */
  defaultTtlMs?: number;
  /**
   * Longest wait for each claim, complete or abort query on `db`, including waiting for a
   * free pool connection. A query that has not settled by then fails the call with a
   * retryable `IdempotencyInProgressError` (`reason: 'idempotency_store_unavailable'`)
   * instead of hanging. A claim insert that still lands later leaves an in-flight row that
   * nobody holds; it expires after `leaseMs`. Queries made through the caller's
   * transaction (claim option `transaction`) are not bounded: they already have their
   * connection. Default 10 s; `Number.POSITIVE_INFINITY` disables the bound.
   */
  acquireTimeoutMs?: number;
  /** Receives warnings (oversized or unstorable results, stale completes). Default `console`. */
  logger?: { warn(message: string, metadata?: Record<string, unknown>): void };
}

type Row = {
  storeKey: string;
  principalUserId: string | null;
  principalTenantId: string | null;
  payloadHash: string;
  status: 'in_flight' | 'completed';
  result: unknown;
  correlationId: string | null;
  leaseToken: string | null;
  leaseExpiresAt: Date | null;
  expiresAt: Date | null;
};

type HeldClaim = {
  key: string;
  timer: ReturnType<typeof setInterval> | undefined;
  /** The caller's transaction the claim row was written in, if any. */
  transaction: PostgresJsDatabase | undefined;
};

/** Runs one query: bounded on the store's own `db`, unbounded inside the caller's transaction. */
type Run = <T>(query: PromiseLike<T>) => Promise<T>;

const table = idempotencyKeysTable;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Capability column value: from a `buildIdempotencyStoreKey` key, else the key itself. */
function capabilityOfKey(key: string): string {
  return idempotencyStoreKeyCapability(key) ?? key;
}

/** Version of the stored result format (`{ codec, value }`, value from the tagged codec). */
const RESULT_CODEC = 1;

function encodeResult(result: unknown): { codec: number; value: unknown } {
  return { codec: RESULT_CODEC, value: encodeIdempotencyResult(result) };
}

function decodeResult(stored: unknown): unknown {
  if (stored === null || typeof stored !== 'object' || !('value' in stored)) {
    return undefined;
  }
  const { codec, value } = stored as { codec?: unknown; value: unknown };
  return codec === RESULT_CODEC ? decodeIdempotencyResult(value) : value;
}

/** A drizzle database or transaction handle, as passed in the claim's `transaction` option. */
function asTransaction(transaction: unknown): PostgresJsDatabase | undefined {
  if (transaction === null || typeof transaction !== 'object') return undefined;
  const candidate = transaction as Partial<Record<'select' | 'insert' | 'update', unknown>>;
  return typeof candidate.select === 'function' &&
    typeof candidate.insert === 'function' &&
    typeof candidate.update === 'function'
    ? (transaction as PostgresJsDatabase)
    : undefined;
}

function principalOf(row: Row): IdempotencyPrincipal {
  return {
    ...(row.principalUserId !== null ? { userId: row.principalUserId } : {}),
    ...(row.principalTenantId !== null ? { tenantId: row.principalTenantId } : {}),
  };
}

function toRecord(row: Row): IdempotencyRecord {
  return {
    payloadHash: row.payloadHash,
    result: decodeResult(row.result),
    principal: principalOf(row),
    ...(row.expiresAt !== null ? { expiresAt: row.expiresAt.getTime() } : {}),
    ...(row.correlationId !== null ? { correlationId: row.correlationId } : {}),
  };
}

function samePrincipal(row: Row, principal: IdempotencyPrincipal): boolean {
  return (
    (row.principalUserId ?? undefined) === principal.userId &&
    (row.principalTenantId ?? undefined) === principal.tenantId
  );
}

function isReclaimable(row: Row, now: number): boolean {
  if (row.status === 'in_flight') {
    return row.leaseExpiresAt !== null && row.leaseExpiresAt.getTime() < now;
  }
  return row.expiresAt !== null && row.expiresAt.getTime() < now;
}

/**
 * Durable, cross-instance idempotency store backed by the `plumbus_idempotency_key` table.
 * Register {@link idempotencyEntity} in the app's entity list and run `plumbus migrate` first.
 *
 * - Claims use `INSERT … ON CONFLICT DO NOTHING`, then read the row.
 * - The holder refreshes a lease (`lease_expires_at`) with a heartbeat; a claim whose lease
 *   expired (the holder crashed) is taken over by the next caller.
 * - Duplicates on other instances poll with backoff, up to `waitTimeoutMs`, then get a
 *   retryable `IdempotencyInProgressError`.
 * - Results larger than `maxResultBytes`, or that cannot be encoded (a circular reference),
 *   are not stored and the claim is released.
 * - Results are stored with a tagged codec, so a replay has the original's types (`Date`,
 *   `bigint`, `Map`, `Set`, `undefined`, non-finite numbers).
 * - A claim made with the caller's `transaction` is written through it, so it needs no
 *   second connection and commits or rolls back with that transaction.
 * - Every other query is bounded by `acquireTimeoutMs`; give the store its own small pool
 *   (see the deployment guide) so nested keyed calls never wait on the app's pool.
 * - The result is stored through the capability's own transaction when that transaction can
 *   reach this table (`completeInTransaction`), so a crash never separates the two.
 * - Expired rows are replaced on claim; delete them in bulk with `sweepExpiredIdempotencyKeys`.
 */
export function createPostgresIdempotencyStore(
  db: PostgresJsDatabase,
  options: PostgresIdempotencyStoreOptions = {},
): IdempotencyStore {
  const leaseMs = options.leaseMs ?? DEFAULT_IDEMPOTENCY_LEASE_MS;
  const heartbeatMs = options.heartbeatMs ?? Math.max(1, Math.floor(leaseMs / 3));
  const waitTimeoutMs = options.waitTimeoutMs ?? DEFAULT_IDEMPOTENCY_WAIT_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const maxPollIntervalMs = options.maxPollIntervalMs ?? 1_000;
  const maxResultBytes = options.maxResultBytes ?? DEFAULT_IDEMPOTENCY_MAX_RESULT_BYTES;
  const defaultTtlMs = options.defaultTtlMs ?? DEFAULT_POSTGRES_IDEMPOTENCY_TTL_MS;
  const acquireTimeoutMs = options.acquireTimeoutMs ?? DEFAULT_IDEMPOTENCY_ACQUIRE_TIMEOUT_MS;
  const logger = options.logger ?? console;
  /** Claims this instance holds, by lease token (one key can have a stale and a current claim). */
  const held = new Map<string, HeldClaim>();

  /**
   * Run a query on the store's own `db`, failing with a retryable error when it has not
   * settled within `acquireTimeoutMs` (for example no pool connection became free).
   */
  const bounded: Run = async <T>(query: PromiseLike<T>): Promise<T> => {
    if (!Number.isFinite(acquireTimeoutMs) || acquireTimeoutMs <= 0) {
      return query;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new IdempotencyInProgressError({
            reason: 'idempotency_store_unavailable',
            acquireTimeoutMs,
          }),
        );
      }, acquireTimeoutMs);
      timer.unref?.();
    });
    const operation = Promise.resolve(query);
    // Prevent late rejections after timeout from becoming unhandled rejections.
    operation.catch(() => {});
    try {
      return await Promise.race([operation, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
  const direct: Run = async <T>(query: PromiseLike<T>): Promise<T> => query;

  async function readRow(
    exec: PostgresJsDatabase,
    run: Run,
    key: string,
  ): Promise<Row | undefined> {
    const rows = (await run(
      exec.select().from(table).where(eq(table.storeKey, key)).limit(1),
    )) as Row[];
    return rows[0];
  }

  function hold(key: string, token: string, transaction: PostgresJsDatabase | undefined): void {
    const claim: HeldClaim = { key, timer: undefined, transaction };
    held.set(token, claim);
    startHeartbeat(key, token, claim);
  }

  function startHeartbeat(key: string, token: string, claim: HeldClaim): void {
    // The refresh runs on the store's own `db`. For a claim written in the caller's
    // transaction it matches nothing until that transaction commits, then keeps the row
    // alive until `complete`. At most one refresh is outstanding, so a busy pool never
    // queues up heartbeats.
    let refreshing = false;
    const timer = setInterval(() => {
      if (refreshing) return;
      refreshing = true;
      const refresh = db
        .update(table)
        .set({ leaseExpiresAt: new Date(Date.now() + leaseMs), updatedAt: new Date() })
        .where(
          and(eq(table.storeKey, key), eq(table.leaseToken, token), eq(table.status, 'in_flight')),
        );
      void Promise.resolve(refresh).then(
        () => {
          refreshing = false;
        },
        () => {
          /* the next heartbeat or the lease expiry handles a failed refresh */
          refreshing = false;
        },
      );
    }, heartbeatMs);
    timer.unref?.();
    claim.timer = timer;
  }

  /**
   * The token of the claim `leaseToken` names, if this instance holds it. Without a token
   * (a caller of the older key-only contract), the instance's only claim on `key` is used;
   * when it holds none or several (a takeover happened in this process), there is none.
   */
  function heldToken(key: string, leaseToken: string | undefined): string | undefined {
    let token = leaseToken;
    if (token === undefined) {
      const tokens = [...held].filter(([, claim]) => claim.key === key).map(([t]) => t);
      if (tokens.length !== 1) return undefined;
      token = tokens[0];
    }
    if (token === undefined) return undefined;
    const claim = held.get(token);
    return claim !== undefined && claim.key === key ? token : undefined;
  }

  /** Stop the heartbeat of a held claim and forget it. */
  function release(token: string): void {
    const claim = held.get(token);
    if (claim?.timer !== undefined) clearInterval(claim.timer);
    held.delete(token);
  }

  /** Delete a held in-flight row on the store's own `db`. */
  function deleteClaim(key: string, token: string): Promise<unknown> {
    return bounded(
      db
        .delete(table)
        .where(
          and(eq(table.storeKey, key), eq(table.leaseToken, token), eq(table.status, 'in_flight')),
        ),
    );
  }

  async function tryInsert(
    exec: PostgresJsDatabase,
    run: Run,
    key: string,
    payloadHash: string,
    principal: IdempotencyPrincipal,
    token: string,
  ): Promise<boolean> {
    const inserted = await run(
      exec
        .insert(table)
        .values({
          storeKey: key,
          capability: capabilityOfKey(key),
          principalUserId: principal.userId ?? null,
          principalTenantId: principal.tenantId ?? null,
          payloadHash,
          status: 'in_flight',
          leaseToken: token,
          leaseExpiresAt: new Date(Date.now() + leaseMs),
        })
        .onConflictDoNothing({ target: table.storeKey })
        .returning({ id: table.id }),
    );
    return inserted.length > 0;
  }

  /**
   * Take over `row` (an expired claim or record) if it is still exactly the row that was read:
   * the same lease token for an in-flight row, the same completed state for a record. A row
   * changed in between (another taker, a completion) is left alone and the claim retries.
   */
  async function tryTakeOver(
    exec: PostgresJsDatabase,
    run: Run,
    row: Row,
    payloadHash: string,
    principal: IdempotencyPrincipal,
    token: string,
  ): Promise<boolean> {
    const now = new Date();
    const unchanged =
      row.status === 'in_flight'
        ? and(
            eq(table.status, 'in_flight'),
            row.leaseToken === null
              ? isNull(table.leaseToken)
              : eq(table.leaseToken, row.leaseToken),
            lt(table.leaseExpiresAt, now),
          )
        : and(eq(table.status, 'completed'), lt(table.expiresAt, now));
    const updated = await run(
      exec
        .update(table)
        .set({
          principalUserId: principal.userId ?? null,
          principalTenantId: principal.tenantId ?? null,
          payloadHash,
          status: 'in_flight',
          result: null,
          correlationId: null,
          leaseToken: token,
          leaseExpiresAt: new Date(now.getTime() + leaseMs),
          expiresAt: null,
          updatedAt: now,
        })
        .where(and(eq(table.storeKey, row.storeKey), unchanged))
        .returning({ id: table.id }),
    );
    return updated.length > 0;
  }

  async function waitFor(
    exec: PostgresJsDatabase,
    run: Run,
    key: string,
    payloadHash: string,
    principal: IdempotencyPrincipal,
  ): Promise<IdempotencyRecord> {
    const deadline = Date.now() + waitTimeoutMs;
    let delay = pollIntervalMs;
    for (;;) {
      const remaining = deadline - Date.now();
      await sleep(Math.max(0, Math.min(delay, remaining)));
      const row = await readRow(exec, run, key);
      if (row === undefined) {
        throw new IdempotencyAbortedError();
      }
      // The claim this waiter matched may have expired and been taken over by another call
      // (another input after its own record expired): never hand that call's result back.
      if (!samePrincipal(row, principal)) {
        throw new IdempotencyConflictError('principal');
      }
      if (row.payloadHash !== payloadHash) {
        throw new IdempotencyConflictError('payload');
      }
      if (row.status === 'completed') {
        return toRecord(row);
      }
      if (isReclaimable(row, Date.now())) {
        throw new IdempotencyAbortedError({ leaseExpired: true });
      }
      if (Date.now() >= deadline) {
        throw new IdempotencyInProgressError({ waitedMs: waitTimeoutMs });
      }
      delay = Math.min(delay * 2, maxPollIntervalMs);
    }
  }

  /** The encoded result, or `undefined` (with a warning) when it cannot be stored. */
  function storable(
    key: string,
    result: unknown,
    warn = true,
  ): ReturnType<typeof encodeResult> | undefined {
    try {
      const stored = encodeResult(result);
      const bytes = Buffer.byteLength(JSON.stringify(stored), 'utf8');
      if (bytes <= maxResultBytes) return stored;
      if (!warn) return undefined;
      logger.warn(
        '[plumbus:idempotency] Result exceeds maxResultBytes; not stored, so a retry with the same key runs again',
        { capability: capabilityOfKey(key), bytes, maxResultBytes },
      );
    } catch (err) {
      if (!warn) return undefined;
      logger.warn(
        '[plumbus:idempotency] Result cannot be stored; claim released, so a retry with the same key runs again',
        {
          capability: capabilityOfKey(key),
          reason: err instanceof Error ? err.message : String(err),
        },
      );
    }
    return undefined;
  }

  /** Turn the claim `token` names into a completed record; resolves the rows it changed. */
  function writeResult(
    exec: PostgresJsDatabase,
    key: string,
    token: string,
    stored: ReturnType<typeof encodeResult>,
    completeOptions: IdempotencyCompleteOptions | undefined,
  ): PromiseLike<Array<{ id: unknown }>> {
    const ttlMs = completeOptions?.ttlMs ?? defaultTtlMs;
    const now = Date.now();
    return exec
      .update(table)
      .set({
        status: 'completed',
        result: stored,
        correlationId: completeOptions?.correlationId ?? null,
        leaseToken: null,
        leaseExpiresAt: null,
        expiresAt: Number.isFinite(ttlMs) ? new Date(now + ttlMs) : null,
        updatedAt: new Date(now),
      })
      .where(
        and(eq(table.storeKey, key), eq(table.leaseToken, token), eq(table.status, 'in_flight')),
      )
      .returning({ id: table.id });
  }

  /** Set once a business transaction was seen to reach the store's table. */
  let transactionsReachTable = false;

  /**
   * Whether the caller's transaction can write this store's table. The store may live on
   * another database, schema or role; asking first matters, because a failed statement would
   * abort the business transaction.
   */
  async function reachesTable(transaction: PostgresJsDatabase): Promise<boolean> {
    if (transactionsReachTable) return true;
    if (typeof transaction.execute !== 'function') return false;
    const rows = (await transaction.execute(sql`
      SELECT has_table_privilege(found, 'SELECT') AND has_table_privilege(found, 'UPDATE') AS ok
      FROM (SELECT to_regclass(${`"${getTableName(table)}"`})::oid AS found) AS lookup
    `)) as unknown as Array<{ ok: boolean | null }>;
    transactionsReachTable = rows[0]?.ok === true;
    return transactionsReachTable;
  }

  return {
    async claim(key, payloadHash, principal, claimOptions): Promise<IdempotencyClaimResult> {
      const token = randomUUID();
      // Inside the caller's transaction the claim uses its connection: asking the pool for
      // another one while the transaction holds one can wait forever on a small pool.
      const transaction = asTransaction(claimOptions?.transaction);
      const exec = transaction ?? db;
      const run = transaction !== undefined ? direct : bounded;
      // A concurrent delete (abort, sweep) between insert and read can hide the row; retry.
      for (let attempt = 0; attempt < 5; attempt++) {
        if (await tryInsert(exec, run, key, payloadHash, principal, token)) {
          hold(key, token, transaction);
          return { status: 'new', leaseToken: token };
        }
        const row = await readRow(exec, run, key);
        if (row === undefined) continue;
        const now = Date.now();
        // An expired completed record no longer exists for callers: any input may reuse the key.
        if (row.status === 'completed' && isReclaimable(row, now)) {
          if (await tryTakeOver(exec, run, row, payloadHash, principal, token)) {
            hold(key, token, transaction);
            return { status: 'new', leaseToken: token };
          }
          continue;
        }
        // An in-flight claim, live or expired, still belongs to its principal and input: a
        // mismatch is a conflict, never a takeover.
        if (!samePrincipal(row, principal)) {
          return { status: 'conflict', reason: 'principal' };
        }
        if (row.payloadHash !== payloadHash) {
          return { status: 'conflict', reason: 'payload' };
        }
        if (row.status === 'completed') {
          return { status: 'replay', record: toRecord(row) };
        }
        if (isReclaimable(row, now)) {
          if (await tryTakeOver(exec, run, row, payloadHash, principal, token)) {
            hold(key, token, transaction);
            return { status: 'new', leaseToken: token };
          }
          continue;
        }
        const wait = waitFor(exec, run, key, payloadHash, principal);
        void wait.catch(() => {
          /* the caller attaches its own handler */
        });
        return { status: 'in-flight', wait };
      }
      throw new IdempotencyInProgressError({ reason: 'idempotency_claim_contended' });
    },

    async complete(key, result, completeOptions) {
      const token = heldToken(key, completeOptions?.leaseToken);
      if (token === undefined) {
        logger.warn(
          '[plumbus:idempotency] complete() for a claim this store does not hold; ignored',
          {
            capability: capabilityOfKey(key),
          },
        );
        return;
      }
      if (completeOptions?.completedInTransaction === true) {
        release(token);
        return;
      }
      // The heartbeat keeps the claim alive until the result is written (or the claim is
      // released below); it stops only once this call is done with the row.
      try {
        const stored = storable(key, result);
        if (stored === undefined) {
          await deleteClaim(key, token);
          return;
        }
        const updated = await bounded(writeResult(db, key, token, stored, completeOptions));
        if (updated.length === 0) {
          logger.warn(
            '[plumbus:idempotency] Claim was taken over after its lease expired; result not stored',
            { capability: capabilityOfKey(key) },
          );
        }
      } finally {
        release(token);
      }
    },

    async completeInTransaction(transaction, key, result, completeOptions) {
      const token = heldToken(key, completeOptions?.leaseToken);
      const exec = asTransaction(transaction);
      if (token === undefined || exec === undefined) return false;
      if (!(await reachesTable(exec))) return false;
      // Not stored here means `complete` runs after the commit, and that warns.
      const stored = storable(key, result, false);
      if (stored === undefined) return false;
      // The row stays locked until the transaction ends, so a heartbeat would only wait on it,
      // and nobody can take the claim over.
      const claim = held.get(token);
      if (claim?.timer !== undefined) clearInterval(claim.timer);
      const updated = await writeResult(exec, key, token, stored, completeOptions);
      if (updated.length > 0) return true;
      // Nothing changed: either the claim is gone (taken over, or swept after its lease
      // expired), or the transaction is on another database with a table of the same name.
      // Only in the second case does the store's own database still hold this claim.
      const own = await readRow(db, bounded, key);
      if (own?.leaseToken === token && own.status === 'in_flight') {
        if (claim !== undefined) startHeartbeat(key, token, claim);
        return false;
      }
      throw new IdempotencyClaimLostError({ capability: capabilityOfKey(key) });
    },

    /** The caller is done with the claim: whatever is still held for it goes. */
    release(key, releaseOptions?: IdempotencyAbortOptions) {
      const token = heldToken(key, releaseOptions?.leaseToken);
      if (token !== undefined) release(token);
    },

    async abort(key, abortOptions) {
      const token = heldToken(key, abortOptions?.leaseToken);
      if (token === undefined) return;
      const transaction = held.get(token)?.transaction;
      try {
        if (transaction === undefined) {
          await deleteClaim(key, token);
          return;
        }
        // Written in the caller's transaction: a rollback already removed it.
        if (abortOptions?.transactionRolledBack === true) return;
        try {
          await transaction
            .delete(table)
            .where(
              and(
                eq(table.storeKey, key),
                eq(table.leaseToken, token),
                eq(table.status, 'in_flight'),
              ),
            );
        } catch {
          /* the transaction already failed, so the claim row goes with it */
        }
      } finally {
        release(token);
      }
    },
  };
}

/**
 * Delete expired idempotency rows: completed records past their TTL and in-flight claims
 * whose lease expired (their holder crashed). Returns the number of rows deleted. Run it
 * periodically (for example from a scheduled flow or a cron job); expired rows are also
 * replaced on the next claim of the same key, so the sweep only bounds table size.
 */
const DEFAULT_SWEEP_BATCH_SIZE = 1_000;

export async function sweepExpiredIdempotencyKeys(
  db: PostgresJsDatabase,
  options: { now?: Date; batchSize?: number } = {},
): Promise<number> {
  const now = options.now ?? new Date();
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_SWEEP_BATCH_SIZE));
  const expired = or(
    and(eq(table.status, 'completed'), lt(table.expiresAt, now)),
    and(eq(table.status, 'in_flight'), lt(table.leaseExpiresAt, now)),
  );
  let totalDeleted = 0;
  for (;;) {
    // A call that outlived its lease can be completing its row in an open transaction right
    // now. Its row is locked: skip it, and never delete a row that is no longer expired.
    const expiredBatch = db
      .select({ id: table.id })
      .from(table)
      .where(expired)
      .limit(batchSize)
      .for('update', { skipLocked: true });
    const deleted = await db
      .delete(table)
      .where(and(inArray(table.id, expiredBatch), expired))
      .returning({ id: table.id });
    totalDeleted += deleted.length;
    if (deleted.length < batchSize) break;
  }
  return totalDeleted;
}
