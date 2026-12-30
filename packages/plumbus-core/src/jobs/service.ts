import { and, eq, inArray, isNull, lt } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { validatedTraceparent } from '../observability/index.js';
import type { AuthContext } from '../types/security.js';
import {
  JobExecutionSource,
  JobExecutionStatus,
  type JobExecutionSource as JobSource,
  jobExecutionsTable,
} from './schema.js';
import type { JobExecutionRecord } from './types.js';

export interface CreateJobExecutionInput {
  id: string;
  capabilityDomain: string;
  capabilityName: string;
  input: Record<string, unknown>;
  auth: AuthContext;
  correlationId?: string;
  traceparent?: string;
  source?: JobSource;
}

function rowToRecord(row: typeof jobExecutionsTable.$inferSelect): JobExecutionRecord {
  return {
    id: row.id,
    capabilityDomain: row.capabilityDomain,
    capabilityName: row.capabilityName,
    status: row.status as JobExecutionRecord['status'],
    inputJson: row.inputJson,
    outputJson: row.outputJson,
    errorJson: row.errorJson,
    authSnapshotJson: row.authSnapshotJson as AuthContext | undefined,
    tenantId: row.tenantId,
    correlationId: row.correlationId,
    traceparent: validatedTraceparent(row.traceparent),
    source: row.source as JobExecutionRecord['source'],
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
  };
}

function getRowsAffected(result: unknown): number {
  const r = result as { rowCount?: unknown; count?: unknown; length?: unknown } | null | undefined;
  if (typeof r?.rowCount === 'number') return r.rowCount;
  if (typeof r?.count === 'number') return r.count;
  if (typeof r?.length === 'number') return r.length;
  return 0;
}

/**
 * True unless the driver reports that the update matched no row. A result shape without a
 * row count counts as written, so a driver this module does not know never suppresses a
 * job's completion hook.
 */
function wroteRow(result: unknown): boolean {
  const r = result as { rowCount?: unknown; count?: unknown; length?: unknown } | null | undefined;
  const known =
    typeof r?.rowCount === 'number' ||
    typeof r?.count === 'number' ||
    typeof r?.length === 'number';
  return !known || getRowsAffected(result) > 0;
}

/** Identifies one claim of a job (see `claimForExecution`). */
export interface JobClaimFence {
  claimedAt?: Date;
}

function claimFence(id: string, claimedAt: Date) {
  return and(
    eq(jobExecutionsTable.id, id),
    eq(jobExecutionsTable.status, JobExecutionStatus.Running),
    eq(jobExecutionsTable.startedAt, claimedAt),
  );
}

/**
 * What a delivery says about the job it names. A job of another capability — or, when
 * `tenantId` is given (`null`: no tenant), of another tenant — is not claimed.
 */
export interface ExpectedJob {
  domain: string;
  name: string;
  tenantId?: string | null;
}

/**
 * Atomically transition queued → running and return the claimed row in a single DB RTT
 * when the database driver supports `.returning()`. Falls back to awaiting the update
 * directly for minimal test doubles without `.returning()`.
 */
async function markRunningReturning(
  db: PostgresJsDatabase,
  id: string,
  startedAt: Date,
  expected?: ExpectedJob,
): Promise<{ claimed: boolean; record?: JobExecutionRecord }> {
  const predicates = [
    eq(jobExecutionsTable.id, id),
    eq(jobExecutionsTable.status, JobExecutionStatus.Queued),
  ];
  if (expected) {
    predicates.push(
      eq(jobExecutionsTable.capabilityDomain, expected.domain),
      eq(jobExecutionsTable.capabilityName, expected.name),
    );
    if (expected.tenantId !== undefined) {
      predicates.push(
        expected.tenantId === null
          ? isNull(jobExecutionsTable.tenantId)
          : eq(jobExecutionsTable.tenantId, expected.tenantId),
      );
    }
  }
  const query = db
    .update(jobExecutionsTable)
    .set({ status: JobExecutionStatus.Running, startedAt })
    .where(and(...predicates));
  if (typeof (query as { returning?: unknown }).returning === 'function') {
    const rows = await query.returning();
    const row = Array.isArray(rows) ? rows[0] : undefined;
    return row ? { claimed: true, record: rowToRecord(row) } : { claimed: false };
  }
  const result = await query;
  return { claimed: getRowsAffected(result) > 0 };
}

