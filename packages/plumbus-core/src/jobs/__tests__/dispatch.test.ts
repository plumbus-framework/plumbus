import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/index.js';
import {
  createInMemoryQueue,
  createRedisQueue,
  QueueBatchPublishError,
} from '../../events/queue.js';
import { dispatchQueuedJob } from '../dispatch.js';
import { persistJobIntent, publishPendingJobs } from '../pending-dispatch.js';
import { JobExecutionStatus } from '../schema.js';
import { createJobService } from '../service.js';

const jobCap = defineCapability({
  name: 'processOrder',
  domain: 'orders',
  kind: 'job',
  description: 'Process order async',
  input: z.object({ orderId: z.string() }),
  output: z.object({ ok: z.boolean() }),
  access: { public: true },
  effects: { data: [], events: [], external: [] },
  handler: async () => ({ ok: true }),
});

describe('dispatchQueuedJob', () => {
  it('equates missing and explicitly undefined optional object fields on job retries', async () => {
    const input = z.object({
      note: z.string().optional(),
      items: z.array(z.object({ id: z.string(), note: z.string().optional() })),
    });
    const auth = { roles: [], scopes: [], provider: 'test' };
    const jobId = crypto.randomUUID();
    const stored = { items: [{ id: 'one' }] };
    const existing = {
      capabilityDomain: jobCap.domain,
      capabilityName: jobCap.name,
      tenantId: null,
      authSnapshotJson: auth,
      inputJson: stored,
    };
    const values = vi.fn(() => ({ onConflictDoNothing: () => ({ returning: async () => [] }) }));
    const db = {
      insert: () => ({ values }),
      select: () => ({ from: () => ({ where: async () => [existing] }) }),
    } as never;
    const options = { db, auth, jobId, capability: { ...jobCap, input } };
    const submitted = { note: undefined, items: [{ id: 'one', note: undefined }] };
    await expect(persistJobIntent({ ...options, input: submitted })).resolves.toBe(jobId);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ inputJson: stored }));
    expect(submitted.items[0]).toHaveProperty('note');
    await expect(
      persistJobIntent({ ...options, input: { ...submitted, note: 'different' } }),
    ).rejects.toThrow('conflicts');
  });

  it('keeps redactions and strips nested fields alongside a non-idempotent transform', async () => {
    const input = z.object({
      lines: z.array(
        z.object({
          number: z.number().transform((n) => n + 1),
          code: z.string().transform(Number),
          note: z.string().transform(() => '[hidden]'),
          pin: z.number().transform(() => 0),
          title: z.string().transform((title) => `Order ${title}`),
        }),
      ),
    });
    const values = vi.fn((_row: { inputJson: unknown }) => ({
      returning: async () => [{ id: 'job-1' }],
    }));
    const jobQueue = createInMemoryQueue();
    const publish = vi.spyOn(jobQueue, 'publish');
    const raw = {
      lines: [{ number: 1, code: '01', note: 'private', pin: 1234, title: 'A', token: 'secret' }],
    };
    await dispatchQueuedJob({
      db: { insert: () => ({ values }) } as never,
      jobQueue,
      capability: { ...jobCap, input },
      input: raw,
      auth: { roles: [], scopes: [], provider: 'test' },
    });
    const expected = { lines: [{ number: 1, code: '01', note: '[hidden]', pin: 0, title: 'A' }] };
    expect(values.mock.calls[0]?.[0].inputJson).toEqual(expected);
    expect(publish.mock.calls[0]?.[0].payload).toEqual(
      expect.objectContaining({ input: expected }),
    );
    expect(input.parse(expected)).toEqual(input.parse(raw));
  });

  it('persists a generated default so parsing the queued input does not generate it again', async () => {
    const orderId = 'generated-order';
    const nextId = vi.fn(() => orderId);
    const input = z.object({ orderId: z.string().default(nextId) });
    const values = vi.fn((_row: { inputJson: unknown }) => ({
      onConflictDoNothing: () => ({ returning: async () => [{ id: 'job-1' }] }),
    }));
    await persistJobIntent({
      db: { insert: () => ({ values }) } as never,
      capability: { ...jobCap, input },
      input: {},
      auth: { roles: [], scopes: [], provider: 'test' },
    });
    const stored = values.mock.calls[0]?.[0].inputJson;
    expect(stored).toEqual({ orderId });
    expect(input.parse(stored)).toEqual({ orderId });
    expect(nextId).toHaveBeenCalledTimes(1);
  });

  it('rejects a transform that generates a new value on each parse before persisting a job', async () => {
    let sequence = 0;
    const input = z.object({ orderId: z.string() }).transform((order) => ({
      ...order,
      sequence: ++sequence,
    }));
    const insert = vi.fn();
    await expect(
      persistJobIntent({
        db: { insert } as never,
        capability: { ...jobCap, input },
        input: { orderId: 'order-1' },
        auth: { roles: [], scopes: [], provider: 'test' },
      }),
    ).rejects.toThrow('round trip');
    expect(insert).not.toHaveBeenCalled();
  });

  it('refuses a lossy round trip even if the transformed values stringify alike', async () => {
    const input = z.object({
      value: z.union([z.date(), z.string()]).transform((v) => new Set([typeof v])),
    });
    const insert = vi.fn();
    await expect(
      dispatchQueuedJob({
        db: { insert } as never,
        jobQueue: createInMemoryQueue(),
        capability: { ...jobCap, input },
        input: { value: new Date(0) },
        auth: { roles: [], scopes: [], provider: 'test' },
      }),
    ).rejects.toThrow('round trip');
    expect(insert).not.toHaveBeenCalled();
  });

  it('marks job failed when queue publish fails after DB insert', async () => {
    const db = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            {
              id: 'job-1',
              capabilityDomain: 'orders',
              capabilityName: 'processOrder',
              status: JobExecutionStatus.Queued,
              inputJson: { orderId: 'o1' },
              authSnapshotJson: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
              tenantId: 't1',
              correlationId: 'job-1',
              source: 'http',
              createdAt: new Date(),
            },
          ]),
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

    const jobQueue = createInMemoryQueue();
    vi.spyOn(jobQueue, 'publish').mockRejectedValue(new Error('redis down'));

    await expect(
      dispatchQueuedJob({
        db,
        jobQueue,
        capability: jobCap,
        input: { orderId: 'o1' },
        auth: { userId: 'u1', roles: [], scopes: [], provider: 'test', tenantId: 't1' },
        jobId: 'job-1',
      }),
    ).rejects.toThrow('redis down');

    expect(db.update).toHaveBeenCalled();
  });
});

