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
/** Schedules a poll batch advances at most (about; the last batch is finished). */
const SCHEDULES_PER_POLL = 50;
/** Maximum consecutive 50-schedule batches drained in one poll cycle before yielding. */
const MAX_POLL_BATCHES = 200;
/** Maximum concurrent engine.wake() calls dispatched per fan-out chunk. */
const WAKE_CONCURRENCY = 64;
/** Maximum schedule rows inserted per bulk INSERT statement. */
const SCHEDULE_INSERT_BATCH_SIZE = 1_000;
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
interface ResolvedScheduleDefinition {
  readonly cron: string;
  readonly timezone: string;
  readonly overlap: 'allow' | 'skip';
  readonly firstRun: 'immediate' | 'next';
}

const scheduleDefinitionCache = new WeakMap<FlowDefinition, ResolvedScheduleDefinition>();
const definitionHashCache = new WeakMap<FlowDefinition, string>();

const allowRemoveSchema = z.union([z.literal(true), z.array(z.string())]).optional();
function scheduleDefinition(flow: FlowDefinition): ResolvedScheduleDefinition {
  const frozen = Object.isFrozen(flow);
  if (frozen) {
    const cached = scheduleDefinitionCache.get(flow);
    if (cached) return cached;
  }
  const schedule = flow.schedule;
  if (!schedule) throw new DataValidationError('Flow has no schedule', { flowName: flow.name });
  validateSchedule(schedule, flow.name);
  const resolved: ResolvedScheduleDefinition = Object.freeze({
    cron: schedule.cron,
    timezone: schedule.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    overlap: schedule.overlap ?? 'allow',
    firstRun: schedule.firstRun ?? 'immediate',
  });
  if (frozen) scheduleDefinitionCache.set(flow, resolved);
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
  };
}
/**
 * The stored fingerprint of a schedule. The newer options take part only when set, so a
 * schedule that does not use them keeps the fingerprint earlier releases stored for it.
 */
