import { describe, expect, it, vi } from 'vitest';
import type { EventEnvelope } from '../../types/event.js';
import { ConsumerRegistry } from '../consumer-registry.js';
import { createIdempotencyService } from '../idempotency.js';
import { createInMemoryQueue } from '../queue.js';
import { createEventWorker } from '../worker.js';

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

function mockIdempotency() {
  const processed = new Set<string>();
  return {
    isProcessed: vi.fn(async (eventId: string, consumerId: string) =>
      processed.has(`${eventId}:${consumerId}`),
    ),
    markProcessed: vi.fn(async (eventId: string, consumerId: string) => {
      processed.add(`${eventId}:${consumerId}`);
    }),
  };
}

function mockDb() {
  const deadLetterRows: any[] = [];
  return {
    _deadLetterRows: deadLetterRows,
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockImplementation((row: any) => {
        deadLetterRows.push(row);
        return Promise.resolve();
      }),
    }),
  } as any;
}

describe('EventWorker', () => {
  it('delivers events to matching consumers', async () => {
    const consumers = new ConsumerRegistry();
    const handled: string[] = [];
    consumers.register({
      id: 'c1',
      eventTypes: ['order.created'],
      handler: async (env) => {
        handled.push(env.id);
      },
    });

    const worker = createEventWorker({
      db: mockDb(),
      queue: createInMemoryQueue(),
      consumers,
      idempotency: mockIdempotency(),
    });

    await worker.deliver(makeEnvelope());
    expect(handled).toEqual(['evt-1']);
  });

  it('skips already-processed events (idempotency)', async () => {
    const consumers = new ConsumerRegistry();
    const handled: string[] = [];
    consumers.register({
      id: 'c1',
      eventTypes: ['order.created'],
      handler: async (env) => {
        handled.push(env.id);
      },
    });

    const idemp = mockIdempotency();
    // Pre-mark as processed
    await idemp.markProcessed('evt-1', 'c1');

    const worker = createEventWorker({
      db: mockDb(),
      queue: createInMemoryQueue(),
      consumers,
      idempotency: idemp,
    });

    await worker.deliver(makeEnvelope());
    expect(handled).toEqual([]);
  });

  it('retries on failure and marks processed on eventual success', async () => {
    const consumers = new ConsumerRegistry();
    let attempt = 0;
    consumers.register({
      id: 'c1',
      eventTypes: ['order.created'],
      maxRetries: 3,
      handler: async () => {
        attempt++;
        if (attempt < 3) throw new Error('transient');
      },
    });

    const idemp = mockIdempotency();
    const worker = createEventWorker({
      db: mockDb(),
      queue: createInMemoryQueue(),
      consumers,
      idempotency: idemp,
    });

    await worker.deliver(makeEnvelope());
    expect(attempt).toBe(3);
    expect(idemp.markProcessed).toHaveBeenCalledWith('evt-1', 'c1');
  });

  it('dead-letters events after exhausting retries', async () => {
    const consumers = new ConsumerRegistry();
    consumers.register({
      id: 'c1',
      eventTypes: ['order.created'],
      maxRetries: 2,
      handler: async () => {
        throw new Error('always fails');
      },
    });

    const db = mockDb();
    const idemp = mockIdempotency();
    const worker = createEventWorker({
      db,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: idemp,
    });

    await worker.deliver(makeEnvelope());
    expect(db._deadLetterRows).toHaveLength(1);
    expect(db._deadLetterRows[0]).toMatchObject({
      eventId: 'evt-1',
      eventType: 'order.created',
      consumerId: 'c1',
      lastError: 'always fails',
    });
    // Should NOT be marked as processed
    expect(idemp.markProcessed).not.toHaveBeenCalled();
  });

  it('start/stop controls the queue subscription', async () => {
    const queue = createInMemoryQueue();
    const consumers = new ConsumerRegistry();
    const handled: string[] = [];
    consumers.register({
      id: 'c1',
      eventTypes: ['order.created'],
      handler: async (env) => {
        handled.push(env.id);
      },
    });

    const worker = createEventWorker({
      db: mockDb(),
      queue,
      consumers,
      idempotency: mockIdempotency(),
    });

    expect(worker.isRunning).toBe(false);
    worker.start();
    expect(worker.isRunning).toBe(true);

    await queue.publish(makeEnvelope());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handled).toEqual(['evt-1']);

    worker.stop();
    expect(worker.isRunning).toBe(false);
  });

  it('ignores events with no matching consumers', async () => {
    const consumers = new ConsumerRegistry();
    const db = mockDb();
    const idemp = mockIdempotency();
    const worker = createEventWorker({
      db,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: idemp,
      unrouted: 'acknowledge',
    });

    // Should not throw
    await worker.deliver(makeEnvelope({ eventType: 'unknown.event' }));
    expect(db._deadLetterRows).toEqual([]);
    expect(idemp.markProcessed).not.toHaveBeenCalled();
  });

  it('aborts retry backoff promptly when stop() is called', async () => {
    const queue = createInMemoryQueue();
    const consumers = new ConsumerRegistry();
    let attempts = 0;
    consumers.register({
      id: 'slow-retry',
      eventTypes: ['order.created'],
      retry: { maxAttempts: 3, backoff: 'fixed', baseDelayMs: 60_000, maxDelayMs: 60_000 },
      handler: async () => {
        attempts++;
        throw new Error('transient');
      },
    });

    const worker = createEventWorker({
      db: mockDb(),
      queue,
      consumers,
      idempotency: mockIdempotency(),
    });
    worker.start();

    const start = Date.now();
    const delivery = worker.deliver(makeEnvelope());
    // Wait a tick for the first attempt to fail and enter backoff sleep.
    await new Promise((resolve) => setTimeout(resolve, 15));
    worker.stop();

    await expect(delivery).rejects.toThrow(/transient/i);
    expect(attempts).toBe(1);
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('createIdempotencyService.markProcessed inserts without ON CONFLICT and ignores 23505 duplicates', async () => {
    const plainDb = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockResolvedValue(undefined),
      }),
    } as any;
    const svc = createIdempotencyService(plainDb);
    await expect(svc.markProcessed('evt-1', 'c1')).resolves.toBeUndefined();

    const dupErr = Object.assign(new Error('duplicate key'), { code: '23505' });
    const dupDb = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockRejectedValue(dupErr),
      }),
    } as any;
    await expect(
      createIdempotencyService(dupDb).markProcessed('evt-1', 'c1'),
    ).resolves.toBeUndefined();

    const otherErr = Object.assign(new Error('connection reset'), { code: '08006' });
    const errDb = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockRejectedValue(otherErr),
      }),
    } as any;
    await expect(createIdempotencyService(errDb).markProcessed('evt-1', 'c1')).rejects.toThrow(
      'connection reset',
    );
  });
});
