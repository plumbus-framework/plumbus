import { describe, expect, it } from 'vitest';
import { runWithConcurrency } from '../concurrency.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('runWithConcurrency', () => {
  it('caps in-flight workers to the concurrency limit', async () => {
    let inFlight = 0;
    let maxConcurrent = 0;
    const processed: number[] = [];

    await runWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      await sleep(5);
      processed.push(n);
      inFlight -= 1;
    });

    expect(maxConcurrent).toBe(3);
    expect(processed.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('halts scheduling new items on first error, waits for all in-flight workers to settle, and rethrows the first error without unhandled rejections', async () => {
    const started: number[] = [];
    const settled: number[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const err1 = new Error('boom-1');
    const err2 = new Error('boom-2');
    let caught: unknown;

    try {
      await runWithConcurrency([0, 1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
        started.push(item);
        if (item === 0) {
          await sleep(10);
          settled.push(item);
          throw err1;
        }
        if (item === 1) {
          await sleep(25);
          settled.push(item);
          throw err2;
        }
        if (item === 2) {
          await sleep(40);
          settled.push(item);
          return;
        }
        settled.push(item);
      });
    } catch (err) {
      caught = err;
    } finally {
      await sleep(10);
      process.off('unhandledRejection', onUnhandled);
    }

    // Rethrows the first error
    expect(caught).toBe(err1);
    // Only the initial 3 in-flight items started — items 3..7 were never scheduled after failure
    expect(started.sort((a, b) => a - b)).toEqual([0, 1, 2]);
    // All in-flight workers settled BEFORE runWithConcurrency rejected
    expect(settled.sort((a, b) => a - b)).toEqual([0, 1, 2]);
    // Zero unhandled rejections from the second failing in-flight worker
    expect(unhandled).toEqual([]);
  });

  it('rethrows falsy thrown values (undefined, 0) without losing the failure', async () => {
    for (const falsy of [undefined, 0]) {
      let rejected = false;
      let caught: unknown = Symbol('sentinel');
      try {
        await runWithConcurrency([1, 2, 3], 2, async (item) => {
          if (item === 1) throw falsy;
        });
      } catch (err) {
        rejected = true;
        caught = err;
      }
      expect(rejected).toBe(true);
      expect(caught).toBe(falsy);
    }
  });
});
