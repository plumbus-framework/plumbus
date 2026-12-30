import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventEnvelope } from '../../types/event.js';
import {
  createInMemoryQueue,
  createRedisQueue,
  getAttemptedPublishCount,
  getConfirmedPublishedCount,
  isAmbiguousPublishError,
  leaseRenewalIntervalMs,
  QueueBatchPublishError,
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

  it('publishMany delivers multiple envelopes in FIFO order to all subscribers', async () => {
    const queue = createInMemoryQueue();
    const receivedA: string[] = [];
    const receivedB: string[] = [];
    queue.subscribe(async (e) => {
      receivedA.push(e.id);
    });
    queue.subscribe(async (e) => {
      receivedB.push(e.id);
    });

    await queue.publishMany?.([
      makeEnvelope({ id: 'evt-1' }),
      makeEnvelope({ id: 'evt-2' }),
      makeEnvelope({ id: 'evt-3' }),
    ]);
    await queue.close();

    expect(receivedA).toEqual(['evt-1', 'evt-2', 'evt-3']);
    expect(receivedB).toEqual(['evt-1', 'evt-2', 'evt-3']);
  });

  it('publishMany throws after close and no-ops on empty array while open', async () => {
    const queue = createInMemoryQueue();
    const received: string[] = [];
    queue.subscribe(async (e) => {
      received.push(e.id);
    });
    await queue.publishMany?.([]);
    expect(received).toEqual([]);
    await queue.close();
    await expect(queue.publishMany?.([makeEnvelope()])).rejects.toThrow('closed');
  });
});

