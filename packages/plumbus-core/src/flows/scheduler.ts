import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, lt, lte, min, notInArray, or, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { DataValidationError } from '../errors/index.js';
import { acquireDataPlane } from '../tenancy/data-plane-resolver.js';
import type { DataPlaneResolver } from '../tenancy/types.js';
import type { LoggerService } from '../types/context.js';
import { type FlowDefinition, type FlowSchedule, ScheduleCatchUpPolicy } from '../types/flow.js';
import type { AuthContext } from '../types/security.js';
import { computeNextRun, scheduleEnd, validateSchedule } from './cron.js';
import { databaseTime } from './database-clock.js';
import type { createFlowEngine, PendingFlowExecution } from './engine.js';
import type { FlowRegistry } from './registry.js';
import { flowExecutionsTable, flowSchedulesTable, flowScheduleTicksTable } from './schema.js';

export { computeNextRun } from './cron.js';

/** Runs a `catch-up` schedule starts per poll when `maxCatchUp` is not set. */
export const DEFAULT_SCHEDULE_CATCH_UP_MAX = 3;
/** Schedules a poll batch advances at most (about; the last batch is finished). */
const SCHEDULES_PER_POLL = 50;
/** Most consecutive batches one poll drains on a plane before it yields. */
const MAX_POLL_BATCHES = 200;
/** Most `engine.wake()` calls running at once after a batch committed. */
const WAKE_CONCURRENCY = 16;
/** Most schedule rows one INSERT statement writes. */
const SCHEDULE_INSERT_BATCH_SIZE = 1_000;
/** Most missed ticks recorded as superseded when a deployment changes a backlogged schedule. */
const MAX_SUPERSEDED_TICKS = 1_000;
/** Most ticks one statement carries, well below PostgreSQL's 65,535 bind parameters. */
const TICK_INSERT_CHUNK_SIZE = 1_000;
const ACTIVE_EXECUTION_STATUSES = ['created', 'running', 'waiting'] as const;

export interface MissedSchedulePlan {
  /** How many executions the due schedule starts now (one per entry of `slots`). */
  starts: number;
  /** The scheduled times the starts stand for, oldest first; each becomes one durable tick. */
  slots: Date[];
  /**
   * Where `nextRunAt` is parked: after `now`, except with `preserveBacklog`, where it is the
   * next missed slot. `null` when the schedule is finished (`until`).
   */
  nextRunAt: Date | null;
}

/**
 * Decide which missed slots of a due schedule to start and where to park `nextRunAt`.
 * `nextRunAt` is the stored `flow_schedules.next_run_at` (the first missed slot).
 *
 * `skip` (default) and `run-once` start one execution for the overdue work; `catch-up` starts
 * one per missed slot, at most `maxCatchUp`. Slots are stepped from `nextRunAt`; when the
 * missed window is longer than that, the next run jumps straight to the first occurrence
 * after `now` and the slots in between are dropped, unless `preserveBacklog` leaves the next
 * one due for the following poll. Slots after `until` never start.
 */
export function planMissedSchedule(input: {
  cron: string;
  nextRunAt: Date;
  now: Date;
  policy?: string;
  maxCatchUp?: number;
  preserveBacklog?: boolean;
  until?: Date;
  timezone?: string;
}): MissedSchedulePlan {
  const { cron, now, timezone, until } = input;
  const ended = (slot: Date) => until !== undefined && slot.getTime() > until.getTime();
  const catchUp = input.policy === ScheduleCatchUpPolicy.CatchUp;
  const take = catchUp
    ? Math.max(1, Math.floor(input.maxCatchUp ?? DEFAULT_SCHEDULE_CATCH_UP_MAX))
    : 1;
  const slots: Date[] = [];
  let cursor = input.nextRunAt;
  while (slots.length < take && cursor.getTime() <= now.getTime() && !ended(cursor)) {
    slots.push(cursor);
    cursor = computeNextRun(cron, cursor, timezone);
  }
  const keepCursor =
    cursor.getTime() > now.getTime() || (catchUp && input.preserveBacklog === true);
  const next = keepCursor ? cursor : computeNextRun(cron, now, timezone);
  return { starts: slots.length, slots, nextRunAt: ended(next) ? null : next };
}
export interface SchedulerConfig {
  db: PostgresJsDatabase;
  registry: FlowRegistry;
  engine: ReturnType<typeof createFlowEngine>;
  /** Optional logger for error reporting (default: console). */
  logger?: LoggerService;
  /** Poll interval in milliseconds (default: 60000 = 1 min) */
  pollIntervalMs?: number;
  /**
  /**
   * When set with `listTenantRefs`, sync, reconciliation and polling run against each tenant's
   * `flow_schedules` (not the pool `db`) for flows scheduled on `tenants`. Started flows carry
   * that tenant on auth. Flows scheduled on `spine` keep their row on the pool `db`.
   */
  resolver?: DataPlaneResolver;
  listTenantRefs?: () => Iterable<string> | Promise<Iterable<string>>;
  /**
   * Most runs a `catchUpPolicy: 'catch-up'` schedule starts per poll. Default 3. With
   * `preserveBacklog` the rest follows on later polls; without it the rest is dropped.
   */
  maxCatchUp?: number;
  /**
   * Where executions (and their ticks) of TENANT-plane schedules are created: `'schedule-plane'`
   * (the engine places tenant flows on their plane, which needs its spine dispatch) or `'pool'`
   * (schedule planes only; flows keep the pool plane, so the tick and the execution commit
   * together on the pool, where the engine claims them). Default: `'schedule-plane'` when the
   * engine has spine dispatch, `'pool'` otherwise. Polling refuses `'schedule-plane'` with an
   * engine without spine dispatch (it would create executions no engine claims); reconciliation
   * accepts it, so `plumbus flow schedule sync` can name the worker's planes with a plain engine.
   */
  tenantExecutions?: 'schedule-plane' | 'pool';
  /**
   * Opt-in (0.8.6+): `reconcileSchedules({ apply: true })` throws instead of
   * removing a schedule that `allowRemove` does not cover. When omitted,
   * `PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL=true` enables it. Off by default:
   * unapproved removals still apply and log a warning.
   */
  requireRemovalApproval?: boolean;
}

export interface ReconcileSchedulesOptions {
  /** Write the previewed changes. Requires `expectedRevision`. */
  apply?: boolean;
  /** Revision returned by the preview; a different current revision rejects the apply. */
  expectedRevision?: string;
  /**
   * Flow names whose stored schedules an apply may mark removed, or `true` for any.
   * Unapproved removals log a warning, or throw with the scheduler's
   * `requireRemovalApproval`. Guards against an incomplete registry (a flow module
   * that failed to load, a renamed export).
   */
  allowRemove?: readonly string[] | true;
}
const allowRemoveSchema = z.union([z.literal(true), z.array(z.string())]).optional();

