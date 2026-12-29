import { databaseTime } from './database-clock.js';
import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { DataValidationError } from '../errors/index.js';
import type { LoggerService } from '../types/context.js';
import { type FlowDefinition, ScheduleCatchUpPolicy } from '../types/flow.js';
import type { createFlowEngine } from './engine.js';
import type { FlowRegistry } from './registry.js';
import { flowExecutionsTable, flowSchedulesTable, flowScheduleTicksTable } from './schema.js';
import { createFlowExecutionRecord } from './execution-record.js';
import { computeNextRun, scheduleEnd, validateSchedule } from './cron.js';
export { computeNextRun } from './cron.js';

/** Runs a `catch-up` schedule starts per poll when `maxCatchUp` is not set. */
export const DEFAULT_SCHEDULE_CATCH_UP_MAX = 3;
/** Schedules a poll advances at most (about; the last batch is finished). */
const SCHEDULES_PER_POLL = 50;
/** Most missed ticks recorded as superseded when a deployment changes a backlogged schedule. */
const MAX_SUPERSEDED_TICKS = 1_000;

export interface MissedSchedulePlan {
  /** The due ticks to start now, oldest first. */
  slots: Date[];
  /**
   * The next stored `next_run_at`: after `now`, except with `preserveBacklog`, where it is the
   * next missed tick. `null` when the schedule is finished (`until`).
   */
  nextRunAt: Date | null;
}

/**
 * Decide which ticks of a due schedule to start, and what stays due. `nextRunAt` is the stored
 * `flow_schedules.next_run_at`, the first tick not started yet.
 *
 * `skip` starts one run for everything overdue. `catch-up` starts one per missed tick, at most
 * `maxCatchUp`; ticks past that are dropped, or left due for the next poll with
 * `preserveBacklog`. Ticks after `until` never start.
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
  const ended = (tick: Date) => until !== undefined && tick.getTime() > until.getTime();
  if (input.policy !== ScheduleCatchUpPolicy.CatchUp) {
    const next = computeNextRun(cron, now, timezone);
    return {
      slots: ended(input.nextRunAt) ? [] : [input.nextRunAt],
      nextRunAt: ended(next) ? null : next,
    };
  }
  const take = Math.max(1, Math.floor(input.maxCatchUp ?? DEFAULT_SCHEDULE_CATCH_UP_MAX));
  const slots: Date[] = [];
  let cursor = input.nextRunAt;
  while (slots.length < take && cursor.getTime() <= now.getTime() && !ended(cursor)) {
    slots.push(cursor);
    cursor = computeNextRun(cron, cursor, timezone);
  }
  const keepCursor = cursor.getTime() > now.getTime() || input.preserveBacklog === true;
  const next = keepCursor ? cursor : computeNextRun(cron, now, timezone);
  return { slots, nextRunAt: ended(next) ? null : next };
}

export interface SchedulerConfig {
  db: PostgresJsDatabase;
  registry: FlowRegistry;
  engine: ReturnType<typeof createFlowEngine>;
  logger?: LoggerService;
  pollIntervalMs?: number;
  /**
   * Most runs a `catchUpPolicy: 'catch-up'` schedule starts per poll. Default 3. With
   * `preserveBacklog` the rest follows on later polls; without it the rest is dropped.
   */
  maxCatchUp?: number;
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
  };
}
/**
 * The stored fingerprint of a schedule. The newer options take part only when set, so a
 * schedule that does not use them keeps the fingerprint earlier releases stored for it.
 */
