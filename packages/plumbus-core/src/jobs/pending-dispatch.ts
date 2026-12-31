import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { DataForbiddenError, DataValidationError } from '../errors/index.js';
import {
  type EventQueue,
  getAttemptedPublishCount,
  getConfirmedPublishedCount,
  isAmbiguousPublishError,
} from '../events/index.js';
import { evaluateAccess } from '../execution/index.js';
import { validatedTraceparent } from '../observability/index.js';
import type { LoggerService } from '../types/context.js';
import type { EventEnvelope } from '../types/event.js';
import { safeParseBounded } from '../validation/bounded-parse.js';
import type { DispatchJobOptions } from './dispatch.js';
import { jobExecutionsTable } from './schema.js';
import { jobEventType } from './types.js';

function safeLogError(err: unknown): string {
  if (err instanceof Error) {
    try {
      return typeof err.message === 'string' ? err.message : 'Batch publish failed';
    } catch {
      return 'Batch publish failed';
    }
  }
  try {
    return String(err);
  } catch {
    return 'Batch publish failed';
  }
}

/** Accepted job IDs refer to committed records, even if the broker is unavailable. */
export async function persistJobIntent(options: DispatchJobOptions): Promise<string> {
  const { capability, auth, db } = options;
  if (capability.kind !== 'job') throw new DataValidationError('Queued target must be a job');
  const access = evaluateAccess(capability.access, auth);
  if (!access.allowed) throw new DataForbiddenError(access.reason ?? 'Job access denied');
  const input = safeParseBounded(capability.input, options.input);
  if (!input.success) throw new DataValidationError('Invalid job input');
  let inputJson: unknown;
  try {
    inputJson = JSON.parse(
      JSON.stringify(input.data, (_key, value) =>
        typeof value === 'bigint' ? value.toString() : value,
      ),
    );
  } catch {
    throw new DataValidationError('Job input must be JSON serializable');
  }
  if (!safeParseBounded(capability.input, inputJson).success) {
    throw new DataValidationError(
      'Job input schema must accept its JSON representation; use JSON-compatible coercing schemas',
    );
  }
  const id = options.jobId ?? randomUUID();
  if (!z.string().guid().safeParse(id).success)
    throw new DataValidationError('jobId must be a UUID');
  const inserted = await db
    .insert(jobExecutionsTable)
    .values({
      id,
      capabilityDomain: capability.domain,
      capabilityName: capability.name,
      inputJson,
      authSnapshotJson: auth,
      tenantId: auth.tenantId ?? null,
      traceparent: validatedTraceparent(options.traceparent),
      correlationId: options.correlationId ?? id,
      source: options.source ?? 'http',
      dispatchPending: true,
    })
    .onConflictDoNothing({ target: jobExecutionsTable.id })
    .returning({ id: jobExecutionsTable.id });
  if (!inserted.length) {
    const [existing] = await db
      .select()
      .from(jobExecutionsTable)
      .where(eq(jobExecutionsTable.id, id));
    const original = z
      .object({ userId: z.string().optional() })
      .passthrough()
      .safeParse(existing?.authSnapshotJson);
    if (
      !existing ||
      !original.success ||
      original.data.userId !== auth.userId ||
      existing.tenantId !== (auth.tenantId ?? null) ||
      existing.capabilityDomain !== capability.domain ||
      existing.capabilityName !== capability.name ||
      !isDeepStrictEqual(existing.inputJson, inputJson)
    ) {
      throw new DataValidationError('Job ID conflicts with an existing request');
    }
  }
  return id;
}

const DEFAULT_DISPATCH_LEASE_MS = 30_000;
const DISPATCH_LEASE_DEADLINE_RATIO = 0.75;
const FINALIZE_UPDATE_MAX_ATTEMPTS = 3;

export interface PublishPendingJobsOptions {
  /** Dispatch lease duration in milliseconds (default: 30_000). */
  leaseDurationMs?: number;
  /** Optional abort signal to halt publishing cleanly during shutdown. */
  signal?: AbortSignal;
}

async function finalizePublishedJobs(
  db: PostgresJsDatabase,
  ids: string[],
  token: string,
): Promise<number> {
  if (ids.length === 0) return 0;
  const firstId = ids[0];
  const query = db
    .update(jobExecutionsTable)
    .set({ dispatchPending: false, dispatchLeaseToken: null, dispatchLeaseExpiresAt: null })
    .where(
      and(
        ids.length === 1 && firstId
          ? eq(jobExecutionsTable.id, firstId)
          : inArray(jobExecutionsTable.id, ids),
        eq(jobExecutionsTable.dispatchLeaseToken, token),
      ),
    ) as {
    returning?: (fields: { id: typeof jobExecutionsTable.id }) => Promise<Array<{ id: string }>>;
  } & PromiseLike<unknown>;
  if (typeof query.returning === 'function') {
    const returned = await query.returning({ id: jobExecutionsTable.id });
    return Array.isArray(returned) ? returned.length : 0;
  }
  const result = (await query) as { rowCount?: number } | unknown[] | undefined;
  if (
    result &&
    typeof result === 'object' &&
    'rowCount' in result &&
    typeof result.rowCount === 'number'
  ) {
    return result.rowCount;
  }
  if (Array.isArray(result)) {
    return result.length;
  }
  return ids.length;
}

