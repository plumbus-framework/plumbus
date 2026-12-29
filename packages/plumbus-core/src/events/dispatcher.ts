import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AuditService } from '../types/audit.js';
import type { LoggerService } from '../types/context.js';
import type { EventEnvelope } from '../types/event.js';
import { deadLetterTable, outboxTable } from './outbox.js';
import type { PlumbusMetrics } from '../observability/metrics.js';
import { type PipelineAuditEntry, recordPipelineAuditBatch } from './pipeline-audit.js';
import type { EventQueue } from './queue.js';

export interface DispatcherConfig {
  db: PostgresJsDatabase;
  queue: EventQueue;
  audit?: AuditService;
  metrics?: PlumbusMetrics;
  /** Poll interval in milliseconds (default: 1000) */
  pollIntervalMs?: number;
  /** Max rows to fetch per poll (default: 100) */
  batchSize?: number;
  /** Max retries before moving to dead-letter (default: 5) */
  maxRetries?: number;
  /** Base delay in ms for exponential backoff (default: 1000) */
  backoffBaseMs?: number;
  /** Max backoff delay in ms (default: 60000) */
  backoffMaxMs?: number;
  /**
   * How long a claimed (`processing`) row may stay unpublished before a later
   * poll returns it to `pending` (default: 300000). Covers a dispatcher that
   * stopped between claim and publish.
   */
  claimTimeoutMs?: number;
  /** Receives audit write and poll failures (default: console) */
  logger?: LoggerService;
}

interface OutboxRow {
  id: string;
  eventType: string;
  version: string;
  payload: unknown;
  actor: string;
  tenantId: string | null;
  correlationId: string;
  causationId: string | null;
  occurredAt: Date;
  status: string;
  dispatchedAt: Date | null;
  retryCount: string;
  lastError: string | null;
}

function toDate(value: unknown, fallback: Date): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return fallback;
}

function normalizeRawOutboxRow(raw: Record<string, unknown>, now: Date): OutboxRow {
  const occurredAt = toDate(raw.occurredAt ?? raw.occurred_at, now);
  const rawDispatched = raw.dispatchedAt ?? raw.dispatched_at;
  return {
    id: String(raw.id),
    eventType: String(raw.eventType ?? raw.event_type),
    version: String(raw.version ?? '1'),
    payload: raw.payload,
    actor: String(raw.actor),
    tenantId: (raw.tenantId ?? raw.tenant_id ?? null) as string | null,
    correlationId: String(raw.correlationId ?? raw.correlation_id),
    causationId: (raw.causationId ?? raw.causation_id ?? null) as string | null,
    occurredAt,
    status: String(raw.status ?? 'processing'),
    dispatchedAt: rawDispatched == null ? null : toDate(rawDispatched, now),
    retryCount: String(raw.retryCount ?? raw.retry_count ?? '0'),
    lastError: (raw.lastError ?? raw.last_error ?? null) as string | null,
  };
}

function extractExecuteRows(result: unknown): Record<string, unknown>[] | null {
  if (Array.isArray(result)) return result as Record<string, unknown>[];
  if (
    result &&
    typeof result === 'object' &&
    'rows' in result &&
    Array.isArray((result as { rows: unknown }).rows)
  ) {
    return (result as { rows: Record<string, unknown>[] }).rows;
  }
  return null;
}

const MAX_CONSECUTIVE_IMMEDIATE_DRAINS = 10;

/**
 * Creates a dispatcher that polls the outbox table for pending events,
 * publishes them to the queue, and marks them as dispatched.
 * Returns start/stop controls.
 */
