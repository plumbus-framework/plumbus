import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EntityRegistry } from '../../data/registry.js';
import { defineCapability } from '../../define/index.js';
import { DeliveryAbandonedError } from '../../errors/index.js';
import { createInMemoryIdempotencyStore } from '../../idempotency/index.js';
import { ConsumerRegistry } from '../../events/consumer-registry.js';
import { EventRegistry } from '../../events/registry.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { JobExecutionStatus } from '../../jobs/schema.js';
import { TrustedReplayActor } from '../../types/event.js';
import {
  type RegisterCapabilityConsumersOptions,
  registerCapabilityConsumers,
} from '../register-consumers.js';

const jobCap = defineCapability({
  name: 'syncData',
  domain: 'ops',
  kind: 'job',
  description: 'Sync data',
  input: z.object({ id: z.string() }),
  output: z.object({ done: z.boolean() }),
  access: { public: true },
  effects: { data: [], events: [], external: [] },
  handler: async () => ({ done: true }),
});

function mockDb(jobRow: Record<string, unknown>) {
  const stub = {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([jobRow]),
        }),
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue({ rowCount: 1 }),
      }),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn(async () => {}) }),
    }),
    delete: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(stub)),
  };
  return stub as never;
}

const eventHandlerCap = defineCapability({
  name: 'onOrderPlaced',
  domain: 'orders',
  kind: 'eventHandler',
  description: 'Handle order placed',
  trigger: { event: 'order.placed' },
  input: z.object({ orderId: z.string() }),
  output: z.object({ ok: z.boolean() }),
  access: { public: true },
  effects: { data: [], events: [], external: [] },
  handler: async () => ({ ok: true }),
});

function mockOutboxDb(outboxRow: Record<string, unknown> | null) {
  const stub = {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue(outboxRow ? [outboxRow] : []),
        }),
      }),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn(async () => {}) }),
    }),
    update: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(stub)),
  };
  return stub as never;
}

describe('event handler consumer IDs', () => {
  function options() {
    const capabilities = new CapabilityRegistry();
    capabilities.registerAll([
      eventHandlerCap,
      { ...eventHandlerCap, domain: 'billing', trigger: { event: 'billing.paid' } },
    ]);
    return {
      capabilities,
      consumers: new ConsumerRegistry(),
      entities: new EntityRegistry(),
      events: new EventRegistry(),
      db: mockOutboxDb(null),
      config: { environment: 'test' } as never,
    };
  }

  it('rejects ambiguous auto-registration before installing either handler', () => {
    const opts = options();
    expect(() => registerCapabilityConsumers(opts)).toThrow(
      /orders\.onOrderPlaced.*billing\.onOrderPlaced/,
    );
    expect(opts.consumers.getAll()).toHaveLength(0);
  });

  it('keeps explicit short-name overrides and their delivery IDs', () => {
    const opts = options();
    const manual = {
      id: 'onOrderPlaced',
      eventTypes: ['order.placed', 'billing.paid'],
      handler: vi.fn(),
    };
    opts.consumers.register(manual);
    registerCapabilityConsumers(opts);
    expect(opts.consumers.getAll()).toEqual([manual]);
  });
});

it.each([
  'job',
  'eventHandler',
] as const)('replays keyed nested calls from %s deliveries', async (kind) => {
  const capabilities = new CapabilityRegistry();
  const charge = vi.fn(async () => ({ ok: true }));
  const checkout = vi.fn();
  const contract = {
    domain: 'billing',
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    access: { public: true },
    effects: { data: [], events: [], external: [] },
  };
  capabilities.register(
    defineCapability({ ...contract, kind: 'action', name: 'charge', handler: charge }),
  );
  capabilities.register(
    defineCapability({
      ...contract,
      kind,
      name: 'checkout',
      ...(kind === 'eventHandler' ? { trigger: { event: 'order.placed' } } : {}),
      effects: { ...contract.effects, capabilities: ['billing.charge'] },
      handler: async (ctx) => {
        checkout();
        await ctx.capabilities.invoke('billing.charge', {}, { idempotencyKey: 'order-1' });
        return { ok: true };
      },
    }),
  );
  const consumers = new ConsumerRegistry();
  const capability = { domain: 'billing', name: 'checkout' };
  const db =
    kind === 'job'
      ? mockDb({
          id: '00000000-0000-4000-8000-000000000001',
          capabilityDomain: capability.domain,
          capabilityName: capability.name,
          status: JobExecutionStatus.Queued,
          inputJson: {},
          authSnapshotJson: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
        })
      : mockOutboxDb({ tenantId: 't1', eventType: 'order.placed' });
  registerCapabilityConsumers({
    capabilities,
    consumers,
    entities: new EntityRegistry(),
    events: new EventRegistry(),
    db,
    config: { environment: 'test' } as never,
    idempotencyStore: createInMemoryIdempotencyStore(),
  });
  const consumer = consumers.getById(kind === 'job' ? 'job:billing:checkout' : 'checkout');
  for (const id of ['first', 'retry']) {
    await consumer?.handler({
      id,
      eventType: kind === 'job' ? 'job.billing.checkout' : 'order.placed',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c1',
      payload:
        kind === 'job'
          ? {
              jobExecutionId: '00000000-0000-4000-8000-000000000001',
              capability,
              input: {},
              source: 'http',
            }
          : {},
    });
  }
  expect(checkout).toHaveBeenCalledTimes(2);
  expect(charge).toHaveBeenCalledTimes(1);
});

