import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineFlow } from '../../define/defineFlow.js';
import { FlowStepType } from '../../types/enums.js';
import { FlowRegistry } from '../registry.js';
import { computeNextRun, createFlowScheduler } from '../scheduler.js';

describe('scheduler lifecycle', () => {
  it('starts once and stops its timer', async () => {
    const db = { transaction: vi.fn(async () => []) };
    const scheduler = createFlowScheduler({
      db: db as any,
      registry: new FlowRegistry(),
      engine: { wake: vi.fn() } as any,
    });
    expect(scheduler.isRunning).toBe(false);
    scheduler.start();
    scheduler.start();
    expect(scheduler.isRunning).toBe(true);
    await scheduler.stop();
    expect(scheduler.isRunning).toBe(false);
  });
  it('shares an active poll and waits for it during shutdown', async () => {
    let release: (value: string[]) => void = () => {};
    const db = {
      transaction: vi.fn(
        () =>
          new Promise<string[]>((resolve) => {
            release = resolve;
          }),
      ),
    };
    const scheduler = createFlowScheduler({
      db: db as any,
      registry: new FlowRegistry(),
      engine: { wake: vi.fn() } as any,
    });
    const first = scheduler.poll();
    const second = scheduler.poll();
    expect(first).toBe(second);
    let stopped = false;
    const stop = scheduler.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release([]);
    await stop;
    expect(await first).toBe(0);
  });
  it('logs a failed poll with its reason and keeps polling', async () => {
    vi.useFakeTimers();
    try {
      const db = { transaction: vi.fn().mockRejectedValue(new Error('CONNECT_TIMEOUT')) };
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const scheduler = createFlowScheduler({
        db: db as any,
        registry: new FlowRegistry(),
        engine: { wake: vi.fn() } as any,
        logger,
        pollIntervalMs: 1_000,
      });
      scheduler.start();
      await vi.advanceTimersByTimeAsync(2_000);
      await scheduler.stop();
      expect(db.transaction).toHaveBeenCalledTimes(2);
      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(logger.error).toHaveBeenCalledWith(
        'Scheduler poll failed; durable ticks remain recoverable',
        { error: 'CONNECT_TIMEOUT' },
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('one cron implementation', () => {
  it.each([
    ['every:30m', 1800000],
    ['every:2h', 7200000],
    ['every:1d', 86400000],
  ])('supports %s', (cron, duration) => {
    const from = new Date('2025-01-01T00:00:00Z');
    expect(computeNextRun(cron as string, from).getTime() - from.getTime()).toBe(duration);
  });
  it.each([
    'not-a-cron',
    'every:0m',
    '5junk * * * *',
    '* * * * 9',
  ])('rejects %s instead of silently changing the schedule', (cron) => {
    expect(() => computeNextRun(cron, new Date())).toThrow();
  });
  it('uses the specified timezone across DST and accepts Sunday aliases', () => {
    expect(
      computeNextRun(
        '0 9 * * *',
        new Date('2026-03-07T15:00:00Z'),
        'America/New_York',
      ).toISOString(),
    ).toBe('2026-03-08T13:00:00.000Z');
    const from = new Date('2026-01-01T00:00:00Z');
    expect(computeNextRun('0 0 * * 7', from, 'UTC')).toEqual(
      computeNextRun('0 0 * * SUN', from, 'UTC'),
    );
    expect(() => computeNextRun('0 0 * * *', from, 'not/a-zone')).toThrow();
  });
});

describe('scheduler batching and drain behavior', () => {
  it('batch-inserts schedules in a single INSERT during initial syncSchedules()', async () => {
    const registry = new FlowRegistry();
    for (let i = 0; i < 25; i++) {
      registry.register(
        defineFlow({
          name: `batch-flow-${i}`,
          domain: 'test',
          input: z.object({}),
          schedule: { cron: `${i} * * * *`, timezone: 'UTC' },
          steps: [{ name: 'step_1', type: FlowStepType.Capability }],
        }),
      );
    }
    const insertedBatches: unknown[][] = [];
    const db = {
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          execute: vi.fn(async () => [{ now: new Date('2026-01-01T00:00:00Z') }]),
          select: vi.fn(() => ({ from: vi.fn(async () => []) })),
          insert: vi.fn(() => ({
            values: vi.fn((vals: unknown) => {
              const arr = Array.isArray(vals) ? vals : [vals];
              insertedBatches.push(arr);
              const returning = vi.fn(async () => arr.map((_, idx) => ({ id: `id-${idx}` })));
              return { onConflictDoNothing: vi.fn(() => ({ returning })), returning };
            }),
          })),
        };
        return fn(tx);
      }),
    };

    const scheduler = createFlowScheduler({
      db: db as any,
      registry,
      engine: { wake: vi.fn() } as any,
    });
    const count = await scheduler.syncSchedules();
    expect(count).toBe(25);
    expect(insertedBatches).toHaveLength(1);
    expect(insertedBatches[0]).toHaveLength(25);
  });

  it('drains more than 50 due schedules across consecutive batches in a single poll()', async () => {
    const total = 120;
    const registry = new FlowRegistry();
    const rows = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < total; i++) {
      const name = `due-flow-${i}`;
      registry.register(
        defineFlow({
          name,
          domain: 'test',
          input: z.object({}),
          schedule: { cron: `${i % 60} * * * *`, timezone: 'UTC', firstRun: 'immediate' },
          steps: [{ name: 'step_1', type: FlowStepType.Capability }],
        }),
      );
    }

    let txCount = 0;
    const db = {
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        txCount++;
        const seenInTx = new Set<string>();
        const tx = {
          execute: vi.fn(async () => [{ now: new Date('2026-01-01T12:00:00Z') }]),
          select: vi.fn(() => ({
            from: vi.fn(() => {
              const all = () => Promise.resolve(Array.from(rows.values()));
              return {
                then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
                  all().then(res, rej),
                where: vi.fn(() => ({
                  orderBy: vi.fn(() => ({
                    limit: vi.fn((lim: number) => ({
                      for: vi.fn(async () => {
                        const due: Record<string, unknown>[] = [];
                        for (const row of rows.values()) {
                          if (
                            !seenInTx.has(row.id as string) &&
                            row.nextRunAt instanceof Date &&
                            row.nextRunAt.getTime() <= Date.parse('2026-01-01T12:00:00Z')
                          ) {
                            due.push(row);
                            seenInTx.add(row.id as string);
                            if (due.length >= lim) break;
                          }
                        }
                        return due;
                      }),
                    })),
                  })),
                })),
              };
            }),
          })),
          insert: vi.fn(() => ({
            values: vi.fn((vals: unknown) => {
              const arr = (Array.isArray(vals) ? vals : [vals]) as Record<string, unknown>[];
              const ret: Array<{ id: string }> = [];
              for (const v of arr) {
                if (typeof v.flowName === 'string' && typeof v.cron === 'string') {
                  const id = `sched-${rows.size}`;
                  rows.set(v.flowName, {
                    id,
                    enabled: true,
                    removed: false,
                    revision: 1,
                    adoptedAt: new Date('2026-01-01T00:00:00Z'),
                    ...v,
                  });
                  ret.push({ id });
                } else {
                  ret.push({ id: (v.id as string) ?? 'tick-1' });
                }
              }
              const p = Promise.resolve(ret);
              const withRet = Object.assign(p, { returning: () => p });
              return Object.assign(withRet, { onConflictDoNothing: () => withRet });
            }),
          })),
          update: vi.fn(() => ({
            set: vi.fn((vals: Record<string, unknown>) => ({
              where: vi.fn(async () => {
                // Advance the first still-due row
                for (const row of rows.values()) {
                  if (
                    row.nextRunAt instanceof Date &&
                    row.nextRunAt.getTime() <= Date.parse('2026-01-01T12:00:00Z')
                  ) {
                    row.nextRunAt = vals.nextRunAt;
                    break;
                  }
                }
              }),
            })),
          })),
        };
        return fn(tx);
      }),
    };

    const wake = vi.fn(async () => {});
    const scheduler = createFlowScheduler({
      db: db as any,
      registry,
      engine: { wake } as any,
    });
    await scheduler.syncSchedules();
    for (const row of rows.values()) {
      row.nextRunAt = new Date('2026-01-01T11:00:00Z');
    }

    const txBeforePoll = txCount;
    const started = await scheduler.poll();
    expect(started).toBe(total);
    expect(wake).toHaveBeenCalledTimes(total);
    // 120 schedules drained in 3 transactions (50 + 50 + 20) in a single poll()
    expect(txCount - txBeforePoll).toBe(3);
  });
});