/** Changes a reconciliation reports; `tenantRef` names the tenant plane a change belongs to. */
export interface ScheduleChange {
  flowName: string;
  action: 'create' | 'update' | 'remove';
  previous?: unknown;
  next?: unknown;
  tenantRef?: string;
}

export interface ScheduleReconciliation {
  revision: string;
  changes: ScheduleChange[];
  applied: boolean;
}

interface ResolvedScheduleDefinition {
  readonly cron: string;
  readonly timezone: string;
  readonly overlap: 'allow' | 'skip';
  readonly firstRun: 'immediate' | 'next';
}

interface CachedScheduleEntry<T> {
  readonly tzEnv: string | undefined;
  readonly value: T;
}

const scheduleDefinitionCache = new WeakMap<
  FlowDefinition,
  CachedScheduleEntry<ResolvedScheduleDefinition>
>();
const definitionHashCache = new WeakMap<FlowDefinition, CachedScheduleEntry<string>>();

interface SchedulePlane {
  db: PostgresJsDatabase;
  tenantRef?: string;
}

type ScheduleTick = typeof flowScheduleTicksTable.$inferInsert;
type ScheduleRow = typeof flowSchedulesTable.$inferSelect;

/** A due schedule of this build and what the poll starts for it. */
interface PlannedSchedule {
  row: ScheduleRow;
  flow: FlowDefinition;
  plan: MissedSchedulePlan;
}

/** Removed flow names `allowRemove` does not cover. */
function unapprovedNames(
  removed: readonly string[],
  allowRemove: ReconcileSchedulesOptions['allowRemove'],
): string[] {
  if (allowRemove === true) return [];
  const allowed = new Set(allowRemove ?? []);
  return removed.filter((name) => !allowed.has(name));
}

function removalRefusal(flowNames: string[], revision: string, tenantRef?: string) {
  return new DataValidationError(
    `Schedule reconciliation would remove ${flowNames.join(', ')}; the registry has no scheduled flow with that name. Allow the removal explicitly (allowRemove / --allow-remove) or fix the registry`,
    { flowNames, revision, ...(tenantRef === undefined ? {} : { tenantRef }) },
  );
}

function isFlowCacheable(flow: FlowDefinition): boolean {
  return (
    Object.isFrozen(flow) &&
    flow.schedule !== undefined &&
    Object.isFrozen(flow.schedule) &&
    Object.isFrozen(flow.steps)
  );
}

function scheduleDefinition(flow: FlowDefinition): ResolvedScheduleDefinition {
  const schedule = flow.schedule;
  if (!schedule) throw new DataValidationError('Flow has no schedule', { flowName: flow.name });
  const cacheable = isFlowCacheable(flow);
  const tzEnv = schedule.timezone === undefined ? process.env.TZ : undefined;
  if (cacheable) {
    const cached = scheduleDefinitionCache.get(flow);
    if (cached && cached.tzEnv === tzEnv) return cached.value;
  }
  validateSchedule(schedule, flow.name);
  const resolved: ResolvedScheduleDefinition = Object.freeze({
    cron: schedule.cron,
    timezone: schedule.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    overlap: schedule.overlap ?? 'allow',
    firstRun: schedule.firstRun ?? 'immediate',
  });
  if (cacheable) {
    scheduleDefinitionCache.set(flow, { tzEnv, value: resolved });
  }
  return resolved;
}
function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
/** The newer schedule options, present only when set. */
function scheduleOptions(flow: FlowDefinition) {
  const schedule = flow.schedule;
  const until = schedule ? scheduleEnd(schedule) : undefined;
  return {
    ...(schedule?.catchUpPolicy ? { catchUpPolicy: schedule.catchUpPolicy } : {}),
    ...(schedule?.preserveBacklog ? { preserveBacklog: true } : {}),
    ...(until ? { until: until.toISOString() } : {}),
    ...(schedule?.plane ? { plane: schedule.plane } : {}),
  };
}

/**
 * The persisted schedule fingerprint (`flow_schedules.definition_hash`). The newer options take
 * part only when set, so a schedule that does not use them keeps the fingerprint earlier
 * releases stored for it.
 */
export function scheduleFingerprint(flow: FlowDefinition): string {
  const schedule = flow.schedule;
  const cacheable = isFlowCacheable(flow);
  const tzEnv = schedule?.timezone === undefined ? process.env.TZ : undefined;
  if (cacheable) {
    const cached = definitionHashCache.get(flow);
    if (cached && cached.tzEnv === tzEnv) return cached.value;
  }
  const digest = hash({
    name: flow.name,
    schedule: { ...scheduleDefinition(flow), ...scheduleOptions(flow) },
    steps: flow.steps,
  });
  if (cacheable) {
    definitionHashCache.set(flow, { tzEnv, value: digest });
  }
  return digest;
}

export interface ScheduleUpdateEntry {
  readonly id: string;
  readonly updateLastRun: boolean;
  readonly nextRunAt: Date | null;
}

/** @internal Build exact `(schedule_id, scheduled_for)` VALUES join SQL to check existing ticks without range scans. */
export function buildExistingTicksQuerySql(
  pairs: readonly { readonly scheduleId: string; readonly scheduledFor: Date }[],
) {
  const valueRows = pairs.map(
    (p) => sql`(${p.scheduleId}::uuid, ${p.scheduledFor.toISOString()}::timestamptz)`,
  );
  return sql`SELECT t."schedule_id" AS "scheduleId", t."scheduled_for" AS "scheduledFor" FROM ${flowScheduleTicksTable} AS t JOIN (VALUES ${sql.join(valueRows, sql`, `)}) AS v(schedule_id, scheduled_for) ON t."schedule_id" = v.schedule_id AND t."scheduled_for" = v.scheduled_for`;
}

/** @internal Build the batched `UPDATE flow_schedules ... FROM (VALUES ...)` SQL statement. */
export function buildBulkScheduleUpdateSql(updates: readonly ScheduleUpdateEntry[], now: Date) {
  const nowIso = now.toISOString();
  const valueRows = updates.map(
    (u) =>
      sql`(${u.id}::uuid, ${u.updateLastRun}::boolean, ${u.nextRunAt ? u.nextRunAt.toISOString() : null}::timestamptz)`,
  );
  return sql`UPDATE ${flowSchedulesTable} AS s SET "last_run_at" = CASE WHEN v.update_last_run THEN ${nowIso}::timestamptz ELSE s."last_run_at" END, "next_run_at" = v.next_run_at FROM (VALUES ${sql.join(valueRows, sql`, `)}) AS v(id, update_last_run, next_run_at) WHERE s."id" = v.id`;
}

