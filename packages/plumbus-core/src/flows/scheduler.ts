import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, lt, lte, min, notInArray, or, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { DataValidationError } from '../errors/index.js';
import type { LoggerService } from '../types/context.js';
import { type FlowDefinition, type FlowSchedule, ScheduleCatchUpPolicy } from '../types/flow.js';
import { computeNextRun, scheduleEnd, validateSchedule } from './cron.js';
import { databaseTime } from './database-clock.js';
import type { createFlowEngine } from './engine.js';
import {
  buildFlowExecutionRecord,
  type FlowExecutionInsertRow,
  flowAuthSchema,
} from './execution-record.js';
import type { FlowRegistry } from './registry.js';
import { flowExecutionsTable, flowSchedulesTable, flowScheduleTicksTable } from './schema.js';

export { computeNextRun } from './cron.js';

/** Runs a `catch-up` schedule starts per poll when `maxCatchUp` is not set. */
export const DEFAULT_SCHEDULE_CATCH_UP_MAX = 3;
/** Schedules a poll batch advances at most (about; the last batch is finished). */
const SCHEDULES_PER_POLL = 50;
/** Maximum consecutive 50-schedule batches drained in one poll cycle before yielding. */
const MAX_POLL_BATCHES = 200;
/** Maximum concurrent engine.wake() calls dispatched by the bounded worker pool. */
const WAKE_CONCURRENCY = 16;
/** Maximum schedule rows inserted per bulk INSERT statement. */
const SCHEDULE_INSERT_BATCH_SIZE = 1_000;
/** Most missed ticks recorded as superseded when a deployment changes a backlogged schedule. */
const MAX_SUPERSEDED_TICKS = 1_000;
/** Upper bound per bulk INSERT chunk to stay well below PostgreSQL's 65,535 bind-param limit. */
const TICK_INSERT_CHUNK_SIZE = 1_000;
const EXECUTION_INSERT_CHUNK_SIZE = 500;
const ACTIVE_EXECUTION_STATUSES = ['created', 'running', 'waiting'] as const;
const SYSTEM_SCHEDULER_AUTH = Object.freeze({
  userId: 'system-scheduler',
  roles: ['system'],
  scopes: [],
  provider: 'scheduler',
});
const SYSTEM_SCHEDULER_AUTH_SNAPSHOT = Object.freeze(flowAuthSchema.parse(SYSTEM_SCHEDULER_AUTH));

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

interface CachedScheduleEntry<T> {
  readonly tzEnv: string | undefined;
  readonly value: T;
}

const scheduleDefinitionCache = new WeakMap<
  FlowDefinition,
  CachedScheduleEntry<ResolvedScheduleDefinition>
>();
const definitionHashCache = new WeakMap<FlowDefinition, CachedScheduleEntry<string>>();

const allowRemoveSchema = z.union([z.literal(true), z.array(z.string())]).optional();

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
  };
}
/**
 * The stored fingerprint of a schedule. The newer options take part only when set, so a
 * schedule that does not use them keeps the fingerprint earlier releases stored for it.
 */
