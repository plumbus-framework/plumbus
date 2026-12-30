import { describe, expect, it, vi } from 'vitest';
import { createBatchedAuditWriter } from '../writer.js';

function createCountingDb(delayMs = 0) {
  const batches: unknown[][] = [];
  const db = {
    insert: vi.fn().mockImplementation(() => ({
      values: vi.fn().mockImplementation((vals: unknown) => {
        const rows = Array.isArray(vals) ? vals : [vals];
        return {
          onConflictDoNothing: async () => {
            if (delayMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
            batches.push(rows);
            return [];
          },
        };
      }),
    })),
  };
  return { db, batches };
}

describe('createBatchedAuditWriter (batching, compaction, and bad-condition resilience)', () => {
  it('batches 5,000 writes on a 0ms DB into exactly 100 SQL INSERTs instead of degenerating to 1-row inserts', async () => {
    const { db, batches } = createCountingDb(0);
    const writer = createBatchedAuditWriter(db as never, {
      maxBatchSize: 50,
      flushIntervalMs: 500,
    });

    for (let i = 0; i < 5_000; i++) {
      await writer.write({
        id: `evt-${i}`,
        actor: 'u1',
        component: 'orders',
        action: 'create',
        outcome: 'success',
      });
    }
    await writer.close();

    expect(batches).toHaveLength(100);
    expect(batches.every((b) => b.length === 50)).toBe(true);
    expect(writer.pendingCount).toBe(0);
  });

  it('re-arms the flush timer when tail rows (< maxBatchSize) remain after a threshold flush', async () => {
    vi.useFakeTimers();
    try {
      const { db, batches } = createCountingDb(0);
      const writer = createBatchedAuditWriter(db as never, {
        maxBatchSize: 4,
        flushIntervalMs: 100,
      });

      // 6 rows -> 1 full batch of 4 flushed on threshold, 2 tail rows left for timer
      for (let i = 0; i < 6; i++) {
        await writer.write({
          id: `tail-${i}`,
          component: 'orders',
          action: 'update',
          outcome: 'success',
        });
      }
      // Let the threshold drain microtasks settle
      await Promise.resolve();
      await Promise.resolve();

      expect(batches).toHaveLength(1);
      expect(batches[0]).toHaveLength(4);
      expect(writer.pendingCount).toBe(2);

      // Timer fires and flushes the remaining 2 tail rows
      await vi.advanceTimersByTimeAsync(100);
      expect(batches).toHaveLength(2);
      expect(batches[1]).toHaveLength(2);
      expect(writer.pendingCount).toBe(0);

      await writer.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('drains a 10,000-row backlog in order with head-pointer compaction', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let first = true;
    const persistedIds: string[] = [];
    const db = {
      insert: vi.fn().mockImplementation(() => ({
        values: vi.fn().mockImplementation((vals: Array<{ id: string }>) => ({
          onConflictDoNothing: async () => {
            if (first) {
              first = false;
              await firstGate;
            }
            for (const row of vals) persistedIds.push(row.id);
            return [];
          },
        })),
      })),
    };

    const writer = createBatchedAuditWriter(db as never, {
      maxBatchSize: 50,
      flushIntervalMs: 60_000,
      maxQueueSize: 12_000,
    });

    for (let i = 0; i < 50; i++) {
      await writer.write({ id: `row-${i}`, component: 'c', action: 'a', outcome: 'success' });
    }
    await Promise.resolve();
    for (let i = 50; i < 10_050; i++) {
      await writer.write({ id: `row-${i}`, component: 'c', action: 'a', outcome: 'success' });
    }
    expect(writer.pendingCount).toBe(10_000);

    releaseFirst();
    await writer.flush();
    await writer.close();

    expect(writer.pendingCount).toBe(0);
    expect(persistedIds).toHaveLength(10_050);
    expect(persistedIds[0]).toBe('row-0');
    expect(persistedIds[10_049]).toBe('row-10049');
  });

  it('recovers cleanly from a DB error mid-batch without getting stuck', async () => {
    const onError = vi.fn();
    let failNext = true;
    const persistedIds: string[] = [];
    const db = {
      insert: vi.fn().mockImplementation(() => ({
        values: vi.fn().mockImplementation((vals: Array<{ id: string }>) => ({
          onConflictDoNothing: async () => {
            if (failNext) {
              failNext = false;
              throw new Error('transient connection drop');
            }
            for (const row of vals) persistedIds.push(row.id);
            return [];
          },
        })),
      })),
    };

    const writer = createBatchedAuditWriter(db as never, {
      maxBatchSize: 2,
      flushIntervalMs: 60_000,
      onError,
    });

    // First batch is rejected once: its records are saved one by one instead of being lost
    await writer.write({ id: 'b1-1', component: 'c', action: 'a', outcome: 'success' });
    await writer.write({ id: 'b1-2', component: 'c', action: 'a', outcome: 'success' });
    await writer.flush();

    expect(onError).not.toHaveBeenCalled();
    expect(writer.pendingCount).toBe(0);

    // Subsequent writes and threshold flushes must still work (no stuck flushing flag)
    await writer.write({ id: 'b2-1', component: 'c', action: 'a', outcome: 'success' });
    await writer.write({ id: 'b2-2', component: 'c', action: 'a', outcome: 'success' });
    await writer.write({ id: 'b3-1', component: 'c', action: 'a', outcome: 'success' });
    await writer.close();

    expect(persistedIds).toEqual(['b1-1', 'b1-2', 'b2-1', 'b2-2', 'b3-1']);
    expect(writer.pendingCount).toBe(0);
  });

  /** Rejects any insert containing the id `bad`, like PostgreSQL does for a NUL byte. */
  function rejectingDb(error: () => Error, isRejected: (ids: string[]) => boolean) {
    const persistedIds: string[] = [];
    const insert = vi.fn(() => ({
      values: (vals: Array<{ id: string }>) => ({
        onConflictDoNothing: async () => {
          const ids = vals.map((row) => row.id);
          if (isRejected(ids)) throw error();
          persistedIds.push(...ids);
        },
      }),
    }));
    return { db: { insert } as never, insert, persistedIds };
  }

  it('loses only the record the database rejects, and reports it', async () => {
    const onError = vi.fn();
    const { db, persistedIds } = rejectingDb(
      () =>
        new Error('Failed query', { cause: Object.assign(new Error('nul'), { code: '22P05' }) }),
      (ids) => ids.includes('bad'),
    );
    const writer = createBatchedAuditWriter(db, { flushIntervalMs: 60_000, onError });
    for (const id of ['a', 'bad', 'b', 'c']) {
      await writer.write({ id, component: 'c', action: 'a', outcome: 'success' });
    }
    await expect(writer.close()).rejects.toThrow('Failed query');
    expect(persistedIds).toEqual(['a', 'b', 'c']);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 1);
  });

  it('retries a batch through a short outage, and reports the whole batch after a long one', async () => {
    vi.useFakeTimers();
    try {
      const outage = () => Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      let down = 2;
      const short = rejectingDb(outage, () => down-- > 0);
      const onError = vi.fn();
      const event = { component: 'c', action: 'a', outcome: 'success' } as const;
      const writer = createBatchedAuditWriter(short.db, { flushIntervalMs: 60_000, onError });
      await writer.write({ ...event, id: 'a' });
      await writer.write({ ...event, id: 'b' });
      const closing = writer.close();
      await vi.advanceTimersByTimeAsync(5_000);
      await closing;
      expect(short.persistedIds).toEqual(['a', 'b']);
      expect(onError).not.toHaveBeenCalled();

      const long = rejectingDb(outage, () => true);
      const failing = createBatchedAuditWriter(long.db, { flushIntervalMs: 60_000, onError });
      await failing.write({ ...event, id: 'a' });
      await failing.write({ ...event, id: 'b' });
      const rejected = expect(failing.close()).rejects.toThrow('refused');
      await vi.advanceTimersByTimeAsync(5_000);
      await rejected;
      // The batch is not split up while the database is unreachable.
      expect(long.insert).toHaveBeenCalledTimes(4);
      expect(onError).toHaveBeenCalledWith(expect.any(Error), 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('evicts oldest rows accurately on maxQueueSize overflow even after head advances', async () => {
    const onError = vi.fn();
    let releaseGate!: () => void;
    let blockNext = false;
    const persistedIds: string[] = [];
    const db = {
      insert: vi.fn().mockImplementation(() => ({
        values: vi.fn().mockImplementation((vals: Array<{ id: string }>) => ({
          onConflictDoNothing: async () => {
            if (blockNext) {
              blockNext = false;
              await new Promise<void>((resolve) => {
                releaseGate = resolve;
              });
            }
            for (const row of vals) persistedIds.push(row.id);
            return [];
          },
        })),
      })),
    };

    const writer = createBatchedAuditWriter(db as never, {
      maxBatchSize: 2,
      maxQueueSize: 3,
      flushIntervalMs: 60_000,
      onError,
    });

    // Advance head with an initial batch
    await writer.write({ id: 'init-1', component: 'c', action: 'a', outcome: 'success' });
    await writer.write({ id: 'init-2', component: 'c', action: 'a', outcome: 'success' });
    await writer.flush();
    expect(persistedIds).toEqual(['init-1', 'init-2']);

    // Block the next batch so subsequent writes overflow maxQueueSize=3
    blockNext = true;
    await writer.write({ id: 'blk-1', component: 'c', action: 'a', outcome: 'success' });
    await writer.write({ id: 'blk-2', component: 'c', action: 'a', outcome: 'success' });
    await Promise.resolve();

    // Queue 5 rows while maxQueueSize=3 -> evicts ov-1 and ov-2, retains ov-3, ov-4, ov-5
    for (let i = 1; i <= 5; i++) {
      await writer.write({ id: `ov-${i}`, component: 'c', action: 'a', outcome: 'success' });
    }
    expect(writer.pendingCount).toBe(3);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenNthCalledWith(1, expect.any(Error), 1);
    expect(onError).toHaveBeenNthCalledWith(2, expect.any(Error), 1);

    releaseGate();
    await writer.close();

    expect(persistedIds).toEqual(['init-1', 'init-2', 'blk-1', 'blk-2', 'ov-3', 'ov-4', 'ov-5']);
  });

  it('handles rapid interleaved write() and flush() calls without losing or duplicating rows', async () => {
    const persistedIds: string[] = [];
    const db = {
      insert: vi.fn().mockImplementation(() => ({
        values: vi.fn().mockImplementation((vals: Array<{ id: string }>) => ({
          onConflictDoNothing: async () => {
            await Promise.resolve();
            for (const row of vals) persistedIds.push(row.id);
            return [];
          },
        })),
      })),
    };

    const writer = createBatchedAuditWriter(db as never, {
      maxBatchSize: 5,
      flushIntervalMs: 50,
    });

    const flushPromises: Promise<void>[] = [];
    for (let i = 0; i < 47; i++) {
      await writer.write({ id: `inter-${i}`, component: 'c', action: 'a', outcome: 'success' });
      if (i % 7 === 0) {
        flushPromises.push(writer.flush());
      }
    }
    await Promise.all(flushPromises);
    await writer.close();

    expect(persistedIds).toHaveLength(47);
    expect(new Set(persistedIds).size).toBe(47);
    expect(persistedIds[0]).toBe('inter-0');
    expect(persistedIds[46]).toBe('inter-46');
    expect(writer.pendingCount).toBe(0);
  });

  it('keeps writeMany() head-aware with accurate pendingCount and overflow eviction', async () => {
    const onError = vi.fn();
    let releaseStall!: () => void;
    let insertCount = 0;
    const persistedIds: string[] = [];
    const db = {
      insert: vi.fn().mockImplementation(() => ({
        values: vi.fn().mockImplementation((vals: Array<{ id: string }>) => ({
          onConflictDoNothing: async () => {
            insertCount++;
            if (insertCount === 6) {
              await new Promise<void>((resolve) => {
                releaseStall = resolve;
              });
            }
            for (const row of vals) persistedIds.push(row.id);
            return [];
          },
        })),
      })),
    };

    const writer = createBatchedAuditWriter(db as never, {
      maxBatchSize: 10,
      maxQueueSize: 100,
      flushIntervalMs: 60_000,
      onError,
    });

    // Write 100 rows: first 5 batches (50 rows) commit, 6th batch (10 rows) stalls, 40 rows remain pending with head = 60
    for (let i = 0; i < 100; i++) {
      await writer.write({ id: `w-${i}`, component: 'c', action: 'a', outcome: 'success' });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(writer.pendingCount).toBe(40);
    expect(onError).not.toHaveBeenCalled();

    // writeMany(20) fits within maxQueueSize=100 (40 + 20 = 60 <= 100) -> zero drops!
    await writer.writeMany(
      Array.from({ length: 20 }, (_, i) => ({
        id: `m1-${i}`,
        component: 'c',
        action: 'a',
        outcome: 'success' as const,
      })),
    );
    expect(writer.pendingCount).toBe(60);
    expect(onError).not.toHaveBeenCalled();

    // writeMany(100) truly overflows by 60 (60 + 100 = 160 > 100) -> evicts all 60 older pending rows, keeps all 100 new rows!
    await writer.writeMany(
      Array.from({ length: 100 }, (_, i) => ({
        id: `m2-${i}`,
        component: 'c',
        action: 'a',
        outcome: 'success' as const,
      })),
    );
    expect(writer.pendingCount).toBe(100);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 60);

    releaseStall();
    await writer.close();

    expect(writer.pendingCount).toBe(0);
    // 60 from initial flushed/in-flight batches + 100 from m2
    expect(persistedIds).toHaveLength(160);
    expect(persistedIds.slice(60)).toEqual(Array.from({ length: 100 }, (_, i) => `m2-${i}`));
  });

  it('bounds timer flushes to the initial backlog instead of degenerating into 1-row inserts', async () => {
    vi.useFakeTimers();
    try {
      const batchSizes: number[] = [];
      let releaseFirstTimerBatch!: () => void;
      let firstBatch = true;
      const db = {
        insert: vi.fn().mockImplementation(() => ({
          values: vi.fn().mockImplementation((vals: Array<{ id: string }>) => ({
            onConflictDoNothing: async () => {
              batchSizes.push(vals.length);
              if (firstBatch) {
                firstBatch = false;
                await new Promise<void>((resolve) => {
                  releaseFirstTimerBatch = resolve;
                });
              }
              return [];
            },
          })),
        })),
      };

      const writer = createBatchedAuditWriter(db as never, {
        maxBatchSize: 50,
        flushIntervalMs: 100,
      });

      // Buffer 3 rows below maxBatchSize
      for (let i = 0; i < 3; i++) {
        await writer.write({ id: `t-${i}`, component: 'c', action: 'a', outcome: 'success' });
      }
      // Fire the timer — starts flushing the 3-row initial backlog
      await vi.advanceTimersByTimeAsync(100);
      expect(batchSizes).toEqual([3]);

      // While that 3-row INSERT is in flight, 2 new trickle rows arrive
      await writer.write({ id: 'trickle-1', component: 'c', action: 'a', outcome: 'success' });
      await writer.write({ id: 'trickle-2', component: 'c', action: 'a', outcome: 'success' });

      // Complete the in-flight batch — the 2 trickle rows MUST wait for the next interval or full batch
      releaseFirstTimerBatch();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(batchSizes).toEqual([3]);
      expect(writer.pendingCount).toBe(2);

      // Next timer interval flushes both trickle rows together in one batch
      await vi.advanceTimersByTimeAsync(100);
      expect(batchSizes).toEqual([3, 2]);
      expect(writer.pendingCount).toBe(0);

      await writer.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
