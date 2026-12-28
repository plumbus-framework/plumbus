import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { DataValidationError } from '../errors/index.js';
import { acquireDataPlane } from '../tenancy/data-plane-resolver.js';
import type { DataPlaneResolver } from '../tenancy/types.js';
import type { LoggerService } from '../types/context.js';
import { type FlowDefinition, ScheduleCatchUpPolicy } from '../types/flow.js';
import type { AuthContext } from '../types/security.js';
import { computeNextRun, scheduleEnd, validateSchedule } from './cron.js';
import { databaseTime } from './database-clock.js';
import type { PendingFlowExecution, createFlowEngine } from './engine.js';
import type { FlowRegistry } from './registry.js';
import { flowExecutionsTable, flowSchedulesTable, flowScheduleTicksTable } from './schema.js';
export { computeNextRun } from './cron.js';

/** Runs a `catch-up` schedule starts per poll when `maxCatchUp` is not set. */
export const DEFAULT_SCHEDULE_CATCH_UP_MAX = 3;
/** Schedules a poll advances at most (about; the last batch is finished). */
const SCHEDULES_PER_POLL = 50;
/** Most missed ticks recorded as superseded when a deployment changes a backlogged schedule. */
const MAX_SUPERSEDED_TICKS = 1_000;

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

interface SchedulePlane {
  db: PostgresJsDatabase;
  tenantRef?: string;
}

type ScheduleTick = typeof flowScheduleTicksTable.$inferInsert;

/** Removed flow names `allowRemove` does not cover. */
function unapprovedNames(
  removed: readonly string[],
  allowRemove: ReconcileSchedulesOptions['allowRemove'],
): string[] {
  if (allowRemove === true) return [];
  return removed.filter((name) => !(allowRemove ?? []).includes(name));
}

function removalRefusal(flowNames: string[], revision: string, tenantRef?: string) {
  return new DataValidationError(
    `Schedule reconciliation would remove ${flowNames.join(', ')}; the registry has no scheduled flow with that name. Allow the removal explicitly (allowRemove / --allow-remove) or fix the registry`,
    { flowNames, revision, ...(tenantRef === undefined ? {} : { tenantRef }) },
  );
}