function definitionHash(flow: FlowDefinition) {
  const frozen = Object.isFrozen(flow);
  if (frozen) {
    const cached = definitionHashCache.get(flow);
    if (cached) return cached;
  }
  const digest = hash({
    name: flow.name,
    schedule: { ...scheduleDefinition(flow), ...scheduleOptions(flow) },
    steps: flow.steps,
  });
  if (frozen) definitionHashCache.set(flow, digest);
  return digest;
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
  let stopping = false;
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
      if (existing.length > 0) {
        const existingByName = new Map(existing.map((row) => [row.flowName, row]));
        for (const flow of scheduled) {
          scheduleDefinition(flow);
          const row = existingByName.get(flow.name);
          if (!row || row.definitionHash !== definitionHash(flow) || row.removed) {
            warn(flow.name, 'deployment_sync_required');
          }
        }
        return 0;
      }
      if (scheduled.length === 0) return 0;
      const rowsToInsert = scheduled.map((flow) => {
        const definition = scheduleDefinition(flow);
        return {
          flowName: flow.name,
          ...definition,
          definitionHash: definitionHash(flow),
          revision: 1,
          nextRunAt: firstTick(flow, now, definition.firstRun === 'immediate'),
        };
      });
      let count = 0;
      for (let i = 0; i < rowsToInsert.length; i += SCHEDULE_INSERT_BATCH_SIZE) {
        const chunk = rowsToInsert.slice(i, i + SCHEDULE_INSERT_BATCH_SIZE);
        const inserted = await tx
          .insert(flowSchedulesTable)
          .values(chunk)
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
      const desiredNames = new Set(desired.map((flow) => flow.name));
      const storedByName = new Map(stored.map((row) => [row.flowName, row]));
      const removals = stored.filter((row) => !row.removed && !desiredNames.has(row.flowName));
      const allowRemove = options.allowRemove;
      const allowRemoveSet = allowRemove === true ? null : new Set(allowRemove ?? []);
      const unapproved =
        allowRemoveSet === null
          ? []
          : removals.map((row) => row.flowName).filter((name) => !allowRemoveSet.has(name));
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
      const createsToInsert: (typeof flowSchedulesTable.$inferInsert)[] = [];
      for (const flow of desired) {
        const definition = scheduleDefinition(flow);
        const fingerprint = definitionHash(flow);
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
        });
        if (!options.apply) continue;
        if (!row) {
          createsToInsert.push({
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
      if (options.apply && createsToInsert.length > 0) {
        for (let i = 0; i < createsToInsert.length; i += SCHEDULE_INSERT_BATCH_SIZE) {
          await tx
            .insert(flowSchedulesTable)
            .values(createsToInsert.slice(i, i + SCHEDULE_INSERT_BATCH_SIZE));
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
  ): Promise<{ created: string[]; stillDue: boolean } | undefined> {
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
    return { created, stillDue: plan.nextRunAt !== null && plan.nextRunAt <= now };
  }
  async function runPoll(): Promise<number> {
    let totalWakes = 0;
    let advancedAny = false;
    let firstFailure: { error: unknown } | undefined;
    let pollNow: Date | undefined;
    // Schedules that remain due in this poll (either skipped without advancing or
    // preserveBacklog schedules with remaining overdue ticks) are excluded from later
    // batches of the same poll so each schedule starts at most `maxCatchUp` runs per poll.
    const deferredScheduleIds = new Set<string>();
    for (let batch = 0; batch < MAX_POLL_BATCHES; batch++) {
      if (stopping) break;
      let batchAdvanced = 0;
      let batchDeferred: string[] = [];
      const wakes = await db.transaction(async (tx) => {
        if (!pollNow) {
          pollNow = await databaseTime(tx);
        }
        const now = pollNow;
        const created: string[] = [];
        const seen: string[] = [];
        const stillDue: string[] = [];
        let advanced = 0;
        /** Up to 50 due schedules not looked at yet in this poll. */
        const nextDue = () => {
          const excluded = deferredScheduleIds.size > 0 ? [...deferredScheduleIds, ...seen] : seen;
          return tx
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
        };
        // Schedules that stay due without starting anything (waiting for their last run to end,
        // not in this build) must not use up the poll, or the ones behind them never run.
        let due = await nextDue();
        for (let row = due.shift(); row !== undefined; row = due.shift() ?? (await refill())) {
          seen.push(row.id);
          try {
            const result = await tx.transaction((savepoint) =>
              advanceSchedule(savepoint, row, now),
            );
            if (!result || result.stillDue) stillDue.push(row.id);
            if (result) {
              created.push(...result.created);
              advanced += 1;
            }
          } catch (error) {
            firstFailure ??= { error };
            stillDue.push(row.id);
            logger.error('Schedule failed; its ticks remain due', {
              flowName: row.flowName,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        async function refill() {
          if (advanced >= SCHEDULES_PER_POLL) return undefined;
          due = await nextDue();
          return due.shift();
        }
        batchAdvanced = advanced;
        batchDeferred = stillDue;
        return created;
      });
      // Record deferred schedules only after their transaction has committed.
      for (const id of batchDeferred) {
        deferredScheduleIds.add(id);
      }
      if (wakes.length > 0) {
        for (let i = 0; i < wakes.length; i += WAKE_CONCURRENCY) {
          const wakeBatch = wakes.slice(i, i + WAKE_CONCURRENCY);
          await Promise.all(
            wakeBatch.map(async (id) => {
              try {
                await engine.wake(id);
              } catch {
                logger.error('Scheduled execution persisted; wake awaits database reconciliation', {
                  executionId: id,
                });
              }
            }),
          );
        }
        totalWakes += wakes.length;
      }
      if (batchAdvanced > 0) advancedAny = true;
      if (batchAdvanced < SCHEDULES_PER_POLL) break;
    }
    if (firstFailure && !advancedAny) throw firstFailure.error;
    return totalWakes;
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