function toTimestampMs(value: Date | string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

async function insertTicksChunk(
  tx: Pick<PostgresJsDatabase, 'insert'>,
  chunk: readonly (typeof flowScheduleTicksTable.$inferInsert)[],
): Promise<{ id: string }[]> {
  const first = chunk[0];
  if (!first) return [];
  if (chunk.length === 1) {
    return tx
      .insert(flowScheduleTicksTable)
      .values(first)
      .onConflictDoNothing()
      .returning({ id: flowScheduleTicksTable.id });
  }
  const conflictBuilder = tx
    .insert(flowScheduleTicksTable)
    .values([...chunk])
    .onConflictDoNothing();
  if (typeof (conflictBuilder as { returning?: unknown }).returning === 'function') {
    return conflictBuilder.returning({ id: flowScheduleTicksTable.id });
  }
  const inserted: { id: string }[] = [];
  for (const row of chunk) {
    const result = await tx
      .insert(flowScheduleTicksTable)
      .values(row)
      .onConflictDoNothing()
      .returning({ id: flowScheduleTicksTable.id });
    for (const item of result) inserted.push(item);
  }
  return inserted;
}

/** @internal Update scheduled rows in one bulk SQL statement when `tx.execute` is available, or fall back to Drizzle updates. */
export async function updateSchedulesBatch(
  tx: Pick<PostgresJsDatabase, 'update'> & Partial<Pick<PostgresJsDatabase, 'execute'>>,
  updates: readonly ScheduleUpdateEntry[],
  now: Date,
): Promise<void> {
  if (updates.length === 0) return;
  if (updates.length > 1 && typeof tx.execute === 'function') {
    await tx.execute(buildBulkScheduleUpdateSql(updates, now));
    return;
  }
  for (const u of updates) {
    await tx
      .update(flowSchedulesTable)
      .set({
        ...(u.updateLastRun ? { lastRunAt: now } : {}),
        nextRunAt: u.nextRunAt,
      })
      .where(eq(flowSchedulesTable.id, u.id));
  }
}

/** The first tick of a new or changed schedule; `null` when it would be after `until`. */
function firstTick(flow: FlowDefinition, now: Date, immediate: boolean): Date | null {
  const { cron, timezone } = scheduleDefinition(flow);
  const tick = immediate ? now : computeNextRun(cron, now, timezone);
  const until = flow.schedule ? scheduleEnd(flow.schedule) : undefined;
  return until && tick.getTime() > until.getTime() ? null : tick;
}

/** The error and, when a driver wrapped it, the cause underneath — the part that names the table. */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: unknown }).cause;
  return cause instanceof Error ? `${err.message} — ${cause.message}` : err.message;
}

/**
 * Durable flow scheduler. Each poll locks the due `flow_schedules` rows, records one unique tick
 * per started slot, creates the execution through the engine and advances the schedule in one
 * transaction; queue wake-ups happen after commit and database polling recovers a lost one.
 *
 * With `resolver` + `listTenantRefs` every schedule plane (the pool for `spine` flows, each
 * resolved tenant plane for `tenants` flows) is synced, reconciled and polled on its own
 * database. A failing tenant plane is logged and skipped; a failing schedule is rolled back to
 * its savepoint and logged, so it never blocks the other schedules due with it.
 */
