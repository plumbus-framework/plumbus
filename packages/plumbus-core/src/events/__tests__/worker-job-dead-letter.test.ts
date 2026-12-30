import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { JobExecutionStatus } from '../../jobs/schema.js';
import { ConsumerRegistry } from '../consumer-registry.js';
import { createInMemoryQueue } from '../queue.js';
import { createEventWorker } from '../worker.js';

describe('createEventWorker job dead-letter', () => {
  it('marks job_executions dead_lettered when job consumer exhausts retries', async () => {
    const consumers = new ConsumerRegistry();
    consumers.register({
      id: 'job:ops:sync',
      eventTypes: ['job.ops.sync'],
      maxRetries: 1,
      handler: async () => {
        throw new Error('boom');
      },
    });

    const db = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockResolvedValue(undefined),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue({ rowCount: 1 }),
        }),
      }),
      select: vi.fn(),
      delete: vi.fn(),
      execute: vi.fn(),
    } as never;

    const idempotency = {
      isProcessed: vi.fn().mockResolvedValue(false),
      markProcessed: vi.fn().mockResolvedValue(undefined),
    };

    const worker = createEventWorker({
      db,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: idempotency as never,
      defaultMaxRetries: 1,
      retryBackoffBaseMs: 1,
      retryBackoffMaxMs: 1,
    });

    await worker.deliver({
      id: 'evt-1',
      eventType: 'job.ops.sync',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c1',
      payload: {
        jobExecutionId: '00000000-0000-4000-8000-000000000099',
        input: {},
        capability: { domain: 'ops', name: 'sync' },
        source: 'http',
      },
    });

    expect(db.insert).toHaveBeenCalled();
    expect(db.update).toHaveBeenCalled();
    const setCall = db.update.mock.results[0]?.value.set.mock.calls[0]?.[0];
    expect(setCall?.status).toBe(JobExecutionStatus.DeadLettered);

    // Terminal markDeadLettered update must fence by expected capability (ops.sync)
    // so a transient lookup failure on the final attempt cannot dead-letter an unrelated job UUID.
    const whereExpr =
      db.update.mock.results[0]?.value.set.mock.results[0]?.value.where.mock.calls[0]?.[0];
    const query = new PgDialect().sqlToQuery(whereExpr);
    expect(query.sql).toContain('"capability_domain" =');
    expect(query.sql).toContain('"capability_name" =');
    expect(query.params).toEqual(
      expect.arrayContaining(['00000000-0000-4000-8000-000000000099', 'ops', 'sync']),
    );
  });

  it('skips markDeadLettered for non-UUID jobExecutionId and stores non-null {} for null dead-letter payload', async () => {
    const consumers = new ConsumerRegistry();
    consumers.register({
      id: 'job:ops:sync',
      eventTypes: ['job.ops.sync'],
      maxRetries: 1,
      handler: async () => {
        throw new Error('boom');
      },
    });

    const inserted: Record<string, unknown>[] = [];
    const db = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn(async (val: Record<string, unknown>) => {
          inserted.push(val);
        }),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue({ rowCount: 1 }),
        }),
      }),
      select: vi.fn(),
      delete: vi.fn(),
      execute: vi.fn(),
    } as never;

    const worker = createEventWorker({
      db,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: {
        isProcessed: vi.fn().mockResolvedValue(false),
        markProcessed: vi.fn().mockResolvedValue(undefined),
      } as never,
      defaultMaxRetries: 1,
      retryBackoffBaseMs: 1,
      retryBackoffMaxMs: 1,
    });

    await worker.deliver({
      id: 'evt-non-uuid',
      eventType: 'job.ops.sync',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c2',
      payload: {
        jobExecutionId: 'not-a-uuid',
        input: {},
        capability: { domain: 'ops', name: 'sync' },
      },
    });

    await worker.deliver({
      id: 'evt-null-payload',
      eventType: 'job.ops.sync',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c3',
      payload: null as never,
    });

    expect((db as any).update).not.toHaveBeenCalled();
    expect(inserted).toHaveLength(2);
    expect(inserted[1]?.payload).toEqual({});
  });

  it('uses structured jobCapability fence for colon-containing domains and skips unfenced updates when ambiguous', async () => {
    const consumers = new ConsumerRegistry();
    consumers.register({
      id: 'job:ops:eu:sync',
      eventTypes: ['job.ops:eu.sync'],
      maxRetries: 1,
      jobCapability: { domain: 'ops:eu', name: 'sync' },
      handler: async () => {
        throw new Error('lookup failed');
      },
    });
    consumers.register({
      id: 'job:ambiguous:a:b',
      eventTypes: ['job.ambiguous'],
      maxRetries: 1,
      handler: async () => {
        throw new Error('lookup failed');
      },
    });

    const whereExprs: unknown[] = [];
    const db = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockResolvedValue(undefined),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(async (expr: unknown) => {
            whereExprs.push(expr);
            return { rowCount: 0 };
          }),
        }),
      }),
      select: vi.fn(),
      delete: vi.fn(),
      execute: vi.fn(),
    } as never;

    const worker = createEventWorker({
      db,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: {
        isProcessed: vi.fn().mockResolvedValue(false),
        markProcessed: vi.fn().mockResolvedValue(undefined),
      } as never,
      defaultMaxRetries: 1,
      retryBackoffBaseMs: 1,
      retryBackoffMaxMs: 1,
    });

    await worker.deliver({
      id: 'evt-colon-domain',
      eventType: 'job.ops:eu.sync',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c-colon',
      payload: {
        jobExecutionId: '00000000-0000-4000-8000-0000000000a1',
        input: {},
        capability: { domain: 'ops:eu', name: 'sync' },
        source: 'http',
      },
    });

    // Structured jobCapability preserves the exact domain/name fence even with ':' in domain
    expect(whereExprs).toHaveLength(1);
    const query = new PgDialect().sqlToQuery(whereExprs[0] as never);
    expect(query.sql).toContain('"capability_domain" =');
    expect(query.sql).toContain('"capability_name" =');
    expect(query.params).toEqual(
      expect.arrayContaining(['00000000-0000-4000-8000-0000000000a1', 'ops:eu', 'sync']),
    );

    // Ambiguous consumer ID without jobCapability must skip markDeadLettered rather than issue an unfenced UPDATE
    await worker.deliver({
      id: 'evt-ambiguous',
      eventType: 'job.ambiguous',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c-ambig',
      payload: {
        jobExecutionId: '00000000-0000-4000-8000-0000000000a2',
        input: {},
      },
    });
    expect(whereExprs).toHaveLength(1);
  });

  // A tenant envelope dead-letters on its plane; the job row is marked there when the plane holds
  // it (HTTP-enqueued jobs) and on the pool otherwise (jobs a pool-database unit enqueued, as
  // under unitDataPlane 'control-plane': the job consumer reads the pool).
  it.each([
    ['tenant plane', 1, 0],
    ['pool, when the tenant plane holds no such job', 0, 1],
  ] as const)('marks a tenant job dead_lettered on the %s', async (_where, tenantRows, poolMarks) => {
    const consumers = new ConsumerRegistry();
    consumers.register({
      id: 'job:ops:sync',
      eventTypes: ['job.ops.sync'],
      maxRetries: 1,
      handler: async () => {
        throw new Error('boom');
      },
    });
    const makeDb = (rowCount: number) =>
      ({
        // The tenant plane's idempotency lookup: nothing processed yet.
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
          }),
        }),
        insert: vi.fn().mockReturnValue({ values: vi.fn().mockResolvedValue(undefined) }),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue({ rowCount }) }),
        }),
      }) as never as {
        insert: ReturnType<typeof vi.fn>;
        update: ReturnType<typeof vi.fn>;
      };
    const pool = makeDb(1);
    const tenant = makeDb(tenantRows);
    const worker = createEventWorker({
      db: pool as never,
      queue: createInMemoryQueue(),
      consumers,
      idempotency: { isProcessed: vi.fn(async () => false), markProcessed: vi.fn() } as never,
      resolver: {
        resolve: async (tenantRef: string) => ({
          db: tenant as never,
          coreSchema: 'core_plumbus',
          packageSchemaPrefix: 'pkg_',
          tenantRef,
        }),
      },
      defaultMaxRetries: 1,
      retryBackoffBaseMs: 1,
      retryBackoffMaxMs: 1,
    });

    await worker.deliver({
      id: 'evt-2',
      eventType: 'job.ops.sync',
      version: '1',
      occurredAt: new Date(),
      actor: 'system',
      correlationId: 'c2',
      tenantId: 'tenant-a',
      payload: {
        jobExecutionId: '00000000-0000-4000-8000-000000000100',
        input: {},
        capability: { domain: 'ops', name: 'sync' },
        source: 'flow',
      },
    });

    expect(tenant.insert).toHaveBeenCalled();
    expect(pool.insert).not.toHaveBeenCalled();
    expect(tenant.update).toHaveBeenCalledTimes(1);
    expect(pool.update).toHaveBeenCalledTimes(poolMarks);
    const markedOn = poolMarks ? pool : tenant;
    const marked = markedOn.update.mock.results[0]?.value.set.mock.calls[0]?.[0];
    expect(marked?.status).toBe(JobExecutionStatus.DeadLettered);
  });
});
