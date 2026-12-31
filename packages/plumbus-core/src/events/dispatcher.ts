import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AuditService } from '../types/audit.js';
import type { LoggerService } from '../types/context.js';
import type { EventEnvelope } from '../types/event.js';
import { deadLetterTable, outboxTable } from './outbox.js';
import type { PlumbusMetrics } from '../observability/metrics.js';
import { type PipelineAuditEntry, recordPipelineAuditBatch } from './pipeline-audit.js';
import {
  type EventQueue,
  getAttemptedPublishCount,
  getConfirmedPublishedCount,
  isAmbiguousPublishError,
  safeErrorMessage,
} from './queue.js';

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
  /**
   * Enable immediate back-to-back draining while batches are full. Only safe for
   * durable queues with consumer backpressure (e.g. Redis); defaults to
   * `queue.durable === true` so non-durable in-memory queues remain paced by
   * `pollIntervalMs`.
   */
  drainWhileFull?: boolean;
  /**
   * Minimum interval in ms between `plumbus_outbox_pending` gauge count queries
   * (default: min(10_000, max(1_000, floor(claimTimeoutMs / 4)))).
   */
  pendingCountIntervalMs?: number;
  /** Optional abort signal to halt publishing cleanly during shutdown. */
  signal?: AbortSignal;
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
const CLAIM_LEASE_DEADLINE_RATIO = 0.75;
const DISPATCHED_UPDATE_MAX_ATTEMPTS = 3;

function buildClaimFence(ids: string[], claimTimestamp: Date) {
  const firstId = ids[0];
  const idCondition =
    ids.length === 1 && firstId ? eq(outboxTable.id, firstId) : inArray(outboxTable.id, ids);
  return and(
    idCondition,
    eq(outboxTable.status, 'processing'),
    eq(outboxTable.dispatchedAt, claimTimestamp),
  );
}

