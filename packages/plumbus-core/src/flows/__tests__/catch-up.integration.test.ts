import { createHash } from 'node:crypto';
import { asc } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { loadConfig } from '../../config/index.js';
import { defineFlow } from '../../define/defineFlow.js';
import type { FlowSchedule } from '../../types/flow.js';
import { createFlowEngine } from '../engine.js';
import { FlowRegistry } from '../registry.js';
import { computeNextRun, createFlowScheduler, planMissedSchedule } from '../scheduler.js';
import { flowExecutionsTable, flowSchedulesTable, flowScheduleTicksTable } from '../schema.js';
import { startPostgres } from './postgres-fixture.js';

let pg: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  pg = await startPostgres();
}, 30_000);
afterAll(async () => {
  await pg?.close();
});
beforeEach(async () => {
  await pg.reset();
});

const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
const HOUR = 3_600_000;
const lossless: FlowSchedule = {
  cron: 'every:1h',
  timezone: 'UTC',
  catchUpPolicy: 'catch-up',
  preserveBacklog: true,
};

function flowWith(schedule: FlowSchedule, extraStep = false) {
  return defineFlow({
    name: 'filings',
    domain: 'test',
    input: z.object({}),
    steps: [
      { name: 'one', type: 'capability' },
      ...(extraStep ? [{ name: 'two', type: 'capability' as const }] : []),
    ],
    schedule,
  });
}

function setup(schedule: FlowSchedule, options: { extraStep?: boolean; maxCatchUp?: number } = {}) {
  const seen: Array<Date | undefined> = [];
  const registry = new FlowRegistry();
  registry.register(flowWith(schedule, options.extraStep));
  const engine = createFlowEngine({
    db: pg.db,
    registry,
    workerId: 'A',
    logger,
    stepDeps: {
      executeCapability: async (_name, ctx) => {
        seen.push(ctx.schedule?.scheduledFor);
        return { success: true, data: {} };
      },
      evaluateCondition: () => true,
    },
  });
  const make = (db = pg.db, wake?: () => Promise<never>) =>
    createFlowScheduler({
      db,
      registry,
      engine: wake ? { ...engine, wake } : engine,
      logger,
      ...(options.maxCatchUp ? { maxCatchUp: options.maxCatchUp } : {}),
    });
  return { engine, scheduler: make(), make, seen };
}

/** Pretend nothing polled for `hours`: the first missed tick is that long ago. */
async function outage(hours: number): Promise<Date> {
  const first = new Date(Math.floor(Date.now() / HOUR) * HOUR - hours * HOUR);
  await pg.db.update(flowSchedulesTable).set({ nextRunAt: first });
  return first;
}
async function ticks() {
  const rows = await pg.db
    .select()
    .from(flowScheduleTicksTable)
    .orderBy(asc(flowScheduleTicksTable.scheduledFor));
  return rows.map((row) => ({ at: row.scheduledFor.getTime(), outcome: row.outcome }));
}
const hoursFrom = (first: Date, count: number) =>
  Array.from({ length: count }, (_, i) => first.getTime() + i * HOUR);

