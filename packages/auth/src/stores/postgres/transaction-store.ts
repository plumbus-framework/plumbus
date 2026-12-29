import { and, eq, gt, inArray, is, lte, sql } from 'drizzle-orm';
import { PgTransaction } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { ConsumedLoginTransaction, LoginTransactionStore } from '../types.js';
import { createWarnOnce, resultBoolean, resultRows, sqlState } from './driver.js';
import { authLoginTransactions, authLoginTransactionsWithClientBucket } from './schema.js';

/** Default `maxOutstandingTransactions` for the PostgreSQL login-transaction store. */
export const POSTGRES_MAX_OUTSTANDING_TRANSACTIONS_DEFAULT = 100_000;

export interface PostgresLoginTransactionStoreOptions {
  /**
   * Upper bound on rows in `auth_login_transactions` (default 100_000; `false` disables).
   *
   * For caps above `256`, an O(1) PostgreSQL catalog estimate
   * (`greatest(pg_stat_get_live_tuples, reltuples)`, gated on `track_counts = 'on'` and
   * `pg_stat_get_live_tuples > 0`) and a short-lived in-process headroom budget skip table
   * scans while the table is safely below the cap. A monotonic per-store create counter
   * forces periodic exact reconciliation (`countUpTo`) so stale-low or frozen statistics
   * cannot bypass the cap across headroom TTL windows. Catalog estimates never authorize
   * deleting live rows: whenever the estimate is unavailable, non-positive, or at/above
   * the cap (or reconciliation is due), the store sweeps expired rows and verifies an
   * exact bounded count before evicting any live rows.
   *
   * When live eviction is needed, eviction runs inside a `READ COMMITTED` transaction
   * holding a transaction-scoped advisory lock (falling back cleanly if advisory locks are
   * unavailable) and executes a single SQL statement that revalidates the exact overflow
   * budget inside the statement before deleting up to 64 overflow rows:
   *
   * - with migration 0002 applied: rows are ranked by descending remaining bucket depth
   *   (`client_bucket` count minus per-bucket oldest-first rank + 1), tie-broken by
   *   `created_at ASC, id ASC`, matching repeated single-row heaviest-bucket eviction
   *   across multiple buckets so flooding clients evict their own pending logins. Rows
   *   without a bucket each count as their own bucket; when every remaining bucket holds
   *   one row the oldest rows overall are evicted.
   * - without it: the oldest rows overall (a one-time warning recommends migration 0002).
   *
   * The cap is soft under concurrency: parallel creates on several connections can each
   * see `cap - 1` rows, so the table may briefly exceed the cap by the number of
   * concurrent login starts, while serialized in-statement overflow revalidation prevents
   * concurrent evictions from double-deleting excess live rows. The count covers every
   * application sharing the table.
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

/** Bounded evictions per create; the table only exceeds the cap by concurrent creates. */
const MAX_EVICTIONS_PER_CREATE = 64;

/** Caps at or below this threshold always run an exact bounded count so small caps stay strict. */
const EXACT_CAP_THRESHOLD = 256;

/** Maximum creates skipped between catalog headroom probes when ample room remains. */
const MAX_HEADROOM_BUDGET = 512;

/** Maximum local creates before forcing an exact bounded count reconciliation. */
const HEADROOM_MAX_LOCAL_INSERTS = MAX_HEADROOM_BUDGET;

/** Maximum wall-clock lifetime of an in-process headroom budget before re-probing. */
const HEADROOM_TTL_MS = 2_000;

/** Bounded batch size for expired-row deletion during cap enforcement. */
const EXPIRED_DELETE_BATCH_SIZE = 1_000;

/** Advisory lock key namespace/subject used to serialize live-row eviction. */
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
  '42883', // undefined_function (pg_advisory_xact_lock / hashtext)
  '42704', // undefined_object (transaction_isolation setting)
  '42501', // insufficient_privilege
  '25001', // active_sql_transaction (SET TRANSACTION refused)
  '22023', // invalid_parameter_value
]);

type TxExecutor = Pick<PostgresJsDatabase, 'execute'>;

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
 * Acquire a transaction-scoped advisory lock for login-transaction eviction under READ
 * COMMITTED isolation so concurrent evictions re-read the post-eviction row count instead
 * of double-deleting excess live rows.
 */