describe('registerCapabilityConsumers eventHandler tenant binding', () => {
  it('rejects delivery when outbox row is missing (fail closed)', async () => {
    const capabilities = new CapabilityRegistry();
    capabilities.register(eventHandlerCap);
    const consumers = new ConsumerRegistry();
    const entities = new EntityRegistry();
    const events = new EventRegistry();

    registerCapabilityConsumers({
      capabilities,
      consumers,
      events,
      entities,
      db: mockOutboxDb(null),
      config: { environment: 'test' } as never,
    });

    const consumer = consumers.getById('onOrderPlaced');
    await expect(
      consumer?.handler({
        id: 'forged-1',
        eventType: 'order.placed',
        version: '1',
        occurredAt: new Date(),
        actor: 'attacker',
        tenantId: 'tenant-evil',
        correlationId: 'c1',
        payload: { orderId: 'o1' },
      }),
    ).rejects.toThrow('no outbox row');
  });

  it('allows trusted ops replay without outbox row when tenant is present', async () => {
    const capabilities = new CapabilityRegistry();
    capabilities.register(eventHandlerCap);
    const consumers = new ConsumerRegistry();
    const entities = new EntityRegistry();
    const events = new EventRegistry();

    registerCapabilityConsumers({
      capabilities,
      consumers,
      events,
      entities,
      db: mockOutboxDb(null),
      config: { environment: 'test' } as never,
    });

    const consumer = consumers.getById('onOrderPlaced');
    await expect(
      consumer?.handler({
        id: 'dlq-retry-1',
        eventType: 'order.placed',
        version: '1',
        occurredAt: new Date(),
        actor: TrustedReplayActor.OpsRetry,
        tenantId: 'tenant-a',
        correlationId: 'c1',
        payload: { orderId: 'o1' },
      }),
    ).resolves.toBeUndefined();
  });

  it('uses outbox tenant when row exists', async () => {
    const capabilities = new CapabilityRegistry();
    capabilities.register(eventHandlerCap);
    const consumers = new ConsumerRegistry();
    const entities = new EntityRegistry();
    const events = new EventRegistry();

    registerCapabilityConsumers({
      capabilities,
      consumers,
      events,
      entities,
      db: mockOutboxDb({ tenantId: 'tenant-db', eventType: 'order.placed' }),
      config: { environment: 'test' } as never,
    });

    const consumer = consumers.getById('onOrderPlaced');
    await consumer?.handler({
      id: 'evt-1',
      eventType: 'order.placed',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      tenantId: 'tenant-db',
      correlationId: 'c1',
      payload: { orderId: 'o1' },
    });
  });
});

