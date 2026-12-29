import { and, desc, eq, gt, inArray, is, lte, sql } from 'drizzle-orm';
import { PgTransaction } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { ConsumedLoginTransaction, LoginTransactionStore } from '../types.js';
import { createWarnOnce, resultBoolean, resultCount, resultRows, sqlState } from './driver.js';
import { authLoginTransactions, authLoginTransactionsWithClientBucket } from './schema.js';

/** Default `maxOutstandingTransactions` for the PostgreSQL login-transaction store. */
export const POSTGRES_MAX_OUTSTANDING_TRANSACTIONS_DEFAULT = 100_000;

export interface PostgresLoginTransactionStoreOptions {
  /**
   * Upper bound on rows in `auth_login_transactions` (default 100_000; `false` disables).
   *
   * For caps above `256`, every store instance first establishes an exact bounded baseline
   * (`countUpTo`) before granting any headroom. Once below the cap, it skips table scans
   * for at most `min(512, floor((cap - lastExactCount) / 8))` local creates or 2 seconds
   * (`HEADROOM_CACHE_TTL_MS`), whichever comes first, then re-anchors via an exact
   * `countUpTo`. Within that window, an O(1) PostgreSQL catalog probe
   * (`greatest(pg_stat_get_live_tuples, reltuples)`, gated on `track_counts = 'on'` and
   * `pg_stat_get_live_tuples > 0`) runs every 64 local creates strictly as a one-way upper
   * bound (`max(lastExactCount + localInserts, catalogEstimate)`) to trigger an earlier
   * exact recount when other instances insert heavily — stale-low statistics can never
   * grant initial headroom, lower the local count, or extend the headroom window, and
   * catalog estimates never authorize deleting live rows.
   *
   * Whenever the store has no exact baseline, its headroom or TTL expires, or an upper-bound
   * probe reaches the cap, it runs an exact bounded count (`countUpTo`) and, if at/above the
   * cap, drains expired rows in batches of 1,000 (skipping rows another create or sweep is
   * already deleting) before recounting. If the driver returns no readable count, the store
   * grants no headroom and runs the self-validating eviction statement on every create until
   * a count can be read. If eviction is still
   * required, it runs inside a `READ COMMITTED` transaction taking a **non-blocking**
   * `pg_try_advisory_xact_lock` (falling back cleanly when advisory locks are unavailable).
   * If another concurrent create already holds the eviction lock, this create skips the
   * eviction pass immediately instead of blocking the connection pool and proceeds to
   * insert, letting the in-flight eviction and subsequent uncontested creates converge the
   * table to the cap. The eviction itself executes a single SQL statement that revalidates
   * the exact overflow budget inside the statement (`overflow_budget` CTE), deletes up to 1,000
   * overflow rows, and always evicts expired rows (`expires_at <= now`) first so live rows
   * are never evicted while expired rows remain:
   *
   * - with migration 0002 applied: live rows are ranked by descending remaining bucket depth
   *   (`client_bucket` count minus per-bucket oldest-first rank + 1), tie-broken by
   *   `created_at ASC, id ASC`, matching repeated single-row heaviest-bucket eviction
   *   across multiple buckets so flooding clients evict their own pending logins. Rows
   *   without a bucket each count as their own bucket; when every remaining bucket holds
   *   one row the oldest live rows overall are evicted.
   * - without it: the oldest live rows overall (a one-time warning recommends migration 0002).
   *
   * The cap is soft under concurrency and multi-instance headroom: parallel creates on
   * several connections can briefly overshoot the cap (by concurrent login starts while an
   * eviction lock is held, or across instances that independently cached bounded headroom
   * while far below the cap), while non-blocking advisory locks plus in-statement overflow
   * revalidation prevent pool stalls and double-eviction of excess live rows. The count
   * covers every application sharing the table.
   */
  maxOutstandingTransactions?: number | false;
}

/** Columns returned by `consume` on a database without migration 0002. */
type BaseRow = typeof authLoginTransactions.$inferSelect;