async function lockEviction(
  tx: TxExecutor,
  opts: {
    callerTx: boolean;
    explicitReadCommitted: boolean;
    onNeedExplicitReadCommitted: () => void;
  },
): Promise<void> {
  if (opts.explicitReadCommitted && !opts.callerTx) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${EVICT_LOCK_NAMESPACE}), hashtext(${EVICT_LOCK_KEY}))`,
    );
    return;
  }

  const rows = resultRows(
    await tx.execute(sql`
      select iso.isolation, lk.locked
        from (select current_setting('transaction_isolation') as isolation) as iso
        left join lateral (
          select pg_advisory_xact_lock(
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
      return;
    }
    opts.onNeedExplicitReadCommitted();
    throw new RetryWithReadCommittedError();
  }
  if (!opts.callerTx && isolation !== 'read committed') {
    opts.onNeedExplicitReadCommitted();
    throw new RetryWithReadCommittedError();
  }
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
  // Reset on any error so transient failures or dropped connections never over-trust headroom.
  let canUseCatalogEstimate = true;
  let serializeEviction = true;
  let needsExplicitReadCommitted = false;
  let headroomRemaining = 0;
  let headroomCheckedAt = 0;
  /**
   * Strictly monotonic count of `create()` calls since the last exact bounded count.
   * NEVER reset on TTL expiry or catalog estimate refreshes — only reset when an exact
   * `countUpTo()` or locked eviction count runs. Prevents stale-low or frozen stats from
   * bypassing the cap across headroom TTL windows.
   */
  let insertsSinceLastExactCount = 0;
  /**
   * Best lower-bound row count anchored to the most recent exact bounded count (updated
   * locally on create/consume/deleteExpired). Ensures a stale-low catalog estimate cannot
   * override a known near-cap or at-cap table state after exact reconciliation.
   */
  let lastExactCountEstimate: number | undefined;

  function resetHeadroom(): void {
    headroomRemaining = 0;
    headroomCheckedAt = 0;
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

  /** Rows in the table, counting at most `limit` (stops scanning once the limit is reached). */
  async function countUpTo(limit: number): Promise<number> {
    const rows = resultRows(
      await db.execute(
        sql`select count(*)::int as count from (select 1 from ${t} limit ${limit}) as capped`,
      ),
    );
    return Number(rows[0]?.count ?? 0);
  }

  /** Delete up to `EXPIRED_DELETE_BATCH_SIZE` expired rows using `expires_at` index. */
  async function deleteExpiredBatch(now: Date): Promise<number> {
    const deleted = await db
      .delete(t)
      .where(
        inArray(
          t.id,
          db
            .select({ id: t.id })
            .from(t)
            .where(lte(t.expiresAt, now))
            .limit(EXPIRED_DELETE_BATCH_SIZE),
        ),
      )
      .returning({ id: t.id });
    return deleted.length;
  }

  /**
   * Revalidate exact overflow and delete up to `min(MAX_EVICTIONS_PER_CREATE, overflow)`
   * rows in a single SQL statement matching repeated single-row heaviest-bucket eviction
   * across multiple buckets.
   *
   * `overflow_budget` computes `to_evict` inside the same statement snapshot so concurrent
   * evictions never delete stale counts calculated before another transaction evicted.
   * Each candidate row in a non-null bucket (`count > 1`) is ranked by descending
   * remaining bucket depth `(bucket_count - rn + 1)`, tie-broken by `created_at ASC, id ASC`
   * (stopping at `bucket_count - 1` rows per bucket so depth-1 rows compete fairly with
   * singletons and NULL buckets). Any remaining slots up to `to_evict` fall back to the
   * oldest remaining rows overall (including NULL and singleton buckets) in the same
   * statement. Uses the `(client_bucket, created_at)` index via `WHERE client_bucket IS NOT NULL`.
   */
  async function evictFair(
    executor: TxExecutor,
    limit: number,
  ): Promise<{ countBefore: number; evicted: number }> {
    const maxBatch = MAX_EVICTIONS_PER_CREATE;
    const countLimit = limit + maxBatch - 1;
    const rows = resultRows(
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
        top_buckets as (
          select client_bucket, count(*) as bucket_count
            from ${t}
           where client_bucket is not null
             and (select to_evict from overflow_budget) > 0
           group by client_bucket
          having count(*) > 1
           order by bucket_count desc, min(created_at) asc, client_bucket asc
           limit (select to_evict from overflow_budget)
        ),
        ranked_bucket_rows as (
          select v.id,
                 v.created_at,
                 (b.bucket_count - v.rn + 1) as remaining_depth
            from top_buckets b
            cross join overflow_budget ob
            cross join lateral (
              select r.id,
                     r.created_at,
                     row_number() over (order by r.created_at asc, r.id asc) as rn
                from ${t} r
               where r.client_bucket = b.client_bucket
               order by r.created_at asc, r.id asc
               limit least(ob.to_evict, b.bucket_count - 1)
            ) v
        ),
        bucket_victims as (
          select id
            from ranked_bucket_rows
           order by remaining_depth desc, created_at asc, id asc
           limit (select to_evict from overflow_budget)
        ),
        fallback_victims as (
          select r.id
            from ${t} r
           where (select count(*) from bucket_victims) < (select to_evict from overflow_budget)
             and not exists (select 1 from bucket_victims bv where bv.id = r.id)
           order by r.created_at asc, r.id asc
           limit greatest(
             0::bigint,
             (select to_evict from overflow_budget) - (select count(*) from bucket_victims)
           )
        ),
        deleted as (
          delete from ${t}
           where id in (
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
    const row = rows[0];
    return {
      countBefore: row?.count_before !== undefined ? Number(row.count_before) : limit,
      evicted: Number(row?.evicted ?? 0),
    };
  }

  /** Without migration 0002: revalidate exact overflow and delete oldest rows in one statement. */
  async function evictOldest(
    executor: TxExecutor,
    limit: number,
  ): Promise<{ countBefore: number; evicted: number }> {
    const maxBatch = MAX_EVICTIONS_PER_CREATE;
    const countLimit = limit + maxBatch - 1;
    const rows = resultRows(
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
        victims as (
          select ${t.id}
            from ${t}
           where (select to_evict from overflow_budget) > 0
           order by ${t.createdAt} asc, ${t.id} asc
           limit (select to_evict from overflow_budget)
        ),
        deleted as (
          delete from ${t}
           where ${t.id} in (select id from victims)
          returning ${t.id}
        )
        select (select capped_count::int from overflow_budget) as count_before,
               (select count(*)::int from deleted) as evicted
      `),
    );
    const row = rows[0];
    return {
      countBefore: row?.count_before !== undefined ? Number(row.count_before) : limit,
      evicted: Number(row?.evicted ?? 0),
    };
  }

  /**
   * Evict up to `min(MAX_EVICTIONS_PER_CREATE, overflow)` rows in a single SQL statement,
   * serialized with a transaction-scoped advisory lock under READ COMMITTED when available
   * and revalidating exact overflow inside the statement itself.
   */
  async function evictOverflow(
    limit: number,
    fair: boolean,
  ): Promise<{ countBefore: number; evicted: number }> {
    const runStatement = (executor: TxExecutor) =>
      fair ? evictFair(executor, limit) : evictOldest(executor, limit);

    if (serializeEviction && typeof db.transaction === 'function') {
      for (let attempt = 0; attempt < 2; attempt++) {
        let prepared = false;
        const explicitReadCommitted = !callerTx && needsExplicitReadCommitted;
        try {
          return await db.transaction(
            async (tx) => {
              await lockEviction(tx, {
                callerTx,
                explicitReadCommitted,
                onNeedExplicitReadCommitted: () => {
                  needsExplicitReadCommitted = true;
                },
              });
              prepared = true;
              return runStatement(tx);
            },
            explicitReadCommitted ? EVICT_TRANSACTION : undefined,
          );
        } catch (error) {
          if (error instanceof RetryWithReadCommittedError) {
            continue;
          }
          if (prepared) throw error;
          const state = sqlState(error);
          if (state !== undefined && SERIALIZATION_UNSUPPORTED_STATES.has(state)) {
            serializeEviction = false;
          }
          break;
        }
      }
    }

    return runStatement(db);
  }

  function reconcileThresholdFor(limit: number): number {
    return Math.max(1, Math.min(HEADROOM_MAX_LOCAL_INSERTS, Math.floor(limit / 4)));
  }

  function setHeadroomFromCount(count: number, limit: number, checkNow: number): void {
    const margin = limit - count;
    const remainingBeforeReconcile = Math.max(
      0,
      reconcileThresholdFor(limit) - insertsSinceLastExactCount,
    );
    const budget = Math.min(Math.floor(margin / 8), MAX_HEADROOM_BUDGET, remainingBeforeReconcile);
    headroomRemaining = budget > 0 ? budget - 1 : 0;
    headroomCheckedAt = checkNow;
  }

  async function runExactMakeRoom(
    now: Date,
    limit: number,
    fair: boolean,
    checkNow: number,
    deleteExpiredFirst: boolean,
  ): Promise<void> {
    const countLimit = limit + MAX_EVICTIONS_PER_CREATE - 1;
    headroomRemaining = 0;
    headroomCheckedAt = 0;

    if (deleteExpiredFirst) {
      await deleteExpiredBatch(now);
    }

    let count = await countUpTo(countLimit);
    insertsSinceLastExactCount = 0;
    lastExactCountEstimate = count;

    if (count < limit) {
      if (limit > EXACT_CAP_THRESHOLD) {
        setHeadroomFromCount(count, limit, checkNow);
      }
      return;
    }

    if (!deleteExpiredFirst) {
      const expiredDeleted = await deleteExpiredBatch(now);
      if (expiredDeleted > 0) {
        count = await countUpTo(countLimit);
        insertsSinceLastExactCount = 0;
        lastExactCountEstimate = count;
        if (count < limit) {
          if (limit > EXACT_CAP_THRESHOLD) {
            setHeadroomFromCount(count, limit, checkNow);
          }
          return;
        }
      }
    }

    const { countBefore, evicted } = await evictOverflow(limit, fair);
    insertsSinceLastExactCount = 0;
    const remainingAfterEvict = Math.max(0, countBefore - evicted);
    lastExactCountEstimate =
      countBefore >= countLimit ? Math.max(limit, remainingAfterEvict) : remainingAfterEvict;
  }

  function recordPlannedInsert(): void {
    insertsSinceLastExactCount += 1;
    if (lastExactCountEstimate !== undefined) {
      lastExactCountEstimate += 1;
    }
  }

  async function makeRoom(now: Date, limit: number, fair: boolean): Promise<void> {
    const checkNow = Date.now();

    if (limit <= EXACT_CAP_THRESHOLD) {
      await runExactMakeRoom(now, limit, fair, checkNow, false);
      recordPlannedInsert();
      return;
    }

    const reconcileThreshold = reconcileThresholdFor(limit);
    if (
      headroomRemaining > 0 &&
      checkNow - headroomCheckedAt < HEADROOM_TTL_MS &&
      insertsSinceLastExactCount < reconcileThreshold &&
      (lastExactCountEstimate === undefined || lastExactCountEstimate < limit)
    ) {
      headroomRemaining -= 1;
      recordPlannedInsert();
      return;
    }

    const needsExact =
      !canUseCatalogEstimate ||
      insertsSinceLastExactCount >= reconcileThreshold ||
      (lastExactCountEstimate !== undefined && lastExactCountEstimate >= limit);

    if (!needsExact) {
      const estimate = await estimateRowCount();
      if (estimate !== null) {
        const effectiveCount = Math.max(
          estimate + insertsSinceLastExactCount,
          lastExactCountEstimate ?? 0,
        );
        if (effectiveCount < limit) {
          setHeadroomFromCount(effectiveCount, limit, checkNow);
          recordPlannedInsert();
          return;
        }

        // Catalog estimates NEVER authorize evicting live rows: sweep expired rows and
        // confirm the exact bounded count before evicting anything live.
        await runExactMakeRoom(now, limit, fair, checkNow, true);
        recordPlannedInsert();
        return;
      }
    }

    // Fallback when catalog estimate is unavailable/non-positive/track_counts=off,
    // periodic exact reconciliation is due, or exact count is already at/above the cap.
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
      if (row && lastExactCountEstimate !== undefined) {
        lastExactCountEstimate = Math.max(0, lastExactCountEstimate - 1);
      }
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
      const rows = resultRows(
        await db.execute(sql`
          with overflow as (
            select ${t.id}
              from ${t}
             where ${t.applicationId} = ${q.applicationId}
               and ${t.browserBindingHash} = ${q.browserBindingHash}
             order by ${t.createdAt} desc, ${t.id} desc
             offset ${keep}
          ),
          deleted as (
            delete from ${t}
             where ${t.id} in (select id from overflow)
            returning ${t.id}
          )
          select count(*)::int as evicted from deleted
        `),
      );
      return Number(rows[0]?.evicted ?? 0);
    },
    async deleteExpired(now) {
      const batchSize = EXPIRED_DELETE_BATCH_SIZE;
      let totalDeleted = 0;
      for (;;) {
        const expiredBatch = db
          .select({ id: t.id })
          .from(t)
          .where(lte(t.expiresAt, now))
          .limit(batchSize);
        const deleted = await db
          .delete(t)
          .where(inArray(t.id, expiredBatch))
          .returning({ id: t.id });
        totalDeleted += deleted.length;
        if (deleted.length < batchSize) break;
      }
      if (totalDeleted > 0 && lastExactCountEstimate !== undefined) {
        lastExactCountEstimate = Math.max(0, lastExactCountEstimate - totalDeleted);
      }
      return totalDeleted;
    },
  };
}
