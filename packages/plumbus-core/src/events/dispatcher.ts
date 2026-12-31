import { and, eq, inArray, lt, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { FRAMEWORK_SCHEMA, resolveFrameworkSchema } from '../data/schema-generator.js';
import { claimUnpublishedOutbox, publishOutboxToSpine } from '../durable/index.js';
import { PlumbusError } from '../errors/plumbus-error.js';
import { validatedTraceparent } from '../observability/index.js';
import type { PlumbusMetrics } from '../observability/metrics.js';
import { withDataPlane } from '../tenancy/data-plane-resolver.js';
import type { DataPlaneResolver } from '../tenancy/types.js';
import type { AuditService } from '../types/audit.js';
import type { LoggerService } from '../types/context.js';
import { ErrorCode } from '../types/enums.js';
import type { EventEnvelope } from '../types/event.js';
import { deadLetterTable, outboxTable } from './outbox.js';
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
   * `pollIntervalMs`. On the per-tenant path only the planes that filled a batch are visited
   * again at once; every due plane is still visited each `pollIntervalMs`.
   */
  drainWhileFull?: boolean;
  /**
   * Minimum interval in ms between `plumbus_outbox_pending` gauge count queries of one plane
   * (default: min(10_000, max(1_000, floor(claimTimeoutMs / 4)))).
   */
  pendingCountIntervalMs?: number;
  /** Optional abort signal to halt publishing cleanly during shutdown. */
  signal?: AbortSignal;
  /** Receives audit write and poll failures (default: console) */
  logger?: LoggerService;
  /**
   * When set with `listTenantRefs`, each poll visits those tenants one at a time: it takes
   * the tenant's plane (a lease when the resolver supports one), drains `event_outbox` (and
   * `dispatch_outbox` when `spineDb` is set) on it, and gives it back before taking the next
   * one, so a poll holds at most one plane. A tenant that cannot be resolved is logged and
   * skipped; the others are still pumped. The pool `db` is not polled in this mode — it is
   * the spine / control plane, not a tenant outbox.
   */
  resolver?: DataPlaneResolver;
  /**
   * Back off tenant planes that had nothing to dispatch: after an idle visit a plane is
   * skipped for twice as long as the time before (starting from `pollIntervalMs`), up to
   * this many milliseconds, and visited every poll again as soon as a visit finds work (or
   * `wake(tenantRef)` is called). Default `0`: every plane is visited every poll. An event
   * written to an idle plane waits at most this long before it is dispatched. Only the
   * per-tenant path backs off; the single-database pump polls every interval.
   */
  idlePlaneBackoffMaxMs?: number;
  /**
   * How long to cache the result of `listTenantRefs()` between per-tenant polls, in
   * milliseconds. Defaults to `Math.min(idlePlaneBackoffMaxMs, 10_000)` when
   * `idlePlaneBackoffMaxMs > 0` (avoiding a spine query every second while all tenants are
   * backed off), and `0` otherwise. `wake()` clears the cache immediately.
   */
  tenantListCacheMs?: number;
  /** Tenant references to pump this cycle. Required for the per-tenant path. */
  listTenantRefs?: () => Iterable<string> | Promise<Iterable<string>>;
  /**
   * Spine database for Protocol A `dispatch_outbox` publication. Omitted,
   * the dispatcher only drains `event_outbox` (historical behavior).
   */
  spineDb?: PostgresJsDatabase;
  /**
   * The schema every plane's durable `dispatch_outbox` lives in — the same one the flow
   * engine writes it under (`spineDispatch.coreSchema`, else `PLUMBUS_FRAMEWORK_SCHEMA`,
   * else the framework default). Defaults the same way, so a host that configures nothing
   * reads where it wrote. This is deliberately *not* the plane handle's `coreSchema`: that
   * names the tenant's own entity tables, which a host may keep in `public` while the
   * durable tables sit in the framework schema — reading `dispatch_outbox` from the
   * handle's schema answered `relation "dispatch_outbox" does not exist` for every tenant
   * on every poll.
   */
  frameworkSchema?: string;
  /**
   * Whether this dispatcher publishes a plane's `event_outbox` rows (core 0.9.0-beta.15).
   * Default `true`. `false`, or a function answering `false` for a plane, leaves that plane's
   * `event_outbox` to a host that relays it itself; `dispatch_outbox` (flow dispatch hints) is
   * still pumped. The function gets the tenant reference, or `undefined` for the pool's own
   * database (the single-database pump).
   */
  pumpEventOutbox?: boolean | ((tenantRef: string | undefined) => boolean);
}

