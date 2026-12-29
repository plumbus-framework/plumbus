import { PgTransaction } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { describe, expect, it, vi } from 'vitest';
import { createStorageProtection } from '../../crypto/protection.js';
import { createTransactionManager } from '../../transactions/manager.js';
import { createPostgresSessionStore } from '../postgres/session-store.js';
import { createPostgresLoginTransactionStore } from '../postgres/transaction-store.js';
import type { ProtectedLoginTransaction, ProtectedSessionRecord } from '../types.js';

interface SimSessionRow extends ProtectedSessionRecord {
  id: string;
}

interface SimTxRow extends ProtectedLoginTransaction {
  id: string;
  clientBucket: string | null;
}

interface SimOptions {
  defaultIsolation?: 'read committed' | 'repeatable read' | 'serializable';
  hasClientBucket?: boolean;
  catalogEstimateMode?: 'live' | 'empty' | 'unsupported';
  advisoryLockUnsupported?: boolean;
  rttMs?: number;
  onQuery?: (sql: string, params: unknown[]) => void;
}

/**
 * Real-Drizzle in-memory PostgreSQL engine tailored to verify exact SQL statements,
 * round-trip counts, advisory-lock serialization, transaction rollback, catalog
 * estimates, and fair/batched eviction without requiring a live Postgres daemon.
 */