async function finalizePublishedJobsWithRetry(
  db: PostgresJsDatabase,
  ids: string[],
  token: string,
  logger: Pick<LoggerService, 'error'>,
): Promise<number> {
  if (ids.length === 0) return 0;
  for (let attempt = 0; attempt < FINALIZE_UPDATE_MAX_ATTEMPTS; attempt++) {
    try {
      return await finalizePublishedJobs(db, ids, token);
    } catch (err) {
      if (attempt === FINALIZE_UPDATE_MAX_ATTEMPTS - 1) {
        logger.error('Pending job publish finalization failed', {
          count: ids.length,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return 0;
}

/** Bounded, leased publication recovery. Duplicate wakes retain the same job ID. */
export async function publishPendingJobs(
  db: PostgresJsDatabase,
  queue: EventQueue,
  jobId?: string,
  limit = 50,
  logger: Pick<LoggerService, 'error'> = console,
  options?: PublishPendingJobsOptions,
): Promise<number> {
  const leaseDurationMs = Math.max(
    1,
    Math.floor(options?.leaseDurationMs ?? DEFAULT_DISPATCH_LEASE_MS),
  );
  const leaseStartMs = Date.now();
  const leaseDeadlineMs =
    leaseStartMs + Math.max(1, Math.floor(leaseDurationMs * DISPATCH_LEASE_DEADLINE_RATIO));
  const token = randomUUID();
  const claimed = await db.execute<{
    id: string;
    capability_domain: string;
    capability_name: string;
    input_json: unknown;
    auth_snapshot_json: unknown;
    tenant_id: string | null;
    traceparent: string | null;
    correlation_id: string | null;
    source: string;
    created_at: Date | string;
    dispatch_attempts: number;
  }>(sql`
    UPDATE job_executions SET dispatch_lease_token = ${token}, dispatch_lease_expires_at = now() + (${leaseDurationMs} * interval '1 millisecond')
    WHERE id IN (SELECT id FROM job_executions WHERE dispatch_pending = true AND status = 'queued'
      AND dispatch_after <= now() AND (dispatch_lease_expires_at IS NULL OR dispatch_lease_expires_at < now())
      ${jobId ? sql`AND id = ${jobId}` : sql``}
      ORDER BY dispatch_after FOR UPDATE SKIP LOCKED LIMIT ${limit})
    RETURNING id, capability_domain, capability_name, input_json, auth_snapshot_json,
      tenant_id, traceparent, correlation_id, source, created_at, dispatch_attempts
  `);
  const claimedRows = Array.from(claimed);
  if (claimedRows.length === 0) return 0;

  const items = claimedRows.map((row) => {
    const id = row.id;
    const capabilityDomain = row.capability_domain;
    const capabilityName = row.capability_name;
    const inputJson = row.input_json;
    const authSnapshotJson = row.auth_snapshot_json;
    const tenantId = row.tenant_id;
    const traceparent = row.traceparent;
    const correlationId = row.correlation_id;
    const source = row.source;
    const createdAt =
      row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at));
    const dispatchAttempts = Number(row.dispatch_attempts ?? 0);
    const auth = z
      .object({ userId: z.string().optional() })
      .passthrough()
      .safeParse(authSnapshotJson);
    const envelope: EventEnvelope = {
      id,
      eventType: jobEventType(capabilityDomain, capabilityName),
      version: '1',
      occurredAt: createdAt,
      actor: auth.success ? (auth.data.userId ?? 'anonymous') : 'anonymous',
      tenantId: tenantId ?? undefined,
      traceparent: validatedTraceparent(traceparent),
      correlationId: correlationId ?? id,
      payload: {
        jobExecutionId: id,
        capability: { domain: capabilityDomain, name: capabilityName },
        input: inputJson,
        source,
      },
    };
    return { id, dispatchAttempts, envelope };
  });

  let publishedCount = 0;
  const failedItems: Array<{ id: string; dispatchAttempts: number }> = [];
  const unattemptedIds: string[] = [];
  let remainingItems = items;
  let confirmedBatchIds: string[] = [];

  const mayPublish = (): boolean => !options?.signal?.aborted && Date.now() < leaseDeadlineMs;

  if (!mayPublish()) {
    for (const item of items) {
      unattemptedIds.push(item.id);
    }
    remainingItems = [];
  } else if (items.length > 1 && queue.publishMany && queue.durable !== false) {
    // Not for an in-memory queue: it would start every job at once.
    try {
      await queue.publishMany(
        items.map((item) => item.envelope),
        { shouldContinue: mayPublish },
      );
      confirmedBatchIds = items.map((item) => item.id);
      remainingItems = [];
    } catch (err) {
      const confirmedCount = getConfirmedPublishedCount(err, items.length);
      const attemptedCount = getAttemptedPublishCount(err, items.length, confirmedCount);
      const ambiguous = isAmbiguousPublishError(err);
      logger.error('Pending job batch publish failed', {
        batchSize: items.length,
        confirmedCount,
        attemptedCount,
        ambiguous,
        error: safeLogError(err),
      });
      if (confirmedCount > 0) {
        confirmedBatchIds = items.slice(0, confirmedCount).map((item) => item.id);
      }
      if (ambiguous) {
        // Ambiguous timeout/connection error: back off only the attempted chunk
        // slice; release any unattempted tail chunks without burning attempts.
        for (let i = confirmedCount; i < attemptedCount; i++) {
          const item = items[i];
          if (item) {
            failedItems.push({ id: item.id, dispatchAttempts: item.dispatchAttempts });
          }
        }
        for (let i = attemptedCount; i < items.length; i++) {
          const item = items[i];
          if (item) unattemptedIds.push(item.id);
        }
        remainingItems = [];
      } else {
        // Definite non-ambiguous rejection: fall back to per-job publish for
        // unresolved rows only, finalizing each successful job incrementally.
        // A batch stopped by shutdown or lease expiry also lands here; the
        // fallback re-checks both first and releases the unattempted jobs.
        remainingItems = items.slice(confirmedCount);
      }
    }
  }

  // Finalize broker-confirmed batch jobs separately from broker publication so
  // DB deadlocks or connection drops never trigger republishing or failure backoff.
  if (confirmedBatchIds.length > 0) {
    publishedCount += await finalizePublishedJobsWithRetry(db, confirmedBatchIds, token, logger);
  }

  if (remainingItems.length > 0) {
    for (let idx = 0; idx < remainingItems.length; idx++) {
      const item = remainingItems[idx];
      if (!item) continue;
      if (!mayPublish()) {
        for (let j = idx; j < remainingItems.length; j++) {
          const rest = remainingItems[j];
          if (rest) unattemptedIds.push(rest.id);
        }
        break;
      }
      let published = false;
      try {
        await queue.publish(item.envelope);
        published = true;
      } catch {
        failedItems.push({ id: item.id, dispatchAttempts: item.dispatchAttempts });
      }
      if (published) {
        publishedCount += await finalizePublishedJobsWithRetry(db, [item.id], token, logger);
      }
    }
  }

  if (unattemptedIds.length > 0) {
    const firstId = unattemptedIds[0];
    try {
      await db
        .update(jobExecutionsTable)
        .set({ dispatchLeaseToken: null, dispatchLeaseExpiresAt: null })
        .where(
          and(
            unattemptedIds.length === 1 && firstId
              ? eq(jobExecutionsTable.id, firstId)
              : inArray(jobExecutionsTable.id, unattemptedIds),
            eq(jobExecutionsTable.dispatchLeaseToken, token),
          ),
        );
    } catch (err) {
      logger.error('Pending job unattempted lease release failed', {
        count: unattemptedIds.length,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (failedItems.length > 0) {
    const retryGroups = new Map<number, string[]>();
    for (const item of failedItems) {
      logger.error('Job publication pending retry', {
        jobId: item.id,
        attempt: item.dispatchAttempts + 1,
      });
      let ids = retryGroups.get(item.dispatchAttempts);
      if (!ids) {
        ids = [];
        retryGroups.set(item.dispatchAttempts, ids);
      }
      ids.push(item.id);
    }
    const nowMs = Date.now();
    for (const [dispatchAttempts, ids] of retryGroups) {
      const firstId = ids[0];
      try {
        await db
          .update(jobExecutionsTable)
          .set({
            dispatchLeaseToken: null,
            dispatchLeaseExpiresAt: null,
            dispatchAttempts: dispatchAttempts + 1,
            dispatchAfter: new Date(
              nowMs + Math.min(60000, 1000 * 2 ** Math.min(dispatchAttempts, 6)),
            ),
          })
          .where(
            and(
              ids.length === 1 && firstId
                ? eq(jobExecutionsTable.id, firstId)
                : inArray(jobExecutionsTable.id, ids),
              eq(jobExecutionsTable.dispatchLeaseToken, token),
            ),
          );
      } catch (err) {
        logger.error('Pending job retry backoff update failed', {
          count: ids.length,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return publishedCount;
}
