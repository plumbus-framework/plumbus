import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventEnvelope } from '../../types/event.js';
import {
  createInMemoryQueue,
  createRedisQueue,
  leaseRenewalIntervalMs,
  type RedisClient,
  RedisQueueScripts,
} from '../queue.js';

function makeEnvelope(overrides?: Partial<EventEnvelope>): EventEnvelope {
  return {
    id: 'evt-1',
    eventType: 'order.created',
    version: '1',
    occurredAt: new Date(),
    actor: 'user-1',
    correlationId: 'corr-1',
    payload: { orderId: '123' },
    ...overrides,
  };
}

describe('InMemoryQueue', () => {
  it('delivers published events to subscribers', async () => {
    const queue = createInMemoryQueue();
    const received: EventEnvelope[] = [];
    queue.subscribe(async (e) => {
      received.push(e);
    });

    await queue.publish(makeEnvelope());
    expect(received).toHaveLength(1);
    expect(received[0]?.id).toBe('evt-1');
  });

  it('delivers to multiple subscribers', async () => {
    const queue = createInMemoryQueue();
    const a: string[] = [];
    const b: string[] = [];
    queue.subscribe(async (e) => {
      a.push(e.id);
    });
    queue.subscribe(async (e) => {
      b.push(e.id);
    });

    await queue.publish(makeEnvelope());
    expect(a).toEqual(['evt-1']);
    expect(b).toEqual(['evt-1']);
  });

  it('unsubscribe removes handler', async () => {
    const queue = createInMemoryQueue();
    const received: string[] = [];
    const unsub = queue.subscribe(async (e) => {
      received.push(e.id);
    });
    unsub();

    await queue.publish(makeEnvelope());
    expect(received).toEqual([]);
  });

  it('throws on publish after close', async () => {
    const queue = createInMemoryQueue();
    await queue.close();
    await expect(queue.publish(makeEnvelope())).rejects.toThrow('closed');
  });

  it('throws on subscribe after close', async () => {
    const queue = createInMemoryQueue();
    await queue.close();
    expect(() => queue.subscribe(async () => {})).toThrow('closed');
  });

  it('swallows subscriber errors without affecting others', async () => {
    const queue = createInMemoryQueue();
    const received: string[] = [];
    queue.subscribe(async () => {
      throw new Error('boom');
    });
    queue.subscribe(async (e) => {
      received.push(e.id);
    });

    await queue.publish(makeEnvelope());
    expect(received).toEqual(['evt-1']);
  });

  it('prunes settled delivery promises across many publishes and drains cleanly on close()', async () => {
    const queue = createInMemoryQueue();
    let count = 0;
    queue.subscribe(async () => {
      count += 1;
    });

    for (let i = 0; i < 2000; i++) {
      await queue.publish(makeEnvelope({ id: `evt-${i}` }));
    }
    await queue.close();
    expect(count).toBe(2000);
  });
});