function createSimPostgres(options: SimOptions = {}) {
  let sessions: SimSessionRow[] = [];
  let transactions: SimTxRow[] = [];
  let nextUuid = 1;
  const activeAdvisoryLocks = new Map<string, Promise<void>>();
  const lockResolvers = new Map<string, () => void>();
  let totalLocksAcquired = 0;
  let totalLocksReleased = 0;
  let rollbacks = 0;
  let commits = 0;
  const queryLog: string[] = [];
  let failNextQuery: { match: RegExp; error: Error } | null = null;
  const defaultIsolation = options.defaultIsolation ?? 'read committed';
  const hasClientBucket = options.hasClientBucket ?? true;
  const catalogEstimateMode = options.catalogEstimateMode ?? 'live';
  const rttMs = options.rttMs ?? 0;

  const sleep = (ms: number) =>
    ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

  const makeId = () => `00000000-0000-4000-8000-${String(nextUuid++).padStart(12, '0')}`;

  async function acquireAdvisoryLock(key: string, heldLocks: Set<string>): Promise<void> {
    if (heldLocks.has(key)) return;
    while (activeAdvisoryLocks.has(key)) {
      await activeAdvisoryLocks.get(key);
    }
    let release!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    activeAdvisoryLocks.set(key, lockPromise);
    lockResolvers.set(key, release);
    heldLocks.add(key);
    totalLocksAcquired += 1;
  }

  function releaseAdvisoryLocks(heldLocks: Set<string>): void {
    for (const key of heldLocks) {
      const release = lockResolvers.get(key);
      activeAdvisoryLocks.delete(key);
      lockResolvers.delete(key);
      totalLocksReleased += 1;
      release?.();
    }
    heldLocks.clear();
  }

  function makeClient(txState?: {
    isolation: string;
    heldLocks: Set<string>;
    sessionsSnapshot: SimSessionRow[];
    txSnapshot: SimTxRow[];
  }) {
    function unsafe(query: string, params: unknown[] = []) {
      let arrayMode = false;
      const run = async () => {
        const normalized = query.replace(/\s+/g, ' ').trim();
        queryLog.push(normalized);
        options.onQuery?.(normalized, params);
        if (rttMs > 0) await sleep(rttMs);

        if (failNextQuery?.match.test(normalized)) {
          const err = failNextQuery.error;
          failNextQuery = null;
          throw err;
        }

        const lower = normalized.toLowerCase();

        // SET TRANSACTION ISOLATION LEVEL ...
        if (lower.startsWith('set transaction isolation level ')) {
          if (txState) {
            txState.isolation = lower.replace('set transaction isolation level ', '').trim();
          }
          return [];
        }

        // Combined isolation + conditional advisory lock OR standalone advisory lock
        if (lower.includes('pg_advisory_xact_lock')) {
          if (options.advisoryLockUnsupported) {
            throw Object.assign(new Error('function pg_advisory_xact_lock does not exist'), {
              code: '42883',
            });
          }
          const iso = txState?.isolation ?? defaultIsolation;
          const appId = String(params[0] ?? '');
          const userLookup = String(params[1] ?? '');
          const lockKey = `${appId}:${userLookup}`;
          const shouldLock =
            !lower.includes('current_setting') ||
            (iso !== 'repeatable read' && iso !== 'serializable');
          if (shouldLock && txState) {
            await acquireAdvisoryLock(lockKey, txState.heldLocks);
          }
          if (lower.includes('current_setting')) {
            return [{ isolation: iso, locked: shouldLock ? '' : null }];
          }
          return [{ pg_advisory_xact_lock: '' }];
        }

        // Combined CTE: insert + overflow delete on auth_sessions
        if (lower.includes('with inserted as') && lower.includes('"auth_sessions"')) {
          const record: SimSessionRow = {
            id: makeId(),
            applicationId: String(params[0]),
            sessionRef: String(params[1]),
            sessionIdHash: String(params[2]),
            userLookup: String(params[3]),
            principalEnvelope: String(params[4]),
            csrfHash: String(params[5]),
            schemaVersion: Number(params[6]),
            createdAt: new Date(String(params[7])),
            expiresAt: new Date(String(params[8])),
          };
          // Duplicate session_id_hash check
          if (
            sessions.some(
              (s) =>
                s.applicationId === record.applicationId &&
                s.sessionIdHash === record.sessionIdHash,
            )
          ) {
            throw Object.assign(new Error('duplicate key value violates unique constraint'), {
              code: '23505',
            });
          }
          const appId = String(params[9]);
          const userLookup = String(params[10]);
          const keepExisting = Number(params[11]);

          // Pre-statement snapshot sees ONLY pre-existing rows (PostgreSQL CTE semantics!)
          const preExisting = sessions
            .filter((s) => s.applicationId === appId && s.userLookup === userLookup)
            .sort((a, b) => {
              const dt = b.createdAt.getTime() - a.createdAt.getTime();
              return dt !== 0 ? dt : b.id.localeCompare(a.id);
            });
          const victimIds = new Set(preExisting.slice(keepExisting).map((s) => s.id));
          sessions = sessions.filter((s) => !victimIds.has(s.id));
          sessions.push(record);
          return [{ evicted: victimIds.size }];
        }

        // Standalone overflow delete on auth_sessions
        if (lower.includes('with overflow as') && lower.includes('"auth_sessions"')) {
          const appId = String(params[0]);
          const userLookup = String(params[1]);
          const keep = Number(params[2]);
          const matching = sessions
            .filter((s) => s.applicationId === appId && s.userLookup === userLookup)
            .sort((a, b) => {
              const dt = b.createdAt.getTime() - a.createdAt.getTime();
              return dt !== 0 ? dt : b.id.localeCompare(a.id);
            });
          const victimIds = new Set(matching.slice(keep).map((s) => s.id));
          sessions = sessions.filter((s) => !victimIds.has(s.id));
          return [{ evicted: victimIds.size }];
        }

        // Standalone insert into auth_sessions (used for keep <= 0 or create())
        if (lower.startsWith('insert into "auth_sessions"')) {
          const record: SimSessionRow = {
            id: makeId(),
            applicationId: String(params[0]),
            sessionRef: String(params[1]),
            sessionIdHash: String(params[2]),
            userLookup: String(params[3]),
            principalEnvelope: String(params[4]),
            csrfHash: String(params[5]),
            schemaVersion: Number(params[6]),
            createdAt: new Date(String(params[7])),
            expiresAt: new Date(String(params[8])),
          };
          sessions.push(record);
          return [];
        }

        // countForUser on auth_sessions
        if (lower.includes('count(*)::int') && lower.includes('"auth_sessions"')) {
          const appId = String(params[0]);
          const userLookup = String(params[1]);
          const c = sessions.filter(
            (s) => s.applicationId === appId && s.userLookup === userLookup,
          ).length;
          return arrayMode ? [[c]] : [{ count: c }];
        }

        // Probe client_bucket column
        if (lower.includes('pg_catalog.pg_attribute')) {
          return [{ present: hasClientBucket }];
        }

        // Catalog estimate on pg_class
        if (lower.includes('pg_catalog.pg_class')) {
          if (catalogEstimateMode === 'unsupported') {
            throw Object.assign(new Error('function pg_stat_get_live_tuples does not exist'), {
              code: '42883',
            });
          }
          if (catalogEstimateMode === 'empty') {
            return [];
          }
          return [{ estimate: transactions.length }];
        }

        // countUpTo on auth_login_transactions
        if (lower.includes('from (select 1 from "auth_login_transactions"')) {
          const lim = Number(params[0]);
          return [{ count: Math.min(transactions.length, lim) }];
        }

        // evictFromHeaviestBucket on auth_login_transactions
        if (lower.includes('with heaviest as') && lower.includes('"auth_login_transactions"')) {
          const maxDelete = Number(params[0]);
          const byBucket = new Map<string, SimTxRow[]>();
          for (const row of transactions) {
            if (row.clientBucket !== null) {
              const list = byBucket.get(row.clientBucket);
              if (list) list.push(row);
              else byBucket.set(row.clientBucket, [row]);
            }
          }
          let heaviestBucket: string | null = null;
          let heaviestSize = 1;
          let heaviestOldest = Number.POSITIVE_INFINITY;
          for (const [bucket, rows] of byBucket) {
            if (rows.length <= 1) continue;
            const oldest = Math.min(...rows.map((r) => r.createdAt.getTime()));
            if (
              rows.length > heaviestSize ||
              (rows.length === heaviestSize && oldest < heaviestOldest)
            ) {
              heaviestBucket = bucket;
              heaviestSize = rows.length;
              heaviestOldest = oldest;
            }
          }

          let victims: SimTxRow[];
          if (heaviestBucket !== null) {
            const take = Math.min(maxDelete, heaviestSize - 1);
            victims = (byBucket.get(heaviestBucket) ?? [])
              .sort((a, b) => {
                const dt = a.createdAt.getTime() - b.createdAt.getTime();
                return dt !== 0 ? dt : a.id.localeCompare(b.id);
              })
              .slice(0, take);
          } else {
            victims = [...transactions]
              .sort((a, b) => {
                const dt = a.createdAt.getTime() - b.createdAt.getTime();
                return dt !== 0 ? dt : a.id.localeCompare(b.id);
              })
              .slice(0, maxDelete);
          }
          const victimIds = new Set(victims.map((v) => v.id));
          transactions = transactions.filter((row) => !victimIds.has(row.id));
          return victims.map((v) => ({ id: v.id }));
        }

        // evictOldestForBinding CTE on auth_login_transactions
        if (lower.includes('with overflow as') && lower.includes('"auth_login_transactions"')) {
          const appId = String(params[0]);
          const bindingHash = String(params[1]);
          const keep = Number(params[2]);
          const matching = transactions
            .filter((r) => r.applicationId === appId && r.browserBindingHash === bindingHash)
            .sort((a, b) => {
              const dt = b.createdAt.getTime() - a.createdAt.getTime();
              return dt !== 0 ? dt : b.id.localeCompare(a.id);
            });
          const victimIds = new Set(matching.slice(keep).map((r) => r.id));
          transactions = transactions.filter((r) => !victimIds.has(r.id));
          return [{ evicted: victimIds.size }];
        }

        // delete expired or evictOldest on auth_login_transactions
        if (lower.startsWith('delete from "auth_login_transactions"')) {
          if (lower.includes('expires_at" <=')) {
            const now = new Date(String(params[0])).getTime();
            const lim = Number(params[1] ?? 1000);
            const expired = transactions.filter((r) => r.expiresAt.getTime() <= now).slice(0, lim);
            const ids = new Set(expired.map((r) => r.id));
            transactions = transactions.filter((r) => !ids.has(r.id));
            return arrayMode ? expired.map((r) => [r.id]) : expired.map((r) => ({ id: r.id }));
          }
          if (lower.includes('order by "auth_login_transactions"."created_at" asc')) {
            const lim = Number(params[0] ?? 1);
            const victims = [...transactions]
              .sort((a, b) => {
                const dt = a.createdAt.getTime() - b.createdAt.getTime();
                return dt !== 0 ? dt : a.id.localeCompare(b.id);
              })
              .slice(0, lim);
            const ids = new Set(victims.map((r) => r.id));
            transactions = transactions.filter((r) => !ids.has(r.id));
            return arrayMode ? victims.map((r) => [r.id]) : victims.map((r) => ({ id: r.id }));
          }
          // consume()
          if (lower.includes('state_hash" =')) {
            const appId = String(params[0]);
            const stateHash = String(params[1]);
            const bindingHash = String(params[2]);
            const providerId = String(params[3]);
            const now = new Date(String(params[4])).getTime();
            const idx = transactions.findIndex(
              (r) =>
                r.applicationId === appId &&
                r.stateHash === stateHash &&
                r.browserBindingHash === bindingHash &&
                r.providerId === providerId &&
                r.expiresAt.getTime() > now,
            );
            if (idx === -1) return [];
            const [row] = transactions.splice(idx, 1);
            if (!row) return [];
            const baseArr = [
              row.id,
              row.applicationId,
              row.stateHash,
              row.browserBindingHash,
              row.providerId,
              row.payloadEnvelope,
              row.schemaVersion,
              row.createdAt.toISOString(),
              row.expiresAt.toISOString(),
            ];
            if (hasClientBucket) baseArr.push(row.clientBucket as unknown as string);
            return arrayMode ? [baseArr] : [row];
          }
        }

        // insert into auth_login_transactions
        if (lower.startsWith('insert into "auth_login_transactions"')) {
          const includesBucket = lower.includes('"client_bucket"');
          const row: SimTxRow = {
            id: makeId(),
            applicationId: String(params[0]),
            stateHash: String(params[1]),
            browserBindingHash: String(params[2]),
            providerId: String(params[3]),
            payloadEnvelope: String(params[4]),
            schemaVersion: Number(params[5]),
            createdAt: new Date(String(params[6])),
            expiresAt: new Date(String(params[7])),
            clientBucket: includesBucket ? ((params[8] as string | null) ?? null) : null,
          };
          transactions.push(row);
          return [];
        }

        // countForBinding on auth_login_transactions
        if (lower.includes('count(*)::int') && lower.includes('"auth_login_transactions"')) {
          const appId = String(params[0]);
          const bindingHash = String(params[1]);
          const c = transactions.filter(
            (r) => r.applicationId === appId && r.browserBindingHash === bindingHash,
          ).length;
          return arrayMode ? [[c]] : [{ count: c }];
        }

        return [];
      };

      let promise: Promise<unknown[]> | undefined;
      const getPromise = () => {
        if (!promise) promise = run();
        return promise;
      };
      return {
        values() {
          arrayMode = true;
          return getPromise();
        },
        then(onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
          return getPromise().then(onFulfilled, onRejected);
        },
      };
    }

    return {
      options: { parsers: {}, serializers: {} },
      unsafe,
      async begin<T>(fn: (client: ReturnType<typeof makeClient>) => Promise<T>): Promise<T> {
        queryLog.push('BEGIN');
        if (rttMs > 0) await sleep(rttMs);
        const state = {
          isolation: defaultIsolation,
          heldLocks: new Set<string>(),
          sessionsSnapshot: sessions.map((s) => ({ ...s })),
          txSnapshot: transactions.map((r) => ({ ...r })),
        };
        try {
          const result = await fn(makeClient(state));
          queryLog.push('COMMIT');
          commits += 1;
          if (rttMs > 0) await sleep(rttMs);
          releaseAdvisoryLocks(state.heldLocks);
          return result;
        } catch (error) {
          // Restore state only for non-concurrent single-tx rollback tests
          if (activeAdvisoryLocks.size <= state.heldLocks.size) {
            sessions = state.sessionsSnapshot;
            transactions = state.txSnapshot;
          }
          queryLog.push('ROLLBACK');
          rollbacks += 1;
          if (rttMs > 0) await sleep(rttMs);
          releaseAdvisoryLocks(state.heldLocks);
          throw error;
        }
      },
      async savepoint<T>(fn: (client: ReturnType<typeof makeClient>) => Promise<T>): Promise<T> {
        queryLog.push('SAVEPOINT');
        return fn(makeClient(txState));
      },
    };
  }

  const db = drizzle(makeClient() as never) as unknown as PostgresJsDatabase;

  return {
    db,
    get sessions() {
      return sessions;
    },
    set sessions(v: SimSessionRow[]) {
      sessions = v;
    },
    get transactions() {
      return transactions;
    },
    set transactions(v: SimTxRow[]) {
      transactions = v;
    },
    queryLog,
    clearLog() {
      queryLog.length = 0;
    },
    failNext(match: RegExp, error: Error) {
      failNextQuery = { match, error };
    },
    stats: () => ({
      activeLocks: activeAdvisoryLocks.size,
      totalLocksAcquired,
      totalLocksReleased,
      commits,
      rollbacks,
    }),
  };
}