describe('registerCapabilityConsumers job security', () => {
  it('uses auth snapshot from DB and ignores queue payload auth', async () => {
    const capabilities = new CapabilityRegistry();
    capabilities.register(jobCap);
    const consumers = new ConsumerRegistry();
    const entities = new EntityRegistry();
    entities.registerAll([]);
    const events = new EventRegistry();
    events.registerAll([]);

    const db = mockDb({
      id: '00000000-0000-4000-8000-000000000001',
      capabilityDomain: 'ops',
      capabilityName: 'syncData',
      status: JobExecutionStatus.Queued,
      inputJson: { id: 'x' },
      authSnapshotJson: {
        userId: 'real-user',
        roles: ['admin'],
        scopes: [],
        provider: 'db',
        tenantId: 'tenant-a',
      },
      tenantId: 'tenant-a',
    });

    registerCapabilityConsumers({
      capabilities,
      consumers,
      events,
      entities,
      db,
      config: { environment: 'test' } as never,
    });

    const consumer = consumers.getById('job:ops:syncData');
    expect(consumer).toBeDefined();

    await consumer?.handler({
      id: 'env-1',
      eventType: 'job.ops.syncData',
      version: '1',
      occurredAt: new Date(),
      actor: 'attacker',
      tenantId: 'tenant-b',
      correlationId: 'c1',
      payload: {
        jobExecutionId: '00000000-0000-4000-8000-000000000001',
        input: { id: 'x' },
        capability: { domain: 'ops', name: 'syncData' },
        source: 'http',
        auth: {
          userId: 'attacker',
          roles: ['admin'],
          scopes: [],
          provider: 'queue',
          tenantId: 'tenant-b',
        },
      },
    });

    expect(db.update).toHaveBeenCalled();
  });

  it('throws when markRunning loses claim so the worker retries delivery', async () => {
    const capabilities = new CapabilityRegistry();
    capabilities.register(jobCap);
    const consumers = new ConsumerRegistry();
    const entities = new EntityRegistry();
    const events = new EventRegistry();

    const db = mockDb({
      id: '00000000-0000-4000-8000-000000000002',
      capabilityDomain: 'ops',
      capabilityName: 'syncData',
      status: JobExecutionStatus.Running,
      startedAt: new Date(),
      inputJson: { id: 'x' },
      authSnapshotJson: {
        userId: 'u',
        roles: [],
        scopes: [],
        provider: 'test',
      },
    });
    db.update = vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue({ rowCount: 0 }),
      }),
    });

    registerCapabilityConsumers({
      capabilities,
      consumers,
      events,
      entities,
      db,
      config: { environment: 'test', queue: { visibilityTimeoutSec: 30 } } as never,
    });

    const consumer = consumers.getById('job:ops:syncData');
    await expect(
      consumer?.handler({
        id: 'env-2',
        eventType: 'job.ops.syncData',
        version: '1',
        occurredAt: new Date(),
        actor: 'system',
        correlationId: 'c2',
        payload: {
          jobExecutionId: '00000000-0000-4000-8000-000000000002',
          input: { id: 'x' },
          capability: { domain: 'ops', name: 'syncData' },
          source: 'http',
        },
      }),
    ).rejects.toThrow('claim failed — will retry');
  });

  it('acks duplicate delivery when job is already terminal', async () => {
    const capabilities = new CapabilityRegistry();
    capabilities.register(jobCap);
    const consumers = new ConsumerRegistry();
    const entities = new EntityRegistry();
    const events = new EventRegistry();

    const db = mockDb({
      id: '00000000-0000-4000-8000-000000000003',
      capabilityDomain: 'ops',
      capabilityName: 'syncData',
      status: JobExecutionStatus.Completed,
      inputJson: { id: 'x' },
      authSnapshotJson: {
        userId: 'u',
        roles: [],
        scopes: [],
        provider: 'test',
      },
    });
    db.update = vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue({ rowCount: 0 }),
      }),
    });

    registerCapabilityConsumers({
      capabilities,
      consumers,
      events,
      entities,
      db,
      config: { environment: 'test', queue: { visibilityTimeoutSec: 30 } } as never,
    });

    const consumer = consumers.getById('job:ops:syncData');
    await consumer?.handler({
      id: 'env-3',
      eventType: 'job.ops.syncData',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c3',
      payload: {
        jobExecutionId: '00000000-0000-4000-8000-000000000003',
        input: { id: 'x' },
        capability: { domain: 'ops', name: 'syncData' },
        source: 'http',
      },
    });

    expect(db.update).toHaveBeenCalledTimes(1);
  });

  it('claims and executes a queued job in 1 DB RTT via RETURNING without calling select', async () => {
    const capabilities = new CapabilityRegistry();
    const transform = vi.fn((id: string) => `job:${id}`);
    const handlerSpy = vi.fn(async () => ({ done: true }));
    capabilities.register(
      defineCapability({
        name: 'syncData',
        domain: 'ops',
        kind: 'job',
        description: 'Sync data',
        input: z.object({ id: z.string().transform(transform) }),
        output: z.object({ done: z.boolean() }),
        access: { public: true },
        effects: { data: [], events: [], external: [] },
        handler: handlerSpy,
      }),
    );
    const consumers = new ConsumerRegistry();
    const select = vi.fn();
    const row: Record<string, unknown> = {
      id: '00000000-0000-4000-8000-000000000004',
      capabilityDomain: 'ops',
      capabilityName: 'syncData',
      status: JobExecutionStatus.Queued,
      inputJson: { id: 'x' },
      outputJson: null,
      errorJson: null,
      authSnapshotJson: {
        userId: 'real-user',
        roles: ['admin'],
        scopes: [],
        provider: 'db',
        tenantId: 'tenant-a',
      },
      tenantId: 'tenant-a',
      correlationId: 'c1',
      source: 'http',
      createdAt: new Date(),
      startedAt: null,
      completedAt: null,
    };
    const db: any = {
      select,
      update: vi.fn().mockImplementation(() => ({
        set: vi.fn().mockImplementation((vals: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation(() => {
            let p: Promise<unknown> | undefined;
            return {
              returning: vi.fn().mockImplementation(async () => {
                if (vals.status === JobExecutionStatus.Running) {
                  if (row.status !== JobExecutionStatus.Queued) return [];
                  Object.assign(row, vals);
                  return [{ ...row }];
                }
                Object.assign(row, vals);
                return [{ ...row }];
              }),
              then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
                p ??= Promise.resolve().then(() => {
                  Object.assign(row, vals);
                  return { rowCount: 1 };
                });
                return p.then(resolve, reject);
              },
            };
          }),
        })),
      })),
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn(async () => {}) }),
      }),
      delete: vi.fn(),
      execute: vi.fn(),
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
    };

    registerCapabilityConsumers({
      capabilities,
      consumers,
      events: new EventRegistry(),
      entities: new EntityRegistry(),
      db,
      config: { environment: 'test', queue: { visibilityTimeoutSec: 30 } } as never,
    });

    const consumer = consumers.getById('job:ops:syncData');
    await consumer?.handler({
      id: 'env-single-rtt',
      eventType: 'job.ops.syncData',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c1',
      payload: {
        jobExecutionId: '00000000-0000-4000-8000-000000000004',
        input: { id: 'ignored-queue-copy' },
        capability: { domain: 'ops', name: 'syncData' },
        source: 'http',
      },
    });

    expect(transform).toHaveBeenCalledExactlyOnceWith('x', expect.anything());
    expect(handlerSpy).toHaveBeenCalledExactlyOnceWith(expect.anything(), { id: 'job:x' });
    expect(select).not.toHaveBeenCalled();
    expect(row.status).toBe(JobExecutionStatus.Completed);
  });

  it('prevents duplicate execution under concurrent double-claim race on the same job', async () => {
    const capabilities = new CapabilityRegistry();
    const handlerSpy = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { done: true };
    });
    capabilities.register(
      defineCapability({
        name: 'syncData',
        domain: 'ops',
        kind: 'job',
        description: 'Sync data',
        input: z.object({ id: z.string() }),
        output: z.object({ done: z.boolean() }),
        access: { public: true },
        effects: { data: [], events: [], external: [] },
        handler: handlerSpy,
      }),
    );
    const consumers = new ConsumerRegistry();
    const row: Record<string, unknown> = {
      id: '00000000-0000-4000-8000-000000000005',
      capabilityDomain: 'ops',
      capabilityName: 'syncData',
      status: JobExecutionStatus.Queued,
      inputJson: { id: 'x' },
      outputJson: null,
      errorJson: null,
      authSnapshotJson: {
        userId: 'real-user',
        roles: ['admin'],
        scopes: [],
        provider: 'db',
        tenantId: 'tenant-a',
      },
      tenantId: 'tenant-a',
      correlationId: 'c1',
      source: 'http',
      createdAt: new Date(),
      startedAt: null,
      completedAt: null,
    };
    const db: any = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(async () => [{ ...row }]),
          }),
        }),
      }),
      update: vi.fn().mockImplementation(() => ({
        set: vi.fn().mockImplementation((vals: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation(() => {
            let p: Promise<unknown> | undefined;
            return {
              returning: vi.fn().mockImplementation(async () => {
                if (vals.status === JobExecutionStatus.Running) {
                  if (row.status !== JobExecutionStatus.Queued) return [];
                  Object.assign(row, vals);
                  return [{ ...row }];
                }
                Object.assign(row, vals);
                return [{ ...row }];
              }),
              then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
                p ??= Promise.resolve().then(() => {
                  Object.assign(row, vals);
                  return { rowCount: 1 };
                });
                return p.then(resolve, reject);
              },
            };
          }),
        })),
      })),
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({ onConflictDoNothing: vi.fn(async () => {}) }),
      }),
      delete: vi.fn(),
      execute: vi.fn(),
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
    };

    registerCapabilityConsumers({
      capabilities,
      consumers,
      events: new EventRegistry(),
      entities: new EntityRegistry(),
      db,
      config: { environment: 'test', queue: { visibilityTimeoutSec: 30 } } as never,
    });

    const consumer = consumers.getById('job:ops:syncData');
    if (!consumer) throw new Error('job consumer not registered');
    const env = {
      id: 'env-race',
      eventType: 'job.ops.syncData',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c1',
      payload: {
        jobExecutionId: '00000000-0000-4000-8000-000000000005',
        input: { id: 'x' },
        capability: { domain: 'ops', name: 'syncData' },
        source: 'http',
      },
    };

    const outcomes = await Promise.allSettled([consumer.handler(env), consumer.handler(env)]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      message: expect.stringContaining('claim failed — will retry'),
      metadata: { deliveryDeferred: true },
    });
    expect(handlerSpy).toHaveBeenCalledTimes(1);
  });
});