function definitionHash(flow: FlowDefinition) {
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

export function createFlowScheduler(config: SchedulerConfig) {
  const { db, registry, engine, logger = console, pollIntervalMs = 60000 } = config;
  const maxCatchUp = config.maxCatchUp ?? DEFAULT_SCHEDULE_CATCH_UP_MAX;
  if (!Number.isInteger(maxCatchUp) || maxCatchUp < 1)
    throw new DataValidationError('maxCatchUp must be a whole number of at least 1', {
      maxCatchUp,
    });
  const requireRemovalApproval =
    config.requireRemovalApproval ??
    process.env.PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL === 'true';
  let timer: ReturnType<typeof setInterval> | undefined;
  let active: Promise<number> | undefined;
  let lastWarning = -Infinity;
  function warn(flowName: string, reason: string) {
    if (Date.now() - lastWarning < 60000) return;
    lastWarning = Date.now();
    logger.warn('Schedule requires reconciliation', { flowName, reason });
  }
  async function syncSchedules(): Promise<number> {
    return db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('plumbus:schedule-reconciliation'))`,
      );
      const existing = await tx.select().from(flowSchedulesTable);
      const scheduled = registry.getScheduled();
      const now = await databaseTime(tx);
      let count = 0;
      for (const flow of scheduled) {
        const definition = scheduleDefinition(flow);
        if (existing.length > 0) {
          if (
            !existing.some(
              (row) =>
                row.flowName === flow.name &&
                row.definitionHash === definitionHash(flow) &&
                !row.removed,
            )
          )
            warn(flow.name, 'deployment_sync_required');
          continue;
        }
        const inserted = await tx
          .insert(flowSchedulesTable)
          .values({
            flowName: flow.name,
            ...definition,
            definitionHash: definitionHash(flow),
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
   * One deployment applies a complete manifest. Stale applications cannot overwrite it.
   * An apply that would tombstone a schedule not covered by `allowRemove` logs a
   * warning naming the flows, or throws (writing nothing) with `requireRemovalApproval`.
   * Previews always list removals.
   */
  async function reconcileSchedules(options: ReconcileSchedulesOptions = {}) {
    // A string here would approve by substring (`'oldReport'.includes('old')`).
    if (!allowRemoveSchema.safeParse(options.allowRemove).success)
      throw new DataValidationError('allowRemove must be true or an array of flow names', {
        allowRemove: options.allowRemove,
      });
    let unapprovedRemovals: string[] = [];
    const result = await db.transaction(async (tx) => {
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
      const desired = registry.getScheduled();
      const removals = stored.filter(
        (row) => !row.removed && !desired.some((flow) => flow.name === row.flowName),
      );
      const allowRemove = options.allowRemove;
      const unapproved =
        allowRemove === true
          ? []
          : removals
              .map((row) => row.flowName)
              .filter((name) => !(allowRemove ?? []).includes(name));
      if (options.apply && unapproved.length > 0) {
        if (requireRemovalApproval)
          throw new DataValidationError(
            `Schedule reconciliation would remove ${unapproved.join(', ')}; the registry has no scheduled flow with that name. Allow the removal explicitly (allowRemove / --allow-remove) or fix the registry`,
            { flowNames: unapproved, revision },
          );
        unapprovedRemovals = unapproved;
      }
      const changes: { flowName: string; action: string; previous?: unknown; next?: unknown }[] =
        [];
      const now = await databaseTime(tx);
      for (const flow of desired) {
        const definition = scheduleDefinition(flow);
        const fingerprint = definitionHash(flow);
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
            const superseded = flow.schedule?.preserveBacklog
              ? planMissedSchedule({
                  cron: row.cron,
                  nextRunAt: row.nextRunAt,
                  now,
                  policy: ScheduleCatchUpPolicy.CatchUp,
                  maxCatchUp: MAX_SUPERSEDED_TICKS,
                  timezone: row.timezone ?? undefined,
                }).slots
              : [row.nextRunAt];
            await tx
              .insert(flowScheduleTicksTable)
              .values(
                superseded.map((scheduledFor) => ({
                  scheduleId: row.id,
                  scheduledFor,
                  revision: row.revision,
                  outcome: 'skipped_configuration_change',
                })),
              )
              .onConflictDoNothing();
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
        });
        if (options.apply)
          await tx
            .update(flowSchedulesTable)
            .set({ removed: true, revision: row.revision + 1 })
            .where(eq(flowSchedulesTable.id, row.id));
      }
      return { revision, changes, applied: options.apply === true };
    });
    // Logged only after commit: a rolled-back apply removed nothing.
    if (unapprovedRemovals.length > 0)
      logger.warn(
        'Schedule reconciliation removed schedules without approval. Pass allowRemove (--allow-remove) for intended removals; set requireRemovalApproval (or PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL=true) to refuse unapproved removals.',
        { flowNames: unapprovedRemovals },
      );
    return result;
  }
  /** Whether a run of this schedule has not ended yet. */
  async function hasRunning(
    tx: Pick<PostgresJsDatabase, 'select'>,
    row: typeof flowSchedulesTable.$inferSelect,
  ): Promise<boolean> {
    const running = await tx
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
            ),
          ),
          inArray(flowExecutionsTable.status, ['created', 'running', 'waiting']),
        ),
      )
      .limit(1);
    return running.length > 0;
  }
  async function advanceSchedule(
    tx: PostgresJsDatabase,
    row: typeof flowSchedulesTable.$inferSelect,
    now: Date,
  ): Promise<string[] | undefined> {
    const created: string[] = [];
    const flow = registry.get(row.flowName);
    if (!flow?.schedule) {
      warn(row.flowName, 'missing_local_definition');
      return undefined;
    }
    if (definitionHash(flow) !== row.definitionHash) {
      warn(row.flowName, 'definition_drift');
      return undefined;
    }
    if (!row.nextRunAt) return undefined;
    const { schedule } = flow;
    // Runs that may not overlap and may not be dropped start one at a time.
    const oneAtATime = schedule.preserveBacklog === true && row.overlap === 'skip';
    if (oneAtATime && (await hasRunning(tx, row))) return undefined;
    const plan = planMissedSchedule({
      cron: row.cron,
      nextRunAt: row.nextRunAt,
      now,
      policy: schedule.catchUpPolicy,
      maxCatchUp: oneAtATime ? 1 : maxCatchUp,
      preserveBacklog: schedule.preserveBacklog,
      until: scheduleEnd(schedule),
      timezone: row.timezone ?? undefined,
    });
    for (const scheduledFor of plan.slots) {
      const running = row.overlap === 'skip' && (await hasRunning(tx, row));
      const tickId = randomUUID();
      const executionId = randomUUID();
      const tick = await tx
        .insert(flowScheduleTicksTable)
        .values({
          id: tickId,
          scheduleId: row.id,
          scheduledFor,
          revision: row.revision,
          executionId: running ? null : executionId,
          outcome: running ? 'skipped_overlap' : 'started',
        })
        .onConflictDoNothing()
        .returning({ id: flowScheduleTicksTable.id });
      if (tick.length && !running) {
        await createFlowExecutionRecord(
          tx,
          flow,
          {},
          { userId: 'system-scheduler', roles: ['system'], scopes: [], provider: 'scheduler' },
          { executionId, scheduleId: row.id, scheduleTickId: tickId },
        );
        created.push(executionId);
      }
    }
    await tx
      .update(flowSchedulesTable)
      .set({
        ...(plan.slots.length > 0 ? { lastRunAt: now } : {}),
        nextRunAt: plan.nextRunAt,
      })
      .where(eq(flowSchedulesTable.id, row.id));
    return created;
  }
  async function runPoll(): Promise<number> {
    const wakes = await db.transaction(async (tx) => {
      const now = await databaseTime(tx);
      const created: string[] = [];
      const seen: string[] = [];
      let advanced = 0;
      let firstFailure: { error: unknown } | undefined;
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
      // not in this build) must not use up the poll, or the ones behind them never run.
      let due = await nextDue();
      for (let next = due.shift(); next !== undefined; next = due.shift() ?? (await refill())) {
        const row = next;
        seen.push(row.id);
        try {
          // A savepoint owns all ticks of this schedule. Only retain wakes after it succeeds.
          const ids = await tx.transaction((savepoint) => advanceSchedule(savepoint, row, now));
          if (ids) {
            created.push(...ids);
            advanced += 1;
          }
        } catch (error) {
          firstFailure ??= { error };
          logger.error('Schedule failed; its ticks remain due', {
            flowName: row.flowName,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      // Preserve poll rejection when no schedule could advance.
      if (firstFailure && advanced === 0) throw firstFailure.error;
      async function refill() {
        if (advanced >= SCHEDULES_PER_POLL) return undefined;
        due = await nextDue();
        return due.shift();
      }
      return created;
    });
    for (const id of wakes) {
      try {
        await engine.wake(id);
      } catch {
        logger.error('Scheduled execution persisted; wake awaits database reconciliation', {
          executionId: id,
        });
      }
    }
    return wakes.length;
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