// Minimal Redis client over in-memory lists so the lease-renewal timer,
// batch claiming, drain-while-full, backoff, and shutdown can be tested
// without a live Redis server.
function createFakeRedisClient(): RedisClient & {
  renewCount: () => number;
  claimBatchCalls: () => number[];
  failNextEval: (count: number) => void;
  failNextLrem: (count: number) => void;
  lists: Map<string, string[]>;
} {
  const lists = new Map<string, string[]>();
  let renews = 0;
  const batchLimits: number[] = [];
  let evalFailuresRemaining = 0;
  let lremFailuresRemaining = 0;
  const list = (key: string): string[] => {
    let entries = lists.get(key);
    if (!entries) {
      entries = [];
      lists.set(key, entries);
    }
    return entries;
  };
  return {
    lists,
    async lpush(key, ...values) {
      list(key).unshift(...values);
      return values.length;
    },
    async lrem(key, count, value) {
      if (lremFailuresRemaining > 0) {
        lremFailuresRemaining--;
        throw new Error('Redis connection dropped on LREM');
      }
      const entries = list(key);
      let removed = 0;
      while (removed < count) {
        const index = entries.indexOf(value);
        if (index === -1) break;
        entries.splice(index, 1);
        removed++;
      }
      return removed;
    },
    async lrange(key, start, stop) {
      return list(key).slice(start, stop === -1 ? undefined : stop + 1);
    },
    async eval(script, options) {
      if (evalFailuresRemaining > 0) {
        evalFailuresRemaining--;
        throw new Error('Redis connection dropped on EVAL');
      }
      const keys = options.keys.map(list);
      if (script === RedisQueueScripts.claim) {
        const pending = keys[0];
        const processing = keys[1];
        if (!pending || !processing) throw new Error('missing claim keys');
        const raw = pending.at(-1);
        if (raw === undefined) return null;
        const wrapped = JSON.stringify({
          envelope: raw,
          dequeuedAt: Date.now(),
          deliveryId: options.arguments[1],
        });
        processing.unshift(wrapped);
        pending.pop();
        return wrapped;
      }
      if (script === RedisQueueScripts.claimBatch) {
        const pending = keys[0];
        const processing = keys[1];
        if (!pending || !processing) throw new Error('missing claimBatch keys');
        const limit = Number(options.arguments[0]) || 0;
        batchLimits.push(limit);
        const deliveryPrefix = options.arguments[1] ?? '';
        const now = Date.now();
        const claimed: string[] = [];
        for (let i = 1; i <= limit; i++) {
          const raw = pending.at(-1);
          if (raw === undefined) break;
          const wrapped = JSON.stringify({
            envelope: raw,
            dequeuedAt: now,
            deliveryId: `${deliveryPrefix}:${i}`,
          });
          processing.unshift(wrapped);
          pending.pop();
          claimed.push(wrapped);
        }
        return claimed;
      }
      if (script === RedisQueueScripts.renew) {
        const processing = keys[0];
        if (!processing) throw new Error('missing renew key');
        const raw = options.arguments[0];
        const index = processing.indexOf(raw);
        if (typeof raw !== 'string' || index === -1) return 0;
        renews++;
        const updated = JSON.stringify({
          ...(JSON.parse(raw) as Record<string, unknown>),
          dequeuedAt: Date.now(),
        });
        processing[index] = updated;
        return updated;
      }
      if (script === RedisQueueScripts.reclaim) {
        const processing = keys[0];
        const pending = keys[1];
        if (!processing || !pending) return 0;
        const timeout = Number(options.arguments[0]);
        const now = Date.now();
        const kept: string[] = [];
        let moved = 0;
        for (const entry of processing) {
          const decoded = JSON.parse(entry) as { envelope?: string; dequeuedAt?: number };
          if (!decoded.dequeuedAt || now - decoded.dequeuedAt >= timeout) {
            pending.unshift(decoded.envelope ?? entry);
            moved++;
          } else {
            kept.push(entry);
          }
        }
        if (moved > 0) {
          processing.length = 0;
          processing.push(...kept);
        }
        return moved;
      }
      throw new Error('unexpected queue script');
    },
    async quit() {},
    renewCount: () => renews,
    claimBatchCalls: () => [...batchLimits],
    failNextEval: (count: number) => {
      evalFailuresRemaining = count;
    },
    failNextLrem: (count: number) => {
      lremFailuresRemaining = count;
    },
  };
}

