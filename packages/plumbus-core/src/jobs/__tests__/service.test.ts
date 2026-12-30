import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { JobExecutionStatus } from '../schema.js';
import { createJobService, JobClaimResult } from '../service.js';

function mockDbForClaim(options: {
  getByIdRows: Record<string, unknown>[];
  markRunningRowsAffected?: number;
  reclaimRowsAffected?: number;
}) {
  let getByIdCall = 0;
  const getByIdRows = [...options.getByIdRows];
  let updateCall = 0;

  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockImplementation(async () => {
            const row = getByIdRows[getByIdCall];
            getByIdCall += 1;
            return row ? [row] : [];
          }),
        }),
      }),
    }),
    update: vi.fn().mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockImplementation(async () => {
          updateCall += 1;
          if (updateCall === 1) {
            return { rowCount: options.markRunningRowsAffected ?? 0 };
          }
          return { rowCount: options.reclaimRowsAffected ?? 0 };
        }),
      }),
    })),
    insert: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(),
  } as never;
}

describe('createJobService tryClaimForExecution', () => {
  it('returns claimed when markRunning succeeds', async () => {
    const db = mockDbForClaim({
      getByIdRows: [],
      markRunningRowsAffected: 1,
    });
    const jobs = createJobService(db);

    await expect(jobs.tryClaimForExecution('job-1', 30_000)).resolves.toBe(JobClaimResult.Claimed);
  });

  it('returns terminal for completed jobs', async () => {
    const db = mockDbForClaim({
      getByIdRows: [
        {
          id: 'job-2',
          capabilityDomain: 'ops',
          capabilityName: 'sync',
          status: JobExecutionStatus.Completed,
          source: 'http',
          createdAt: new Date(),
        },
      ],
      markRunningRowsAffected: 0,
    });
    const jobs = createJobService(db);

    await expect(jobs.tryClaimForExecution('job-2', 30_000)).resolves.toBe(JobClaimResult.Terminal);
  });

  it('returns retry for recently running jobs', async () => {
    const db = mockDbForClaim({
      getByIdRows: [
        {
          id: 'job-3',
          capabilityDomain: 'ops',
          capabilityName: 'sync',
          status: JobExecutionStatus.Running,
          startedAt: new Date(),
          source: 'http',
          createdAt: new Date(),
        },
      ],
      markRunningRowsAffected: 0,
    });
    const jobs = createJobService(db);

    await expect(jobs.tryClaimForExecution('job-3', 30_000)).resolves.toBe(JobClaimResult.Retry);
  });

  it('reclaims stale running jobs', async () => {
    const staleStartedAt = new Date(Date.now() - 60_000);
    const db = mockDbForClaim({
      getByIdRows: [
        {
          id: 'job-4',
          capabilityDomain: 'ops',
          capabilityName: 'sync',
          status: JobExecutionStatus.Running,
          startedAt: staleStartedAt,
          source: 'http',
          createdAt: new Date(),
        },
      ],
      markRunningRowsAffected: 0,
      reclaimRowsAffected: 1,
    });
    const jobs = createJobService(db);

    await expect(jobs.tryClaimForExecution('job-4', 30_000)).resolves.toBe(JobClaimResult.Claimed);
    expect(db.update).toHaveBeenCalledTimes(2);
  });
});