function definitionHash(flow: FlowDefinition): string {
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

async function wakeExecutions(
  wakes: readonly string[],
  engine: Pick<ReturnType<typeof createFlowEngine>, 'wake'>,
  logger: LoggerService,
): Promise<void> {
  if (wakes.length === 0) return;
  const workerCount = Math.min(WAKE_CONCURRENCY, wakes.length);
  let nextIndex = 0;
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < wakes.length) {
      const id = wakes[nextIndex++];
      if (id === undefined) break;
      try {
        await engine.wake(id);
      } catch {
        logger.error('Scheduled execution persisted; wake awaits database reconciliation', {
          executionId: id,
        });
      }
    }
  });
  await Promise.allSettled(workers);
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
    rows: readonly (typeof flowSchedulesTable.$inferSelect)[],
  ): Promise<Set<string>> {
    const runningIds = new Set<string>();
    const first = rows[0];
    if (!first) return runningIds;
    if (rows.length === 1) {
      if (await hasRunning(tx, first)) runningIds.add(first.id);
      return runningIds;
    }

    const scheduleIds: string[] = [];
    const flowNames: string[] = [];
    const byFlowName = new Map<string, typeof flowSchedulesTable.$inferSelect>();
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
            ),
          ),
          inArray(flowExecutionsTable.status, [...ACTIVE_EXECUTION_STATUSES]),
        ),
      );

    if (typeof (whereQuery as { groupBy?: unknown }).groupBy !== 'function') {
      for (const row of rows) {
        if (await hasRunning(tx, row)) runningIds.add(row.id);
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
  /** Keep wake IDs and deferred cursors local until the savepoint succeeds. */
  async function advanceSchedules(
    tx: PostgresJsDatabase,
    due: (typeof flowSchedulesTable.$inferSelect)[],
    now: Date,
  ) {
    const created: string[] = [];
    const stillDue: string[] = [];
    const candidates: {
      row: typeof flowSchedulesTable.$inferSelect;
      flow: FlowDefinition;
      schedule: FlowSchedule;
      nextRunAt: Date;
      oneAtATime: boolean;
    }[] = [];
    const skipRows: (typeof flowSchedulesTable.$inferSelect)[] = [];

    for (const row of due) {
      const flow = registry.get(row.flowName);
      if (!flow?.schedule) {
        warn(row.flowName, 'missing_local_definition');
        stillDue.push(row.id);
        continue;
      }
      if (definitionHash(flow) !== row.definitionHash) {
        warn(row.flowName, 'definition_drift');
        stillDue.push(row.id);
        continue;
      }
      if (!row.nextRunAt) continue;
      const oneAtATime = flow.schedule.preserveBacklog === true && row.overlap === 'skip';
      candidates.push({
        row,
        flow,
        schedule: flow.schedule,
        nextRunAt: row.nextRunAt,
        oneAtATime,
      });
      if (row.overlap === 'skip') {
        skipRows.push(row);
      }
    }

    const runningScheduleIds = await hasRunningBatch(tx, skipRows);
    const plannedCandidates: {
      row: typeof flowSchedulesTable.$inferSelect;
      flow: FlowDefinition;
      plan: MissedSchedulePlan;
    }[] = [];
    const multiSlotSkip = new Map<string, readonly Date[]>();

    for (const { row, flow, schedule, nextRunAt, oneAtATime } of candidates) {
      // Runs that may not overlap and may not be dropped start one at a time.
      if (oneAtATime && runningScheduleIds.has(row.id)) {
        stillDue.push(row.id);
        continue;
      }
      const plan = planMissedSchedule({
        cron: row.cron,
        nextRunAt,
        now,
        policy: schedule.catchUpPolicy,
        maxCatchUp: oneAtATime ? 1 : maxCatchUp,
        preserveBacklog: schedule.preserveBacklog,
        until: scheduleEnd(schedule),
        timezone: row.timezone ?? undefined,
      });
      plannedCandidates.push({ row, flow, plan });
      if (row.overlap === 'skip' && !runningScheduleIds.has(row.id) && plan.slots.length > 1) {
        multiSlotSkip.set(row.id, plan.slots);
      }
    }

    const existingTickKeys = await findExistingTicksBatch(tx, multiSlotSkip);
    const tickValues: (typeof flowScheduleTicksTable.$inferInsert)[] = [];
    const pendingExecutions = new Map<
      string,
      { flow: FlowDefinition; executionId: string; scheduleId: string; tickId: string }
    >();
    const scheduleUpdates: ScheduleUpdateEntry[] = [];

    for (const { row, flow, plan } of plannedCandidates) {
      let isRunning = row.overlap === 'skip' && runningScheduleIds.has(row.id);
      for (const scheduledFor of plan.slots) {
        if (row.overlap === 'skip' && existingTickKeys.has(`${row.id}:${scheduledFor.getTime()}`)) {
          continue;
        }
        const running = row.overlap === 'skip' && isRunning;
        const tickId = randomUUID();
        const executionId = randomUUID();
        tickValues.push({
          id: tickId,
          scheduleId: row.id,
          scheduledFor,
          revision: row.revision,
          executionId: running ? null : executionId,
          outcome: running ? 'skipped_overlap' : 'started',
        });
        if (!running) {
          pendingExecutions.set(tickId, {
            flow,
            executionId,
            scheduleId: row.id,
            tickId,
          });
          // Subsequent catch-up slots for an overlap:'skip' schedule see this execution as active.
          if (row.overlap === 'skip') {
            isRunning = true;
          }
        }
      }
      scheduleUpdates.push({
        id: row.id,
        updateLastRun: plan.slots.length > 0,
        nextRunAt: plan.nextRunAt,
      });
      if (plan.nextRunAt !== null && plan.nextRunAt.getTime() <= now.getTime()) {
        stillDue.push(row.id);
      }
    }

    if (tickValues.length > 0) {
      const insertedTickIds: string[] = [];
      for (let i = 0; i < tickValues.length; i += TICK_INSERT_CHUNK_SIZE) {
        const chunk = tickValues.slice(i, i + TICK_INSERT_CHUNK_SIZE);
        const inserted = await insertTicksChunk(tx, chunk);
        for (const item of inserted) insertedTickIds.push(item.id);
      }

      const executionRows: FlowExecutionInsertRow[] = [];
      for (const tickId of insertedTickIds) {
        const pending = pendingExecutions.get(tickId);
        if (!pending) continue;
        executionRows.push(
          buildFlowExecutionRecord(
            pending.flow,
            {},
            SYSTEM_SCHEDULER_AUTH,
            {
              executionId: pending.executionId,
              scheduleId: pending.scheduleId,
              scheduleTickId: pending.tickId,
            },
            SYSTEM_SCHEDULER_AUTH_SNAPSHOT,
          ),
        );
        created.push(pending.executionId);
      }

      if (executionRows.length > 0) {
        for (let i = 0; i < executionRows.length; i += EXECUTION_INSERT_CHUNK_SIZE) {
          const chunk = executionRows.slice(i, i + EXECUTION_INSERT_CHUNK_SIZE);
          const single = chunk.length === 1 ? chunk[0] : undefined;
          if (single) {
            await tx.insert(flowExecutionsTable).values(single);
          } else {
            await tx.insert(flowExecutionsTable).values(chunk);
          }
        }
      }
    }

    await updateSchedulesBatch(tx, scheduleUpdates, now);

    return { created, stillDue, advanced: scheduleUpdates.length };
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
        // Share a savepoint on the bulk path. If it rolls back, isolate each
        // schedule so one bad cursor or input cannot hold back its neighbours.
        async function advance(rows: (typeof flowSchedulesTable.$inferSelect)[]): Promise<void> {
          let result: Awaited<ReturnType<typeof advanceSchedules>>;
          try {
            result = await tx.transaction((savepoint) => advanceSchedules(savepoint, rows, now));
          } catch (error) {
            if (rows.length > 1) {
              for (const row of rows) await advance([row]);
              return;
            }
            firstFailure ??= { error };
            for (const row of rows) {
              stillDue.push(row.id);
              logger.error('Schedule failed; its ticks remain due', {
                flowName: row.flowName,
                error: error instanceof Error ? error.message : String(error),
              });
            }
            return;
          }
          for (const id of result.created) created.push(id);
          stillDue.push(...result.stillDue);
          advanced += result.advanced;
        }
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
        while (advanced < SCHEDULES_PER_POLL) {
          const due = await nextDue();
          if (due.length === 0) break;

          for (const row of due) seen.push(row.id);
          await advance(due);
          if (due.length < SCHEDULES_PER_POLL) break;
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
        await wakeExecutions(wakes, engine, logger);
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