function scheduleDefinition(flow: FlowDefinition) {
  const schedule = flow.schedule;
  if (!schedule) throw new DataValidationError('Flow has no schedule', { flowName: flow.name });
  validateSchedule(schedule, flow.name);
  return {
    cron: schedule.cron,
    timezone: schedule.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    overlap: schedule.overlap ?? 'allow',
    firstRun: schedule.firstRun ?? 'immediate',
  };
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
  return hash({
    name: flow.name,
    schedule: { ...scheduleDefinition(flow), ...scheduleOptions(flow) },
    steps: flow.steps,
  });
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
      let count = 0;
      for (const flow of scheduled) {
        const definition = scheduleDefinition(flow);
        const fingerprint = scheduleFingerprint(flow);
        if (existing.length > 0) {
          if (
            !existing.some(
              (row) =>
                row.flowName === flow.name && row.definitionHash === fingerprint && !row.removed,
            )
          )
            warn(flow.name, 'deployment_sync_required', plane.tenantRef);
          continue;
        }
        const inserted = await tx
          .insert(flowSchedulesTable)
          .values({
            flowName: flow.name,
            ...definition,
            definitionHash: fingerprint,
            revision: 1,
            nextRunAt: firstTick(flow, now, definition.firstRun === 'immediate'),
          })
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
      const removals = stored.filter(
        (row) => !row.removed && !desired.some((flow) => flow.name === row.flowName),
      );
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
      for (const flow of desired) {
        const definition = scheduleDefinition(flow);
        const fingerprint = scheduleFingerprint(flow);
        const row = stored.find((item) => item.flowName === flow.name);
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
          await tx.insert(flowSchedulesTable).values({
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
    row: typeof flowSchedulesTable.$inferSelect,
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
          inArray(flowExecutionsTable.status, ['created', 'running', 'waiting']),
        ),
      )
      .limit(1);
    return running.length > 0;
  }

  /**
   * Poll one plane: lock its due schedules, then per schedule (in a savepoint) record a tick per
   * slot, create the executions through the engine and advance the schedule. Executions are
   * announced and woken only once the transaction that holds them committed.
   */
  async function pollPlane(plane: SchedulePlane): Promise<{ created: number; error?: unknown }> {
    const executionStore = ticksOnPool(plane) ? db : plane.db;
    const auth: AuthContext = plane.tenantRef
      ? { ...systemAuth, tenantId: plane.tenantRef }
      : systemAuth;
    const inTransaction: PendingFlowExecution[] = [];
    const committedElsewhere: PendingFlowExecution[] = [];
    let failure: { error: unknown } | undefined;
    try {
      await plane.db.transaction(async (tx) => {
        const now = await databaseTime(tx);
        const seen: string[] = [];
        let advanced = 0;
        /** Up to 50 due schedules not looked at yet. */
        const nextDue = () =>
          tx
            .select()
            .from(flowSchedulesTable)
            .where(
              and(
                eq(flowSchedulesTable.enabled, true),
                eq(flowSchedulesTable.removed, false),
                lte(flowSchedulesTable.nextRunAt, now),
                seen.length > 0 ? notInArray(flowSchedulesTable.id, seen) : undefined,
              ),
            )
            .orderBy(asc(flowSchedulesTable.nextRunAt))
            .limit(SCHEDULES_PER_POLL)
            .for('update', { skipLocked: true });
        // Schedules that stay due without starting anything (waiting for their last run to end,
        // not in this build, failing) must not use up the poll, or the ones behind them never run.
        let due = await nextDue();
        const refill = async () => {
          if (advanced >= SCHEDULES_PER_POLL) return undefined;
          due = await nextDue();
          return due.shift();
        };
        for (let row = due.shift(); row !== undefined; row = due.shift() ?? (await refill())) {
          // A row seen twice was not filtered by the database (a test double): stop.
          if (seen.includes(row.id)) break;
          seen.push(row.id);
          const schedule = row;
          const dueAt = row.nextRunAt;
          if (!row.enabled || row.removed || !dueAt || dueAt > now) continue;
          const flow = registry.get(row.flowName);
          if (!flow?.schedule) {
            warn(row.flowName, 'missing_local_definition', plane.tenantRef);
            continue;
          }
          // A row left on the wrong plane (a flow moved between spine and tenants) is not started.
          if (planeOf(flow) !== planeKind(plane)) continue;
          const created: PendingFlowExecution[] = [];
          try {
            if (scheduleFingerprint(flow) !== row.definitionHash) {
              warn(row.flowName, 'definition_drift', plane.tenantRef);
              continue;
            }
            const options = flow.schedule;
            // Runs that may not overlap and may not be dropped start one at a time.
            const oneAtATime = options.preserveBacklog === true && row.overlap === 'skip';
            if (oneAtATime && (await hasRunning(ticksOnPool(plane) ? db : tx, row, plane)))
              continue;
            const plan = planMissedSchedule({
              cron: row.cron,
              nextRunAt: dueAt,
              now,
              policy: options.catchUpPolicy,
              maxCatchUp: oneAtATime ? 1 : maxCatchUp,
              preserveBacklog: options.preserveBacklog,
              until: scheduleEnd(options),
              timezone: row.timezone ?? undefined,
            });
            const materialize = async (store: PostgresJsDatabase) => {
              for (const slot of plan.slots) {
                const running =
                  schedule.overlap === 'skip' && (await hasRunning(store, schedule, plane));
                const tickId = randomUUID();
                const executionId = randomUUID();
                const tick = await store
                  .insert(flowScheduleTicksTable)
                  .values({
                    id: tickId,
                    scheduleId: schedule.id,
                    scheduledFor: slot,
                    revision: schedule.revision,
                    executionId: running ? null : executionId,
                    outcome: running ? 'skipped_overlap' : 'started',
                  })
                  .onConflictDoNothing()
                  .returning({ id: flowScheduleTicksTable.id });
                if (tick.length && !running) {
                  created.push(
                    await engine.createExecution(store, flow.name, {}, auth, {
                      executionId,
                      scheduleId: schedule.id,
                      scheduleTickId: tickId,
                    }),
                  );
                }
              }
            };
            // Savepoint: a failing schedule rolls back its own ticks and executions only.
            await tx.transaction(async (savepoint) => {
              if (ticksOnPool(plane)) {
                // The tick and the execution commit together on the pool. Should the plane fail
                // afterwards, the schedule stays due and the next poll's tick insert conflicts on
                // (schedule_id, scheduled_for): it only advances `nextRunAt`.
                await db.transaction(async (poolTx) =>
                  materialize(poolTx as unknown as PostgresJsDatabase),
                );
                committedElsewhere.push(...created.splice(0));
              } else {
                await materialize(savepoint as unknown as PostgresJsDatabase);
              }
              await savepoint
                .update(flowSchedulesTable)
                .set({
                  ...(plan.slots.length > 0 ? { lastRunAt: now } : {}),
                  nextRunAt: plan.nextRunAt,
                })
                .where(eq(flowSchedulesTable.id, schedule.id));
            });
            inTransaction.push(...created);
            advanced += 1;
          } catch (err: unknown) {
            logger.error(`Scheduler failed to start flow "${row.flowName}"`, {
              flowName: row.flowName,
              scheduleId: row.id,
              tenantRef: plane.tenantRef,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      });
    } catch (error: unknown) {
      failure = { error };
    }
    const committed = failure ? committedElsewhere : [...committedElsewhere, ...inTransaction];
    for (const pending of committed) {
      try {
        await engine.announceExecution(pending, { store: executionStore, auth });
      } catch (err: unknown) {
        logger.error('Scheduled execution persisted; start announcement failed', {
          executionId: pending.id,
          flowName: pending.flowName,
          tenantRef: plane.tenantRef,
          error: describeError(err),
        });
      }
      try {
        await engine.wake(pending.id);
      } catch {
        logger.error('Scheduled execution persisted; wake awaits database reconciliation', {
          executionId: pending.id,
        });
      }
    }
    return failure
      ? { created: committed.length, error: failure.error }
      : { created: committed.length };
  }

  async function runPoll(): Promise<number> {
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
      timer ??= setInterval(() => {
        void poll().catch((err: unknown) =>
          logger.error('Scheduler poll failed; durable ticks remain recoverable', {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }, pollIntervalMs);
    },
    async stop() {
      clearInterval(timer);
      timer = undefined;
      await active?.catch(() => {});
    },
    get isRunning() {
      return timer !== undefined;
    },
  };
}
