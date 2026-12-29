import type { SQL } from 'drizzle-orm';
import { PgDialect, PgTransaction } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { drizzle } from 'drizzle-orm/postgres-js';
import { describe, expect, it, vi } from 'vitest';
import { createStorageProtection } from '../../crypto/protection.js';
import { createSessionManager } from '../../sessions/manager.js';
import { createTransactionManager } from '../../transactions/manager.js';
import { resultCount } from '../postgres/driver.js';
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
  catalogStats?: { liveTuples: number; reltuples: number } | null;
  trackCounts?: 'on' | 'off';
  advisoryLockUnsupported?: boolean;
  /** `FOR UPDATE SKIP LOCKED` fails with 42501, as for a role without the UPDATE privilege. */
  skipLockedDenied?: boolean;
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
  /** Login-transaction rows currently row-locked by some other, unfinished transaction. */
  const lockedTxIds = new Set<string>();
  let commits = 0;
  const queryLog: string[] = [];
  let failNextQuery: { match: RegExp; error: Error } | null = null;
  let pauseNextQuery: {
    match: RegExp;
    onEnter: () => void;
    gate: Promise<void>;
  } | null = null;
  const defaultIsolation = options.defaultIsolation ?? 'read committed';
  const hasClientBucket = options.hasClientBucket ?? true;
  const catalogEstimateMode = options.catalogEstimateMode ?? 'live';
  let catalogStats: { liveTuples: number; reltuples: number } | null = options.catalogStats ?? null;
  let trackCounts: 'on' | 'off' = options.trackCounts ?? 'on';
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

  function tryAcquireAdvisoryLock(key: string, heldLocks: Set<string>): boolean {
    if (heldLocks.has(key)) return true;
    if (activeAdvisoryLocks.has(key)) return false;
    let release!: () => void;
    const lockPromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    activeAdvisoryLocks.set(key, lockPromise);
    lockResolvers.set(key, release);
    heldLocks.add(key);
    totalLocksAcquired += 1;
    return true;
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
    mutatedSessions: boolean;
    mutatedTx: boolean;
    abortedError?: unknown;
  }) {
    function unsafe(query: string, params: unknown[] = []) {
      let arrayMode = false;
      const runInner = async () => {
        const normalized = query.replace(/\s+/g, ' ').trim();
        queryLog.push(normalized);
        options.onQuery?.(normalized, params);
        if (rttMs > 0) await sleep(rttMs);

        if (failNextQuery?.match.test(normalized)) {
          const err = failNextQuery.error;
          failNextQuery = null;
          throw err;
        }

        if (pauseNextQuery?.match.test(normalized)) {
          const pause = pauseNextQuery;
          pauseNextQuery = null;
          pause.onEnter();
          await pause.gate;
        }

        const lower = normalized.toLowerCase();

        // SET TRANSACTION ISOLATION LEVEL ...
        if (lower.startsWith('set transaction isolation level ')) {
          if (txState) {
            txState.isolation = lower.replace('set transaction isolation level ', '').trim();
          }
          return [];
        }

        // Non-blocking advisory lock (combined isolation + conditional try-lock OR standalone)
        if (lower.includes('pg_try_advisory_xact_lock')) {
          if (options.advisoryLockUnsupported) {
            throw Object.assign(new Error('function pg_try_advisory_xact_lock does not exist'), {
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
          const acquired =
            shouldLock && txState ? tryAcquireAdvisoryLock(lockKey, txState.heldLocks) : null;
          if (lower.includes('current_setting')) {
            return [{ isolation: iso, locked: acquired }];
          }
          return [{ locked: acquired ?? true }];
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
        if (lower.includes('with "inserted" as') && lower.includes('"auth_sessions"')) {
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
          if (txState) txState.mutatedSessions = true;
          return [...victimIds].map((id) => (arrayMode ? [id] : { id }));
        }

        // Standalone overflow delete on auth_sessions (Drizzle omits `OFFSET` when keep === 0)
        if (
          lower.startsWith('delete from "auth_sessions"') &&
          (lower.includes(' offset ') || lower.includes('order by'))
        ) {
          const appId = String(params[0]);
          const userLookup = String(params[1]);
          const keep = lower.includes(' offset ') ? Number(params[2]) : 0;
          const matching = sessions
            .filter((s) => s.applicationId === appId && s.userLookup === userLookup)
            .sort((a, b) => {
              const dt = b.createdAt.getTime() - a.createdAt.getTime();
              return dt !== 0 ? dt : b.id.localeCompare(a.id);
            });
          const victimIds = new Set(matching.slice(keep).map((s) => s.id));
          sessions = sessions.filter((s) => !victimIds.has(s.id));
          if (txState) txState.mutatedSessions = true;
          return [...victimIds].map((id) => (arrayMode ? [id] : { id }));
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
          if (txState) txState.mutatedSessions = true;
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
          if (lower.includes("current_setting('track_counts'") && trackCounts !== 'on') {
            return [{ estimate: null }];
          }
          const liveTuples = catalogStats ? catalogStats.liveTuples : transactions.length;
          const reltuples = catalogStats ? catalogStats.reltuples : transactions.length;
          if (lower.includes('pg_stat_get_live_tuples(c.oid), 0) <= 0') && liveTuples <= 0) {
            return [{ estimate: null }];
          }
          return [{ estimate: Math.max(liveTuples, Math.trunc(reltuples)) }];
        }

        // SAVEPOINT / RELEASE SAVEPOINT / ROLLBACK TO SAVEPOINT
        if (lower.startsWith('savepoint ')) {
          if (!txState) {
            throw Object.assign(new Error('SAVEPOINT can only be used in transaction blocks'), {
              code: '25P01',
            });
          }
          return [];
        }
        if (lower.startsWith('release savepoint ') || lower.startsWith('rollback to savepoint ')) {
          return [];
        }

        // Single-statement expired-first multi-bucket fair eviction with in-statement overflow_budget CTE
        if (
          lower.includes('with overflow_budget as') &&
          lower.includes('top_buckets as') &&
          lower.includes('"auth_login_transactions"')
        ) {
          const skipLocked = lower.includes('for update skip locked');
          if (skipLocked && options.skipLockedDenied) {
            throw Object.assign(new Error('permission denied for table'), { code: '42501' });
          }
          const maxBatch = Number(params[0]);
          const cap = Number(params[1]);
          const countLimit = Number(params[2]);
          const nowMs = new Date(String(params[3])).getTime();
          const cappedCount = Math.min(transactions.length, countLimit);
          const toEvict = Math.min(maxBatch, Math.max(0, cappedCount - cap + 1));
          if (toEvict <= 0) {
            return [{ count_before: cappedCount, evicted: 0 }];
          }

          // 1. Always evict expired rows first (expires_at <= now)
          const expiredCandidates = transactions
            .filter((row) => row.expiresAt.getTime() <= nowMs)
            .sort((a, b) => {
              const dt = a.expiresAt.getTime() - b.expiresAt.getTime();
              return dt !== 0 ? dt : a.id.localeCompare(b.id);
            });
          if (
            !skipLocked &&
            expiredCandidates.slice(0, toEvict).some((r) => lockedTxIds.has(r.id))
          ) {
            throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
          }
          const expiredVictims = (
            skipLocked ? expiredCandidates.filter((r) => !lockedTxIds.has(r.id)) : expiredCandidates
          ).slice(0, toEvict);
          const victimIds = new Set(expiredVictims.map((v) => v.id));
          const liveBudget = Math.max(0, toEvict - expiredVictims.length);

          if (liveBudget > 0) {
            const liveRows = transactions.filter((row) => row.expiresAt.getTime() > nowMs);
            const byBucket = new Map<string, SimTxRow[]>();
            for (const row of liveRows) {
              if (row.clientBucket !== null) {
                const list = byBucket.get(row.clientBucket);
                if (list) list.push(row);
                else byBucket.set(row.clientBucket, [row]);
              }
            }
            const topBuckets = [...byBucket.entries()]
              .filter(([, rows]) => rows.length > 1)
              .map(([bucket, rows]) => {
                const sorted = [...rows].sort((a, b) => {
                  const dt = a.createdAt.getTime() - b.createdAt.getTime();
                  return dt !== 0 ? dt : a.id.localeCompare(b.id);
                });
                return {
                  bucket,
                  rows: sorted,
                  minCreatedAt: sorted[0]?.createdAt.getTime() ?? Number.POSITIVE_INFINITY,
                };
              })
              .sort((a, b) => {
                if (b.rows.length !== a.rows.length) return b.rows.length - a.rows.length;
                if (a.minCreatedAt !== b.minCreatedAt) return a.minCreatedAt - b.minCreatedAt;
                return a.bucket.localeCompare(b.bucket);
              })
              .slice(0, liveBudget);

            const ranked: Array<{ row: SimTxRow; remainingDepth: number }> = [];
            for (const b of topBuckets) {
              const take = Math.min(liveBudget, b.rows.length - 1);
              for (let i = 0; i < take; i++) {
                const row = b.rows[i];
                if (row) {
                  ranked.push({ row, remainingDepth: b.rows.length - i });
                }
              }
            }
            ranked.sort((a, b) => {
              if (b.remainingDepth !== a.remainingDepth) {
                return b.remainingDepth - a.remainingDepth;
              }
              const dt = a.row.createdAt.getTime() - b.row.createdAt.getTime();
              return dt !== 0 ? dt : a.row.id.localeCompare(b.row.id);
            });

            const bucketVictims = ranked.slice(0, liveBudget).map((r) => r.row);
            for (const v of bucketVictims) victimIds.add(v.id);

            if (bucketVictims.length < liveBudget) {
              const fallbackVictims = liveRows
                .filter((r) => !victimIds.has(r.id))
                .sort((a, b) => {
                  const dt = a.createdAt.getTime() - b.createdAt.getTime();
                  return dt !== 0 ? dt : a.id.localeCompare(b.id);
                })
                .slice(0, liveBudget - bucketVictims.length);
              for (const v of fallbackVictims) victimIds.add(v.id);
            }
          }

          transactions = transactions.filter((row) => !victimIds.has(row.id));
          if (txState) txState.mutatedTx = true;
          return [{ count_before: cappedCount, evicted: victimIds.size }];
        }

        // Single-statement expired-first oldest eviction (pre-0002) with in-statement overflow_budget CTE
        if (
          lower.includes('with overflow_budget as') &&
          lower.includes('live_victims as') &&
          lower.includes('"auth_login_transactions"')
        ) {
          const skipLocked = lower.includes('for update skip locked');
          if (skipLocked && options.skipLockedDenied) {
            throw Object.assign(new Error('permission denied for table'), { code: '42501' });
          }
          const maxBatch = Number(params[0]);
          const cap = Number(params[1]);
          const countLimit = Number(params[2]);
          const nowMs = new Date(String(params[3])).getTime();
          const cappedCount = Math.min(transactions.length, countLimit);
          const toEvict = Math.min(maxBatch, Math.max(0, cappedCount - cap + 1));
          if (toEvict <= 0) {
            return [{ count_before: cappedCount, evicted: 0 }];
          }
          const expiredCandidates = transactions
            .filter((row) => row.expiresAt.getTime() <= nowMs)
            .sort((a, b) => {
              const dt = a.expiresAt.getTime() - b.expiresAt.getTime();
              return dt !== 0 ? dt : a.id.localeCompare(b.id);
            });
          if (
            !skipLocked &&
            expiredCandidates.slice(0, toEvict).some((r) => lockedTxIds.has(r.id))
          ) {
            throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
          }
          const expiredVictims = (
            skipLocked ? expiredCandidates.filter((r) => !lockedTxIds.has(r.id)) : expiredCandidates
          ).slice(0, toEvict);
          const victimIds = new Set(expiredVictims.map((v) => v.id));
          const liveBudget = Math.max(0, toEvict - expiredVictims.length);
          if (liveBudget > 0) {
            const liveVictims = transactions
              .filter((row) => row.expiresAt.getTime() > nowMs)
              .sort((a, b) => {
                const dt = a.createdAt.getTime() - b.createdAt.getTime();
                return dt !== 0 ? dt : a.id.localeCompare(b.id);
              })
              .slice(0, liveBudget);
            for (const v of liveVictims) victimIds.add(v.id);
          }
          transactions = transactions.filter((row) => !victimIds.has(row.id));
          if (txState) txState.mutatedTx = true;
          return [{ count_before: cappedCount, evicted: victimIds.size }];
        }

        // countUpTo on auth_login_transactions
        if (lower.includes('from (select 1 from "auth_login_transactions"')) {
          const lim = Number(params[0]);
          return [{ count: Math.min(transactions.length, lim) }];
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

        // delete expired, evictOldestForBinding, or consume on auth_login_transactions
        if (lower.startsWith('delete from "auth_login_transactions"')) {
          if (lower.includes('browser_binding_hash" =') && lower.includes('order by')) {
            const appId = String(params[0]);
            const bindingHash = String(params[1]);
            const keep = lower.includes(' offset ') ? Number(params[2]) : 0;
            const matching = transactions
              .filter((r) => r.applicationId === appId && r.browserBindingHash === bindingHash)
              .sort((a, b) => {
                const dt = b.createdAt.getTime() - a.createdAt.getTime();
                return dt !== 0 ? dt : b.id.localeCompare(a.id);
              });
            const victims = matching.slice(keep);
            const victimIds = new Set(victims.map((r) => r.id));
            transactions = transactions.filter((r) => !victimIds.has(r.id));
            return arrayMode ? victims.map((r) => [r.id]) : victims.map((r) => ({ id: r.id }));
          }
          if (lower.includes('expires_at" <=')) {
            const now = new Date(String(params[0])).getTime();
            const lim = Number(params[1] ?? 1000);
            const skipLocked = lower.includes('for update skip locked');
            if (skipLocked && options.skipLockedDenied) {
              throw Object.assign(new Error('permission denied for table'), { code: '42501' });
            }
            const candidates = transactions.filter((r) => r.expiresAt.getTime() <= now);
            // Rows another transaction is deleting: skipped, or (without SKIP LOCKED) a deadlock.
            if (!skipLocked && candidates.slice(0, lim).some((r) => lockedTxIds.has(r.id))) {
              throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
            }
            const expired = candidates.filter((r) => !lockedTxIds.has(r.id)).slice(0, lim);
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

      const run = async () => {
        try {
          return await runInner();
        } catch (err) {
          // Model postgres.js 3.4.8 transaction error retention: any rejected query
          // inside a transaction scope poisons that scope unless isolated by a driver
          // savepoint (`tx.transaction(...)` / `client.savepoint(...)`).
          if (txState && txState.abortedError === undefined) {
            txState.abortedError = err;
          }
          throw err;
        }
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
        const state: {
          isolation: string;
          heldLocks: Set<string>;
          sessionsSnapshot: SimSessionRow[];
          txSnapshot: SimTxRow[];
          mutatedSessions: boolean;
          mutatedTx: boolean;
          abortedError?: unknown;
        } = {
          isolation: defaultIsolation,
          heldLocks: new Set<string>(),
          sessionsSnapshot: sessions.map((s) => ({ ...s })),
          txSnapshot: transactions.map((r) => ({ ...r })),
          mutatedSessions: false,
          mutatedTx: false,
        };
        try {
          const result = await fn(makeClient(state));
          if (state.abortedError !== undefined) {
            throw state.abortedError;
          }
          queryLog.push('COMMIT');
          commits += 1;
          if (rttMs > 0) await sleep(rttMs);
          releaseAdvisoryLocks(state.heldLocks);
          return result;
        } catch (error) {
          // Only restore tables this transaction actually mutated (an aborted empty tx
          // must never clobber committed writes from concurrent transactions).
          if (activeAdvisoryLocks.size <= state.heldLocks.size) {
            if (state.mutatedSessions) sessions = state.sessionsSnapshot;
            if (state.mutatedTx) transactions = state.txSnapshot;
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
        const spState = {
          isolation: txState?.isolation ?? defaultIsolation,
          heldLocks: txState?.heldLocks ?? new Set<string>(),
          sessionsSnapshot: sessions.map((s) => ({ ...s })),
          txSnapshot: transactions.map((r) => ({ ...r })),
          mutatedSessions: false,
          mutatedTx: false,
          abortedError: undefined as unknown,
        };
        try {
          const res = await fn(makeClient(spState));
          if (spState.abortedError !== undefined) {
            throw spState.abortedError;
          }
          if (txState) {
            txState.mutatedSessions ||= spState.mutatedSessions;
            txState.mutatedTx ||= spState.mutatedTx;
          }
          queryLog.push('RELEASE SAVEPOINT');
          return res;
        } catch (err) {
          if (spState.mutatedSessions) sessions = spState.sessionsSnapshot;
          if (spState.mutatedTx) transactions = spState.txSnapshot;
          queryLog.push('ROLLBACK TO SAVEPOINT');
          throw err;
        }
      },
    };
  }

  const db = drizzle(makeClient() as never) as unknown as PostgresJsDatabase;

  return {
    db,
    lockedTxIds,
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
    pauseNext(match: RegExp) {
      let onEnter!: () => void;
      const entered = new Promise<void>((resolve) => {
        onEnter = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      pauseNextQuery = { match, onEnter, gate };
      return { entered, release };
    },
    setCatalogStats(stats: { liveTuples: number; reltuples: number } | null) {
      catalogStats = stats;
    },
    setTrackCounts(mode: 'on' | 'off') {
      trackCounts = mode;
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

type ExecuteHook = (sqlText: string, run: () => Promise<unknown>) => Promise<unknown>;

const dialect = new PgDialect();

/** Routes `execute` (also inside transactions) through `hook`, to reshape its results. */
function withExecuteHook<T extends object>(target: T, hook: ExecuteHook): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver) as unknown;
      if (typeof value !== 'function') return value;
      if (prop === 'execute') {
        return (query: SQL) =>
          hook(dialect.sqlToQuery(query).sql, () => value.call(obj, query) as Promise<unknown>);
      }
      if (prop === 'transaction') {
        return (fn: (tx: unknown) => Promise<unknown>, config?: unknown) =>
          value.call(obj, (tx: object) => fn(withExecuteHook(tx, hook)), config);
      }
      return value.bind(obj);
    },
  });
}

/** A driver whose `execute()` result exposes no rows at all. */
const opaqueExecute: ExecuteHook = async (_sqlText, run) => {
  await run();
  return { command: 'SELECT' };
};

const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z');

/** Login-transaction rows seeded directly; `expiresAtMs` is relative to `BASE_MS`. */
function seedTxRows(
  prefix: string,
  count: number,
  opts: { bucket?: string | null; createdAtMs?: number; expiresAtMs?: number } = {},
): SimTxRow[] {
  return Array.from({ length: count }, (_, i) => ({
    ...makeTxRecord(`${prefix}-${i}`, (opts.createdAtMs ?? 0) + i, null, opts.expiresAtMs),
    id: `${prefix}-${String(i).padStart(6, '0')}`,
    clientBucket: opts.bucket ?? null,
  }));
}

describe('postgres session store optimizations', () => {
  it('createWithSessionCap runs in 4 RTTs on default READ COMMITTED without SET TRANSACTION or a separate ID fetch', async () => {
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
    expect(sim.queryLog[2]).toContain('with "inserted" as');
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
    expect(sim.queryLog[3]).toContain('with "inserted" as');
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
      expect(sim.queryLog[0]).toContain('with "inserted" as');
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
    sim.failNext(
      /with "inserted" as/i,
      new Error('ECONNRESET: connection terminated unexpectedly'),
    );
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

  it('retries with explicit READ COMMITTED and enforces cap when opaque driver hides isolation on REPEATABLE READ DB', async () => {
    const sim = createSimPostgres({ defaultIsolation: 'repeatable read', rttMs: 1 });
    const store = createPostgresSessionStore(withExecuteHook(sim.db, opaqueExecute));

    // First call receives unreadable isolation ({ command: 'SELECT' }) while DB default is REPEATABLE READ:
    // must NOT silently skip the lock — must roll back and retry with explicit READ COMMITTED.
    await store.createWithSessionCap?.(makeSessionRecord('app-opaque-rr', 'u-1', 1), 3);
    expect(sim.stats().rollbacks).toBe(1);
    expect(sim.stats().commits).toBe(1);
    expect(sim.stats().totalLocksAcquired).toBe(1);
    expect(
      sim.queryLog.some((q) =>
        q.toLowerCase().includes('set transaction isolation level read committed'),
      ),
    ).toBe(true);

    // Subsequent concurrent logins go straight to explicit READ COMMITTED + direct advisory lock and hold cap=3
    sim.clearLog();
    const evictions = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        store.createWithSessionCap?.(makeSessionRecord('app-opaque-rr', 'u-1', i + 2), 3),
      ),
    );
    expect(sim.sessions).toHaveLength(3);
    // 25 sessions created, 3 left: every eviction is reported although `execute` is opaque.
    expect(evictions.reduce<number>((sum, n) => sum + (n ?? 0), 0)).toBe(22);
    expect(sim.stats().activeLocks).toBe(0);
    expect(sim.stats().totalLocksAcquired).toBe(25);
    expect(sim.stats().totalLocksReleased).toBe(25);
    expect(sim.queryLog.some((q) => q.includes('current_setting'))).toBe(false);
  });

  it('opaque drivers report exact eviction counts and fire onSessionEvicted', async () => {
    const sim = createSimPostgres();
    const store = createPostgresSessionStore(withExecuteHook(sim.db, opaqueExecute));

    // keep >= 1 (insert + evict in one statement), keep = 0, and evictOldestForUser.
    for (let i = 0; i < 5; i++) {
      await store.createWithSessionCap?.(makeSessionRecord('app-op', 'u-1', i), 5);
    }
    expect(await store.createWithSessionCap?.(makeSessionRecord('app-op', 'u-1', 5), 2)).toBe(4);
    expect(sim.sessions.map((s) => s.sessionIdHash).sort()).toEqual(['hash-4', 'hash-5']);
    expect(
      await store.evictOldestForUser({ applicationId: 'app-op', userLookup: 'u-1', keep: 1 }),
    ).toBe(1);
    expect(
      await store.evictOldestForUser({ applicationId: 'app-op', userLookup: 'u-1', keep: 1 }),
    ).toBe(0);
    expect(await store.createWithSessionCap?.(makeSessionRecord('app-op', 'u-1', 6), 0)).toBe(2);
    expect(sim.sessions).toHaveLength(0);

    const onSessionEvicted = vi.fn();
    const protection = await createStorageProtection(
      { activeKey: { id: 'k1', value: '0123456789abcdef'.repeat(4) } },
      { applicationId: 'app-op', environment: 'development' },
    );
    const manager = createSessionManager({
      config: {
        applicationId: 'app-op',
        environment: 'development',
        applicationBaseUrl: new URL('http://localhost:3000'),
        session: { ttlMs: 3_600_000, maxSessionsPerUser: 2, cookieName: 'sid' },
      } as never,
      store,
      protection,
      onSessionEvicted,
    });
    for (let i = 0; i < 5; i++) {
      await manager.createSession({
        userId: 'user-1',
        providerId: 'oidc',
        issuer: 'https://idp.example.com',
        subject: 'sub-1',
        now: new Date(BASE_MS + i * 1_000),
      });
    }
    expect(sim.sessions).toHaveLength(2);
    expect(onSessionEvicted.mock.calls).toEqual([[1], [1], [1]]);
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

  it('establishes exact baseline before granting headroom and uses catalog estimate as one-way upper bound', async () => {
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

    // Call 1: MUST establish exact baseline via countUpTo (NEVER trusts pg_class before baseline!)
    await store.create(makeTxRecord('warm', 100_000, 'bucket-ok'));
    expect(sim.queryLog.some((q) => q.includes('from (select 1 from'))).toBe(true);
    expect(sim.queryLog.some((q) => q.includes('pg_catalog.pg_class'))).toBe(false);

    // Subsequent steady-state creates (within 64-insert sub-window): ONLY 1 INSERT RTT each!
    sim.clearLog();
    for (let i = 0; i < 63; i++) {
      await store.create(makeTxRecord(`steady-${i}`, 100_001 + i, 'bucket-ok'));
    }
    expect(sim.queryLog).toHaveLength(63);
    expect(sim.queryLog.every((q) => q.toLowerCase().startsWith('insert into'))).toBe(true);

    // Create #65 triggers an O(1) one-way catalog upper-bound probe (still no table scan when below cap)
    sim.clearLog();
    await store.create(makeTxRecord('probe-ok', 100_200, 'bucket-ok'));
    expect(sim.queryLog.some((q) => q.includes('pg_catalog.pg_class'))).toBe(true);
    expect(sim.queryLog.some((q) => q.includes('from (select 1 from'))).toBe(false);

    // Simulate another pod driving catalog stats to the cap: next probe triggers an EARLIER exact recount
    sim.setCatalogStats({ liveTuples: 100_000, reltuples: 100_000 });
    for (let i = 0; i < 63; i++) {
      await store.create(makeTxRecord(`steady-2-${i}`, 100_300 + i, 'bucket-ok'));
    }
    sim.clearLog();
    await store.create(makeTxRecord('trigger-recount', 100_500, 'bucket-ok'));
    expect(sim.queryLog.some((q) => q.includes('pg_catalog.pg_class'))).toBe(true);
    expect(sim.queryLog.some((q) => q.includes('from (select 1 from'))).toBe(true);
  });

  it('at-cap single-IP flood (101,500 rows) evicts 1,000 flood rows in ONE index-friendly batch and protects legitimate users', async () => {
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
    for (let i = 0; i < 101_498; i++) {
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

    // exact countUpTo -> expired drain -> non-blocking locked single batched fair delete (BEGIN, try-lock, CTE, COMMIT) -> insert
    expect(sim.queryLog).toHaveLength(7);
    expect(sim.queryLog[0]).toContain('from (select 1 from');
    expect(sim.queryLog[3]).toContain('pg_try_advisory_xact_lock');
    expect(sim.queryLog[4]).toContain('with overflow_budget as');
    expect(sim.queryLog[4]).toContain('where client_bucket is not null');
    expect(sim.queryLog[4]).not.toContain('coalesce(client_bucket');
    expect(sim.stats().activeLocks).toBe(0);
    // 101,500 - 1,000 evicted + 1 inserted = 100,501
    expect(sim.transactions).toHaveLength(100_501);
    // Legitimate user and legacy NULL row were NEVER touched
    expect(sim.transactions.some((r) => r.stateHash === 'state-alice')).toBe(true);
    expect(sim.transactions.some((r) => r.stateHash === 'state-legacy')).toBe(true);
    // Oldest 1,000 attacker rows were evicted
    expect(sim.transactions.some((r) => r.stateHash === 'state-flood-0')).toBe(false);
    expect(sim.transactions.some((r) => r.stateHash === 'state-flood-999')).toBe(false);
    expect(sim.transactions.some((r) => r.stateHash === 'state-flood-1000')).toBe(true);
  });

  it('at-cap NULL client_bucket flood (101,500 rows) evicts 1,000 oldest rows in ONE batch', async () => {
    const sim = createSimPostgres();
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    sim.transactions = Array.from({ length: 101_500 }, (_, i) => ({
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
    expect(sim.queryLog).toHaveLength(7);
    expect(sim.queryLog[3]).toContain('pg_try_advisory_xact_lock');
    expect(sim.queryLog[4]).toContain('with overflow_budget as');
    expect(sim.stats().activeLocks).toBe(0);
    expect(sim.transactions).toHaveLength(100_501);
    expect(sim.transactions.some((r) => r.stateHash === 'state-null-0')).toBe(false);
    expect(sim.transactions.some((r) => r.stateHash === 'state-null-999')).toBe(false);
    expect(sim.transactions.some((r) => r.stateHash === 'state-null-1000')).toBe(true);
  });

  it('stale-high catalog estimate after 60s sweep (2k live rows, cap 100k) never evicts live rows across 30 creates', async () => {
    const sim = createSimPostgres({
      catalogStats: { liveTuples: 100_500, reltuples: 100_500 },
    });
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    sim.transactions = Array.from({ length: 2_000 }, (_, i) => ({
      id: `live-${i}`,
      applicationId: 'app-1',
      stateHash: `state-live-${i}`,
      browserBindingHash: `bind-live-${i}`,
      providerId: 'oidc',
      payloadEnvelope: 'env',
      clientBucket: `bucket-${i % 20}`,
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
    for (let i = 0; i < 30; i++) {
      await store.create(makeTxRecord(`fresh-${i}`, 10_000 + i, `bucket-fresh-${i}`));
    }

    // Zero live rows evicted: all 2,000 original rows + 30 newly created rows remain.
    expect(sim.transactions).toHaveLength(2_030);
    expect(sim.transactions.some((r) => r.stateHash === 'state-live-0')).toBe(true);
    expect(sim.transactions.some((r) => r.stateHash === 'state-live-1999')).toBe(true);
    expect(sim.queryLog.some((q) => q.includes('top_buckets as'))).toBe(false);
    // Exact baseline count ran ONCE on the first create, then headroom budget served the next 29 creates in 1 INSERT each.
    expect(sim.queryLog.filter((q) => q.includes('from (select 1 from'))).toHaveLength(1);
    expect(sim.queryLog.filter((q) => q.includes('pg_catalog.pg_class'))).toHaveLength(0);
  });

  it('stale-high catalog estimate after deleteExpiredBatch deletes expired rows causes 0 live evictions', async () => {
    const sim = createSimPostgres({
      catalogStats: { liveTuples: 100_500, reltuples: 100_500 },
    });
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const seeded: SimTxRow[] = [];
    for (let i = 0; i < 400; i++) {
      seeded.push({
        id: `exp-${i}`,
        applicationId: 'app-1',
        stateHash: `state-exp-${i}`,
        browserBindingHash: `bind-exp-${i}`,
        providerId: 'oidc',
        payloadEnvelope: 'env',
        clientBucket: 'bucket-exp',
        schemaVersion: 1,
        createdAt: new Date(base + i),
        expiresAt: new Date(base + 500), // expired before createdAt=10_000
      });
    }
    for (let i = 0; i < 99_700; i++) {
      seeded.push({
        id: `live-${i}`,
        applicationId: 'app-1',
        stateHash: `state-live-${i}`,
        browserBindingHash: `bind-live-${i}`,
        providerId: 'oidc',
        payloadEnvelope: 'env',
        clientBucket: 'bucket-live',
        schemaVersion: 1,
        createdAt: new Date(base + 1_000 + i),
        expiresAt: new Date(base + 600_000),
      });
    }
    sim.transactions = seeded;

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
    for (let i = 0; i < 10; i++) {
      await store.create(makeTxRecord(`after-exp-${i}`, 10_000 + i, 'bucket-new'));
    }

    // All 400 expired rows removed, all 99,700 live rows untouched + 10 new rows = 99,710.
    expect(sim.transactions).toHaveLength(99_710);
    expect(sim.transactions.some((r) => r.stateHash === 'state-live-0')).toBe(true);
    expect(sim.queryLog.some((q) => q.includes('top_buckets as'))).toBe(false);
  });

  it('stale-high catalog estimate with 63 rows over cap evicts exact overflow, never repeated full batches', async () => {
    const sim = createSimPostgres({
      catalogStats: { liveTuples: 100_500, reltuples: 100_500 },
    });
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    sim.transactions = Array.from({ length: 100_063 }, (_, i) => ({
      id: `row-${i}`,
      applicationId: 'app-1',
      stateHash: `state-row-${i}`,
      browserBindingHash: `bind-row-${i}`,
      providerId: 'oidc',
      payloadEnvelope: 'env',
      clientBucket: 'bucket-heavy',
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

    // Create #1: 100,063 rows (63 over cap) -> exact overflow is 64 -> leaves 100,000 rows
    await store.create(makeTxRecord('c1', 200_001, 'bucket-new'));
    expect(sim.transactions).toHaveLength(100_000);

    // Create #2 (catalog STILL stale at 100,500!): exact count is 100,000 -> evicts ONLY 1 row, NOT a full batch!
    await store.create(makeTxRecord('c2', 200_002, 'bucket-new-2'));
    expect(sim.transactions).toHaveLength(100_000);

    // Create #3 (catalog STILL stale at 100,500!): evicts ONLY 1 row!
    await store.create(makeTxRecord('c3', 200_003, 'bucket-new-3'));
    expect(sim.transactions).toHaveLength(100_000);
    // Rows 0..65 (64 + 1 + 1 = 66) evicted; row-66 is still intact!
    expect(sim.transactions.some((r) => r.stateHash === 'state-row-65')).toBe(false);
    expect(sim.transactions.some((r) => r.stateHash === 'state-row-66')).toBe(true);
  });

  it('enforces cap after pg_stat_reset() (live_tuples=1, reltuples=150000) and with track_counts=off (0/0 and 0/-1)', async () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const seedRows = (n: number): SimTxRow[] =>
      Array.from({ length: n }, (_, i) => ({
        id: `s-${i}`,
        applicationId: 'app-1',
        stateHash: `state-s-${i}`,
        browserBindingHash: `bind-s-${i}`,
        providerId: 'oidc',
        payloadEnvelope: 'env',
        clientBucket: 'bucket-heavy',
        schemaVersion: 1,
        createdAt: new Date(base + i),
        expiresAt: new Date(base + 600_000),
      }));

    // Case 1: pg_stat_reset() followed by 1 flushed insert -> live_tuples=1, reltuples=150000
    const simReset = createSimPostgres({
      catalogStats: { liveTuples: 1, reltuples: 150_000 },
    });
    simReset.transactions = seedRows(510);
    const storeReset = createPostgresLoginTransactionStore(simReset.db, {
      maxOutstandingTransactions: 500,
    });
    await storeReset.create(makeTxRecord('after-reset', 10_000, 'bucket-new'));
    expect(simReset.transactions).toHaveLength(500);

    // Case 2: track_counts=off -> live_tuples=0, reltuples=0 (estimate <= 0 -> falls back to exact countUpTo)
    const simOff = createSimPostgres({
      catalogStats: { liveTuples: 0, reltuples: 0 },
    });
    simOff.transactions = seedRows(510);
    const storeOff = createPostgresLoginTransactionStore(simOff.db, {
      maxOutstandingTransactions: 500,
    });
    await storeOff.create(makeTxRecord('track-off', 10_000, 'bucket-new'));
    expect(simOff.transactions).toHaveLength(500);

    // Case 3: unanalyzed table with track_counts=off -> live_tuples=0, reltuples=-1
    const simUnanalyzed = createSimPostgres({
      catalogStats: { liveTuples: 0, reltuples: -1 },
    });
    simUnanalyzed.transactions = seedRows(510);
    const storeUnanalyzed = createPostgresLoginTransactionStore(simUnanalyzed.db, {
      maxOutstandingTransactions: 500,
    });
    await storeUnanalyzed.create(makeTxRecord('unanalyzed', 10_000, 'bucket-new'));
    expect(simUnanalyzed.transactions).toHaveLength(500);
  });

  it('multiple store instances sharing the DB both enforce the cap and avoid false evictions', async () => {
    const sim = createSimPostgres();
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    sim.transactions = Array.from({ length: 495 }, (_, i) => ({
      id: `shared-${i}`,
      applicationId: 'app-1',
      stateHash: `state-shared-${i}`,
      browserBindingHash: `bind-shared-${i}`,
      providerId: 'oidc',
      payloadEnvelope: 'env',
      clientBucket: 'bucket-heavy',
      schemaVersion: 1,
      createdAt: new Date(base + i),
      expiresAt: new Date(base + 600_000),
    }));

    const storeA = createPostgresLoginTransactionStore(sim.db, {
      maxOutstandingTransactions: 500,
    });
    const storeB = createPostgresLoginTransactionStore(sim.db, {
      maxOutstandingTransactions: 500,
    });

    // Both stores insert concurrently up to and beyond cap=500
    for (let i = 0; i < 10; i++) {
      await storeA.create(makeTxRecord(`a-${i}`, 10_000 + i * 2, `bucket-a-${i}`));
      await storeB.create(makeTxRecord(`b-${i}`, 10_001 + i * 2, `bucket-b-${i}`));
    }
    expect(sim.transactions).toHaveLength(500);

    // Now simulate an external sweep dropping live rows to 50 while catalog stays stale at 520
    sim.transactions = sim.transactions.slice(0, 50);
    sim.setCatalogStats({ liveTuples: 520, reltuples: 520 });
    await storeA.create(makeTxRecord('a-after-sweep', 20_000, 'bucket-a'));
    await storeB.create(makeTxRecord('b-after-sweep', 20_001, 'bucket-b'));
    expect(sim.transactions).toHaveLength(52);
  });

  it('evicts fairly across multiple balanced buckets in ONE SQL statement (matching repeated single-row eviction)', async () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const makeRow = (id: string, ms: number, bucket: string | null): SimTxRow => ({
      id,
      applicationId: 'app-1',
      stateHash: `state-${id}`,
      browserBindingHash: `bind-${id}`,
      providerId: 'oidc',
      payloadEnvelope: 'env',
      clientBucket: bucket,
      schemaVersion: 1,
      createdAt: new Date(base + ms),
      expiresAt: new Date(base + 600_000),
    });

    // Scenario 1: Two buckets of 4 rows ([4, 4]) with cap=6 -> 3 evictions -> must leave [2, 3] (+ 1 new)
    const sim1 = createSimPostgres();
    sim1.transactions = [
      makeRow('a1', 1, 'bucket-a'),
      makeRow('a2', 2, 'bucket-a'),
      makeRow('a3', 3, 'bucket-a'),
      makeRow('a4', 4, 'bucket-a'),
      makeRow('b1', 5, 'bucket-b'),
      makeRow('b2', 6, 'bucket-b'),
      makeRow('b3', 7, 'bucket-b'),
      makeRow('b4', 8, 'bucket-b'),
    ];
    const store1 = createPostgresLoginTransactionStore(sim1.db, { maxOutstandingTransactions: 6 });
    await store1.consume({
      applicationId: 'app-1',
      stateHash: 'none',
      browserBindingHash: 'none',
      providerId: 'oidc',
      now: new Date(base + 1),
    });
    sim1.clearLog();
    await store1.create(makeTxRecord('c1', 9, 'bucket-c'));

    // Single eviction statement (not 2 or 3 GROUP BY passes!)
    expect(sim1.queryLog.filter((q) => q.includes('top_buckets as'))).toHaveLength(1);
    expect(sim1.transactions).toHaveLength(6);
    expect(sim1.transactions.filter((r) => r.clientBucket === 'bucket-a').map((r) => r.id)).toEqual(
      ['a3', 'a4'],
    );
    expect(sim1.transactions.filter((r) => r.clientBucket === 'bucket-b').map((r) => r.id)).toEqual(
      ['b2', 'b3', 'b4'],
    );

    // Scenario 2: Three buckets [5, 4, 2] with cap=8 -> 4 evictions -> must leave [2, 3, 2] (+ 1 new)
    const sim2 = createSimPostgres();
    sim2.transactions = [
      makeRow('a1', 1, 'bucket-a'),
      makeRow('a2', 2, 'bucket-a'),
      makeRow('a3', 3, 'bucket-a'),
      makeRow('a4', 4, 'bucket-a'),
      makeRow('a5', 5, 'bucket-a'),
      makeRow('b1', 10, 'bucket-b'),
      makeRow('b2', 11, 'bucket-b'),
      makeRow('b3', 12, 'bucket-b'),
      makeRow('b4', 13, 'bucket-b'),
      makeRow('c1', 20, 'bucket-c'),
      makeRow('c2', 21, 'bucket-c'),
    ];
    const store2 = createPostgresLoginTransactionStore(sim2.db, { maxOutstandingTransactions: 8 });
    await store2.consume({
      applicationId: 'app-1',
      stateHash: 'none',
      browserBindingHash: 'none',
      providerId: 'oidc',
      now: new Date(base + 1),
    });
    sim2.clearLog();
    await store2.create(makeTxRecord('d1', 30, 'bucket-d'));

    expect(sim2.queryLog.filter((q) => q.includes('top_buckets as'))).toHaveLength(1);
    expect(sim2.transactions).toHaveLength(8);
    expect(sim2.transactions.filter((r) => r.clientBucket === 'bucket-a').map((r) => r.id)).toEqual(
      ['a4', 'a5'],
    );
    expect(sim2.transactions.filter((r) => r.clientBucket === 'bucket-b').map((r) => r.id)).toEqual(
      ['b2', 'b3', 'b4'],
    );
    expect(sim2.transactions.filter((r) => r.clientBucket === 'bucket-c').map((r) => r.id)).toEqual(
      ['c1', 'c2'],
    );

    // Scenario 3: Mixed heavy bucket (2 rows) + singleton + NULL rows, 3 evictions in ONE statement
    const sim3 = createSimPostgres();
    sim3.transactions = [
      makeRow('b1', 1, 'bucket-single'),
      makeRow('n1', 2, null),
      makeRow('n2', 5, null),
      makeRow('a1', 10, 'bucket-a'),
      makeRow('a2', 20, 'bucket-a'),
    ];
    const store3 = createPostgresLoginTransactionStore(sim3.db, { maxOutstandingTransactions: 3 });
    await store3.consume({
      applicationId: 'app-1',
      stateHash: 'none',
      browserBindingHash: 'none',
      providerId: 'oidc',
      now: new Date(base + 1),
    });
    sim3.clearLog();
    await store3.create(makeTxRecord('new', 30, 'bucket-new'));

    expect(sim3.queryLog.filter((q) => q.includes('top_buckets as'))).toHaveLength(1);
    expect(sim3.transactions).toHaveLength(3);
    // Evicted: a1 (depth 2), then b1@1 and n1@2 (oldest depth-1). Survivors: n2, a2, new.
    expect(sim3.transactions.map((r) => r.stateHash).sort()).toEqual([
      'state-a2',
      'state-n2',
      'state-new',
    ]);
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

    // Next create MUST re-anchor via exact countUpTo (baseline & headroom were conservatively reset on error!)
    sim.clearLog();
    await store.create(makeTxRecord('after-drop', 4, 'b-1'));
    expect(sim.queryLog).toHaveLength(2);
    expect(sim.queryLog[0]).toContain('from (select 1 from');
    expect(sim.queryLog[1]?.toLowerCase()).toMatch(/^insert into/);
  });

  it('falls back cleanly to countUpTo when catalog estimate is unsupported (SQLSTATE 42883)', async () => {
    const sim = createSimPostgres({ catalogEstimateMode: 'unsupported' });
    const store = createPostgresLoginTransactionStore(sim.db, {
      maxOutstandingTransactions: 1_000,
    });

    // Create #1 establishes exact baseline (budget = floor(1000/8) = 125, catalog probe after 64 creates)
    await store.create(makeTxRecord('f0', 0, 'b-1'));
    expect(sim.queryLog.some((q) => q.includes('from (select 1 from'))).toBe(true);

    // Creates #2..#64 stay in headroom; create #65 attempts pg_class probe, hits SQLSTATE 42883,
    // disables catalog probing permanently, and re-anchors via exact countUpTo.
    for (let i = 1; i < 64; i++) {
      await store.create(makeTxRecord(`f-${i}`, i, 'b-1'));
    }
    sim.clearLog();
    await store.create(makeTxRecord('f-probe', 64, 'b-1'));
    expect(sim.queryLog.some((q) => q.includes('pg_catalog.pg_class'))).toBe(true);
    expect(sim.queryLog.some((q) => q.includes('from (select 1 from'))).toBe(true);

    // Subsequent creates (even across another 64+ creates) NEVER retry the unsupported catalog function
    sim.clearLog();
    for (let i = 65; i < 140; i++) {
      await store.create(makeTxRecord(`f-${i}`, i, 'b-1'));
    }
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
    expect(sim.queryLog[0]?.toLowerCase()).toMatch(
      /^delete from "auth_login_transactions".*returning "id"$/,
    );
    expect(sim.queryLog[1]?.toLowerCase()).toMatch(/^insert into/);
    const bindingHash = protection.hmac('binding-hmac', 'returning-browser');
    expect(sim.transactions.filter((r) => r.browserBindingHash === bindingHash)).toHaveLength(3);
  });

  it('enforces cap under stale-low frozen stats across multiple 2s TTLs and track_counts=off', async () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const cap = 300;
    const seedRows = (n: number): SimTxRow[] =>
      Array.from({ length: n }, (_, i) => ({
        id: `seed-${i}`,
        applicationId: 'app-1',
        stateHash: `state-seed-${i}`,
        browserBindingHash: `bind-seed-${i}`,
        providerId: 'oidc',
        payloadEnvelope: 'env',
        clientBucket: 'bucket-heavy',
        schemaVersion: 1,
        createdAt: new Date(base + i),
        expiresAt: new Date(base + 600_000),
      }));

    // Case 1: { liveTuples: 100, reltuples: 100 } frozen across 5+ headroom TTL windows (10+ seconds),
    // starting at 300 rows and inserting 400 more sequentially — must converge to 300 (never 700!).
    let fakeNow = base;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const simFrozen100 = createSimPostgres({
        catalogStats: { liveTuples: 100, reltuples: 100 },
      });
      simFrozen100.transactions = seedRows(300);
      const storeFrozen100 = createPostgresLoginTransactionStore(simFrozen100.db, {
        maxOutstandingTransactions: cap,
      });
      for (let i = 0; i < 400; i++) {
        // Advance wall clock by 2.5s every 10 creates (beyond HEADROOM_TTL_MS=2000ms)
        if (i > 0 && i % 10 === 0) fakeNow += 2_500;
        await storeFrozen100.create(makeTxRecord(`f100-${i}`, 10_000 + i, 'bucket-flood'));
      }
      expect(simFrozen100.transactions).toHaveLength(cap);

      // Case 2: { liveTuples: 1, reltuples: -1 } frozen across multiple 2s TTL windows (400 creates from empty)
      const simFrozenOne = createSimPostgres({
        catalogStats: { liveTuples: 1, reltuples: -1 },
      });
      const storeFrozenOne = createPostgresLoginTransactionStore(simFrozenOne.db, {
        maxOutstandingTransactions: cap,
      });
      for (let i = 0; i < 400; i++) {
        if (i > 0 && i % 10 === 0) fakeNow += 2_500;
        await storeFrozenOne.create(makeTxRecord(`f1-${i}`, 20_000 + i, 'bucket-flood'));
      }
      expect(simFrozenOne.transactions).toHaveLength(cap);

      // Case 3: { liveTuples: 0, reltuples: 100 } (e.g. post-pg_stat_reset with stale reltuples)
      // estimateRowCount() immediately returns null -> exact count runs on create #1!
      const simZeroLive = createSimPostgres({
        catalogStats: { liveTuples: 0, reltuples: 100 },
      });
      simZeroLive.transactions = seedRows(300);
      const storeZeroLive = createPostgresLoginTransactionStore(simZeroLive.db, {
        maxOutstandingTransactions: cap,
      });
      await storeZeroLive.create(makeTxRecord('z-0', 30_000, 'bucket-new'));
      expect(simZeroLive.transactions).toHaveLength(cap);
      expect(simZeroLive.queryLog.some((q) => q.includes('from (select 1 from'))).toBe(true);

      // Case 4: track_counts = 'off' with positive { liveTuples: 100, reltuples: 100 }
      // estimateRowCount() immediately returns null -> exact count runs on create #1!
      const simTrackOff = createSimPostgres({
        catalogStats: { liveTuples: 100, reltuples: 100 },
        trackCounts: 'off',
      });
      simTrackOff.transactions = seedRows(300);
      const storeTrackOff = createPostgresLoginTransactionStore(simTrackOff.db, {
        maxOutstandingTransactions: cap,
      });
      for (let i = 0; i < 50; i++) {
        if (i > 0 && i % 5 === 0) fakeNow += 2_500;
        await storeTrackOff.create(makeTxRecord(`toff-${i}`, 40_000 + i, 'bucket-flood'));
      }
      expect(simTrackOff.transactions).toHaveLength(cap);
      expect(simTrackOff.queryLog.some((q) => q.includes('from (select 1 from'))).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('concurrent batch eviction starting at 363 rows (cap 300) never double-deletes down to 237 rows', async () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const cap = 300;
    const makeSeed363 = (): SimTxRow[] =>
      Array.from({ length: 363 }, (_, i) => ({
        id: `row-${String(i).padStart(4, '0')}`,
        applicationId: 'app-1',
        stateHash: `state-row-${i}`,
        browserBindingHash: `bind-row-${i}`,
        providerId: 'oidc',
        payloadEnvelope: 'env',
        clientBucket: 'bucket-heavy',
        schemaVersion: 1,
        createdAt: new Date(base + i),
        expiresAt: new Date(base + 600_000),
      }));

    // 1. Standard PostgreSQL with advisory locks: two concurrent stores at 363 rows
    const sim = createSimPostgres({ rttMs: 1 });
    sim.transactions = makeSeed363();
    const store1 = createPostgresLoginTransactionStore(sim.db, {
      maxOutstandingTransactions: cap,
    });
    const store2 = createPostgresLoginTransactionStore(sim.db, {
      maxOutstandingTransactions: cap,
    });
    await Promise.all([
      store1.create(makeTxRecord('c1', 10_000, 'bucket-legit-1')),
      store2.create(makeTxRecord('c2', 10_001, 'bucket-legit-2')),
    ]);
    // Must land at 300 or 301 rows — NEVER 237!
    expect(sim.transactions.length).toBeGreaterThanOrEqual(299);
    expect(sim.transactions.length).toBeLessThanOrEqual(301);
    expect(sim.stats().activeLocks).toBe(0);
    expect(sim.stats().totalLocksAcquired).toBe(sim.stats().totalLocksReleased);

    // 2. High contention (8 concurrent stores at 363 rows): never drops below 299
    const sim8 = createSimPostgres({ rttMs: 1 });
    sim8.transactions = makeSeed363();
    const stores8 = Array.from({ length: 8 }, () =>
      createPostgresLoginTransactionStore(sim8.db, { maxOutstandingTransactions: cap }),
    );
    await Promise.all(
      stores8.map((s, idx) => s.create(makeTxRecord(`c8-${idx}`, 20_000 + idx, `bucket-u-${idx}`))),
    );
    expect(sim8.transactions.length).toBeGreaterThanOrEqual(299);
    expect(sim8.transactions.length).toBeLessThanOrEqual(cap + 8);
    expect(sim8.stats().activeLocks).toBe(0);

    // 3. Advisory locks unsupported (SQLSTATE 42883): in-statement overflow_budget STILL prevents 237!
    const simNoLock = createSimPostgres({ rttMs: 1, advisoryLockUnsupported: true });
    simNoLock.transactions = makeSeed363();
    const nl1 = createPostgresLoginTransactionStore(simNoLock.db, {
      maxOutstandingTransactions: cap,
    });
    const nl2 = createPostgresLoginTransactionStore(simNoLock.db, {
      maxOutstandingTransactions: cap,
    });
    await Promise.all([
      nl1.create(makeTxRecord('nl-1', 30_000, 'bucket-nl-1')),
      nl2.create(makeTxRecord('nl-2', 30_001, 'bucket-nl-2')),
    ]);
    expect(simNoLock.transactions.length).toBeGreaterThanOrEqual(299);
    expect(simNoLock.transactions.length).toBeLessThanOrEqual(301);

    // 4. Default REPEATABLE READ DB: auto-upgrades eviction tx to explicit READ COMMITTED + lock
    const simRR = createSimPostgres({ rttMs: 1, defaultIsolation: 'repeatable read' });
    simRR.transactions = makeSeed363();
    const rr1 = createPostgresLoginTransactionStore(simRR.db, {
      maxOutstandingTransactions: cap,
    });
    const rr2 = createPostgresLoginTransactionStore(simRR.db, {
      maxOutstandingTransactions: cap,
    });
    await Promise.all([
      rr1.create(makeTxRecord('rr-1', 40_000, 'bucket-rr-1')),
      rr2.create(makeTxRecord('rr-2', 40_001, 'bucket-rr-2')),
    ]);
    expect(simRR.transactions.length).toBeGreaterThanOrEqual(299);
    expect(simRR.transactions.length).toBeLessThanOrEqual(301);
    expect(
      simRR.queryLog.some((q) =>
        q.toLowerCase().includes('set transaction isolation level read committed'),
      ),
    ).toBe(true);
    expect(simRR.stats().activeLocks).toBe(0);

    // 5. Pre-0002 schema (no client_bucket column): oldest-first eviction also never double-deletes
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const simLegacy = createSimPostgres({ rttMs: 1, hasClientBucket: false });
      simLegacy.transactions = makeSeed363();
      const leg1 = createPostgresLoginTransactionStore(simLegacy.db, {
        maxOutstandingTransactions: cap,
      });
      const leg2 = createPostgresLoginTransactionStore(simLegacy.db, {
        maxOutstandingTransactions: cap,
      });
      await Promise.all([
        leg1.create(makeTxRecord('leg-1', 50_000, 'bucket-leg-1')),
        leg2.create(makeTxRecord('leg-2', 50_001, 'bucket-leg-2')),
      ]);
      expect(simLegacy.transactions.length).toBeGreaterThanOrEqual(299);
      expect(simLegacy.transactions.length).toBeLessThanOrEqual(301);
      expect(simLegacy.queryLog.filter((q) => q.includes('client_bucket'))).toEqual([]);
      expect(simLegacy.stats().activeLocks).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('stale-low frozen stats (100) NEVER bypass cap=300 on initial, multi-store, or fresh-store creates', async () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const cap = 300;
    const makeSeed300 = (): SimTxRow[] =>
      Array.from({ length: 300 }, (_, i) => ({
        id: `seed-${String(i).padStart(4, '0')}`,
        applicationId: 'app-1',
        stateHash: `state-seed-${i}`,
        browserBindingHash: `bind-seed-${i}`,
        providerId: 'oidc',
        payloadEnvelope: 'env',
        clientBucket: 'bucket-heavy',
        schemaVersion: 1,
        createdAt: new Date(base + i),
        expiresAt: new Date(base + 600_000),
      }));

    // Scenario 1: 1 store, 300 existing rows, frozen stats = 100, 75 creates -> cap enforced immediately (300, NOT 375!)
    const simSingle = createSimPostgres({
      catalogStats: { liveTuples: 100, reltuples: 100 },
    });
    simSingle.transactions = makeSeed300();
    const singleStore = createPostgresLoginTransactionStore(simSingle.db, {
      maxOutstandingTransactions: cap,
    });
    for (let i = 0; i < 75; i++) {
      await singleStore.create(makeTxRecord(`s1-${i}`, 10_000 + i, 'bucket-flood'));
    }
    expect(simSingle.transactions).toHaveLength(cap);
    expect(simSingle.queryLog.some((q) => q.includes('from (select 1 from'))).toBe(true);

    // Scenario 2: 8 stores, 300 existing rows, frozen stats = 100, 50 creates each across TTL windows -> 300 (NOT 700!)
    let fakeNow = base;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const simMulti = createSimPostgres({
        catalogStats: { liveTuples: 100, reltuples: 100 },
      });
      simMulti.transactions = makeSeed300();
      const stores8 = Array.from({ length: 8 }, () =>
        createPostgresLoginTransactionStore(simMulti.db, { maxOutstandingTransactions: cap }),
      );
      for (let round = 0; round < 50; round++) {
        if (round > 0 && round % 10 === 0) fakeNow += 2_500;
        for (let s = 0; s < stores8.length; s++) {
          const store = stores8[s];
          if (store) {
            await store.create(
              makeTxRecord(`m-${s}-${round}`, 20_000 + round * 10 + s, 'bucket-m'),
            );
          }
        }
      }
      expect(simMulti.transactions).toHaveLength(cap);
    } finally {
      nowSpy.mockRestore();
    }

    // Scenario 3: 400 fresh stores, 300 existing rows, frozen stats = 100, 1 create each -> 300 (NOT 700!)
    const simFresh = createSimPostgres({
      catalogStats: { liveTuples: 100, reltuples: 100 },
    });
    simFresh.transactions = makeSeed300();
    for (let i = 0; i < 400; i++) {
      const freshStore = createPostgresLoginTransactionStore(simFresh.db, {
        maxOutstandingTransactions: cap,
      });
      await freshStore.create(makeTxRecord(`fresh-${i}`, 30_000 + i, 'bucket-fresh'));
    }
    expect(simFresh.transactions).toHaveLength(cap);
  });

  it('concurrent creates at the cap do NOT queue/block behind an in-flight eviction and still converge to cap', async () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const cap = 300;
    const sim = createSimPostgres();
    sim.transactions = Array.from({ length: 300 }, (_, i) => ({
      id: `row-${String(i).padStart(4, '0')}`,
      applicationId: 'app-1',
      stateHash: `state-row-${i}`,
      browserBindingHash: `bind-row-${i}`,
      providerId: 'oidc',
      payloadEnvelope: 'env',
      clientBucket: 'bucket-heavy',
      schemaVersion: 1,
      createdAt: new Date(base + i),
      expiresAt: new Date(base + 600_000),
    }));

    const store1 = createPostgresLoginTransactionStore(sim.db, { maxOutstandingTransactions: cap });
    const otherStores = Array.from({ length: 5 }, () =>
      createPostgresLoginTransactionStore(sim.db, { maxOutstandingTransactions: cap }),
    );

    // Pause store1 mid-eviction AFTER it acquires pg_try_advisory_xact_lock
    const pause = sim.pauseNext(/with overflow_budget as/i);
    let store1Finished = false;
    const store1Promise = store1
      .create(makeTxRecord('holder', 10_000, 'bucket-holder'))
      .then(() => {
        store1Finished = true;
      });

    await pause.entered;
    expect(sim.stats().activeLocks).toBe(1);
    expect(store1Finished).toBe(false);

    // While store1 is STILL paused holding the eviction lock, 5 concurrent creates MUST complete
    // immediately without queueing or running heavy GROUP BY evictions!
    sim.clearLog();
    await Promise.all(
      otherStores.map((s, idx) =>
        s.create(makeTxRecord(`concurrent-${idx}`, 10_001 + idx, `bucket-c-${idx}`)),
      ),
    );
    // store1 is STILL paused holding the lock — proving the 5 concurrent creates did NOT block!
    expect(store1Finished).toBe(false);
    expect(sim.stats().activeLocks).toBe(1);
    expect(sim.queryLog.filter((q) => q.includes('pg_try_advisory_xact_lock'))).toHaveLength(5);
    expect(sim.queryLog.filter((q) => q.includes('top_buckets as'))).toHaveLength(0);

    // Now release store1's eviction and verify no over-eviction occurred
    pause.release();
    await store1Promise;
    expect(store1Finished).toBe(true);
    expect(sim.stats().activeLocks).toBe(0);
    expect(sim.transactions.length).toBeGreaterThanOrEqual(cap);

    // Next uncontested create evicts the brief concurrent overshoot in one batch and converges to cap!
    await store1.create(makeTxRecord('converge', 20_000, 'bucket-legit'));
    expect(sim.transactions).toHaveLength(cap);
  });

  it('batch eviction NEVER evicts live rows while expired rows remain (1,064 expired unbucketed + 299 live)', async () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const cap = 300;
    const seedExpiredAndLive = (expiredCount: number, liveCount: number): SimTxRow[] => {
      const rows: SimTxRow[] = [];
      for (let i = 0; i < expiredCount; i++) {
        rows.push({
          id: `exp-${String(i).padStart(5, '0')}`,
          applicationId: 'app-1',
          stateHash: `state-exp-${i}`,
          browserBindingHash: `bind-exp-${i}`,
          providerId: 'oidc',
          payloadEnvelope: 'env',
          clientBucket: null, // unbucketed expired rows
          schemaVersion: 1,
          createdAt: new Date(base + i),
          expiresAt: new Date(base + 5_000), // expired before create's createdAt=100_000
        });
      }
      for (let i = 0; i < liveCount; i++) {
        rows.push({
          id: `live-${String(i).padStart(5, '0')}`,
          applicationId: 'app-1',
          stateHash: `state-live-${i}`,
          browserBindingHash: `bind-live-${i}`,
          providerId: 'oidc',
          payloadEnvelope: 'env',
          clientBucket: 'bucket-live-single', // all 299 live rows in one bucket
          schemaVersion: 1,
          createdAt: new Date(base + 50_000 + i),
          expiresAt: new Date(base + 600_000), // live!
        });
      }
      return rows;
    };

    // Case 1 (exact Astra R3 scenario): cap 300, 1,064 expired unbucketed rows + 299 live rows in one bucket
    const sim = createSimPostgres();
    sim.transactions = seedExpiredAndLive(1_064, 299);
    const store = createPostgresLoginTransactionStore(sim.db, { maxOutstandingTransactions: cap });
    await store.create(makeTxRecord('new-live', 100_000, 'bucket-new'));

    const remainingExpired = sim.transactions.filter((r) => r.stateHash.startsWith('state-exp-'));
    const remainingLive = sim.transactions.filter((r) => r.stateHash.startsWith('state-live-'));
    expect(remainingExpired).toHaveLength(0);
    expect(remainingLive).toHaveLength(299); // ALL 299 live rows preserved (0 live rows evicted!)
    expect(sim.transactions).toHaveLength(cap);

    // Case 2 (extreme backlog beyond 10x1000 pre-sweep passes): 12,000 expired + 299 live
    // Even when evictFair runs, expired_victims consumes the full budget -> STILL 0 live rows evicted!
    const simHuge = createSimPostgres();
    simHuge.transactions = seedExpiredAndLive(12_000, 299);
    const storeHuge = createPostgresLoginTransactionStore(simHuge.db, {
      maxOutstandingTransactions: cap,
    });
    await storeHuge.create(makeTxRecord('new-live-huge', 100_000, 'bucket-new'));

    const remainingLiveHuge = simHuge.transactions.filter((r) =>
      r.stateHash.startsWith('state-live-'),
    );
    expect(remainingLiveHuge).toHaveLength(299); // ALL 299 live rows preserved!
    expect(simHuge.transactions.filter((r) => r.stateHash.startsWith('state-exp-')).length).toBe(
      12_000 - 10_000 - 1_000,
    );

    // Case 3 (pre-0002 schema without client_bucket): 12,000 expired + 299 live -> evictOldest ALSO preserves all 299 live rows!
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const simLegacyHuge = createSimPostgres({ hasClientBucket: false });
      simLegacyHuge.transactions = seedExpiredAndLive(12_000, 299);
      const storeLegacyHuge = createPostgresLoginTransactionStore(simLegacyHuge.db, {
        maxOutstandingTransactions: cap,
      });
      await storeLegacyHuge.create(makeTxRecord('new-live-legacy', 100_000, 'bucket-new'));
      const remainingLiveLegacy = simLegacyHuge.transactions.filter((r) =>
        r.stateHash.startsWith('state-live-'),
      );
      expect(remainingLiveLegacy).toHaveLength(299);
    } finally {
      warn.mockRestore();
    }
  });

  it('a sustained flood that piles up behind one eviction is cleared by the next create', async () => {
    const cap = 300;
    const sim = createSimPostgres();
    sim.transactions = seedTxRows('row', cap, { bucket: 'bucket-flood' });
    const makeStore = () =>
      createPostgresLoginTransactionStore(sim.db, { maxOutstandingTransactions: cap });
    const holder = makeStore();
    const flooders = Array.from({ length: 10 }, makeStore);

    for (let round = 0; round < 3; round++) {
      // 500 creates arrive while one eviction holds the lock: all insert without evicting.
      const pause = sim.pauseNext(/with overflow_budget as/i);
      const held = holder.create(makeTxRecord(`hold-${round}`, 10_000 + round, 'bucket-flood'));
      await pause.entered;
      await Promise.all(
        Array.from({ length: 500 }, (_, i) =>
          flooders[i % flooders.length]?.create(
            makeTxRecord(`flood-${round}-${i}`, 20_000 + round * 1_000 + i, 'bucket-flood'),
          ),
        ),
      );
      expect(sim.transactions).toHaveLength(cap + 500);
      pause.release();
      await held;
      // The holder's own pass already removes the whole overshoot; it never accumulates.
      expect(sim.transactions).toHaveLength(cap);
    }
  });

  it('expired-row deletes skip rows another transaction is deleting instead of deadlocking', async () => {
    const cap = 300;
    const sim = createSimPostgres();
    const expired = seedTxRows('exp', 1_500, { expiresAtMs: 5_000 });
    sim.transactions = [...expired, ...seedTxRows('live', 200, { createdAtMs: 6_000 })];
    for (const row of expired.slice(0, 50)) sim.lockedTxIds.add(row.id);

    // Cap enforcement: creates succeed, delete every unlocked expired row and no live row.
    const stores = Array.from({ length: 8 }, () =>
      createPostgresLoginTransactionStore(sim.db, { maxOutstandingTransactions: cap }),
    );
    await Promise.all(
      stores.map((store, i) => store.create(makeTxRecord(`new-${i}`, 100_000 + i, `b-${i}`))),
    );
    const count = (prefix: string) =>
      sim.transactions.filter((r) => r.stateHash.startsWith(`state-${prefix}-`)).length;
    expect(count('exp')).toBe(50);
    expect(count('live')).toBe(200);
    expect(count('new')).toBe(8);

    // Periodic sweep: same statement, returns only what it deleted itself.
    const store = createPostgresLoginTransactionStore(sim.db);
    await expect(store.deleteExpired(new Date(BASE_MS + 100_000))).resolves.toBe(0);
    sim.lockedTxIds.clear();
    await expect(store.deleteExpired(new Date(BASE_MS + 100_000))).resolves.toBe(50);

    const deletes = sim.queryLog.filter((q) =>
      q.toLowerCase().startsWith('delete from "auth_login_transactions"'),
    );
    expect(deletes.length).toBeGreaterThan(2);
    expect(deletes.every((q) => q.includes('for update skip locked'))).toBe(true);
  });

  it('falls back to plain expired-row deletes when the role may not take row locks (42501)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const sim = createSimPostgres({ skipLockedDenied: true });
      sim.transactions = seedTxRows('exp', 1_200, { expiresAtMs: 5_000 });
      const store = createPostgresLoginTransactionStore(sim.db);
      await expect(store.deleteExpired(new Date(BASE_MS + 10_000))).resolves.toBe(1_200);
      // One refused attempt, then the plain statement for good.
      expect(sim.queryLog.filter((q) => q.includes('for update skip locked'))).toHaveLength(1);
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringMatching(/SQLSTATE 42501.*Grant the application role UPDATE/),
      ]);

      // Other failures are not swallowed.
      sim.failNext(
        /^delete from "auth_login_transactions"/i,
        Object.assign(new Error('gone'), { code: '57P01' }),
      );
      await expect(store.deleteExpired(new Date(BASE_MS + 10_000))).rejects.toThrow();
    } finally {
      warn.mockRestore();
    }
  });

  it('an unreadable row count never grants headroom', async () => {
    const cap = 300;
    const isCount = (q: string) => q.includes('from (select 1 from');
    const unreadable: [string, ExecuteHook][] = [
      ['every execute result is opaque', opaqueExecute],
      [
        'every count is null',
        async (q, run) => {
          const rows = await run();
          if (!isCount(q)) return rows;
          return q.includes('overflow_budget')
            ? [{ count_before: null, evicted: null }]
            : [{ count: null }];
        },
      ],
      [
        'only the plain count is unreadable',
        async (q, run) => {
          const rows = await run();
          return isCount(q) && !q.includes('overflow_budget') ? {} : rows;
        },
      ],
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const [label, hook] of unreadable) {
        const sim = createSimPostgres();
        sim.transactions = seedTxRows('seed', cap, { bucket: 'bucket-heavy' });
        const store = createPostgresLoginTransactionStore(withExecuteHook(sim.db, hook), {
          maxOutstandingTransactions: cap,
        });
        for (let i = 0; i < 60; i++) {
          await store.create(makeTxRecord(`new-${i}`, 10_000 + i, 'bucket-flood'));
          expect(sim.transactions.length, label).toBe(cap);
        }
        // Every create counted again; none was skipped on the strength of an unknown count.
        const plainCounts = sim.queryLog.filter(
          (q) => isCount(q) && !q.includes('overflow_budget'),
        );
        expect(plainCounts.length, label).toBeGreaterThanOrEqual(60);
      }

      // Below the cap an unreadable count must not evict live rows either.
      const sim = createSimPostgres();
      sim.transactions = seedTxRows('seed', 100, { bucket: 'bucket-heavy' });
      const store = createPostgresLoginTransactionStore(withExecuteHook(sim.db, opaqueExecute), {
        maxOutstandingTransactions: cap,
      });
      for (let i = 0; i < 20; i++) {
        await store.create(makeTxRecord(`below-${i}`, 10_000 + i, 'bucket-new'));
      }
      expect(sim.transactions).toHaveLength(120);
    } finally {
      warn.mockRestore();
    }
  });

  it('overflow eviction skips locked expired rows at capacity instead of blocking (both fair and legacy paths)', async () => {
    const cap = 100;
    for (const hasClientBucket of [true, false]) {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const sim = createSimPostgres({ hasClientBucket });
        const lockedExpired = seedTxRows('locked-exp', cap, { expiresAtMs: 5_000 });
        sim.transactions = [...lockedExpired];
        for (const row of lockedExpired) sim.lockedTxIds.add(row.id);

        const store = createPostgresLoginTransactionStore(sim.db, {
          maxOutstandingTransactions: cap,
        });
        // Locked expired rows hold the table at capacity (100/100); create() must not
        // select those locked rows again in evictFair/evictOldest.
        await store.create(makeTxRecord('after-locked', 100_000, 'bucket-ok'));
        expect(sim.transactions).toHaveLength(cap + 1);
        const evictQueries = sim.queryLog.filter((q) => q.includes('with overflow_budget as'));
        expect(evictQueries.length).toBeGreaterThanOrEqual(1);
        expect(evictQueries.every((q) => q.includes('for update skip locked'))).toBe(true);
      } finally {
        warn.mockRestore();
      }
    }
  });

  it('falls back via nested savepoint transaction on 42501 inside caller transactions for both sweep and overflow eviction', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // Case 1: deleteExpired sweep inside caller transaction on a role without UPDATE
      const simSweep = createSimPostgres({ skipLockedDenied: true });
      simSweep.transactions = seedTxRows('exp', 50, { expiresAtMs: 5_000 });
      await simSweep.db.transaction(async (tx) => {
        expect(tx).toBeInstanceOf(PgTransaction);
        const store = createPostgresLoginTransactionStore(tx as unknown as PostgresJsDatabase);
        const deleted = await store.deleteExpired(new Date(BASE_MS + 10_000));
        expect(deleted).toBe(50);
        await store.create(makeTxRecord('after-sweep', 20_000, 'bucket-tx'));
      });
      expect(simSweep.transactions.map((r) => r.stateHash)).toEqual(['state-after-sweep']);
      expect(simSweep.queryLog.includes('SAVEPOINT')).toBe(true);
      expect(simSweep.queryLog.includes('ROLLBACK TO SAVEPOINT')).toBe(true);
      expect(simSweep.stats().rollbacks).toBe(0);
      expect(simSweep.stats().commits).toBe(1);

      // Case 2: overflow eviction hits 42501 directly inside caller transaction
      // (preliminary expired sweep succeeds with SKIP LOCKED; 42501 is injected on the
      // locking overflow_budget statement so the overflow fallback itself is exercised)
      const simOverflow = createSimPostgres();
      simOverflow.transactions = seedTxRows('live', 40, { bucket: 'bucket-heavy' });
      simOverflow.failNext(
        /with overflow_budget as[\s\S]*for update skip locked/i,
        Object.assign(new Error('permission denied for table'), { code: '42501' }),
      );
      await simOverflow.db.transaction(async (tx) => {
        expect(tx).toBeInstanceOf(PgTransaction);
        const store = createPostgresLoginTransactionStore(tx as unknown as PostgresJsDatabase, {
          maxOutstandingTransactions: 40,
        });
        await store.create(makeTxRecord('overflow-in-tx', 20_000, 'bucket-new'));
      });
      const overflowQueries = simOverflow.queryLog.filter((q) =>
        q.toLowerCase().includes('with overflow_budget as'),
      );
      expect(overflowQueries).toHaveLength(2);
      expect(overflowQueries[0]?.toLowerCase()).toContain('for update skip locked');
      expect(overflowQueries[1]?.toLowerCase()).not.toContain('for update skip locked');
      expect(simOverflow.transactions).toHaveLength(40);
      expect(simOverflow.transactions.some((r) => r.stateHash === 'state-overflow-in-tx')).toBe(
        true,
      );
      expect(simOverflow.queryLog.includes('SAVEPOINT')).toBe(true);
      expect(simOverflow.queryLog.includes('ROLLBACK TO SAVEPOINT')).toBe(true);
      expect(simOverflow.stats().rollbacks).toBe(0);
      expect(simOverflow.stats().commits).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('evictOldestForBinding reports exact evicted counts on opaque drivers (keep > 0 and keep = 0)', async () => {
    const sim = createSimPostgres();
    for (let i = 0; i < 5; i++) {
      sim.transactions.push({
        id: `b-${i}`,
        applicationId: 'app-1',
        stateHash: `state-b-${i}`,
        browserBindingHash: 'bind-opaque',
        providerId: 'oidc',
        payloadEnvelope: 'env',
        clientBucket: 'bucket-1',
        schemaVersion: 1,
        createdAt: new Date(BASE_MS + i * 1_000),
        expiresAt: new Date(BASE_MS + 600_000),
      });
    }
    const store = createPostgresLoginTransactionStore(withExecuteHook(sim.db, opaqueExecute));
    await expect(
      store.evictOldestForBinding({
        applicationId: 'app-1',
        browserBindingHash: 'bind-opaque',
        keep: 2,
      }),
    ).resolves.toBe(3);
    expect(sim.transactions).toHaveLength(2);

    await expect(
      store.evictOldestForBinding({
        applicationId: 'app-1',
        browserBindingHash: 'bind-opaque',
        keep: 0,
      }),
    ).resolves.toBe(2);
    expect(sim.transactions).toHaveLength(0);
  });
});

describe('resultCount', () => {
  it('reads numbers, bigints and numeric text; anything else is unknown, not zero', () => {
    expect([0, 7, 7n, '0', '42'].map(resultCount)).toEqual([0, 7, 7, 0, 42]);
    for (const value of [undefined, null, '', ' ', 'x', Number.NaN, -1, 1.5, true, {}, []]) {
      expect(resultCount(value)).toBeNull();
    }
  });
});
