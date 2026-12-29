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

// Realistic in-memory Redis simulator supporting LIST, HASH, ZSET, and STRING
// keys plus operation telemetry so O(log M) ZSET+HASH processing scripts,
// rolling-upgrade legacy LIST drain, fencing, and error recovery can be tested
// thoroughly without a live Redis server.
interface SimStats {
  lrangeCalls: number;
  llenCalls: number;
  lremCalls: number;
  hsetCalls: number;
  hgetCalls: number;
  hmgetCalls: number;
  hdelCalls: number;
  zaddCalls: number;
  zremCalls: number;
  zscoreCalls: number;
  zrangebyscoreCalls: number;
  listItemsScanned: number;
  zsetItemsReturned: number;
  renewCount: number;
  ackCount: number;
}

interface SimulatedRedisClient extends RedisClient {
  eval: NonNullable<RedisClient['eval']>;
  stats: SimStats;
  resetStats: () => void;
  setString: (key: string, value: string) => void;
  hgetAll: (key: string) => Record<string, string>;
  hget: (key: string, field: string) => string | undefined;
  hlen: (key: string) => number;
  zscore: (key: string, member: string) => number | undefined;
  zsetSize: (key: string) => number;
  zaddSync: (key: string, score: number, member: string) => void;
  hsetSync: (key: string, field: string, value: string) => void;
  setFailNextEval: (err: Error | null) => void;
  renewCount: () => number;
}

