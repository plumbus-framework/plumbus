import { describe, expect, it, vi } from 'vitest';
import { createInMemoryQueue, createRedisQueue } from '../../events/index.js';
import type { RedisClient } from '../../events/index.js';
import {
  createFlowDelayedPromoter,
  FLOW_DELAYED_PROMOTE_SCRIPT,
  flowDelayedKey,
  scheduleDelayedFlowWake,
} from '../flow-delayed.js';

function mockRedisClient(): RedisClient & {
  store: Map<string, Map<string, number>>;
} {
  const store = new Map<string, Map<string, number>>();
  return {
    store,
    lpush: vi.fn(async () => 0),
    lrem: vi.fn(async () => 0),
    lrange: vi.fn(async () => []),
    async zadd(key, score, member, options) {
      let bucket = store.get(key);
      if (!bucket) {
        bucket = new Map();
        store.set(key, bucket);
      }
      if (options?.nx && bucket.has(member)) return 0;
      bucket.set(member, score);
      return 1;
    },
    async zrangebyscore(key, min, max, options) {
      const bucket = store.get(key);
      if (!bucket) return [];
      const limit = options?.limit ?? 100;
      const due = [...bucket.entries()]
        .filter(([, score]) => score >= min && score <= max)
        .sort((a, b) => a[1] - b[1])
        .slice(0, limit)
        .map(([member]) => member);
      return due;
    },
    async zrem(key, member) {
      const bucket = store.get(key);
      if (!bucket?.has(member)) return 0;
      bucket.delete(member);
      return 1;
    },
    async quit() {
      return 'OK';
    },
  };
}