function mapRow(row: BaseRow & { clientBucket?: string | null }): ConsumedLoginTransaction {
  return {
    applicationId: row.applicationId,
    stateHash: row.stateHash,
    browserBindingHash: row.browserBindingHash,
    providerId: row.providerId,
    payloadEnvelope: row.payloadEnvelope,
    ...(row.clientBucket === null || row.clientBucket === undefined
      ? {}
      : { clientBucket: row.clientBucket }),
    schemaVersion: row.schemaVersion,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

function normalizeCap(value: PostgresLoginTransactionStoreOptions['maxOutstandingTransactions']) {
  if (value === false) return undefined;
  const cap = value ?? POSTGRES_MAX_OUTSTANDING_TRANSACTIONS_DEFAULT;
  if (!Number.isInteger(cap) || cap < 1) {
    throw new Error('maxOutstandingTransactions must be a positive integer or false');
  }
  return cap;
}

/**
 * Bounded evictions per create. Creates that find the eviction lock taken insert without
 * evicting, so one pass must be able to remove everything inserted while the previous pass
 * ran; a small batch (64) lets a sustained flood outgrow the cap.
 */
const MAX_EVICTIONS_PER_CREATE = 1_000;

/** Caps at or below this threshold always run an exact bounded count so small caps stay strict. */
const EXACT_CAP_THRESHOLD = 256;

/** Maximum local creates before forcing an exact bounded count reconciliation. */
const HEADROOM_MAX_LOCAL_INSERTS = 512;

/**
 * Interval (in local creates within an exact headroom window) between O(1) catalog
 * upper-bound probes that can trigger an earlier exact recount when other pods insert.
 */
const CATALOG_PROBE_INTERVAL = 64;

/** Maximum wall-clock lifetime of an exact baseline headroom budget before re-anchoring. */
const HEADROOM_CACHE_TTL_MS = 2_000;

/** Bounded batch size for expired-row deletion during cap enforcement. */
const EXPIRED_DELETE_BATCH_SIZE = 1_000;

/** Maximum expired-row drain passes per create before falling through to expired-first eviction. */
const MAX_EXPIRED_SWEEP_BATCHES_PER_CREATE = 10;

/** Advisory lock key namespace/subject used to coordinate live-row eviction without blocking. */
const EVICT_LOCK_NAMESPACE = 'plumbus_auth_login_transactions';
const EVICT_LOCK_KEY = 'evict';

/** Explicit READ COMMITTED option used when the DB defaults to snapshot isolation. */
const EVICT_TRANSACTION = { isolationLevel: 'read committed' } as const;

/** SQLSTATEs indicating catalog estimate functions are unavailable on this database. */
const CATALOG_ESTIMATE_UNSUPPORTED_STATES: ReadonlySet<string> = new Set([
  '0A000', // feature_not_supported
  '42883', // undefined_function (pg_stat_get_live_tuples / to_regclass / current_setting)
  '42704', // undefined_object
  '42501', // insufficient_privilege
  '42P01', // undefined_table (pg_catalog.pg_class)
]);

/** SQLSTATEs indicating transaction isolation changes or advisory locks are unsupported. */
const SERIALIZATION_UNSUPPORTED_STATES: ReadonlySet<string> = new Set([
  '0A000', // feature_not_supported
  '42883', // undefined_function (pg_try_advisory_xact_lock / hashtext)
  '42704', // undefined_object (transaction_isolation setting)
  '42501', // insufficient_privilege
  '25001', // active_sql_transaction (SET TRANSACTION refused)
  '22023', // invalid_parameter_value
]);

/** SQLSTATEs indicating `SELECT … FOR UPDATE SKIP LOCKED` cannot be used by this role/database. */
const SKIP_LOCKED_UNSUPPORTED_STATES: ReadonlySet<string> = new Set([
  '0A000', // feature_not_supported
  '42501', // insufficient_privilege (row locks need UPDATE; the store otherwise does not)
  '42601', // syntax_error (engines without SKIP LOCKED)
]);

/** Outcome of one eviction statement; `null` counts were not readable from the driver. */
interface EvictionCounts {
  countBefore: number | null;
  evicted: number | null;
}

function evictionCounts(result: unknown): EvictionCounts {
  const row = resultRows(result)[0];
  return { countBefore: resultCount(row?.count_before), evicted: resultCount(row?.evicted) };
}

type TxExecutor = Pick<PostgresJsDatabase, 'execute'>;
type EvictLockResult = 'acquired' | 'busy' | 'unreadable';

function parseTryLockResult(value: unknown): EvictLockResult {
  if (resultBoolean(value)) return 'acquired';
  if (value === false || value === 'f' || value === 'false') return 'busy';
  return 'unreadable';
}

/** Internal signal: DB default isolation is snapshot-based, retry with explicit READ COMMITTED. */
class RetryWithReadCommittedError extends Error {
  constructor() {
    super('retry_with_read_committed');
  }
}

/** True when `db` is an already-open caller transaction (savepoint cannot change isolation). */
function isCallerTransaction(db: unknown): boolean {
  if (is(db, PgTransaction)) return true;
  return (
    typeof db === 'object' &&
    db !== null &&
    typeof (db as { rollback?: unknown }).rollback === 'function'
  );
}

/**
 * Attempt to acquire a non-blocking transaction-scoped advisory lock for login-transaction
 * eviction under READ COMMITTED isolation.
 *
 * Returns `'busy'` immediately when another concurrent create is already evicting so callers
 * do not queue or stall the connection pool; returns `'acquired'` when this transaction owns
 * the eviction pass; returns `'unreadable'` if an opaque driver hides the boolean result (the
 * eviction statement's in-statement `overflow_budget` CTE still prevents double-deleting).
 */
async function tryLockEviction(
  tx: TxExecutor,
  opts: {
    callerTx: boolean;
    explicitReadCommitted: boolean;
    onNeedExplicitReadCommitted: () => void;
  },
): Promise<EvictLockResult> {
  if (opts.explicitReadCommitted && !opts.callerTx) {
    const rows = resultRows(
      await tx.execute(
        sql`select pg_try_advisory_xact_lock(hashtext(${EVICT_LOCK_NAMESPACE}), hashtext(${EVICT_LOCK_KEY})) as locked`,
      ),
    );
    return parseTryLockResult(rows[0]?.locked);
  }

  const rows = resultRows(
    await tx.execute(sql`
      select iso.isolation, lk.locked
        from (select current_setting('transaction_isolation') as isolation) as iso
        left join lateral (
          select pg_try_advisory_xact_lock(
                   hashtext(${EVICT_LOCK_NAMESPACE}),
                   hashtext(${EVICT_LOCK_KEY})
                 ) as locked
           where iso.isolation is distinct from 'repeatable read'
             and iso.isolation is distinct from 'serializable'
        ) as lk on true
    `),
  );
  const rawIsolation = rows[0]?.isolation;
  const isolation = typeof rawIsolation === 'string' ? rawIsolation.toLowerCase() : undefined;
  if (isolation === 'repeatable read' || isolation === 'serializable') {
    if (opts.callerTx) {
      return 'acquired';
    }
    opts.onNeedExplicitReadCommitted();
    throw new RetryWithReadCommittedError();
  }
  if (!opts.callerTx && isolation !== 'read committed') {
    opts.onNeedExplicitReadCommitted();
    throw new RetryWithReadCommittedError();
  }
  return parseTryLockResult(rows[0]?.locked);
}

/** How long a "column absent" probe result is trusted before probing again. */
const CLIENT_BUCKET_REPROBE_MS = 5 * 60 * 1000;

const MIGRATION_0002 = 'migrations/0002_auth_login_transaction_client_bucket.sql';

/**
 * PostgreSQL login-transaction store.
 *
 * Works on a database with only migration 0001 applied: the first create/consume probes
 * once whether `auth_login_transactions.client_bucket` (migration 0002) exists. Without
 * it the store never names that column in any statement, stores no client bucket, and a
 * full table evicts oldest-first; a one-time `console.warn` recommends the migration. The
 * probe is re-run every 5 minutes while the column is absent, so applying 0002 to a
 * running deployment switches to per-client eviction without a restart.
 */
export function createPostgresLoginTransactionStore(
  db: PostgresJsDatabase,
  options?: PostgresLoginTransactionStoreOptions,
): LoginTransactionStore {
  const cap = normalizeCap(options?.maxOutstandingTransactions);
  const warnOnce = createWarnOnce();
  // Statements that never need `client_bucket` always use the 0001 table definition.
  const t = authLoginTransactions;
  const callerTx = isCallerTransaction(db);

  let bucketColumn: { present: boolean; checkedAt: number } | undefined;
  let probing: Promise<boolean> | undefined;

  // Conservative in-process headroom cache for large caps (`cap > EXACT_CAP_THRESHOLD`).
  // Every store instance starts with `lastExactCount = null` and MUST run an exact `countUpTo`
  // before skipping any future count. Reset on any DB error so transient failures or dropped
  // connections always re-anchor via an exact count.
  let canUseCatalogEstimate = true;
  let serializeEviction = true;
  let needsExplicitReadCommitted = false;
  /** False once the role or database refused `FOR UPDATE SKIP LOCKED`. */
  let skipLockedDeletes = true;
  /** Exact bounded count from the most recent `countUpTo` or eviction; `null` until baseline runs. */
  let lastExactCount: number | null = null;
  /** Wall-clock timestamp when `lastExactCount` was anchored. */
  let lastExactCheckedAt = 0;
  /** Strictly monotonic local creates planned since `lastExactCount` was anchored. */
  let insertsSinceLastExactCount = 0;
  /** Maximum local creates allowed after `lastExactCount` before an exact `countUpTo` MUST run. */
  let exactHeadroomBudget = 0;
  /** Remaining creates before the next catalog upper-bound probe (or exact recount). */
  let headroomRemaining = 0;

  function resetHeadroom(): void {
    lastExactCount = null;
    lastExactCheckedAt = 0;
    insertsSinceLastExactCount = 0;
    exactHeadroomBudget = 0;
    headroomRemaining = 0;
  }

  async function probeClientBucket(): Promise<boolean> {
    try {
      // Resolves the table through search_path exactly like the store's own statements.
      // Names are bound as parameters, so no statement text mentions the column.
      const rows = resultRows(
        await db.execute(
          sql`select exists (select 1 from pg_catalog.pg_attribute where attrelid = to_regclass(${'auth_login_transactions'}::text) and attname = ${'client_bucket'}::text and attnum > 0 and not attisdropped) as present`,
        ),
      );
      return resultBoolean(rows[0]?.present);
    } catch {
      // Unknown: use the statements that work on every schema, and probe again next time.
      return false;
    }
  }

  async function hasClientBucket(): Promise<boolean> {
    const now = Date.now();
    if (
      bucketColumn &&
      (bucketColumn.present || now - bucketColumn.checkedAt < CLIENT_BUCKET_REPROBE_MS)
    ) {
      return bucketColumn.present;
    }
    probing ??= probeClientBucket().then((present) => {
      bucketColumn = { present, checkedAt: Date.now() };
      probing = undefined;
      if (!present) {
        warnOnce(
          'client_bucket_missing',
          `auth_login_transactions.client_bucket is missing (apply @plumbus/auth ${MIGRATION_0002}). ` +
            'Logins keep working; until it is applied the login-transaction store records no ' +
            'client bucket and, when maxOutstandingTransactions is reached, evicts the oldest ' +
            'pending logins instead of those of the client holding the most.',
        );
      }
      return present;
    });
    return probing;
  }

  /**
   * O(1) catalog row-count estimate using `greatest(pg_stat_get_live_tuples, reltuples)`.
   * Returns `null` when unavailable, when `track_counts` is not `'on'`, or when
   * `pg_stat_get_live_tuples(c.oid) <= 0` (e.g. empty table, post-`pg_stat_reset()`, or
   * stale `reltuples` with no live-tuple tracking) so the caller falls back to exact
   * `countUpTo`. Used ONLY as a fast-path skip when safely below the cap — never to
   * authorize deleting live rows.
   */
  async function estimateRowCount(): Promise<number | null> {
    try {
      const rows = resultRows(
        await db.execute(sql`
          select case
                   when current_setting('track_counts', true) is distinct from 'on' then null
                   when coalesce(pg_stat_get_live_tuples(c.oid), 0) <= 0 then null
                   else greatest(
                     pg_stat_get_live_tuples(c.oid),
                     c.reltuples::bigint
                   )
                 end as estimate
            from pg_catalog.pg_class c
           where c.oid = to_regclass(${'auth_login_transactions'}::text)
        `),
      );
      const raw = rows[0]?.estimate;
      if (raw === undefined || raw === null) return null;
      const parsed = Number(raw);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    } catch (error) {
      const state = sqlState(error);
      if (state !== undefined && CATALOG_ESTIMATE_UNSUPPORTED_STATES.has(state)) {
        canUseCatalogEstimate = false;
        return null;
      }
      throw error;
    }
  }

  /**
   * Rows in the table, counting at most `limit` (stops scanning once the limit is reached).
   * `null` when the driver returned no readable count — never treat that as an empty table.
   */
  async function countUpTo(limit: number): Promise<number | null> {
    const rows = resultRows(
      await db.execute(
        sql`select count(*)::int as count from (select 1 from ${t} limit ${limit}) as capped`,
      ),
    );
    return resultCount(rows[0]?.count);
  }

  const SKIP_LOCKED_SAVEPOINT = 'plumbus_auth_skip_locked';

  function disableSkipLocked(state: string): void {
    skipLockedDeletes = false;
    warnOnce(
      'skip_locked_unsupported',
      `login-transaction store cannot use FOR UPDATE SKIP LOCKED (SQLSTATE ${state}); expired ` +
        'rows are deleted without it, so concurrent deletes can wait on or deadlock with each ' +
        'other. Grant the application role UPDATE on auth_login_transactions.',
    );
  }

  /**
   * Run a statement with `FOR UPDATE SKIP LOCKED`, falling back to a plain query if the role
   * lacks `UPDATE` privilege (`42501`) or the backend rejects the clause. Inside a caller
   * transaction, guards the attempt with a savepoint so a rejected lock clause never aborts
   * the enclosing transaction.
   */
  async function runWithSkipLockedFallback<T>(
    executor: TxExecutor,
    inTransaction: boolean,
    run: (skipLocked: boolean) => Promise<T>,
  ): Promise<T> {
    if (!skipLockedDeletes) return run(false);

    if (!inTransaction) {
      try {
        return await run(true);
      } catch (error) {
        const state = sqlState(error);
        if (state === undefined || !SKIP_LOCKED_UNSUPPORTED_STATES.has(state)) {
          throw error;
        }
        disableSkipLocked(state);
        return run(false);
      }
    }

    let hasSavepoint = false;
    let inActiveTx = true;
    if (typeof executor.execute === 'function') {
      try {
        await executor.execute(sql.raw(`savepoint ${SKIP_LOCKED_SAVEPOINT}`));
        hasSavepoint = true;
      } catch (spError) {
        const spState = sqlState(spError);
        if (spState === '25P01') {
          inActiveTx = false;
        } else {
          throw spError;
        }
      }
    }

    try {
      const result = await run(true);
      if (hasSavepoint) {
        await executor.execute(sql.raw(`release savepoint ${SKIP_LOCKED_SAVEPOINT}`));
      }
      return result;
    } catch (error) {
      const state = sqlState(error);
      if (state === undefined || !SKIP_LOCKED_UNSUPPORTED_STATES.has(state)) {
        if (hasSavepoint) {
          try {
            await executor.execute(sql.raw(`rollback to savepoint ${SKIP_LOCKED_SAVEPOINT}`));
            await executor.execute(sql.raw(`release savepoint ${SKIP_LOCKED_SAVEPOINT}`));
          } catch {
            // Enclosing transaction may already be broken; propagate the original error.
          }
        }
        throw error;
      }
      if (hasSavepoint) {
        await executor.execute(sql.raw(`rollback to savepoint ${SKIP_LOCKED_SAVEPOINT}`));
        await executor.execute(sql.raw(`release savepoint ${SKIP_LOCKED_SAVEPOINT}`));
      } else if (inActiveTx) {
        throw error;
      }
      disableSkipLocked(state);
      return run(false);
    }
  }

  /**
   * Delete up to `EXPIRED_DELETE_BATCH_SIZE` expired rows using the `expires_at` index.
   *
   * Runs outside the eviction lock, so many creates and sweeps can do this at once.
   * `FOR UPDATE SKIP LOCKED` makes each take rows nobody else is deleting: without it they
   * lock the same rows in different orders and wait on, or deadlock (`40P01`) with, each
   * other. A role without the UPDATE privilege cannot take row locks; it falls back to the
   * plain delete (using a savepoint when inside a caller transaction).
   */
  async function deleteExpiredBatch(now: Date): Promise<number> {
    const run = async (skipLocked: boolean): Promise<number> => {
      const candidates = db
        .select({ id: t.id })
        .from(t)
        .where(lte(t.expiresAt, now))
        .limit(EXPIRED_DELETE_BATCH_SIZE);
      const deleted = await db
        .delete(t)
        .where(
          inArray(t.id, skipLocked ? candidates.for('update', { skipLocked: true }) : candidates),
        )
        .returning({ id: t.id });
      return deleted.length;
    };
    return runWithSkipLockedFallback(db, callerTx, run);
  }

  /**
   * Drain expired rows in bounded batches of `EXPIRED_DELETE_BATCH_SIZE` up to
   * `MAX_EXPIRED_SWEEP_BATCHES_PER_CREATE` passes so a backlog of expired rows is purged
   * before counting or evicting live rows. Even if more expired rows remain beyond this
   * per-create pass limit, `evictFair` and `evictOldest` still prioritize expired rows first.
   */
  async function drainExpiredBatches(now: Date): Promise<number> {
    let totalDeleted = 0;
    for (let pass = 0; pass < MAX_EXPIRED_SWEEP_BATCHES_PER_CREATE; pass++) {
      const deleted = await deleteExpiredBatch(now);
      totalDeleted += deleted;
      if (deleted < EXPIRED_DELETE_BATCH_SIZE) break;
    }
    return totalDeleted;
  }

  /**
   * Revalidate exact overflow and delete up to `min(MAX_EVICTIONS_PER_CREATE, overflow)`
   * rows in a single SQL statement, ALWAYS evicting expired rows (`expires_at <= now`) first
   * before selecting any live victims, then matching repeated single-row heaviest-bucket
   * eviction across multiple live buckets.
   *
   * `overflow_budget` computes `to_evict` inside the same statement snapshot so concurrent
   * evictions never delete stale counts calculated before another transaction evicted.
   * `expired_victims` consumes the budget first via the `expires_at` index; `live_budget`
   * allocates only the remaining overflow (if any) to live rows (`expires_at > now`).
   * Each candidate live row in a non-null bucket (`count > 1`) is ranked by descending
   * remaining bucket depth `(bucket_count - rn + 1)`, tie-broken by `created_at ASC, id ASC`
   * (stopping at `bucket_count - 1` rows per bucket so depth-1 rows compete fairly with
   * singletons and NULL buckets). Any remaining slots up to `live_budget` fall back to the
   * oldest remaining live rows overall (including NULL and singleton buckets) in the same
   * statement. Uses the `(client_bucket, created_at)` index via `WHERE client_bucket IS NOT NULL`.
   */
  async function evictFair(
    executor: TxExecutor,
    now: Date,
    limit: number,
    skipLocked: boolean,
  ): Promise<EvictionCounts> {
    const maxBatch = MAX_EVICTIONS_PER_CREATE;
    const countLimit = limit + maxBatch - 1;
    const nowIso = now.toISOString();
    const expiredLockClause = skipLocked ? sql.raw('for update skip locked') : sql.empty();
    return evictionCounts(
      await executor.execute(sql`
        with overflow_budget as (
          select capped_count,
                 least(
                   ${maxBatch}::bigint,
                   greatest(0::bigint, capped_count - ${limit}::bigint + 1)
                 ) as to_evict
            from (
              select count(*)::bigint as capped_count
                from (select 1 from ${t} limit ${countLimit}) as capped
            ) as counts
        ),
        expired_victims as (
          select r.id
            from ${t} r
           where (select to_evict from overflow_budget) > 0
             and r.expires_at <= ${nowIso}::timestamptz
           order by r.expires_at asc, r.id asc
           limit (select to_evict from overflow_budget)
           ${expiredLockClause}
        ),
        live_budget as (
          select greatest(
                   0::bigint,
                   (select to_evict from overflow_budget) - (select count(*) from expired_victims)
                 ) as remaining
        ),
        top_buckets as (
          select client_bucket, count(*) as bucket_count
            from ${t}
           where client_bucket is not null
             and expires_at > ${nowIso}::timestamptz
             and (select remaining from live_budget) > 0
           group by client_bucket
          having count(*) > 1
           order by bucket_count desc, min(created_at) asc, client_bucket asc
           limit (select remaining from live_budget)
        ),
        ranked_bucket_rows as (
          select v.id,
                 v.created_at,
                 (b.bucket_count - v.rn + 1) as remaining_depth
            from top_buckets b
            cross join live_budget lb
            cross join lateral (
              select r.id,
                     r.created_at,
                     row_number() over (order by r.created_at asc, r.id asc) as rn
                from ${t} r
               where r.client_bucket = b.client_bucket
                 and r.expires_at > ${nowIso}::timestamptz
               order by r.created_at asc, r.id asc
               limit least(lb.remaining, b.bucket_count - 1)
            ) v
        ),
        bucket_victims as (
          select id
            from ranked_bucket_rows
           order by remaining_depth desc, created_at asc, id asc
           limit (select remaining from live_budget)
        ),
        fallback_victims as (
          select r.id
            from ${t} r
           where (select count(*) from bucket_victims) < (select remaining from live_budget)
             and r.expires_at > ${nowIso}::timestamptz
             and not exists (select 1 from bucket_victims bv where bv.id = r.id)
           order by r.created_at asc, r.id asc
           limit greatest(
             0::bigint,
             (select remaining from live_budget) - (select count(*) from bucket_victims)
           )
        ),
        deleted as (
          delete from ${t}
           where id in (
             select id from expired_victims
             union all
             select id from bucket_victims
             union all
             select id from fallback_victims
           )
          returning id
        )
        select (select capped_count::int from overflow_budget) as count_before,
               (select count(*)::int from deleted) as evicted
      `),
    );
  }

  /**
   * Without migration 0002: revalidate exact overflow and delete expired rows first, then
   * oldest live rows in one statement.
   */
  async function evictOldest(
    executor: TxExecutor,
    now: Date,
    limit: number,
    skipLocked: boolean,
  ): Promise<EvictionCounts> {
    const maxBatch = MAX_EVICTIONS_PER_CREATE;
    const countLimit = limit + maxBatch - 1;
    const nowIso = now.toISOString();
    const expiredLockClause = skipLocked ? sql.raw('for update skip locked') : sql.empty();
    return evictionCounts(
      await executor.execute(sql`
        with overflow_budget as (
          select capped_count,
                 least(
                   ${maxBatch}::bigint,
                   greatest(0::bigint, capped_count - ${limit}::bigint + 1)
                 ) as to_evict
            from (
              select count(*)::bigint as capped_count
                from (select 1 from ${t} limit ${countLimit}) as capped
            ) as counts
        ),
        expired_victims as (
          select ${t.id}
            from ${t}
           where (select to_evict from overflow_budget) > 0
             and ${t.expiresAt} <= ${nowIso}::timestamptz
           order by ${t.expiresAt} asc, ${t.id} asc
           limit (select to_evict from overflow_budget)
           ${expiredLockClause}
        ),
        live_victims as (
          select ${t.id}
            from ${t}
           where (select count(*) from expired_victims) < (select to_evict from overflow_budget)
             and ${t.expiresAt} > ${nowIso}::timestamptz
           order by ${t.createdAt} asc, ${t.id} asc
           limit greatest(
             0::bigint,
             (select to_evict from overflow_budget) - (select count(*) from expired_victims)
           )
        ),
        deleted as (
          delete from ${t}
           where ${t.id} in (
             select id from expired_victims
             union all
             select id from live_victims
           )
          returning ${t.id}
        )
        select (select capped_count::int from overflow_budget) as count_before,
               (select count(*)::int from deleted) as evicted
      `),
    );
  }

  /**
   * Evict up to `min(MAX_EVICTIONS_PER_CREATE, overflow)` rows in a single SQL statement,
   * coordinated with a non-blocking transaction-scoped advisory lock (`pg_try_advisory_xact_lock`)
   * under READ COMMITTED when available and revalidating exact overflow inside the statement.
   * When another concurrent create already holds the eviction lock, returns `{ skipped: true }`
   * immediately without running the heavy `GROUP BY` or blocking a pool connection.
   */
  async function evictOverflow(
    now: Date,
    limit: number,
    fair: boolean,
  ): Promise<EvictionCounts & { skipped: boolean }> {
    const runStatement = (executor: TxExecutor, skipLocked: boolean) =>
      fair
        ? evictFair(executor, now, limit, skipLocked)
        : evictOldest(executor, now, limit, skipLocked);

    if (serializeEviction && typeof db.transaction === 'function') {
      for (let attempt = 0; attempt < 3; attempt++) {
        let prepared = false;
        const explicitReadCommitted = !callerTx && needsExplicitReadCommitted;
        const attemptedSkipLocked = skipLockedDeletes;
        try {
          return await db.transaction(
            async (tx) => {
              const lockStatus = await tryLockEviction(tx, {
                callerTx,
                explicitReadCommitted,
                onNeedExplicitReadCommitted: () => {
                  needsExplicitReadCommitted = true;
                },
              });
              prepared = true;
              if (lockStatus === 'busy') {
                return { countBefore: 0, evicted: 0, skipped: true };
              }
              const res = callerTx
                ? await runWithSkipLockedFallback(tx, true, (sl) => runStatement(tx, sl))
                : await runStatement(tx, attemptedSkipLocked);
              return { ...res, skipped: false };
            },
            explicitReadCommitted ? EVICT_TRANSACTION : undefined,
          );
        } catch (error) {
          if (error instanceof RetryWithReadCommittedError) {
            continue;
          }
          const state = sqlState(error);
          if (prepared) {
            if (
              !callerTx &&
              attemptedSkipLocked &&
              state !== undefined &&
              SKIP_LOCKED_UNSUPPORTED_STATES.has(state)
            ) {
              disableSkipLocked(state);
              continue;
            }
            throw error;
          }
          if (state !== undefined && SERIALIZATION_UNSUPPORTED_STATES.has(state)) {
            serializeEviction = false;
          }
          break;
        }
      }
    }

    const res = await runWithSkipLockedFallback(db, callerTx, (sl) => runStatement(db, sl));
    return { ...res, skipped: false };
  }

  function computeHeadroomBudget(count: number, limit: number): number {
    const margin = limit - count;
    if (margin <= 0) return 0;
    return Math.min(HEADROOM_MAX_LOCAL_INSERTS, Math.floor(margin / 8));
  }

  function applyExactBaseline(count: number, limit: number, checkNow: number): void {
    lastExactCount = count;
    lastExactCheckedAt = checkNow;
    insertsSinceLastExactCount = 0;
    if (limit <= EXACT_CAP_THRESHOLD || count >= limit) {
      exactHeadroomBudget = 0;
      headroomRemaining = 0;
      return;
    }
    const budget = computeHeadroomBudget(count, limit);
    exactHeadroomBudget = budget;
    if (budget <= 1) {
      headroomRemaining = 0;
      return;
    }
    const nextProbeWindow = canUseCatalogEstimate
      ? Math.min(budget, CATALOG_PROBE_INTERVAL)
      : budget;
    headroomRemaining = nextProbeWindow - 1;
  }

  async function runExactMakeRoom(
    now: Date,
    limit: number,
    fair: boolean,
    checkNow: number,
    deleteExpiredFirst: boolean,
  ): Promise<void> {
    const countLimit = limit + MAX_EVICTIONS_PER_CREATE - 1;
    exactHeadroomBudget = 0;
    headroomRemaining = 0;

    if (deleteExpiredFirst) {
      await drainExpiredBatches(now);
    }

    // `null` (unreadable) is not "below the cap": it grants no headroom and falls through to
    // the eviction statement, which computes the real overflow inside the database.
    let count = await countUpTo(countLimit);
    if (count !== null && count < limit) {
      applyExactBaseline(count, limit, checkNow);
      return;
    }

    if (!deleteExpiredFirst) {
      const expiredDeleted = await drainExpiredBatches(now);
      if (expiredDeleted > 0) {
        count = await countUpTo(countLimit);
        if (count !== null && count < limit) {
          applyExactBaseline(count, limit, checkNow);
          return;
        }
      }
    }

    const { countBefore, evicted, skipped } = await evictOverflow(now, limit, fair);
    if (skipped) {
      // Another concurrent create is already evicting; stay anchored at/above the cap so
      // our next create runs an exact check instead of granting headroom.
      applyExactBaseline(Math.max(limit, count ?? limit), limit, checkNow);
      return;
    }
    if (countBefore === null || evicted === null) {
      // The remaining row count is unknown: drop the baseline so the next create counts again.
      resetHeadroom();
      return;
    }
    const remainingAfterEvict = Math.max(0, countBefore - evicted);
    const effectiveAfterEvict =
      countBefore >= countLimit ? Math.max(limit, remainingAfterEvict) : remainingAfterEvict;
    applyExactBaseline(effectiveAfterEvict, limit, checkNow);
  }

  function recordPlannedInsert(): void {
    insertsSinceLastExactCount += 1;
  }

  async function makeRoom(now: Date, limit: number, fair: boolean): Promise<void> {
    const checkNow = Date.now();

    if (limit <= EXACT_CAP_THRESHOLD) {
      await runExactMakeRoom(now, limit, fair, checkNow, false);
      recordPlannedInsert();
      return;
    }

    const withinExactWindow =
      lastExactCount !== null &&
      checkNow - lastExactCheckedAt < HEADROOM_CACHE_TTL_MS &&
      insertsSinceLastExactCount < exactHeadroomBudget &&
      lastExactCount + insertsSinceLastExactCount < limit;

    if (withinExactWindow && headroomRemaining > 0) {
      headroomRemaining -= 1;
      recordPlannedInsert();
      return;
    }

    // Within an already-anchored exact baseline window, optionally probe catalog stats as a
    // one-way upper bound (`max(lastExactCount + localInserts, catalogEstimate)`) to trigger
    // an earlier exact recount if other pods have inserted heavily. Never used before an
    // exact baseline exists, never lowers the count, and never extends headroom or TTL.
    if (withinExactWindow && canUseCatalogEstimate && lastExactCount !== null) {
      const estimate = await estimateRowCount();
      if (estimate !== null) {
        const localLowerBound = lastExactCount + insertsSinceLastExactCount;
        const effectiveCount = Math.max(localLowerBound, estimate);
        if (effectiveCount >= limit) {
          // Catalog estimates NEVER authorize evicting live rows: drain expired rows and
          // confirm the exact bounded count before evicting anything live.
          await runExactMakeRoom(now, limit, fair, checkNow, true);
          recordPlannedInsert();
          return;
        }
        const remainingExactBudget = exactHeadroomBudget - insertsSinceLastExactCount;
        const budgetFromEffective = computeHeadroomBudget(effectiveCount, limit);
        const effectiveRemaining = Math.min(remainingExactBudget, budgetFromEffective);
        if (effectiveRemaining > 0) {
          exactHeadroomBudget = insertsSinceLastExactCount + effectiveRemaining;
          headroomRemaining = Math.min(effectiveRemaining, CATALOG_PROBE_INTERVAL) - 1;
          recordPlannedInsert();
          return;
        }
      }
    }

    // No exact baseline yet, headroom/TTL expired, or catalog probe unavailable / near cap:
    // re-anchor unconditionally via an exact bounded count.
    await runExactMakeRoom(now, limit, fair, checkNow, false);
    recordPlannedInsert();
  }

  return {
    supportsClientBucket: true,
    async create(record) {
      try {
        const fair = await hasClientBucket();
        if (cap !== undefined) {
          await makeRoom(record.createdAt, cap, fair);
        }
        const values = {
          applicationId: record.applicationId,
          stateHash: record.stateHash,
          browserBindingHash: record.browserBindingHash,
          providerId: record.providerId,
          payloadEnvelope: record.payloadEnvelope,
          schemaVersion: record.schemaVersion,
          createdAt: record.createdAt,
          expiresAt: record.expiresAt,
        };
        if (fair) {
          await db
            .insert(authLoginTransactionsWithClientBucket)
            .values({ ...values, clientBucket: record.clientBucket ?? null });
        } else {
          await db.insert(t).values(values);
        }
      } catch (error) {
        // Conservatively clear cached headroom on any DB error (e.g. dropped connection).
        resetHeadroom();
        throw error;
      }
    },
    async consume(q) {
      const fair = await hasClientBucket();
      const table = fair ? authLoginTransactionsWithClientBucket : t;
      const where = and(
        eq(table.applicationId, q.applicationId),
        eq(table.stateHash, q.stateHash),
        eq(table.browserBindingHash, q.browserBindingHash),
        eq(table.providerId, q.providerId),
        gt(table.expiresAt, q.now),
      );
      const deleted = fair
        ? await db.delete(authLoginTransactionsWithClientBucket).where(where).returning()
        : await db.delete(t).where(where).returning();
      const row = deleted[0];
      return row ? mapRow(row) : null;
    },
    async countForBinding(q) {
      const rows = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(t)
        .where(
          and(eq(t.applicationId, q.applicationId), eq(t.browserBindingHash, q.browserBindingHash)),
        );
      return rows[0]?.count ?? 0;
    },
    async evictOldestForBinding(q) {
      const keep = Math.max(0, Math.floor(q.keep));
      const overflow = db
        .select({ id: t.id })
        .from(t)
        .where(
          and(eq(t.applicationId, q.applicationId), eq(t.browserBindingHash, q.browserBindingHash)),
        )
        .orderBy(desc(t.createdAt), desc(t.id))
        .offset(keep);
      const evicted = await db.delete(t).where(inArray(t.id, overflow)).returning({ id: t.id });
      return evicted.length;
    },
    async deleteExpired(now) {
      let totalDeleted = 0;
      for (;;) {
        const deleted = await deleteExpiredBatch(now);
        totalDeleted += deleted;
        if (deleted < EXPIRED_DELETE_BATCH_SIZE) break;
      }
      return totalDeleted;
    },
  };
}
