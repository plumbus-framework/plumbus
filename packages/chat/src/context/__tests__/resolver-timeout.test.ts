import { createTestContext } from '@plumbus/core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContextSource } from '../../types/context.js';
import { resolveContextSources } from '../resolver.js';

describe('C12 resolver timeout matrix', () => {
  const slow: ContextSource = {
    kind: 'static',
    id: 'slow',
    resolve: () =>
      new Promise(() => {
        /* never resolves */
      }),
  };

  afterEach(() => vi.useRealTimers());

  it('fails the turn when onError is fail and a source times out', async () => {
    await expect(
      resolveContextSources(
        createTestContext(),
        [slow],
        {
          sessionId: 's1',
          ordinal: 0,
          userId: 'u1',
          audience: 'user',
          locale: 'en',
          traceId: 't1',
          signal: AbortSignal.timeout(30_000),
        },
        { perSourceTimeoutMs: 20, onError: 'fail' },
      ),
    ).rejects.toThrow(/timed out/);
  });

  it('skips timed-out sources when onError is skip', async () => {
    vi.useFakeTimers();
    const fast: ContextSource = {
      kind: 'static',
      id: 'fast',
      resolve: async () => ({ items: [], sources: [], estimatedTokens: 0 }),
    };

    const promise = resolveContextSources(
      createTestContext(),
      [slow, fast],
      {
        sessionId: 's1',
        ordinal: 0,
        userId: 'u1',
        audience: 'user',
        locale: 'en',
        traceId: 't1',
        signal: AbortSignal.timeout(30_000),
      },
      { perSourceTimeoutMs: 50, onError: 'skip' },
    );

    await vi.advanceTimersByTimeAsync(60);
    const result = await promise;
    expect(result.items).toHaveLength(0);
  });

  it('warns when skipping a timed-out source', async () => {
    vi.useFakeTimers();
    const ctx = createTestContext();
    const warnSpy = vi.spyOn(ctx.logger, 'warn');

    const promise = resolveContextSources(
      ctx,
      [slow],
      {
        sessionId: 's1',
        ordinal: 0,
        userId: 'u1',
        audience: 'user',
        locale: 'en',
        traceId: 't1',
        signal: AbortSignal.timeout(30_000),
      },
      { perSourceTimeoutMs: 50, onError: 'skip' },
    );

    await vi.advanceTimersByTimeAsync(60);
    await promise;
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('slow'),
      expect.objectContaining({ sourceId: 'slow' }),
    );
  });

  it('propagates the per-source abort signal to source.resolve and clears timers on completion', async () => {
    vi.useFakeTimers();
    let observedSignal: AbortSignal | undefined;
    const slow: ContextSource = {
      kind: 'static',
      id: 'slow',
      resolve: (_ctx, turnCtx) => {
        observedSignal = turnCtx.signal;
        return new Promise(() => {
          /* never resolves */
        });
      },
    };
    const parent = new AbortController();
    const promise = resolveContextSources(
      createTestContext(),
      [slow],
      {
        sessionId: 's1',
        ordinal: 0,
        userId: 'u1',
        audience: 'user',
        locale: 'en',
        traceId: 't1',
        signal: parent.signal,
      },
      { perSourceTimeoutMs: 50, onError: 'skip' },
    );

    await vi.advanceTimersByTimeAsync(60);
    await promise;
    expect(observedSignal?.aborted).toBe(true);
    expect(parent.signal.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