describe('planMissedSchedule', () => {
  const now = new Date('2026-12-28T12:30:00Z');
  const first = new Date('2026-12-28T10:00:00Z');
  const drain = (options: Partial<Parameters<typeof planMissedSchedule>[0]>) => {
    const polls: number[] = [];
    let next: Date | null = first;
    for (let i = 0; i < 3; i++) {
      if (next === null || next > now) {
        polls.push(0);
        continue;
      }
      const plan = planMissedSchedule({
        cron: '0 * * * *',
        timezone: 'UTC',
        nextRunAt: next,
        now,
        ...options,
      });
      polls.push(plan.slots.length);
      next = plan.nextRunAt;
    }
    return { polls, next };
  };

  it('starts one run for everything by default, exactly as before', () => {
    expect(drain({})).toEqual({ polls: [1, 0, 0], next: new Date('2026-12-28T13:00:00Z') });
  });
  it('drops what is past the limit with catch-up alone', () => {
    expect(drain({ policy: 'catch-up', maxCatchUp: 2 }).polls).toEqual([2, 0, 0]);
  });
  it('keeps it due with preserveBacklog', () => {
    expect(drain({ policy: 'catch-up', maxCatchUp: 2, preserveBacklog: true })).toEqual({
      polls: [2, 1, 0],
      next: new Date('2026-12-28T13:00:00Z'),
    });
  });
  it('includes a tick exactly at until and finishes after it', () => {
    expect(
      drain({
        policy: 'catch-up',
        preserveBacklog: true,
        until: new Date('2026-12-28T11:00:00Z'),
      }),
    ).toEqual({ polls: [2, 0, 0], next: null });
  });

  it.each([
    ['spring forward', '2026-03-28T00:00:00Z', '2026-03-30T12:00:00Z'],
    ['fall back', '2026-10-24T00:00:00Z', '2026-10-26T12:00:00Z'],
  ])('loses and repeats nothing across a daylight saving change (%s)', (_name, from, to) => {
    const cron = '*/30 * * * *';
    const timezone = 'Europe/Berlin';
    const end = new Date(to);
    const uninterrupted: string[] = [];
    let tick = computeNextRun(cron, new Date(from), timezone);
    const start = tick;
    while (tick <= end) {
      uninterrupted.push(tick.toISOString());
      tick = computeNextRun(cron, tick, timezone);
    }
    const caughtUp: string[] = [];
    let next: Date | null = start;
    while (next !== null && next <= end) {
      const plan = planMissedSchedule({
        cron,
        timezone,
        nextRunAt: next,
        now: end,
        policy: 'catch-up',
        maxCatchUp: 7,
        preserveBacklog: true,
      });
      caughtUp.push(...plan.slots.map((slot) => slot.toISOString()));
      next = plan.nextRunAt;
    }
    expect(caughtUp).toEqual(uninterrupted);
    expect(new Set(caughtUp).size).toBe(caughtUp.length);
  });
});

describe('lossless catch-up', () => {
  it('starts every missed run in batches, and each run knows its scheduled time', async () => {
    const { scheduler, engine, seen } = setup(lossless, { maxCatchUp: 2 });
    await scheduler.syncSchedules();
    const first = await outage(4);
    const started = [];
    for (let i = 0; i < 4; i++) started.push(await scheduler.poll());
    expect(started).toEqual([2, 2, 1, 0]);
    expect(await ticks()).toEqual(hoursFrom(first, 5).map((at) => ({ at, outcome: 'started' })));

    for (const row of await pg.db.select().from(flowExecutionsTable)) {
      await engine.claimExecution(row.id);
      await engine.runNext(row.id, { ai: {}, data: {}, events: {}, flows: {}, logger } as never);
    }
    expect(seen.map((at) => at?.getTime()).sort()).toEqual(hoursFrom(first, 5));
  });

  it('holds with two schedulers competing and one crashing during catch-up', async () => {
    const { scheduler, make } = setup(lossless, { maxCatchUp: 2 });
    await scheduler.syncSchedules();
    const first = await outage(9);
    const crashing = {
      transaction: (fn: (tx: unknown) => Promise<unknown>) =>
        pg.db.transaction(async (tx) => {
          await fn(tx);
          throw new Error('killed before commit');
        }),
    } as unknown as typeof pg.db;
    const other = make(pg.connect().db);
    for (let i = 0; i < 8; i++) {
      await make(crashing)
        .poll()
        .catch(() => 0);
      await Promise.all([scheduler.poll(), other.poll()]);
    }
    expect(await ticks()).toEqual(hoursFrom(first, 10).map((at) => ({ at, outcome: 'started' })));
    expect(await pg.db.select().from(flowExecutionsTable)).toHaveLength(10);
  });

  it('runs one at a time with overlap: skip instead of recording skips', async () => {
    const { scheduler } = setup({ ...lossless, overlap: 'skip' });
    await scheduler.syncSchedules();
    const first = await outage(2);
    for (let i = 0; i < 3; i++) {
      expect(await scheduler.poll()).toBe(1);
      expect(await scheduler.poll()).toBe(0);
      await pg.db.update(flowExecutionsTable).set({ status: 'completed' });
    }
    expect(await ticks()).toEqual(hoursFrom(first, 3).map((at) => ({ at, outcome: 'started' })));
  });

  it('keeps the backlog through a deployment that does not change the timing', async () => {
    const { scheduler } = setup(lossless);
    await scheduler.syncSchedules();
    const first = await outage(4);
    const deployed = setup(lossless, { extraStep: true, maxCatchUp: 10 }).scheduler;
    const preview = await deployed.reconcileSchedules();
    await deployed.reconcileSchedules({ apply: true, expectedRevision: preview.revision });
    expect(await deployed.poll()).toBe(5);
    expect((await ticks()).map((tick) => tick.at)).toEqual(hoursFrom(first, 5));
  });

  it('records every tick a timing change supersedes', async () => {
    const { scheduler } = setup(lossless);
    await scheduler.syncSchedules();
    const first = await outage(4);
    const deployed = setup({ ...lossless, cron: 'every:2h' }).scheduler;
    const preview = await deployed.reconcileSchedules();
    await deployed.reconcileSchedules({ apply: true, expectedRevision: preview.revision });
    expect(await ticks()).toEqual(
      hoursFrom(first, 5).map((at) => ({ at, outcome: 'skipped_configuration_change' })),
    );
  });
});

