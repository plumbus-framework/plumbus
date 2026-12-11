import { describe, expect, it, vi } from 'vitest';
import { createVoiceSessionLifecycle } from '../session-lifecycle.js';

describe('createVoiceSessionLifecycle timer hygiene', () => {
  it('does not create any setInterval timer when neither timeout is configured', () => {
    vi.useFakeTimers();
    try {
      const lifecycle = createVoiceSessionLifecycle({});
      lifecycle.start();
      expect(vi.getTimerCount()).toBe(0);
      lifecycle.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears its interval on stop() and isolates throwing timeout callbacks', async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const onIdleTimeout = vi.fn().mockRejectedValue(new Error('socket already closed'));
      const lifecycle = createVoiceSessionLifecycle({
        idleTimeoutSeconds: 1,
        onIdleTimeout,
      });

      lifecycle.start();
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(1_250);
      expect(onIdleTimeout).toHaveBeenCalledTimes(1);

      lifecycle.stop();
      expect(vi.getTimerCount()).toBe(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      vi.useRealTimers();
    }
  });
});