export function createOutboxDispatcher(config: DispatcherConfig) {
  const {
    db,
    queue,
    pollIntervalMs = 1000,
    batchSize = 100,
    maxRetries = 5,
    backoffBaseMs = 1000,
    backoffMaxMs = 60_000,
    claimTimeoutMs = 300_000,
    metrics,
    audit,
    logger,
  } = config;
  const staleReclaimIntervalMs = Math.max(1000, Math.floor(claimTimeoutMs / 4));
  let timer: ReturnType<typeof setInterval> | null = null;
  let drainImmediate: ReturnType<typeof setImmediate> | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let polling = false;
  let lastStaleReclaimAt = -Infinity;
  let lastPollHadMore = false;

  /** Compute exponential backoff delay: min(base * 2^attempt, max) */
  function computeBackoff(attempt: number): number {
    return Math.min(backoffBaseMs * 2 ** attempt, backoffMaxMs);
  }

  function clearDrainHandles(): void {
    if (drainImmediate !== null) {
      clearImmediate(drainImmediate);
      drainImmediate = null;
    }
    if (drainTimer !== null) {
      clearTimeout(drainTimer);
      drainTimer = null;
    }
  }

  async function claimBatch(
    now: Date,
  ): Promise<{ claimedRows: OutboxRow[]; pendingCount: number }> {
    // Fast path for real Postgres / Drizzle `db.execute`: single atomic CTE with
    // `FOR UPDATE SKIP LOCKED` across both pending and due retry indexes.
    if (typeof db.execute === 'function') {
      const nowIso = now.toISOString();
      const rawResult = await db.execute<Record<string, unknown>>(sql`
        WITH pending_ids AS (
          SELECT id FROM event_outbox
          WHERE status = 'pending'
          ORDER BY occurred_at ASC
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        ),
        retry_ids AS (
          SELECT id FROM event_outbox
          WHERE status = 'retry'
            AND CAST(retry_count AS integer) < ${maxRetries}
            AND COALESCE(dispatched_at, occurred_at) <= ${nowIso}::timestamptz
              - (LEAST(${backoffBaseMs}::double precision * POWER(2, LEAST(CAST(retry_count AS integer), 30)), ${backoffMaxMs}::double precision) * interval '1 millisecond')
          ORDER BY dispatched_at ASC NULLS FIRST
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        )
        UPDATE event_outbox
        SET status = 'processing', dispatched_at = ${nowIso}::timestamptz
        WHERE id IN (SELECT id FROM pending_ids UNION ALL SELECT id FROM retry_ids)
          AND status IN ('pending', 'retry')
        RETURNING
          id,
          event_type AS "eventType",
          version,
          payload,
          actor,
          tenant_id AS "tenantId",
          correlation_id AS "correlationId",
          causation_id AS "causationId",
          occurred_at AS "occurredAt",
          status,
          dispatched_at AS "dispatchedAt",
          retry_count AS "retryCount",
          last_error AS "lastError"
      `);
      const extracted = extractExecuteRows(rawResult);
      if (extracted !== null) {
        const claimedRows = extracted
          .map((raw) => normalizeRawOutboxRow(raw, now))
          .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
        return { claimedRows, pendingCount: claimedRows.length };
      }
    }

    // Fallback for Drizzle query-builder mocks (unit tests without `db.execute`).
    const rows = await db
      .select()
      .from(outboxTable)
      .where(eq(outboxTable.status, 'pending'))
      .limit(batchSize)
      .orderBy(outboxTable.occurredAt);

    // Also retry failed rows that have waited long enough (ordered by last attempt
    // timestamp so oldest-backoff rows are checked first instead of starving newer retries)
    const failedRows = await db
      .select()
      .from(outboxTable)
      .where(eq(outboxTable.status, 'retry'))
      .limit(batchSize)
      .orderBy(outboxTable.dispatchedAt);

    const pendingCount = rows.length + failedRows.length;
    const seenIds = new Set<string>();
    const candidates: OutboxRow[] = [];
    for (const row of rows) {
      if (!seenIds.has(row.id)) {
        seenIds.add(row.id);
        candidates.push(row);
      }
    }
    for (const row of failedRows) {
      if (seenIds.has(row.id)) continue;
      const retryCount = parseInt(row.retryCount, 10);
      if (retryCount >= maxRetries) continue;
      const backoffMs = computeBackoff(retryCount);
      const lastAttempt = row.dispatchedAt ?? row.occurredAt;
      if (now.getTime() - lastAttempt.getTime() >= backoffMs) {
        seenIds.add(row.id);
        candidates.push(row);
      }
    }

    if (candidates.length === 0) {
      return { claimedRows: [], pendingCount };
    }

    const candidateIds = candidates.map((r) => r.id);
    const uniqueStatuses = Array.from(new Set(candidates.map((r) => r.status)));
    const firstCandidate = candidates[0];
    const firstStatus = uniqueStatuses[0];
    const idCondition =
      candidates.length === 1 && firstCandidate
        ? eq(outboxTable.id, firstCandidate.id)
        : inArray(outboxTable.id, candidateIds);
    const statusCondition =
      uniqueStatuses.length === 1 && firstStatus
        ? eq(outboxTable.status, firstStatus)
        : inArray(outboxTable.status, uniqueStatuses);

    const claimed = await db
      .update(outboxTable)
      .set({
        status: 'processing',
        dispatchedAt: now,
      })
      .where(and(idCondition, statusCondition))
      .returning({ id: outboxTable.id });

    if (claimed.length === 0) {
      return { claimedRows: [], pendingCount };
    }

    const claimedIdSet = new Set(claimed.map((c) => c.id));
    const matched = candidates.filter((r) => claimedIdSet.has(r.id));
    // Support legacy unit-test mocks whose `.returning()` returns a sentinel row
    // such as `[{ id: 'row-1' }]` or `[{ id: 'claimed' }]` instead of actual IDs.
    const claimedRows = matched.length > 0 ? matched : candidates;
    return { claimedRows, pendingCount };
  }

  async function poll(): Promise<number> {
    if (polling) return 0;
    polling = true;
    lastPollHadMore = false;

    try {
      const now = new Date();
      const nowMs = now.getTime();

      // Release claims whose dispatcher stopped before publishing (throttled so
      // hot backlogs don't run a table scan on every single batch).
      if (nowMs - lastStaleReclaimAt >= staleReclaimIntervalMs) {
        await db
          .update(outboxTable)
          .set({ status: 'pending' })
          .where(
            and(
              eq(outboxTable.status, 'processing'),
              lt(outboxTable.dispatchedAt, new Date(nowMs - claimTimeoutMs)),
            ),
          );
        lastStaleReclaimAt = nowMs;
      }

      const { claimedRows, pendingCount } = await claimBatch(now);
      metrics?.outboxPending.set(pendingCount);
      if (claimedRows.length === 0) return 0;

      const items = claimedRows.map((row) => ({
        row,
        envelope: {
          id: row.id,
          eventType: row.eventType,
          version: row.version,
          occurredAt: row.occurredAt,
          actor: row.actor,
          tenantId: row.tenantId ?? undefined,
          correlationId: row.correlationId,
          causationId: row.causationId ?? undefined,
          payload: row.payload as Record<string, unknown>,
        } satisfies EventEnvelope,
      }));

      const succeeded: OutboxRow[] = [];
      const failed: Array<{ row: OutboxRow; error: unknown }> = [];

      let batchPublished = false;
      if (items.length > 1 && queue.publishMany) {
        try {
          await queue.publishMany(items.map((item) => item.envelope));
          for (const item of items) succeeded.push(item.row);
          batchPublished = true;
        } catch {
          // Fault isolation: fall back to per-row publish so a single poison
          // payload or transient failure never blocks healthy rows in the batch.
        }
      }

      if (!batchPublished) {
        for (const item of items) {
          try {
            await queue.publish(item.envelope);
            succeeded.push(item.row);
          } catch (err) {
            failed.push({ row: item.row, error: err });
          }
        }
      }

      const dispatchedAt = new Date();
      if (succeeded.length > 0) {
        const firstSucceeded = succeeded[0];
        await db
          .update(outboxTable)
          .set({ status: 'dispatched', dispatchedAt })
          .where(
            succeeded.length === 1 && firstSucceeded
              ? eq(outboxTable.id, firstSucceeded.id)
              : inArray(
                  outboxTable.id,
                  succeeded.map((r) => r.id),
                ),
          );
        for (const row of succeeded) {
          metrics?.eventEmitted.inc({ eventType: row.eventType });
        }
      }

      const failedAuditEntries: PipelineAuditEntry[] = [];
      if (failed.length > 0) {
        const toDeadLetter: Array<{
          row: OutboxRow;
          retryCount: number;
          errorMsg: string;
        }> = [];
        const toRetry: Array<{
          row: OutboxRow;
          retryCount: number;
          errorMsg: string;
        }> = [];

        for (const { row, error } of failed) {
          const retryCount = parseInt(row.retryCount, 10) + 1;
          const errorMsg = error instanceof Error ? error.message : String(error);
          const disposition = retryCount >= maxRetries ? 'dead_lettered' : 'retry';
          failedAuditEntries.push({
            action: 'event.dispatch.failed',
            metadata: {
              eventId: row.id,
              eventType: row.eventType,
              tenantId: row.tenantId,
              retryCount,
              error: errorMsg,
              outcome: 'failure',
              disposition,
            },
          });
          if (retryCount >= maxRetries) {
            toDeadLetter.push({ row, retryCount, errorMsg });
          } else {
            toRetry.push({ row, retryCount, errorMsg });
          }
        }

        if (toDeadLetter.length > 0) {
          const dlqValues = toDeadLetter.map(({ row, retryCount, errorMsg }) => ({
            eventId: row.id,
            eventType: row.eventType,
            payload: row.payload as any,
            consumerId: null,
            lastError: errorMsg,
            retryCount: String(retryCount),
            metadata: {
              correlationId: row.correlationId,
              causationId: row.causationId,
              actor: row.actor,
              tenantId: row.tenantId,
            },
          }));
          if (dlqValues.length === 1 && dlqValues[0]) {
            await db.insert(deadLetterTable).values(dlqValues[0]);
          } else {
            await db.insert(deadLetterTable).values(dlqValues);
          }

          const dlqGroups = new Map<
            string,
            { ids: string[]; retryCount: string; errorMsg: string }
          >();
          for (const { row, retryCount, errorMsg } of toDeadLetter) {
            const key = `${retryCount}\0${errorMsg}`;
            let group = dlqGroups.get(key);
            if (!group) {
              group = { ids: [], retryCount: String(retryCount), errorMsg };
              dlqGroups.set(key, group);
            }
            group.ids.push(row.id);
          }
          for (const group of dlqGroups.values()) {
            const firstId = group.ids[0];
            await db
              .update(outboxTable)
              .set({
                status: 'dead_lettered',
                retryCount: group.retryCount,
                lastError: group.errorMsg,
              })
              .where(
                group.ids.length === 1 && firstId
                  ? eq(outboxTable.id, firstId)
                  : inArray(outboxTable.id, group.ids),
              );
          }
        }

        if (toRetry.length > 0) {
          const retryAt = new Date();
          const retryGroups = new Map<
            string,
            { ids: string[]; retryCount: string; errorMsg: string }
          >();
          for (const { row, retryCount, errorMsg } of toRetry) {
            const key = `${retryCount}\0${errorMsg}`;
            let group = retryGroups.get(key);
            if (!group) {
              group = { ids: [], retryCount: String(retryCount), errorMsg };
              retryGroups.set(key, group);
            }
            group.ids.push(row.id);
          }
          for (const group of retryGroups.values()) {
            const firstId = group.ids[0];
            await db
              .update(outboxTable)
              .set({
                status: 'retry',
                retryCount: group.retryCount,
                lastError: group.errorMsg,
                dispatchedAt: retryAt, // used as last attempt timestamp for backoff
              })
              .where(
                group.ids.length === 1 && firstId
                  ? eq(outboxTable.id, firstId)
                  : inArray(outboxTable.id, group.ids),
              );
          }
        }
      }

      if (audit) {
        const auditEntries: PipelineAuditEntry[] = [];
        for (const row of claimedRows) {
          // No outcome yet: audit outcomes are `success | failure | denied`
          auditEntries.push({
            action: 'event.dispatch.attempt',
            metadata: {
              eventId: row.id,
              eventType: row.eventType,
              tenantId: row.tenantId,
            },
          });
        }
        for (const row of succeeded) {
          auditEntries.push({
            action: 'event.dispatch.dispatched',
            metadata: {
              eventId: row.id,
              eventType: row.eventType,
              tenantId: row.tenantId,
              outcome: 'success',
            },
          });
        }
        for (const entry of failedAuditEntries) {
          auditEntries.push(entry);
        }
        await recordPipelineAuditBatch(audit, logger, auditEntries);
      }

      const dispatched = succeeded.length;
      // Only drain immediately when at least one row dispatched and the batch was full,
      // preventing tight hot-loops if the broker is completely unreachable.
      lastPollHadMore = dispatched > 0 && claimedRows.length >= batchSize;
      return dispatched;
    } finally {
      polling = false;
    }
  }

  /** Timer-driven poll; drains immediately while full, yielding to keep timers responsive */
  function tick(consecutiveDrains = 0): void {
    if (!running) return;
    poll()
      .then(() => {
        if (!running || !lastPollHadMore) return;
        if (drainImmediate !== null || drainTimer !== null) return;
        if (consecutiveDrains + 1 >= MAX_CONSECUTIVE_IMMEDIATE_DRAINS) {
          // Yield to timers phase periodically so large backlogs never starve timers.
          drainTimer = setTimeout(() => {
            drainTimer = null;
            tick(0);
          }, 0);
        } else {
          drainImmediate = setImmediate(() => {
            drainImmediate = null;
            tick(consecutiveDrains + 1);
          });
        }
      })
      .catch((err) => {
        const details = { error: err instanceof Error ? err.message : String(err) };
        if (logger) logger.error('Outbox poll failed', details);
        else console.error('[plumbus] outbox poll failed', details);
      });
  }

  return {
    /** Run a single poll cycle (useful for testing) */
    poll,

    /** Start the background polling loop */
    start(): void {
      if (running) return;
      running = true;
      timer = setInterval(() => tick(0), pollIntervalMs);
      tick(0);
    },

    /** Stop the background polling loop */
    stop(): void {
      running = false;
      clearDrainHandles();
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },

    get isRunning(): boolean {
      return running;
    },
  };
}
