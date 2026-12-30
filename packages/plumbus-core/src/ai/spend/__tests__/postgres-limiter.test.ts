import { randomUUID } from 'node:crypto';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  camelToSnake,
  PG_IDENTIFIER_MAX_BYTES,
  pgIdentifierByteLength,
  resolveEntityIndexName,
} from '../../../data/search-vector.js';
import { AIBudgetExceededError } from '../../../errors/index.js';
import { sumDecimals } from '../../../fields/exact-decimal.js';
import { aiSpendReservationEntity } from '../entities.js';
import { createPostgresSpendLimiter } from '../postgres-limiter.js';
import type { AISpendCall } from '../types.js';

const dialect = new PgDialect();

const sampleCall: AISpendCall = {
  provider: 'openai',
  model: 'gpt-4o',
  operation: 'generate',
  tenantId: 't1',
  actor: 'u1',
};

interface MockSpendRow {
  key: string;
  spent: string;
  reserved: string;
}

interface MockReservationRow {
  id: string;
  status: 'reserved' | 'dispatched' | 'settled' | 'released';
  limitKeys: string[] | string;
  maxUsd: string;
  abandoned?: boolean;
  lockedBy?: number;
}

function createStatefulSpendMockDb(options: {
  spendRows?: MockSpendRow[];
  reservations?: MockReservationRow[];
  timezoneDates?: Record<string, string>;
  failOnBatchedSpendUpdate?: boolean;
  onExecuteSql?: (sqlText: string, params: unknown[]) => void;
}) {
  const stats = {
    txCount: 0,
    commits: 0,
    rollbacks: 0,
    tzQueries: 0,
    ensureRowCalls: 0,
    lockRowsCalls: 0,
    lockedKeyOrders: [] as string[][],
    executedSql: [] as Array<{ sql: string; params: unknown[] }>,
  };

  let spendState = new Map<string, MockSpendRow>(
    (options.spendRows ?? []).map((r) => [r.key, { ...r }]),
  );
  const resState = new Map<string, MockReservationRow>(
    (options.reservations ?? []).map((r) => [r.id, { ...r }]),
  );
  const tzDates = options.timezoneDates ?? {};
  let nextTxId = 1;

  function cloneSpend(src: Map<string, MockSpendRow>): Map<string, MockSpendRow> {
    return new Map([...src.entries()].map(([k, v]) => [k, { ...v }]));
  }
  function cloneRes(src: Map<string, MockReservationRow>): Map<string, MockReservationRow> {
    return new Map(
      [...src.entries()].map(([k, v]) => [
        k,
        {
          ...v,
          limitKeys: Array.isArray(v.limitKeys) ? [...v.limitKeys] : v.limitKeys,
        },
      ]),
    );
  }

  function makeExecutor(
    txId: number,
    txSpend: Map<string, MockSpendRow>,
    txRes: Map<string, MockReservationRow>,
  ) {
    return {
      async execute(sqlObj: any) {
        const compiled = dialect.sqlToQuery(sqlObj);
        stats.executedSql.push({ sql: compiled.sql, params: compiled.params });
        options.onExecuteSql?.(compiled.sql, compiled.params);

        // Batched timezone lookup (unnest)
        if (/unnest\(/i.test(compiled.sql) && /AT TIME ZONE/i.test(compiled.sql)) {
          stats.tzQueries++;
          return compiled.params.map((tz) => ({
            tz: String(tz),
            date: tzDates[String(tz)] ?? '2026-06-01',
          }));
        }

        // Single timezone lookup
        if (/AT TIME ZONE/i.test(compiled.sql)) {
          stats.tzQueries++;
          const tz = String(compiled.params[0] ?? 'UTC');
          return [{ date: tzDates[tz] ?? '2026-06-01' }];
        }

        // Single-transaction batched releaseAbandoned UPDATE reservations ... SKIP LOCKED
        if (
          /UPDATE\s+"plumbus_ai_spend_reservation"/i.test(compiled.sql) &&
          /SKIP LOCKED/i.test(compiled.sql)
        ) {
          const released: Array<{ limit_keys: string[] | string; max_usd: string }> = [];
          for (const row of txRes.values()) {
            if (row.status !== 'reserved' || !row.abandoned) continue;
            // Respect simulated concurrent SKIP LOCKED ownership on live map
            const live = resState.get(row.id);
            if (live?.lockedBy && live.lockedBy !== txId) continue;
            if (live) live.lockedBy = txId;
            row.status = 'released';
            released.push({ limit_keys: row.limitKeys, max_usd: row.maxUsd });
            if (released.length >= 100) break;
          }
          return released;
        }

        // Single-transaction batched UPDATE spend ... FROM (VALUES ...)
        if (
          /UPDATE\s+"plumbus_ai_spend"/i.test(compiled.sql) &&
          /FROM\s*\(\s*VALUES/i.test(compiled.sql)
        ) {
          if (options.failOnBatchedSpendUpdate) {
            throw new Error('connection terminated unexpectedly');
          }
          for (let i = 0; i < compiled.params.length; i += 2) {
            const key = String(compiled.params[i]);
            const delta = String(compiled.params[i + 1]);
            const row = txSpend.get(key);
            if (row) {
              const negated = delta.startsWith('-') ? delta.slice(1) : `-${delta}`;
              const next = sumDecimals([row.reserved, negated], 10);
              row.reserved = next.startsWith('-') ? '0.0000000000' : next;
            }
          }
          return [];
        }

        throw new Error(`Unhandled SQL in mock DB: ${compiled.sql}`);
      },

      select() {
        return {
          from() {
            return {
              where(whereClause: any) {
                const compiledWhere = dialect.sqlToQuery(whereClause);
                const requestedKeys = compiledWhere.params.map(String);
                return {
                  orderBy() {
                    return {
                      async for() {
                        stats.lockRowsCalls++;
                        stats.lockedKeyOrders.push([...requestedKeys]);
                        return requestedKeys
                          .filter((k) => txSpend.has(k))
                          .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
                          .map((k) => ({ ...(txSpend.get(k) as MockSpendRow) }));
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },

      insert() {
        return {
          values(vals: any) {
            return {
              async onConflictDoNothing() {
                stats.ensureRowCalls++;
                const rows = Array.isArray(vals) ? vals : [vals];
                for (const item of rows) {
                  if (!txSpend.has(item.limitKey)) {
                    txSpend.set(item.limitKey, {
                      key: item.limitKey,
                      spent: '0.0000000000',
                      reserved: '0.0000000000',
                    });
                  }
                }
                return [];
              },
              async returning() {
                const id = randomUUID();
                txRes.set(id, {
                  id,
                  status: 'reserved',
                  limitKeys: vals.limitKeys,
                  maxUsd: vals.maxUsd,
                });
                return [{ id }];
              },
            };
          },
        };
      },

      update() {
        return {
          set(patch: any) {
            return {
              where(whereClause: any) {
                const compiledWhere = dialect.sqlToQuery(whereClause);
                const execUpdate = async () => {
                  const targetKeys = compiledWhere.params.map(String);
                  if ('reservedUsd' in patch && 'spentUsd' in patch) {
                    const maxDelta = String(dialect.sqlToQuery(patch.reservedUsd).params[0] ?? '0');
                    const actualDelta = String(dialect.sqlToQuery(patch.spentUsd).params[0] ?? '0');
                    const negMax = `-${maxDelta}`;
                    for (const key of targetKeys) {
                      const row = txSpend.get(key);
                      if (row) {
                        row.reserved = sumDecimals([row.reserved, negMax], 10);
                        row.spent = sumDecimals([row.spent, actualDelta], 10);
                      }
                    }
                  } else if ('reservedUsd' in patch) {
                    const addUsd = String(dialect.sqlToQuery(patch.reservedUsd).params[0] ?? '0');
                    for (const key of targetKeys) {
                      const row = txSpend.get(key);
                      if (row) {
                        row.reserved = sumDecimals([row.reserved, addUsd], 10);
                      }
                    }
                  } else if ('spentUsd' in patch) {
                    const addUsd = String(dialect.sqlToQuery(patch.spentUsd).params[0] ?? '0');
                    for (const key of targetKeys) {
                      const row = txSpend.get(key);
                      if (row) {
                        row.spent = sumDecimals([row.spent, addUsd], 10);
                      }
                    }
                  }
                  return [];
                };
                return {
                  then: (res: any, rej: any) => execUpdate().then(res, rej),
                  async returning() {
                    return [];
                  },
                };
              },
            };
          },
        };
      },
    };
  }

  const db = {
    async transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      stats.txCount++;
      const txId = nextTxId++;
      const txSpend = cloneSpend(spendState);
      const txRes = cloneRes(resState);
      try {
        const result = await fn(makeExecutor(txId, txSpend, txRes));
        // Commit: merge tx changes back to live state and clear row locks owned by this tx
        spendState = txSpend;
        for (const [id, row] of txRes.entries()) {
          const live = resState.get(id);
          if (live?.lockedBy && live.lockedBy !== txId) {
            // Preserve rows owned by other concurrent txs
            continue;
          }
          resState.set(id, { ...row, lockedBy: undefined });
        }
        stats.commits++;
        return result;
      } catch (err) {
        // Rollback: release any locks acquired by this tx without mutating live state
        for (const live of resState.values()) {
          if (live.lockedBy === txId) live.lockedBy = undefined;
        }
        stats.rollbacks++;
        throw err;
      }
    },
  };

  return {
    db: db as any,
    stats,
    getSpend: (key: string) => spendState.get(key),
    getReservations: () => [...resState.values()],
    clearSpendRows: () => {
      spendState.clear();
      resState.clear();
    },
  };
}

describe('aiSpendReservationEntity indexes', () => {
  it('defines composite indexes for createdAt, dispatchedAt, and settledAt within 63-byte PG limit', () => {
    const tableName = camelToSnake(aiSpendReservationEntity.name);
    expect(tableName).toBe('plumbus_ai_spend_reservation');
    expect(aiSpendReservationEntity.indexes).toEqual([
      ['status', 'createdAt'],
      ['status', 'dispatchedAt'],
      ['status', 'settledAt'],
    ]);

    for (const idx of aiSpendReservationEntity.indexes ?? []) {
      const name = resolveEntityIndexName(tableName, idx);
      expect(pgIdentifierByteLength(name)).toBeLessThanOrEqual(PG_IDENTIFIER_MAX_BYTES);
    }
  });
});

describe('createPostgresSpendLimiter optimizations & bad-condition stress tests', () => {
  it('batches releaseAbandoned() of 100 rows into 1 transaction with exact decimal sums and ascending key lock order', async () => {
    const keyGlobal = '["global","","day","2026-06-01"]';
    const keyTenant = '["tenant","t1","day","2026-06-01"]';

    // Include 0.1 + 0.2 decimal pairs (exact sum must be 0.3000000000, never 0.30000000000000004)
    const abandonedRows: MockReservationRow[] = [];
    for (let i = 0; i < 50; i++) {
      abandonedRows.push({
        id: `ab-a-${i}`,
        status: 'reserved',
        limitKeys: [keyTenant, keyGlobal], // intentionally unsorted to verify ascending sort
        maxUsd: '0.1000000000',
        abandoned: true,
      });
      abandonedRows.push({
        id: `ab-b-${i}`,
        status: 'reserved',
        limitKeys: [keyGlobal],
        maxUsd: '0.2000000000',
        abandoned: true,
      });
    }
    // Global holds 50*0.1 + 50*0.2 = 15.0000000000; Tenant holds 50*0.1 = 5.0000000000
    const mock = createStatefulSpendMockDb({
      spendRows: [
        { key: keyGlobal, spent: '0.0000000000', reserved: '15.0000000000' },
        { key: keyTenant, spent: '0.0000000000', reserved: '5.0000000000' },
      ],
      reservations: abandonedRows,
    });

    const limiter = createPostgresSpendLimiter(mock.db, {
      limits: [
        { name: 'global', usd: 15, window: 'day' },
        { name: 'tenant', usd: 5, window: 'day', scope: 'tenant' },
      ],
    });

    await limiter.reserve(sampleCall, '1.0000000000');

    // 3 transactions total: 1 failed tryReserve + 1 batched releaseAbandoned + 1 retry tryReserve
    expect(mock.stats.txCount).toBe(3);
    expect(mock.stats.rollbacks).toBe(1);
    expect(mock.stats.commits).toBe(2);

    // Verify exact decimal subtraction + new 1.0 reservation
    expect(mock.getSpend(keyGlobal)?.reserved).toBe('1.0000000000');
    expect(mock.getSpend(keyTenant)?.reserved).toBe('1.0000000000');

    // Verify releaseAbandoned locked spend keys in ascending order
    // Call 0: first tryReserve; Call 1: releaseAbandoned; Call 2: retry tryReserve
    expect(mock.stats.lockedKeyOrders[1]).toEqual([keyGlobal, keyTenant]);

    // Verify exact SQL shapes generated for releaseAbandoned
    const releaseResSql = mock.stats.executedSql.find((q) => /SKIP LOCKED/i.test(q.sql));
    expect(releaseResSql?.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(releaseResSql?.sql).toContain('LIMIT 100');
    expect(releaseResSql?.sql).toContain('RETURNING r.limit_keys, r.max_usd');

    const batchedSpendSql = mock.stats.executedSql.find((q) => /FROM\s*\(\s*VALUES/i.test(q.sql));
    expect(batchedSpendSql?.sql).toContain('s.reserved_usd - v.delta');
    expect(batchedSpendSql?.sql).not.toContain('GREATEST');
    expect(batchedSpendSql?.params).toEqual([
      keyGlobal,
      '15.0000000000',
      keyTenant,
      '5.0000000000',
    ]);
  });

  it('computes exact 0.1 + 0.2 = 0.3000000000 delta without floating-point drift in releaseAbandoned()', async () => {
    const key = '["global","","total",""]';
    const mock = createStatefulSpendMockDb({
      spendRows: [{ key, spent: '0.0000000000', reserved: '0.3000000000' }],
      reservations: [
        { id: 'r1', status: 'reserved', limitKeys: [key], maxUsd: '0.1000000000', abandoned: true },
        { id: 'r2', status: 'reserved', limitKeys: [key], maxUsd: '0.2000000000', abandoned: true },
      ],
    });
    const limiter = createPostgresSpendLimiter(mock.db, {
      limits: [{ name: 'global', usd: '0.3000000000', window: 'total' }],
    });

    await limiter.reserve(sampleCall, '0.3000000000');

    const batchedSpendSql = mock.stats.executedSql.find((q) => /FROM\s*\(\s*VALUES/i.test(q.sql));
    expect(batchedSpendSql?.params).toEqual([key, '0.3000000000']);
    expect(mock.getSpend(key)?.reserved).toBe('0.3000000000');
    // Total-only window executes 0 timezone queries
    expect(mock.stats.tzQueries).toBe(0);
  });

  it('batches multiple distinct timezones into a single unnest() query and skips ensureRows in steady state', async () => {
    const mock = createStatefulSpendMockDb({
      spendRows: [
        {
          key: '["actor","u1","month","2026-06"]',
          spent: '0.0000000000',
          reserved: '0.0000000000',
        },
        {
          key: '["global","","day","2026-06-01"]',
          spent: '0.0000000000',
          reserved: '0.0000000000',
        },
        {
          key: '["tenant","t1","day","2026-05-31"]',
          spent: '0.0000000000',
          reserved: '0.0000000000',
        },
      ],
      timezoneDates: {
        UTC: '2026-06-01',
        'America/New_York': '2026-05-31',
        'Europe/London': '2026-06-01',
      },
    });

    const limiter = createPostgresSpendLimiter(mock.db, {
      limits: [
        { name: 'global', usd: 100, window: 'day', timezone: 'UTC' },
        { name: 'tenant', usd: 50, window: 'day', scope: 'tenant', timezone: 'America/New_York' },
        { name: 'actor', usd: 25, window: 'month', scope: 'actor', timezone: 'Europe/London' },
      ],
    });

    // Cold call ensures unknown keys BEFORE locking in key order (preventing deadlocks)
    await limiter.reserve(sampleCall, '1.0000000000');

    expect(mock.stats.tzQueries).toBe(1);
    expect(mock.stats.ensureRowCalls).toBe(1);
    expect(mock.stats.lockRowsCalls).toBe(1);
    const tzQuery = mock.stats.executedSql.find((q) => /unnest\(/i.test(q.sql));
    expect(tzQuery?.params).toEqual(['UTC', 'America/New_York', 'Europe/London']);
    expect(mock.getSpend('["tenant","t1","day","2026-05-31"]')?.reserved).toBe('1.0000000000');

    // Warm steady-state call skips ensureRows completely (1 lockRows, 0 ensureRows)
    await limiter.reserve(sampleCall, '1.0000000000');
    expect(mock.stats.ensureRowCalls).toBe(1);
    expect(mock.stats.lockRowsCalls).toBe(2);
    expect(mock.getSpend('["tenant","t1","day","2026-05-31"]')?.reserved).toBe('2.0000000000');
  });

  it('ensures unknown keys before locking on brand-new day rollover and skips ensureRows on warm follow-ups', async () => {
    // Only the "total" row exists; the new day's "daily" row does not exist yet
    const mock = createStatefulSpendMockDb({
      spendRows: [
        { key: '["total","","total",""]', spent: '2.0000000000', reserved: '0.0000000000' },
      ],
      timezoneDates: { UTC: '2026-06-02' },
    });

    const limiter = createPostgresSpendLimiter(mock.db, {
      limits: [
        { name: 'daily', usd: 10, window: 'day', timezone: 'UTC' },
        { name: 'total', usd: 100, window: 'total' },
      ],
    });

    await limiter.reserve(sampleCall, '3.0000000000');

    // Unknown keys are ensured BEFORE locking -> only 1 ensureRows + 1 lockRows!
    expect(mock.stats.ensureRowCalls).toBe(1);
    expect(mock.stats.lockRowsCalls).toBe(1);
    expect(mock.getSpend('["daily","","day","2026-06-02"]')?.reserved).toBe('3.0000000000');
    expect(mock.getSpend('["total","","total",""]')?.reserved).toBe('3.0000000000');

    // Second reserve on the same day skips ensureRows completely!
    await limiter.reserve(sampleCall, '2.0000000000');
    expect(mock.stats.ensureRowCalls).toBe(1);
    expect(mock.stats.lockRowsCalls).toBe(2);
    expect(mock.getSpend('["daily","","day","2026-06-02"]')?.reserved).toBe('5.0000000000');
  });

  it('rolls back cleanly if the DB connection drops mid-releaseAbandoned()', async () => {
    const key = '["global","","total",""]';
    const mock = createStatefulSpendMockDb({
      spendRows: [{ key, spent: '0.0000000000', reserved: '10.0000000000' }],
      reservations: [
        { id: 'r1', status: 'reserved', limitKeys: [key], maxUsd: '5.0000000000', abandoned: true },
        { id: 'r2', status: 'reserved', limitKeys: [key], maxUsd: '5.0000000000', abandoned: true },
      ],
      failOnBatchedSpendUpdate: true,
    });

    const limiter = createPostgresSpendLimiter(mock.db, {
      limits: [{ name: 'global', usd: 10, window: 'total' }],
    });

    await expect(limiter.reserve(sampleCall, '1.0000000000')).rejects.toThrow(
      'connection terminated unexpectedly',
    );

    // Both tryReserve (budget exceeded) and releaseAbandoned (dropped DB) rolled back cleanly
    expect(mock.stats.rollbacks).toBe(2);
    expect(mock.getSpend(key)?.reserved).toBe('10.0000000000');
    expect(mock.getReservations().every((r) => r.status === 'reserved')).toBe(true);
  });

  it('partitions rows under concurrent releaseAbandoned() via SKIP LOCKED without double-decrementing', async () => {
    const key = '["global","","total",""]';
    let releaseFirstWorker!: () => void;
    const firstWorkerGate = new Promise<void>((resolve) => {
      releaseFirstWorker = resolve;
    });
    let skipLockedHits = 0;

    const mock = createStatefulSpendMockDb({
      spendRows: [{ key, spent: '0.0000000000', reserved: '10.0000000000' }],
      reservations: [
        { id: 'r1', status: 'reserved', limitKeys: [key], maxUsd: '6.0000000000', abandoned: true },
        { id: 'r2', status: 'reserved', limitKeys: [key], maxUsd: '4.0000000000', abandoned: true },
      ],
      onExecuteSql(sqlText) {
        if (/SKIP LOCKED/i.test(sqlText)) {
          skipLockedHits++;
        }
      },
    });

    // Pause worker 1 right before its batched spend UPDATE so worker 2 runs SKIP LOCKED concurrently
    const origTx = mock.db.transaction;
    let firstAbandonedTx = true;
    mock.db.transaction = async (fn: any) =>
      origTx(async (tx: any) => {
        const origExec = tx.execute;
        tx.execute = async (sqlObj: any) => {
          const compiled = dialect.sqlToQuery(sqlObj);
          if (/FROM\s*\(\s*VALUES/i.test(compiled.sql) && firstAbandonedTx) {
            firstAbandonedTx = false;
            await firstWorkerGate;
          }
          return origExec(sqlObj);
        };
        return fn(tx);
      });

    const limiter = createPostgresSpendLimiter(mock.db, {
      limits: [{ name: 'global', usd: 10, window: 'total' }],
    });

    // Worker 1 hits budget, locks r1 & r2 in releaseAbandoned, pauses before spend update
    const w1 = limiter.reserve(sampleCall, '2.0000000000');
    // Let w1 reach the pause gate
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Worker 2 hits budget concurrently: SKIP LOCKED skips r1 & r2 -> releases 0 -> throws AIBudgetExceededError
    await expect(limiter.reserve(sampleCall, '2.0000000000')).rejects.toThrow(
      AIBudgetExceededError,
    );
    expect(skipLockedHits).toBe(2);

    // Unblock worker 1 -> commits single 10.0000000000 decrement and reserves 2.0000000000 cleanly
    releaseFirstWorker();
    await w1;
    expect(mock.getSpend(key)?.reserved).toBe('2.0000000000');
  });

  it('handles abandoned reservations with JSON-string limit_keys or empty limit_keys without issuing spend update', async () => {
    const key = '["global","","total",""]';
    const mock = createStatefulSpendMockDb({
      spendRows: [{ key, spent: '0.0000000000', reserved: '10.0000000000' }],
      reservations: [
        {
          id: 'r-empty',
          status: 'reserved',
          limitKeys: [],
          maxUsd: '1.0000000000',
          abandoned: true,
        },
        {
          id: 'r-json',
          status: 'reserved',
          limitKeys: JSON.stringify([key]),
          maxUsd: '10.0000000000',
          abandoned: true,
        },
      ],
    });

    const limiter = createPostgresSpendLimiter(mock.db, {
      limits: [{ name: 'global', usd: 10, window: 'total' }],
    });

    await limiter.reserve(sampleCall, '1.0000000000');
    expect(mock.getSpend(key)?.reserved).toBe('1.0000000000');
  });

  it('re-ensures truncated known keys even when another limit key in the same call is unknown', async () => {
    const keyGlobal = '["global","","total",""]';
    const keyTenantA = '["tenant","tA","day","2026-06-02"]';
    const keyTenantB = '["tenant","tB","day","2026-06-02"]';
    const mock = createStatefulSpendMockDb({
      spendRows: [],
      timezoneDates: { UTC: '2026-06-02' },
    });

    const limiter = createPostgresSpendLimiter(mock.db, {
      limits: [
        { name: 'global', usd: 1, window: 'total' },
        { name: 'tenant', usd: 10, window: 'day', scope: 'tenant', timezone: 'UTC' },
      ],
    });

    // Warm global + tenant A so global is recorded in knownKeys
    await limiter.reserve({ ...sampleCall, tenantId: 'tA' }, '0.1000000000');
    expect(mock.getSpend(keyGlobal)?.reserved).toBe('0.1000000000');
    expect(mock.getSpend(keyTenantA)?.reserved).toBe('0.1000000000');

    // Simulate external TRUNCATE removing the global row while knownKeys still has it
    mock.clearSpendRows();
    await limiter.reserve({ ...sampleCall, tenantId: 'tB' }, '0.7500000000');
    expect(mock.getSpend(keyGlobal)?.reserved).toBe('0.7500000000');
    expect(mock.getSpend(keyTenantB)?.reserved).toBe('0.7500000000');
    // Second $0.75 reservation for fresh tenant C must be refused against the $1 global limit!
    await expect(
      limiter.reserve({ ...sampleCall, tenantId: 'tC' }, '0.7500000000'),
    ).rejects.toThrow(AIBudgetExceededError);
    expect(mock.getSpend(keyGlobal)?.reserved).toBe('0.7500000000');
  });
});