function makeSessionRecord(app: string, user: string, i: number, createdAtMs?: number) {
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  return {
    applicationId: app,
    sessionRef: `ref-${i}`,
    sessionIdHash: `hash-${i}`,
    userLookup: user,
    principalEnvelope: 'v1.gcm.k.n.c.t',
    csrfHash: `csrf-${i}`,
    schemaVersion: 1,
    createdAt: new Date(createdAtMs ?? base + i * 1000),
    expiresAt: new Date(base + 86_400_000),
  };
}

function makeTxRecord(
  id: string,
  createdAtMs: number,
  clientBucket?: string | null,
  expiresAtMs?: number,
): ProtectedLoginTransaction {
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  return {
    applicationId: 'app-1',
    stateHash: `state-${id}`,
    browserBindingHash: `bind-${id}`,
    providerId: 'oidc',
    payloadEnvelope: 'v1.gcm.k.n.c.t',
    ...(clientBucket === undefined ? {} : { clientBucket }),
    schemaVersion: 1,
    createdAt: new Date(base + createdAtMs),
    expiresAt: new Date(base + (expiresAtMs ?? 600_000)),
  };
}

describe('postgres session store optimizations', () => {
  it('createWithSessionCap runs in 4 RTTs on default READ COMMITTED without SET TRANSACTION or JS ID fetch', async () => {
    const sim = createSimPostgres();
    const store = createPostgresSessionStore(sim.db);

    await store.createWithSessionCap?.(makeSessionRecord('app-1', 'u-1', 1), 2);
    await store.createWithSessionCap?.(makeSessionRecord('app-1', 'u-1', 2), 2);

    sim.clearLog();
    const evicted = await store.createWithSessionCap?.(makeSessionRecord('app-1', 'u-1', 3), 2);

    expect(evicted).toBe(1);
    expect(sim.sessions).toHaveLength(2);
    expect(sim.sessions.map((s) => s.sessionIdHash).sort()).toEqual(['hash-2', 'hash-3']);
    // Exact 4 RTTs: BEGIN -> combined lock+isolation -> combined insert+evict CTE -> COMMIT
    expect(sim.queryLog).toHaveLength(4);
    expect(sim.queryLog[0]).toBe('BEGIN');
    expect(sim.queryLog[1]).toContain('pg_advisory_xact_lock');
    expect(sim.queryLog[2]).toContain('with inserted as');
    expect(sim.queryLog[3]).toBe('COMMIT');
    expect(sim.queryLog.some((q) => q.toLowerCase().includes('set transaction'))).toBe(false);
    expect(sim.stats().activeLocks).toBe(0);
  });

  it('enforces exact maxSessionsPerUser=2 deterministically even with equal createdAt timestamps', async () => {
    const sim = createSimPostgres();
    const store = createPostgresSessionStore(sim.db);
    const sameTime = Date.parse('2026-01-01T00:00:00.000Z');

    expect(
      await store.createWithSessionCap?.(makeSessionRecord('app-1', 'u-tie', 1, sameTime), 2),
    ).toBe(0);
    expect(
      await store.createWithSessionCap?.(makeSessionRecord('app-1', 'u-tie', 2, sameTime), 2),
    ).toBe(0);
    expect(
      await store.createWithSessionCap?.(makeSessionRecord('app-1', 'u-tie', 3, sameTime), 2),
    ).toBe(1);

    expect(sim.sessions).toHaveLength(2);
    // Newest inserted row (3) is always retained alongside the highest-id prior row (2).
    expect(sim.sessions.map((s) => s.sessionIdHash).sort()).toEqual(['hash-2', 'hash-3']);
  });

  it('holds maxSessionsPerUser under 24 concurrent logins via advisory lock serialization', async () => {
    const sim = createSimPostgres({ rttMs: 1 });
    const store = createPostgresSessionStore(sim.db);

    const results = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        store.createWithSessionCap?.(makeSessionRecord('app-race', 'u-race', i), 3),
      ),
    );

    expect(sim.sessions).toHaveLength(3);
    expect(results.reduce<number>((sum, n) => sum + (n ?? 0), 0)).toBe(21);
    expect(sim.stats().activeLocks).toBe(0);
    expect(sim.stats().totalLocksAcquired).toBe(sim.stats().totalLocksReleased);
  });

  it('auto-upgrades to explicit READ COMMITTED once when DB default isolation is REPEATABLE READ and skips current_setting afterward', async () => {
    const sim = createSimPostgres({ defaultIsolation: 'repeatable read' });
    const store = createPostgresSessionStore(sim.db);

    // Call 1 detects repeatable read, rolls back empty tx, retries with SET TRANSACTION ISOLATION LEVEL READ COMMITTED
    await store.createWithSessionCap?.(makeSessionRecord('app-rr', 'u-1', 1), 2);
    expect(sim.stats().rollbacks).toBe(1);
    expect(sim.stats().commits).toBe(1);

    // Call 2 goes straight to explicit READ COMMITTED + direct advisory lock (no current_setting!)
    sim.clearLog();
    await store.createWithSessionCap?.(makeSessionRecord('app-rr', 'u-1', 2), 2);
    expect(sim.queryLog).toHaveLength(5);
    expect(sim.queryLog[1]?.toLowerCase()).toContain(
      'set transaction isolation level read committed',
    );
    expect(sim.queryLog[2]).toContain('pg_advisory_xact_lock');
    expect(sim.queryLog[2]).not.toContain('current_setting');
    expect(sim.queryLog[3]).toContain('with inserted as');
    expect(sim.stats().activeLocks).toBe(0);
  });

  it('warns once and skips lock inside a caller REPEATABLE READ transaction', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sim = createSimPostgres({ defaultIsolation: 'repeatable read' });
    try {
      await sim.db.transaction(async (tx) => {
        expect(tx).toBeInstanceOf(PgTransaction);
        const nestedStore = createPostgresSessionStore(tx as unknown as PostgresJsDatabase);
        await nestedStore.createWithSessionCap?.(makeSessionRecord('app-nested', 'u-1', 1), 2);
        await nestedStore.createWithSessionCap?.(makeSessionRecord('app-nested', 'u-1', 2), 2);
        await nestedStore.createWithSessionCap?.(makeSessionRecord('app-nested', 'u-1', 3), 2);
      });
      expect(sim.sessions).toHaveLength(2);
      expect(sim.stats().totalLocksAcquired).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/REPEATABLE READ/);
    } finally {
      warn.mockRestore();
    }
  });

  it('falls back to 1-RTT single-statement CTE when database lacks advisory locks (SQLSTATE 42883)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sim = createSimPostgres({ advisoryLockUnsupported: true });
    const store = createPostgresSessionStore(sim.db);
    try {
      await store.createWithSessionCap?.(makeSessionRecord('app-nl', 'u-1', 1), 2);
      await store.createWithSessionCap?.(makeSessionRecord('app-nl', 'u-1', 2), 2);

      sim.clearLog();
      const evicted = await store.createWithSessionCap?.(makeSessionRecord('app-nl', 'u-1', 3), 2);
      expect(evicted).toBe(1);
      expect(sim.sessions).toHaveLength(2);
      // Single atomic SQL statement — no BEGIN/COMMIT overhead once serialize=false!
      expect(sim.queryLog).toHaveLength(1);
      expect(sim.queryLog[0]).toContain('with inserted as');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/SQLSTATE 42883/);
    } finally {
      warn.mockRestore();
    }
  });

  it('releases advisory lock and rolls back cleanly when DB connection drops mid-transaction', async () => {
    const sim = createSimPostgres();
    const store = createPostgresSessionStore(sim.db);

    await store.createWithSessionCap?.(makeSessionRecord('app-drop', 'u-1', 1), 2);
    const beforeCommits = sim.stats().commits;

    // Simulate connection drop AFTER lock was acquired (during the CTE insert+delete)
    sim.failNext(/with inserted as/i, new Error('ECONNRESET: connection terminated unexpectedly'));
    let dropErr: unknown;
    try {
      await store.createWithSessionCap?.(makeSessionRecord('app-drop', 'u-1', 2), 2);
    } catch (error) {
      dropErr = error;
    }
    expect(dropErr).toBeInstanceOf(Error);
    expect(String((dropErr as { cause?: Error }).cause?.message ?? dropErr)).toMatch(/ECONNRESET/);

    // Must have rolled back, NOT retried, and released the advisory lock completely
    expect(sim.stats().activeLocks).toBe(0);
    expect(sim.stats().totalLocksAcquired).toBe(sim.stats().totalLocksReleased);
    expect(sim.stats().rollbacks).toBe(1);
    expect(sim.stats().commits).toBe(beforeCommits);
    expect(sim.sessions).toHaveLength(1);

    // Subsequent login succeeds without deadlock
    await expect(
      store.createWithSessionCap?.(makeSessionRecord('app-drop', 'u-1', 3), 2),
    ).resolves.toBe(0);
    expect(sim.sessions).toHaveLength(2);
    expect(sim.stats().activeLocks).toBe(0);
  });

  it('handles keep <= 0 edge case by inserting and evicting all rows for user', async () => {
    const sim = createSimPostgres();
    const store = createPostgresSessionStore(sim.db);
    await store.createWithSessionCap?.(makeSessionRecord('app-zero', 'u-1', 1), 2);
    const evicted = await store.createWithSessionCap?.(makeSessionRecord('app-zero', 'u-1', 2), 0);
    expect(evicted).toBe(2);
    expect(sim.sessions).toHaveLength(0);
  });
});

