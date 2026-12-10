export interface TurnTimeoutHandle {
  signal: AbortSignal;
  dispose(): void;
}

/**
 * Create a turn-scoped timeout signal linked to an optional parent signal.
 * Callers MUST invoke `dispose()` in a `finally` block to clear the timer and
 * detach the parent abort listener.
 */
export function createTurnTimeout(
  parent: AbortSignal | undefined,
  timeoutMs: number,
): TurnTimeoutHandle {
  const controller = new AbortController();
  let disposed = false;

  const onAbort = () => {
    dispose();
    if (!controller.signal.aborted) {
      controller.abort(parent?.reason);
    }
  };

  const timer = setTimeout(() => {
    dispose();
    if (!controller.signal.aborted) {
      const err = new Error(`Chat turn timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      controller.abort(err);
    }
  }, timeoutMs);
  timer.unref?.();

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    parent?.removeEventListener('abort', onAbort);
  }

  if (parent?.aborted) {
    onAbort();
  } else if (parent) {
    parent.addEventListener('abort', onAbort, { once: true });
  }

  return { signal: controller.signal, dispose };
}

export function withTurnTimeout(parent: AbortSignal, timeoutMs: number): AbortSignal {
  return createTurnTimeout(parent, timeoutMs).signal;
}