describe('until', () => {
  it('finishes the schedule, and a later until resumes it', async () => {
    const ended = { ...lossless, until: new Date(Date.now() - HOUR / 2).toISOString() };
    const { scheduler } = setup(ended, { maxCatchUp: 10 });
    await scheduler.syncSchedules();
    expect((await pg.db.select().from(flowSchedulesTable))[0]?.nextRunAt).toBeNull();
    await outage(3);
    const started = await scheduler.poll();
    expect(started).toBeGreaterThanOrEqual(3);
    expect((await pg.db.select().from(flowSchedulesTable))[0]?.nextRunAt).toBeNull();
    expect(await scheduler.poll()).toBe(0);

    const extended = setup({ ...lossless, until: '2999-01-01T00:00:00Z' }).scheduler;
    const preview = await extended.reconcileSchedules();
    expect(preview.changes[0]?.next).toMatchObject({ until: '2999-01-01T00:00:00.000Z' });
    await extended.reconcileSchedules({ apply: true, expectedRevision: preview.revision });
    expect((await pg.db.select().from(flowSchedulesTable))[0]?.nextRunAt).toBeInstanceOf(Date);
  });
});

describe('schedule definition', () => {
  it('keeps the fingerprint core 0.8.11 stored for a schedule without the new options', async () => {
    const schedule: FlowSchedule = { cron: '0 * * * *', timezone: 'UTC' };
    await setup(schedule).scheduler.syncSchedules();
    const expected = createHash('sha256')
      .update(
        JSON.stringify({
          name: 'filings',
          schedule: { cron: '0 * * * *', timezone: 'UTC', overlap: 'allow', firstRun: 'immediate' },
          steps: flowWith(schedule).steps,
        }),
      )
      .digest('hex');
    expect((await pg.db.select().from(flowSchedulesTable))[0]?.definitionHash).toBe(expected);
  });

  it.each([
    [{ cron: 'every:1h', preserveBacklog: true }],
    [{ cron: 'every:1h', preserveBacklog: true, catchUpPolicy: 'skip' as const }],
    [{ cron: 'every:1h', until: '2027-01-31' }],
    [{ cron: 'every:1h', until: '2027-01-31T00:00:00' }],
  ])('refuses %j', (schedule) => {
    expect(() => flowWith(schedule)).toThrow('Invalid flow schedule');
  });

  it('refuses a maxCatchUp that is not a positive whole number', () => {
    expect(() => setup(lossless, { maxCatchUp: 0.5 })).toThrow('maxCatchUp');
  });

  it('reads the worker setting from the environment', () => {
    expect(loadConfig({ env: { PLUMBUS_SCHEDULE_MAX_CATCH_UP: '25' } }).workers).toEqual({
      scheduleMaxCatchUp: 25,
    });
    expect(loadConfig({ env: {} }).workers).toBeUndefined();
  });
});

it('is not starved by schedules that wait for their last run to end', async () => {
  const registry = new FlowRegistry();
  const define = (name: string, schedule: FlowSchedule) =>
    registry.register(
      defineFlow({
        name,
        domain: 'test',
        input: z.object({}),
        steps: [{ name: 'one', type: 'capability' }],
        schedule,
      }),
    );
  for (let i = 0; i < 60; i++) define(`blocked-${i}`, { ...lossless, overlap: 'skip' });
  define('ready', { cron: 'every:1h', timezone: 'UTC' });
  const engine = createFlowEngine({
    db: pg.db,
    registry,
    workerId: 'A',
    logger,
    stepDeps: { executeCapability: async () => ({ success: true }), evaluateCondition: () => true },
  });
  const scheduler = createFlowScheduler({ db: pg.db, registry, engine, logger });
  await scheduler.syncSchedules();
  await outage(3);
  await pg.sql`UPDATE flow_schedules SET next_run_at = now() + interval '1 hour' WHERE flow_name = 'ready'`;
  while ((await scheduler.poll()) > 0) {
    // Every blocked schedule has a run in progress and more due.
  }
  await pg.sql`UPDATE flow_schedules SET next_run_at = now() - interval '1 second' WHERE flow_name = 'ready'`;
  expect(await scheduler.poll()).toBe(1);
});