/** Terminal / reclaim / retry decision, with the row it was made from. */
async function decideUnclaimedWithRecord(
  jobs: Pick<JobService, 'getById' | 'reclaimStaleRunning'>,
  id: string,
  staleAfterMs: number,
  claimedAt: Date,
  expected?: ExpectedJob,
): Promise<{
  result: JobClaimResult;
  record?: JobExecutionRecord;
  mismatch?: boolean;
  tenantMismatch?: boolean;
}> {
  const record = await jobs.getById(id);
  if (!record) {
    throw new Error(`Job execution "${id}" not found`);
  }

  if (
    expected &&
    (record.capabilityDomain !== expected.domain || record.capabilityName !== expected.name)
  ) {
    return { result: JobClaimResult.Terminal, record, mismatch: true };
  }
  if (expected?.tenantId !== undefined && (record.tenantId ?? null) !== expected.tenantId) {
    return { result: JobClaimResult.Terminal, record, tenantMismatch: true };
  }

  if (
    record.status === JobExecutionStatus.Completed ||
    record.status === JobExecutionStatus.Failed ||
    record.status === JobExecutionStatus.DeadLettered
  ) {
    return { result: JobClaimResult.Terminal, record };
  }

  if (record.status === JobExecutionStatus.Running) {
    const startedAt = record.startedAt?.getTime();
    if (startedAt !== undefined && Date.now() - startedAt > staleAfterMs) {
      const reclaimed = await jobs.reclaimStaleRunning(id, staleAfterMs, claimedAt, expected);
      if (reclaimed) {
        return {
          result: JobClaimResult.Claimed,
          record: { ...record, status: JobExecutionStatus.Running, startedAt: claimedAt },
        };
      }
    }
    return { result: JobClaimResult.Retry, record };
  }

  return { result: JobClaimResult.Retry, record };
}

