import { describe, expect, it, vi } from 'vitest';
import { DeliveryAbandonedError, LeaseLostError } from '../../errors/index.js';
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
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([]),
        }),
      }),
    }),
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

  it('writes idempotency and dead-letter on the resolved tenant db', async () => {
    const consumers = new ConsumerRegistry();
    consumers.register({
      id: 'c1',
      eventTypes: ['order.created'],
      maxRetries: 1,
      handler: async () => {
        throw new Error('tenant fail');
      },
    });

    const pool = mockDb();
    const tenant = mockDb();
    const poolIdemp = mockIdempotency();
    const worker = createEventWorker({
      db: pool,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: poolIdemp,
      resolver: {
        resolve: async (tenantRef: string) => {
          if (tenantRef !== 'tenant-a') throw new Error(tenantRef);
          return {
            db: tenant,
            coreSchema: 'core_plumbus',
            packageSchemaPrefix: 'pkg_',
            tenantRef,
          };
        },
      },
    });

    await worker.deliver(makeEnvelope({ tenantId: 'tenant-a' }));
    expect(tenant._deadLetterRows).toHaveLength(1);
    expect(pool._deadLetterRows).toHaveLength(0);
    expect(poolIdemp.markProcessed).not.toHaveBeenCalled();
    expect(poolIdemp.isProcessed).not.toHaveBeenCalled();
  });

  it('skips inactive subscriptions without invoking the handler or dead-lettering', async () => {
    const consumers = new ConsumerRegistry();
    const handled: string[] = [];
    consumers.register({
      id: 'c1',
      eventTypes: ['order.created'],
      capabilityVersion: '2.0.0',
      active: false,
      handler: async (env) => {
        handled.push(env.id);
      },
    });

    const db = mockDb();
    const worker = createEventWorker({
      db,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: mockIdempotency(),
    });

    await worker.deliver(makeEnvelope());
    expect(handled).toEqual([]);
    expect(db._deadLetterRows).toEqual([]);
  });

  it('skips delivery when the subscription policy denies', async () => {
    const consumers = new ConsumerRegistry();
    const handled: string[] = [];
    consumers.register({
      id: 'c1',
      eventTypes: ['order.created'],
      capabilityVersion: '1.0.0',
      checkDeliveryPolicy: async () => false,
      handler: async (env) => {
        handled.push(env.id);
      },
    });

    const db = mockDb();
    const worker = createEventWorker({
      db,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: mockIdempotency(),
    });

    await worker.deliver(makeEnvelope());
    expect(handled).toEqual([]);
    expect(db._deadLetterRows).toEqual([]);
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

  it('dispatches multiple matching consumers concurrently', async () => {
    const consumers = new ConsumerRegistry();
    let inFlight = 0;
    let peakInFlight = 0;
    const resolvers: Array<() => void> = [];

    for (const id of ['c1', 'c2', 'c3']) {
      consumers.register({
        id,
        eventTypes: ['order.created'],
        handler: async () => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise<void>((resolve) => {
            resolvers.push(() => {
              inFlight -= 1;
              resolve();
            });
          });
        },
      });
    }

    const idemp = mockIdempotency();
    const worker = createEventWorker({
      db: mockDb(),
      queue: createInMemoryQueue(),
      consumers,
      idempotency: idemp,
      consumerConcurrency: 3,
    });

    const delivery = worker.deliver(makeEnvelope());
    await vi.waitFor(() => expect(resolvers).toHaveLength(3));
    expect(peakInFlight).toBe(3);

    for (const release of resolvers) release();
    await delivery;
    expect(idemp.markProcessed).toHaveBeenCalledTimes(3);
  });

  it('isolates partial failure in 3-consumer fan-out so succeeded consumers stay idempotent on retry', async () => {
    const consumers = new ConsumerRegistry();
    const calls: string[] = [];
    let failThird = true;

    consumers.register({
      id: 'c1',
      eventTypes: ['order.created'],
      handler: async () => {
        calls.push('c1');
      },
    });
    consumers.register({
      id: 'c2',
      eventTypes: ['order.created'],
      handler: async () => {
        calls.push('c2');
      },
    });
    consumers.register({
      id: 'c3',
      eventTypes: ['order.created'],
      handler: async () => {
        calls.push('c3');
        if (failThird) {
          throw Object.assign(new Error('deferred downstream'), {
            metadata: { deliveryDeferred: true },
          });
        }
      },
    });

    const idemp = mockIdempotency();
    const worker = createEventWorker({
      db: mockDb(),
      queue: createInMemoryQueue(),
      consumers,
      idempotency: idemp,
    });

    // First delivery: c1 and c2 succeed & are marked processed; c3 defers & surfaces error.
    await expect(worker.deliver(makeEnvelope())).rejects.toThrow('deferred downstream');
    expect(idemp.markProcessed).toHaveBeenCalledWith('evt-1', 'c1');
    expect(idemp.markProcessed).toHaveBeenCalledWith('evt-1', 'c2');
    expect(idemp.markProcessed).not.toHaveBeenCalledWith('evt-1', 'c3');

    // Redelivery: c1 & c2 are skipped via idempotency; only c3 runs and succeeds.
    calls.length = 0;
    failThird = false;
    await worker.deliver(makeEnvelope());
    expect(calls).toEqual(['c3']);
    expect(idemp.markProcessed).toHaveBeenCalledWith('evt-1', 'c3');
  });

  it('aggregates multiple consumer rejections cleanly via AggregateError', async () => {
    const consumers = new ConsumerRegistry();
    consumers.register({
      id: 'c1',
      eventTypes: ['order.created'],
      maxRetries: 1,
      handler: async () => {
        throw new Error('fail-1');
      },
    });
    consumers.register({
      id: 'c2',
      eventTypes: ['order.created'],
      maxRetries: 1,
      handler: async () => {
        throw new Error('fail-2');
      },
    });

    const failingDb = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockRejectedValue(new Error('db write down')),
      }),
    } as any;
    const worker = createEventWorker({
      db: failingDb,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: mockIdempotency(),
      consumerConcurrency: 2,
    });

    await expect(worker.deliver(makeEnvelope())).rejects.toBeInstanceOf(AggregateError);
  });

  it('one at a time, leaves later consumers for the redelivery when one cannot settle', async () => {
    const consumers = new ConsumerRegistry();
    const second = vi.fn(async () => {});
    consumers.register({
      id: 'c1',
      eventTypes: ['order.created'],
      maxRetries: 1,
      handler: async () => {
        throw new Error('fail-1');
      },
    });
    consumers.register({ id: 'c2', eventTypes: ['order.created'], handler: second });
    const worker = createEventWorker({
      db: {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockRejectedValue(new Error('db write down')),
        }),
      } as any,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: mockIdempotency(),
    });

    await expect(worker.deliver(makeEnvelope())).rejects.toThrow('db write down');
    expect(second).not.toHaveBeenCalled();
  });
});

