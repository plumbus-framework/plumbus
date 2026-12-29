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
});
