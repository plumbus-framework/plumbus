import { describe, expect, it, vi } from 'vitest';
import type { RedisClient } from '../../events/index.js';
import { createInMemoryQueue, createRedisQueue } from '../../events/index.js';
import {
  createFlowDelayedPromoter,
  FLOW_DELAYED_PROMOTE_SCRIPT,
  FLOW_DELAYED_REMOVE_IF_DUE_SCRIPT,
  FLOW_DELAYED_RESTORE_IF_ABSENT_SCRIPT,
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
    async zscore(key, member) {
      const bucket = store.get(key);
      if (!bucket?.has(member)) return null;
      return bucket.get(member) ?? null;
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
    const evalSpy = vi.fn(
      async (script: string, options: { keys: string[]; arguments: string[] }) => {
        if (script === FLOW_DELAYED_REMOVE_IF_DUE_SCRIPT) {
          const bucket = client.store.get(options.keys[0] ?? '');
          const member = options.arguments[0] ?? '';
          const maxScore = Number(options.arguments[1]);
          const score = bucket?.get(member);
          if (score === undefined || score > maxScore) return 0;
          bucket?.delete(member);
          return 1;
        }
        return 0;
      },
    );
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
    expect(evalSpy.mock.calls.some(([script]) => script === FLOW_DELAYED_PROMOTE_SCRIPT)).toBe(
      false,
    );
    expect(published).toEqual(['exec-custom-1']);
    expect(client.store.get(flowDelayedKey(prefix))?.size).toBe(0);

    // Also verify a Redis queue with a mismatched prefix does not use the atomic Lua promote fast path
    await client.zadd?.(flowDelayedKey(prefix), past, 'exec-mismatch-1');
    const mismatchedQueue = createRedisQueue(client, { prefix: 'other:prefix:flows' });
    const mismatchedPublish = vi.spyOn(mismatchedQueue, 'publish');
    const mismatchedPromoter = createFlowDelayedPromoter({
      client,
      flowsPrefix: prefix,
      flowsQueue: mismatchedQueue,
    });

    expect(await mismatchedPromoter.promoteOnce()).toBe(1);
    expect(evalSpy.mock.calls.some(([script]) => script === FLOW_DELAYED_PROMOTE_SCRIPT)).toBe(
      false,
    );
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

  it('does not fall back from ZADD NX to unconditional ZADD on network, timeout, or WRONGTYPE errors', async () => {
    for (const errMsg of [
      'ECONNRESET',
      'Redis operation timed out',
      'WRONGTYPE Operation against a key holding the wrong kind of value',
    ]) {
      const client = mockRedisClient();
      const prefix = 'plumbus:test:flows';
      const delayedKey = flowDelayedKey(prefix);
      const past = Date.now() - 1_000;
      const newerDeadline = Date.now() + 300_000;
      await client.zadd?.(delayedKey, past, 'exec-1');

      const zaddCalls: Array<{ options?: { nx?: boolean } }> = [];
      const baseZadd = client.zadd?.bind(client);
      client.zadd = vi.fn(async (key, score, member, options) => {
        zaddCalls.push({ options });
        if (options?.nx) {
          throw new Error(errMsg);
        }
        return baseZadd ? baseZadd(key, score, member, options) : 0;
      });

      const failingQueue = {
        async publish() {
          // Concurrent reschedule writes a newer deadline directly into the store
          client.store.get(delayedKey)?.set('exec-1', newerDeadline);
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
      // Only the ZADD NX attempt ran; unconditional 3-arg ZADD was never called
      expect(zaddCalls).toEqual([{ options: { nx: true } }]);
      expect(client.store.get(delayedKey)?.get('exec-1')).toBe(newerDeadline);
    }
  });

  it('falls back to 3-arg ZADD only when ZADD NX fails with an unsupported-option or syntax/arity error', async () => {
    for (const errMsg of [
      'ERR syntax error',
      "ERR wrong number of arguments for 'zadd' command",
      'Unsupported option: nx',
    ]) {
      const client = mockRedisClient();
      const prefix = 'plumbus:test:flows';
      const delayedKey = flowDelayedKey(prefix);
      const past = Date.now() - 1_000;
      await client.zadd?.(delayedKey, past, 'exec-1');

      const zaddCalls: Array<{ options?: { nx?: boolean } }> = [];
      const baseZadd = client.zadd?.bind(client);
      client.zadd = vi.fn(async (key, score, member, options) => {
        zaddCalls.push({ options });
        if (options?.nx) {
          throw new Error(errMsg);
        }
        return baseZadd ? baseZadd(key, score, member) : 0;
      });

      const failingQueue = {
        async publish() {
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
      expect(zaddCalls).toEqual([{ options: { nx: true } }, { options: undefined }]);
      expect(client.store.get(delayedKey)?.has('exec-1')).toBe(true);
    }
  });

  it('does not remove a concurrently rescheduled future entry during fallback promotion (zscore and Lua paths)', async () => {
    const prefix = 'plumbus:test:flows';
    const delayedKey = flowDelayedKey(prefix);
    const past = Date.now() - 2_000;
    const futureDeadline = Date.now() + 120_000;

    // 1. No-eval client guarded by zscore
    const noEvalClient = mockRedisClient();
    await noEvalClient.zadd?.(delayedKey, past, 'exec-first');
    await noEvalClient.zadd?.(delayedKey, past + 1, 'exec-rescheduled');

    const publishedNoEval: string[] = [];
    const customQueueNoEval = {
      async publish(env: { payload: unknown }) {
        const id = (env.payload as { executionId: string }).executionId;
        publishedNoEval.push(id);
        if (id === 'exec-first') {
          // While promoting exec-first, another worker reschedules exec-rescheduled into the future
          await scheduleDelayedFlowWake({
            client: noEvalClient,
            flowsPrefix: prefix,
            executionId: 'exec-rescheduled',
            wakeAt: new Date(futureDeadline),
          });
        }
      },
      subscribe: () => () => {},
      close: async () => {},
    };

    const promoterNoEval = createFlowDelayedPromoter({
      client: noEvalClient,
      flowsPrefix: prefix,
      flowsQueue: customQueueNoEval,
    });

    expect(await promoterNoEval.promoteOnce()).toBe(1);
    expect(publishedNoEval).toEqual(['exec-first']);
    expect(noEvalClient.store.get(delayedKey)?.get('exec-rescheduled')).toBe(futureDeadline);

    // 2. Client with eval (custom flowsQueue) guarded atomically by FLOW_DELAYED_REMOVE_IF_DUE_SCRIPT
    const evalClient = mockRedisClient();
    await evalClient.zadd?.(delayedKey, past, 'exec-first');
    await evalClient.zadd?.(delayedKey, past + 1, 'exec-rescheduled');
    evalClient.eval = vi.fn(
      async (script: string, options: { keys: string[]; arguments: string[] }) => {
        expect(script).toBe(FLOW_DELAYED_REMOVE_IF_DUE_SCRIPT);
        const bucket = evalClient.store.get(options.keys[0] ?? '');
        const member = options.arguments[0] ?? '';
        const maxScore = Number(options.arguments[1]);
        const score = bucket?.get(member);
        if (score === undefined || score > maxScore) return 0;
        bucket?.delete(member);
        return 1;
      },
    );

    const publishedEval: string[] = [];
    const customQueueEval = {
      async publish(env: { payload: unknown }) {
        const id = (env.payload as { executionId: string }).executionId;
        publishedEval.push(id);
        if (id === 'exec-first') {
          await scheduleDelayedFlowWake({
            client: evalClient,
            flowsPrefix: prefix,
            executionId: 'exec-rescheduled',
            wakeAt: new Date(futureDeadline),
          });
        }
      },
      subscribe: () => () => {},
      close: async () => {},
    };

    const promoterEval = createFlowDelayedPromoter({
      client: evalClient,
      flowsPrefix: prefix,
      flowsQueue: customQueueEval,
    });

    expect(await promoterEval.promoteOnce()).toBe(1);
    expect(publishedEval).toEqual(['exec-first']);
    expect(evalClient.store.get(delayedKey)?.get('exec-rescheduled')).toBe(futureDeadline);
  });

  describe('restore after a failed publish on clients with eval or without NX', () => {
    const prefix = 'plumbus:test:flows';
    const delayedKey = flowDelayedKey(prefix);

    function addEval(client: ReturnType<typeof mockRedisClient>, restoreError?: Error) {
      const scripts: string[] = [];
      client.eval = async (script, { keys, arguments: args }) => {
        scripts.push(script);
        const bucket = client.store.get(keys[0] ?? '');
        const member = args[0] ?? '';
        const score = Number(args[1]);
        const current = bucket?.get(member);
        if (script === FLOW_DELAYED_REMOVE_IF_DUE_SCRIPT) {
          if (current === undefined || current > score) return 0;
          bucket?.delete(member);
          return 1;
        }
        expect(script).toBe(FLOW_DELAYED_RESTORE_IF_ABSENT_SCRIPT);
        if (restoreError) throw restoreError;
        if (current !== undefined) return 0;
        bucket?.set(member, score);
        return 1;
      };
      return scripts;
    }

    function promoterFailingAfter(client: RedisClient, beforeFailure: () => void = () => {}) {
      return createFlowDelayedPromoter({
        client,
        flowsPrefix: prefix,
        flowsQueue: {
          async publish() {
            beforeFailure();
            throw new Error('EPIPE');
          },
          subscribe: () => () => {},
          close: async () => {},
        },
      });
    }

    it('restores through Lua only, so a wrapper rejecting NX never overwrites a newer deadline', async () => {
      const client = mockRedisClient();
      const newer = Date.now() + 300_000;
      await client.zadd?.(delayedKey, Date.now() - 1_000, 'exec-1');
      const scripts = addEval(client);
      const zadd = vi.fn().mockRejectedValue(new Error('ERR syntax error'));
      client.zadd = zadd;

      const promoter = promoterFailingAfter(client, () => {
        client.store.get(delayedKey)?.set('exec-1', newer);
      });
      await expect(promoter.promoteOnce()).rejects.toThrow('EPIPE');

      expect(scripts).toEqual([
        FLOW_DELAYED_REMOVE_IF_DUE_SCRIPT,
        FLOW_DELAYED_RESTORE_IF_ABSENT_SCRIPT,
      ]);
      expect(zadd).not.toHaveBeenCalled();
      expect(client.store.get(delayedKey)?.get('exec-1')).toBe(newer);
    });

    it('restores an absent entry through Lua', async () => {
      const client = mockRedisClient();
      await client.zadd?.(delayedKey, Date.now() - 1_000, 'exec-1');
      addEval(client);

      await expect(promoterFailingAfter(client).promoteOnce()).rejects.toThrow('EPIPE');
      expect(client.store.get(delayedKey)?.has('exec-1')).toBe(true);
    });

    it('keeps the publish error and does not use a plain ZADD when the Lua restore fails', async () => {
      const client = mockRedisClient();
      await client.zadd?.(delayedKey, Date.now() - 1_000, 'exec-1');
      addEval(client, new Error('ERR syntax error'));
      const zadd = vi.fn(async () => 1);
      client.zadd = zadd;

      await expect(promoterFailingAfter(client).promoteOnce()).rejects.toThrow('EPIPE');
      expect(zadd).not.toHaveBeenCalled();
    });

    it('checks for a newer deadline before the plain ZADD on a client with neither eval nor NX', async () => {
      const client = mockRedisClient();
      const newer = Date.now() + 300_000;
      await client.zadd?.(delayedKey, Date.now() - 1_000, 'exec-1');
      const zadd = vi.fn(async (_key, _score, _member, options?: { nx?: boolean }) => {
        if (options?.nx) throw new Error('Unsupported option: nx');
        return 1;
      });
      client.zadd = zadd;

      const promoter = promoterFailingAfter(client, () => {
        client.store.get(delayedKey)?.set('exec-1', newer);
      });
      await expect(promoter.promoteOnce()).rejects.toThrow('EPIPE');
      expect(zadd).toHaveBeenCalledTimes(1);
      expect(client.store.get(delayedKey)?.get('exec-1')).toBe(newer);
    });
  });
});
