import { and, asc, eq, gt, inArray, lte, sql } from 'drizzle-orm';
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
   * (`greatest(pg_stat_get_live_tuples, reltuples)`) and a short-lived in-process
   * headroom budget skip table scans while the table is safely below the cap. Catalog
   * estimates never authorize deleting live rows: whenever the estimate is unavailable,
   * non-positive, or at/above the cap, the store deletes up to 1,000 expired rows and
   * verifies an exact bounded count before evicting any live rows.
   *
   * When live eviction is needed, a single SQL statement evicts up to 64 overflow rows:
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
   * concurrent login starts. The count covers every application sharing the table.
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

/** Maximum wall-clock lifetime of an in-process headroom budget before re-probing. */
const HEADROOM_TTL_MS = 2_000;

/** Bounded batch size for expired-row deletion during cap enforcement. */
const EXPIRED_DELETE_BATCH_SIZE = 1_000;

/** SQLSTATEs indicating catalog estimate functions are unavailable on this database. */
const CATALOG_ESTIMATE_UNSUPPORTED_STATES: ReadonlySet<string> = new Set([
  '0A000', // feature_not_supported
  '42883', // undefined_function (pg_stat_get_live_tuples / to_regclass)
  '42501', // insufficient_privilege
  '42P01', // undefined_table (pg_catalog.pg_class)
]);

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

  let bucketColumn: { present: boolean; checkedAt: number } | undefined;
  let probing: Promise<boolean> | undefined;

  // Conservative in-process headroom cache for large caps (`cap > EXACT_CAP_THRESHOLD`).
  // Reset on any error so transient failures or dropped connections never over-trust headroom.
  let canUseCatalogEstimate = true;
  let headroomRemaining = 0;
  let headroomCheckedAt = 0;
  let lastDbEstimate: number | undefined;
  let lastDbEstimateAt = 0;
  let localInsertsOnSameEstimate = 0;

  function resetHeadroom(): void {
    headroomRemaining = 0;
    headroomCheckedAt = 0;
    lastDbEstimate = undefined;
    lastDbEstimateAt = 0;
    localInsertsOnSameEstimate = 0;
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
   * Returns `null` when unavailable or non-positive (`<= 0`, e.g. unanalyzed `reltuples = -1`,
   * empty table, or `track_counts = off`) so the caller falls back to exact `countUpTo`.
   * Used ONLY as a fast-path skip when safely below the cap — never to authorize deleting
   * live rows.
   */
  async function estimateRowCount(): Promise<number | null> {
    try {
      const rows = resultRows(
        await db.execute(sql`
          select greatest(
            pg_stat_get_live_tuples(c.oid),
            c.reltuples::bigint
          ) as estimate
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
   * Delete up to `limit` overflow rows in a single SQL statement matching repeated
   * single-row heaviest-bucket eviction across multiple buckets.
   *
   * Each candidate row in a non-null bucket (`count > 1`) is ranked by descending
   * remaining bucket depth `(bucket_count - rn + 1)`, tie-broken by `created_at ASC, id ASC`
   * (stopping at `bucket_count - 1` rows per bucket so depth-1 rows compete fairly with
   * singletons and NULL buckets). Any remaining slots up to `limit` fall back to the
   * oldest remaining rows overall (including NULL and singleton buckets) in the same
   * statement. Uses the `(client_bucket, created_at)` index via `WHERE client_bucket IS NOT NULL`.
   */
  async function evictFair(limit: number): Promise<number> {
    const maxDelete = Math.max(1, Math.floor(limit));
    const deleted = resultRows(
      await db.execute(sql`
        with top_buckets as (
          select client_bucket, count(*) as bucket_count
            from ${t}
           where client_bucket is not null
           group by client_bucket
          having count(*) > 1
           order by bucket_count desc, min(created_at) asc, client_bucket asc
           limit ${maxDelete}
        ),
        ranked_bucket_rows as (
          select v.id,
                 v.created_at,
                 (b.bucket_count - v.rn + 1) as remaining_depth
            from top_buckets b
            cross join lateral (
              select r.id,
                     r.created_at,
                     row_number() over (order by r.created_at asc, r.id asc) as rn
                from ${t} r
               where r.client_bucket = b.client_bucket
               order by r.created_at asc, r.id asc
               limit least(${maxDelete}::bigint, b.bucket_count - 1)
            ) v
        ),
        bucket_victims as (
          select id
            from ranked_bucket_rows
           order by remaining_depth desc, created_at asc, id asc
           limit ${maxDelete}
        ),
        fallback_victims as (
          select r.id
            from ${t} r
           where (select count(*) from bucket_victims) < ${maxDelete}::bigint
             and not exists (select 1 from bucket_victims bv where bv.id = r.id)
           order by r.created_at asc, r.id asc
           limit greatest(0::bigint, ${maxDelete}::bigint - (select count(*) from bucket_victims))
        )
        delete from ${t}
         where id in (
           select id from bucket_victims
           union all
           select id from fallback_victims
         )
        returning id
      `),
    );
    return deleted.length;
  }

  /** Without migration 0002: delete up to `limit` oldest rows in one statement. */
  async function evictOldest(limit: number): Promise<number> {
    const maxDelete = Math.max(1, Math.floor(limit));
    const deleted = await db
      .delete(t)
      .where(
        inArray(
          t.id,
          db.select({ id: t.id }).from(t).orderBy(asc(t.createdAt), asc(t.id)).limit(maxDelete),
        ),
      )
      .returning({ id: t.id });
    return deleted.length;
  }

  /** Evict up to `min(MAX_EVICTIONS_PER_CREATE, overflow)` rows in a single SQL statement. */
  async function evictOverflow(overflow: number, fair: boolean): Promise<number> {
    const count = Math.min(MAX_EVICTIONS_PER_CREATE, Math.max(1, overflow));
    return fair ? evictFair(count) : evictOldest(count);
  }

  function setHeadroomFromCount(
    count: number,
    limit: number,
    checkNow: number,
    catalogEstimate: number | null,
  ): void {
    const margin = limit - count;
    const budget = Math.min(Math.floor(margin / 8), MAX_HEADROOM_BUDGET);
    headroomRemaining = budget > 0 ? budget - 1 : 0;
    headroomCheckedAt = checkNow;
    if (catalogEstimate !== null) {
      localInsertsOnSameEstimate = Math.max(0, count - catalogEstimate) + 1;
    }
  }

  async function makeRoom(now: Date, limit: number, fair: boolean): Promise<void> {
    const countLimit = limit + MAX_EVICTIONS_PER_CREATE - 1;

    if (limit <= EXACT_CAP_THRESHOLD) {
      let count = await countUpTo(countLimit);
      if (count < limit) return;
      const expiredDeleted = await deleteExpiredBatch(now);
      if (expiredDeleted > 0) {
        count = await countUpTo(countLimit);
        if (count < limit) return;
      }
      await evictOverflow(count - limit + 1, fair);
      return;
    }

    const checkNow = Date.now();
    if (headroomRemaining > 0 && checkNow - headroomCheckedAt < HEADROOM_TTL_MS) {
      headroomRemaining -= 1;
      if (lastDbEstimate !== undefined) {
        localInsertsOnSameEstimate += 1;
      }
      return;
    }

    const estimate = canUseCatalogEstimate ? await estimateRowCount() : null;
    if (estimate !== null) {
      if (estimate !== lastDbEstimate || checkNow - lastDbEstimateAt >= HEADROOM_TTL_MS) {
        lastDbEstimate = estimate;
        lastDbEstimateAt = checkNow;
        localInsertsOnSameEstimate = 0;
      }
      const effectiveCount = estimate + localInsertsOnSameEstimate;
      if (effectiveCount < limit) {
        setHeadroomFromCount(effectiveCount, limit, checkNow, estimate);
        return;
      }

      // Catalog estimates NEVER authorize evicting live rows: sweep expired rows and
      // confirm the exact bounded count before evicting anything live.
      headroomRemaining = 0;
      headroomCheckedAt = 0;
      await deleteExpiredBatch(now);
      const count = await countUpTo(countLimit);
      if (count < limit) {
        setHeadroomFromCount(count, limit, checkNow, estimate);
        return;
      }
      const evicted = await evictOverflow(count - limit + 1, fair);
      localInsertsOnSameEstimate = Math.max(0, count - evicted + 1 - estimate);
      return;
    }

    // Fallback when catalog estimate is unavailable or non-positive (e.g. empty table,
    // track_counts = off, non-PG mock, or restricted DB).
    lastDbEstimate = undefined;
    lastDbEstimateAt = 0;
    localInsertsOnSameEstimate = 0;
    let count = await countUpTo(countLimit);
    if (count < limit) {
      setHeadroomFromCount(count, limit, checkNow, null);
      return;
    }
    headroomRemaining = 0;
    headroomCheckedAt = 0;
    const expiredDeleted = await deleteExpiredBatch(now);
    if (expiredDeleted > 0) {
      count = await countUpTo(countLimit);
      if (count < limit) {
        setHeadroomFromCount(count, limit, checkNow, null);
        return;
      }
    }
    await evictOverflow(count - limit + 1, fair);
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
      if (row) {
        localInsertsOnSameEstimate = Math.max(0, localInsertsOnSameEstimate - 1);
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
      if (totalDeleted > 0) {
        localInsertsOnSameEstimate = Math.max(0, localInsertsOnSameEstimate - totalDeleted);
      }
      return totalDeleted;
    },
  };
}
