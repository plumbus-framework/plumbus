import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/index.js';
import { createInMemoryQueue } from '../../events/queue.js';
import { dispatchQueuedJob } from '../dispatch.js';
import { publishPendingJobs } from '../pending-dispatch.js';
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
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith('Job publication pending retry', {
      jobId: 'job-2',
      attempt: 1,
    });
    // 1 batched success update + 1 retry update for poison job
    expect(setPayloads).toHaveLength(2);
    expect(setPayloads[0]).toMatchObject({ dispatchPending: false });
    expect(setPayloads[1]).toMatchObject({ dispatchAttempts: 1, dispatchLeaseToken: null });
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
    const updateWhere = vi.fn().mockResolvedValue({ rowCount: 2 });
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
    expect(updateWhere).toHaveBeenCalledTimes(1);
  });
});
