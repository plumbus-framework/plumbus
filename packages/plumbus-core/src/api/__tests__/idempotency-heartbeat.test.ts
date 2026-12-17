import { describe, expect, it, vi } from 'vitest';
import type { IdempotencyStore } from '../idempotency.js';
import { executeIdempotently } from '../idempotent-execution.js';

describe('executeIdempotently lease heartbeat', () => {
  it('renews the lease while a slow execution runs and stops once it completes', async () => {
    vi.useFakeTimers();
    try {
      const renewLease = vi.fn().mockResolvedValue(true);
      const complete = vi.fn().mockResolvedValue(undefined);
      const release = vi.fn();
      const store: IdempotencyStore = {
        kind: 'database',
        heartbeatIntervalMs: 500,
        claim: vi.fn().mockResolvedValue({ status: 'new', token: 'tok-1' }),
        renewLease,
        complete,
        abort: vi.fn().mockResolvedValue(undefined),
        release,
      };

      let finish!: () => void;
      const run = executeIdempotently({
        store,
        key: 'k-1',
        payloadHash: 'h-1',
        principal: { userId: 'u1' },
        execute: () =>
          new Promise((resolve) => {
            finish = () => resolve({ success: true, data: { ok: true } });
          }),
      });

      await vi.advanceTimersByTimeAsync(1600);
      expect(renewLease).toHaveBeenCalledTimes(3);
      expect(renewLease).toHaveBeenCalledWith('k-1', { claimToken: 'tok-1' });

      finish();
      const outcome = await run;
      expect(outcome.kind).toBe('executed');
      expect(complete).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);

      // No renewals after completion.
      await vi.advanceTimersByTimeAsync(2000);
      expect(renewLease).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops renewing if the execution throws or if renewLease reports lost ownership', async () => {
    vi.useFakeTimers();
    try {
      const renewLease = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      const abort = vi.fn().mockResolvedValue(undefined);
      const store: IdempotencyStore = {
        kind: 'database',
        heartbeatIntervalMs: 250,
        claim: vi.fn().mockResolvedValue({ status: 'new', token: 'tok-2' }),
        renewLease,
        complete: vi.fn().mockResolvedValue(undefined),
        abort,
        release: vi.fn(),
      };

      let fail!: () => void;
      const run = executeIdempotently({
        store,
        key: 'k-2',
        payloadHash: 'h-2',
        principal: { userId: 'u1' },
        execute: () =>
          new Promise((_resolve, reject) => {
            fail = () => reject(new Error('boom'));
          }),
      });
      const handled = run.catch((err: unknown) => err);

      // 2 ticks → second returns false, stopping the timer even while execution still runs.
      await vi.advanceTimersByTimeAsync(1500);
      expect(renewLease).toHaveBeenCalledTimes(2);

      fail();
      expect(await handled).toBeInstanceOf(Error);
      expect(abort).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