async function executeFencedUpdate(
  targetDb: Pick<PostgresJsDatabase, 'update'>,
  values: Partial<typeof outboxTable.$inferInsert>,
  ids: string[],
  claimTimestamp: Date,
): Promise<string[] | null> {
  const query = targetDb
    .update(outboxTable)
    .set(values)
    .where(buildClaimFence(ids, claimTimestamp)) as {
    returning?: (fields: { id: typeof outboxTable.id }) => Promise<Array<{ id: string }>>;
  } & PromiseLike<unknown>;
  if (typeof query.returning === 'function') {
    const returned = await query.returning({ id: outboxTable.id });
    return Array.isArray(returned) ? returned.map((row) => row.id) : [];
  }
  await query;
  return null;
}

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
    drainWhileFull = queue.durable === true,
    metrics,
    audit,
    signal,
    logger,
  } = config;
  // An in-memory queue starts every handler as soon as its event is published. Handing it a whole
  // batch starts up to 200 transactions at once, and each needs a second connection for its audit
  // row: with every connection of the pool held, none can finish. Its rows are claimed, published
  // and finalized one at a time, as before 0.8.13; those database round trips pace the handlers.
  // A queue without `publishMany` may be one of these too.
  const batched = queue.publishMany !== undefined && queue.durable !== false;
  const staleReclaimIntervalMs = Math.max(1000, Math.floor(claimTimeoutMs / 4));
  const pendingCountIntervalMs =
    config.pendingCountIntervalMs ?? Math.min(10_000, Math.max(1000, staleReclaimIntervalMs));
  let timer: ReturnType<typeof setInterval> | null = null;
  let drainImmediate: ReturnType<typeof setImmediate> | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let stopRequested = false;
  let polling = false;
  let lastStaleReclaimAt = -Infinity;
  let lastPendingCountAt = -Infinity;
  let lastPollHadMore = false;
  const backgroundPolls = new Set<Promise<unknown>>();

  function isAborted(): boolean {
    return Boolean(signal?.aborted || stopRequested);
  }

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
  ): Promise<{ claimedRows: OutboxRow[]; pendingCount: number; usedExecute: boolean }> {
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
        ),
        claimed_ids AS (
          SELECT id, 0 AS claim_group, row_number() OVER () AS claim_order FROM pending_ids
          UNION ALL
          SELECT id, 1 AS claim_group, row_number() OVER () AS claim_order FROM retry_ids
        )
        UPDATE event_outbox AS o
        SET status = 'processing', dispatched_at = ${nowIso}::timestamptz
        FROM claimed_ids AS c
        WHERE o.id = c.id
          AND o.status IN ('pending', 'retry')
        RETURNING
          o.id,
          o.event_type AS "eventType",
          o.version,
          o.payload,
          o.actor,
          o.tenant_id AS "tenantId",
          o.correlation_id AS "correlationId",
          o.causation_id AS "causationId",
          o.occurred_at AS "occurredAt",
          o.status,
          o.dispatched_at AS "dispatchedAt",
          o.retry_count AS "retryCount",
          o.last_error AS "lastError",
          c.claim_group AS "claimGroup",
          c.claim_order AS "claimOrder"
      `);
      const extracted = extractExecuteRows(rawResult);
      if (extracted !== null) {
        // `UPDATE ... RETURNING` has no order, and events emitted together share a timestamp:
        // publish in the order the rows were selected (pending first, then due retries).
        const claimedRows = extracted
          .map((raw) => ({
            row: normalizeRawOutboxRow(raw, now),
            group: Number(raw.claimGroup ?? 0),
            order: Number(raw.claimOrder ?? 0),
          }))
          .sort((a, b) => a.group - b.group || a.order - b.order)
          .map(({ row }) => row);
        return { claimedRows, pendingCount: claimedRows.length, usedExecute: true };
      }
    }

    // Fallback for Drizzle query-builder mocks (unit tests without `db.execute`).
    const { candidates, pendingCount } = await selectDueRows(now);
    return { claimedRows: await claimRows(candidates, now), pendingCount, usedExecute: false };
  }

  /** Pending rows in order, then the rows whose retry is due. */
  async function selectDueRows(
    now: Date,
  ): Promise<{ candidates: OutboxRow[]; pendingCount: number }> {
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

    return { candidates, pendingCount };
  }

  async function claimRows(candidates: OutboxRow[], now: Date): Promise<OutboxRow[]> {
    if (candidates.length === 0) return [];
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

    const claimedIdSet = new Set(claimed.map((c) => c.id));
    return candidates.filter((r) => claimedIdSet.has(r.id));
  }

  async function refreshPendingGauge(nowMs: number): Promise<boolean> {
    if (!metrics || nowMs - lastPendingCountAt < pendingCountIntervalMs) return false;
    if (typeof db.execute !== 'function') return false;
    try {
      const countResult = await db.execute<Record<string, unknown>>(sql`
        SELECT COUNT(*)::int AS count
        FROM event_outbox
        WHERE status IN ('pending', 'retry')
      `);
      const countRows = extractExecuteRows(countResult);
      const firstRow = countRows?.[0];
      if (
        firstRow &&
        'count' in firstRow &&
        firstRow.count !== null &&
        firstRow.count !== undefined
      ) {
        const parsed = Number(firstRow.count);
        if (Number.isFinite(parsed)) {
          metrics.outboxPending.set(parsed);
          lastPendingCountAt = nowMs;
          return true;
        }
      }
    } catch (err) {
      const details = { error: err instanceof Error ? err.message : String(err) };
      if (logger) logger.warn('Outbox pending gauge refresh failed', details);
      else console.warn('[plumbus] outbox pending gauge refresh failed', details);
    }
    return false;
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

      const gaugeRefreshed = await refreshPendingGauge(nowMs);
      if (!batched) {
        const { candidates, pendingCount } = await selectDueRows(now);
        if (metrics && !gaugeRefreshed) {
          metrics.outboxPending.set(pendingCount);
          lastPendingCountAt = nowMs;
        }
        let dispatched = 0;
        let hadError = false;
        for (const candidate of candidates) {
          if (isAborted()) break;
          const claimTimestamp = new Date();
          const claimed = await claimRows([candidate], claimTimestamp);
          if (claimed.length === 0) continue;
          const result = await dispatchClaimedRows(claimed, claimTimestamp);
          dispatched += result.dispatchedCount;
          hadError ||= result.hadFinalizationError;
        }
        lastPollHadMore =
          drainWhileFull && !hadError && dispatched > 0 && candidates.length >= batchSize;
        return dispatched;
      }

      const claimTimestamp = new Date();
      const { claimedRows, pendingCount, usedExecute } = await claimBatch(claimTimestamp);
      if (metrics && !gaugeRefreshed) {
        if (!usedExecute) {
          metrics.outboxPending.set(pendingCount);
          lastPendingCountAt = nowMs;
        } else if (lastPendingCountAt === -Infinity) {
          metrics.outboxPending.set(claimedRows.length);
        }
      }
      if (claimedRows.length === 0) return 0;

      const { dispatchedCount, hadFinalizationError } = await dispatchClaimedRows(
        claimedRows,
        claimTimestamp,
      );
      // Only drain immediately on durable queues when at least one row dispatched
      // without finalization errors and the batch was full, preventing hot-loops
      // during outages.
      lastPollHadMore =
        drainWhileFull &&
        !hadFinalizationError &&
        dispatchedCount > 0 &&
        claimedRows.length >= batchSize;
      return dispatchedCount;
    } finally {
      polling = false;
    }
  }

  /** Audit, publish and finalize rows this dispatcher has claimed. */
  async function dispatchClaimedRows(
    claimedRows: OutboxRow[],
    claimTimestamp: Date,
  ): Promise<{ dispatchedCount: number; hadFinalizationError: boolean }> {
    const claimDeadlineMs =
      claimTimestamp.getTime() +
      Math.max(1, Math.floor(claimTimeoutMs * CLAIM_LEASE_DEADLINE_RATIO));

    // Record dispatch attempt audits as one batch BEFORE publishing so a
    // crash or failed DB update after publish never drops attempt history.
    // Skip attempt audits if shutdown abort or lease exhaustion already happened.
    const preAuditAbortedOrExpired = isAborted() || Date.now() >= claimDeadlineMs;
    if (audit && !preAuditAbortedOrExpired) {
      await recordPipelineAuditBatch(
        audit,
        logger,
        claimedRows.map((row) => ({
          action: 'event.dispatch.attempt',
          metadata: {
            eventId: row.id,
            eventType: row.eventType,
            tenantId: row.tenantId,
          },
        })),
      );
    }

    const mayPublish = (): boolean => !isAborted() && Date.now() < claimDeadlineMs;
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

    const terminalAuditEntries: PipelineAuditEntry[] = [];
    let dispatchedCount = 0;
    let hadFinalizationError = false;

    try {
      const succeeded: OutboxRow[] = [];
      const failed: Array<{ row: OutboxRow; error: unknown }> = [];
      const unattempted: OutboxRow[] = [];
      let remainingItems = items;

      if (preAuditAbortedOrExpired || !mayPublish()) {
        for (const item of items) {
          unattempted.push(item.row);
        }
        remainingItems = [];
      } else if (items.length > 1 && batched && queue.publishMany) {
        try {
          await queue.publishMany(
            items.map((item) => item.envelope),
            { shouldContinue: mayPublish },
          );
          for (const item of items) succeeded.push(item.row);
          remainingItems = [];
        } catch (err) {
          const confirmedCount = getConfirmedPublishedCount(err, items.length);
          const attemptedCount = getAttemptedPublishCount(err, items.length, confirmedCount);
          const ambiguous = isAmbiguousPublishError(err);
          const details = {
            batchSize: items.length,
            confirmedCount,
            attemptedCount,
            ambiguous,
            error: safeErrorMessage(err),
          };
          if (logger) logger.error('Outbox batch publish failed', details);
          else console.error('[plumbus] outbox batch publish failed', details);

          for (let i = 0; i < confirmedCount; i++) {
            const item = items[i];
            if (item) succeeded.push(item.row);
          }
          if (ambiguous) {
            // Ambiguous timeout/connection error: do not blindly replay the failing
            // chunk row-by-row; transition only the attempted chunk slice to retry/DLQ
            // and release unattempted tail chunks cleanly without consuming retries.
            for (let i = confirmedCount; i < attemptedCount; i++) {
              const item = items[i];
              if (item) failed.push({ row: item.row, error: err });
            }
            for (let i = attemptedCount; i < items.length; i++) {
              const item = items[i];
              if (item) unattempted.push(item.row);
            }
            remainingItems = [];
          } else {
            // Definite non-ambiguous rejection (e.g. serialization or poison row):
            // isolate by falling back to per-row publish for unresolved rows only.
            // A batch stopped by shutdown or lease expiry also lands here; the
            // fallback re-checks both first and releases the unattempted rows.
            remainingItems = items.slice(confirmedCount);
          }
        }
      }

      if (remainingItems.length > 0) {
        for (let idx = 0; idx < remainingItems.length; idx++) {
          const item = remainingItems[idx];
          if (!item) continue;
          if (!mayPublish()) {
            for (let j = idx; j < remainingItems.length; j++) {
              const rest = remainingItems[j];
              if (rest) unattempted.push(rest.row);
            }
            break;
          }
          try {
            await queue.publish(item.envelope);
            succeeded.push(item.row);
          } catch (err) {
            failed.push({ row: item.row, error: err });
          }
        }
      }

      // 1. Mark succeeded rows as dispatched (fenced, with brief retry on transient DB errors).
      if (succeeded.length > 0) {
        const succeededIds = succeeded.map((r) => r.id);
        const dispatchedAt = new Date();
        let updatedIds: string[] | null = null;
        let updated = false;
        for (let attempt = 0; attempt < DISPATCHED_UPDATE_MAX_ATTEMPTS; attempt++) {
          try {
            updatedIds = await executeFencedUpdate(
              db,
              { status: 'dispatched', dispatchedAt },
              succeededIds,
              claimTimestamp,
            );
            updated = true;
            break;
          } catch (err) {
            if (attempt === DISPATCHED_UPDATE_MAX_ATTEMPTS - 1) {
              hadFinalizationError = true;
              const details = {
                count: succeededIds.length,
                error: err instanceof Error ? err.message : String(err),
              };
              if (logger) logger.error('Outbox dispatched status update failed', details);
              else console.error('[plumbus] outbox dispatched status update failed', details);
            }
          }
        }
        if (updated) {
          const matchedIdSet = updatedIds !== null ? new Set(updatedIds) : null;
          const confirmedRows =
            matchedIdSet !== null ? succeeded.filter((row) => matchedIdSet.has(row.id)) : succeeded;
          dispatchedCount = confirmedRows.length;
          for (const row of confirmedRows) {
            metrics?.eventEmitted.inc({ eventType: row.eventType });
            terminalAuditEntries.push({
              action: 'event.dispatch.dispatched',
              metadata: {
                eventId: row.id,
                eventType: row.eventType,
                tenantId: row.tenantId,
                outcome: 'success',
              },
            });
          }
        }
      }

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
          const errorMsg = safeErrorMessage(error, 'Event dispatch failed');
          if (retryCount >= maxRetries) {
            toDeadLetter.push({ row, retryCount, errorMsg });
          } else {
            toRetry.push({ row, retryCount, errorMsg });
          }
        }

        const confirmedDeadLetterIds = new Set<string>();
        const confirmedRetryIds = new Set<string>();

        // 2. Atomically transition dead-lettered rows and insert dead-letter records
        //    ONLY for IDs whose fenced outbox update actually matched.
        if (toDeadLetter.length > 0) {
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

          try {
            const runDeadLetter = async (
              tx: Pick<PostgresJsDatabase, 'update' | 'insert'>,
            ): Promise<Array<{ row: OutboxRow; retryCount: number; errorMsg: string }>> => {
              const matchedIds = new Set<string>();
              let hasReturningResult = false;
              for (const group of dlqGroups.values()) {
                const updatedIds = await executeFencedUpdate(
                  tx,
                  {
                    status: 'dead_lettered',
                    retryCount: group.retryCount,
                    lastError: group.errorMsg,
                  },
                  group.ids,
                  claimTimestamp,
                );
                if (updatedIds !== null) {
                  hasReturningResult = true;
                  for (const id of updatedIds) matchedIds.add(id);
                }
              }
              const rowsToInsert = hasReturningResult
                ? toDeadLetter.filter(({ row }) => matchedIds.has(row.id))
                : toDeadLetter;
              if (rowsToInsert.length === 0) return [];
              const dlqValues = rowsToInsert.map(({ row, retryCount, errorMsg }) => ({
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
                await tx.insert(deadLetterTable).values(dlqValues[0]);
              } else {
                await tx.insert(deadLetterTable).values(dlqValues);
              }
              return rowsToInsert;
            };

            const committedDlq =
              typeof db.transaction === 'function'
                ? await db.transaction(async (tx) => runDeadLetter(tx))
                : await runDeadLetter(db);

            for (const { row } of committedDlq) {
              confirmedDeadLetterIds.add(row.id);
            }
          } catch (err) {
            hadFinalizationError = true;
            const details = {
              count: toDeadLetter.length,
              error: err instanceof Error ? err.message : String(err),
            };
            if (logger) logger.error('Outbox dead-letter update failed', details);
            else console.error('[plumbus] outbox dead-letter update failed', details);
          }
        }

        // 3. Mark retryable rows for backoff retry (fenced & isolated).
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
            try {
              const updatedIds = await executeFencedUpdate(
                db,
                {
                  status: 'retry',
                  retryCount: group.retryCount,
                  lastError: group.errorMsg,
                  dispatchedAt: retryAt, // used as last attempt timestamp for backoff
                },
                group.ids,
                claimTimestamp,
              );
              if (updatedIds !== null) {
                for (const id of updatedIds) confirmedRetryIds.add(id);
              } else {
                for (const id of group.ids) confirmedRetryIds.add(id);
              }
            } catch (err) {
              hadFinalizationError = true;
              const details = {
                count: group.ids.length,
                error: err instanceof Error ? err.message : String(err),
              };
              if (logger) logger.error('Outbox retry status update failed', details);
              else console.error('[plumbus] outbox retry status update failed', details);
            }
          }
        }

        // Emit terminal failure audits in original batch order for confirmed transitions.
        for (const { row, error } of failed) {
          const retryCount = parseInt(row.retryCount, 10) + 1;
          const errorMsg = safeErrorMessage(error, 'Event dispatch failed');
          if (confirmedDeadLetterIds.has(row.id)) {
            terminalAuditEntries.push({
              action: 'event.dispatch.failed',
              metadata: {
                eventId: row.id,
                eventType: row.eventType,
                tenantId: row.tenantId,
                retryCount,
                error: errorMsg,
                outcome: 'failure',
                disposition: 'dead_lettered',
              },
            });
          } else if (confirmedRetryIds.has(row.id)) {
            terminalAuditEntries.push({
              action: 'event.dispatch.failed',
              metadata: {
                eventId: row.id,
                eventType: row.eventType,
                tenantId: row.tenantId,
                retryCount,
                error: errorMsg,
                outcome: 'failure',
                disposition: 'retry',
              },
            });
          }
        }
      }

      // 4. Release rows left unattempted by shutdown, lease expiry, or a failed earlier chunk.
      if (unattempted.length > 0) {
        try {
          await executeFencedUpdate(
            db,
            { status: 'pending' },
            unattempted.map((row) => row.id),
            claimTimestamp,
          );
        } catch (err) {
          hadFinalizationError = true;
          const details = {
            count: unattempted.length,
            error: err instanceof Error ? err.message : String(err),
          };
          if (logger) logger.error('Outbox unattempted release failed', details);
          else console.error('[plumbus] outbox unattempted release failed', details);
        }
      }
    } finally {
      if (audit && terminalAuditEntries.length > 0) {
        await recordPipelineAuditBatch(audit, logger, terminalAuditEntries);
      }
    }

    return { dispatchedCount, hadFinalizationError };
  }

  /** Timer-driven poll; drains immediately while full, yielding to keep timers responsive */
  function tick(consecutiveDrains = 0): void {
    if (!running) return;
    const background = poll()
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
      })
      .finally(() => {
        backgroundPolls.delete(background);
      });
    backgroundPolls.add(background);
  }

  return {
    /** Run a single poll cycle (useful for testing) */
    poll,

    /** Start the background polling loop */
    start(): void {
      if (running) return;
      running = true;
      stopRequested = false;
      timer = setInterval(() => tick(0), pollIntervalMs);
      tick(0);
    },

    /**
     * Stop the background polling loop. A poll that is already running still has to mark or
     * release the rows it claimed: await `inFlight()` before closing the queue or database.
     */
    stop(): void {
      running = false;
      stopRequested = true;
      clearDrainHandles();
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },

    /** Background polls that have not settled yet. They never reject. */
    inFlight(): Promise<unknown>[] {
      return [...backgroundPolls];
    },

    get isRunning(): boolean {
      return running;
    },
  };
}
