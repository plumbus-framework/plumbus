import { describe, expect, it, vi } from 'vitest';
import { createRedisQueue, type RedisClient, RedisQueueScripts } from '../../events/queue.js';
import { readRedisQueueDepth } from '../queue-factory.js';

describe('createRedisQueue shared client close', () => {
  it('does not quit Redis client when ownsClient is false', async () => {
    const quit = vi.fn().mockResolvedValue(undefined);
    const client: RedisClient = {
      lpush: vi.fn().mockResolvedValue(1),
      rpoplpush: vi.fn().mockResolvedValue(null),
      lrem: vi.fn().mockResolvedValue(0),
      lrange: vi.fn().mockResolvedValue([]),
      eval: vi.fn().mockResolvedValue(null),
      quit,
    };

    const queue = createRedisQueue(client, { prefix: 'test', ownsClient: false });
    await queue.close();
    expect(quit).not.toHaveBeenCalled();
  });

  it('quits Redis client by default', async () => {
    const quit = vi.fn().mockResolvedValue(undefined);
    const client: RedisClient = {
      lpush: vi.fn().mockResolvedValue(1),
      rpoplpush: vi.fn().mockResolvedValue(null),
      lrem: vi.fn().mockResolvedValue(0),
      lrange: vi.fn().mockResolvedValue([]),
      eval: vi.fn().mockResolvedValue(null),
      quit,
    };

    const queue = createRedisQueue(client, { prefix: 'test' });
    await queue.close();
    expect(quit).toHaveBeenCalledTimes(1);
  });
});

it('stops visibility timers when bounded shutdown abandons a hung handler', async () => {
  vi.useFakeTimers();
  try {
    const envelope = {
      id: 'event',
      eventType: 'test',
      version: '1',
      occurredAt: new Date(),
      actor: 'test',
      correlationId: 'event',
      payload: {},
    };
    const client: RedisClient = {
      eval: vi.fn(async (script) =>
        script === RedisQueueScripts.claim ? JSON.stringify(envelope) : 0,
      ),
      lpush: vi.fn(async () => 1),
      lrange: vi.fn(async () => []),
      lrem: vi.fn(async () => 1),
      quit: vi.fn(async () => {}),
    };
    const queue = createRedisQueue(client, { pollIntervalMs: 5, shutdownTimeoutMs: 20 });
    const handler = vi.fn(() => new Promise<void>(() => {}));
    queue.subscribe(handler);
    await vi.advanceTimersByTimeAsync(5);
    expect(handler).toHaveBeenCalledOnce();
    const closed = queue.close();
    await vi.advanceTimersByTimeAsync(20);
    await closed;
    expect(client.quit).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

describe('readRedisQueueDepth', () => {
  it('sums pending list, legacy processing list, and active processing ZSET cardinality', async () => {
    const llen = vi.fn(async (key: string) =>
      key.endsWith(':pending') ? 5 : key.endsWith(':processing') ? 2 : 0,
    );
    const zcard = vi.fn(async (key: string) => (key.endsWith(':processing:exp') ? 3 : 0));
    const client: RedisClient = {
      lpush: vi.fn(async () => 1),
      lrem: vi.fn(async () => 0),
      lrange: vi.fn(async () => []),
      llen,
      zcard,
      quit: vi.fn(async () => {}),
    };

    expect(await readRedisQueueDepth(client, 'plumbus:prod:events')).toBe(10);
    expect(llen).toHaveBeenCalledWith('plumbus:prod:events:pending');
    expect(llen).toHaveBeenCalledWith('plumbus:prod:events:processing');
    expect(zcard).toHaveBeenCalledWith('plumbus:prod:events:processing:exp');

    // Clients without zcard fall back to list depths; clients without llen return 0.
    const noZcard: RedisClient = { ...client, zcard: undefined };
    expect(await readRedisQueueDepth(noZcard, 'plumbus:prod:events')).toBe(7);
    const noLlen: RedisClient = { ...client, llen: undefined };
    expect(await readRedisQueueDepth(noLlen, 'plumbus:prod:events')).toBe(0);
  });
});
