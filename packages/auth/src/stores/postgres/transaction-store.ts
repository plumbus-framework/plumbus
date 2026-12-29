import { and, asc, eq, gt, inArray, lte, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { ConsumedLoginTransaction, LoginTransactionStore } from '../types.js';
import { createWarnOnce, resultBoolean, resultRows } from './driver.js';
import { authLoginTransactions, authLoginTransactionsWithClientBucket } from './schema.js';

/** Default `maxOutstandingTransactions` for the PostgreSQL login-transaction store. */
export const POSTGRES_MAX_OUTSTANDING_TRANSACTIONS_DEFAULT = 100_000;

export interface PostgresLoginTransactionStoreOptions {
  /**
   * Upper bound on rows in `auth_login_transactions` (default 100_000; `false` disables).
   *
   * When a create finds the table at the cap it deletes expired rows, then evicts:
   *
   * - with migration 0002 applied: the oldest transaction of the client bucket
   *   (`client_bucket`) holding the most rows, so a client flooding login starts evicts
   *   its own pending logins. Rows without a bucket each count as their own bucket; when
   *   every bucket holds one row the oldest row is evicted.
   * - without it: the oldest row (a one-time warning recommends migration 0002).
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

  /** Rows in the table, counting at most `limit` (stops scanning once the cap is reached). */
  async function countUpTo(limit: number): Promise<number> {
    const rows = resultRows(
      await db.execute(
        sql`select count(*)::int as count from (select 1 from ${t} limit ${limit}) as capped`,
      ),
    );
    return Number(rows[0]?.count ?? 0);
  }

  /** Delete the oldest row of the bucket holding the most rows (ties: oldest bucket). */
  async function evictFromHeaviestBucket(): Promise<number> {
    const deleted = resultRows(
      await db.execute(sql`
      with buckets as (
        select coalesce(client_bucket, 'row:' || id::text) as bucket,
               count(*) as size,
               min(created_at) as oldest
          from ${t}
         group by 1
         order by size desc, oldest asc
         limit 1
      ),
      victim as (
        select v.id
          from ${t} v, buckets b
         where coalesce(v.client_bucket, 'row:' || v.id::text) = b.bucket
         order by v.created_at asc
         limit 1
      )
      delete from ${t}
       where id in (select id from victim)
      returning id
    `),
    );
    return deleted.length;
  }

  /** Without migration 0002: delete the oldest row. */
  async function evictOldest(): Promise<number> {
    const deleted = await db
      .delete(t)
      .where(
        inArray(
          t.id,
          db.select({ id: t.id }).from(t).orderBy(asc(t.createdAt), asc(t.id)).limit(1),
        ),
      )
      .returning({ id: t.id });
    return deleted.length;
  }

  async function makeRoom(now: Date, limit: number, fair: boolean): Promise<void> {
    if ((await countUpTo(limit)) < limit) return;
    await db
      .delete(t)
      .where(
        inArray(t.id, db.select({ id: t.id }).from(t).where(lte(t.expiresAt, now)).limit(1_000)),
      );
    // Count enough excess rows to make progress after concurrent creates or a cap reduction.
    const scanLimit = limit + MAX_EVICTIONS_PER_CREATE;
    let count = await countUpTo(scanLimit);
    for (let i = 0; count >= limit && i < MAX_EVICTIONS_PER_CREATE; i++) {
      const evicted = fair ? await evictFromHeaviestBucket() : await evictOldest();
      // A competing writer can take our victim and insert a replacement.
      count = evicted === 0 ? await countUpTo(scanLimit) : count - evicted;
    }
  }

  return {
    supportsClientBucket: true,
    async create(record) {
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
      const rows = await db
        .select({ id: t.id })
        .from(t)
        .where(
          and(eq(t.applicationId, q.applicationId), eq(t.browserBindingHash, q.browserBindingHash)),
        )
        .orderBy(asc(t.createdAt));
      const overflow = rows.slice(0, Math.max(0, rows.length - q.keep));
      if (overflow.length === 0) return 0;
      const deleted = await db
        .delete(t)
        .where(
          inArray(
            t.id,
            overflow.map((row) => row.id),
          ),
        )
        .returning({ id: t.id });
      return deleted.length;
    },
    async deleteExpired(now) {
      const batchSize = 1_000;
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
      return totalDeleted;
    },
  };
}