describe('a backlog on a tenant plane', () => {
  it('is kept per plane and starts one at a time when runs may not overlap', async () => {
    await pg.sql.unsafe('CREATE DATABASE tenant_plane TEMPLATE template0');
    const plane = pg.connect({ database: 'tenant_plane' });
    const { generateDrizzleJson, generateMigration } = await import('drizzle-kit/api');
    const tables = { flowExecutionsTable, flowSchedulesTable, flowScheduleTicksTable };
    for (const statement of await generateMigration(
      generateDrizzleJson({}),
      generateDrizzleJson(tables),
    )) {
      await plane.sql.unsafe(statement);
    }
    const { engine } = setup({ ...lossless, overlap: 'skip' });
    const registry = new FlowRegistry();
    registry.register(flowWith({ ...lossless, overlap: 'skip', plane: 'tenants' }));
    const scheduler = createFlowScheduler({
      db: pg.db,
      registry,
      engine,
      logger,
      resolver: {
        resolve: async (tenantRef: string) => ({ tenantRef, db: plane.db }),
      } as never,
      listTenantRefs: () => ['acme'],
    });
    await scheduler.syncSchedules();
    const first = new Date(Math.floor(Date.now() / HOUR) * HOUR - 2 * HOUR);
    await plane.db.update(flowSchedulesTable).set({ nextRunAt: first });

    // The schedule is the tenant's; a plain engine runs it from the pool.
    const started: number[] = [];
    for (let poll = 0; poll < 7; poll += 1) {
      started.push(await scheduler.poll());
      if (poll % 2 === 1) {
        await pg.db.update(flowExecutionsTable).set({ status: 'completed' });
      }
    }
    expect(started).toEqual([1, 0, 1, 0, 1, 0, 0]);
    expect((await ticks()).map((tick) => tick.at)).toEqual(hoursFrom(first, 3));
    const runs = await pg.db.select().from(flowExecutionsTable);
    expect(runs.map((run) => run.tenantId)).toEqual(['acme', 'acme', 'acme']);
  }, 30_000);
});

it('enforces maxCatchUp per schedule across multi-batch polls with >=50 backlogged schedules', async () => {
  const totalSchedules = 55;
  const maxCatchUp = 2;
  const registry = new FlowRegistry();
  for (let i = 0; i < totalSchedules; i++) {
    registry.register(
      defineFlow({
        name: `backlog-multi-${i}`,
        domain: 'test',
        input: z.object({}),
        steps: [{ name: 'one', type: 'capability' }],
        schedule: lossless,
      }),
    );
  }
  const engine = createFlowEngine({
    db: pg.db,
    registry,
    workerId: 'A',
    logger,
    stepDeps: { executeCapability: async () => ({ success: true }), evaluateCondition: () => true },
  });
  const scheduler = createFlowScheduler({ db: pg.db, registry, engine, logger, maxCatchUp });
  await scheduler.syncSchedules();
  // 5 overdue ticks per schedule (first tick 4 hours ago + 4 hourly ticks up to now)
  await outage(4);

  const poll1 = await scheduler.poll();
  expect(poll1).toBe(totalSchedules * maxCatchUp);

  const afterPoll1 = await pg.db.select().from(flowScheduleTicksTable);
  const countsPerSchedule = new Map<string, number>();
  for (const row of afterPoll1) {
    countsPerSchedule.set(row.scheduleId, (countsPerSchedule.get(row.scheduleId) ?? 0) + 1);
  }
  expect(countsPerSchedule.size).toBe(totalSchedules);
  for (const count of countsPerSchedule.values()) {
    expect(count).toBe(maxCatchUp);
  }

  // Subsequent polls drain the remaining 2 + 1 ticks per schedule cleanly
  expect(await scheduler.poll()).toBe(totalSchedules * maxCatchUp);
  expect(await scheduler.poll()).toBe(totalSchedules);
  expect(await scheduler.poll()).toBe(0);
});