interface PumpTarget {
  db: PostgresJsDatabase;
  tenantRef: string;
  /** What the plane is listed as: the key of what the dispatcher keeps about it. */
  planeKey: string;
  /** Whether to pump the plane's `event_outbox` (see `DispatcherConfig.pumpEventOutbox`). */
  events: boolean;
}

/** What one visit to a plane found: rows dispatched or published, and rows still waiting. */
interface PumpResult {
  dispatched: number;
  /** Rows seen in `pending` / `retry` (dispatched or not) plus rows published to the spine. */
  activity: number;
  /** A full batch was dispatched and more may wait (see `DispatcherConfig.drainWhileFull`). */
  more: boolean;
}

/** When an idle plane is due again. */
interface IdleState {
  /** Consecutive idle visits. */
  idleVisits: number;
  nextVisitAt: number;
}

interface OutboxRow {
  id: string;
  eventType: string;
  version: string;
  payload: unknown;
  actor: string;
  tenantId: string | null;
  traceparent: string | null;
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
    traceparent: (raw.traceparent ?? null) as string | null,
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
 *
 * With `resolver` + `listTenantRefs` this is the same pump, pointed at each
 * tenant database in turn. `dispatch_outbox` is drained on the same cycle
 * when `spineDb` is set — not a second bus.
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
    resolver,
    listTenantRefs,
    spineDb,
    idlePlaneBackoffMaxMs = 0,
    tenantListCacheMs,
  } = config;
  if (!Number.isSafeInteger(idlePlaneBackoffMaxMs) || idlePlaneBackoffMaxMs < 0) {
    throw new PlumbusError(
      ErrorCode.Validation,
      `idlePlaneBackoffMaxMs must be a whole number of milliseconds, 0 or more (received ${String(idlePlaneBackoffMaxMs)})`,
    );
  }
  const effectiveTenantListCacheMs =
    tenantListCacheMs ?? (idlePlaneBackoffMaxMs > 0 ? Math.min(idlePlaneBackoffMaxMs, 10_000) : 0);
  if (!Number.isSafeInteger(effectiveTenantListCacheMs) || effectiveTenantListCacheMs < 0) {
    throw new PlumbusError(
      ErrorCode.Validation,
      `tenantListCacheMs must be a whole number of milliseconds, 0 or more (received ${String(effectiveTenantListCacheMs)})`,
    );
  }
  // An in-memory queue starts every handler as soon as its event is published. Handing it a whole
  // batch would run up to 200 handlers at once, and one that needs a second connection while its
  // transaction is open waits forever once they hold the whole pool. Its rows are claimed, published
  // and finalized one at a time, as in 0.9.0-beta.35; those database round trips pace the handlers.
  // A queue without `publishMany` may be one of these too.
  const batched = queue.publishMany !== undefined && queue.durable !== false;
  /** Idle tenant planes and when each is due again; absent means due now. */
  const idlePlanes = new Map<string, IdleState>();
  let cachedTenantRefs: string[] | undefined;
  let tenantRefsFetchedAt = Number.NEGATIVE_INFINITY;
  const staleReclaimIntervalMs = Math.max(1000, Math.floor(claimTimeoutMs / 4));
  const pendingCountIntervalMs =
    config.pendingCountIntervalMs ?? Math.min(10_000, Math.max(1000, staleReclaimIntervalMs));
  /**
   * Per plane, keyed by tenant reference (a lease may hand out a new handle on each visit): the
   * last stale-claim sweep, the last `outboxPending` count and what it found.
   */
  const lastStaleReclaimAt = new Map<string, number>();
  const lastPendingCountAt = new Map<string, number>();
  const pendingByPlane = new Map<string, number>();
  /** Planes that filled their batch in the last poll; visited again at once. */
  let planesWithMore = new Set<string>();
  let lastFullCycleAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setInterval> | null = null;
  let drainImmediate: ReturnType<typeof setImmediate> | null = null;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let stopRequested = false;
  let polling = false;
  const backgroundPolls = new Set<Promise<unknown>>();

  function isAborted(): boolean {
    return Boolean(signal?.aborted || stopRequested);
  }

  /** Compute exponential backoff delay: min(base * 2^attempt, max) */
  function computeBackoff(attempt: number): number {
    return Math.min(backoffBaseMs * 2 ** attempt, backoffMaxMs);
  }

  /** Logger messages are sentence case; the console fallback keeps the `[plumbus]` prefix. */
  function logError(message: string, details: Record<string, unknown>): void {
    if (logger) logger.error(message, details);
    else console.error(`[plumbus] ${message.charAt(0).toLowerCase()}${message.slice(1)}`, details);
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

  // Where `dispatch_outbox` is, on every plane: the engine's own resolution, mirrored.
  const durableSchema = config.frameworkSchema ?? resolveFrameworkSchema() ?? FRAMEWORK_SCHEMA;

  function isDue(tenantRef: string, at: number): boolean {
    const idle = idlePlanes.get(tenantRef);
    return idle === undefined || at >= idle.nextVisitAt;
  }

  function recordVisit(tenantRef: string, result: PumpResult, at: number): void {
    if (idlePlaneBackoffMaxMs === 0 || result.activity > 0) {
      idlePlanes.delete(tenantRef);
      return;
    }
    const idleVisits = (idlePlanes.get(tenantRef)?.idleVisits ?? 0) + 1;
    const skipFor = Math.min(pollIntervalMs * 2 ** (idleVisits - 1), idlePlaneBackoffMaxMs);
    idlePlanes.set(tenantRef, { idleVisits, nextVisitAt: at + skipFor });
  }

  /** Whether a plane's `event_outbox` is this dispatcher's to pump. */
  function pumpsEvents(tenantRef: string | undefined): boolean {
    const choice = config.pumpEventOutbox ?? true;
    return typeof choice === 'function' ? choice(tenantRef) : choice;
  }

  /** Record a plane's waiting events; the gauge is the total over the planes counted so far. */
  function setPending(planeKey: string, count: number): void {
    if (!metrics) return;
    pendingByPlane.set(planeKey, count);
    let total = 0;
    for (const value of pendingByPlane.values()) total += value;
    metrics.outboxPending.set(total);
  }

  /** Drop what is kept about tenant planes that are no longer listed. */
  function forgetUnlistedPlanes(refs: readonly string[]): void {
    const listed = new Set(refs);
    for (const state of [idlePlanes, lastStaleReclaimAt, lastPendingCountAt, pendingByPlane]) {
      for (const tenantRef of state.keys()) {
        if (!listed.has(tenantRef)) state.delete(tenantRef);
      }
    }
  }

  /** Drain one plane: `event_outbox`, then `dispatch_outbox` when a spine is configured. */
  async function pumpPlane(target: PumpTarget): Promise<PumpResult> {
    const events = target.events
      ? await pollEventOutbox(target.db, target.planeKey)
      : { dispatched: 0, seen: 0, more: false };
    const published = await pumpDispatchOutbox(target);
    return {
      dispatched: events.dispatched + published,
      activity: events.seen + published,
      more: events.more,
    };
  }

  /**
   * The per-tenant pump: list the tenants, then for each due one (or for each of `only`) hold
   * its plane only while draining it. A tenant that fails to resolve or to drain is logged and
   * skipped.
   */
  async function pollTenantPlanes(
    planeResolver: DataPlaneResolver,
    list: NonNullable<DispatcherConfig['listTenantRefs']>,
    only: ReadonlySet<string> | undefined,
  ): Promise<number> {
    const cycleStart = Date.now();
    let refs: string[];
    const cacheFresh =
      effectiveTenantListCacheMs > 0 &&
      cachedTenantRefs !== undefined &&
      cycleStart - tenantRefsFetchedAt < effectiveTenantListCacheMs;
    if (only) {
      refs = [...only];
    } else if (cacheFresh && cachedTenantRefs !== undefined) {
      refs = cachedTenantRefs;
    } else {
      try {
        refs = [...(await list())];
      } catch (err) {
        logError('Outbox poll could not list its tenant planes', {
          error: err instanceof Error ? err.message : String(err),
        });
        return 0;
      }
      if (effectiveTenantListCacheMs > 0) {
        cachedTenantRefs = refs;
        tenantRefsFetchedAt = cycleStart;
      }
      forgetUnlistedPlanes(refs);
    }
    let dispatched = 0;
    for (const tenantRef of refs) {
      if (isAborted()) break;
      const at = Date.now();
      if (!isDue(tenantRef, at)) continue;
      const events = pumpsEvents(tenantRef);
      // Nothing of this plane's is ours to pump: do not even take it.
      if (!events && !spineDb) continue;
      // One plane's failure must neither stop the others nor escape the timer: an
      // unhandled rejection here would take the worker process down.
      try {
        const result = await withDataPlane(
          planeResolver,
          tenantRef,
          (handle) =>
            pumpPlane({
              db: handle.db,
              tenantRef: handle.tenantRef,
              planeKey: tenantRef,
              events,
            }),
          { purpose: 'background' },
        );
        dispatched += result.dispatched;
        if (result.more) planesWithMore.add(tenantRef);
        recordVisit(tenantRef, result, at);
      } catch (err) {
        logError('Outbox poll failed for one plane', {
          tenantRef,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return dispatched;
  }

  async function claimBatch(
    targetDb: PostgresJsDatabase,
    now: Date,
  ): Promise<{ claimedRows: OutboxRow[]; pendingCount: number; usedExecute: boolean }> {
    // Fast path for real Postgres / Drizzle `db.execute`: single atomic CTE with
    // `FOR UPDATE SKIP LOCKED` across both pending and due retry indexes.
    if (typeof targetDb.execute === 'function') {
      const nowIso = now.toISOString();
      const rawResult = await targetDb.execute<Record<string, unknown>>(sql`
        WITH pending_ids AS (
          SELECT id FROM ${outboxTable}
          WHERE status = 'pending'
          ORDER BY occurred_at ASC
          LIMIT ${batchSize}
          FOR UPDATE SKIP LOCKED
        ),
        retry_ids AS (
          SELECT id FROM ${outboxTable}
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
        UPDATE ${outboxTable} AS o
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
          o.traceparent,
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
    const { candidates, pendingCount } = await selectDueRows(targetDb, now);
    return {
      claimedRows: await claimRows(targetDb, candidates, now),
      pendingCount,
      usedExecute: false,
    };
  }

  /** Pending rows in order, then the rows whose retry is due. `pendingCount` has every retry. */
  async function selectDueRows(
    targetDb: PostgresJsDatabase,
    now: Date,
  ): Promise<{ candidates: OutboxRow[]; pendingCount: number }> {
    const rows = await targetDb
      .select()
      .from(outboxTable)
      .where(eq(outboxTable.status, 'pending'))
      .limit(batchSize)
      .orderBy(outboxTable.occurredAt);

    // Also retry failed rows that have waited long enough (ordered by last attempt
    // timestamp so oldest-backoff rows are checked first instead of starving newer retries)
    const failedRows = await targetDb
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

  /** Mark `candidates` as being processed by this dispatcher; returns the ones it got. */
  async function claimRows(
    targetDb: PostgresJsDatabase,
    candidates: OutboxRow[],
    now: Date,
  ): Promise<OutboxRow[]> {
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

    const claimed = await targetDb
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

  /** Count the plane's waiting events for the gauge, at most every `pendingCountIntervalMs`. */
  async function refreshPendingGauge(
    targetDb: PostgresJsDatabase,
    planeKey: string,
    nowMs: number,
  ): Promise<boolean> {
    const lastCountAt = lastPendingCountAt.get(planeKey) ?? Number.NEGATIVE_INFINITY;
    if (!metrics || nowMs - lastCountAt < pendingCountIntervalMs) return false;
    if (typeof targetDb.execute !== 'function') return false;
    try {
      const countResult = await targetDb.execute<Record<string, unknown>>(sql`
        SELECT COUNT(*)::int AS count
        FROM ${outboxTable}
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
          setPending(planeKey, parsed);
          lastPendingCountAt.set(planeKey, nowMs);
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

  /** Whether events still wait on the plane, among them retries that are not due yet. */
  async function hasWaitingEvents(targetDb: PostgresJsDatabase): Promise<boolean> {
    const rows = extractExecuteRows(
      await targetDb.execute<Record<string, unknown>>(
        sql`SELECT 1 AS waiting FROM ${outboxTable} WHERE status IN ('pending', 'retry') LIMIT 1`,
      ),
    );
    return (rows?.length ?? 0) > 0;
  }

  async function pollEventOutbox(
    targetDb: PostgresJsDatabase,
    planeKey: string,
  ): Promise<{ dispatched: number; seen: number; more: boolean }> {
    const now = new Date();
    const nowMs = now.getTime();

    // Release claims whose dispatcher stopped before publishing (throttled so
    // hot backlogs don't run a table scan on every single batch).
    const lastReclaimAt = lastStaleReclaimAt.get(planeKey) ?? Number.NEGATIVE_INFINITY;
    if (nowMs - lastReclaimAt >= staleReclaimIntervalMs) {
      await targetDb
        .update(outboxTable)
        .set({ status: 'pending' })
        .where(
          and(
            eq(outboxTable.status, 'processing'),
            lt(outboxTable.dispatchedAt, new Date(nowMs - claimTimeoutMs)),
          ),
        );
      lastStaleReclaimAt.set(planeKey, nowMs);
    }

    const gaugeRefreshed = await refreshPendingGauge(targetDb, planeKey, nowMs);
    if (!batched) {
      const { candidates, pendingCount } = await selectDueRows(targetDb, now);
      if (metrics && !gaugeRefreshed) {
        setPending(planeKey, pendingCount);
        lastPendingCountAt.set(planeKey, nowMs);
      }
      let dispatched = 0;
      let hadError = false;
      for (const candidate of candidates) {
        if (isAborted()) break;
        const rowTimestamp = new Date();
        const claimed = await claimRows(targetDb, [candidate], rowTimestamp);
        if (claimed.length === 0) continue;
        const result = await dispatchClaimedRows(targetDb, claimed, rowTimestamp);
        dispatched += result.dispatchedCount;
        hadError ||= result.hadFinalizationError;
      }
      const more = drainWhileFull && !hadError && dispatched > 0 && candidates.length >= batchSize;
      return { dispatched, seen: pendingCount, more };
    }

    const claimTimestamp = new Date();
    const { claimedRows, pendingCount, usedExecute } = await claimBatch(targetDb, claimTimestamp);
    if (metrics && !gaugeRefreshed) {
      if (!usedExecute) {
        setPending(planeKey, pendingCount);
        lastPendingCountAt.set(planeKey, nowMs);
      } else if (!lastPendingCountAt.has(planeKey)) {
        setPending(planeKey, claimedRows.length);
      }
    }
    if (claimedRows.length === 0) {
      // A retry waiting for its backoff keeps the plane from counting as idle (see
      // `idlePlaneBackoffMaxMs`); nothing else needs to know.
      const waiting =
        usedExecute &&
        resolver !== undefined &&
        idlePlaneBackoffMaxMs > 0 &&
        (await hasWaitingEvents(targetDb));
      return { dispatched: 0, seen: waiting ? 1 : pendingCount, more: false };
    }

    const { dispatchedCount, hadFinalizationError } = await dispatchClaimedRows(
      targetDb,
      claimedRows,
      claimTimestamp,
    );
    // Only drain immediately on durable queues when at least one row dispatched
    // without finalization errors and the batch was full, preventing hot-loops
    // during outages.
    const more =
      drainWhileFull &&
      !hadFinalizationError &&
      dispatchedCount > 0 &&
      claimedRows.length >= batchSize;
    return { dispatched: dispatchedCount, seen: Math.max(pendingCount, claimedRows.length), more };
  }

  /** Audit, publish and finalize rows this dispatcher has claimed. */
  async function dispatchClaimedRows(
    targetDb: PostgresJsDatabase,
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
        traceparent: validatedTraceparent(row.traceparent),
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
          logError('Outbox batch publish failed', details);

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
              targetDb,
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
              logError('Outbox dispatched status update failed', details);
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
                  traceparent: validatedTraceparent(row.traceparent),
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
              typeof targetDb.transaction === 'function'
                ? await targetDb.transaction(async (tx) => runDeadLetter(tx))
                : await runDeadLetter(targetDb);

            for (const { row } of committedDlq) {
              confirmedDeadLetterIds.add(row.id);
            }
          } catch (err) {
            hadFinalizationError = true;
            const details = {
              count: toDeadLetter.length,
              error: err instanceof Error ? err.message : String(err),
            };
            logError('Outbox dead-letter update failed', details);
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
                targetDb,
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
              logError('Outbox retry status update failed', details);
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
            targetDb,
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
          logError('Outbox unattempted release failed', details);
        }
      }
    } finally {
      if (audit && terminalAuditEntries.length > 0) {
        await recordPipelineAuditBatch(audit, logger, terminalAuditEntries);
      }
    }

    return { dispatchedCount, hadFinalizationError };
  }

  async function pumpDispatchOutbox(target: PumpTarget): Promise<number> {
    if (!spineDb) return 0;
    // Rows are locked while they are published (SKIP LOCKED), so concurrent pumps split them;
    // the guarded spine upsert keeps any hint a worker already leased.
    let published = 0;
    await claimUnpublishedOutbox(
      target.db,
      async (tx, row) => {
        const dispatchId = row.spineRowId ?? `disp:${row.executionId}:${row.expectedRevision}`;
        try {
          await publishOutboxToSpine(
            tx,
            spineDb,
            row,
            dispatchId,
            new Date().toISOString(),
            durableSchema,
          );
          published += 1;
        } catch (err) {
          logError('dispatch_outbox pump failed', {
            tenantRef: target.tenantRef,
            outboxId: row.outboxId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      },
      { schemaName: durableSchema },
    );
    return published;
  }

  /**
   * One cycle. `drain`: only revisit the planes that filled their batch, unless a whole
   * `pollIntervalMs` has passed since every due plane was last visited.
   */
  async function runCycle(drain: boolean): Promise<number> {
    if (polling) return 0;
    polling = true;

    try {
      const cycleStart = Date.now();
      const only =
        drain && cycleStart - lastFullCycleAt < pollIntervalMs ? planesWithMore : undefined;
      if (!only) lastFullCycleAt = cycleStart;
      planesWithMore = new Set();
      if (resolver && listTenantRefs) {
        return await pollTenantPlanes(resolver, listTenantRefs, only);
      }
      const events = pumpsEvents(undefined);
      if (!events && !spineDb) return 0;
      try {
        const result = await pumpPlane({
          db,
          tenantRef: 'default',
          planeKey: 'default',
          events,
        });
        if (result.more) planesWithMore.add('default');
        return result.dispatched;
      } catch (err) {
        logError('Outbox poll failed for one plane', {
          tenantRef: 'default',
          error: err instanceof Error ? err.message : String(err),
        });
        return 0;
      }
    } finally {
      polling = false;
    }
  }

  /**
   * Timer-driven poll; drains immediately while full, yielding to keep timers responsive.
   * `drain`: this is a follow-up for the planes that filled their batch.
   */
  function tick(drain = false, consecutiveDrains = 0): void {
    // A cycle already running covers this tick (and schedules its own drain).
    if (!running || polling) return;
    const background = runCycle(drain)
      .then(() => {
        if (!running || planesWithMore.size === 0) return;
        if (drainImmediate !== null || drainTimer !== null) return;
        if (consecutiveDrains + 1 >= MAX_CONSECUTIVE_IMMEDIATE_DRAINS) {
          // Yield to timers phase periodically so large backlogs never starve timers.
          drainTimer = setTimeout(() => {
            drainTimer = null;
            tick(true);
          }, 0);
        } else {
          drainImmediate = setImmediate(() => {
            drainImmediate = null;
            tick(true, consecutiveDrains + 1);
          });
        }
      })
      .catch((err) => {
        const details = { error: err instanceof Error ? err.message : String(err) };
        logError('Outbox poll failed', details);
      })
      .finally(() => {
        backgroundPolls.delete(background);
      });
    backgroundPolls.add(background);
  }

  return {
    /** Run a single poll cycle (useful for testing) */
    poll: (): Promise<number> => runCycle(false),

    /**
     * Visit `tenantRef`'s plane (every plane when omitted) on the next poll even if it is
     * backing off as idle. A host that knows it just wrote to a plane's outbox can call it.
     */
    wake(tenantRef?: string): void {
      if (tenantRef === undefined) {
        idlePlanes.clear();
        cachedTenantRefs = undefined;
      } else {
        idlePlanes.delete(tenantRef);
        if (cachedTenantRefs !== undefined && !cachedTenantRefs.includes(tenantRef)) {
          cachedTenantRefs = undefined;
        }
      }
    },

    /** Start the background polling loop */
    start(): void {
      if (running) return;
      running = true;
      stopRequested = false;
      timer = setInterval(() => tick(), pollIntervalMs);
      tick();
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