function createSimulatedRedisClient(): SimulatedRedisClient {
  const lists = new Map<string, string[]>();
  const hashes = new Map<string, Map<string, string>>();
  const zsets = new Map<string, Map<string, number>>();
  const strings = new Map<string, string>();
  let failNextEval: Error | null = null;

  const stats: SimStats = {
    lrangeCalls: 0,
    llenCalls: 0,
    lremCalls: 0,
    hsetCalls: 0,
    hgetCalls: 0,
    hmgetCalls: 0,
    hdelCalls: 0,
    zaddCalls: 0,
    zremCalls: 0,
    zscoreCalls: 0,
    zrangebyscoreCalls: 0,
    listItemsScanned: 0,
    zsetItemsReturned: 0,
    renewCount: 0,
    ackCount: 0,
  };

  function keyType(key: string): 'none' | 'list' | 'hash' | 'zset' | 'string' {
    if (strings.has(key)) return 'string';
    const l = lists.get(key);
    if (l && l.length > 0) return 'list';
    const h = hashes.get(key);
    if (h && h.size > 0) return 'hash';
    const z = zsets.get(key);
    if (z && z.size > 0) return 'zset';
    return 'none';
  }

  function assertType(key: string, expected: 'list' | 'hash' | 'zset'): void {
    const kind = keyType(key);
    if (kind !== 'none' && kind !== expected) {
      throw new Error(`Queue key must be a ${expected}`);
    }
  }

  function getList(key: string): string[] {
    let entries = lists.get(key);
    if (!entries) {
      entries = [];
      lists.set(key, entries);
    }
    return entries;
  }

  function getHash(key: string): Map<string, string> {
    let map = hashes.get(key);
    if (!map) {
      map = new Map();
      hashes.set(key, map);
    }
    return map;
  }

  function getZSet(key: string): Map<string, number> {
    let map = zsets.get(key);
    if (!map) {
      map = new Map();
      zsets.set(key, map);
    }
    return map;
  }

  function lrangeInternal(key: string): string[] {
    stats.lrangeCalls++;
    const entries = getList(key).slice();
    stats.listItemsScanned += entries.length;
    return entries;
  }

  function llenInternal(key: string): number {
    stats.llenCalls++;
    return getList(key).length;
  }

  function lremInternal(key: string, count: number, value: string): number {
    stats.lremCalls++;
    const entries = getList(key);
    let removed = 0;
    while (removed < count) {
      const idx = entries.indexOf(value);
      stats.listItemsScanned += idx === -1 ? entries.length : idx + 1;
      if (idx === -1) break;
      entries.splice(idx, 1);
      removed++;
    }
    return removed;
  }

  function reclaimLegacyList(legacyKey: string, pendingKey: string, now: number, timeout: number) {
    if (llenInternal(legacyKey) === 0) return 0;
    const entries = lrangeInternal(legacyKey);
    const kept: string[] = [];
    let moved = 0;
    for (const entry of entries) {
      let decoded: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(entry) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          decoded = parsed as Record<string, unknown>;
        }
      } catch {
        decoded = null;
      }
      const wrapped = decoded !== null && typeof decoded.envelope === 'string';
      const dequeuedAt = wrapped ? Number(decoded.dequeuedAt) || 0 : 0;
      if (!dequeuedAt || dequeuedAt === 0 || now - dequeuedAt >= timeout) {
        getList(pendingKey).unshift(wrapped ? (decoded.envelope as string) : entry);
        moved++;
      } else {
        kept.push(entry);
      }
    }
    if (moved > 0) {
      lists.set(legacyKey, kept);
    }
    return moved;
  }

  return {
    stats,
    resetStats() {
      for (const k of Object.keys(stats) as Array<keyof SimStats>) {
        stats[k] = 0;
      }
    },
    setString(key, value) {
      strings.set(key, value);
    },
    hgetAll(key) {
      return Object.fromEntries(getHash(key).entries());
    },
    hget(key, field) {
      return getHash(key).get(field);
    },
    hlen(key) {
      return getHash(key).size;
    },
    zscore(key, member) {
      return getZSet(key).get(member);
    },
    zsetSize(key) {
      return getZSet(key).size;
    },
    zaddSync(key, score, member) {
      getZSet(key).set(member, score);
    },
    hsetSync(key, field, value) {
      getHash(key).set(field, value);
    },
    setFailNextEval(err) {
      failNextEval = err;
    },
    async lpush(key, ...values) {
      assertType(key, 'list');
      const target = getList(key);
      for (const v of values) target.unshift(v);
      return target.length;
    },
    async lrem(key, count, value) {
      assertType(key, 'list');
      return lremInternal(key, count, value);
    },
    async lrange(key, start, stop) {
      assertType(key, 'list');
      return getList(key).slice(start, stop === -1 ? undefined : stop + 1);
    },
    async llen(key) {
      assertType(key, 'list');
      return getList(key).length;
    },
    async zadd(key, score, member) {
      assertType(key, 'zset');
      const map = getZSet(key);
      const isNew = !map.has(member);
      map.set(member, score);
      return isNew ? 1 : 0;
    },
    async zrem(key, member) {
      assertType(key, 'zset');
      return getZSet(key).delete(member) ? 1 : 0;
    },
    async zcard(key) {
      assertType(key, 'zset');
      return getZSet(key).size;
    },
    async zrangebyscore(key, min, max, options) {
      assertType(key, 'zset');
      const entries = [...getZSet(key).entries()]
        .filter(([, score]) => score >= min && score <= max)
        .sort((a, b) => a[1] - b[1]);
      const limited = options?.limit != null ? entries.slice(0, options.limit) : entries;
      return limited.map(([member]) => member);
    },
    async eval(script, options) {
      if (failNextEval) {
        const err = failNextEval;
        failNextEval = null;
        throw err;
      }
      const { keys, arguments: args } = options;

      if (script === RedisQueueScripts.claim) {
        if (keys.length === 2) {
          const [pendingKey, legacyKey] = keys as [string, string];
          assertType(pendingKey, 'list');
          assertType(legacyKey, 'list');
          const pending = getList(pendingKey);
          const raw = pending.at(-1);
          if (raw === undefined) return null;
          const wrapped = JSON.stringify({
            envelope: raw,
            dequeuedAt: Date.now(),
            deliveryId: args[1],
          });
          getList(legacyKey).unshift(wrapped);
          pending.pop();
          return wrapped;
        }
        const [pendingKey, dataKey, expKey] = keys as [string, string, string];
        assertType(pendingKey, 'list');
        assertType(dataKey, 'hash');
        assertType(expKey, 'zset');
        const pending = getList(pendingKey);
        const raw = pending.at(-1);
        if (raw === undefined) return null;
        const deliveryId = args[1];
        if (!deliveryId) throw new Error('deliveryId is required');
        const now = Date.now();
        stats.hsetCalls++;
        getHash(dataKey).set(deliveryId, raw);
        stats.zaddCalls++;
        getZSet(expKey).set(deliveryId, now);
        pending.pop();
        return raw;
      }

      if (script === RedisQueueScripts.ack) {
        const [dataKey, expKey, legacyKey] = keys as [string, string, string | undefined];
        assertType(dataKey, 'hash');
        assertType(expKey, 'zset');
        if (legacyKey) assertType(legacyKey, 'list');
        const deliveryId = args[0] ?? '';
        const legacyTarget = args[1] ?? '';
        if (deliveryId) {
          stats.hdelCalls++;
          const removedData = getHash(dataKey).delete(deliveryId) ? 1 : 0;
          stats.zremCalls++;
          const removedExp = getZSet(expKey).delete(deliveryId) ? 1 : 0;
          if (removedData > 0 || removedExp > 0) {
            stats.ackCount++;
            return 1;
          }
        }
        if (legacyKey && llenInternal(legacyKey) > 0) {
          if (legacyTarget && lremInternal(legacyKey, 1, legacyTarget) > 0) {
            stats.ackCount++;
            return 1;
          }
          if (deliveryId) {
            for (const entry of lrangeInternal(legacyKey)) {
              try {
                const decoded = JSON.parse(entry) as Record<string, unknown>;
                if (decoded && typeof decoded === 'object' && decoded.deliveryId === deliveryId) {
                  lremInternal(legacyKey, 1, entry);
                  stats.ackCount++;
                  return 1;
                }
              } catch {
                /* malformed legacy entry */
              }
            }
          }
        }
        return 0;
      }

      if (script === RedisQueueScripts.nack) {
        const [dataKey, expKey, pendingKey, legacyKey] = keys as [
          string,
          string,
          string,
          string | undefined,
        ];
        assertType(dataKey, 'hash');
        assertType(expKey, 'zset');
        assertType(pendingKey, 'list');
        if (legacyKey) assertType(legacyKey, 'list');
        const deliveryId = args[0] ?? '';
        const legacyTarget = args[1] ?? '';
        if (deliveryId) {
          stats.hgetCalls++;
          const raw = getHash(dataKey).get(deliveryId);
          if (raw !== undefined) {
            getList(pendingKey).unshift(raw);
            stats.hdelCalls++;
            getHash(dataKey).delete(deliveryId);
            stats.zremCalls++;
            getZSet(expKey).delete(deliveryId);
            return 1;
          }
        }
        if (legacyKey && llenInternal(legacyKey) > 0) {
          for (const entry of lrangeInternal(legacyKey)) {
            let matched = Boolean(legacyTarget && entry === legacyTarget);
            let decoded: Record<string, unknown> | null = null;
            if (!matched && deliveryId) {
              try {
                const parsed = JSON.parse(entry) as unknown;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  decoded = parsed as Record<string, unknown>;
                  if (decoded.deliveryId === deliveryId) matched = true;
                }
              } catch {
                /* malformed */
              }
            }
            if (matched) {
              if (!decoded) {
                try {
                  const parsed = JSON.parse(entry) as unknown;
                  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    decoded = parsed as Record<string, unknown>;
                  }
                } catch {
                  decoded = null;
                }
              }
              const payload =
                decoded && typeof decoded.envelope === 'string' ? decoded.envelope : entry;
              getList(pendingKey).unshift(payload);
              lremInternal(legacyKey, 1, entry);
              return 1;
            }
          }
        }
        return 0;
      }

      if (script === RedisQueueScripts.transfer) {
        if (keys.length === 2) {
          const [legacyKey, destKey] = keys as [string, string];
          assertType(legacyKey, 'list');
          assertType(destKey, 'list');
          const target = args[0] ?? '';
          const payload = args[1] ?? '';
          for (const entry of lrangeInternal(legacyKey)) {
            if (entry === target) {
              getList(destKey).unshift(payload);
              lremInternal(legacyKey, 1, target);
              return 1;
            }
          }
          return 0;
        }
        const [dataKey, expKey, destKey, legacyKey] = keys as [
          string,
          string,
          string,
          string | undefined,
        ];
        assertType(dataKey, 'hash');
        assertType(expKey, 'zset');
        assertType(destKey, 'list');
        if (legacyKey) assertType(legacyKey, 'list');
        const deliveryId = args[0] ?? '';
        const payload = args[1] ?? '';
        const legacyTarget = args[2] ?? '';
        if (deliveryId && getHash(dataKey).has(deliveryId)) {
          getList(destKey).unshift(payload);
          stats.hdelCalls++;
          getHash(dataKey).delete(deliveryId);
          stats.zremCalls++;
          getZSet(expKey).delete(deliveryId);
          return 1;
        }
        if (legacyKey && llenInternal(legacyKey) > 0) {
          for (const entry of lrangeInternal(legacyKey)) {
            let matched = Boolean(legacyTarget && entry === legacyTarget);
            if (!matched && deliveryId) {
              try {
                const decoded = JSON.parse(entry) as Record<string, unknown>;
                if (decoded && typeof decoded === 'object' && decoded.deliveryId === deliveryId) {
                  matched = true;
                }
              } catch {
                /* malformed */
              }
            }
            if (matched) {
              getList(destKey).unshift(payload);
              lremInternal(legacyKey, 1, entry);
              return 1;
            }
          }
        }
        return 0;
      }

      if (script === RedisQueueScripts.renew) {
        if (keys.length === 1) {
          const [legacyKey] = keys as [string];
          assertType(legacyKey, 'list');
          const target = args[0] ?? '';
          const entries = lrangeInternal(legacyKey);
          for (let i = 0; i < entries.length; i++) {
            const current = entries[i];
            if (current === target) {
              try {
                const decoded = JSON.parse(current) as Record<string, unknown>;
                if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return 0;
                decoded.dequeuedAt = Date.now();
                const renewed = JSON.stringify(decoded);
                getList(legacyKey)[i] = renewed;
                stats.renewCount++;
                return renewed;
              } catch {
                return 0;
              }
            }
          }
          return 0;
        }
        const [dataKey, expKey, legacyKey] = keys as [string, string, string | undefined];
        assertType(dataKey, 'hash');
        assertType(expKey, 'zset');
        if (legacyKey) assertType(legacyKey, 'list');
        const deliveryId = args[0] ?? '';
        const legacyTarget = args[1] ?? '';
        if (deliveryId && getHash(dataKey).has(deliveryId)) {
          stats.zscoreCalls++;
          if (getZSet(expKey).has(deliveryId)) {
            const now = Date.now();
            stats.zaddCalls++;
            getZSet(expKey).set(deliveryId, now);
            stats.renewCount++;
            return String(now);
          }
        }
        if (legacyKey && llenInternal(legacyKey) > 0) {
          const entries = lrangeInternal(legacyKey);
          for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (entry === undefined) continue;
            let matched = Boolean(legacyTarget && entry === legacyTarget);
            let decoded: Record<string, unknown> | null = null;
            if (!matched && deliveryId) {
              try {
                const parsed = JSON.parse(entry) as unknown;
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  decoded = parsed as Record<string, unknown>;
                  if (decoded.deliveryId === deliveryId) matched = true;
                }
              } catch {
                /* malformed */
              }
            }
            if (matched) {
              if (!decoded) {
                try {
                  const parsed = JSON.parse(entry) as unknown;
                  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    decoded = parsed as Record<string, unknown>;
                  }
                } catch {
                  decoded = null;
                }
              }
              if (!decoded) return 0;
              decoded.dequeuedAt = Date.now();
              const renewed = JSON.stringify(decoded);
              getList(legacyKey)[i] = renewed;
              stats.renewCount++;
              return renewed;
            }
          }
        }
        return 0;
      }

      if (script === RedisQueueScripts.reclaim) {
        if (keys.length === 2) {
          const [legacyKey, pendingKey] = keys as [string, string];
          assertType(legacyKey, 'list');
          assertType(pendingKey, 'list');
          const timeout = Number(args[0]);
          if (Number.isNaN(timeout)) throw new Error('timeout must be a number');
          return reclaimLegacyList(legacyKey, pendingKey, Date.now(), timeout);
        }
        const [dataKey, expKey, pendingKey, legacyKey] = keys as [
          string,
          string,
          string,
          string | undefined,
        ];
        assertType(dataKey, 'hash');
        assertType(expKey, 'zset');
        assertType(pendingKey, 'list');
        if (legacyKey) assertType(legacyKey, 'list');
        const timeout = Number(args[0]);
        if (Number.isNaN(timeout)) throw new Error('timeout must be a number');
        const rawBatch = Number(args[1]);
        const batchLimit = Number.isFinite(rawBatch) && rawBatch >= 1 ? Math.floor(rawBatch) : 500;
        const now = Date.now();
        const cutoff = now - timeout;
        let moved = 0;

        stats.zrangebyscoreCalls++;
        const expiredIds = [...getZSet(expKey).entries()]
          .filter(([, score]) => score <= cutoff)
          .sort((a, b) => a[1] - b[1])
          .slice(0, batchLimit)
          .map(([id]) => id);
        stats.zsetItemsReturned += expiredIds.length;

        const hash = getHash(dataKey);
        const zset = getZSet(expKey);
        const pending = getList(pendingKey);
        for (let i = 0; i < expiredIds.length; i += 100) {
          const chunk = expiredIds.slice(i, i + 100);
          stats.hmgetCalls++;
          const toPush: string[] = [];
          for (const id of chunk) {
            const payload = hash.get(id);
            if (payload !== undefined) toPush.push(payload);
          }
          for (const payload of toPush) {
            pending.unshift(payload);
            moved++;
          }
          stats.hdelCalls++;
          stats.zremCalls++;
          for (const id of chunk) {
            hash.delete(id);
            zset.delete(id);
          }
        }
        if (legacyKey) {
          moved += reclaimLegacyList(legacyKey, pendingKey, now, timeout);
        }
        return moved;
      }

      throw new Error('unexpected queue script');
    },
    async quit() {},
    renewCount: () => stats.renewCount,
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
    const client = createSimulatedRedisClient();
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
    expect(client.hlen('renewal:processing:data')).toBe(1);
    expect(client.zsetSize('renewal:processing:exp')).toBe(1);
    // With the old unclamped interval (10 years / 3 ≈ 105 billion ms) no renewal
    // would ever fire; with the clamp it runs at most once per ~24.8 days.
    await vi.advanceTimersByTimeAsync(50 * 24 * 60 * 60 * 1000);
    expect(client.renewCount()).toBe(2);
    release();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(await client.lrange('renewal:processing', 0, -1)).toEqual([]);
    expect(client.hlen('renewal:processing:data')).toBe(0);
    expect(client.zsetSize('renewal:processing:exp')).toBe(0);
    await queue.close();
  });

  it('drains multiple queued messages in a single poll tick up to maxBatchPerTick', async () => {
    const client = createSimulatedRedisClient();
    const queue = createRedisQueue(client, {
      prefix: 'batch',
      ownsClient: false,
      pollIntervalMs: 1000,
      maxBatchPerTick: 3,
    });
    const received: string[] = [];
    queue.subscribe(async (envelope) => {
      received.push(envelope.id);
    });

    for (let i = 1; i <= 5; i++) {
      await queue.publish(makeEnvelope({ id: `evt-${i}` }));
    }

    // One poll tick drains up to maxBatchPerTick (3), not just 1.
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual(['evt-1', 'evt-2', 'evt-3']);

    // Next poll tick drains the remaining 2.
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toEqual(['evt-1', 'evt-2', 'evt-3', 'evt-4', 'evt-5']);

    expect(client.hlen('batch:processing:data')).toBe(0);
    expect(client.zsetSize('batch:processing:exp')).toBe(0);
    expect(client.stats.lrangeCalls).toBe(0);
    await queue.close();
  });
});