describe('RedisQueue lease renewal', () => {
  const NEVER_RECLAIM_SEC = 10 * 365 * 24 * 60 * 60;

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('keeps the renewal interval within the Node timer cap', () => {
    expect(leaseRenewalIntervalMs(30_000)).toBe(10_000);
    expect(leaseRenewalIntervalMs(90)).toBe(30);
    expect(leaseRenewalIntervalMs(3)).toBe(1);
    // A 30-day visibility timeout still renews every 10 days.
    expect(leaseRenewalIntervalMs(30 * 24 * 60 * 60 * 1000)).toBe(10 * 24 * 60 * 60 * 1000);
    // Intervals above 2^31 - 1 ms overflow Node timers, which then fire every 1 ms.
    expect(leaseRenewalIntervalMs(NEVER_RECLAIM_SEC * 1000)).toBe(2 ** 31 - 1);
    expect(leaseRenewalIntervalMs(3 * 2 ** 31)).toBe(2 ** 31 - 1);
  });

  it('renews a huge visibility timeout at a bounded cadence instead of every 1 ms', async () => {
    const client = createFakeRedisClient();
    const queue = createRedisQueue(client, {
      prefix: 'renewal',
      ownsClient: false,
      pollIntervalMs: 60 * 60 * 1000,
      visibilityTimeoutSec: NEVER_RECLAIM_SEC,
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    queue.subscribe(() => gate);
    await queue.publish(makeEnvelope());
    // First poll claims the message; the handler stays in flight.
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(client.renewCount()).toBe(0);
    // With the old unclamped interval (10 years / 3 ≈ 105 billion ms) no renewal
    // would ever fire; with the clamp it runs at most once per ~24.8 days.
    await vi.advanceTimersByTimeAsync(50 * 24 * 60 * 60 * 1000);
    expect(client.renewCount()).toBe(2);
    release();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(await client.lrange('renewal:processing', 0, -1)).toEqual([]);
    await queue.close();
  });

  it('drains full batches continuously without waiting another pollIntervalMs', async () => {
    const client = createFakeRedisClient();
    const queue = createRedisQueue(client, {
      prefix: 'batch',
      ownsClient: false,
      pollIntervalMs: 1000,
      maxBatchPerTick: 3,
      concurrency: 3,
    });
    const received: string[] = [];
    queue.subscribe(async (envelope) => {
      received.push(envelope.id);
    });

    for (let i = 1; i <= 5; i++) {
      await queue.publish(makeEnvelope({ id: `evt-${i}` }));
    }

    // First poll tick drains up to maxBatchPerTick (3), then immediately schedules the next drain.
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual(['evt-1', 'evt-2', 'evt-3']);

    // Immediate drain runs right away without waiting another 1000ms pollIntervalMs.
    await vi.advanceTimersByTimeAsync(1);
    expect(received).toEqual(['evt-1', 'evt-2', 'evt-3', 'evt-4', 'evt-5']);
    expect(client.claimBatchCalls()).toEqual([3, 3]);
    expect(await client.lrange('batch:processing', 0, -1)).toEqual([]);

    await queue.close();
  });

  it('delivers messages concurrently up to configured concurrency with independent lease renewals', async () => {
    const client = createFakeRedisClient();
    const queue = createRedisQueue(client, {
      prefix: 'concurrent',
      ownsClient: false,
      pollIntervalMs: 100,
      maxBatchPerTick: 8,
      concurrency: 4,
      visibilityTimeoutSec: 3,
    });

    let inFlight = 0;
    let peakInFlight = 0;
    const resolvers: Array<() => void> = [];
    const received: string[] = [];

    queue.subscribe(async (envelope) => {
      received.push(envelope.id);
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise<void>((resolve) => {
        resolvers.push(() => {
          inFlight -= 1;
          resolve();
        });
      });
    });

    for (let i = 1; i <= 6; i++) {
      await queue.publish(makeEnvelope({ id: `evt-${i}` }));
    }

    // First poll claims 4 concurrently (chunkSize = min(8, 4)).
    await vi.advanceTimersByTimeAsync(100);
    expect(peakInFlight).toBe(4);
    expect(inFlight).toBe(4);

    // Advance 1s (visibilityTimeoutMs / 3) so all 4 in-flight messages renew their leases.
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.renewCount()).toBe(4);

    // Release first wave of 4 -> second wave of 2 starts immediately within the same tick.
    while (resolvers.length > 0) resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(inFlight).toBe(2);

    // Release remaining 2 -> all 6 acked cleanly.
    while (resolvers.length > 0) resolvers.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(received).toHaveLength(6);
    expect(await client.lrange('concurrent:processing', 0, -1)).toEqual([]);

    await queue.close();
  });

  it('backs off cleanly on Redis errors mid-batch without tight-looping and recovers unacked messages', async () => {
    const client = createFakeRedisClient();
    const logger = { warn: vi.fn(), error: vi.fn() };
    const queue = createRedisQueue(client, {
      prefix: 'backoff',
      ownsClient: false,
      pollIntervalMs: 100,
      reclaimIntervalMs: 100,
      visibilityTimeoutSec: 1,
      maxBatchPerTick: 2,
      concurrency: 2,
      logger,
    });
    const received: string[] = [];
    queue.subscribe(async (envelope) => {
      received.push(envelope.id);
    });

    for (let i = 1; i <= 4; i++) {
      await queue.publish(makeEnvelope({ id: `evt-${i}` }));
    }

    // Drop Redis on the first LREM (mid-batch after delivery of evt-1 & evt-2).
    client.failNextLrem(1);
    await vi.advanceTimersByTimeAsync(100);
    // One of the two messages failed to ack and remains safely in :processing for reclaim.
    expect(await client.lrange('backoff:processing', 0, -1)).toHaveLength(1);
    // Drain stopped immediately instead of tight-looping into evt-3 & evt-4.
    expect(received).toEqual(['evt-1', 'evt-2']);
    expect(logger.error).toHaveBeenCalledTimes(1);

    // Advance past visibilityTimeout (1s) so reclaim moves the unacked message back and all drain.
    await vi.advanceTimersByTimeAsync(1500);
    expect(await client.lrange('backoff:pending', 0, -1)).toEqual([]);
    expect(await client.lrange('backoff:processing', 0, -1)).toEqual([]);
    expect(new Set(received)).toEqual(new Set(['evt-1', 'evt-2', 'evt-3', 'evt-4']));

    await queue.close();
  });

  it('waits for concurrent in-flight handlers during close() and leaves zero timers behind', async () => {
    const client = createFakeRedisClient();
    const queue = createRedisQueue(client, {
      prefix: 'shutdown',
      ownsClient: false,
      pollIntervalMs: 50,
      maxBatchPerTick: 2,
      concurrency: 2,
      visibilityTimeoutSec: 1,
      shutdownTimeoutMs: 500,
    });

    const resolvers: Array<() => void> = [];
    const completed: string[] = [];
    queue.subscribe(async (envelope) => {
      await new Promise<void>((resolve) => {
        resolvers.push(() => {
          completed.push(envelope.id);
          resolve();
        });
      });
    });

    for (let i = 1; i <= 6; i++) {
      await queue.publish(makeEnvelope({ id: `evt-${i}` }));
    }

    await vi.advanceTimersByTimeAsync(50);
    expect(resolvers).toHaveLength(2);

    let closed = false;
    const closePromise = queue.close().then(() => {
      closed = true;
    });
    // Still waiting for the 2 in-flight handlers before shutdownTimeoutMs.
    await vi.advanceTimersByTimeAsync(100);
    expect(closed).toBe(false);

    // Finish in-flight handlers -> close completes promptly without draining the remaining 4.
    while (resolvers.length > 0) resolvers.shift()?.();
    await closePromise;
    expect(closed).toBe(true);
    expect(completed).toEqual(['evt-1', 'evt-2']);
    expect(await client.lrange('shutdown:processing', 0, -1)).toEqual([]);
    expect(await client.lrange('shutdown:pending', 0, -1)).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects invalid concurrency values', () => {
    const client = createFakeRedisClient();
    expect(() => createRedisQueue(client, { concurrency: 0 })).toThrow('concurrency');
    expect(() => createRedisQueue(client, { concurrency: -4 })).toThrow('concurrency');
    expect(() => createRedisQueue(client, { concurrency: Number.NaN })).toThrow('concurrency');
  });
});
