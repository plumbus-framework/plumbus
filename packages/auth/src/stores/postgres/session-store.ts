import { and, eq, inArray, is, lte, sql } from 'drizzle-orm';
import { PgTransaction } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { ProtectedSessionRecord, SessionStore } from '../types.js';
import { createWarnOnce, resultRows, sqlState } from './driver.js';
import { authSessions } from './schema.js';

function mapRow(row: typeof authSessions.$inferSelect): ProtectedSessionRecord {
  return {
    applicationId: row.applicationId,
    sessionRef: row.sessionRef,
    sessionIdHash: row.sessionIdHash,
    userLookup: row.userLookup,
    principalEnvelope: row.principalEnvelope,
    csrfHash: row.csrfHash,
    schemaVersion: row.schemaVersion,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

/**
 * Session-cap transactions always run at READ COMMITTED, whatever the database or role
 * default (`default_transaction_isolation`) is. The advisory lock below only serializes
 * concurrent creates if each statement after the lock sees rows committed while it
 * waited; under REPEATABLE READ or SERIALIZABLE the snapshot is taken before the lock
 * wait, so both transactions would keep `keep` rows and commit `keep + 1`.
 */
const SESSION_CAP_TRANSACTION = { isolationLevel: 'read committed' } as const;

/**
 * SQLSTATEs meaning the database cannot set the isolation level or take advisory locks
 * at all (PostgreSQL-compatible engines, poolers, restricted roles). The store then
 * stops serializing session-cap writes and uses the pre-0.3.3 transaction.
 */
const SERIALIZATION_UNSUPPORTED_STATES: ReadonlySet<string> = new Set([
  '0A000', // feature_not_supported
  '42883', // undefined_function (pg_advisory_xact_lock / hashtext)
  '42704', // undefined_object (transaction_isolation setting)
  '42501', // insufficient_privilege
  '25001', // active_sql_transaction (SET TRANSACTION refused)
  '22023', // invalid_parameter_value
]);

type CapTx = Pick<PostgresJsDatabase, 'execute' | 'insert' | 'select' | 'delete'>;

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
 * Serialize session-cap work for one (application, user) across connections.
 *
 * Under READ COMMITTED two concurrent insert-then-evict transactions cannot see each
 * other's uncommitted rows, so both could keep `keep` rows and commit `keep + 1`. A
 * transaction-scoped advisory lock taken in its own statement before counting makes the
 * second transaction wait until the first commits; the next statement's fresh READ
 * COMMITTED snapshot then sees the committed rows. The two-int form (`hashtext(app)`,
 * `hashtext(user)`) keeps unrelated users from colliding on a single 32-bit key; a rare
 * collision only serializes two users and never changes which rows are evicted. The lock
 * is released at commit/rollback.
 *
 * Round-trip optimization:
 * - When `explicitReadCommitted` is true (we opened our own transaction with
 *   `SET TRANSACTION ISOLATION LEVEL READ COMMITTED`), skip `current_setting(...)` and
 *   acquire `pg_advisory_xact_lock` directly (1 RTT).
 * - Otherwise (default READ COMMITTED fast path or caller transaction), read
 *   `current_setting('transaction_isolation')` and conditionally acquire
 *   `pg_advisory_xact_lock` in ONE statement (`LEFT JOIN LATERAL ... WHERE`). Under
 *   REPEATABLE READ or SERIALIZABLE the lock is skipped: for a caller transaction we
 *   warn once and proceed; for a database handle we flip to explicit READ COMMITTED and
 *   retry before any write executes. Likewise, if a database handle receives an
 *   unreadable/non-`read committed` isolation result from an opaque driver, it retries
 *   with explicit READ COMMITTED so a REPEATABLE READ database default can never
 *   silently skip the lock.
 */
async function lockUserSessions(
  tx: Pick<PostgresJsDatabase, 'execute'>,
  applicationId: string,
  userLookup: string,
  opts: {
    callerTx: boolean;
    explicitReadCommitted: boolean;
    onSnapshotIsolation: (isolation: string) => void;
    onNeedExplicitReadCommitted: () => void;
  },
): Promise<void> {
  if (opts.explicitReadCommitted && !opts.callerTx) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${applicationId}), hashtext(${userLookup}))`,
    );
    return;
  }

  const rows = resultRows(
    await tx.execute(sql`
      select iso.isolation, lk.locked
        from (select current_setting('transaction_isolation') as isolation) as iso
        left join lateral (
          select pg_advisory_xact_lock(hashtext(${applicationId}), hashtext(${userLookup})) as locked
           where iso.isolation is distinct from 'repeatable read'
             and iso.isolation is distinct from 'serializable'
        ) as lk on true
    `),
  );
  const rawIsolation = rows[0]?.isolation;
  const isolation = typeof rawIsolation === 'string' ? rawIsolation.toLowerCase() : undefined;
  if (isolation === 'repeatable read' || isolation === 'serializable') {
    if (opts.callerTx) {
      opts.onSnapshotIsolation(isolation);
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

/**
 * Evict the oldest sessions beyond `keep` in a single Postgres statement (no IDs pulled
 * to JS). Tie-breaks equal timestamps deterministically by `id` descending.
 */
async function evictOverflow(
  tx: Pick<PostgresJsDatabase, 'execute'>,
  q: { applicationId: string; userLookup: string; keep: number },
): Promise<number> {
  const keep = Math.max(0, Math.floor(q.keep));
  const rows = resultRows(
    await tx.execute(sql`
      with overflow as (
        select ${authSessions.id}
          from ${authSessions}
         where ${authSessions.applicationId} = ${q.applicationId}
           and ${authSessions.userLookup} = ${q.userLookup}
         order by ${authSessions.createdAt} desc, ${authSessions.id} desc
         offset ${keep}
      ),
      deleted as (
        delete from ${authSessions}
         where ${authSessions.id} in (select id from overflow)
        returning ${authSessions.id}
      )
      select count(*)::int as evicted from deleted
    `),
  );
  return Number(rows[0]?.evicted ?? 0);
}

/**
 * Insert a new session and evict excess pre-existing oldest sessions in a single
 * data-modifying CTE (1 RTT, no session IDs sent over the wire).
 *
 * Because all CTEs in a PostgreSQL statement see the same pre-statement snapshot (taken
 * after the advisory lock statement completed), `overflow` sees only pre-existing rows;
 * skipping `keep - 1` newest pre-existing rows leaves `keep - 1` existing + 1 newly
 * inserted = `keep` rows total, matching the in-memory store so a freshly minted login
 * session is never self-evicted by minor cross-node clock skew.
 */
async function insertAndEvictOverflow(
  tx: Pick<PostgresJsDatabase, 'execute'>,
  record: ProtectedSessionRecord,
  keep: number,
): Promise<number> {
  const keepExisting = Math.floor(keep) - 1;
  const createdAtIso = record.createdAt.toISOString();
  const expiresAtIso = record.expiresAt.toISOString();
  if (keepExisting < 0) {
    await tx.execute(sql`
      insert into ${authSessions} (
        application_id,
        session_ref,
        session_id_hash,
        user_lookup,
        principal_envelope,
        csrf_hash,
        schema_version,
        created_at,
        expires_at
      ) values (
        ${record.applicationId},
        ${record.sessionRef},
        ${record.sessionIdHash},
        ${record.userLookup},
        ${record.principalEnvelope},
        ${record.csrfHash},
        ${record.schemaVersion},
        ${createdAtIso}::timestamptz,
        ${expiresAtIso}::timestamptz
      )
    `);
    return evictOverflow(tx, {
      applicationId: record.applicationId,
      userLookup: record.userLookup,
      keep: 0,
    });
  }
  const rows = resultRows(
    await tx.execute(sql`
      with inserted as (
        insert into ${authSessions} (
          application_id,
          session_ref,
          session_id_hash,
          user_lookup,
          principal_envelope,
          csrf_hash,
          schema_version,
          created_at,
          expires_at
        ) values (
          ${record.applicationId},
          ${record.sessionRef},
          ${record.sessionIdHash},
          ${record.userLookup},
          ${record.principalEnvelope},
          ${record.csrfHash},
          ${record.schemaVersion},
          ${createdAtIso}::timestamptz,
          ${expiresAtIso}::timestamptz
        )
        returning ${authSessions.id}
      ),
      overflow as (
        select ${authSessions.id}
          from ${authSessions}
         where ${authSessions.applicationId} = ${record.applicationId}
           and ${authSessions.userLookup} = ${record.userLookup}
         order by ${authSessions.createdAt} desc, ${authSessions.id} desc
         offset ${keepExisting}
      ),
      deleted as (
        delete from ${authSessions}
         where ${authSessions.id} in (select id from overflow)
        returning ${authSessions.id}
      )
      select count(*)::int as evicted from deleted
    `),
  );
  return Number(rows[0]?.evicted ?? 0);
}

export function createPostgresSessionStore(db: PostgresJsDatabase): SessionStore {
  const warnOnce = createWarnOnce();
  const callerTx = isCallerTransaction(db);
  /** False once the database refused the isolation level or advisory lock. */
  let serialize = true;
  /**
   * True once a non-caller-tx connection was observed defaulting to non-`read committed`
   * isolation (REPEATABLE READ, SERIALIZABLE, or an unreadable driver result). On standard
   * READ COMMITTED databases this stays false, saving the separate `SET TRANSACTION
   * ISOLATION LEVEL READ COMMITTED` round-trip while still verifying the effective
   * isolation on every transaction in the lock query itself.
   */
  let needsExplicitReadCommitted = false;

  function warnSnapshotIsolation(isolation: string): void {
    warnOnce(
      'snapshot_isolation',
      `session store was given a caller transaction running at ${isolation.toUpperCase()}; ` +
        'concurrent logins of one user inside such transactions can briefly exceed ' +
        'maxSessionsPerUser. Pass createPostgresSessionStore a database handle (it then ' +
        'uses its own READ COMMITTED transaction and a per-user lock).',
    );
  }

  /**
   * Run session-cap work in a READ COMMITTED transaction holding the per-user lock.
   * If the database refuses either before any work ran, the work runs without the lock
   * instead (the behaviour before the lock existed) so logins never fail on it; refusals
   * that indicate missing support switch the store to that mode.
   */
  async function capped<T>(
    applicationId: string,
    userLookup: string,
    work: (tx: CapTx) => Promise<T>,
    singleStatementFallback = false,
  ): Promise<T> {
    if (serialize) {
      for (let attempt = 0; attempt < 2; attempt++) {
        let prepared = false;
        const explicitReadCommitted = !callerTx && needsExplicitReadCommitted;
        try {
          return await db.transaction(
            async (tx) => {
              await lockUserSessions(tx, applicationId, userLookup, {
                callerTx,
                explicitReadCommitted,
                onSnapshotIsolation: warnSnapshotIsolation,
                onNeedExplicitReadCommitted: () => {
                  needsExplicitReadCommitted = true;
                },
              });
              prepared = true;
              return work(tx);
            },
            explicitReadCommitted ? SESSION_CAP_TRANSACTION : undefined,
          );
        } catch (error) {
          if (error instanceof RetryWithReadCommittedError) {
            continue;
          }
          if (prepared) throw error;
          const state = sqlState(error);
          if (state !== undefined && SERIALIZATION_UNSUPPORTED_STATES.has(state)) {
            serialize = false;
            warnOnce(
              'serialization_unsupported',
              `session store cannot run READ COMMITTED transactions with advisory locks on this ` +
                `database (SQLSTATE ${state}); session-cap writes continue without the per-user ` +
                'lock, so concurrent logins of one user can briefly exceed maxSessionsPerUser.',
            );
          }
          break;
        }
      }
    }
    if (singleStatementFallback) {
      return work(db);
    }
    return db.transaction(async (tx) => work(tx));
  }

  return {
    async create(record) {
      await db.insert(authSessions).values({
        applicationId: record.applicationId,
        sessionRef: record.sessionRef,
        sessionIdHash: record.sessionIdHash,
        userLookup: record.userLookup,
        principalEnvelope: record.principalEnvelope,
        csrfHash: record.csrfHash,
        schemaVersion: record.schemaVersion,
        createdAt: record.createdAt,
        expiresAt: record.expiresAt,
      });
    },
    async createWithSessionCap(record, keep) {
      return capped(
        record.applicationId,
        record.userLookup,
        (tx) => insertAndEvictOverflow(tx, record, keep),
        Math.floor(keep) >= 1,
      );
    },
    async getByIdHash(q) {
      const rows = await db
        .select()
        .from(authSessions)
        .where(
          and(
            eq(authSessions.applicationId, q.applicationId),
            eq(authSessions.sessionIdHash, q.sessionIdHash),
          ),
        )
        .limit(1);
      const row = rows[0];
      return row ? mapRow(row) : null;
    },
    async deleteByIdHash(q) {
      const deleted = await db
        .delete(authSessions)
        .where(
          and(
            eq(authSessions.applicationId, q.applicationId),
            eq(authSessions.sessionIdHash, q.sessionIdHash),
          ),
        )
        .returning({ id: authSessions.id });
      return deleted.length > 0;
    },
    async deleteForUser(q) {
      const deleted = await db
        .delete(authSessions)
        .where(
          and(
            eq(authSessions.applicationId, q.applicationId),
            eq(authSessions.userLookup, q.userLookup),
          ),
        )
        .returning({ id: authSessions.id });
      return deleted.length;
    },
    async countForUser(q) {
      const rows = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(authSessions)
        .where(
          and(
            eq(authSessions.applicationId, q.applicationId),
            eq(authSessions.userLookup, q.userLookup),
          ),
        );
      return rows[0]?.count ?? 0;
    },
    async evictOldestForUser(q) {
      return capped(q.applicationId, q.userLookup, (tx) => evictOverflow(tx, q), true);
    },
    async deleteExpired(now) {
      const batchSize = 1_000;
      let totalDeleted = 0;
      for (;;) {
        const expiredBatch = db
          .select({ id: authSessions.id })
          .from(authSessions)
          .where(lte(authSessions.expiresAt, now))
          .limit(batchSize);
        const deleted = await db
          .delete(authSessions)
          .where(inArray(authSessions.id, expiredBatch))
          .returning({ id: authSessions.id });
        totalDeleted += deleted.length;
        if (deleted.length < batchSize) break;
      }
      return totalDeleted;
    },
  };
}
