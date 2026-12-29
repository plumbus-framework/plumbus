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

interface SimulatedRedisClient extends RedisClient {
  eval: NonNullable<RedisClient['eval']>;
  lists: Map<string, string[]>;
  stats: SimStats;
  resetStats: () => void;
  setString: (key: string, value: string) => void;
  hgetAll: (key: string) => Record<string, string>;
  hget: (key: string, field: string) => string | undefined;
  hlen: (key: string) => number;
  zscoreSync: (key: string, member: string) => number | undefined;
  zsetSize: (key: string) => number;
  zaddSync: (key: string, score: number, member: string) => void;
  hsetSync: (key: string, field: string, value: string) => void;
  setFailNextEval: (err: Error | null) => void;
  failNextEval: (count: number) => void;
  failNextAck: (count: number) => void;
  lpushCalls: () => number;
  claimBatchCalls: () => number[];
  renewCount: () => number;
}

function createSimulatedRedisClient(): SimulatedRedisClient {
  const lists = new Map<string, string[]>();
  const hashes = new Map<string, Map<string, string>>();
  const zsets = new Map<string, Map<string, number>>();
  const strings = new Map<string, string>();
  let failNextEval: Error | null = null;
  let evalFailuresRemaining = 0;
  let ackFailuresRemaining = 0;
  let lpushCount = 0;
  const batchLimits: number[] = [];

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
    lists,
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
    zscoreSync(key, member) {
      return getZSet(key).get(member);
    },
    async zscore(key, member) {
      assertType(key, 'zset');
      const score = getZSet(key).get(member);
      return score === undefined ? null : score;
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
    failNextEval(count) {
      evalFailuresRemaining = count;
    },
    failNextAck(count) {
      ackFailuresRemaining = count;
    },
    lpushCalls: () => lpushCount,
    claimBatchCalls: () => [...batchLimits],
    async lpush(key, ...values) {
      lpushCount++;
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
      if (evalFailuresRemaining > 0) {
        evalFailuresRemaining--;
        throw new Error('Redis connection dropped on EVAL');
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
      if (script === RedisQueueScripts.claimBatch) {
        const limit = Number(args[0]) || 0;
        batchLimits.push(limit);
        if (limit <= 0) return [];
        const deliveryPrefix = args[1] ?? '';
        if (keys.length === 2) {
          const [pendingKey, legacyKey] = keys as [string, string];
          assertType(pendingKey, 'list');
          assertType(legacyKey, 'list');
          const pending = getList(pendingKey);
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
            getList(legacyKey).unshift(wrapped);
            pending.pop();
            claimed.push(wrapped);
          }
          return claimed;
        }
        const [pendingKey, dataKey, expKey] = keys as [string, string, string];
        assertType(pendingKey, 'list');
        assertType(dataKey, 'hash');
        assertType(expKey, 'zset');
        if (!deliveryPrefix) throw new Error('deliveryId prefix is required');
        const pending = getList(pendingKey);
        const now = Date.now();
        const claimed: string[] = [];
        for (let i = 1; i <= limit; i++) {
          const raw = pending.at(-1);
          if (raw === undefined) break;
          const deliveryId = `${deliveryPrefix}:${i}`;
          stats.hsetCalls++;
          getHash(dataKey).set(deliveryId, raw);
          stats.zaddCalls++;
          getZSet(expKey).set(deliveryId, now);
          pending.pop();
          claimed.push(raw);
        }
        return claimed;
      }

      if (script === RedisQueueScripts.ack) {
        if (ackFailuresRemaining > 0) {
          ackFailuresRemaining--;
          throw new Error('Redis connection dropped on ACK');
        }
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

const createFakeRedisClient = createSimulatedRedisClient;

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

  it('drains full batches continuously without waiting another pollIntervalMs', async () => {
    const client = createSimulatedRedisClient();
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

    expect(client.hlen('batch:processing:data')).toBe(0);
    expect(client.zsetSize('batch:processing:exp')).toBe(0);
    expect(client.stats.lrangeCalls).toBe(0);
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

    // Drop Redis on the first ACK (mid-batch after delivery of evt-1 & evt-2).
    client.failNextAck(1);
    await vi.advanceTimersByTimeAsync(100);
    // One of the two messages failed to ack and remains safely in :processing:data/:exp for reclaim.
    expect(client.hlen('backoff:processing:data')).toBe(1);
    expect(client.zsetSize('backoff:processing:exp')).toBe(1);
    // Drain stopped immediately instead of tight-looping into evt-3 & evt-4.
    expect(received).toEqual(['evt-1', 'evt-2']);
    expect(logger.error).toHaveBeenCalledTimes(1);

    // Advance past visibilityTimeout (1s) so reclaim moves the unacked message back and all drain.
    await vi.advanceTimersByTimeAsync(1500);
    expect(await client.lrange('backoff:pending', 0, -1)).toEqual([]);
    expect(await client.lrange('backoff:processing', 0, -1)).toEqual([]);
    expect(client.hlen('backoff:processing:data')).toBe(0);
    expect(client.zsetSize('backoff:processing:exp')).toBe(0);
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
    const oldScore = client.zscoreSync(expKey, 'del-1') ?? 0;
    const renewed = await client.eval(RedisQueueScripts.renew, {
      keys: [dataKey, expKey, legacyKey],
      arguments: ['del-1'],
    });
    expect(typeof renewed).toBe('string');
    expect(client.zscoreSync(expKey, 'del-1') ?? 0).toBeGreaterThanOrEqual(oldScore);

    // Ack del-1
    expect(
      await client.eval(RedisQueueScripts.ack, {
        keys: [dataKey, expKey, legacyKey],
        arguments: ['del-1'],
      }),
    ).toBe(1);
    expect(client.hget(dataKey, 'del-1')).toBeUndefined();
    expect(client.zscoreSync(expKey, 'del-1')).toBeUndefined();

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
    expect(client.zscoreSync(expKey, 'del-2')).toBeDefined();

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
    expect(client.zscoreSync(expKey, 'del-safe')).toBeDefined();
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