describe('registerCapabilityConsumers onCapabilityError', () => {
  const failingEventHandlerCap = defineCapability({
    name: 'onOrderPlaced',
    domain: 'orders',
    kind: 'eventHandler',
    description: 'Handle order placed',
    trigger: { event: 'order.placed' },
    input: z.object({ orderId: z.string() }),
    output: z.object({ ok: z.boolean() }),
    access: { public: true },
    effects: { data: [], events: [], external: [] },
    handler: async (ctx) => {
      throw ctx.errors.conflict('Already handled', { key: 'k1' });
    },
  });

  const failingJobCap = defineCapability({
    name: 'syncData',
    domain: 'ops',
    kind: 'job',
    description: 'Sync data',
    input: z.object({ id: z.string() }),
    output: z.object({ done: z.boolean() }),
    access: { public: true },
    effects: { data: [], events: [], external: [] },
    handler: async (ctx) => {
      throw ctx.errors.conflict('Already synced');
    },
  });

  const delivery = (payload: Record<string, unknown>) => ({
    id: 'evt-1',
    eventType: 'order.placed',
    version: '1',
    occurredAt: new Date(),
    actor: 'system',
    tenantId: 'tenant-db',
    correlationId: 'c1',
    payload,
  });

  function registerEventHandler(
    cap: Parameters<CapabilityRegistry['register']>[0],
    onCapabilityError: NonNullable<RegisterCapabilityConsumersOptions['onCapabilityError']>,
  ) {
    const capabilities = new CapabilityRegistry();
    capabilities.register(cap);
    const consumers = new ConsumerRegistry();
    const db = mockOutboxDb({ tenantId: 'tenant-db', eventType: 'order.placed' });
    registerCapabilityConsumers({
      capabilities,
      consumers,
      events: new EventRegistry(),
      entities: new EntityRegistry(),
      db,
      config: { environment: 'test' } as never,
      onCapabilityError,
    });
    return { handler: consumers.getById('onOrderPlaced')?.handler, db };
  }

  it('fires with source event when an event handler fails, then throws for retry', async () => {
    const onCapabilityError = vi.fn();
    const { handler, db } = registerEventHandler(failingEventHandlerCap, onCapabilityError);

    await expect(handler?.(delivery({ orderId: 'o1' }))).rejects.toThrow('Already handled');

    expect(onCapabilityError).toHaveBeenCalledTimes(1);
    expect(onCapabilityError).toHaveBeenCalledWith({
      capabilityName: 'onOrderPlaced',
      domain: 'orders',
      errorCode: 'conflict',
      errorMessage: 'Already handled',
      metadata: { key: 'k1' },
      userId: 'event-worker',
      tenantId: 'tenant-db',
      db,
      source: 'event',
    });
  });

  it('runs an event input transform once and hands its result to the handler', async () => {
    const transform = vi.fn((id: string) => `order:${id}`);
    const received: string[] = [];
    const { handler } = registerEventHandler(
      {
        ...eventHandlerCap,
        input: z.object({ orderId: z.string().transform(transform) }),
        handler: async (_ctx, input) => {
          received.push(input.orderId);
          return { ok: true };
        },
      },
      vi.fn(),
    );
    await handler?.(delivery({ orderId: 'o1' }));
    expect(received).toEqual(['order:o1']);
    expect(transform).toHaveBeenCalledTimes(1);
  });

  it('does not fire on success or when the payload is rejected before execution', async () => {
    const onCapabilityError = vi.fn();
    const { handler } = registerEventHandler(eventHandlerCap, onCapabilityError);

    await handler?.(delivery({ orderId: 'o1' }));
    await expect(handler?.(delivery({}))).rejects.toThrow('Event payload validation failed');

    expect(onCapabilityError).not.toHaveBeenCalled();
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('hook down');
      },
    ],
    ['rejects', async () => Promise.reject(new Error('hook down'))],
  ])('keeps the event outcome when the hook %s', async (_label, hook) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { handler } = registerEventHandler(failingEventHandlerCap, hook);

    await expect(handler?.(delivery({ orderId: 'o1' }))).rejects.toThrow('Already handled');

    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith('[plumbus] Hook "onCapabilityError" failed: hook down'),
    );
    warn.mockRestore();
  });

  function registerFailingJob(
    onMcpJobComplete: NonNullable<RegisterCapabilityConsumersOptions['onMcpJobComplete']>,
    onCapabilityError: NonNullable<RegisterCapabilityConsumersOptions['onCapabilityError']>,
  ) {
    const capabilities = new CapabilityRegistry();
    capabilities.register(failingJobCap);
    const consumers = new ConsumerRegistry();
    const db = mockDb({
      id: '00000000-0000-4000-8000-000000000001',
      capabilityDomain: 'ops',
      capabilityName: 'syncData',
      status: JobExecutionStatus.Queued,
      inputJson: { id: 'x' },
      authSnapshotJson: {
        userId: 'real-user',
        roles: [],
        scopes: [],
        provider: 'db',
        tenantId: 'tenant-a',
      },
      tenantId: 'tenant-a',
    });
    registerCapabilityConsumers({
      capabilities,
      consumers,
      events: new EventRegistry(),
      entities: new EntityRegistry(),
      db,
      config: { environment: 'test' } as never,
      onMcpJobComplete,
      onCapabilityError,
    });
    const run = () =>
      consumers.getById('job:ops:syncData')?.handler({
        id: 'env-1',
        eventType: 'job.ops.syncData',
        version: '1',
        occurredAt: new Date(),
        actor: 'system',
        correlationId: 'c1',
        payload: {
          jobExecutionId: '00000000-0000-4000-8000-000000000001',
          input: { id: 'x' },
          capability: { domain: 'ops', name: 'syncData' },
          source: 'http',
        },
      });
    return { db, run };
  }

  it('fires with source job after the job is marked failed', async () => {
    const onMcpJobComplete = vi.fn(async () => {});
    const onCapabilityError = vi.fn();
    const { db, run } = registerFailingJob(onMcpJobComplete, onCapabilityError);

    await expect(run()).rejects.toThrow('Already synced');

    expect(onMcpJobComplete).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-000000000001',
      'failed',
      undefined,
      expect.objectContaining({ code: 'conflict' }),
      'tenant-a',
    );
    expect(onCapabilityError).toHaveBeenCalledTimes(1);
    expect(onCapabilityError.mock.invocationCallOrder[0]).toBeGreaterThan(
      onMcpJobComplete.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(onCapabilityError).toHaveBeenCalledWith({
      capabilityName: 'syncData',
      domain: 'ops',
      errorCode: 'conflict',
      errorMessage: 'Already synced',
      metadata: undefined,
      userId: 'real-user',
      tenantId: 'tenant-a',
      db,
      source: 'job',
    });
  });

  it('still fires for a failed job when onMcpJobComplete throws', async () => {
    const onCapabilityError = vi.fn();
    const { run } = registerFailingJob(async () => {
      throw new Error('task sync down');
    }, onCapabilityError);

    await expect(run()).rejects.toThrow('task sync down');

    expect(onCapabilityError).toHaveBeenCalledTimes(1);
    expect(onCapabilityError).toHaveBeenCalledWith(
      expect.objectContaining({ capabilityName: 'syncData', source: 'job' }),
    );
  });
});

