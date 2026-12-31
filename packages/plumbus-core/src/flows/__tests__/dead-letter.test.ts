import { drizzle } from 'drizzle-orm/postgres-js';
import { describe, expect, it } from 'vitest';
import { deadLetterFlow, sweepFailedFlows } from '../dead-letter.js';

function createCapturingDb(
  handler: (sql: string, params: unknown[], meta: { arrayMode: boolean }) => unknown[],
) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  function makeClient(): any {
    function unsafe(query: string, params: unknown[] = []) {
      let arrayMode = false;
      const run = async () => {
        queries.push({ sql: query, params });
        return handler(query, params, { arrayMode });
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
        then(onFulfilled: any, onRejected: any) {
          return getPromise().then(onFulfilled, onRejected);
        },
        catch(onRejected: any) {
          return getPromise().catch(onRejected);
        },
        finally(onFinally: any) {
          return getPromise().finally(onFinally);
        },
      };
    }
    return {
      options: { parsers: {}, serializers: {} },
      unsafe,
      async begin(fn: (tx: any) => Promise<unknown>) {
        return fn(makeClient());
      },
      async savepoint(fn: (tx: any) => Promise<unknown>) {
        return fn(makeClient());
      },
    };
  }
  return { db: drizzle(makeClient()) as any, queries };
}

function extractSelectedColumns(sqlText: string): string[] {
  const match = sqlText.match(/^select\s+(.+?)\s+from\s+"flow_executions"/i);
  if (!match?.[1]) return [];
  return match[1].split(',').map((col) => col.trim().replace(/^"|"$/g, ''));
}

describe('flow dead-letter operations', () => {
  it('sweepFailedFlows projects only the minimal required columns (excluding auth_snapshot_json and lease columns)', async () => {
    const { db, queries } = createCapturingDb(() => []);
    const moved = await sweepFailedFlows(db, 50);

    expect(moved).toBe(0);
    expect(queries).toHaveLength(1);
    const selectSql = queries[0]?.sql ?? '';
    const cols = extractSelectedColumns(selectSql);
    expect(cols).toEqual([
      'id',
      'flow_name',
      'input',
      'state',
      'step_history',
      'last_error',
      'retry_count',
      'actor',
      'tenant_id',
      'correlation_id',
      'traceparent',
      'trigger_event_id',
      'created_at',
      'completed_at',
    ]);
    // Heavy/unused columns must not be selected
    expect(cols).not.toContain('auth_snapshot_json');
    expect(cols).not.toContain('lease_owner');
    expect(cols).not.toContain('lease_token');
    expect(cols).not.toContain('lease_expires_at');
    expect(cols).not.toContain('domain');
    expect(cols).not.toContain('current_step');
    expect(cols).not.toContain('updated_at');
  });

  it('deadLetterFlow projects only the minimal required columns and inserts with onConflictDoNothing', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const { db, queries } = createCapturingDb((sqlText, _params, { arrayMode }) => {
      if (sqlText.startsWith('select ')) {
        const row = [
          'exec-1',
          'orderFlow',
          { orderId: 'o1' },
          { step: 1 },
          [{ step: 's1', status: 'failed' }],
          'boom',
          3,
          'u1',
          't1',
          'corr-1',
          null,
          'evt-1',
          now,
          now,
          'failed',
        ];
        return [arrayMode ? row : {}];
      }
      return [];
    });

    await deadLetterFlow(db, 'exec-1');

    expect(queries).toHaveLength(2);
    const selectCols = extractSelectedColumns(queries[0]?.sql ?? '');
    expect(selectCols).toContain('status');
    expect(selectCols).not.toContain('auth_snapshot_json');
    expect(selectCols).not.toContain('lease_owner');
    expect(queries[1]?.sql).toContain('insert into "flow_dead_letter"');
    expect(queries[1]?.sql).toContain('on conflict ("execution_id") do nothing');
  });

  it('sweepFailedFlows batches multiple unswept failed rows into a single INSERT', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const makeRow = (idx: number) => [
      `exec-${idx}`,
      `flow-${idx}`,
      { i: idx },
      { s: idx },
      [],
      `err-${idx}`,
      2,
      'actor-1',
      'tenant-1',
      `corr-${idx}`,
      null,
      null,
      now,
      now,
    ];

    const { db, queries } = createCapturingDb((sqlText) => {
      if (sqlText.startsWith('select ')) {
        return [makeRow(1), makeRow(2), makeRow(3)];
      }
      return [];
    });

    const moved = await sweepFailedFlows(db, 100);
    expect(moved).toBe(3);
    // Exactly 1 SELECT + 1 batched INSERT (not 3 per-row inserts)
    expect(queries).toHaveLength(2);
    expect(queries[1]?.sql).toContain('insert into "flow_dead_letter"');
    expect(queries[1]?.sql).toContain('on conflict ("execution_id") do nothing');
  });

  it('sweepFailedFlows falls back to per-row inserts when the batch insert fails, skipping only bad rows', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const makeRow = (id: string) => [
      id,
      'orderFlow',
      { id },
      null,
      [],
      'failed',
      1,
      'actor-1',
      'tenant-1',
      'corr',
      null,
      now,
      now,
    ];

    let insertAttempts = 0;
    const { db, queries } = createCapturingDb((sqlText, params) => {
      if (sqlText.startsWith('select ')) {
        return [makeRow('good-1'), makeRow('bad-2'), makeRow('good-3')];
      }
      if (sqlText.startsWith('insert into "flow_dead_letter"')) {
        insertAttempts++;
        // First attempt is the multi-row batch insert -> fail it
        if (insertAttempts === 1) {
          throw new Error('batch constraint error');
        }
        // Per-row fallback: reject only 'bad-2'
        if (params.includes('bad-2')) {
          throw new Error('malformed row');
        }
      }
      return [];
    });

    const moved = await sweepFailedFlows(db, 100);
    expect(moved).toBe(2);
    // 1 SELECT + 1 failed batch INSERT + 3 per-row fallback INSERTs
    expect(queries).toHaveLength(5);
  });
});