describe('RedisQueue ZSET+HASH processing scripts', () => {
  const prefix = 'qtest';
  const pendingKey = `${prefix}:pending`;
  const dataKey = `${prefix}:processing:data`;
  const expKey = `${prefix}:processing:exp`;
  const legacyKey = `${prefix}:processing`;
  const invalidKey = `${prefix}:invalid`;

  it('executes full claim -> renew -> ack, nack, and reclaim lifecycle on ZSET+HASH with zero LRANGE calls', async () => {
    const client = createSimulatedRedisClient();
    const raw1 = JSON.stringify(makeEnvelope({ id: 'e-1' }));
    const raw2 = JSON.stringify(makeEnvelope({ id: 'e-2' }));
    const raw3 = JSON.stringify(makeEnvelope({ id: 'e-3' }));
    await client.lpush(pendingKey, raw1);
    await client.lpush(pendingKey, raw2);
    await client.lpush(pendingKey, raw3);

    // Claim all 3 (FIFO: raw1, raw2, raw3)
    const c1 = await client.eval(RedisQueueScripts.claim, {
      keys: [pendingKey, dataKey, expKey],
      arguments: [String(Date.now()), 'del-1'],
    });
    const c2 = await client.eval(RedisQueueScripts.claim, {
      keys: [pendingKey, dataKey, expKey],
      arguments: [String(Date.now()), 'del-2'],
    });
    const c3 = await client.eval(RedisQueueScripts.claim, {
      keys: [pendingKey, dataKey, expKey],
      arguments: [String(Date.now()), 'del-3'],
    });
    expect([c1, c2, c3]).toEqual([raw1, raw2, raw3]);
    expect(client.hlen(dataKey)).toBe(3);
    expect(client.zsetSize(expKey)).toBe(3);
    expect(await client.lrange(pendingKey, 0, -1)).toEqual([]);

    // Renew del-1
    const oldScore = client.zscore(expKey, 'del-1') ?? 0;
    const renewed = await client.eval(RedisQueueScripts.renew, {
      keys: [dataKey, expKey, legacyKey],
      arguments: ['del-1'],
    });
    expect(typeof renewed).toBe('string');
    expect(client.zscore(expKey, 'del-1') ?? 0).toBeGreaterThanOrEqual(oldScore);

    // Ack del-1
    expect(
      await client.eval(RedisQueueScripts.ack, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['del-1'],
      }),
    ).toBe(1);
    expect(client.hget(dataKey, 'del-1')).toBeUndefined();
    expect(client.zscore(expKey, 'del-1')).toBeUndefined();

    // Nack del-2 returns raw2 to pending
    expect(
      await client.eval(RedisQueueScripts.nack, {
        keys: [dataKey, expKey, pendingKey, legacyKey],
        arguments: ['del-2'],
      }),
    ).toBe(1);
    expect(await client.lrange(pendingKey, 0, -1)).toEqual([raw2]);
    expect(client.hget(dataKey, 'del-2')).toBeUndefined();

    // Expire del-3 and reclaim
    client.zaddSync(expKey, Date.now() - 60_000, 'del-3');
    const reclaimed = await client.eval(RedisQueueScripts.reclaim, {
      keys: [dataKey, expKey, pendingKey, legacyKey],
      arguments: ['30000'],
    });
    expect(reclaimed).toBe(1);
    expect(client.hlen(dataKey)).toBe(0);
    expect(client.zsetSize(expKey)).toBe(0);
    expect(await client.lrange(pendingKey, 0, -1)).toEqual([raw3, raw2]);

    // Zero LRANGE calls in steady state (legacy list empty)
    expect(client.stats.lrangeCalls).toBe(0);
  });

  it('drains legacy :processing LIST entries seamlessly across ack, renew, nack, and reclaim, then never calls LRANGE again', async () => {
    const client = createSimulatedRedisClient();
    const now = Date.now();
    const envAck = JSON.stringify(makeEnvelope({ id: 'legacy-ack' }));
    const envRenew = JSON.stringify(makeEnvelope({ id: 'legacy-renew' }));
    const envNack = JSON.stringify(makeEnvelope({ id: 'legacy-nack' }));
    const envExpired = JSON.stringify(makeEnvelope({ id: 'legacy-expired' }));
    const envFresh = JSON.stringify(makeEnvelope({ id: 'legacy-fresh' }));

    const itemAck = JSON.stringify({
      envelope: envAck,
      dequeuedAt: now - 1000,
      deliveryId: 'leg-ack',
    });
    const itemRenew = JSON.stringify({
      envelope: envRenew,
      dequeuedAt: now - 10_000,
      deliveryId: 'leg-renew',
    });
    const itemNack = JSON.stringify({
      envelope: envNack,
      dequeuedAt: now - 1000,
      deliveryId: 'leg-nack',
    });
    const itemExpired = JSON.stringify({
      envelope: envExpired,
      dequeuedAt: now - 60_000,
      deliveryId: 'leg-exp',
    });
    const itemFresh = JSON.stringify({
      envelope: envFresh,
      dequeuedAt: now - 1000,
      deliveryId: 'leg-fresh',
    });

    for (const item of [itemAck, itemRenew, itemNack, itemExpired, itemFresh]) {
      await client.lpush(legacyKey, item);
    }

    // 1. renew updates legacy entry by deliveryId
    const renewed = await client.eval(RedisQueueScripts.renew, {
      keys: [dataKey, expKey, legacyKey],
      arguments: ['leg-renew', itemRenew],
    });
    expect(typeof renewed).toBe('string');
    expect(
      (JSON.parse(renewed as string) as { dequeuedAt: number }).dequeuedAt,
    ).toBeGreaterThanOrEqual(now);

    // 2. ack removes legacy entry
    expect(
      await client.eval(RedisQueueScripts.ack, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['leg-ack', itemAck],
      }),
    ).toBe(1);

    // 3. nack unwraps and returns legacy entry to :pending
    expect(
      await client.eval(RedisQueueScripts.nack, {
        keys: [dataKey, expKey, pendingKey, legacyKey],
        arguments: ['leg-nack', itemNack],
      }),
    ).toBe(1);
    expect(await client.lrange(pendingKey, 0, -1)).toEqual([envNack]);

    // 4. reclaim drains expired legacy entry while preserving fresh + renewed entries
    const reclaimed = await client.eval(RedisQueueScripts.reclaim, {
      keys: [dataKey, expKey, pendingKey, legacyKey],
      arguments: ['30000'],
    });
    expect(reclaimed).toBe(1);
    expect(await client.lrange(pendingKey, 0, -1)).toEqual([envExpired, envNack]);
    expect(await client.lrange(legacyKey, 0, -1)).toHaveLength(2);

    // Drain remaining 2 legacy entries via ack
    expect(
      await client.eval(RedisQueueScripts.ack, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['leg-renew'],
      }),
    ).toBe(1);
    expect(
      await client.eval(RedisQueueScripts.ack, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['leg-fresh'],
      }),
    ).toBe(1);
    expect(await client.lrange(legacyKey, 0, -1)).toEqual([]);

    // Now legacy list is empty (LLEN == 0): reset stats and verify ZERO LRANGE calls forever!
    client.resetStats();
    await client.lpush(pendingKey, JSON.stringify(makeEnvelope({ id: 'post-upgrade' })));
    await client.eval(RedisQueueScripts.claim, {
      keys: [pendingKey, dataKey, expKey],
      arguments: [String(Date.now()), 'new-1'],
    });
    await client.eval(RedisQueueScripts.renew, {
      keys: [dataKey, expKey, legacyKey],
      arguments: ['new-1'],
    });
    await client.eval(RedisQueueScripts.reclaim, {
      keys: [dataKey, expKey, pendingKey, legacyKey],
      arguments: ['30000'],
    });
    await client.eval(RedisQueueScripts.ack, {
      keys: [dataKey, expKey, legacyKey],
      arguments: ['new-1'],
    });
    // Even missing deliveryIds must short-circuit on LLEN == 0 with 0 LRANGE calls
    expect(
      await client.eval(RedisQueueScripts.ack, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['missing-id'],
      }),
    ).toBe(0);
    expect(
      await client.eval(RedisQueueScripts.renew, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['missing-id'],
      }),
    ).toBe(0);
    expect(
      await client.eval(RedisQueueScripts.nack, {
        keys: [dataKey, expKey, pendingKey, legacyKey],
        arguments: ['missing-id'],
      }),
    ).toBe(0);
    expect(client.stats.lrangeCalls).toBe(0);
    expect(client.stats.listItemsScanned).toBe(0);
  });

  it('handles 5,000 in-flight items in O(1)/O(log M) without scanning all items', async () => {
    const client = createSimulatedRedisClient();
    const now = Date.now();
    const total = 5000;
    const expired = 5;

    for (let i = 0; i < total; i++) {
      const id = `del-${i}`;
      client.hsetSync(dataKey, id, JSON.stringify(makeEnvelope({ id: `evt-${i}` })));
      client.zaddSync(expKey, i < expired ? now - 60_000 : now - 5_000, id);
    }
    client.resetStats();

    // Renew 1 item out of 5,000 -> O(1) hash + O(log M) zset, 0 list scans
    expect(
      typeof (await client.eval(RedisQueueScripts.renew, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['del-2500'],
      })),
    ).toBe('string');

    // Ack 1 item out of 5,000 -> O(1) HDEL + O(log M) ZREM, 0 list scans
    expect(
      await client.eval(RedisQueueScripts.ack, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['del-4999'],
      }),
    ).toBe(1);

    // Nack 1 item out of 5,000 -> O(1) HGET/HDEL + O(log M) ZREM, 0 list scans
    expect(
      await client.eval(RedisQueueScripts.nack, {
        keys: [dataKey, expKey, pendingKey, legacyKey],
        arguments: ['del-4998'],
      }),
    ).toBe(1);

    // Reclaim touches ONLY the 5 expired items, never the 4,993 active items
    const moved = await client.eval(RedisQueueScripts.reclaim, {
      keys: [dataKey, expKey, pendingKey, legacyKey],
      arguments: ['30000', '500'],
    });
    expect(moved).toBe(5);
    expect(client.hlen(dataKey)).toBe(total - 2 - expired);
    expect(client.zsetSize(expKey)).toBe(total - 2 - expired);
    expect(client.stats.lrangeCalls).toBe(0);
    expect(client.stats.listItemsScanned).toBe(0);
    expect(client.stats.zsetItemsReturned).toBe(5);
  });

  it('respects reclaim batchLimit for large expiry spikes', async () => {
    const client = createSimulatedRedisClient();
    const expiredAt = Date.now() - 60_000;
    for (let i = 0; i < 350; i++) {
      client.hsetSync(dataKey, `exp-${i}`, JSON.stringify(makeEnvelope({ id: `evt-${i}` })));
      client.zaddSync(expKey, expiredAt + i, `exp-${i}`);
    }

    const batch1 = await client.eval(RedisQueueScripts.reclaim, {
      keys: [dataKey, expKey, pendingKey, legacyKey],
      arguments: ['30000', '150'],
    });
    const batch2 = await client.eval(RedisQueueScripts.reclaim, {
      keys: [dataKey, expKey, pendingKey, legacyKey],
      arguments: ['30000', '150'],
    });
    const batch3 = await client.eval(RedisQueueScripts.reclaim, {
      keys: [dataKey, expKey, pendingKey, legacyKey],
      arguments: ['30000', '150'],
    });
    expect([batch1, batch2, batch3]).toEqual([150, 150, 50]);
    expect(client.hlen(dataKey)).toBe(0);
    expect(client.zsetSize(expKey)).toBe(0);
    expect(await client.lrange(pendingKey, 0, -1)).toHaveLength(350);
  });

  it('fences stale deliveryIds so double-ack, renew-after-reclaim, and nack-after-reclaim cannot touch another worker lease', async () => {
    const client = createSimulatedRedisClient();
    const raw = JSON.stringify(makeEnvelope({ id: 'fenced-evt' }));
    await client.lpush(pendingKey, raw);

    // Worker 1 claims with del-1
    await client.eval(RedisQueueScripts.claim, {
      keys: [pendingKey, dataKey, expKey],
      arguments: [String(Date.now()), 'del-1'],
    });

    // Lease expires -> reclaim returns to pending -> Worker 2 claims with del-2
    client.zaddSync(expKey, Date.now() - 60_000, 'del-1');
    expect(
      await client.eval(RedisQueueScripts.reclaim, {
        keys: [dataKey, expKey, pendingKey, legacyKey],
        arguments: ['30000'],
      }),
    ).toBe(1);
    await client.eval(RedisQueueScripts.claim, {
      keys: [pendingKey, dataKey, expKey],
      arguments: [String(Date.now()), 'del-2'],
    });

    // Stale Worker 1 attempts renew, ack, nack, transfer with del-1 -> ALL fenced (return 0)
    expect(
      await client.eval(RedisQueueScripts.renew, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['del-1'],
      }),
    ).toBe(0);
    expect(
      await client.eval(RedisQueueScripts.ack, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['del-1'],
      }),
    ).toBe(0);
    expect(
      await client.eval(RedisQueueScripts.nack, {
        keys: [dataKey, expKey, pendingKey, legacyKey],
        arguments: ['del-1'],
      }),
    ).toBe(0);
    expect(
      await client.eval(RedisQueueScripts.transfer, {
        keys: [dataKey, expKey, invalidKey, legacyKey],
        arguments: ['del-1', raw],
      }),
    ).toBe(0);

    // Worker 2's lease is completely intact
    expect(client.hget(dataKey, 'del-2')).toBe(raw);
    expect(client.zscore(expKey, 'del-2')).toBeDefined();

    // Worker 2 acks once (1), second ack is a no-op (0)
    expect(
      await client.eval(RedisQueueScripts.ack, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['del-2'],
      }),
    ).toBe(1);
    expect(
      await client.eval(RedisQueueScripts.ack, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['del-2'],
      }),
    ).toBe(0);
  });

  it('skips ack in createRedisQueue when lease renewal signals the lease was lost', async () => {
    vi.useFakeTimers();
    try {
      const client = createSimulatedRedisClient();
      const logger = { warn: vi.fn(), error: vi.fn() };
      const queue = createRedisQueue(client, {
        prefix: 'fence-e2e',
        ownsClient: false,
        pollIntervalMs: 100,
        visibilityTimeoutSec: 0.3,
        reclaimIntervalMs: 10_000,
        logger,
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      queue.subscribe(() => gate);
      await queue.publish(makeEnvelope({ id: 'evt-fenced' }));

      // Poll claims the message
      await vi.advanceTimersByTimeAsync(100);
      expect(client.hlen('fence-e2e:processing:data')).toBe(1);

      // Simulate another worker reclaiming & taking over the message before our renewal ticks
      const [origId] = Object.keys(client.hgetAll('fence-e2e:processing:data'));
      expect(origId).toBeDefined();
      await client.eval(RedisQueueScripts.ack, {
        keys: ['fence-e2e:processing:data', 'fence-e2e:processing:exp', 'fence-e2e:processing'],
        arguments: [origId ?? ''],
      });
      client.hsetSync('fence-e2e:processing:data', 'worker-2-lease', '{"takeover":true}');
      client.zaddSync('fence-e2e:processing:exp', Date.now(), 'worker-2-lease');
      client.resetStats();

      // Renewal ticks (300ms / 3 = 100ms): returns 0 -> lost = true
      await vi.advanceTimersByTimeAsync(100);
      expect(client.stats.ackCount).toBe(0);

      // Handler finishes -> must NOT ack or touch worker-2-lease
      release();
      await vi.advanceTimersByTimeAsync(100);
      expect(client.stats.ackCount).toBe(0);
      expect(client.hget('fence-e2e:processing:data', 'worker-2-lease')).toBe('{"takeover":true}');
      await queue.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles malformed JSON in legacy :processing list, orphan ZSET members, and wrong key types safely', async () => {
    const client = createSimulatedRedisClient();
    // 1. Malformed JSON in legacy list must not crash renew/ack/nack/reclaim
    await client.lpush(legacyKey, '{not-valid-json');
    expect(
      await client.eval(RedisQueueScripts.renew, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['some-id', '{not-valid-json'],
      }),
    ).toBe(0);
    // Reclaim treats malformed/unwrapped legacy entry as expired and requeues it safely
    expect(
      await client.eval(RedisQueueScripts.reclaim, {
        keys: [dataKey, expKey, pendingKey, legacyKey],
        arguments: ['30000'],
      }),
    ).toBe(1);
    expect(await client.lrange(pendingKey, 0, -1)).toEqual(['{not-valid-json']);
    expect(await client.lrange(legacyKey, 0, -1)).toEqual([]);

    // 2. Orphan ZSET member (missing hash entry) is cleaned up without pushing invalid data
    client.zaddSync(expKey, Date.now() - 60_000, 'orphan-id');
    expect(
      await client.eval(RedisQueueScripts.reclaim, {
        keys: [dataKey, expKey, pendingKey, legacyKey],
        arguments: ['30000'],
      }),
    ).toBe(0);
    expect(client.zsetSize(expKey)).toBe(0);
    expect(await client.lrange(pendingKey, 0, -1)).toEqual(['{not-valid-json']);

    // 3. Wrong destination key type aborts BEFORE deleting from processing
    client.hsetSync(dataKey, 'del-safe', '{"ok":true}');
    client.zaddSync(expKey, Date.now(), 'del-safe');
    client.setString(invalidKey, 'wrong-type');
    await expect(
      client.eval(RedisQueueScripts.transfer, {
        keys: [dataKey, expKey, invalidKey, legacyKey],
        arguments: ['del-safe', '{"ok":true}'],
      }),
    ).rejects.toThrow('Queue key must be a list');
    expect(client.hget(dataKey, 'del-safe')).toBe('{"ok":true}');
    expect(client.zscore(expKey, 'del-safe')).toBeDefined();
  });

  it('recovers cleanly from transient Redis errors during polling without losing messages', async () => {
    vi.useFakeTimers();
    try {
      const client = createSimulatedRedisClient();
      const logger = { warn: vi.fn(), error: vi.fn() };
      const queue = createRedisQueue(client, {
        prefix: 'err-recover',
        ownsClient: false,
        pollIntervalMs: 100,
        visibilityTimeoutSec: 30,
        logger,
      });
      const received: string[] = [];
      queue.subscribe(async (env) => {
        received.push(env.id);
      });
      await queue.publish(makeEnvelope({ id: 'evt-after-err' }));

      // Inject a transient eval error on the first poll tick
      client.setFailNextEval(new Error('ECONNRESET redis://secret@host'));
      await vi.advanceTimersByTimeAsync(100);
      expect(received).toEqual([]);
      expect(logger.error).toHaveBeenCalledOnce();
      // Logger must not leak raw Redis error strings / credentials
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain('secret');

      // After backoff (100ms for failure #1), next poll succeeds and delivers the message
      await vi.advanceTimersByTimeAsync(200);
      expect(received).toEqual(['evt-after-err']);
      expect(client.hlen('err-recover:processing:data')).toBe(0);
      expect(client.zsetSize('err-recover:processing:exp')).toBe(0);
      await queue.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ships Redis 7 strict Lua 5.1 scripts with ZSET+HASH primitives, chunked unpack, and LLEN-gated legacy scans', () => {
    const scriptNames = Object.keys(RedisQueueScripts) as Array<keyof typeof RedisQueueScripts>;
    expect(scriptNames).toEqual(
      expect.arrayContaining(['claim', 'ack', 'nack', 'transfer', 'reclaim', 'renew']),
    );
    for (const name of scriptNames) {
      const src = RedisQueueScripts[name];
      expect(src).not.toContain('table.unpack'); // Lua 5.1 uses unpack()
      expect(src).toContain('assertKeyType');
    }
    expect(RedisQueueScripts.claim).toContain('HSET');
    expect(RedisQueueScripts.claim).toContain('ZADD');
    expect(RedisQueueScripts.ack).toContain('HDEL');
    expect(RedisQueueScripts.ack).toContain('ZREM');
    expect(RedisQueueScripts.ack).toContain('LLEN');
    expect(RedisQueueScripts.nack).toContain('HGET');
    expect(RedisQueueScripts.nack).toContain('LLEN');
    expect(RedisQueueScripts.renew).toContain('HEXISTS');
    expect(RedisQueueScripts.renew).toContain('ZSCORE');
    expect(RedisQueueScripts.renew).toContain('LLEN');
    expect(RedisQueueScripts.reclaim).toContain('ZRANGEBYSCORE');
    expect(RedisQueueScripts.reclaim).toContain('HMGET');
    expect(RedisQueueScripts.reclaim).toContain('LLEN');
    expect(RedisQueueScripts.reclaim).toContain('pcall(cjson.decode');
  });
});