describe('registerCapabilityConsumers — abandonment at worker shutdown', () => {
  function jobRow(id: string) {
    return {
      id,
      capabilityDomain: 'ops',
      capabilityName: 'slowJob',
      status: JobExecutionStatus.Queued,
      inputJson: { id: 'x' },
      authSnapshotJson: { userId: 'u', roles: [], scopes: [], provider: 'test' },
      tenantId: null,
    };
  }

  function trackingDb(row: Record<string, unknown>) {
    const sets: Record<string, unknown>[] = [];
    const db = mockDb(row) as any;
    db.update = vi.fn().mockReturnValue({
      set: vi.fn().mockImplementation((values: Record<string, unknown>) => {
        sets.push(values);
        return { where: vi.fn().mockResolvedValue({ rowCount: 1 }) };
      }),
    });
    return { db, sets };
  }

  function jobEnvelope(jobExecutionId: string) {
    return {
      id: `env-${jobExecutionId}`,
      eventType: 'job.ops.slowJob',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c',
      payload: {
        jobExecutionId,
        input: { id: 'x' },
        capability: { domain: 'ops', name: 'slowJob' },
        source: 'http',
      },
    };
  }

  function register(handler: (ctx: any) => Promise<{ done: boolean }>, db: unknown) {
    const capabilities = new CapabilityRegistry();
    capabilities.register(
      defineCapability({
        name: 'slowJob',
        domain: 'ops',
        kind: 'job',
        description: 'Slow job',
        input: z.object({ id: z.string() }),
        output: z.object({ done: z.boolean() }),
        access: { public: true },
        effects: { data: [], events: [], external: [] },
        handler: async (ctx) => handler(ctx),
      }),
    );
    const consumers = new ConsumerRegistry();
    const onMcpJobComplete = vi.fn(async () => {});
    const onCapabilityError = vi.fn();
    registerCapabilityConsumers({
      capabilities,
      consumers,
      events: new EventRegistry(),
      entities: new EntityRegistry(),
      db: db as never,
      config: { environment: 'test', queue: { visibilityTimeoutSec: 30 } } as never,
      onMcpJobComplete,
      onCapabilityError,
    });
    const consumer = consumers.getById('job:ops:slowJob');
    if (!consumer) throw new Error('job consumer not registered');
    return { consumer, onMcpJobComplete, onCapabilityError };
  }

  it('a non-cooperative job that returns after abandonment writes no result and calls no hook', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let observed: AbortSignal | undefined;
    const { db, sets } = trackingDb(jobRow('00000000-0000-4000-8000-000000000006'));
    const { consumer, onMcpJobComplete, onCapabilityError } = register(async (ctx) => {
      observed = ctx.signal;
      await gate; // ignores ctx.signal
      return { done: true };
    }, db);

    const controller = new AbortController();
    const outcome = consumer
      .handler(jobEnvelope('00000000-0000-4000-8000-000000000006') as never, {
        signal: controller.signal,
      })
      .catch((err: unknown) => err);
    await vi.waitFor(() => expect(observed).toBeDefined());
    expect(sets.map((s) => s.status)).toEqual([JobExecutionStatus.Running]);

    controller.abort(new DeliveryAbandonedError('env-job-slow'));
    expect(observed?.aborted).toBe(true);
    finish();
    expect(await outcome).toBeInstanceOf(DeliveryAbandonedError);
    // Only the claim was written: no completed/failed row, no completion hook.
    expect(sets.map((s) => s.status)).toEqual([JobExecutionStatus.Running]);
    expect(onMcpJobComplete).not.toHaveBeenCalled();
    expect(onCapabilityError).not.toHaveBeenCalled();
  });

  it('a job abandoned between claim and execution is handed back to queued and never runs', async () => {
    const { db, sets } = trackingDb(jobRow('00000000-0000-4000-8000-000000000007'));
    const run = vi.fn(async () => ({ done: true }));
    const { consumer } = register(run, db);
    const controller = new AbortController();
    // Abort as soon as the claim (queued → running) is written.
    db.update = vi.fn().mockReturnValue({
      set: vi.fn().mockImplementation((values: Record<string, unknown>) => {
        sets.push(values);
        if (values.status === JobExecutionStatus.Running) {
          controller.abort(new DeliveryAbandonedError('env-job-early'));
        }
        return { where: vi.fn().mockResolvedValue({ rowCount: 1 }) };
      }),
    });
    await expect(
      consumer.handler(jobEnvelope('00000000-0000-4000-8000-000000000007') as never, {
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(DeliveryAbandonedError);
    expect(run).not.toHaveBeenCalled();
    expect(sets.map((s) => s.status)).toEqual([
      JobExecutionStatus.Running,
      JobExecutionStatus.Queued,
    ]);
    expect(sets[1]).toMatchObject({ startedAt: null });
  });

  function fencedOutDb(row: Record<string, unknown>) {
    // The claim applies; the result write matches no row (another delivery reclaimed the job).
    const sets: Record<string, unknown>[] = [];
    const db = mockDb(row) as any;
    db.update = vi.fn().mockReturnValue({
      set: vi.fn().mockImplementation((values: Record<string, unknown>) => {
        sets.push(values);
        const rowCount = values.status === JobExecutionStatus.Running ? 1 : 0;
        return { where: vi.fn().mockResolvedValue({ rowCount }) };
      }),
    });
    return { db, sets };
  }

  it('a stale holder whose result is fenced out fires no completion hook and is acknowledged', async () => {
    const { db } = fencedOutDb(jobRow('00000000-0000-4000-8000-000000000008'));
    const { consumer, onMcpJobComplete, onCapabilityError } = register(
      async () => ({ done: true }),
      db,
    );
    await expect(
      consumer.handler(jobEnvelope('00000000-0000-4000-8000-000000000008') as never, {
        signal: new AbortController().signal,
      }),
    ).resolves.toBeUndefined();
    expect(onMcpJobComplete).not.toHaveBeenCalled();
    expect(onCapabilityError).not.toHaveBeenCalled();
  });

  it('a stale holder whose failure is fenced out fires no completion hook and is not retried', async () => {
    const { db } = fencedOutDb(jobRow('00000000-0000-4000-8000-000000000009'));
    const capabilities = new CapabilityRegistry();
    capabilities.register(
      defineCapability({
        name: 'slowJob',
        domain: 'ops',
        kind: 'job',
        description: 'Slow job',
        input: z.object({ id: z.string() }),
        output: z.object({ done: z.boolean() }),
        access: { public: true },
        effects: { data: [], events: [], external: [] },
        handler: async (ctx) => {
          throw ctx.errors.conflict('boom');
        },
      }),
    );
    const consumers = new ConsumerRegistry();
    const onMcpJobComplete = vi.fn(async () => {});
    const onCapabilityError = vi.fn();
    registerCapabilityConsumers({
      capabilities,
      consumers,
      events: new EventRegistry(),
      entities: new EntityRegistry(),
      db: db as never,
      config: { environment: 'test', queue: { visibilityTimeoutSec: 30 } } as never,
      onMcpJobComplete,
      onCapabilityError,
    });
    const consumer = consumers.getById('job:ops:slowJob');
    if (!consumer) throw new Error('job consumer not registered');
    await expect(
      consumer.handler(jobEnvelope('00000000-0000-4000-8000-000000000009') as never, {
        signal: new AbortController().signal,
      }),
    ).resolves.toBeUndefined();
    expect(onMcpJobComplete).not.toHaveBeenCalled();
    // The capability did fail in this run, so the capability error hook still reports it.
    expect(onCapabilityError).toHaveBeenCalledTimes(1);
  });

  it('a job that is not abandoned completes as before', async () => {
    const { db, sets } = trackingDb(jobRow('00000000-0000-4000-8000-00000000000a'));
    const { consumer, onMcpJobComplete } = register(async () => ({ done: true }), db);
    await consumer.handler(jobEnvelope('00000000-0000-4000-8000-00000000000a') as never, {
      signal: new AbortController().signal,
    });
    expect(sets.map((s) => s.status)).toEqual([
      JobExecutionStatus.Running,
      JobExecutionStatus.Completed,
    ]);
    expect(onMcpJobComplete).toHaveBeenCalledWith(
      '00000000-0000-4000-8000-00000000000a',
      'completed',
      { done: true },
      undefined,
      null,
    );
  });

  it('an event handler abandoned while running reports nothing and rejects with the abandonment', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const capabilities = new CapabilityRegistry();
    let observed: AbortSignal | undefined;
    capabilities.register(
      defineCapability({
        ...eventHandlerCap,
        name: 'onOrderPlacedSlow',
        handler: async (ctx) => {
          observed = ctx.signal;
          await gate;
          return { ok: false as boolean };
        },
      } as any),
    );
    const consumers = new ConsumerRegistry();
    const onCapabilityError = vi.fn();
    registerCapabilityConsumers({
      capabilities,
      consumers,
      events: new EventRegistry(),
      entities: new EntityRegistry(),
      db: mockOutboxDb({ tenantId: null, eventType: 'order.placed' }),
      config: { environment: 'test' } as never,
      onCapabilityError,
    });
    const consumer = consumers.getById('onOrderPlacedSlow');
    const controller = new AbortController();
    const outcome = consumer
      ?.handler(
        {
          id: 'evt-slow',
          eventType: 'order.placed',
          version: '1',
          occurredAt: new Date(),
          actor: 'u',
          correlationId: 'c',
          payload: { orderId: 'o1' },
        },
        { signal: controller.signal },
      )
      .catch((err: unknown) => err);
    await vi.waitFor(() => expect(observed).toBeDefined());
    controller.abort(new DeliveryAbandonedError('evt-slow'));
    finish();
    expect(await outcome).toBeInstanceOf(DeliveryAbandonedError);
    expect(onCapabilityError).not.toHaveBeenCalled();
  });

  it('validates job queue payload before claiming, preserves unowned jobs on invalid payloads, and dead-letters missing-auth or access-denied jobs on attempt 1 via EventWorker', async () => {
    const { createEventWorker } = await import('../../events/worker.js');
    const { createInMemoryQueue } = await import('../../events/queue.js');

    const restrictedJobCap = defineCapability({
      name: 'restrictedSync',
      domain: 'ops',
      kind: 'job',
      description: 'Restricted sync data',
      input: z.object({ id: z.string() }),
      output: z.object({ done: z.boolean() }),
      access: { roles: ['admin'] },
      effects: { data: [], events: [], external: [] },
      handler: async () => ({ done: true }),
    });

    const capabilities = new CapabilityRegistry();
    capabilities.register(restrictedJobCap);
    const consumers = new ConsumerRegistry();
    const events = new EventRegistry();
    const entities = new EntityRegistry();

    const validJobUuid = '00000000-0000-4000-8000-0000000000d1';
    const missingAuthUuid = '00000000-0000-4000-8000-0000000000d2';
    let currentRow: Record<string, unknown> = {
      id: validJobUuid,
      capabilityDomain: 'ops',
      capabilityName: 'restrictedSync',
      status: JobExecutionStatus.Queued,
      inputJson: { id: 'x' },
      authSnapshotJson: { userId: 'u-viewer', roles: ['viewer'], scopes: [], provider: 'test' },
      tenantId: null,
    };

    const insertedDeadLetters: Record<string, unknown>[] = [];
    const sets: Record<string, unknown>[] = [];
    const db = {
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(async () => [currentRow]),
          }),
        }),
      })),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((values: Record<string, unknown>) => {
          sets.push(values);
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockImplementation(async () => {
                // Honor the SQL capability fence so mismatched rows are not claimed
                if (
                  values.status === JobExecutionStatus.Running &&
                  (currentRow.capabilityDomain !== 'ops' ||
                    currentRow.capabilityName !== 'restrictedSync')
                ) {
                  return [];
                }
                return [{ ...currentRow, ...values }];
              }),
            }),
          };
        }),
      }),
      insert: vi.fn(() => ({
        values: vi.fn(async (val: Record<string, unknown>) => {
          insertedDeadLetters.push(val);
        }),
      })),
      delete: vi.fn(),
      execute: vi.fn(),
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
    } as never;

    registerCapabilityConsumers({
      capabilities,
      consumers,
      events,
      entities,
      db,
      config: { environment: 'test' } as never,
    });

    const onEventDeadLetter = vi.fn();
    const worker = createEventWorker({
      db,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: {
        isProcessed: vi.fn(async () => false),
        markProcessed: vi.fn(async () => {}),
      },
      onEventDeadLetter,
      retry: { maxAttempts: 3, backoff: 'fixed', baseDelayMs: 1, maxDelayMs: 10 },
    });

    // 1. Malformed payload carrying a valid existing job UUID fails permanently BEFORE claiming
    //    and NEVER calls markDeadLettered on the unowned job row.
    await worker.deliver({
      id: 'env-malformed-uuid',
      eventType: 'job.ops.restrictedSync',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c-bad-uuid',
      payload: { jobExecutionId: validJobUuid },
    });
    expect(sets).toHaveLength(0);
    expect(onEventDeadLetter).toHaveBeenCalledTimes(1);
    expect(onEventDeadLetter).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: 'permanent', attempts: 1 }),
    );

    // 2. Non-UUID jobExecutionId fails permanently BEFORE claiming and NEVER touches job_executions
    await worker.deliver({
      id: 'env-non-uuid',
      eventType: 'job.ops.restrictedSync',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c-non-uuid',
      payload: {
        jobExecutionId: 'not-a-uuid',
        capability: { domain: 'ops', name: 'restrictedSync' },
        input: { id: 'x' },
      },
    });
    expect(sets).toHaveLength(0);
    expect(onEventDeadLetter).toHaveBeenCalledTimes(2);

    // 3. Payload capability mismatch fails permanently BEFORE claiming and NEVER mutates job_executions
    await worker.deliver({
      id: 'env-cap-mismatch',
      eventType: 'job.ops.restrictedSync',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c-mismatch',
      payload: {
        jobExecutionId: validJobUuid,
        capability: { domain: 'ops', name: 'otherJob' },
        input: { id: 'x' },
      },
    });
    expect(sets).toHaveLength(0);
    expect(onEventDeadLetter).toHaveBeenCalledTimes(3);

    // 4. Genuine authorization denial (viewer role on admin-only capability) claims, records
    //    `forbidden`, throws permanent DataForbiddenError, and dead-letters on attempt 1
    await worker.deliver({
      id: 'env-job-denied',
      eventType: 'job.ops.restrictedSync',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c-denied',
      payload: {
        jobExecutionId: validJobUuid,
        input: { id: 'x' },
        capability: { domain: 'ops', name: 'restrictedSync' },
        source: 'http',
      },
    });
    expect(
      sets.some((s) => (s.errorJson as { code?: string } | undefined)?.code === 'forbidden'),
    ).toBe(true);
    expect(sets.some((s) => s.status === JobExecutionStatus.DeadLettered)).toBe(true);
    expect(onEventDeadLetter).toHaveBeenCalledTimes(4);
    expect(onEventDeadLetter).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: 'permanent', attempts: 1 }),
    );

    // 5. Missing auth snapshot claims, records `missing_auth_snapshot`, and dead-letters on attempt 1
    sets.length = 0;
    currentRow = {
      ...currentRow,
      id: missingAuthUuid,
      authSnapshotJson: null,
    };
    await worker.deliver({
      id: 'env-missing-auth',
      eventType: 'job.ops.restrictedSync',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c-missing-auth',
      payload: {
        jobExecutionId: missingAuthUuid,
        input: { id: 'x' },
        capability: { domain: 'ops', name: 'restrictedSync' },
        source: 'http',
      },
    });
    expect(
      sets.some(
        (s) => (s.errorJson as { code?: string } | undefined)?.code === 'missing_auth_snapshot',
      ),
    ).toBe(true);
    expect(sets.some((s) => s.status === JobExecutionStatus.DeadLettered)).toBe(true);
    expect(onEventDeadLetter).toHaveBeenCalledTimes(5);
    expect(onEventDeadLetter).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: 'permanent', attempts: 1 }),
    );
    expect(insertedDeadLetters.length).toBeGreaterThanOrEqual(5);

    // 6. Envelope targeting ops.restrictedSync with UUID of a queued ops.otherJob row
    //    must NEVER mark the unrelated row failed or dead-lettered.
    sets.length = 0;
    const otherJobUuid = '00000000-0000-4000-8000-0000000000d3';
    currentRow = {
      id: otherJobUuid,
      capabilityDomain: 'ops',
      capabilityName: 'otherJob',
      status: JobExecutionStatus.Queued,
      inputJson: { id: 'x' },
      authSnapshotJson: { userId: 'u-admin', roles: ['admin'], scopes: [], provider: 'test' },
      tenantId: null,
    };
    await worker.deliver({
      id: 'env-stored-mismatch',
      eventType: 'job.ops.restrictedSync',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c-stored-mismatch',
      payload: {
        jobExecutionId: otherJobUuid,
        input: { id: 'x' },
        capability: { domain: 'ops', name: 'restrictedSync' },
        source: 'http',
      },
    });
    expect(sets.some((s) => s.status === JobExecutionStatus.Failed)).toBe(false);
    expect(sets.some((s) => s.status === JobExecutionStatus.DeadLettered)).toBe(false);
    expect(sets.some((s) => s.status === JobExecutionStatus.Queued)).toBe(false);
    expect(onEventDeadLetter).toHaveBeenCalledTimes(6);
    expect(onEventDeadLetter).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: 'permanent', attempts: 1 }),
    );
  });
});