describe('postgres login transaction store optimizations', () => {
  it('enforces exact small-cap semantics (maxPending=2, maxPending=3) deterministically', async () => {
    const sim = createSimPostgres();
    const store = createPostgresLoginTransactionStore(sim.db, { maxOutstandingTransactions: 3 });

    // 1 expired + 2 live rows -> 4th create sweeps expired first, keeping all live rows
    await store.create(makeTxRecord('exp', 0, 'b-x', 5));
    await store.create(makeTxRecord('one', 1, 'b-1'));
    await store.create(makeTxRecord('two', 2, null));
    await store.create(makeTxRecord('three', 10, 'b-3'));
    expect(sim.transactions).toHaveLength(3);
    expect(sim.transactions.map((r) => r.stateHash).sort()).toEqual([
      'state-one',
      'state-three',
      'state-two',
    ]);

    // All singletons -> next create evicts oldest ('one')
    await store.create(makeTxRecord('four', 11, 'b-4'));
    expect(sim.transactions).toHaveLength(3);
    expect(sim.transactions.map((r) => r.stateHash).sort()).toEqual([
      'state-four',
      'state-three',
      'state-two',
    ]);

    // Small cap=2 with heavy bucket: evicts heavy bucket, protects innocent singleton
    const sim2 = createSimPostgres();
    const store2 = createPostgresLoginTransactionStore(sim2.db, { maxOutstandingTransactions: 2 });
    await store2.create(makeTxRecord('alice', 0, 'bucket-alice'));
    await store2.create(makeTxRecord('bad-1', 1, 'bucket-bad'));
    await store2.create(makeTxRecord('bad-2', 2, 'bucket-bad')); // both singletons -> evicts oldest ('alice')
    expect(sim2.transactions).toHaveLength(2);
    // Now both rows are 'bucket-bad' -> adding 'bob' evicts 'bad-1', keeping 'bad-2' + 'bob'
    await store2.create(makeTxRecord('bob', 3, 'bucket-bob'));
    expect(sim2.transactions).toHaveLength(2);
    expect(sim2.transactions.map((r) => r.stateHash).sort()).toEqual(['state-bad-2', 'state-bob']);
  });

  it('uses O(1) catalog estimate and headroom budget for large caps (zero 100k table scans)', async () => {
    const sim = createSimPostgres();
    // Seed 50,000 existing rows directly
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    sim.transactions = Array.from({ length: 50_000 }, (_, i) => ({
      id: `seed-${i}`,
      applicationId: 'app-1',
      stateHash: `seed-state-${i}`,
      browserBindingHash: `seed-bind-${i}`,
      providerId: 'oidc',
      payloadEnvelope: 'env',
      clientBucket: `bucket-${i % 100}`,
      schemaVersion: 1,
      createdAt: new Date(base + i),
      expiresAt: new Date(base + 600_000),
    }));

    const store = createPostgresLoginTransactionStore(sim.db, {
      maxOutstandingTransactions: 100_000,
    });

    // Call 1: probes client_bucket + O(1) pg_class estimate + insert (NO countUpTo table scan!)
    await store.create(makeTxRecord('warm', 100_000, 'bucket-ok'));
    expect(sim.queryLog.some((q) => q.includes('pg_catalog.pg_class'))).toBe(true);
    expect(sim.queryLog.some((q) => q.includes('from (select 1 from'))).toBe(false);

    // Subsequent steady-state creates: ONLY 1 INSERT RTT each!
    sim.clearLog();
    for (let i = 0; i < 10; i++) {
      await store.create(makeTxRecord(`steady-${i}`, 100_001 + i, 'bucket-ok'));
    }
    expect(sim.queryLog).toHaveLength(10);
    expect(sim.queryLog.every((q) => q.toLowerCase().startsWith('insert into'))).toBe(true);
  });

  it('at-cap single-IP flood (100,064 rows) evicts 64 flood rows in ONE index-friendly batch and protects legitimate users', async () => {
    const sim = createSimPostgres();
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const seeded: SimTxRow[] = [
      {
        id: 'alice-row',
        applicationId: 'app-1',
        stateHash: 'state-alice',
        browserBindingHash: 'bind-alice',
        providerId: 'oidc',
        payloadEnvelope: 'env',
        clientBucket: 'bucket-alice',
        schemaVersion: 1,
        createdAt: new Date(base),
        expiresAt: new Date(base + 600_000),
      },
      {
        id: 'legacy-null-row',
        applicationId: 'app-1',
        stateHash: 'state-legacy',
        browserBindingHash: 'bind-legacy',
        providerId: 'oidc',
        payloadEnvelope: 'env',
        clientBucket: null,
        schemaVersion: 1,
        createdAt: new Date(base + 1),
        expiresAt: new Date(base + 600_000),
      },
    ];
    for (let i = 0; i < 100_062; i++) {
      seeded.push({
        id: `flood-${i}`,
        applicationId: 'app-1',
        stateHash: `state-flood-${i}`,
        browserBindingHash: `bind-flood-${i}`,
        providerId: 'oidc',
        payloadEnvelope: 'env',
        clientBucket: 'bucket-attacker',
        schemaVersion: 1,
        createdAt: new Date(base + 10 + i),
        expiresAt: new Date(base + 600_000),
      });
    }
    sim.transactions = seeded;

    const store = createPostgresLoginTransactionStore(sim.db, {
      maxOutstandingTransactions: 100_000,
    });
    // Warm up client_bucket probe
    await store.consume({
      applicationId: 'app-1',
      stateHash: 'nonexistent',
      browserBindingHash: 'nonexistent',
      providerId: 'oidc',
      now: new Date(base + 100),
    });

    sim.clearLog();
    await store.create(makeTxRecord('legit-new', 200_000, 'bucket-bob'));

    // 4 RTTs: pg_class estimate -> expired delete -> single batched heaviest-bucket delete -> insert
    expect(sim.queryLog).toHaveLength(4);
    expect(sim.queryLog[2]).toContain('where client_bucket is not null');
    expect(sim.queryLog[2]).not.toContain('coalesce(client_bucket');
    // 100,064 - 64 evicted + 1 inserted = 100,001
    expect(sim.transactions).toHaveLength(100_001);
    // Legitimate user and legacy NULL row were NEVER touched
    expect(sim.transactions.some((r) => r.stateHash === 'state-alice')).toBe(true);
    expect(sim.transactions.some((r) => r.stateHash === 'state-legacy')).toBe(true);
    // Oldest 64 attacker rows were evicted
    expect(sim.transactions.some((r) => r.stateHash === 'state-flood-0')).toBe(false);
    expect(sim.transactions.some((r) => r.stateHash === 'state-flood-63')).toBe(false);
    expect(sim.transactions.some((r) => r.stateHash === 'state-flood-64')).toBe(true);
  });

  it('at-cap NULL client_bucket flood (100,064 rows) evicts 64 oldest rows in ONE batch', async () => {
    const sim = createSimPostgres();
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    sim.transactions = Array.from({ length: 100_064 }, (_, i) => ({
      id: `null-${i}`,
      applicationId: 'app-1',
      stateHash: `state-null-${i}`,
      browserBindingHash: `bind-null-${i}`,
      providerId: 'oidc',
      payloadEnvelope: 'env',
      clientBucket: null,
      schemaVersion: 1,
      createdAt: new Date(base + i),
      expiresAt: new Date(base + 600_000),
    }));

    const store = createPostgresLoginTransactionStore(sim.db, {
      maxOutstandingTransactions: 100_000,
    });
    await store.consume({
      applicationId: 'app-1',
      stateHash: 'none',
      browserBindingHash: 'none',
      providerId: 'oidc',
      now: new Date(base + 10),
    });

    sim.clearLog();
    await store.create(makeTxRecord('after-null-flood', 200_000, null));
    expect(sim.queryLog).toHaveLength(4);
    expect(sim.transactions).toHaveLength(100_001);
    expect(sim.transactions.some((r) => r.stateHash === 'state-null-0')).toBe(false);
    expect(sim.transactions.some((r) => r.stateHash === 'state-null-63')).toBe(false);
    expect(sim.transactions.some((r) => r.stateHash === 'state-null-64')).toBe(true);
  });

  it('resets headroom counter conservatively when DB connection drops mid-create', async () => {
    const sim = createSimPostgres();
    const store = createPostgresLoginTransactionStore(sim.db, {
      maxOutstandingTransactions: 100_000,
    });

    // Establish generous headroom budget
    await store.create(makeTxRecord('ok-1', 1, 'b-1'));
    sim.clearLog();
    await store.create(makeTxRecord('ok-2', 2, 'b-1'));
    // Headroom cached: only INSERT ran
    expect(sim.queryLog).toHaveLength(1);

    // Inject dropped connection during INSERT
    sim.failNext(/^insert into/i, new Error('ECONNRESET'));
    let txDropErr: unknown;
    try {
      await store.create(makeTxRecord('drop', 3, 'b-1'));
    } catch (error) {
      txDropErr = error;
    }
    expect(txDropErr).toBeInstanceOf(Error);
    expect(String((txDropErr as { cause?: Error }).cause?.message ?? txDropErr)).toMatch(
      /ECONNRESET/,
    );

    // Next create MUST re-probe pg_class (headroom was conservatively reset on error!)
    sim.clearLog();
    await store.create(makeTxRecord('after-drop', 4, 'b-1'));
    expect(sim.queryLog).toHaveLength(2);
    expect(sim.queryLog[0]).toContain('pg_catalog.pg_class');
    expect(sim.queryLog[1]?.toLowerCase()).toMatch(/^insert into/);
  });

  it('falls back cleanly to countUpTo when catalog estimate is unsupported (SQLSTATE 42883)', async () => {
    const sim = createSimPostgres({ catalogEstimateMode: 'unsupported' });
    const store = createPostgresLoginTransactionStore(sim.db, {
      maxOutstandingTransactions: 1_000,
    });

    await store.create(makeTxRecord('f1', 1, 'b-1'));
    expect(sim.queryLog.some((q) => q.includes('pg_catalog.pg_class'))).toBe(true);
    expect(sim.queryLog.some((q) => q.includes('from (select 1 from'))).toBe(true);

    // Next create uses headroom budget without retrying failed catalog function
    sim.clearLog();
    await store.create(makeTxRecord('f2', 2, 'b-1'));
    expect(sim.queryLog.some((q) => q.includes('pg_catalog.pg_class'))).toBe(false);
  });

  it('never mentions client_bucket when migration 0002 is absent and batches oldest eviction', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sim = createSimPostgres({ hasClientBucket: false });
    const store = createPostgresLoginTransactionStore(sim.db, { maxOutstandingTransactions: 3 });
    try {
      for (let i = 0; i < 6; i++) {
        await store.create(makeTxRecord(`legacy-${i}`, i * 10, 'b-1'));
      }
      expect(sim.transactions).toHaveLength(3);
      expect(sim.transactions.map((r) => r.stateHash).sort()).toEqual([
        'state-legacy-3',
        'state-legacy-4',
        'state-legacy-5',
      ]);
      // Only the attribute probe mentions client_bucket as a bound parameter, never in SQL text
      expect(sim.queryLog.filter((q) => q.includes('client_bucket'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('evictOldestForBinding deletes overflow in 1 SQL RTT and TransactionManager folds count+evict', async () => {
    const sim = createSimPostgres();
    const store = createPostgresLoginTransactionStore(sim.db, {
      maxOutstandingTransactions: 100_000,
    });
    const protection = await createStorageProtection(
      {
        activeKey: {
          id: 'k1',
          value: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
      },
      { applicationId: 'app-1', environment: 'development' },
    );
    const manager = createTransactionManager({
      config: {
        applicationId: 'app-1',
        transactions: { ttlMs: 600_000, maxOutstandingPerBrowser: 3 },
      } as never,
      store,
      protection,
    });

    const now = new Date('2026-01-01T00:00:00.000Z');
    // New binding: skips evictOldestForBinding completely
    await manager.createTransaction({
      providerId: 'oidc',
      returnTo: '/',
      providerParams: {},
      bindingRaw: 'fresh-browser',
      isNewBinding: true,
      now,
    });
    sim.clearLog();
    await manager.createTransaction({
      providerId: 'oidc',
      returnTo: '/',
      providerParams: {},
      bindingRaw: 'another-fresh-browser',
      isNewBinding: true,
      now: new Date(now.getTime() + 1000),
    });
    // Steady-state new browser login start: 1 single INSERT RTT!
    expect(sim.queryLog).toHaveLength(1);
    expect(sim.queryLog[0]?.toLowerCase()).toMatch(/^insert into/);

    // Returning browser hitting maxOutstandingPerBrowser=3: 2 RTTs (1 CTE evict + 1 INSERT)
    for (let i = 0; i < 4; i++) {
      await manager.createTransaction({
        providerId: 'oidc',
        returnTo: '/',
        providerParams: {},
        bindingRaw: 'returning-browser',
        now: new Date(now.getTime() + (i + 2) * 1000),
      });
    }
    sim.clearLog();
    await manager.createTransaction({
      providerId: 'oidc',
      returnTo: '/',
      providerParams: {},
      bindingRaw: 'returning-browser',
      now: new Date(now.getTime() + 10_000),
    });
    expect(sim.queryLog).toHaveLength(2);
    expect(sim.queryLog[0]).toContain('with overflow as');
    expect(sim.queryLog[1]?.toLowerCase()).toMatch(/^insert into/);
    const bindingHash = protection.hmac('binding-hmac', 'returning-browser');
    expect(sim.transactions.filter((r) => r.browserBindingHash === bindingHash)).toHaveLength(3);
  });
});