describe('flow-delayed', () => {
  it('schedules execution in delayed sorted set', async () => {
    const client = mockRedisClient();
    const prefix = 'plumbus:test:flows';
    const wakeAt = new Date(Date.now() + 60_000);
    await scheduleDelayedFlowWake({
      client,
      flowsPrefix: prefix,
      executionId: 'exec-1',
      wakeAt,
    });
    expect(client.store.get(flowDelayedKey(prefix))?.get('exec-1')).toBe(wakeAt.getTime());
  });

  it('promotes due executions to flows queue', async () => {
    const client = mockRedisClient();
    const prefix = 'plumbus:test:flows';
    const flowsQueue = createInMemoryQueue();
    const publishSpy = vi.spyOn(flowsQueue, 'publish');

    const past = Date.now() - 1000;
    await client.zadd(flowDelayedKey(prefix), past, 'exec-due');

    const promoter = createFlowDelayedPromoter({
      client,
      flowsPrefix: prefix,
      flowsQueue,
      pollIntervalMs: 60_000,
    });

    const promoted = await promoter.promoteOnce();
    expect(promoted).toBe(1);
    expect(publishSpy).toHaveBeenCalled();
    expect(client.store.get(flowDelayedKey(prefix))?.has('exec-due')).toBe(false);
  });

  it('does not promote future wakes', async () => {
    const client = mockRedisClient();
    const prefix = 'plumbus:test:flows';
    const flowsQueue = createInMemoryQueue();
    const future = Date.now() + 60_000;
    await client.zadd(flowDelayedKey(prefix), future, 'exec-future');

    const promoter = createFlowDelayedPromoter({
      client,
      flowsPrefix: prefix,
      flowsQueue,
    });

    expect(await promoter.promoteOnce()).toBe(0);
    expect(client.store.get(flowDelayedKey(prefix))?.has('exec-future')).toBe(true);
  });

  it('logs a failed promotion and keeps polling instead of rejecting', async () => {
    vi.useFakeTimers();
    try {
      const client = mockRedisClient();
      const zrangebyscore = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      client.zrangebyscore = zrangebyscore;
      const logger = { warn: vi.fn() };
      const prefix = 'plumbus:test:flows';
      const promoter = createFlowDelayedPromoter({
        client,
        flowsPrefix: prefix,
        flowsQueue: createInMemoryQueue(),
        pollIntervalMs: 1_000,
        logger,
      });

      promoter.start();
      await vi.advanceTimersByTimeAsync(1_000);
      promoter.stop();

      expect(zrangebyscore).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledWith(
        'Delayed flow wake promotion failed; retrying next tick',
        { error: 'ECONNREFUSED', delayedKey: flowDelayedKey(prefix) },
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips overlapping ticks while a promotion cycle is still in flight', async () => {
    vi.useFakeTimers();
    try {
      const client = mockRedisClient();
      let release!: () => void;
      const inFlightGate = new Promise<string[]>((resolve) => {
        release = () => resolve([]);
      });
      const zrangebyscore = vi.fn().mockImplementation(() => inFlightGate);
      client.zrangebyscore = zrangebyscore;

      const promoter = createFlowDelayedPromoter({
        client,
        flowsPrefix: 'plumbus:test:flows',
        flowsQueue: createInMemoryQueue(),
        pollIntervalMs: 100,
      });

      promoter.start();
      await vi.advanceTimersByTimeAsync(500);
      // Even after 5 interval ticks, only the initial in-flight call ran.
      expect(zrangebyscore).toHaveBeenCalledTimes(1);

      release();
      await vi.advanceTimersByTimeAsync(100);
      expect(zrangebyscore).toHaveBeenCalledTimes(2);
      promoter.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses atomic Lua eval when available and drains a full backlog in one promoteOnce()', async () => {
    const zset = new Map<string, number>();
    const pending: string[] = [];
    const past = Date.now() - 5_000;
    for (let i = 0; i < 125; i++) zset.set(`exec-${i}`, past - (125 - i));

    const evalSpy = vi.fn(
      async (script: string, options: { keys: string[]; arguments: string[] }) => {
        expect(script).toBe(FLOW_DELAYED_PROMOTE_SCRIPT);
        expect(options.keys).toEqual(['plumbus:test:flows:delayed', 'plumbus:test:flows:pending']);
        const maxScore = Number(options.arguments[0]);
        const limit = Number(options.arguments[1]);
        const occurredAt = options.arguments[2];
        const idPrefix = options.arguments[3];
        const due = [...zset.entries()]
          .filter(([, score]) => score <= maxScore)
          .sort((a, b) => a[1] - b[1])
          .slice(0, limit);
        for (let i = 0; i < due.length; i++) {
          const id = due[i]?.[0] ?? '';
          zset.delete(id);
          pending.unshift(
            JSON.stringify({
              id: `${idPrefix}-${i + 1}`,
              eventType: `flow.step.${id}`,
              version: '1',
              occurredAt,
              actor: 'system-flow-runner',
              correlationId: id,
              payload: { executionId: id },
            }),
          );
        }
        return due.length;
      },
    );

    const client: RedisClient = {
      lpush: vi.fn(async () => 0),
      lrem: vi.fn(async () => 0),
      lrange: vi.fn(async () => []),
      eval: evalSpy,
      quit: vi.fn(async () => 'OK'),
    };

    const flowsQueue = createRedisQueue(client, { prefix: 'plumbus:test:flows' });
    const promoter = createFlowDelayedPromoter({
      client,
      flowsPrefix: 'plumbus:test:flows',
      flowsQueue,
      batchSize: 50,
    });

    const promoted = await promoter.promoteOnce();
    expect(promoted).toBe(125);
    expect(evalSpy).toHaveBeenCalledTimes(3); // 50 + 50 + 25
    expect(zset.size).toBe(0);
    expect(pending).toHaveLength(125);
    const sample = JSON.parse(pending[0] ?? '{}') as Record<string, unknown>;
    expect(sample).toMatchObject({
      version: '1',
      actor: 'system-flow-runner',
    });
  });

  it('recovers cleanly with zero lost items when Redis drops mid-promotion', async () => {
    const zset = new Map<string, number>();
    const pending: string[] = [];
    const past = Date.now() - 5_000;
    for (let i = 0; i < 80; i++) zset.set(`exec-${i}`, past - (80 - i));

    let calls = 0;
    const client: RedisClient = {
      lpush: vi.fn(async () => 0),
      lrem: vi.fn(async () => 0),
      lrange: vi.fn(async () => []),
      eval: vi.fn(async (_script, options) => {
        calls++;
        if (calls === 2) throw new Error('ECONNRESET');
        const limit = Number(options.arguments[1]);
        const due = [...zset.entries()].sort((a, b) => a[1] - b[1]).slice(0, limit);
        for (const [id] of due) {
          zset.delete(id);
          pending.unshift(id);
        }
        return due.length;
      }),
      quit: vi.fn(async () => 'OK'),
    };

    const flowsQueue = createRedisQueue(client, { prefix: 'plumbus:test:flows' });
    const promoter = createFlowDelayedPromoter({
      client,
      flowsPrefix: 'plumbus:test:flows',
      flowsQueue,
      batchSize: 50,
    });

    await expect(promoter.promoteOnce()).rejects.toThrow('ECONNRESET');
    expect(pending).toHaveLength(50);
    expect(zset.size).toBe(30);

    expect(await promoter.promoteOnce()).toBe(30);
    expect(zset.size).toBe(0);
    expect(new Set(pending).size).toBe(80);
  });

  it('never bypasses a custom flowsQueue even when client.eval exists', async () => {
    const client = mockRedisClient();
    const evalSpy = vi.fn(async () => 0);
    client.eval = evalSpy;
    const prefix = 'plumbus:test:flows';
    const past = Date.now() - 1_000;
    await client.zadd?.(flowDelayedKey(prefix), past, 'exec-custom-1');

    const published: string[] = [];
    const customQueue = {
      async publish(env: { payload: unknown }) {
        published.push((env.payload as { executionId: string }).executionId);
      },
      subscribe: () => () => {},
      close: async () => {},
    };

    const promoter = createFlowDelayedPromoter({
      client,
      flowsPrefix: prefix,
      flowsQueue: customQueue,
    });

    expect(await promoter.promoteOnce()).toBe(1);
    expect(evalSpy).not.toHaveBeenCalled();
    expect(published).toEqual(['exec-custom-1']);
    expect(client.store.get(flowDelayedKey(prefix))?.size).toBe(0);

    // Also verify a Redis queue with a mismatched prefix does not use the atomic Lua fast path
    await client.zadd?.(flowDelayedKey(prefix), past, 'exec-mismatch-1');
    const mismatchedQueue = createRedisQueue(client, { prefix: 'other:prefix:flows' });
    const mismatchedPublish = vi.spyOn(mismatchedQueue, 'publish');
    const mismatchedPromoter = createFlowDelayedPromoter({
      client,
      flowsPrefix: prefix,
      flowsQueue: mismatchedQueue,
    });

    expect(await mismatchedPromoter.promoteOnce()).toBe(1);
    expect(evalSpy).not.toHaveBeenCalled();
    expect(mismatchedPublish).toHaveBeenCalledTimes(1);
  });

  it('preserves a concurrently rescheduled newer wake deadline via ZADD NX when fallback publish fails', async () => {
    const client = mockRedisClient();
    const prefix = 'plumbus:test:flows';
    const delayedKey = flowDelayedKey(prefix);
    const past = Date.now() - 1_000;
    const newerDeadline = Date.now() + 300_000;
    await client.zadd?.(delayedKey, past, 'exec-rescheduled');

    const failingQueue = {
      async publish() {
        // Another worker concurrently reschedules exec-rescheduled with a newer deadline
        await scheduleDelayedFlowWake({
          client,
          flowsPrefix: prefix,
          executionId: 'exec-rescheduled',
          wakeAt: new Date(newerDeadline),
        });
        throw new Error('EPIPE');
      },
      subscribe: () => () => {},
      close: async () => {},
    };

    const promoter = createFlowDelayedPromoter({
      client,
      flowsPrefix: prefix,
      flowsQueue: failingQueue,
    });

    await expect(promoter.promoteOnce()).rejects.toThrow('EPIPE');
    // ZADD NX preserved the newer deadline instead of overwriting it with `now`
    expect(client.store.get(delayedKey)?.get('exec-rescheduled')).toBe(newerDeadline);
  });

  it('restores item to ZSET in no-eval fallback when queue publish fails', async () => {
    const client = mockRedisClient();
    const prefix = 'plumbus:test:flows';
    const past = Date.now() - 1_000;
    await client.zadd?.(flowDelayedKey(prefix), past, 'exec-1');
    await client.zadd?.(flowDelayedKey(prefix), past + 1, 'exec-2');

    let failFirst = true;
    const published: string[] = [];
    const flakyQueue = {
      async publish(env: { payload: unknown }) {
        if (failFirst) {
          failFirst = false;
          throw new Error('EPIPE');
        }
        published.push((env.payload as { executionId: string }).executionId);
      },
      subscribe: () => () => {},
      close: async () => {},
    };

    const promoter = createFlowDelayedPromoter({
      client,
      flowsPrefix: prefix,
      flowsQueue: flakyQueue,
      batchSize: 10,
    });

    await expect(promoter.promoteOnce()).rejects.toThrow('EPIPE');
    // Both items remain safely in ZSET (exec-1 was restored after publish failed)
    expect(client.store.get(flowDelayedKey(prefix))?.size).toBe(2);

    expect(await promoter.promoteOnce()).toBe(2);
    expect(published.sort()).toEqual(['exec-1', 'exec-2']);
    expect(client.store.get(flowDelayedKey(prefix))?.size).toBe(0);
  });
});