describe('createJobService.markRunning', () => {
  it('returns false when job is not queued', async () => {
    const db = {
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue({ rowCount: 0 }),
        }),
      }),
    } as never;
    const jobs = createJobService(db);
    const claimed = await jobs.markRunning('job-1');
    expect(claimed).toBe(false);
  });
});

describe('publishPendingJobs', () => {
  it('publishes claimed rows directly from RETURNING without N+1 SELECT queries', async () => {
    const select = vi.fn();
    const updateWhere = vi.fn().mockResolvedValue({ rowCount: 1 });
    const db = {
      execute: vi.fn().mockResolvedValue([
        {
          id: 'job-1',
          capability_domain: 'orders',
          capability_name: 'processOrder',
          input_json: { orderId: 'o1' },
          auth_snapshot_json: { userId: 'u1' },
          tenant_id: 't1',
          correlation_id: 'corr-1',
          source: 'http',
          created_at: new Date('2026-01-01T00:00:00Z'),
          dispatch_attempts: 0,
        },
      ]),
      select,
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: updateWhere,
        }),
      }),
    } as never;

    const jobQueue = createInMemoryQueue();
    const publishSpy = vi.spyOn(jobQueue, 'publish');

    const published = await publishPendingJobs(db, jobQueue);
    expect(published).toBe(1);
    expect(select).not.toHaveBeenCalled();
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(updateWhere).toHaveBeenCalledTimes(1);
  });

  it('batches multiple claimed jobs into one publishMany and one DB update', async () => {
    const claimedRows = Array.from({ length: 5 }, (_, i) => ({
      id: `job-${i}`,
      capability_domain: 'orders',
      capability_name: 'processOrder',
      input_json: { orderId: `o-${i}` },
      auth_snapshot_json: { userId: 'u1' },
      tenant_id: 't1',
      correlation_id: `corr-${i}`,
      source: 'http',
      created_at: new Date('2026-01-01T00:00:00Z'),
      dispatch_attempts: 0,
    }));
    const updateWhere = vi.fn().mockResolvedValue({ rowCount: 5 });
    const db = {
      execute: vi.fn().mockResolvedValue(claimedRows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: updateWhere,
        }),
      }),
    } as never;

    const jobQueue = {
      publish: vi.fn().mockResolvedValue(undefined),
      publishMany: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn().mockResolvedValue(undefined),
    };

    const published = await publishPendingJobs(db, jobQueue);
    expect(published).toBe(5);
    expect(jobQueue.publishMany).toHaveBeenCalledTimes(1);
    expect(jobQueue.publishMany.mock.calls[0]?.[0]).toHaveLength(5);
    expect(jobQueue.publish).not.toHaveBeenCalled();
    expect(updateWhere).toHaveBeenCalledTimes(1);
  });

  it('publishes and finalizes one job at a time on an in-memory queue', async () => {
    const steps: string[] = [];
    const db = {
      execute: vi.fn().mockResolvedValue(
        ['one', 'two', 'three'].map((id) => ({
          id,
          capability_domain: 'orders',
          capability_name: 'processOrder',
          input_json: {},
          auth_snapshot_json: { userId: 'u1' },
          tenant_id: 't1',
          correlation_id: id,
          source: 'http',
          created_at: new Date('2026-01-01T00:00:00Z'),
          dispatch_attempts: 0,
        })),
      ),
      update: () => ({
        set: () => ({
          where: async () => {
            steps.push('finalized');
            return { rowCount: 1 };
          },
        }),
      }),
    } as never;
    const queue = createInMemoryQueue();
    queue.subscribe(async (envelope) => {
      steps.push(envelope.id);
    });

    // A batch would start every job at once and use up the database pool.
    expect(await publishPendingJobs(db, queue)).toBe(3);
    expect(steps).toEqual(['one', 'finalized', 'two', 'finalized', 'three', 'finalized']);
  });

  it('falls back to per-job publish when publishMany fails, isolating poison jobs', async () => {
    const claimedRows = Array.from({ length: 4 }, (_, i) => ({
      id: `job-${i}`,
      capability_domain: 'orders',
      capability_name: 'processOrder',
      input_json: { orderId: `o-${i}` },
      auth_snapshot_json: { userId: 'u1' },
      tenant_id: 't1',
      correlation_id: `corr-${i}`,
      source: 'http',
      created_at: new Date('2026-01-01T00:00:00Z'),
      dispatch_attempts: 0,
    }));
    const setPayloads: Record<string, unknown>[] = [];
    const db = {
      execute: vi.fn().mockResolvedValue(claimedRows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
          setPayloads.push(payload);
          return { where: vi.fn().mockResolvedValue({ rowCount: 1 }) };
        }),
      }),
    } as never;

    const jobQueue = {
      publishMany: vi.fn().mockRejectedValue(new Error('batch failed')),
      publish: vi.fn().mockImplementation(async (envelope: { id: string }) => {
        if (envelope.id === 'job-2') throw new Error('poison job');
      }),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const logger = { error: vi.fn() };

    const published = await publishPendingJobs(db, jobQueue, undefined, 50, logger);
    expect(published).toBe(3);
    expect(jobQueue.publishMany).toHaveBeenCalledTimes(1);
    expect(jobQueue.publish).toHaveBeenCalledTimes(4);
    expect(logger.error).toHaveBeenCalledWith(
      'Pending job batch publish failed',
      expect.objectContaining({
        batchSize: 4,
        confirmedCount: 0,
        ambiguous: false,
        error: 'batch failed',
      }),
    );
    expect(logger.error).toHaveBeenCalledWith('Job publication pending retry', {
      jobId: 'job-2',
      attempt: 1,
    });
    // 3 incremental per-job success updates + 1 retry update for poison job
    expect(setPayloads).toHaveLength(4);
    expect(setPayloads.slice(0, 3)).toEqual([
      expect.objectContaining({ dispatchPending: false }),
      expect.objectContaining({ dispatchPending: false }),
      expect.objectContaining({ dispatchPending: false }),
    ]);
    expect(setPayloads[3]).toMatchObject({ dispatchAttempts: 1, dispatchLeaseToken: null });
  });

  it('supports custom EventQueue without publishMany', async () => {
    const claimedRows = [
      {
        id: 'job-a',
        capability_domain: 'orders',
        capability_name: 'processOrder',
        input_json: { orderId: 'a' },
        auth_snapshot_json: { userId: 'u1' },
        tenant_id: 't1',
        correlation_id: 'corr-a',
        source: 'http',
        created_at: new Date('2026-01-01T00:00:00Z'),
        dispatch_attempts: 0,
      },
      {
        id: 'job-b',
        capability_domain: 'orders',
        capability_name: 'processOrder',
        input_json: { orderId: 'b' },
        auth_snapshot_json: { userId: 'u1' },
        tenant_id: 't1',
        correlation_id: 'corr-b',
        source: 'http',
        created_at: new Date('2026-01-01T00:00:00Z'),
        dispatch_attempts: 0,
      },
    ];
    const updateWhere = vi.fn().mockResolvedValue({ rowCount: 1 });
    const db = {
      execute: vi.fn().mockResolvedValue(claimedRows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({ where: updateWhere }),
      }),
    } as never;

    const customQueue = {
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn().mockResolvedValue(undefined),
    };

    const published = await publishPendingJobs(db, customQueue);
    expect(published).toBe(2);
    expect(customQueue.publish).toHaveBeenCalledTimes(2);
    expect(updateWhere).toHaveBeenCalledTimes(2);
  });

  it('does not republish confirmed chunks on partial publishMany failure and avoids blind replay on timeout', async () => {
    const claimedRows = Array.from({ length: 6 }, (_, i) => ({
      id: `job-${i}`,
      capability_domain: 'orders',
      capability_name: 'processOrder',
      input_json: { orderId: `o-${i}` },
      auth_snapshot_json: { userId: 'u1' },
      tenant_id: 't1',
      correlation_id: `corr-${i}`,
      source: 'http',
      created_at: new Date('2026-01-01T00:00:00Z'),
      dispatch_attempts: 0,
    }));
    const setPayloads: Record<string, unknown>[] = [];
    const db = {
      execute: vi.fn().mockResolvedValue(claimedRows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
          setPayloads.push(payload);
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([{ id: 'job-0' }, { id: 'job-1' }]),
            }),
          };
        }),
      }),
    } as never;

    const jobQueue = {
      publishMany: vi
        .fn()
        .mockRejectedValue(
          new QueueBatchPublishError(
            'ETIMEDOUT',
            2,
            Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
          ),
        ),
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const logger = { error: vi.fn() };

    const published = await publishPendingJobs(db, jobQueue, undefined, 50, logger);
    expect(published).toBe(2);
    // Ambiguous timeout on remaining 4 jobs must NOT replay per job.
    expect(jobQueue.publish).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'Pending job batch publish failed',
      expect.objectContaining({
        batchSize: 6,
        confirmedCount: 2,
        ambiguous: true,
      }),
    );
    expect(setPayloads[0]).toMatchObject({ dispatchPending: false });
    expect(setPayloads[1]).toMatchObject({ dispatchAttempts: 1, dispatchLeaseToken: null });
  });

  it('finalizes each job incrementally during slow fallback and stops before dispatch lease expires', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const claimedRows = Array.from({ length: 5 }, (_, i) => ({
        id: `slow-job-${i}`,
        capability_domain: 'orders',
        capability_name: 'processOrder',
        input_json: { orderId: `o-${i}` },
        auth_snapshot_json: { userId: 'u1' },
        tenant_id: 't1',
        correlation_id: `corr-${i}`,
        source: 'http',
        created_at: new Date('2026-01-01T00:00:00Z'),
        dispatch_attempts: 0,
      }));
      const events: string[] = [];
      const setPayloads: Record<string, unknown>[] = [];
      const db = {
        execute: vi.fn().mockResolvedValue(claimedRows),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
            setPayloads.push(payload);
            events.push(
              payload.dispatchPending === false ? 'db:finalize' : 'db:release-unattempted',
            );
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockResolvedValue([{ id: 'matched' }]),
              }),
            };
          }),
        }),
      } as never;

      const jobQueue = {
        publishMany: vi.fn().mockRejectedValue(new Error('poison payload rejected')),
        publish: vi.fn().mockImplementation(async (envelope: { id: string }) => {
          events.push(`publish:${envelope.id}`);
          // Each publish takes 12s against a 30s lease (deadline at 22.5s):
          // job-0 finishes at 12s, job-1 finishes at 24s -> job-2..4 are unattempted & released.
          vi.advanceTimersByTime(12_000);
        }),
        subscribe: vi.fn().mockReturnValue(() => {}),
        close: vi.fn().mockResolvedValue(undefined),
      };
      const logger = { error: vi.fn() };

      const published = await publishPendingJobs(db, jobQueue, undefined, 50, logger, {
        leaseDurationMs: 30_000,
      });

      expect(published).toBe(2);
      expect(jobQueue.publish).toHaveBeenCalledTimes(2);
      // Verify incremental finalization right after each publish (before next publish!)
      expect(events).toEqual([
        'publish:slow-job-0',
        'db:finalize',
        'publish:slow-job-1',
        'db:finalize',
        'db:release-unattempted',
      ]);
      // Unattempted jobs have lease cleared without incrementing dispatchAttempts.
      expect(setPayloads.at(-1)).toEqual({
        dispatchLeaseToken: null,
        dispatchLeaseExpiresAt: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts only jobs whose token-fenced DB update matched when a competing worker stole the lease', async () => {
    const claimedRows = [
      {
        id: 'job-race-1',
        capability_domain: 'orders',
        capability_name: 'processOrder',
        input_json: { orderId: 'r1' },
        auth_snapshot_json: { userId: 'u1' },
        tenant_id: 't1',
        correlation_id: 'corr-r1',
        source: 'http',
        created_at: new Date('2026-01-01T00:00:00Z'),
        dispatch_attempts: 0,
      },
      {
        id: 'job-race-2',
        capability_domain: 'orders',
        capability_name: 'processOrder',
        input_json: { orderId: 'r2' },
        auth_snapshot_json: { userId: 'u1' },
        tenant_id: 't1',
        correlation_id: 'corr-r2',
        source: 'http',
        created_at: new Date('2026-01-01T00:00:00Z'),
        dispatch_attempts: 0,
      },
    ];
    // Competing recovery worker replaced the lease token on job-race-2 before we finalized.
    const db = {
      execute: vi.fn().mockResolvedValue(claimedRows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'job-race-1' }]),
          }),
        }),
      }),
    } as never;

    const jobQueue = {
      publish: vi.fn().mockResolvedValue(undefined),
      publishMany: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn().mockResolvedValue(undefined),
    };

    const published = await publishPendingJobs(db, jobQueue);
    expect(published).toBe(1);
  });

  it('never republishes jobs or throws uncaught when DB finalization fails after full batch publishMany succeeds', async () => {
    const claimedRows = Array.from({ length: 10 }, (_, i) => ({
      id: `job-fin-${i}`,
      capability_domain: 'orders',
      capability_name: 'processOrder',
      input_json: { orderId: `o-${i}` },
      auth_snapshot_json: { userId: 'u1' },
      tenant_id: 't1',
      correlation_id: `corr-${i}`,
      source: 'http',
      created_at: new Date('2026-01-01T00:00:00Z'),
      dispatch_attempts: 0,
    }));
    let finalizeAttempts = 0;
    const setPayloads: Record<string, unknown>[] = [];
    const db = {
      execute: vi.fn().mockResolvedValue(claimedRows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
          setPayloads.push(payload);
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockImplementation(async () => {
                finalizeAttempts++;
                throw new Error('deadlock detected');
              }),
            }),
          };
        }),
      }),
    } as never;

    const jobQueue = {
      publish: vi.fn().mockResolvedValue(undefined),
      publishMany: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const logger = { error: vi.fn() };

    const published = await publishPendingJobs(db, jobQueue, undefined, 50, logger);
    expect(published).toBe(0);
    // Broker already accepted all 10 jobs -> NEVER republished!
    expect(jobQueue.publishMany).toHaveBeenCalledTimes(1);
    expect(jobQueue.publish).not.toHaveBeenCalled();
    // Bounded finalization retries (3 attempts), never treated as broker failure/backoff.
    expect(finalizeAttempts).toBe(3);
    expect(setPayloads).toHaveLength(3);
    expect(setPayloads.every((p) => p.dispatchPending === false)).toBe(true);
    expect(logger.error).toHaveBeenCalledWith(
      'Pending job publish finalization failed',
      expect.objectContaining({ count: 10, error: 'deadlock detected' }),
    );
  });

  it('never republishes confirmed jobs and still backs off unresolved jobs when partial-batch DB finalization throws', async () => {
    const claimedRows = Array.from({ length: 15 }, (_, i) => ({
      id: `job-part-${i}`,
      capability_domain: 'orders',
      capability_name: 'processOrder',
      input_json: { orderId: `o-${i}` },
      auth_snapshot_json: { userId: 'u1' },
      tenant_id: 't1',
      correlation_id: `corr-${i}`,
      source: 'http',
      created_at: new Date('2026-01-01T00:00:00Z'),
      dispatch_attempts: 0,
    }));
    const backoffPayloads: Record<string, unknown>[] = [];
    const db = {
      execute: vi.fn().mockResolvedValue(claimedRows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
          if (payload.dispatchPending === false) {
            return {
              where: vi.fn().mockReturnValue({
                returning: vi.fn().mockRejectedValue(new Error('connection terminated')),
              }),
            };
          }
          backoffPayloads.push(payload);
          return {
            where: vi.fn().mockResolvedValue({ rowCount: 5 }),
          };
        }),
      }),
    } as never;

    const jobQueue = {
      publishMany: vi
        .fn()
        .mockRejectedValue(
          new QueueBatchPublishError(
            'ETIMEDOUT',
            10,
            Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
            15,
          ),
        ),
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const logger = { error: vi.fn() };

    const published = await publishPendingJobs(db, jobQueue, undefined, 50, logger);
    expect(published).toBe(0);
    // The 10 confirmed jobs were NOT republished, and unresolved 5 were NOT replayed either.
    expect(jobQueue.publish).not.toHaveBeenCalled();
    // Unresolved 5 jobs still received backoff cleanly despite finalization error on the 10 confirmed jobs.
    expect(backoffPayloads).toHaveLength(1);
    expect(backoffPayloads[0]).toMatchObject({ dispatchAttempts: 1, dispatchLeaseToken: null });
    expect(logger.error).toHaveBeenCalledWith(
      'Pending job publish finalization failed',
      expect.objectContaining({ count: 10, error: 'connection terminated' }),
    );
  });

  it('never adds per-job fallback job to failedItems when DB finalization throws after publish succeeds', async () => {
    const claimedRows = [
      {
        id: 'job-fb-1',
        capability_domain: 'orders',
        capability_name: 'processOrder',
        input_json: { orderId: 'fb-1' },
        auth_snapshot_json: { userId: 'u1' },
        tenant_id: 't1',
        correlation_id: 'corr-fb-1',
        source: 'http',
        created_at: new Date('2026-01-01T00:00:00Z'),
        dispatch_attempts: 0,
      },
      {
        id: 'job-fb-2',
        capability_domain: 'orders',
        capability_name: 'processOrder',
        input_json: { orderId: 'fb-2' },
        auth_snapshot_json: { userId: 'u1' },
        tenant_id: 't1',
        correlation_id: 'corr-fb-2',
        source: 'http',
        created_at: new Date('2026-01-01T00:00:00Z'),
        dispatch_attempts: 0,
      },
    ];
    const setPayloads: Record<string, unknown>[] = [];
    const db = {
      execute: vi.fn().mockResolvedValue(claimedRows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
          setPayloads.push(payload);
          return {
            where: vi.fn().mockReturnValue({
              returning: vi.fn().mockRejectedValue(new Error('deadlock detected')),
            }),
          };
        }),
      }),
    } as never;

    const jobQueue = {
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const logger = { error: vi.fn() };

    const published = await publishPendingJobs(db, jobQueue, undefined, 50, logger);
    expect(published).toBe(0);
    expect(jobQueue.publish).toHaveBeenCalledTimes(2);
    // Only finalization updates (3 retries per job = 6), zero backoff/dispatchAttempts updates!
    expect(setPayloads).toHaveLength(6);
    expect(setPayloads.every((p) => p.dispatchPending === false)).toBe(true);
  });

  it('releases unattempted tail jobs without incrementing dispatchAttempts when chunk 1 times out', async () => {
    const claimedRows = Array.from({ length: 510 }, (_, i) => ({
      id: `chunk-job-${i}`,
      capability_domain: 'orders',
      capability_name: 'processOrder',
      input_json: { orderId: `o-${i}` },
      auth_snapshot_json: { userId: 'u1' },
      tenant_id: 't1',
      correlation_id: `corr-${i}`,
      source: 'http',
      created_at: new Date('2026-01-01T00:00:00Z'),
      dispatch_attempts: 2,
    }));
    const setPayloads: Record<string, unknown>[] = [];
    const db = {
      execute: vi.fn().mockResolvedValue(claimedRows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
          setPayloads.push(payload);
          return { where: vi.fn().mockResolvedValue({ rowCount: 1 }) };
        }),
      }),
    } as never;

    const jobQueue = {
      publishMany: vi
        .fn()
        .mockRejectedValue(
          new QueueBatchPublishError(
            'ETIMEDOUT',
            0,
            Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
            500,
          ),
        ),
      publish: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn().mockResolvedValue(undefined),
    };
    const logger = { error: vi.fn() };

    const published = await publishPendingJobs(db, jobQueue, undefined, 600, logger);
    expect(published).toBe(0);
    expect(jobQueue.publish).not.toHaveBeenCalled();
    // First update: release unattempted tail (10 jobs) cleanly without incrementing dispatchAttempts.
    expect(setPayloads[0]).toEqual({
      dispatchLeaseToken: null,
      dispatchLeaseExpiresAt: null,
    });
    // Second update: backoff only for the 500 attempted chunk-1 jobs.
    expect(setPayloads[1]).toMatchObject({
      dispatchAttempts: 3,
      dispatchLeaseToken: null,
    });
    expect(
      logger.error.mock.calls.filter(([msg]) => msg === 'Job publication pending retry'),
    ).toHaveLength(500);
  });

  it('skips batch publishMany and releases leases when lease already expired before publish starts', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const claimedRows = Array.from({ length: 4 }, (_, i) => ({
        id: `exp-job-${i}`,
        capability_domain: 'orders',
        capability_name: 'processOrder',
        input_json: { orderId: `o-${i}` },
        auth_snapshot_json: { userId: 'u1' },
        tenant_id: 't1',
        correlation_id: `corr-${i}`,
        source: 'http',
        created_at: new Date('2026-01-01T00:00:00Z'),
        dispatch_attempts: 0,
      }));
      const setPayloads: Record<string, unknown>[] = [];
      const db = {
        execute: vi.fn().mockImplementation(async () => {
          // Simulate slow claim query exhausting the 10s lease before publishMany runs
          vi.advanceTimersByTime(10_500);
          return claimedRows;
        }),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
            setPayloads.push(payload);
            return { where: vi.fn().mockResolvedValue({ rowCount: 4 }) };
          }),
        }),
      } as never;

      const jobQueue = {
        publish: vi.fn().mockResolvedValue(undefined),
        publishMany: vi.fn().mockResolvedValue(undefined),
        subscribe: vi.fn().mockReturnValue(() => {}),
        close: vi.fn().mockResolvedValue(undefined),
      };

      const published = await publishPendingJobs(db, jobQueue, undefined, 50, console, {
        leaseDurationMs: 10_000,
      });
      expect(published).toBe(0);
      expect(jobQueue.publishMany).not.toHaveBeenCalled();
      expect(jobQueue.publish).not.toHaveBeenCalled();
      expect(setPayloads).toEqual([{ dispatchLeaseToken: null, dispatchLeaseExpiresAt: null }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips batch publishMany and releases leases when shutdown abort fires before publish starts', async () => {
    const claimedRows = Array.from({ length: 4 }, (_, i) => ({
      id: `abort-job-${i}`,
      capability_domain: 'orders',
      capability_name: 'processOrder',
      input_json: { orderId: `o-${i}` },
      auth_snapshot_json: { userId: 'u1' },
      tenant_id: 't1',
      correlation_id: `corr-${i}`,
      source: 'http',
      created_at: new Date('2026-01-01T00:00:00Z'),
      dispatch_attempts: 0,
    }));
    const controller = new AbortController();
    const setPayloads: Record<string, unknown>[] = [];
    const db = {
      execute: vi.fn().mockImplementation(async () => {
        // Shutdown abort triggers while claim query is in flight
        controller.abort();
        return claimedRows;
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((payload: Record<string, unknown>) => {
          setPayloads.push(payload);
          return { where: vi.fn().mockResolvedValue({ rowCount: 4 }) };
        }),
      }),
    } as never;

    const jobQueue = {
      publish: vi.fn().mockResolvedValue(undefined),
      publishMany: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockReturnValue(() => {}),
      close: vi.fn().mockResolvedValue(undefined),
    };

    const published = await publishPendingJobs(db, jobQueue, undefined, 50, console, {
      signal: controller.signal,
    });
    expect(published).toBe(0);
    expect(jobQueue.publishMany).not.toHaveBeenCalled();
    expect(jobQueue.publish).not.toHaveBeenCalled();
    expect(setPayloads).toEqual([{ dispatchLeaseToken: null, dispatchLeaseExpiresAt: null }]);
  });

  it('stops a Redis job batch before chunk 2 on shutdown, finalizing 500 and releasing 20', async () => {
    const claimedRows = Array.from({ length: 520 }, (_, i) => ({
      id: `halt-job-${i}`,
      capability_domain: 'orders',
      capability_name: 'processOrder',
      input_json: { orderId: `o-${i}` },
      auth_snapshot_json: { userId: 'u1' },
      tenant_id: 't1',
      correlation_id: `corr-${i}`,
      source: 'http',
      created_at: new Date('2026-01-01T00:00:00Z'),
      dispatch_attempts: 0,
    }));
    const controller = new AbortController();
    const updates: Array<{ payload: Record<string, unknown>; ids: string[] }> = [];
    const db = {
      execute: vi.fn().mockResolvedValue(claimedRows),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((payload: Record<string, unknown>) => ({
          where: vi.fn().mockImplementation((condition: SQL) => {
            const ids = new PgDialect()
              .sqlToQuery(condition)
              .params.filter((p): p is string => String(p).startsWith('halt-job-'));
            updates.push({ payload, ids });
            return Promise.resolve({ rowCount: ids.length });
          }),
        })),
      }),
    } as never;
    const lpush = vi.fn().mockImplementation(async (_key: string, ...values: string[]) => {
      controller.abort();
      return values.length;
    });
    const jobQueue = createRedisQueue(
      { lpush, lrem: vi.fn(), lrange: vi.fn(), eval: vi.fn(), quit: vi.fn() },
      { ownsClient: false },
    );

    const published = await publishPendingJobs(
      db,
      jobQueue,
      undefined,
      600,
      { error: vi.fn() },
      { signal: controller.signal },
    );
    await jobQueue.close();

    expect(lpush).toHaveBeenCalledTimes(1);
    expect(published).toBe(500);
    expect(updates).toEqual([
      {
        payload: { dispatchPending: false, dispatchLeaseToken: null, dispatchLeaseExpiresAt: null },
        ids: claimedRows.slice(0, 500).map((row) => row.id),
      },
      {
        payload: { dispatchLeaseToken: null, dispatchLeaseExpiresAt: null },
        ids: claimedRows.slice(500).map((row) => row.id),
      },
    ]);
  });
});
