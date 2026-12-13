import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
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

/**
 * Serialize session-cap work for one (application, user) across connections.
 *
 * Under READ COMMITTED two concurrent insert-then-evict transactions cannot see each
 * other's uncommitted rows, so both could keep `keep` rows and commit `keep + 1`. A
 * transaction-scoped advisory lock taken before counting makes the second transaction
 * wait until the first commits; its next statement then sees the committed rows. The
 * two-int form (`hashtext(app)`, `hashtext(user)`) keeps unrelated users from
 * colliding on a single 32-bit key; a rare collision only serializes two users and
 * never changes which rows are evicted. The lock is released at commit/rollback.
 *
 * The effective isolation level is read first. It differs from READ COMMITTED only when
 * the store was given a caller's transaction instead of a database handle (drizzle then
 * opens a savepoint and cannot change the isolation level). Under REPEATABLE READ or
 * SERIALIZABLE the lock cannot help, so it is skipped and the write proceeds as before
 * the lock existed (`onSnapshotIsolation` warns once); a level that cannot be read
 * (unexpected driver result) is treated as READ COMMITTED.
 */
async function lockUserSessions(
  tx: Pick<PostgresJsDatabase, 'execute'>,
  applicationId: string,
  userLookup: string,
  onSnapshotIsolation: (isolation: string) => void,
): Promise<void> {
  const rows = resultRows(
    await tx.execute(sql`select current_setting('transaction_isolation') as isolation`),
  );
  const isolation = rows[0]?.isolation;
  if (isolation === 'repeatable read' || isolation === 'serializable') {
    onSnapshotIsolation(isolation);
    return;
  }
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${applicationId}), hashtext(${userLookup}))`,
  );
}

async function evictOverflow(
  tx: Pick<PostgresJsDatabase, 'select' | 'delete'>,
  q: { applicationId: string; userLookup: string; keep: number },
): Promise<number> {
  const rows = await tx
    .select({ id: authSessions.id })
    .from(authSessions)
    .where(
      and(
        eq(authSessions.applicationId, q.applicationId),
        eq(authSessions.userLookup, q.userLookup),
      ),
    )
    .orderBy(asc(authSessions.createdAt));
  const overflow = rows.slice(0, Math.max(0, rows.length - q.keep));
  if (overflow.length === 0) {
    return 0;
  }
  const deleted = await tx
    .delete(authSessions)
    .where(
      inArray(
        authSessions.id,
        overflow.map((row) => row.id),
      ),
    )
    .returning({ id: authSessions.id });
  return deleted.length;
}

export function createPostgresSessionStore(db: PostgresJsDatabase): SessionStore {
  const warnOnce = createWarnOnce();
  /** False once the database refused the isolation level or advisory lock. */
  let serialize = true;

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
   * If the database refuses either before any work ran, the work runs in a plain
   * transaction instead (the behaviour before the lock existed) so logins never fail
   * on it; refusals that indicate missing support switch the store to that mode.
   */
  async function capped<T>(
    applicationId: string,
    userLookup: string,
    work: (tx: CapTx) => Promise<T>,
  ): Promise<T> {
    if (serialize) {
      let prepared = false;
      try {
        return await db.transaction(async (tx) => {
          await lockUserSessions(tx, applicationId, userLookup, warnSnapshotIsolation);
          prepared = true;
          return work(tx);
        }, SESSION_CAP_TRANSACTION);
      } catch (error) {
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
      }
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
      return capped(record.applicationId, record.userLookup, async (tx) => {
        await tx.insert(authSessions).values({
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
        return evictOverflow(tx, {
          applicationId: record.applicationId,
          userLookup: record.userLookup,
          keep,
        });
      });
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
      return capped(q.applicationId, q.userLookup, (tx) => evictOverflow(tx, q));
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
