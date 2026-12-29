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
});
