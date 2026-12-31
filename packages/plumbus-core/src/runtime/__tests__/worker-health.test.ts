import { describe, expect, it, vi } from 'vitest';
import { createWorkerHealthServer } from '../worker-health.js';

describe('createWorkerHealthServer /ready', () => {
  it.each([
    ['available', 200],
    ['down', 503],
  ] as const)('pings durable Redis (%s) and returns %i', async (redis, status) => {
    const pingRedis = vi.fn().mockResolvedValue(undefined);
    if (redis === 'down') pingRedis.mockRejectedValue(new Error('Redis down'));
    const health = createWorkerHealthServer({
      port: 0,
      host: '127.0.0.1',
      db: { execute: vi.fn().mockResolvedValue([{ '?column?': 1 }]) } as never,
      queues: { isDurable: true, pingRedis } as never,
    });
    const address = await health.start();
    try {
      const response = await fetch(`${address}/ready`);
      expect(response.status).toBe(status);
      expect(pingRedis).toHaveBeenCalledOnce();
    } finally {
      await health.stop();
    }
  });
});