export function createFlowScheduler(config: SchedulerConfig) {
  const {
    db,
    registry,
    engine,
    logger = console,
    pollIntervalMs = 60000,
    resolver,
    listTenantRefs,
  } = config;
  const maxCatchUp = config.maxCatchUp ?? DEFAULT_SCHEDULE_CATCH_UP_MAX;
  if (!Number.isInteger(maxCatchUp) || maxCatchUp < 1)
    throw new DataValidationError('maxCatchUp must be a whole number of at least 1', {
      maxCatchUp,
    });
  // A tenant-plane execution is claimable only through the spine hint an engine with spine
  // dispatch publishes; a plain engine claims from its own `db`, so its runs start on the pool.
  const placesTenantExecutions = engine.placesTenantExecutions === true;
  const tenantExecutions =
    config.tenantExecutions ?? (placesTenantExecutions ? 'schedule-plane' : 'pool');
  const requireRemovalApproval =
    config.requireRemovalApproval ??
    process.env.PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL === 'true';
  let timer: ReturnType<typeof setInterval> | undefined;
  let active: Promise<number> | undefined;
  /** Set by `stop()`: a poll ends after its current batch, and later ones do nothing. */
  let stopping = false;
  let lastWarning = -Infinity;

  const systemAuth: AuthContext = {
    userId: 'system-scheduler',
    roles: ['system'],
    scopes: [],
    provider: 'scheduler',
  };

  function warn(flowName: string, reason: string, tenantRef?: string) {
    if (Date.now() - lastWarning < 60000) return;
    lastWarning = Date.now();
    logger.warn('Schedule requires reconciliation', {
      flowName,
      reason,
      ...(tenantRef ? { tenantRef } : {}),
    });
  }

  const multiPlane = Boolean(resolver && listTenantRefs);
  /** Which plane a scheduled flow belongs to; without tenant planes everything is the pool's. */
  function planeOf(flow: FlowDefinition | undefined): 'spine' | 'tenants' {
    if (!multiPlane) return 'spine';
    return flow?.schedule?.plane ?? 'tenants';
  }
  function planeKind(plane: SchedulePlane): 'spine' | 'tenants' {
    return plane.tenantRef === undefined ? 'spine' : 'tenants';
  }
  function desiredOn(plane: SchedulePlane): FlowDefinition[] {
    return registry.getScheduled().filter((flow) => planeOf(flow) === planeKind(plane));
  }
  /** Ticks and executions of a tenant-plane schedule live on the pool under `tenantExecutions: 'pool'`. */
  function ticksOnPool(plane: SchedulePlane): boolean {
    return plane.tenantRef !== undefined && tenantExecutions === 'pool';
  }

  /**
   * Visit the planes to sync, reconcile and poll, one at a time: the pool database when a
   * registered flow is scheduled on the spine, plus every listed tenant plane when the pool
   * has schedule planes. The pool is skipped entirely when nothing is scheduled there, so a
   * tenant-only host never reads it. Each tenant plane is held (leased, when the resolver
   * supports it) only while `visit` runs on it and given back before the next is taken, so
   * the walk never holds more than one plane — a fleet larger than the resolver's cache no
   * longer closes the first planes before they are used. A tenant plane that cannot be
   * resolved is skipped with a warning, unless `strict` (reconciliation must cover every
   * plane or fail).
   */
  async function forEachPlane(
    visit: (plane: SchedulePlane) => Promise<void>,
    strict = false,
  ): Promise<void> {
    if (!resolver || !listTenantRefs) {
      await visit({ db });
      return;
    }
    if (registry.getScheduled().some((flow) => planeOf(flow) === 'spine')) {
      await visit({ db });
    }
    for (const tenantRef of [...(await listTenantRefs())]) {
      await onTenantPlane(tenantRef, visit, strict);
    }
  }

  /** Hold one tenant's plane while `visit` runs on it. */
  async function onTenantPlane(
    tenantRef: string,
    visit: (plane: SchedulePlane) => Promise<void>,
    strict: boolean,
  ): Promise<void> {
    if (!resolver) return;
    let lease: Awaited<ReturnType<typeof acquireDataPlane>>;
    try {
      lease = await acquireDataPlane(resolver, tenantRef, { purpose: 'background' });
    } catch (err: unknown) {
      if (strict) throw err;
      logger.warn('Scheduler skipped a tenant plane it could not resolve', {
        tenantRef,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    try {
      await visit({ db: lease.handle.db, tenantRef: lease.handle.tenantRef });
    } finally {
      lease.release();
    }
  }

  async function syncPlane(plane: SchedulePlane): Promise<number> {
    const scheduled = desiredOn(plane);
    return plane.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('plumbus:schedule-reconciliation'))`,
      );
      const existing = await tx.select().from(flowSchedulesTable);
      const now = await databaseTime(tx);
      if (existing.length > 0) {
        const existingByName = new Map(existing.map((row) => [row.flowName, row]));
        for (const flow of scheduled) {
          const row = existingByName.get(flow.name);
          if (!row || row.definitionHash !== scheduleFingerprint(flow) || row.removed) {
            warn(flow.name, 'deployment_sync_required', plane.tenantRef);
          }
        }
        return 0;
      }
      const rowsToInsert = scheduled.map((flow) => {
        const definition = scheduleDefinition(flow);
        return {
          flowName: flow.name,
          ...definition,
          definitionHash: scheduleFingerprint(flow),
          revision: 1,
          nextRunAt: firstTick(flow, now, definition.firstRun === 'immediate'),
        };
      });
      let count = 0;
      for (let i = 0; i < rowsToInsert.length; i += SCHEDULE_INSERT_BATCH_SIZE) {
        const inserted = await tx
          .insert(flowSchedulesTable)
          .values(rowsToInsert.slice(i, i + SCHEDULE_INSERT_BATCH_SIZE))
          .onConflictDoNothing({ target: flowSchedulesTable.flowName })
          .returning({ id: flowSchedulesTable.id });
        count += inserted.length;
      }
      return count;
    });
  }

  /**
   * Seed the initial schedule set. A plane whose table is empty gets every flow scheduled on
   * it; an established plane is never added to or overwritten (that needs reconciliation).
   * A plane whose schedule table is missing or behind must not stop the others, nor boot.
   */
  async function syncSchedules(): Promise<number> {
    let synced = 0;
    await forEachPlane(async (plane) => {
      try {
        synced += await syncPlane(plane);
      } catch (err: unknown) {
        logger.error('Scheduler could not sync schedules on a plane', {
          tenantRef: plane.tenantRef,
          error: describeError(err),
        });
      }
    });
    return synced;
  }

  /** Main's revision-checked reconciliation, on one plane's database. */
  async function reconcilePlane(
    plane: SchedulePlane,
    options: {
      apply: boolean;
      expectedRevision?: string;
      allowRemove?: ReconcileSchedulesOptions['allowRemove'];
    },
  ): Promise<{ revision: string; changes: ScheduleChange[] }> {
    const desired = desiredOn(plane);
    const tenantChange = plane.tenantRef === undefined ? {} : { tenantRef: plane.tenantRef };
    // Superseded ticks of a pool-ticked tenant plane are recorded once its plane commits.
    const supersededOnPool: ScheduleTick[] = [];
    let unapprovedRemovals: string[] = [];
    const result = await plane.db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('plumbus:schedule-reconciliation'))`,
      );
      const stored = await tx.select().from(flowSchedulesTable).for('update');
      const revision = hash(
        stored
          .sort((a, b) => a.flowName.localeCompare(b.flowName))
          .map((row) => [
            row.id,
            row.revision,
            row.definitionHash,
            row.cron,
            row.enabled,
            row.removed,
          ]),
      );
      if (options.apply && options.expectedRevision !== revision)
        throw new DataValidationError('Schedule revision changed; preview reconciliation again', {
          revision,
        });
      const desiredNames = new Set(desired.map((flow) => flow.name));
      const storedByName = new Map(stored.map((row) => [row.flowName, row]));
      const removals = stored.filter((row) => !row.removed && !desiredNames.has(row.flowName));
      const unapproved = unapprovedNames(
        removals.map((row) => row.flowName),
        options.allowRemove,
      );
      if (options.apply && unapproved.length > 0) {
        if (requireRemovalApproval) throw removalRefusal(unapproved, revision, plane.tenantRef);
        unapprovedRemovals = unapproved;
      }
      const changes: ScheduleChange[] = [];
      const now = await databaseTime(tx);
      const additions: (typeof flowSchedulesTable.$inferInsert)[] = [];
      for (const flow of desired) {
        const definition = scheduleDefinition(flow);
        const fingerprint = scheduleFingerprint(flow);
        const row = storedByName.get(flow.name);
        if (row && row.definitionHash === fingerprint && !row.removed) continue;
        changes.push({
          flowName: flow.name,
          action: row ? 'update' : 'create',
          previous: row
            ? {
                cron: row.cron,
                timezone: row.timezone,
                overlap: row.overlap,
                enabled: row.enabled,
                removed: row.removed,
                nextRunAt: row.nextRunAt,
              }
            : undefined,
          next: { ...definition, ...scheduleOptions(flow) },
          ...tenantChange,
        });
        if (!options.apply) continue;
        if (!row) {
          additions.push({
            flowName: flow.name,
            ...definition,
            definitionHash: fingerprint,
            revision: 1,
            nextRunAt: firstTick(flow, now, definition.firstRun === 'immediate'),
          });
        } else {
          const overdue = !!row.nextRunAt && row.nextRunAt <= now;
          // A backlog that must not be lost survives a deployment that keeps the timing.
          const keepsBacklog =
            overdue &&
            !row.removed &&
            flow.schedule?.preserveBacklog === true &&
            row.cron === definition.cron &&
            row.timezone === definition.timezone;
          // Otherwise the explicit deployment change supersedes the overdue ticks, on record.
          if (overdue && !keepsBacklog && row.nextRunAt) {
            const slots = flow.schedule?.preserveBacklog
              ? planMissedSchedule({
                  cron: row.cron,
                  nextRunAt: row.nextRunAt,
                  now,
                  policy: ScheduleCatchUpPolicy.CatchUp,
                  maxCatchUp: MAX_SUPERSEDED_TICKS,
                  timezone: row.timezone ?? undefined,
                }).slots
              : [row.nextRunAt];
            const superseded = slots.map(
              (scheduledFor): ScheduleTick => ({
                scheduleId: row.id,
                scheduledFor,
                revision: row.revision,
                outcome: 'skipped_configuration_change',
              }),
            );
            if (ticksOnPool(plane)) supersededOnPool.push(...superseded);
            else await tx.insert(flowScheduleTicksTable).values(superseded).onConflictDoNothing();
          }
          await tx
            .update(flowSchedulesTable)
            .set({
              ...definition,
              definitionHash: fingerprint,
              revision: row.revision + 1,
              removed: false,
              adoptedAt: row.definitionHash ? row.adoptedAt : now,
              nextRunAt: keepsBacklog ? row.nextRunAt : firstTick(flow, now, false),
            })
            .where(eq(flowSchedulesTable.id, row.id));
        }
      }
      for (let i = 0; i < additions.length; i += SCHEDULE_INSERT_BATCH_SIZE) {
        await tx
          .insert(flowSchedulesTable)
          .values(additions.slice(i, i + SCHEDULE_INSERT_BATCH_SIZE));
      }
      for (const row of removals) {
        changes.push({
          flowName: row.flowName,
          action: 'remove',
          previous: { cron: row.cron, enabled: row.enabled, nextRunAt: row.nextRunAt },
          ...tenantChange,
        });
        if (options.apply)
          await tx
            .update(flowSchedulesTable)
            .set({ removed: true, revision: row.revision + 1 })
            .where(eq(flowSchedulesTable.id, row.id));
      }
      return { revision, changes };
    });
    if (supersededOnPool.length > 0)
      await db.insert(flowScheduleTicksTable).values(supersededOnPool).onConflictDoNothing();
    // Logged only after commit: a rolled-back apply removed nothing.
    if (unapprovedRemovals.length > 0)
      logger.warn(
        'Schedule reconciliation removed schedules without approval. Pass allowRemove (--allow-remove) for intended removals; set requireRemovalApproval (or PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL=true) to refuse unapproved removals.',
        {
          flowNames: unapprovedRemovals,
          ...(plane.tenantRef === undefined ? {} : { tenantRef: plane.tenantRef }),
        },
      );
    return result;
  }

  /**
   * One deployment applies a complete manifest. Stale applications cannot overwrite it.
   *
   * With schedule planes the revision covers every plane (the pool when it holds spine
   * schedules, each tenant plane) and the changes name their `tenantRef`. Applying re-checks
   * the combined revision, then applies plane by plane, each under its own lock and revision
   * check: the apply is atomic per plane, not across planes — after a partial failure, preview
   * again and re-apply; reconciliation converges.
   */
  async function reconcileSchedules(
    options: ReconcileSchedulesOptions = {},
  ): Promise<ScheduleReconciliation> {
    // A string here would approve by substring (`'oldReport'.includes('old')`).
    if (!allowRemoveSchema.safeParse(options.allowRemove).success)
      throw new DataValidationError('allowRemove must be true or an array of flow names', {
        allowRemove: options.allowRemove,
      });
    const apply = options.apply === true;
    const allowRemove = options.allowRemove;
    if (!multiPlane) {
      const { revision, changes } = await reconcilePlane(
        { db },
        { apply, expectedRevision: options.expectedRevision, allowRemove },
      );
      return { revision, changes, applied: apply };
    }
    // Previews keep the tenant reference, not the plane: each plane is held only while it is
    // previewed, and taken again for its apply.
    const previews: Array<{ tenantRef?: string; revision: string; changes: ScheduleChange[] }> = [];
    await forEachPlane(async (plane) => {
      previews.push({
        ...(plane.tenantRef === undefined ? {} : { tenantRef: plane.tenantRef }),
        ...(await reconcilePlane(plane, { apply: false })),
      });
    }, true);
    const revision = hash(
      previews
        .map((preview): [string, string] => [preview.tenantRef ?? '', preview.revision])
        .sort((a, b) => a[0].localeCompare(b[0])),
    );
    if (!apply) {
      return { revision, changes: previews.flatMap((preview) => preview.changes), applied: false };
    }
    if (options.expectedRevision !== revision)
      throw new DataValidationError('Schedule revision changed; preview reconciliation again', {
        revision,
      });
    // Refuse before any plane is written: the apply is atomic per plane only.
    if (requireRemovalApproval) {
      const unapproved = unapprovedNames(
        previews.flatMap((preview) =>
          preview.changes.filter((change) => change.action === 'remove').map((c) => c.flowName),
        ),
        allowRemove,
      );
      if (unapproved.length > 0) throw removalRefusal([...new Set(unapproved)], revision);
    }
    const changes: ScheduleChange[] = [];
    for (const preview of previews) {
      const applyOn = async (plane: SchedulePlane) => {
        const applied = await reconcilePlane(plane, {
          apply: true,
          expectedRevision: preview.revision,
          allowRemove,
        });
        changes.push(...applied.changes);
      };
      if (preview.tenantRef === undefined) await applyOn({ db });
      else await onTenantPlane(preview.tenantRef, applyOn, true);
    }
    return { revision, changes, applied: true };
  }

  /** Whether a run of this schedule has not ended yet. */
  async function hasRunning(
    store: Pick<PostgresJsDatabase, 'select'>,
    row: ScheduleRow,
    plane: SchedulePlane,
  ): Promise<boolean> {
    const running = await store
      .select({ id: flowExecutionsTable.id })
      .from(flowExecutionsTable)
      .where(
        and(
          or(
            eq(flowExecutionsTable.scheduleId, row.id),
            and(
              isNull(flowExecutionsTable.scheduleId),
              eq(flowExecutionsTable.flowName, row.flowName),
              lt(flowExecutionsTable.createdAt, row.adoptedAt),
              plane.tenantRef ? eq(flowExecutionsTable.tenantId, plane.tenantRef) : undefined,
            ),
          ),
          inArray(flowExecutionsTable.status, [...ACTIVE_EXECUTION_STATUSES]),
        ),
      )
      .limit(1);
    return running.length > 0;
  }

  /**
   * Load already-recorded `(schedule_id, scheduled_for)` ticks in batched exact-pair
   * queries for multi-slot `overlap: 'skip'` schedules so a pre-existing conflicting
   * tick does not falsely mark subsequent catch-up slots as `skipped_overlap` and a
   * single long-overdue schedule never scans unrelated historical ticks of other schedules.
   */
  async function findExistingTicksBatch(
    tx: Pick<PostgresJsDatabase, 'select'> & Partial<Pick<PostgresJsDatabase, 'execute'>>,
    slotsBySchedule: ReadonlyMap<string, readonly Date[]>,
  ): Promise<Set<string>> {
    const existing = new Set<string>();
    if (slotsBySchedule.size === 0) return existing;
    const pairs: { scheduleId: string; scheduledFor: Date }[] = [];
    for (const [scheduleId, slots] of slotsBySchedule) {
      for (const scheduledFor of slots) {
        pairs.push({ scheduleId, scheduledFor });
      }
    }
    if (pairs.length === 0) return existing;

    if (typeof tx.execute === 'function') {
      for (let i = 0; i < pairs.length; i += TICK_INSERT_CHUNK_SIZE) {
        const chunk = pairs.slice(i, i + TICK_INSERT_CHUNK_SIZE);
        const rows = (await tx.execute(buildExistingTicksQuerySql(chunk))) as unknown as {
          scheduleId?: unknown;
          schedule_id?: unknown;
          scheduledFor?: Date | string | null;
          scheduled_for?: Date | string | null;
        }[];
        if (!Array.isArray(rows)) continue;
        for (const r of rows) {
          const id =
            typeof r.scheduleId === 'string'
              ? r.scheduleId
              : typeof r.schedule_id === 'string'
                ? r.schedule_id
                : undefined;
          const ms = toTimestampMs(r.scheduledFor ?? r.scheduled_for);
          if (id !== undefined && ms !== undefined) {
            existing.add(`${id}:${ms}`);
          }
        }
      }
      return existing;
    }

    const scheduleIds = Array.from(slotsBySchedule.keys());
    const distinctSlotsMap = new Map<number, Date>();
    for (const p of pairs) {
      distinctSlotsMap.set(p.scheduledFor.getTime(), p.scheduledFor);
    }
    const query = tx
      .select({
        scheduleId: flowScheduleTicksTable.scheduleId,
        scheduledFor: flowScheduleTicksTable.scheduledFor,
      })
      .from(flowScheduleTicksTable)
      .where(
        and(
          inArray(flowScheduleTicksTable.scheduleId, scheduleIds),
          inArray(flowScheduleTicksTable.scheduledFor, Array.from(distinctSlotsMap.values())),
        ),
      );
    if (typeof (query as { then?: unknown }).then !== 'function') {
      return existing;
    }
    const rows = await query;
    for (const r of rows) {
      const ms = toTimestampMs(r.scheduledFor);
      if (typeof r.scheduleId === 'string' && ms !== undefined) {
        existing.add(`${r.scheduleId}:${ms}`);
      }
    }
    return existing;
  }

  /** Batched active-run check preserving both `scheduleId` and legacy `flowName + adoptedAt`. */
  async function hasRunningBatch(
    tx: Pick<PostgresJsDatabase, 'select'>,
    rows: readonly ScheduleRow[],
    plane: SchedulePlane,
  ): Promise<Set<string>> {
    const runningIds = new Set<string>();
    const first = rows[0];
    if (!first) return runningIds;
    if (rows.length === 1) {
      if (await hasRunning(tx, first, plane)) runningIds.add(first.id);
      return runningIds;
    }

    const scheduleIds: string[] = [];
    const flowNames: string[] = [];
    const byFlowName = new Map<string, ScheduleRow>();
    let maxAdoptedAt = first.adoptedAt;

    for (const row of rows) {
      scheduleIds.push(row.id);
      flowNames.push(row.flowName);
      byFlowName.set(row.flowName, row);
      if (row.adoptedAt.getTime() > maxAdoptedAt.getTime()) {
        maxAdoptedAt = row.adoptedAt;
      }
    }

    const whereQuery = tx
      .select({
        scheduleId: flowExecutionsTable.scheduleId,
        flowName: flowExecutionsTable.flowName,
        earliestCreatedAt: min(flowExecutionsTable.createdAt),
      })
      .from(flowExecutionsTable)
      .where(
        and(
          or(
            inArray(flowExecutionsTable.scheduleId, scheduleIds),
            and(
              isNull(flowExecutionsTable.scheduleId),
              inArray(flowExecutionsTable.flowName, flowNames),
              lt(flowExecutionsTable.createdAt, maxAdoptedAt),
              plane.tenantRef ? eq(flowExecutionsTable.tenantId, plane.tenantRef) : undefined,
            ),
          ),
          inArray(flowExecutionsTable.status, [...ACTIVE_EXECUTION_STATUSES]),
        ),
      );

    if (typeof (whereQuery as { groupBy?: unknown }).groupBy !== 'function') {
      for (const row of rows) {
        if (await hasRunning(tx, row, plane)) runningIds.add(row.id);
      }
      return runningIds;
    }

    const activeRows = await whereQuery.groupBy(
      flowExecutionsTable.scheduleId,
      flowExecutionsTable.flowName,
    );
    const scheduleIdSet = new Set(scheduleIds);
    for (const active of activeRows) {
      if (active.scheduleId !== null && active.scheduleId !== undefined) {
        if (scheduleIdSet.has(active.scheduleId)) runningIds.add(active.scheduleId);
        continue;
      }
      const schedule = byFlowName.get(active.flowName);
      if (!schedule) continue;
      const earliestMs = toTimestampMs(active.earliestCreatedAt);
      if (earliestMs !== undefined && earliestMs < schedule.adoptedAt.getTime()) {
        runningIds.add(schedule.id);
      }
    }
    return runningIds;
  }

  /**
   * On the database that holds the plane's executions: record one tick per slot and create an
   * execution for each tick that is new and may run, through the engine (which pins the compiled
   * definition, opens the budget and, on a tenant plane, writes the acceptance).
   */
  async function materialize(
    store: PostgresJsDatabase,
    planned: readonly PlannedSchedule[],
    running: ReadonlySet<string>,
    auth: AuthContext,
  ): Promise<PendingFlowExecution[]> {
    const mayRepeat = new Map<string, readonly Date[]>();
    for (const { row, plan } of planned) {
      if (row.overlap === 'skip' && !running.has(row.id) && plan.slots.length > 1) {
        mayRepeat.set(row.id, plan.slots);
      }
    }
    const recorded = await findExistingTicksBatch(store, mayRepeat);
    const ticks: (ScheduleTick & { id: string })[] = [];
    const starts = new Map<
      string,
      { flow: FlowDefinition; executionId: string; row: ScheduleRow }
    >();
    for (const { row, flow, plan } of planned) {
      // The first run this poll starts is active for the slots after it.
      let active = running.has(row.id);
      for (const scheduledFor of plan.slots) {
        if (recorded.has(`${row.id}:${scheduledFor.getTime()}`)) continue;
        const skipped = row.overlap === 'skip' && active;
        const id = randomUUID();
        const executionId = randomUUID();
        ticks.push({
          id,
          scheduleId: row.id,
          scheduledFor,
          revision: row.revision,
          executionId: skipped ? null : executionId,
          outcome: skipped ? 'skipped_overlap' : 'started',
        });
        if (skipped) continue;
        starts.set(id, { flow, executionId, row });
        active = true;
      }
    }
    const created: PendingFlowExecution[] = [];
    for (let i = 0; i < ticks.length; i += TICK_INSERT_CHUNK_SIZE) {
      for (const tick of await insertTicksChunk(
        store,
        ticks.slice(i, i + TICK_INSERT_CHUNK_SIZE),
      )) {
        const start = starts.get(tick.id);
        if (!start) continue;
        created.push(
          await engine.createExecution(store, start.flow.name, {}, auth, {
            executionId: start.executionId,
            scheduleId: start.row.id,
            scheduleTickId: tick.id,
          }),
        );
      }
    }
    return created;
  }

  /** What a poll of one plane created, by the transaction that holds it. */
  interface PollOutcome {
    /** In the plane's own transaction: lost when that rolls back. */
    inTransaction: PendingFlowExecution[];
    /** Committed on the pool already (`tenantExecutions: 'pool'`). */
    committedElsewhere: PendingFlowExecution[];
  }

  /** Start and advance the planned schedules together, in one savepoint of the plane. */
  async function advanceSchedules(
    tx: PostgresJsDatabase,
    plane: SchedulePlane,
    planned: readonly PlannedSchedule[],
    context: { running: ReadonlySet<string>; now: Date; auth: AuthContext; outcome: PollOutcome },
  ): Promise<void> {
    const { running, now, auth, outcome } = context;
    let created: PendingFlowExecution[] = [];
    await tx.transaction(async (transaction) => {
      const savepoint = transaction as unknown as PostgresJsDatabase;
      if (ticksOnPool(plane)) {
        // The tick and the execution commit together on the pool. Should the plane fail
        // afterwards, the schedule stays due and the next poll's tick insert conflicts on
        // (schedule_id, scheduled_for): it only advances `nextRunAt`.
        outcome.committedElsewhere.push(
          ...(await db.transaction(async (poolTx) =>
            materialize(poolTx as unknown as PostgresJsDatabase, planned, running, auth),
          )),
        );
      } else {
        created = await materialize(savepoint, planned, running, auth);
      }
      await updateSchedulesBatch(
        savepoint,
        planned.map(({ row, plan }) => ({
          id: row.id,
          updateLastRun: plan.slots.length > 0,
          nextRunAt: plan.nextRunAt,
        })),
        now,
      );
    });
    outcome.inTransaction.push(...created);
  }

  /** What a due schedule starts now; undefined when it stays as it is. */
  function planSchedule(
    row: ScheduleRow,
    dueAt: Date,
    flow: FlowDefinition,
    schedule: FlowSchedule,
    running: ReadonlySet<string>,
    now: Date,
  ): PlannedSchedule | undefined {
    // Runs that may not overlap and may not be dropped start one at a time.
    const oneAtATime = schedule.preserveBacklog === true && row.overlap === 'skip';
    if (oneAtATime && running.has(row.id)) return undefined;
    const plan = planMissedSchedule({
      cron: row.cron,
      nextRunAt: dueAt,
      now,
      policy: schedule.catchUpPolicy,
      maxCatchUp: oneAtATime ? 1 : maxCatchUp,
      preserveBacklog: schedule.preserveBacklog,
      until: scheduleEnd(schedule),
      timezone: row.timezone ?? undefined,
    });
    return { row, flow, plan };
  }

  function reportFailedSchedule(row: ScheduleRow, plane: SchedulePlane, err: unknown): void {
    logger.error(`Scheduler failed to start flow "${row.flowName}"`, {
      flowName: row.flowName,
      scheduleId: row.id,
      tenantRef: plane.tenantRef,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  /**
   * One transaction of a plane's poll: lock the schedules due at `now` that this poll has not
   * dealt with, record their ticks, create their executions and advance them. Schedules are
   * written together; when that fails each is written in its own savepoint, so a failing one
   * rolls back its own ticks and executions only. `stillDue` gains every schedule that stays due
   * afterwards, so a poll starts at most `maxCatchUp` runs of each.
   */
  async function pollBatch(
    tx: PostgresJsDatabase,
    plane: SchedulePlane,
    now: Date,
    stillDue: Set<string>,
    outcome: PollOutcome,
  ): Promise<number> {
    const auth: AuthContext = plane.tenantRef
      ? { ...systemAuth, tenantId: plane.tenantRef }
      : systemAuth;
    let advanced = 0;
    const seen = new Set(stillDue);
    const markAdvanced = (schedules: readonly PlannedSchedule[]) => {
      advanced += schedules.length;
      for (const { row, plan } of schedules) {
        if (plan.nextRunAt === null || plan.nextRunAt > now) stillDue.delete(row.id);
      }
    };
    // Schedules that stay due without starting anything (waiting for their last run to end,
    // not in this build, failing) must not use up the poll, or the ones behind them never run.
    let more = true;
    while (more && advanced < SCHEDULES_PER_POLL) {
      const excluded = [...seen];
      const locked = await tx
        .select()
        .from(flowSchedulesTable)
        .where(
          and(
            eq(flowSchedulesTable.enabled, true),
            eq(flowSchedulesTable.removed, false),
            lte(flowSchedulesTable.nextRunAt, now),
            excluded.length > 0 ? notInArray(flowSchedulesTable.id, excluded) : undefined,
          ),
        )
        .orderBy(asc(flowSchedulesTable.nextRunAt))
        .limit(SCHEDULES_PER_POLL)
        .for('update', { skipLocked: true });
      more = locked.length === SCHEDULES_PER_POLL;
      // A row seen twice was not filtered by the database (a test double): stop.
      const due = locked.filter((row) => !seen.has(row.id));
      if (due.length === 0) break;

      const candidates: {
        row: ScheduleRow;
        dueAt: Date;
        flow: FlowDefinition;
        schedule: FlowSchedule;
      }[] = [];
      for (const row of due) {
        seen.add(row.id);
        stillDue.add(row.id);
        const dueAt = row.nextRunAt;
        if (!row.enabled || row.removed || !dueAt || dueAt > now) continue;
        const flow = registry.get(row.flowName);
        if (!flow?.schedule) {
          warn(row.flowName, 'missing_local_definition', plane.tenantRef);
          continue;
        }
        // A row left on the wrong plane (a flow moved between spine and tenants) is not started.
        if (planeOf(flow) !== planeKind(plane)) continue;
        try {
          if (scheduleFingerprint(flow) !== row.definitionHash) {
            warn(row.flowName, 'definition_drift', plane.tenantRef);
            continue;
          }
        } catch (err: unknown) {
          reportFailedSchedule(row, plane, err);
          continue;
        }
        candidates.push({ row, dueAt, flow, schedule: flow.schedule });
      }

      const running = await hasRunningBatch(
        ticksOnPool(plane) ? db : tx,
        candidates.map(({ row }) => row).filter((row) => row.overlap === 'skip'),
        plane,
      );
      const planned: PlannedSchedule[] = [];
      for (const { row, dueAt, flow, schedule } of candidates) {
        try {
          const plan = planSchedule(row, dueAt, flow, schedule, running, now);
          if (plan) planned.push(plan);
        } catch (err: unknown) {
          reportFailedSchedule(row, plane, err);
        }
      }

      const context = { running, now, auth, outcome };
      if (planned.length > 1) {
        try {
          await advanceSchedules(tx, plane, planned, context);
          markAdvanced(planned);
          continue;
        } catch {
          // One of them fails: write each on its own below, which names it.
        }
      }
      for (const schedule of planned) {
        try {
          await advanceSchedules(tx, plane, [schedule], context);
          markAdvanced([schedule]);
        } catch (err: unknown) {
          reportFailedSchedule(schedule.row, plane, err);
        }
      }
    }
    return advanced;
  }

  /** After their transaction committed: announce the executions, then wake them, 16 at a time. */
  async function publishExecutions(
    committed: readonly PendingFlowExecution[],
    plane: SchedulePlane,
  ): Promise<void> {
    const store = ticksOnPool(plane) ? db : plane.db;
    const auth: AuthContext = plane.tenantRef
      ? { ...systemAuth, tenantId: plane.tenantRef }
      : systemAuth;
    for (const pending of committed) {
      try {
        await engine.announceExecution(pending, { store, auth });
      } catch (err: unknown) {
        logger.error('Scheduled execution persisted; start announcement failed', {
          executionId: pending.id,
          flowName: pending.flowName,
          tenantRef: plane.tenantRef,
          error: describeError(err),
        });
      }
    }
    const waiting = committed.values();
    const wakeNext = async (): Promise<void> => {
      // One iterator for all of them: each takes the next execution nobody has taken.
      for (const pending of waiting) {
        try {
          await engine.wake(pending.id);
        } catch {
          logger.error('Scheduled execution persisted; wake awaits database reconciliation', {
            executionId: pending.id,
          });
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(WAKE_CONCURRENCY, committed.length) }, wakeNext),
    );
  }

  /**
   * Poll one plane in batches of about 50 schedules, each in its own transaction, until nothing
   * due at the start of the poll is left. Executions are announced and woken only once the
   * transaction that holds them committed.
   */
  async function pollPlane(plane: SchedulePlane): Promise<{ created: number; error?: unknown }> {
    let created = 0;
    let now: Date | undefined;
    const stillDue = new Set<string>();
    for (let batch = 0; batch < MAX_POLL_BATCHES && !stopping; batch += 1) {
      const outcome: PollOutcome = { inTransaction: [], committedElsewhere: [] };
      let advanced = 0;
      let failure: { error: unknown } | undefined;
      try {
        await plane.db.transaction(async (transaction) => {
          const tx = transaction as unknown as PostgresJsDatabase;
          now ??= await databaseTime(tx);
          advanced = await pollBatch(tx, plane, now, stillDue, outcome);
        });
      } catch (error: unknown) {
        failure = { error };
      }
      const committed = failure
        ? outcome.committedElsewhere
        : [...outcome.committedElsewhere, ...outcome.inTransaction];
      await publishExecutions(committed, plane);
      created += committed.length;
      if (failure) return { created, error: failure.error };
      if (advanced < SCHEDULES_PER_POLL) break;
    }
    return { created };
  }

  async function runPoll(): Promise<number> {
    if (stopping) return 0;
    // An explicit 'schedule-plane' with an engine without spine dispatch would create tenant
    // executions no engine claims. Reconciliation (the CLI) never polls, so only polling refuses.
    if (
      multiPlane &&
      tenantExecutions === 'schedule-plane' &&
      !placesTenantExecutions &&
      registry.getScheduled().some((flow) => planeOf(flow) === 'tenants')
    )
      throw new DataValidationError(
        "Scheduler tenantExecutions 'schedule-plane' needs a flow engine with spineDispatch; without it tenant-plane executions are never claimed (use 'pool')",
      );
    let created = 0;
    let poolFailure: { error: unknown } | undefined;
    await forEachPlane(async (plane) => {
      if (stopping) return;
      const result = await pollPlane(plane);
      created += result.created;
      if (!('error' in result)) return;
      if (plane.tenantRef === undefined) {
        // The pool's failure rejects the poll once the other planes ran (the timer logs it).
        poolFailure = { error: result.error };
        return;
      }
      logger.error('Scheduler could not read schedules on a plane', {
        tenantRef: plane.tenantRef,
        error: describeError(result.error),
      });
    });
    if (poolFailure) throw poolFailure.error;
    return created;
  }
  function poll(): Promise<number> {
    active ??= runPoll().finally(() => {
      active = undefined;
    });
    return active;
  }
  return {
    syncSchedules,
    reconcileSchedules,
    poll,
    start() {
      stopping = false;
      timer ??= setInterval(() => {
        void poll().catch((err: unknown) =>
          logger.error('Scheduler poll failed; durable ticks remain recoverable', {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }, pollIntervalMs);
    },
    async stop() {
      stopping = true;
      clearInterval(timer);
      timer = undefined;
      await active?.catch(() => {});
    },
    get isRunning() {
      return timer !== undefined;
    },
  };
}