describe('createJobService claim fencing', () => {
  function recordingDb(rowCount: number) {
    const calls: { set: Record<string, unknown>; where: { sql: string; params: unknown[] } }[] = [];
    const dialect = new PgDialect();
    return {
      calls,
      db: {
        update: vi.fn().mockImplementation(() => ({
          set: vi.fn().mockImplementation((set: Record<string, unknown>) => ({
            where: vi.fn().mockImplementation(async (where: SQL) => {
              calls.push({ set, where: dialect.sqlToQuery(where) });
              return { rowCount };
            }),
          })),
        })),
      } as never,
    };
  }

  it('claimForExecution returns the started_at it wrote as the claim identity', async () => {
    const { db, calls } = recordingDb(1);
    const { result, claimedAt } = await createJobService(db).claimForExecution('job-1', 30_000);
    expect(result).toBe(JobClaimResult.Claimed);
    expect(claimedAt).toBeInstanceOf(Date);
    expect(calls[0]?.set).toMatchObject({
      status: JobExecutionStatus.Running,
      startedAt: claimedAt,
    });
  });

  it('releaseClaim hands the job back to queued only under the same claim', async () => {
    const claimedAt = new Date('2026-12-01T00:00:00.000Z');
    const { db, calls } = recordingDb(1);
    expect(await createJobService(db).releaseClaim('job-1', claimedAt)).toBe(true);
    expect(calls[0]?.set).toEqual({ status: JobExecutionStatus.Queued, startedAt: null });
    expect(calls[0]?.where.sql).toContain('"started_at" =');
    expect(calls[0]?.where.sql).toContain('"status" =');
    expect(calls[0]?.where.params).toEqual(
      expect.arrayContaining(['job-1', JobExecutionStatus.Running]),
    );

    const lost = recordingDb(0);
    expect(await createJobService(lost.db).releaseClaim('job-1', claimedAt)).toBe(false);
  });

  it('markCompleted / markFailed with a fence write only under the same claim', async () => {
    const claimedAt = new Date('2026-12-01T00:00:00.000Z');
    const { db, calls } = recordingDb(1);
    const jobs = createJobService(db);
    await jobs.markCompleted('job-1', { ok: true }, { claimedAt });
    await jobs.markFailed('job-1', { code: 'x', message: 'y' }, { claimedAt });
    await jobs.markCompleted('job-1', { ok: true });
    expect(calls[0]?.where.sql).toContain('"started_at" =');
    expect(calls[1]?.where.sql).toContain('"started_at" =');
    // Unfenced (legacy callers): by id only.
    expect(calls[2]?.where.sql).not.toContain('"started_at"');
  });

  it('recordCompleted / recordFailed resolve whether the result was recorded', async () => {
    const claimedAt = new Date('2026-12-01T00:00:00.000Z');
    const won = createJobService(recordingDb(1).db);
    expect(await won.recordCompleted('job-1', {}, { claimedAt })).toBe(true);
    expect(await won.recordFailed('job-1', { code: 'x', message: 'y' }, { claimedAt })).toBe(true);
    // Reclaimed by another delivery: the fence matched no row.
    const lost = createJobService(recordingDb(0).db);
    expect(await lost.recordCompleted('job-1', {}, { claimedAt })).toBe(false);
    expect(await lost.recordFailed('job-1', { code: 'x', message: 'y' }, { claimedAt })).toBe(
      false,
    );
  });

  it('markCompleted / markFailed keep their 0.8.9 Promise<void> signature', async () => {
    const jobs = createJobService(recordingDb(0).db);
    const completed: Promise<void> = jobs.markCompleted('job-1', {});
    const failed: Promise<void> = jobs.markFailed('job-1', { code: 'x', message: 'y' });
    expect(await completed).toBeUndefined();
    expect(await failed).toBeUndefined();
  });

  it('a driver result without a row count counts as recorded', async () => {
    const db = {
      update: () => ({ set: () => ({ where: async () => undefined }) }),
    } as never;
    expect(await createJobService(db).recordCompleted('job-1', {}, { claimedAt: new Date() })).toBe(
      true,
    );
  });

  it('claimForExecution uses atomic UPDATE ... RETURNING * in 1 DB RTT without calling select', async () => {
    const select = vi.fn();
    const row = {
      id: 'job-returning-1',
      capabilityDomain: 'ops',
      capabilityName: 'sync',
      status: JobExecutionStatus.Running,
      inputJson: { key: 'v' },
      outputJson: null,
      errorJson: null,
      authSnapshotJson: { userId: 'u1', roles: ['admin'], scopes: [], provider: 'test' },
      tenantId: 't1',
      correlationId: 'c1',
      source: 'http',
      createdAt: new Date(),
      startedAt: new Date(),
      completedAt: null,
    };
    const returning = vi.fn().mockResolvedValue([row]);
    const db = {
      select,
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ returning }),
        }),
      }),
    } as never;

    const claimed = await createJobService(db).claimForExecution('job-returning-1', 30_000);
    expect(claimed.result).toBe(JobClaimResult.Claimed);
    expect(claimed.claimedAt).toBeInstanceOf(Date);
    expect(claimed.record).toMatchObject({
      id: 'job-returning-1',
      capabilityDomain: 'ops',
      capabilityName: 'sync',
      tenantId: 't1',
    });
    expect(returning).toHaveBeenCalledTimes(1);
    expect(select).not.toHaveBeenCalled();
  });

  it('handles a concurrent double-claim race atomically: only one worker claims, loser gets Retry', async () => {
    const row: Record<string, unknown> = {
      id: 'job-race-1',
      capabilityDomain: 'ops',
      capabilityName: 'sync',
      status: JobExecutionStatus.Queued,
      inputJson: { id: 'x' },
      outputJson: null,
      errorJson: null,
      authSnapshotJson: { userId: 'u1', roles: [], scopes: [], provider: 'test' },
      tenantId: null,
      correlationId: 'c1',
      source: 'http',
      createdAt: new Date(),
      startedAt: null,
      completedAt: null,
    };
    let selectCalls = 0;
    const db = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(async () => {
              selectCalls += 1;
              return [{ ...row }];
            }),
          }),
        }),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation((vals: Record<string, unknown>) => ({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockImplementation(async () => {
              // Simulate PostgreSQL atomic WHERE status = 'queued' row lock
              if (row.status === JobExecutionStatus.Queued) {
                Object.assign(row, vals);
                return [{ ...row }];
              }
              return [];
            }),
          }),
        })),
      }),
    } as never;

    const jobs = createJobService(db);
    const [a, b] = await Promise.all([
      jobs.claimForExecution('job-race-1', 30_000),
      jobs.claimForExecution('job-race-1', 30_000),
    ]);

    const results = [a.result, b.result].sort();
    expect(results).toEqual([JobClaimResult.Claimed, JobClaimResult.Retry]);
    // Winner returned directly from RETURNING; only the loser fell back to getById (1 select).
    expect(selectCalls).toBe(1);
    const winner = a.result === JobClaimResult.Claimed ? a : b;
    expect(winner.record?.id).toBe('job-race-1');
  });

  it('markDeadLettered fences updates to non-completed statuses so completed jobs are never overwritten', async () => {
    const { db, calls } = recordingDb(1);
    const jobId = '00000000-0000-4000-8000-000000000077';
    await createJobService(db).markDeadLettered(jobId, {
      code: 'delivery_exhausted',
      message: 'exhausted',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.set).toMatchObject({ status: JobExecutionStatus.DeadLettered });
    expect(calls[0]?.where.sql).toContain('"status" in');
    expect(calls[0]?.where.params).toEqual(
      expect.arrayContaining([
        jobId,
        JobExecutionStatus.Queued,
        JobExecutionStatus.Running,
        JobExecutionStatus.Failed,
      ]),
    );
    expect(calls[0]?.where.params).not.toContain(JobExecutionStatus.Completed);

    // When expectedCapability is supplied, markDeadLettered also fences by domain and name
    calls.length = 0;
    await createJobService(db).markDeadLettered(
      jobId,
      { code: 'delivery_exhausted', message: 'exhausted' },
      { domain: 'ops', name: 'restrictedSync' },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.where.sql).toContain('"capability_domain" =');
    expect(calls[0]?.where.sql).toContain('"capability_name" =');
    expect(calls[0]?.where.params).toEqual(
      expect.arrayContaining([jobId, 'ops', 'restrictedSync']),
    );
  });

  it('reclaimStaleRunning fences stale reclaims by expectedCapability', async () => {
    const jobId = '00000000-0000-4000-8000-000000000089';
    const { db, calls } = recordingDb(0);
    await createJobService(db).reclaimStaleRunning(jobId, 30_000, new Date(), {
      domain: 'ops',
      name: 'restrictedSync',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.where.sql).toContain('"capability_domain" =');
    expect(calls[0]?.where.sql).toContain('"capability_name" =');
    expect(calls[0]?.where.params).toEqual(
      expect.arrayContaining([jobId, JobExecutionStatus.Running, 'ops', 'restrictedSync']),
    );
  });

  it('claimForExecution fences claim and stale reclaim by expectedCapability and reports a mismatch without modifying unrelated jobs', async () => {
    const jobId = '00000000-0000-4000-8000-000000000088';
    const { db, calls } = recordingDb(0);
    // Simulate a queued row belonging to a different capability (ops.otherJob)
    (db as any).select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([
            {
              id: jobId,
              capabilityDomain: 'ops',
              capabilityName: 'otherJob',
              status: JobExecutionStatus.Queued,
              inputJson: {},
              outputJson: null,
              errorJson: null,
              authSnapshotJson: null,
              tenantId: null,
              correlationId: 'c1',
              source: 'http',
              createdAt: new Date(),
              startedAt: null,
              completedAt: null,
            },
          ]),
        }),
      }),
    });

    const res = await createJobService(db).claimForExecution(jobId, 30_000, {
      domain: 'ops',
      name: 'restrictedSync',
    });
    expect(res).toMatchObject({ result: JobClaimResult.Terminal, mismatch: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.where.sql).toContain('"capability_domain" =');
    expect(calls[0]?.where.sql).toContain('"capability_name" =');
    expect(calls[0]?.where.params).toEqual(
      expect.arrayContaining([jobId, JobExecutionStatus.Queued, 'ops', 'restrictedSync']),
    );
  });
});