describe('EventWorker — abandonment at worker shutdown', () => {
  function setup(
    handler: (env: EventEnvelope, delivery?: { signal: AbortSignal }) => Promise<void>,
  ) {
    const consumers = new ConsumerRegistry();
    consumers.register({ id: 'c1', eventTypes: ['order.created'], handler, maxRetries: 3 });
    const idempotency = mockIdempotency();
    const db = mockDb();
    const audit = { record: vi.fn(async () => {}) };
    const worker = createEventWorker({
      db,
      queue: createInMemoryQueue(),
      consumers,
      idempotency,
      audit: audit as any,
      retryBackoffBaseMs: 1,
    });
    return { worker, idempotency, db, audit };
  }

  it('a non-cooperative handler: the delivery settles at once, unacknowledged, and its late success is discarded', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let observed: AbortSignal | undefined;
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { worker, idempotency, db, audit } = setup(async (_env, delivery) => {
      observed = delivery?.signal;
      started();
      await gate; // ignores the signal
    });

    const outcome = worker.deliver(makeEnvelope()).then(
      () => 'resolved' as const,
      (err: unknown) => err,
    );
    await running;
    expect(worker.inFlight()).toHaveLength(1);
    const auditCalls = audit.record.mock.calls.length;

    expect(worker.abandonActive()).toEqual(['evt-1']);
    const err = await outcome; // settles without waiting for the handler
    expect(err).toBeInstanceOf(DeliveryAbandonedError);
    expect(err).toBeInstanceOf(LeaseLostError);
    expect(observed?.aborted).toBe(true);
    expect(observed?.reason).toBeInstanceOf(DeliveryAbandonedError);

    finish();
    await Promise.all(worker.inFlight());
    expect(worker.inFlight()).toHaveLength(0);
    expect(idempotency.markProcessed).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled(); // no dead letter
    expect(audit.record.mock.calls.length).toBe(auditCalls); // no delivered audit
  });

  it('a handler that fails after abandonment is neither retried nor dead-lettered', async () => {
    let fail!: (err: Error) => void;
    const handler = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    const { worker, idempotency, db } = setup(handler);
    const outcome = worker.deliver(makeEnvelope()).catch((err: unknown) => err);
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    worker.abandonActive();
    expect(await outcome).toBeInstanceOf(DeliveryAbandonedError);
    fail(new Error('downstream closed'));
    await Promise.all(worker.inFlight());
    expect(handler).toHaveBeenCalledTimes(1);
    expect(idempotency.markProcessed).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('a cooperative handler sees the abort and unwinds', async () => {
    const { worker, idempotency } = setup(
      (_env, delivery) =>
        new Promise<void>((_resolve, reject) => {
          delivery?.signal.addEventListener('abort', () => reject(delivery.signal.reason), {
            once: true,
          });
        }),
    );
    const outcome = worker.deliver(makeEnvelope()).catch((err: unknown) => err);
    await vi.waitFor(() => expect(worker.inFlight()).toHaveLength(1));
    worker.abandonActive();
    expect(await outcome).toBeInstanceOf(DeliveryAbandonedError);
    await Promise.all(worker.inFlight());
    expect(idempotency.markProcessed).not.toHaveBeenCalled();
  });

  it('abandons nothing when idle, and finished deliveries are not tracked', async () => {
    const { worker, idempotency } = setup(async () => {});
    await worker.deliver(makeEnvelope());
    expect(idempotency.markProcessed).toHaveBeenCalledTimes(1);
    await Promise.all(worker.inFlight());
    expect(worker.inFlight()).toHaveLength(0);
    expect(worker.abandonActive()).toEqual([]);
  });

  it('serializes concurrent duplicate deliveries for the same (eventId, consumerId) to preserve idempotency', async () => {
    const processed = new Set<string>();
    const idempotency = {
      isProcessed: vi.fn(async (eventId: string, consumerId: string) =>
        processed.has(`${eventId}:${consumerId}`),
      ),
      markProcessed: vi.fn(async (eventId: string, consumerId: string) => {
        processed.add(`${eventId}:${consumerId}`);
      }),
    };
    const consumers = new ConsumerRegistry();
    let handlerRuns = 0;
    consumers.register({
      id: 'c-dup',
      eventTypes: ['order.created'],
      handler: async () => {
        handlerRuns += 1;
        await new Promise((r) => setTimeout(r, 20));
      },
    });
    const worker = createEventWorker({
      db: mockDb(),
      queue: createInMemoryQueue(),
      consumers,
      idempotency,
    });
    const env = makeEnvelope({ id: 'evt-dup-1' });
    await Promise.all([worker.deliver(env), worker.deliver(env)]);
    expect(handlerRuns).toBe(1);
    expect(idempotency.markProcessed).toHaveBeenCalledTimes(1);
  });

  it('delivers matched consumers for the same event sequentially so peak concurrency stays 1 by default', async () => {
    const idempotency = {
      isProcessed: vi.fn().mockResolvedValue(false),
      markProcessed: vi.fn().mockResolvedValue(undefined),
    };
    const consumers = new ConsumerRegistry();
    let inFlight = 0;
    let peak = 0;
    let completed = 0;
    for (let i = 0; i < 5; i++) {
      consumers.register({
        id: `c-seq-${i}`,
        eventTypes: ['order.created'],
        handler: async () => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((r) => setTimeout(r, 10));
          inFlight -= 1;
          completed += 1;
        },
      });
    }
    const worker = createEventWorker({
      db: mockDb(),
      queue: createInMemoryQueue(),
      consumers,
      idempotency,
    });
    await worker.deliver(makeEnvelope({ id: 'evt-seq-1' }));
    expect(completed).toBe(5);
    expect(peak).toBe(1);
  });

  it('rejects non-integer, NaN, infinite, or < 1 consumerConcurrency values', () => {
    const base = {
      db: mockDb(),
      queue: createInMemoryQueue(),
      consumers: new ConsumerRegistry(),
      idempotency: {
        isProcessed: vi.fn().mockResolvedValue(false),
        markProcessed: vi.fn().mockResolvedValue(undefined),
      },
    };
    for (const invalid of [Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => createEventWorker({ ...base, consumerConcurrency: invalid })).toThrow(
        /consumerConcurrency/,
      );
    }
  });

  it('captures validated consumerConcurrency at construction so post-construction config mutations cannot drop deliveries', async () => {
    const consumers = new ConsumerRegistry();
    const ran: string[] = [];
    for (const id of ['c-mut-1', 'c-mut-2']) {
      consumers.register({
        id,
        eventTypes: ['order.created'],
        handler: async () => {
          ran.push(id);
        },
      });
    }
    const config = {
      db: mockDb(),
      queue: createInMemoryQueue(),
      consumers,
      idempotency: {
        isProcessed: vi.fn().mockResolvedValue(false),
        markProcessed: vi.fn().mockResolvedValue(undefined),
      },
      consumerConcurrency: 2,
    };
    const worker = createEventWorker(config);
    // Mutate the config object after construction — must NOT bypass validation or drop consumers
    config.consumerConcurrency = 0;
    await worker.deliver(makeEnvelope({ id: 'evt-mut-1' }));
    expect(ran.sort()).toEqual(['c-mut-1', 'c-mut-2']);
  });
});