// Minimal Redis client over in-memory lists so the lease-renewal timer,
// batch claiming, drain-while-full, backoff, publishMany, and shutdown can be
// tested without a live Redis server.
function createFakeRedisClient(): RedisClient & {
  renewCount: () => number;
  lpushCalls: () => number;
  claimBatchCalls: () => number[];
  failNextEval: (count: number) => void;
  failNextLrem: (count: number) => void;
  lists: Map<string, string[]>;
} {
  const lists = new Map<string, string[]>();
  let renews = 0;
  let lpushCount = 0;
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
      lpushCount++;
      const entries = list(key);
      // Match Redis LPUSH semantics: push left-to-right onto head of list.
      for (const value of values) {
        entries.unshift(value);
      }
      return entries.length;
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
    lpushCalls: () => lpushCount,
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

  it('publishMany pushes a batch in a single LPUSH while preserving FIFO dequeue order', async () => {
    const client = createFakeRedisClient();
    const queue = createRedisQueue(client, {
      prefix: 'batch-pub',
      ownsClient: false,
      pollIntervalMs: 1000,
      maxBatchPerTick: 10,
    });
    const received: string[] = [];
    queue.subscribe(async (envelope) => {
      received.push(envelope.id);
    });

    await queue.publishMany?.([
      makeEnvelope({ id: 'evt-1' }),
      makeEnvelope({ id: 'evt-2' }),
      makeEnvelope({ id: 'evt-3' }),
    ]);
    expect(client.lpushCalls()).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual(['evt-1', 'evt-2', 'evt-3']);

    // Empty batch does not issue an LPUSH
    await queue.publishMany?.([]);
    expect(client.lpushCalls()).toBe(1);

    await queue.close();
    await expect(queue.publishMany?.([makeEnvelope()])).rejects.toThrow('Queue is closed');
  });

  it('publishMany rejects atomically without partial LPUSH when serialization fails', async () => {
    const client = createFakeRedisClient();
    const queue = createRedisQueue(client, {
      prefix: 'batch-poison',
      ownsClient: false,
    });
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(
      queue.publishMany?.([
        makeEnvelope({ id: 'evt-ok' }),
        makeEnvelope({ id: 'evt-bad', payload: circular }),
      ]),
    ).rejects.toThrow();
    expect(client.lpushCalls()).toBe(0);
    expect(await client.lrange('batch-poison:pending', 0, -1)).toEqual([]);

    await queue.close();
  });

  it('publishMany chunks batches over 500 envelopes while preserving FIFO order', async () => {
    const client = createFakeRedisClient();
    const queue = createRedisQueue(client, {
      prefix: 'batch-chunk',
      ownsClient: false,
      pollIntervalMs: 1000,
      maxBatchPerTick: 1000,
    });
    const received: string[] = [];
    queue.subscribe(async (envelope) => {
      received.push(envelope.id);
    });

    const envelopes = Array.from({ length: 550 }, (_, i) => makeEnvelope({ id: `evt-${i}` }));
    await queue.publishMany?.(envelopes);
    expect(client.lpushCalls()).toBe(2);

    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toHaveLength(550);
    expect(received[0]).toBe('evt-0');
    expect(received[549]).toBe('evt-549');

    await queue.close();
  });

  it('reports durable flag accurately on in-memory vs redis queues', async () => {
    const mem = createInMemoryQueue();
    const client = createFakeRedisClient();
    const redis = createRedisQueue(client, { prefix: 'durable-flag', ownsClient: false });
    expect(mem.durable).toBe(false);
    expect(redis.durable).toBe(true);
    await mem.close();
    await redis.close();
  });

  it('publishMany reports confirmed prefix count in QueueBatchPublishError when chunk 2 rejects', async () => {
    const client = createFakeRedisClient();
    const baseLpush = client.lpush.bind(client);
    let call = 0;
    client.lpush = async (key, ...values) => {
      call++;
      if (call === 2) {
        const err = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
        throw err;
      }
      return baseLpush(key, ...values);
    };
    const queue = createRedisQueue(client, {
      prefix: 'batch-partial-fail',
      ownsClient: false,
    });

    const envelopes = Array.from({ length: 620 }, (_, i) => makeEnvelope({ id: `evt-${i}` }));
    let caught: unknown;
    try {
      await queue.publishMany?.(envelopes);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(QueueBatchPublishError);
    expect((caught as QueueBatchPublishError).publishedCount).toBe(500);
    expect((caught as QueueBatchPublishError).attemptedCount).toBe(620);
    expect(getConfirmedPublishedCount(caught, envelopes.length)).toBe(500);
    expect(getAttemptedPublishCount(caught, envelopes.length, 500)).toBe(620);
    expect(isAmbiguousPublishError(caught)).toBe(true);
    // Chunk 1 (500 envelopes) is already stored in Redis.
    expect(await client.lrange('batch-partial-fail:pending', 0, -1)).toHaveLength(500);

    await queue.close();
  });

  it('publishMany reports attemptedCount = 500 when chunk 1 times out on a 620-envelope batch', async () => {
    const client = createFakeRedisClient();
    client.lpush = async () => {
      throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    };
    const queue = createRedisQueue(client, {
      prefix: 'batch-chunk1-fail',
      ownsClient: false,
    });

    const envelopes = Array.from({ length: 620 }, (_, i) => makeEnvelope({ id: `evt-${i}` }));
    let caught: unknown;
    try {
      await queue.publishMany?.(envelopes);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(QueueBatchPublishError);
    expect((caught as QueueBatchPublishError).publishedCount).toBe(0);
    expect((caught as QueueBatchPublishError).attemptedCount).toBe(500);
    expect(getConfirmedPublishedCount(caught, envelopes.length)).toBe(0);
    expect(getAttemptedPublishCount(caught, envelopes.length, 0)).toBe(500);
    expect(getAttemptedPublishCount(new Error('no boundary'), envelopes.length, 0)).toBe(620);

    await queue.close();
  });

  it('classifies ambiguous timeout/connection errors vs definite rejections', () => {
    expect(isAmbiguousPublishError(Object.assign(new Error('boom'), { code: 'ETIMEDOUT' }))).toBe(
      true,
    );
    expect(isAmbiguousPublishError(new Error('Command timed out after 5000ms'))).toBe(true);
    expect(isAmbiguousPublishError(new Error('ECONNRESET'))).toBe(true);
    expect(isAmbiguousPublishError(new Error('Socket closed unexpectedly'))).toBe(true);
    expect(isAmbiguousPublishError(new Error('poison payload rejected'))).toBe(false);
    expect(isAmbiguousPublishError(new TypeError('Converting circular structure to JSON'))).toBe(
      false,
    );
    expect(isAmbiguousPublishError(new Error('WRONGTYPE Operation against wrong key'))).toBe(false);
  });

  it('in-memory publishMany reports counts when a subscriber throws synchronously', async () => {
    const queue = createInMemoryQueue();
    const attempted: string[] = [];
    const cause = new Error('sync boom');
    queue.subscribe((envelope) => {
      attempted.push(envelope.id);
      if (envelope.id === 'evt-2') throw cause;
      return Promise.resolve();
    });

    await expect(
      queue.publishMany?.(['evt-1', 'evt-2', 'evt-3'].map((id) => makeEnvelope({ id }))),
    ).rejects.toMatchObject({
      name: 'QueueBatchPublishError',
      message: 'sync boom',
      publishedCount: 1,
      attemptedCount: 2,
      cause,
    });
    expect(attempted).toEqual(['evt-1', 'evt-2']);
    // A single publish still surfaces the original error, so the caller can retry it.
    await expect(queue.publish(makeEnvelope({ id: 'evt-2' }))).rejects.toBe(cause);
    await queue.close();
  });

  it('in-memory publishMany stops before the next envelope when shouldContinue turns false', async () => {
    const queue = createInMemoryQueue();
    const received: string[] = [];
    queue.subscribe(async (envelope) => {
      received.push(envelope.id);
    });

    await expect(
      queue.publishMany?.(
        ['evt-1', 'evt-2', 'evt-3'].map((id) => makeEnvelope({ id })),
        { shouldContinue: () => received.length < 2 },
      ),
    ).rejects.toMatchObject({ publishedCount: 2, attemptedCount: 2 });
    expect(received).toEqual(['evt-1', 'evt-2']);
    await queue.close();
  });

  it('Redis publishMany checks shouldContinue before every LPUSH chunk', async () => {
    const client = createFakeRedisClient();
    const queue = createRedisQueue(client, { prefix: 'batch-stop', ownsClient: false });
    const envelopes = Array.from({ length: 520 }, (_, i) => makeEnvelope({ id: `evt-${i}` }));

    await expect(
      queue.publishMany?.(envelopes, { shouldContinue: () => false }),
    ).rejects.toMatchObject({ publishedCount: 0, attemptedCount: 0 });
    expect(client.lpushCalls()).toBe(0);

    let caught: unknown;
    try {
      await queue.publishMany?.(envelopes, { shouldContinue: () => client.lpushCalls() < 1 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(QueueBatchPublishError);
    expect(caught).toMatchObject({ publishedCount: 500, attemptedCount: 500 });
    expect(isAmbiguousPublishError(caught)).toBe(false);
    expect(client.lpushCalls()).toBe(1);

    await queue.publishMany?.(envelopes, { shouldContinue: () => true });
    expect(client.lpushCalls()).toBe(3);
    await queue.close();
  });

  it('defaults Redis queue concurrency to 1, clears pollTimer on last unsubscribe, resets backoff on partial batch success, and keeps lease renewals alive during graceful close', async () => {
    const client = createFakeRedisClient();
    const queueDefault = createRedisQueue(client, {
      prefix: 'default-conc',
      pollIntervalMs: 100,
      ownsClient: false,
    });
    let inFlight = 0;
    let peak = 0;
    let count = 0;
    const unsub = queueDefault.subscribe(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      count += 1;
    });
    await queueDefault.publishMany?.([
      makeEnvelope({ id: 'c1' }),
      makeEnvelope({ id: 'c2' }),
      makeEnvelope({ id: 'c3' }),
    ]);
    await vi.advanceTimersByTimeAsync(100);
    expect(count).toBe(3);
    expect(peak).toBe(1);

    // Unsubscribe clears pollTimer (zero active timers) and allows clean resubscribe
    unsub();
    expect(vi.getTimerCount()).toBe(0);
    let resubCount = 0;
    const unsub2 = queueDefault.subscribe(async () => {
      resubCount += 1;
    });
    await queueDefault.publish(makeEnvelope({ id: 'c4' }));
    await vi.advanceTimersByTimeAsync(100);
    expect(resubCount).toBe(1);
    unsub2();
    await queueDefault.close();

    // Lease renewals stay active while an in-flight handler drains during graceful close()
    const client2 = createFakeRedisClient();
    const queueClose = createRedisQueue(client2, {
      prefix: 'graceful-renew',
      pollIntervalMs: 100,
      visibilityTimeoutSec: 0.3,
      shutdownTimeoutMs: 1000,
      ownsClient: false,
    });
    let releaseHandler!: () => void;
    const handlerGate = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    queueClose.subscribe(async () => {
      await handlerGate;
    });
    await queueClose.publish(makeEnvelope({ id: 'slow-1' }));
    await vi.advanceTimersByTimeAsync(100);
    const closing = queueClose.close();
    await vi.advanceTimersByTimeAsync(250);
    expect(client2.renewCount()).toBeGreaterThanOrEqual(2);
    releaseHandler();
    await closing;
  });

  it('resets poll backoff after partial batch progress and skips dispatch when close() runs mid-claim', async () => {
    // 1. Real failure injection: build up consecutive poll errors (backoff grows to 400ms+),
    //    then deliver 1 message before failing the next eval in the same poll loop.
    //    Because at least one message was drained, consecutiveErrors must reset so the
    //    next retry happens after base pollIntervalMs (100ms), not escalated backoff (800ms+).
    const client = createFakeRedisClient();
    const origEval = client.eval.bind(client);
    let evalCall = 0;
    client.eval = (async (script: string, options: { keys: string[]; arguments: string[] }) => {
      if (script === RedisQueueScripts.claim || script === RedisQueueScripts.claimBatch) {
        evalCall += 1;
        // Calls 1..3 fail -> failures climbs to 3 (next delay = 400ms)
        if (evalCall <= 3) {
          throw new Error(`transient redis failure #${evalCall}`);
        }
        // Call 4 succeeds (drains 1 message), call 5 fails immediately in the same drain loop
        if (evalCall === 5) {
          throw new Error('mid-batch transient failure');
        }
      }
      return origEval(script, options);
    }) as typeof client.eval;
    const queue = createRedisQueue(client, {
      prefix: 'backoff-reset',
      pollIntervalMs: 100,
      maxBatchPerTick: 10,
      ownsClient: false,
    });
    const delivered: string[] = [];

    queue.subscribe(async (env) => {
      delivered.push(env.id);
    });
    await queue.publishMany?.([makeEnvelope({ id: 'b1' }), makeEnvelope({ id: 'b2' })]);

    // Poll 1 fails at t=100 (backoff -> +100ms = t=200),
    // Poll 2 fails at t=200 (backoff -> +200ms = t=400),
    // Poll 3 fails at t=400 (backoff -> +400ms = t=800).
    await vi.advanceTimersByTimeAsync(750);
    expect(delivered).toEqual([]);
    // At t=800, call 4 drains 'b1' (resetting failures to 0) and call 5 fails mid-batch
    // (setting failures=1 -> next retry in +100ms at t=900, NOT +800ms at t=1600!).
    await vi.advanceTimersByTimeAsync(50);
    expect(delivered).toEqual(['b1']);
    await vi.advanceTimersByTimeAsync(100);
    expect(delivered).toEqual(['b1', 'b2']);
    await queue.close();

    // 2. Post-claim closed guard: if close() is called while claim is awaiting Redis,
    //    the late-resolving claimed message must NOT be dispatched to handlers.
    const client3 = createFakeRedisClient();
    const origEval3 = client3.eval.bind(client3);
    let releaseClaim!: () => void;
    const claimBlocked = new Promise<void>((resolve) => {
      releaseClaim = resolve;
    });
    let claimEntered!: () => void;
    const enteredClaim = new Promise<void>((resolve) => {
      claimEntered = resolve;
    });
    let intercepted = false;
    client3.eval = (async (script: string, options: { keys: string[]; arguments: string[] }) => {
      if (!intercepted && script === RedisQueueScripts.claim) {
        intercepted = true;
        claimEntered();
        await claimBlocked;
      }
      return origEval3(script, options);
    }) as typeof client3.eval;

    const queue3 = createRedisQueue(client3, {
      prefix: 'post-claim-close',
      pollIntervalMs: 50,
      ownsClient: false,
    });
    const receivedAfterClose: string[] = [];
    queue3.subscribe(async (env) => {
      receivedAfterClose.push(env.id);
    });
    await queue3.publish(makeEnvelope({ id: 'late-claim-1' }));
    await vi.advanceTimersByTimeAsync(50);
    await enteredClaim;

    const closing3 = queue3.close();
    releaseClaim();
    await closing3;
    expect(receivedAfterClose).toEqual([]);
  });
});