export function createJobService(db: PostgresJsDatabase) {
  return {
    async create(input: CreateJobExecutionInput): Promise<JobExecutionRecord> {
      const [row] = await db
        .insert(jobExecutionsTable)
        .values({
          id: input.id,
          capabilityDomain: input.capabilityDomain,
          capabilityName: input.capabilityName,
          status: JobExecutionStatus.Queued,
          inputJson: input.input,
          authSnapshotJson: input.auth,
          tenantId: input.auth.tenantId ?? null,
          traceparent: validatedTraceparent(input.traceparent),
          correlationId: input.correlationId ?? input.id,
          source: input.source ?? JobExecutionSource.Http,
        })
        .returning();
      if (!row) {
        throw new Error('Failed to create job execution record');
      }
      return rowToRecord(row);
    },

    async getById(id: string): Promise<JobExecutionRecord | undefined> {
      const rows = await db
        .select()
        .from(jobExecutionsTable)
        .where(eq(jobExecutionsTable.id, id))
        .limit(1);
      const row = rows[0];
      return row ? rowToRecord(row) : undefined;
    },

    /**
     * Atomically transition queued → running. Returns true when this worker won the claim.
     */
    async markRunning(id: string, startedAt: Date = new Date()): Promise<boolean> {
      const result = await db
        .update(jobExecutionsTable)
        .set({ status: JobExecutionStatus.Running, startedAt })
        .where(
          and(
            eq(jobExecutionsTable.id, id),
            eq(jobExecutionsTable.status, JobExecutionStatus.Queued),
          ),
        );
      const rowsAffected = getRowsAffected(result);
      return rowsAffected > 0;
    },

    /**
     * Reclaim a stale running job after worker crash (visibility timeout exceeded).
     * Returns true when this worker won the reclaim.
     */
    async reclaimStaleRunning(
      id: string,
      staleAfterMs: number,
      startedAt: Date = new Date(),
      expectedCapability?: { domain: string; name: string },
    ): Promise<boolean> {
      const cutoff = new Date(Date.now() - staleAfterMs);
      const predicates = [
        eq(jobExecutionsTable.id, id),
        eq(jobExecutionsTable.status, JobExecutionStatus.Running),
        lt(jobExecutionsTable.startedAt, cutoff),
      ];
      if (expectedCapability) {
        predicates.push(
          eq(jobExecutionsTable.capabilityDomain, expectedCapability.domain),
          eq(jobExecutionsTable.capabilityName, expectedCapability.name),
        );
      }
      const result = await db
        .update(jobExecutionsTable)
        .set({ startedAt })
        .where(and(...predicates));
      return getRowsAffected(result) > 0;
    },

    /**
     * Atomically claim a job for execution, or decide whether to ack or retry delivery.
     */
    async tryClaimForExecution(id: string, staleAfterMs: number): Promise<JobClaimResult> {
      return (await this.claimForExecution(id, staleAfterMs)).result;
    },

    /**
     * Like {@link tryClaimForExecution}, but a won claim also returns `claimedAt`: the
     * `started_at` this worker wrote, and `record` when returned atomically by `RETURNING *`
     * (or fetched on stale reclaim). It identifies the claim, so {@link releaseClaim} and
     * fenced `markCompleted` / `markFailed` act only while no other worker has reclaimed the
     * job (a reclaim writes a new `started_at`). With `expected`, a job of another capability
     * or tenant is left alone and reported as `terminal` with `mismatch` / `tenantMismatch`.
     */
    async claimForExecution(
      id: string,
      staleAfterMs: number,
      expected?: ExpectedJob,
    ): Promise<{
      result: JobClaimResult;
      claimedAt?: Date;
      record?: JobExecutionRecord;
      mismatch?: boolean;
      tenantMismatch?: boolean;
    }> {
      const claimedAt = new Date();
      const attempt = await markRunningReturning(db, id, claimedAt, expected);
      if (attempt.claimed) {
        return { result: JobClaimResult.Claimed, claimedAt, record: attempt.record };
      }
      const decision = await decideUnclaimedWithRecord(this, id, staleAfterMs, claimedAt, expected);
      return { ...decision, claimedAt };
    },

    /** Terminal / reclaim / retry decision when the queued → running claim did not apply. */
    async decideUnclaimed(
      id: string,
      staleAfterMs: number,
      claimedAt: Date,
    ): Promise<JobClaimResult> {
      return (await decideUnclaimedWithRecord(this, id, staleAfterMs, claimedAt)).result;
    },

    async markPublishFailed(id: string, error: { code: string; message: string }): Promise<void> {
      await db
        .update(jobExecutionsTable)
        .set({
          status: JobExecutionStatus.Failed,
          errorJson: error,
          completedAt: new Date(),
        })
        .where(
          and(
            eq(jobExecutionsTable.id, id),
            eq(jobExecutionsTable.status, JobExecutionStatus.Queued),
          ),
        );
    },

    async deleteQueued(id: string): Promise<boolean> {
      const result = await db
        .delete(jobExecutionsTable)
        .where(
          and(
            eq(jobExecutionsTable.id, id),
            eq(jobExecutionsTable.status, JobExecutionStatus.Queued),
          ),
        );
      const rowsAffected = getRowsAffected(result);
      return rowsAffected > 0;
    },

    /**
     * Hand a claimed job back (running → queued) before its capability ran, e.g. when the
     * worker shuts down between claim and execution, so the next delivery claims it at once
     * instead of waiting for the stale-running timeout. Applies only while the row still
     * carries this claim's `claimedAt`. Returns true when released.
     */
    async releaseClaim(id: string, claimedAt: Date): Promise<boolean> {
      const result = await db
        .update(jobExecutionsTable)
        .set({ status: JobExecutionStatus.Queued, startedAt: null })
        .where(claimFence(id, claimedAt));
      return getRowsAffected(result) > 0;
    },

    /**
     * Record the job's result. With `fence.claimedAt` (from {@link claimForExecution}) the
     * write applies only while the job is still running under that claim, so a worker whose
     * claim was reclaimed by another cannot overwrite the new owner's outcome. Resolves
     * `true` when the result was recorded, `false` when the fence (or a missing row) kept it out.
     */
    async recordCompleted(id: string, output: unknown, fence?: JobClaimFence): Promise<boolean> {
      const result = await db
        .update(jobExecutionsTable)
        .set({
          status: JobExecutionStatus.Completed,
          outputJson: output,
          completedAt: new Date(),
        })
        .where(fence?.claimedAt ? claimFence(id, fence.claimedAt) : eq(jobExecutionsTable.id, id));
      return wroteRow(result);
    },

    /** Record a failure; fenced like {@link recordCompleted}. Resolves `true` when recorded. */
    async recordFailed(
      id: string,
      error: { code: string; message: string },
      fence?: JobClaimFence,
    ): Promise<boolean> {
      const result = await db
        .update(jobExecutionsTable)
        .set({
          status: JobExecutionStatus.Failed,
          errorJson: error,
          completedAt: new Date(),
        })
        .where(fence?.claimedAt ? claimFence(id, fence.claimedAt) : eq(jobExecutionsTable.id, id));
      return wroteRow(result);
    },

    /** Record the job's result (unfenced unless `fence` is given). See {@link recordCompleted}. */
    async markCompleted(id: string, output: unknown, fence?: JobClaimFence): Promise<void> {
      await this.recordCompleted(id, output, fence);
    },

    /** Record a failure (unfenced unless `fence` is given). See {@link recordFailed}. */
    async markFailed(
      id: string,
      error: { code: string; message: string },
      fence?: JobClaimFence,
    ): Promise<void> {
      await this.recordFailed(id, error, fence);
    },

    /**
     * Mark a job that has not completed dead-lettered; resolves false when this database holds
     * no such job (of `expectedCapability`, when given).
     */
    async markDeadLettered(
      id: string,
      error: { code: string; message: string },
      expectedCapability?: { domain: string; name: string },
    ): Promise<boolean> {
      const predicates = [
        eq(jobExecutionsTable.id, id),
        inArray(jobExecutionsTable.status, [
          JobExecutionStatus.Queued,
          JobExecutionStatus.Running,
          JobExecutionStatus.Failed,
        ]),
      ];
      if (expectedCapability) {
        predicates.push(
          eq(jobExecutionsTable.capabilityDomain, expectedCapability.domain),
          eq(jobExecutionsTable.capabilityName, expectedCapability.name),
        );
      }
      const result = await db
        .update(jobExecutionsTable)
        .set({
          status: JobExecutionStatus.DeadLettered,
          errorJson: error,
          completedAt: new Date(),
        })
        .where(and(...predicates));
      return getRowsAffected(result) > 0;
    },
  };
}

export const JobClaimResult = {
  Claimed: 'claimed',
  Terminal: 'terminal',
  Retry: 'retry',
} as const;

export type JobClaimResult = (typeof JobClaimResult)[keyof typeof JobClaimResult];

export type JobService = ReturnType<typeof createJobService>;
