import { createHash, randomUUID } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineFlow } from '../../define/defineFlow.js';
import type { LoggerService } from '../../types/context.js';
import { FlowStepType } from '../../types/enums.js';
import { type FlowDefinition, type FlowSchedule, ScheduleCatchUpPolicy } from '../../types/flow.js';
import type { AuthContext } from '../../types/security.js';
import { scheduleEnd, validateSchedule } from '../cron.js';
import { createFlowExecutionRecord, type FlowStartOptions } from '../execution-record.js';
import { FlowRegistry } from '../registry.js';
import {
  buildBulkScheduleUpdateSql,
  computeNextRun,
  createFlowScheduler,
  planMissedSchedule,
  scheduleFingerprint,
  updateSchedulesBatch,
} from '../scheduler.js';
import { flowSchedulesTable } from '../schema.js';

const dialect = new PgDialect();

describe('scheduler lifecycle', () => {
  it('starts once and stops its timer', async () => {
    const db = { transaction: vi.fn(async () => []) };
    const scheduler = createFlowScheduler({
      db: db as any,
      registry: new FlowRegistry(),
      engine: { wake: vi.fn() } as any,
    });
    expect(scheduler.isRunning).toBe(false);
    scheduler.start();
    scheduler.start();
    expect(scheduler.isRunning).toBe(true);
    await scheduler.stop();
    expect(scheduler.isRunning).toBe(false);
  });
  it('shares an active poll and waits for it during shutdown', async () => {
    let release: (value: string[]) => void = () => {};
    const db = {
      transaction: vi.fn(
        () =>
          new Promise<string[]>((resolve) => {
            release = resolve;
          }),
      ),
    };
    const scheduler = createFlowScheduler({
      db: db as any,
      registry: new FlowRegistry(),
      engine: { wake: vi.fn() } as any,
    });
    const first = scheduler.poll();
    const second = scheduler.poll();
    expect(first).toBe(second);
    let stopped = false;
    const stop = scheduler.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    release([]);
    await stop;
    expect(await first).toBe(0);
  });
  it('logs a failed poll with its reason and keeps polling', async () => {
    vi.useFakeTimers();
    try {
      const db = { transaction: vi.fn().mockRejectedValue(new Error('CONNECT_TIMEOUT')) };
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const scheduler = createFlowScheduler({
        db: db as any,
        registry: new FlowRegistry(),
        engine: { wake: vi.fn() } as any,
        logger,
        pollIntervalMs: 1_000,
      });
      scheduler.start();
      await vi.advanceTimersByTimeAsync(2_000);
      await scheduler.stop();
      expect(db.transaction).toHaveBeenCalledTimes(2);
      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(logger.error).toHaveBeenCalledWith(
        'Scheduler poll failed; durable ticks remain recoverable',
        { error: 'CONNECT_TIMEOUT' },
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('one cron implementation', () => {
  it.each([
    ['every:30m', 1800000],
    ['every:2h', 7200000],
    ['every:1d', 86400000],
  ])('supports %s', (cron, duration) => {
    const from = new Date('2025-01-01T00:00:00Z');
    expect(computeNextRun(cron as string, from).getTime() - from.getTime()).toBe(duration);
  });
  it.each([
    'not-a-cron',
    'every:0m',
    '5junk * * * *',
    '* * * * 9',
  ])('rejects %s instead of silently changing the schedule', (cron) => {
    expect(() => computeNextRun(cron, new Date())).toThrow();
  });
  it('uses the specified timezone across DST and accepts Sunday aliases', () => {
    expect(
      computeNextRun(
        '0 9 * * *',
        new Date('2026-03-07T15:00:00Z'),
        'America/New_York',
      ).toISOString(),
    ).toBe('2026-03-08T13:00:00.000Z');
    const from = new Date('2026-01-01T00:00:00Z');
    expect(computeNextRun('0 0 * * 7', from, 'UTC')).toEqual(
      computeNextRun('0 0 * * SUN', from, 'UTC'),
    );
    expect(() => computeNextRun('0 0 * * *', from, 'not/a-zone')).toThrow();
  });
});

// ── Transactional poll over schedule planes (mocked databases) ──

/**
 * A plane database whose transaction (and savepoints) hand the callback one `tx`: the due
 * select returns `dueRows`, the overlap probe finds nothing, tick inserts return their id.
 */
function planeDb(dueRows: any[] = []) {
  const tx: any = {
    execute: vi.fn(async () => [{ now: new Date() }]),
    select: vi.fn((fields?: unknown) => {
      const chain: any = {
        from: vi.fn(() => chain),
        where: vi.fn(() => chain),
        orderBy: vi.fn(() => chain),
        limit: vi.fn(() => (fields ? Promise.resolve([]) : chain)),
        for: vi.fn(async () => dueRows),
      };
      return chain;
    }),
    insert: vi.fn(() => ({
      values: vi.fn((value: { id?: string } | { id?: string }[]) => ({
        onConflictDoNothing: vi.fn(() => ({
          returning: vi.fn(async () => [value].flat().map(({ id }) => ({ id }))),
        })),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(async () => undefined),
      })),
    })),
  };
  tx.transaction = vi.fn(async (fn: (savepoint: unknown) => unknown) => fn(tx));
  return { tx, transaction: vi.fn(async (fn: (handle: unknown) => unknown) => fn(tx)) } as any;
}

/** `placesTenantExecutions` models an engine with spine dispatch (the worker's under a resolver). */
function mockEngine(
  fails: (flowName: string) => boolean = () => false,
  { placesTenantExecutions = true }: { placesTenantExecutions?: boolean } = {},
) {
  return {
    placesTenantExecutions,
    createExecution: vi.fn(
      async (
        _store: unknown,
        flowName: string,
        _input: unknown,
        _auth: unknown,
        opts: { executionId: string },
      ) => {
        if (fails(flowName)) throw new Error('engine failure');
        return {
          id: opts.executionId,
          flowName,
          status: 'created',
          correlationId: opts.executionId,
        };
      },
    ),
    announceExecution: vi.fn(async () => {}),
    wake: vi.fn(async () => {}),
  };
}

function silentLogger(): LoggerService {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function scheduledFlow(name: string, schedule: FlowSchedule) {
  return defineFlow({
    name,
    domain: 'ops',
    input: z.object({}),
    schedule,
    steps: [{ name: 'tick', type: FlowStepType.Capability }],
  });
}

function registryOf(...flows: ReturnType<typeof scheduledFlow>[]) {
  const registry = new FlowRegistry();
  for (const flow of flows) registry.register(flow);
  return registry;
}

/** A due `flow_schedules` row adopted for `flow`'s current definition. */
function dueRow(flow: ReturnType<typeof scheduledFlow>, overrides: Record<string, unknown> = {}) {
  return {
    id: 's1',
    flowName: flow.name,
    cron: flow.schedule?.cron,
    enabled: true,
    removed: false,
    nextRunAt: new Date(Date.now() - 1_000),
    revision: 1,
    timezone: null,
    overlap: 'allow',
    adoptedAt: new Date(0),
    definitionHash: scheduleFingerprint(flow),
    ...overrides,
  };
}

function tenantResolver(planes: Record<string, unknown>) {
  return {
    resolve: async (tenantRef: string) => ({
      db: planes[tenantRef] as any,
      coreSchema: 'core_plumbus',
      packageSchemaPrefix: 'pkg_',
      tenantRef,
    }),
  };
}

describe('FlowScheduler', () => {
  it('polls and triggers due schedules', async () => {
    const engine = mockEngine();
    const flow = scheduledFlow('daily-report', { cron: 'every:24h' });
    const db = planeDb([dueRow(flow)]);
    const scheduler = createFlowScheduler({
      db,
      registry: registryOf(flow),
      engine: engine as any,
    });

    const triggered = await scheduler.poll();
    expect(triggered).toBe(1);
    expect(engine.createExecution).toHaveBeenCalledWith(
      db.tx,
      'daily-report',
      {},
      expect.objectContaining({ userId: 'system-scheduler' }),
      expect.objectContaining({ scheduleId: 's1' }),
    );
    const created = await engine.createExecution.mock.results[0]?.value;
    expect(engine.announceExecution).toHaveBeenCalledWith(created, {
      store: db,
      auth: expect.objectContaining({ userId: 'system-scheduler' }),
    });
    expect(engine.wake).toHaveBeenCalledWith(created.id);
    expect(db.tx.update).toHaveBeenCalledTimes(1);
  });

  it('skips disabled schedules', async () => {
    const engine = mockEngine();
    const flow = scheduledFlow('disabled-flow', { cron: 'every:1h' });
    const db = planeDb([dueRow(flow, { enabled: false })]);
    const scheduler = createFlowScheduler({
      db,
      registry: registryOf(flow),
      engine: engine as any,
    });

    const triggered = await scheduler.poll();
    expect(triggered).toBe(0);
    expect(engine.createExecution).not.toHaveBeenCalled();
  });

  it('logs errors on failed flow starts instead of swallowing them', async () => {
    const engine = mockEngine(() => true);
    const logger = silentLogger();
    const flow = scheduledFlow('broken-flow', { cron: 'every:1h' });
    const db = planeDb([dueRow(flow)]);
    const scheduler = createFlowScheduler({
      db,
      registry: registryOf(flow),
      engine: engine as any,
      logger,
    });

    const triggered = await scheduler.poll();
    expect(triggered).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(
      'Scheduler failed to start flow "broken-flow"',
      expect.objectContaining({
        flowName: 'broken-flow',
        error: 'engine failure',
      }),
    );
    // The failed schedule is not advanced: it stays due for the next poll.
    expect(db.tx.update).not.toHaveBeenCalled();
    expect(engine.announceExecution).not.toHaveBeenCalled();
    expect(engine.wake).not.toHaveBeenCalled();
  });

  it('isolates a failing schedule from the others due on the same plane', async () => {
    const engine = mockEngine((flowName) => flowName === 'broken-flow');
    const logger = silentLogger();
    const broken = scheduledFlow('broken-flow', { cron: 'every:1h' });
    const healthy = scheduledFlow('healthy-flow', { cron: 'every:1h' });
    const db = planeDb([dueRow(broken, { id: 's1' }), dueRow(healthy, { id: 's2' })]);
    const scheduler = createFlowScheduler({
      db,
      registry: registryOf(broken, healthy),
      engine: engine as any,
      logger,
    });

    expect(await scheduler.poll()).toBe(1);
    // The shared savepoint of the batch, which the broken one rolls back, then one for each.
    expect(db.tx.transaction).toHaveBeenCalledTimes(3);
    expect(engine.wake).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Scheduler failed to start flow "broken-flow"',
      expect.objectContaining({ scheduleId: 's1', error: 'engine failure' }),
    );
  });

  it('skips rows whose flow is not registered or whose definition drifted', async () => {
    const engine = mockEngine();
    const logger = silentLogger();
    const flow = scheduledFlow('daily-report', { cron: 'every:24h' });
    const db = planeDb([
      dueRow(flow, { definitionHash: 'stale' }),
      { ...dueRow(flow, { id: 's2' }), flowName: 'unregistered' },
    ]);
    const scheduler = createFlowScheduler({
      db,
      registry: registryOf(flow),
      engine: engine as any,
      logger,
    });

    expect(await scheduler.poll()).toBe(0);
    expect(engine.createExecution).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'Schedule requires reconciliation',
      expect.objectContaining({ flowName: 'daily-report', reason: 'definition_drift' }),
    );
  });

  it('starts and stops the polling timer', async () => {
    const scheduler = createFlowScheduler({
      db: planeDb(),
      registry: new FlowRegistry(),
      engine: mockEngine() as any,
    });

    expect(scheduler.isRunning).toBe(false);
    scheduler.start();
    expect(scheduler.isRunning).toBe(true);
    await scheduler.stop();
    expect(scheduler.isRunning).toBe(false);
  });

  it('polls each resolved tenant database and starts with that tenant on auth', async () => {
    const engine = mockEngine();
    const dailyA = scheduledFlow('daily-a', { cron: 'every:24h' });
    const dailyB = scheduledFlow('daily-b', { cron: 'every:24h' });
    const pool = planeDb([dueRow(dailyA, { id: 'pool' })]);
    const tenantA = planeDb([dueRow(dailyA, { id: 'a1' })]);
    const tenantB = planeDb([dueRow(dailyB, { id: 'b1' })]);

    const scheduler = createFlowScheduler({
      db: pool,
      registry: registryOf(dailyA, dailyB),
      engine: engine as any,
      resolver: tenantResolver({ 'tenant-a': tenantA, 'tenant-b': tenantB }),
      listTenantRefs: async () => ['tenant-a', 'tenant-b'],
    });

    const triggered = await scheduler.poll();
    expect(triggered).toBe(2);
    expect(engine.createExecution).toHaveBeenCalledWith(
      tenantA.tx,
      'daily-a',
      {},
      expect.objectContaining({ tenantId: 'tenant-a' }),
      expect.objectContaining({ scheduleId: 'a1' }),
    );
    expect(engine.createExecution).toHaveBeenCalledWith(
      tenantB.tx,
      'daily-b',
      {},
      expect.objectContaining({ tenantId: 'tenant-b' }),
      expect.objectContaining({ scheduleId: 'b1' }),
    );
    expect(engine.announceExecution).toHaveBeenCalledWith(
      expect.objectContaining({ flowName: 'daily-a' }),
      { store: tenantA, auth: expect.objectContaining({ tenantId: 'tenant-a' }) },
    );
    expect(pool.transaction).not.toHaveBeenCalled();
  });

  it('keeps spine-scheduled flows on the pool and tenant-scheduled ones on the planes', async () => {
    const engine = mockEngine();
    const nightlySpine = scheduledFlow('nightly-spine', { cron: 'every:24h', plane: 'spine' });
    const hourlyTenant = scheduledFlow('hourly-tenant', { cron: 'every:1h' });
    // A row left on the wrong plane (the tenant flow's row on the pool) is not started.
    const pool = planeDb([dueRow(nightlySpine, { id: 'p1' }), dueRow(hourlyTenant, { id: 'p2' })]);
    const tenantA = planeDb([dueRow(hourlyTenant, { id: 'a1' })]);
    const scheduler = createFlowScheduler({
      db: pool,
      registry: registryOf(nightlySpine, hourlyTenant),
      engine: engine as any,
      resolver: tenantResolver({ 'tenant-a': tenantA }),
      listTenantRefs: async () => ['tenant-a'],
    });
    const triggered = await scheduler.poll();
    expect(triggered).toBe(2);
    expect(engine.createExecution).toHaveBeenCalledTimes(2);
    expect(engine.createExecution).toHaveBeenCalledWith(
      pool.tx,
      'nightly-spine',
      {},
      expect.not.objectContaining({ tenantId: 'tenant-a' }),
      expect.objectContaining({ scheduleId: 'p1' }),
    );
    expect(engine.createExecution).toHaveBeenCalledWith(
      tenantA.tx,
      'hourly-tenant',
      {},
      expect.objectContaining({ tenantId: 'tenant-a' }),
      expect.objectContaining({ scheduleId: 'a1' }),
    );
  });

  it('creates tenant-plane executions on the pool under tenantExecutions pool', async () => {
    const engine = mockEngine();
    const hourlyTenant = scheduledFlow('hourly-tenant', { cron: 'every:1h' });
    const pool = planeDb([]);
    const tenantA = planeDb([dueRow(hourlyTenant, { id: 'a1' })]);
    const scheduler = createFlowScheduler({
      db: pool,
      registry: registryOf(hourlyTenant),
      engine: engine as any,
      resolver: tenantResolver({ 'tenant-a': tenantA }),
      listTenantRefs: async () => ['tenant-a'],
      tenantExecutions: 'pool',
    });

    expect(await scheduler.poll()).toBe(1);
    // Tick and execution commit together on the pool; the schedule advances on its plane.
    expect(pool.transaction).toHaveBeenCalledTimes(1);
    expect(pool.tx.insert).toHaveBeenCalledTimes(1);
    expect(tenantA.tx.insert).not.toHaveBeenCalled();
    expect(engine.createExecution).toHaveBeenCalledWith(
      pool.tx,
      'hourly-tenant',
      {},
      expect.objectContaining({ tenantId: 'tenant-a' }),
      expect.objectContaining({ scheduleId: 'a1' }),
    );
    expect(tenantA.tx.update).toHaveBeenCalledTimes(1);
    expect(engine.announceExecution).toHaveBeenCalledWith(
      expect.objectContaining({ flowName: 'hourly-tenant' }),
      { store: pool, auth: expect.objectContaining({ tenantId: 'tenant-a' }) },
    );
  });

  it('creates tenant-plane executions on the pool by default when the engine has no spine dispatch', async () => {
    const engine = mockEngine(undefined, { placesTenantExecutions: false });
    const hourlyTenant = scheduledFlow('hourly-tenant', { cron: 'every:1h' });
    const pool = planeDb([]);
    const tenantA = planeDb([dueRow(hourlyTenant, { id: 'a1' })]);
    const scheduler = createFlowScheduler({
      db: pool,
      registry: registryOf(hourlyTenant),
      engine: engine as any,
      resolver: tenantResolver({ 'tenant-a': tenantA }),
      listTenantRefs: async () => ['tenant-a'],
    });

    expect(await scheduler.poll()).toBe(1);
    // A plain engine claims only from its own db: the run must start there, not on the plane.
    expect(engine.createExecution).toHaveBeenCalledWith(
      pool.tx,
      'hourly-tenant',
      {},
      expect.objectContaining({ tenantId: 'tenant-a' }),
      expect.objectContaining({ scheduleId: 'a1' }),
    );
    expect(tenantA.tx.insert).not.toHaveBeenCalled();
    expect(engine.announceExecution).toHaveBeenCalledWith(
      expect.objectContaining({ flowName: 'hourly-tenant' }),
      { store: pool, auth: expect.objectContaining({ tenantId: 'tenant-a' }) },
    );
  });

  it("refuses to poll tenant planes under 'schedule-plane' without spine dispatch", async () => {
    const engine = mockEngine(undefined, { placesTenantExecutions: false });
    const hourlyTenant = scheduledFlow('hourly-tenant', { cron: 'every:1h' });
    const tenantA = planeDb([dueRow(hourlyTenant, { id: 'a1' })]);
    const scheduler = createFlowScheduler({
      db: planeDb([]),
      registry: registryOf(hourlyTenant),
      engine: engine as any,
      resolver: tenantResolver({ 'tenant-a': tenantA }),
      listTenantRefs: async () => ['tenant-a'],
      tenantExecutions: 'schedule-plane',
    });

    await expect(scheduler.poll()).rejects.toThrow('needs a flow engine with spineDispatch');
    expect(tenantA.transaction).not.toHaveBeenCalled();
    expect(engine.createExecution).not.toHaveBeenCalled();
  });

  it('keeps polling the other planes when a tenant plane fails', async () => {
    const engine = mockEngine();
    const logger = silentLogger();
    const daily = scheduledFlow('daily', { cron: 'every:24h' });
    const tenantA = planeDb([dueRow(daily, { id: 'a1' })]);
    const tenantB = planeDb([]);
    tenantB.transaction.mockRejectedValue(new Error('relation "flow_schedules" does not exist'));
    const scheduler = createFlowScheduler({
      db: planeDb(),
      registry: registryOf(daily),
      engine: engine as any,
      logger,
      resolver: tenantResolver({ 'tenant-a': tenantA, 'tenant-b': tenantB }),
      listTenantRefs: async () => ['tenant-b', 'tenant-a'],
    });

    expect(await scheduler.poll()).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Scheduler could not read schedules on a plane',
      expect.objectContaining({ tenantRef: 'tenant-b' }),
    );
  });

  it('does not start twice', async () => {
    const scheduler = createFlowScheduler({
      db: planeDb(),
      registry: new FlowRegistry(),
      engine: mockEngine() as any,
    });

    scheduler.start();
    scheduler.start(); // should be idempotent
    expect(scheduler.isRunning).toBe(true);
    await scheduler.stop();
  });
});

describe('planMissedSchedule', () => {
  it('starts once and jumps to the next future slot when skip (default)', () => {
    const now = new Date('2025-01-01T00:05:00Z');
    const due = new Date('2025-01-01T00:01:00Z');
    const plan = planMissedSchedule({
      cron: 'every:1m',
      nextRunAt: due,
      now,
      policy: ScheduleCatchUpPolicy.Skip,
    });
    expect(plan.starts).toBe(1);
    expect(plan.slots).toHaveLength(plan.starts);
    expect(plan.slots[0]).toEqual(due);
    expect(plan.nextRunAt.getTime()).toBeGreaterThan(now.getTime());
  });

  it('catch-up starts once per missed slot up to the bound (E6)', () => {
    const now = new Date('2025-01-01T00:05:00Z');
    const due = new Date('2025-01-01T00:01:00Z');
    const plan = planMissedSchedule({
      cron: 'every:1m',
      nextRunAt: due,
      now,
      policy: ScheduleCatchUpPolicy.CatchUp,
      maxCatchUp: 3,
    });
    expect(plan.starts).toBe(3);
    expect(plan.slots).toHaveLength(plan.starts);
    expect(plan.slots.map((slot) => slot.toISOString())).toEqual([
      '2025-01-01T00:01:00.000Z',
      '2025-01-01T00:02:00.000Z',
      '2025-01-01T00:03:00.000Z',
    ]);
    expect(plan.nextRunAt.getTime()).toBeGreaterThan(now.getTime());
  });

  it('does not create an unbounded backlog', () => {
    const now = new Date('2025-01-01T01:00:00Z');
    const due = new Date('2025-01-01T00:00:00Z');
    const plan = planMissedSchedule({
      cron: 'every:1m',
      nextRunAt: due,
      now,
      policy: ScheduleCatchUpPolicy.CatchUp,
      maxCatchUp: 3,
    });
    expect(plan.starts).toBe(3);
    expect(plan.slots).toHaveLength(plan.starts);
    expect(plan.nextRunAt.getTime()).toBeGreaterThan(now.getTime());
  });
});

describe('FlowScheduler missed-schedule catch-up', () => {
  it('starts a flow once per missed tick when catchUpPolicy is catch-up', async () => {
    const engine = mockEngine();
    const flow = scheduledFlow('nightly', { cron: 'every:1m', catchUpPolicy: 'catch-up' });
    const db = planeDb([dueRow(flow, { nextRunAt: new Date(Date.now() - 3 * 60_000) })]);
    const scheduler = createFlowScheduler({
      db,
      registry: registryOf(flow),
      engine: engine as any,
      maxCatchUp: 3,
    });

    const triggered = await scheduler.poll();
    expect(triggered).toBeGreaterThanOrEqual(2);
    expect(triggered).toBeLessThanOrEqual(3);
    expect(engine.createExecution).toHaveBeenCalledTimes(triggered);
    // One durable tick per started slot (in one statement), then one advance of the schedule.
    expect(db.tx.insert).toHaveBeenCalledTimes(1);
    expect(db.tx.insert.mock.results[0]?.value.values.mock.calls[0]?.[0]).toHaveLength(triggered);
    expect(db.tx.update).toHaveBeenCalledTimes(1);
  });
});

/**
 * An engine whose executions are the rows `createExecution` inserts through the transaction it is
 * given, without the engine's compiled definitions, budgets and tenant acceptance.
 */
function insertingEngine(
  registry: FlowRegistry,
  wake: (executionId: string) => Promise<void> = async () => {},
) {
  return {
    wake,
    announceExecution: async () => {},
    createExecution: async (
      store: any,
      flowName: string,
      input: unknown,
      auth: AuthContext,
      opts: FlowStartOptions,
    ) => {
      const flow = registry.get(flowName);
      if (!flow) throw new Error(`Flow "${flowName}" is not registered`);
      return createFlowExecutionRecord(store, flow, input, auth, opts);
    },
  } as any;
}

function expectedDefinitionHash(flow: FlowDefinition): string {
  const schedule = flow.schedule;
  if (!schedule) throw new Error(`Expected flow "${flow.name}" to have a schedule`);
  validateSchedule(schedule, flow.name);
  const until = scheduleEnd(schedule);
  return createHash('sha256')
    .update(
      JSON.stringify({
        name: flow.name,
        schedule: {
          cron: schedule.cron,
          timezone: schedule.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
          overlap: schedule.overlap ?? 'allow',
          firstRun: schedule.firstRun ?? 'immediate',
          ...(schedule.catchUpPolicy ? { catchUpPolicy: schedule.catchUpPolicy } : {}),
          ...(schedule.preserveBacklog ? { preserveBacklog: true } : {}),
          ...(until ? { until: until.toISOString() } : {}),
        },
        steps: flow.steps,
      }),
    )
    .digest('hex');
}

interface MockScheduleRow {
  id: string;
  flowName: string;
  cron: string;
  lastRunAt: Date | null;
  nextRunAt: Date | null;
  enabled: boolean;
  definitionHash: string | null;
  adoptedAt: Date;
  revision: number;
  removed: boolean;
  timezone: string | null;
  overlap: string;
  firstRun: string;
}

interface MockExecutionRow {
  id: string;
  flowName: string;
  status: string;
  scheduleId?: string | null;
  scheduleTickId?: string | null;
  createdAt?: Date;
}

interface MockTickRow {
  id: string;
  scheduleId: string;
  scheduledFor: Date;
  revision: number;
  executionId: string | null;
  outcome: string;
}

function makeScheduledFlow(
  name: string,
  schedule: FlowSchedule,
  input: z.ZodTypeAny = z.object({}),
) {
  return defineFlow({
    name,
    domain: 'ops',
    input,
    steps: [{ name: 'work', type: 'capability', capability: 'ops.work' }],
    schedule,
  });
}

function makeScheduleRow(
  flow: FlowDefinition,
  overrides: Partial<MockScheduleRow> = {},
): MockScheduleRow {
  const schedule = flow.schedule;
  if (!schedule) throw new Error(`Expected flow "${flow.name}" to have a schedule`);
  return {
    id: randomUUID(),
    flowName: flow.name,
    cron: schedule.cron,
    lastRunAt: null,
    nextRunAt: new Date('2026-06-01T11:59:00.000Z'),
    enabled: true,
    definitionHash: expectedDefinitionHash(flow),
    adoptedAt: new Date('2026-01-01T00:00:00.000Z'),
    revision: 1,
    removed: false,
    timezone: schedule.timezone ?? 'UTC',
    overlap: schedule.overlap ?? 'allow',
    firstRun: schedule.firstRun ?? 'immediate',
    ...overrides,
  };
}

function createTransactionalMockDb(options: {
  schedules: MockScheduleRow[];
  now: Date;
  existingTicks?: Array<{ scheduleId: string; scheduledFor: Date }>;
  existingExecutions?: MockExecutionRow[];
  supportsGroupBy?: boolean;
  supportsMultiRowReturning?: boolean;
  disableExecuteAfterClock?: boolean;
  failOn?: 'tickInsert' | 'execInsert' | 'scheduleUpdate';
}) {
  const {
    now,
    supportsGroupBy = true,
    supportsMultiRowReturning = true,
    disableExecuteAfterClock = false,
    failOn,
  } = options;

  let committedSchedules = options.schedules.map((r) => ({ ...r }));
  let committedTicks: MockTickRow[] = (options.existingTicks ?? []).map((t) => ({
    id: randomUUID(),
    scheduleId: t.scheduleId,
    scheduledFor: t.scheduledFor,
    revision: 1,
    executionId: null,
    outcome: 'started',
  }));
  let committedExecutions: MockExecutionRow[] = (options.existingExecutions ?? []).map((e) => ({
    ...e,
  }));

  const stats = {
    clockQueries: 0,
    dueQueries: 0,
    hasRunningSingleQueries: 0,
    hasRunningBatchQueries: 0,
    tickInsertQueries: 0,
    execInsertQueries: 0,
    bulkUpdateQueries: 0,
    singleUpdateQueries: 0,
    executedSql: [] as Array<{ sql: string; params: unknown[] }>,
    capturedWhereSql: [] as Array<{ sql: string; params: unknown[] }>,
  };

  const db = {
    async transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const stagedSchedules = committedSchedules.map((r) => ({ ...r }));
      const stagedTicks = committedTicks.map((t) => ({ ...t }));
      const stagedTickKeys = new Set(
        stagedTicks.map((t) => `${t.scheduleId}:${t.scheduledFor.getTime()}`),
      );
      const stagedExecutions = committedExecutions.map((e) => ({ ...e }));
      const seenIds = new Set<string>();

      const executeFn = async (query: any) => {
        const compiled = dialect.sqlToQuery(query);
        stats.executedSql.push(compiled);
        if (compiled.sql.toLowerCase().includes('clock_timestamp')) {
          stats.clockQueries++;
          if (disableExecuteAfterClock) {
            tx.execute = undefined;
          }
          return [{ now }];
        }
        if (compiled.sql.trim().toLowerCase().startsWith('update')) {
          if (failOn === 'scheduleUpdate') {
            throw new Error('DB_CONNECTION_LOST_ON_UPDATE');
          }
          stats.bulkUpdateQueries++;
          const nowIso = compiled.params[0] as string;
          for (let i = 1; i < compiled.params.length; i += 3) {
            const id = compiled.params[i] as string;
            const updateLastRun = compiled.params[i + 1] as boolean;
            const nextRunIso = compiled.params[i + 2] as string | null;
            const target = stagedSchedules.find((s) => s.id === id);
            if (target) {
              if (updateLastRun) target.lastRunAt = new Date(nowIso);
              target.nextRunAt = nextRunIso ? new Date(nextRunIso) : null;
            }
          }
          return [];
        }
        return [];
      };

      const tx: any = {
        execute: executeFn,
        select() {
          return {
            from() {
              return {
                where(condition: any) {
                  if (condition) {
                    stats.capturedWhereSql.push(dialect.sqlToQuery(condition));
                  }
                  const whereObj: any = {
                    orderBy() {
                      return {
                        limit(n: number) {
                          return {
                            async for() {
                              stats.dueQueries++;
                              const due = stagedSchedules
                                .filter(
                                  (r) =>
                                    r.enabled &&
                                    !r.removed &&
                                    r.nextRunAt !== null &&
                                    r.nextRunAt.getTime() <= now.getTime() &&
                                    !seenIds.has(r.id),
                                )
                                .sort(
                                  (a, b) =>
                                    (a.nextRunAt?.getTime() ?? 0) - (b.nextRunAt?.getTime() ?? 0),
                                )
                                .slice(0, n);
                              for (const r of due) seenIds.add(r.id);
                              return due.map((r) => ({ ...r }));
                            },
                          };
                        },
                      };
                    },
                    async limit() {
                      stats.hasRunningSingleQueries++;
                      const compiled = condition ? dialect.sqlToQuery(condition) : { params: [] };
                      const scheduleId = compiled.params[0] as string;
                      const flowName = compiled.params[1] as string;
                      const adoptedAt = compiled.params[2];
                      const adoptedMs =
                        adoptedAt instanceof Date
                          ? adoptedAt.getTime()
                          : new Date(String(adoptedAt)).getTime();
                      const match = stagedExecutions.find(
                        (e) =>
                          ['created', 'running', 'waiting'].includes(e.status) &&
                          (e.scheduleId === scheduleId ||
                            ((e.scheduleId === null || e.scheduleId === undefined) &&
                              e.flowName === flowName &&
                              (e.createdAt?.getTime() ?? 0) < adoptedMs)),
                      );
                      return match ? [{ id: match.id }] : [];
                    },
                  };
                  if (supportsGroupBy) {
                    whereObj.groupBy = async () => {
                      stats.hasRunningBatchQueries++;
                      const grouped = new Map<
                        string,
                        {
                          scheduleId: string | null;
                          flowName: string;
                          earliestCreatedAt: Date;
                        }
                      >();
                      for (const exec of stagedExecutions) {
                        if (!['created', 'running', 'waiting'].includes(exec.status)) continue;
                        const key = `${exec.scheduleId ?? 'null'}:${exec.flowName}`;
                        const createdAt = exec.createdAt ?? now;
                        const prev = grouped.get(key);
                        if (!prev || createdAt.getTime() < prev.earliestCreatedAt.getTime()) {
                          grouped.set(key, {
                            scheduleId: exec.scheduleId ?? null,
                            flowName: exec.flowName,
                            earliestCreatedAt: createdAt,
                          });
                        }
                      }
                      return Array.from(grouped.values());
                    };
                  }
                  return whereObj;
                },
              };
            },
          };
        },
        insert() {
          return {
            values(vals: any) {
              const isArray = Array.isArray(vals);
              const arr = isArray ? vals : [vals];
              const isTick = arr[0] && 'scheduledFor' in arr[0];
              if (isTick) {
                return {
                  onConflictDoNothing() {
                    if (isArray && !supportsMultiRowReturning) {
                      return {};
                    }
                    return {
                      async returning() {
                        if (failOn === 'tickInsert') {
                          throw new Error('DB_CONNECTION_LOST_ON_TICK');
                        }
                        stats.tickInsertQueries++;
                        const inserted: Array<{ id: string }> = [];
                        for (const v of arr) {
                          const key = `${v.scheduleId}:${v.scheduledFor.getTime()}`;
                          if (stagedTickKeys.has(key)) continue;
                          stagedTickKeys.add(key);
                          stagedTicks.push(v);
                          inserted.push({ id: v.id });
                        }
                        return inserted;
                      },
                    };
                  },
                };
              }
              return (async () => {
                if (failOn === 'execInsert') {
                  throw new Error('DB_CONNECTION_LOST_ON_EXEC');
                }
                stats.execInsertQueries++;
                for (const v of arr) {
                  stagedExecutions.push({ ...v, createdAt: now });
                }
                return arr;
              })();
            },
          };
        },
        update() {
          return {
            set(patch: Record<string, unknown>) {
              return {
                async where(condition: any) {
                  if (failOn === 'scheduleUpdate') {
                    throw new Error('DB_CONNECTION_LOST_ON_UPDATE');
                  }
                  stats.singleUpdateQueries++;
                  const compiled = dialect.sqlToQuery(condition);
                  const id = compiled.params[0] as string;
                  const target = stagedSchedules.find((s) => s.id === id);
                  if (target) {
                    if ('lastRunAt' in patch) target.lastRunAt = patch.lastRunAt as Date | null;
                    if ('nextRunAt' in patch) target.nextRunAt = patch.nextRunAt as Date | null;
                  }
                  return [];
                },
              };
            },
          };
        },
      };

      // A savepoint: what `nested` staged goes when it throws.
      tx.transaction = async (nested: (savepoint: unknown) => Promise<unknown>) => {
        const schedulesBefore = stagedSchedules.map((r) => ({ ...r }));
        const ticksBefore = stagedTicks.length;
        const executionsBefore = stagedExecutions.length;
        try {
          return await nested(tx);
        } catch (error) {
          stagedSchedules.splice(0, stagedSchedules.length, ...schedulesBefore);
          for (const tick of stagedTicks.splice(ticksBefore)) {
            stagedTickKeys.delete(`${tick.scheduleId}:${tick.scheduledFor.getTime()}`);
          }
          stagedExecutions.splice(executionsBefore);
          throw error;
        }
      };

      const res = await fn(tx);
      // Commit only if fn resolved without throwing
      committedSchedules = stagedSchedules;
      committedTicks = stagedTicks;
      committedExecutions = stagedExecutions;
      return res;
    },
  };

  return {
    db,
    stats,
    get schedules() {
      return committedSchedules;
    },
    get ticks() {
      return committedTicks;
    },
    get executions() {
      return committedExecutions;
    },
  };
}

describe('batched runPoll() and SQL verification', () => {
  it('compiles valid PostgreSQL bulk UPDATE ... FROM (VALUES ...) SQL with typed casts and nulls', () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const id1 = '00000000-0000-4000-8000-000000000001';
    const id2 = '00000000-0000-4000-8000-000000000002';
    const next1 = new Date('2026-06-01T12:01:00.000Z');

    const query = buildBulkScheduleUpdateSql(
      [
        { id: id1, updateLastRun: true, nextRunAt: next1 },
        { id: id2, updateLastRun: false, nextRunAt: null },
      ],
      now,
    );
    const compiled = dialect.sqlToQuery(query);
    expect(compiled.sql).toBe(
      'UPDATE "flow_schedules" AS s SET "last_run_at" = CASE WHEN v.update_last_run THEN $1::timestamptz ELSE s."last_run_at" END, "next_run_at" = v.next_run_at FROM (VALUES ($2::uuid, $3::boolean, $4::timestamptz), ($5::uuid, $6::boolean, $7::timestamptz)) AS v(id, update_last_run, next_run_at) WHERE s."id" = v.id',
    );
    expect(compiled.params).toEqual([
      '2026-06-01T12:00:00.000Z',
      id1,
      true,
      '2026-06-01T12:01:00.000Z',
      id2,
      false,
      null,
    ]);
  });

  it('batches the ticks and advances of 50 due schedules into one statement each', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const registry = new FlowRegistry();
    const schedules: MockScheduleRow[] = [];
    for (let i = 0; i < 50; i++) {
      const flow = makeScheduledFlow(`batch-allow-${i}`, {
        cron: 'every:1m',
        timezone: 'UTC',
        overlap: 'allow',
      });
      registry.register(flow);
      schedules.push(makeScheduleRow(flow));
    }

    const mock = createTransactionalMockDb({ schedules, now });
    const wakes: string[] = [];
    const scheduler = createFlowScheduler({
      db: mock.db as any,
      registry,
      engine: insertingEngine(
        registry,
        vi.fn(async (id: string) => {
          wakes.push(id);
        }),
      ),
    });

    const count = await scheduler.poll();
    expect(count).toBe(50);
    expect(wakes).toHaveLength(50);
    expect(mock.ticks).toHaveLength(50);
    expect(mock.executions).toHaveLength(50);
    expect(mock.stats.clockQueries).toBe(1);
    // 50 due schedules fills batch 1 (50), so the multi-batch poll checks once more and finds 0.
    expect(mock.stats.dueQueries).toBe(2);
    expect(mock.stats.hasRunningBatchQueries).toBe(0);
    expect(mock.stats.tickInsertQueries).toBe(1);
    // Executions are created through the engine, one by one.
    expect(mock.stats.execInsertQueries).toBe(50);
    expect(mock.stats.bulkUpdateQueries).toBe(1);
    expect(mock.stats.singleUpdateQueries).toBe(0);
    expect(mock.schedules.every((s) => s.lastRunAt?.getTime() === now.getTime())).toBe(true);
    expect(
      mock.schedules.every(
        (s) => s.nextRunAt?.getTime() === new Date('2026-06-01T12:01:00.000Z').getTime(),
      ),
    ).toBe(true);
  });

  it('handles partial ON CONFLICT DO NOTHING in the middle of a 50-schedule batch without creating executions or wakes for conflicted ticks', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const dueAt = new Date('2026-06-01T11:59:00.000Z');
    const registry = new FlowRegistry();
    const schedules: MockScheduleRow[] = [];
    for (let i = 0; i < 50; i++) {
      const flow = makeScheduledFlow(`conflict-flow-${i}`, {
        cron: 'every:1m',
        timezone: 'UTC',
        overlap: 'allow',
      });
      registry.register(flow);
      schedules.push(makeScheduleRow(flow, { nextRunAt: dueAt }));
    }

    const conflictedIndices = [0, 24, 25, 49];
    const conflictedSchedules = conflictedIndices.map((idx) => {
      const row = schedules[idx];
      if (!row) throw new Error(`Missing schedule at index ${idx}`);
      return row;
    });
    const conflictedIds = new Set(conflictedSchedules.map((row) => row.id));
    const existingTicks = conflictedSchedules.map((row) => ({
      scheduleId: row.id,
      scheduledFor: dueAt,
    }));

    const mock = createTransactionalMockDb({ schedules, now, existingTicks });
    const wokenIds: string[] = [];
    const scheduler = createFlowScheduler({
      db: mock.db as any,
      registry,
      engine: insertingEngine(
        registry,
        vi.fn(async (id: string) => {
          wokenIds.push(id);
        }),
      ),
    });

    const started = await scheduler.poll();
    expect(started).toBe(46);
    expect(mock.executions).toHaveLength(46);
    expect(wokenIds).toHaveLength(46);
    for (const exec of mock.executions) {
      expect(exec.scheduleId).toBeDefined();
      expect(conflictedIds.has(exec.scheduleId ?? '')).toBe(false);
    }
    expect(new Set(wokenIds)).toEqual(new Set(mock.executions.map((e) => e.id)));
  });

  it('handles overlap: skip with 3 catch-up slots for active, idle, and legacy adoptedAt schedules in 1 batched query', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const overdue = new Date('2026-06-01T11:56:00.000Z'); // 3 catch-up slots: 11:56, 11:57, 11:58
    const adoptedAt = new Date('2026-05-01T00:00:00.000Z');
    const registry = new FlowRegistry();

    const skipSchedule: FlowSchedule = {
      cron: 'every:1m',
      timezone: 'UTC',
      overlap: 'skip',
      catchUpPolicy: 'catch-up',
    };
    const flowA = makeScheduledFlow('skip-already-running', skipSchedule);
    const flowB = makeScheduledFlow('skip-idle', skipSchedule);
    const flowC = makeScheduledFlow('skip-legacy-before-adopted', skipSchedule);
    const flowD = makeScheduledFlow('skip-legacy-after-adopted', skipSchedule);
    for (const f of [flowA, flowB, flowC, flowD]) registry.register(f);

    const rowA = makeScheduleRow(flowA, { nextRunAt: overdue, adoptedAt });
    const rowB = makeScheduleRow(flowB, { nextRunAt: overdue, adoptedAt });
    const rowC = makeScheduleRow(flowC, { nextRunAt: overdue, adoptedAt });
    const rowD = makeScheduleRow(flowD, { nextRunAt: overdue, adoptedAt });

    const mock = createTransactionalMockDb({
      schedules: [rowA, rowB, rowC, rowD],
      now,
      existingExecutions: [
        // Schedule A has a direct running execution
        { id: randomUUID(), flowName: flowA.name, status: 'running', scheduleId: rowA.id },
        // Schedule C has a legacy execution (scheduleId null) created BEFORE adoptedAt
        {
          id: randomUUID(),
          flowName: flowC.name,
          status: 'waiting',
          scheduleId: null,
          createdAt: new Date('2026-04-01T00:00:00.000Z'),
        },
        // Schedule D has a legacy execution created AFTER adoptedAt (must NOT block D)
        {
          id: randomUUID(),
          flowName: flowD.name,
          status: 'running',
          scheduleId: null,
          createdAt: new Date('2026-05-15T00:00:00.000Z'),
        },
      ],
    });

    const wokenIds: string[] = [];
    const scheduler = createFlowScheduler({
      db: mock.db as any,
      registry,
      engine: insertingEngine(
        registry,
        vi.fn(async (id: string) => {
          wokenIds.push(id);
        }),
      ),
    });

    const started = await scheduler.poll();
    // Only B (slot 1) and D (slot 1) start; A and C skip all 3 slots; B & D skip slots 2-3
    expect(started).toBe(2);
    expect(wokenIds).toHaveLength(2);
    expect(mock.stats.hasRunningBatchQueries).toBe(1);
    expect(mock.stats.hasRunningSingleQueries).toBe(0);
    expect(mock.stats.tickInsertQueries).toBe(1);
    expect(mock.stats.execInsertQueries).toBe(2);
    expect(mock.stats.bulkUpdateQueries).toBe(1);

    const ticksFor = (id: string) =>
      mock.ticks.filter((t) => t.scheduleId === id).map((t) => t.outcome);
    expect(ticksFor(rowA.id)).toEqual(['skipped_overlap', 'skipped_overlap', 'skipped_overlap']);
    expect(ticksFor(rowB.id)).toEqual(['started', 'skipped_overlap', 'skipped_overlap']);
    expect(ticksFor(rowC.id)).toEqual(['skipped_overlap', 'skipped_overlap', 'skipped_overlap']);
    expect(ticksFor(rowD.id)).toEqual(['started', 'skipped_overlap', 'skipped_overlap']);

    // Verify the compiled WHERE clause includes both scheduleId and legacy flowName+adoptedAt matching
    const batchWhereSql = mock.stats.capturedWhereSql.find((q) =>
      q.sql.includes('"flow_executions"."schedule_id"'),
    );
    expect(batchWhereSql?.sql).toContain('"flow_executions"."schedule_id" in');
    expect(batchWhereSql?.sql).toContain('"flow_executions"."schedule_id" is null');
    expect(batchWhereSql?.sql).toContain('"flow_executions"."flow_name" in');
    expect(batchWhereSql?.sql).toContain('"flow_executions"."created_at" <');
  });

  it('does not let >50 blocked oneAtATime schedules starve ready schedules behind them', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const registry = new FlowRegistry();
    const schedules: MockScheduleRow[] = [];
    const existingExecutions: MockExecutionRow[] = [];

    for (let i = 0; i < 55; i++) {
      const flow = makeScheduledFlow(`blocked-${i}`, {
        cron: 'every:1m',
        timezone: 'UTC',
        overlap: 'skip',
        catchUpPolicy: 'catch-up',
        preserveBacklog: true,
      });
      registry.register(flow);
      const row = makeScheduleRow(flow, {
        nextRunAt: new Date(now.getTime() - (100 - i) * 1000),
      });
      schedules.push(row);
      existingExecutions.push({
        id: randomUUID(),
        flowName: flow.name,
        status: 'running',
        scheduleId: row.id,
      });
    }

    const readyFlow = makeScheduledFlow('ready-behind-blocked', {
      cron: 'every:1m',
      timezone: 'UTC',
      overlap: 'allow',
    });
    registry.register(readyFlow);
    const readyRow = makeScheduleRow(readyFlow, {
      nextRunAt: new Date(now.getTime() - 1000),
    });
    schedules.push(readyRow);

    const mock = createTransactionalMockDb({ schedules, now, existingExecutions });
    const scheduler = createFlowScheduler({
      db: mock.db as any,
      registry,
      engine: insertingEngine(registry),
    });

    const started = await scheduler.poll();
    expect(started).toBe(1);
    expect(mock.stats.dueQueries).toBe(2);
    expect(mock.ticks).toHaveLength(1);
    expect(mock.ticks[0]?.scheduleId).toBe(readyRow.id);
  });

  it('isolates dropped Redis errors during bounded concurrent engine.wake() without losing committed executions', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const registry = new FlowRegistry();
    const schedules: MockScheduleRow[] = [];
    for (let i = 0; i < 40; i++) {
      const flow = makeScheduledFlow(`wake-flow-${i}`, {
        cron: 'every:1m',
        timezone: 'UTC',
        overlap: 'allow',
      });
      registry.register(flow);
      schedules.push(makeScheduleRow(flow));
    }

    const mock = createTransactionalMockDb({ schedules, now });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    let inFlight = 0;
    let maxInFlight = 0;
    let callIdx = 0;
    const succeeded: string[] = [];

    const scheduler = createFlowScheduler({
      db: mock.db as any,
      registry,
      logger,
      engine: insertingEngine(
        registry,
        vi.fn(async (id: string) => {
          const myIdx = callIdx++;
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          await new Promise((resolve) => setTimeout(resolve, 2));
          inFlight--;
          if (myIdx % 3 === 0) {
            throw new Error('ECONNRESET: Redis dropped');
          }
          succeeded.push(id);
        }),
      ),
    });

    const count = await scheduler.poll();
    expect(count).toBe(40);
    expect(mock.executions).toHaveLength(40);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(16);
    expect(logger.error).toHaveBeenCalledTimes(14); // indices 0,3,6,...,39 -> 14 failures
    expect(succeeded).toHaveLength(26);
    expect(logger.error).toHaveBeenCalledWith(
      'Scheduled execution persisted; wake awaits database reconciliation',
      { executionId: expect.any(String) },
    );
  });

  it.each([
    'tickInsert',
    'execInsert',
    'scheduleUpdate',
  ] as const)('rolls back cleanly and emits zero wakes when DB drops during %s', async (failOn) => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const registry = new FlowRegistry();
    const schedules: MockScheduleRow[] = [];
    for (let i = 0; i < 10; i++) {
      const flow = makeScheduledFlow(`drop-${failOn}-${i}`, {
        cron: 'every:1m',
        timezone: 'UTC',
      });
      registry.register(flow);
      schedules.push(makeScheduleRow(flow));
    }

    const mock = createTransactionalMockDb({ schedules, now, failOn });
    const wake = vi.fn(async () => {});
    const logger = silentLogger();
    const scheduler = createFlowScheduler({
      db: mock.db as any,
      registry,
      logger,
      engine: insertingEngine(registry, wake),
    });

    // Each schedule fails in its own savepoint after the shared one did, and stays due.
    expect(await scheduler.poll()).toBe(0);
    expect(logger.error).toHaveBeenCalledTimes(10);
    expect(logger.error).toHaveBeenCalledWith(
      `Scheduler failed to start flow "drop-${failOn}-0"`,
      expect.objectContaining({ error: expect.stringContaining('DB_CONNECTION_LOST') }),
    );
    expect(wake).not.toHaveBeenCalled();
    expect(mock.ticks).toHaveLength(0);
    expect(mock.executions).toHaveLength(0);
    expect(mock.schedules.every((s) => s.lastRunAt === null)).toBe(true);
  });

  it('starts the rest of the batch when a flow fails input validation', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const registry = new FlowRegistry();
    const goodFlow = makeScheduledFlow('good-input-flow', { cron: 'every:1m', timezone: 'UTC' });
    const badFlow = makeScheduledFlow(
      'bad-input-flow',
      { cron: 'every:1m', timezone: 'UTC' },
      z.object({ requiredField: z.string() }),
    );
    registry.register(goodFlow);
    registry.register(badFlow);

    const mock = createTransactionalMockDb({
      schedules: [makeScheduleRow(goodFlow), makeScheduleRow(badFlow)],
      now,
    });
    const wake = vi.fn(async () => {});
    const logger = silentLogger();
    const scheduler = createFlowScheduler({
      db: mock.db as any,
      registry,
      logger,
      engine: insertingEngine(registry, wake),
    });

    expect(await scheduler.poll()).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Scheduler failed to start flow "bad-input-flow"',
      expect.objectContaining({ error: expect.stringContaining('invalid input') }),
    );
    expect(wake).toHaveBeenCalledTimes(1);
    expect(mock.ticks).toHaveLength(1);
    expect(mock.executions.map((row) => row.flowName)).toEqual(['good-input-flow']);
    // The failed schedule keeps its due time and is tried again by the next poll.
    const bad = mock.schedules.find((row) => row.flowName === 'bad-input-flow');
    expect(bad?.lastRunAt).toBeNull();
    expect(bad?.nextRunAt?.getTime()).toBeLessThan(now.getTime());
  });

  it('falls back cleanly on minimal unit-test mocks without tx.execute, .groupBy(), or multi-row .returning()', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const overdue = new Date('2026-06-01T11:57:00.000Z');
    const registry = new FlowRegistry();
    const schedules: MockScheduleRow[] = [];
    for (let i = 0; i < 4; i++) {
      const flow = makeScheduledFlow(`fallback-flow-${i}`, {
        cron: 'every:1m',
        timezone: 'UTC',
        overlap: 'skip',
        catchUpPolicy: 'catch-up',
      });
      registry.register(flow);
      schedules.push(makeScheduleRow(flow, { nextRunAt: overdue }));
    }

    const mock = createTransactionalMockDb({
      schedules,
      now,
      supportsGroupBy: false,
      supportsMultiRowReturning: false,
      disableExecuteAfterClock: true,
    });
    const wake = vi.fn(async () => {});
    const scheduler = createFlowScheduler({
      db: mock.db as any,
      registry,
      engine: insertingEngine(registry, wake),
    });

    const started = await scheduler.poll();
    expect(started).toBe(4);
    expect(wake).toHaveBeenCalledTimes(4);
    expect(mock.ticks).toHaveLength(12); // 4 started + 8 skipped_overlap
    expect(mock.executions).toHaveLength(4);
    expect(mock.stats.hasRunningBatchQueries).toBe(0);
    expect(mock.stats.hasRunningSingleQueries).toBe(4);
    expect(mock.stats.tickInsertQueries).toBe(12);
    expect(mock.stats.bulkUpdateQueries).toBe(0);
    expect(mock.stats.singleUpdateQueries).toBe(4);
  });

  it('updateSchedulesBatch falls back to Drizzle tx.update when tx.execute is absent and preserves lastRunAt when updateLastRun is false', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const next1 = new Date('2026-06-01T12:01:00.000Z');
    const sets: Record<string, unknown>[] = [];
    const whereCalls: unknown[] = [];
    const txWithoutExecute = {
      update(table: unknown) {
        expect(table).toBe(flowSchedulesTable);
        return {
          set(patch: Record<string, unknown>) {
            sets.push(patch);
            return {
              async where(cond: unknown) {
                whereCalls.push(cond);
                return [];
              },
            };
          },
        };
      },
    };

    await updateSchedulesBatch(
      txWithoutExecute as any,
      [
        { id: '00000000-0000-4000-8000-000000000001', updateLastRun: true, nextRunAt: next1 },
        { id: '00000000-0000-4000-8000-000000000002', updateLastRun: false, nextRunAt: null },
      ],
      now,
    );

    expect(whereCalls).toHaveLength(2);
    expect(sets).toEqual([{ lastRunAt: now, nextRunAt: next1 }, { nextRunAt: null }]);
  });

  it('caches definitionHash for frozen defineFlow objects while recomputing for mutated unfrozen flows', async () => {
    const now = new Date('2026-06-01T12:00:00.000Z');
    const registry = new FlowRegistry();
    const frozenFlow = makeScheduledFlow('frozen-cached-flow', {
      cron: 'every:1m',
      timezone: 'UTC',
    });
    const mutableFlow: FlowDefinition = {
      name: 'mutable-flow',
      domain: 'ops',
      input: z.object({}),
      steps: [{ name: 'step', type: 'capability', capability: 'ops.work' }],
      schedule: { cron: 'every:1m', timezone: 'UTC' },
    };
    registry.register(frozenFlow);
    registry.register(mutableFlow);

    const rowFrozen = makeScheduleRow(frozenFlow);
    const rowMutable = makeScheduleRow(mutableFlow);
    const mock = createTransactionalMockDb({ schedules: [rowFrozen, rowMutable], now });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const scheduler = createFlowScheduler({
      db: mock.db as any,
      registry,
      logger,
      engine: insertingEngine(registry),
    });

    // Mutate the unfrozen flow's cron -> must detect definition_drift instead of hitting a stale cache
    (mutableFlow.schedule as { cron: string }).cron = 'every:5m';

    const started = await scheduler.poll();
    expect(started).toBe(1);
    expect(mock.executions).toHaveLength(1);
    expect(mock.executions[0]?.flowName).toBe('frozen-cached-flow');
    expect(logger.warn).toHaveBeenCalledWith('Schedule requires reconciliation', {
      flowName: 'mutable-flow',
      reason: 'definition_drift',
    });
  });
});

describe('scheduler batching and drain behavior', () => {
  it('does nothing when polled after stop(), until it is started again', async () => {
    const flow = scheduledFlow('stopped-flow', { cron: 'every:1h' });
    const db = planeDb([dueRow(flow)]);
    const scheduler = createFlowScheduler({
      db,
      registry: registryOf(flow),
      engine: mockEngine() as any,
    });
    await scheduler.stop();
    expect(await scheduler.poll()).toBe(0);
    expect(db.transaction).not.toHaveBeenCalled();
    scheduler.start();
    expect(await scheduler.poll()).toBe(1);
    await scheduler.stop();
  });

  it('batch-inserts schedules in a single INSERT during initial syncSchedules()', async () => {
    const registry = new FlowRegistry();
    for (let i = 0; i < 25; i++) {
      registry.register(
        defineFlow({
          name: `batch-flow-${i}`,
          domain: 'test',
          input: z.object({}),
          schedule: { cron: `${i} * * * *`, timezone: 'UTC' },
          steps: [{ name: 'step_1', type: FlowStepType.Capability }],
        }),
      );
    }
    const insertedBatches: unknown[][] = [];
    const db = {
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx: any = {
          transaction: (nested: (savepoint: unknown) => Promise<unknown>) => nested(tx),
          execute: vi.fn(async () => [{ now: new Date('2026-01-01T00:00:00Z') }]),
          select: vi.fn(() => ({ from: vi.fn(async () => []) })),
          insert: vi.fn(() => ({
            values: vi.fn((vals: unknown) => {
              const arr = Array.isArray(vals) ? vals : [vals];
              insertedBatches.push(arr);
              const returning = vi.fn(async () => arr.map((_, idx) => ({ id: `id-${idx}` })));
              return { onConflictDoNothing: vi.fn(() => ({ returning })), returning };
            }),
          })),
        };
        return fn(tx);
      }),
    };

    const scheduler = createFlowScheduler({
      db: db as any,
      registry,
      engine: { wake: vi.fn() } as any,
    });
    const count = await scheduler.syncSchedules();
    expect(count).toBe(25);
    expect(insertedBatches).toHaveLength(1);
    expect(insertedBatches[0]).toHaveLength(25);
  });

  it('drains more than 50 due schedules across consecutive batches in a single poll()', async () => {
    const total = 120;
    const registry = new FlowRegistry();
    const rows = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < total; i++) {
      const name = `due-flow-${i}`;
      registry.register(
        defineFlow({
          name,
          domain: 'test',
          input: z.object({}),
          schedule: { cron: `${i % 60} * * * *`, timezone: 'UTC', firstRun: 'immediate' },
          steps: [{ name: 'step_1', type: FlowStepType.Capability }],
        }),
      );
    }

    let txCount = 0;
    const db = {
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        txCount++;
        const seenInTx = new Set<string>();
        const tx: any = {
          transaction: (nested: (savepoint: unknown) => Promise<unknown>) => nested(tx),
          execute: vi.fn(async (query?: SQL) => {
            if (query) {
              const compiled = dialect.sqlToQuery(query);
              if (compiled.sql.startsWith('UPDATE ')) {
                // params: [nowIso, id1, updateLastRun1, nextRunAt1, id2, ...]
                const byId = new Map<string, Record<string, unknown>>();
                for (const r of rows.values()) byId.set(r.id as string, r);
                for (let i = 1; i + 2 < compiled.params.length; i += 3) {
                  const id = compiled.params[i] as string;
                  const nextIso = compiled.params[i + 2] as string | null;
                  const row = byId.get(id);
                  if (row) row.nextRunAt = nextIso ? new Date(nextIso) : null;
                }
                return [];
              }
            }
            return [{ now: new Date('2026-01-01T12:00:00Z') }];
          }),
          select: vi.fn(() => ({
            from: vi.fn(() => {
              const all = () => Promise.resolve(Array.from(rows.values()));
              return {
                then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
                  all().then(res, rej),
                where: vi.fn(() => ({
                  orderBy: vi.fn(() => ({
                    limit: vi.fn((lim: number) => ({
                      for: vi.fn(async () => {
                        const due: Record<string, unknown>[] = [];
                        for (const row of rows.values()) {
                          if (
                            !seenInTx.has(row.id as string) &&
                            row.nextRunAt instanceof Date &&
                            row.nextRunAt.getTime() <= Date.parse('2026-01-01T12:00:00Z')
                          ) {
                            due.push(row);
                            seenInTx.add(row.id as string);
                            if (due.length >= lim) break;
                          }
                        }
                        return due;
                      }),
                    })),
                  })),
                })),
              };
            }),
          })),
          insert: vi.fn(() => ({
            values: vi.fn((vals: unknown) => {
              const arr = (Array.isArray(vals) ? vals : [vals]) as Record<string, unknown>[];
              const ret: Array<{ id: string }> = [];
              for (const v of arr) {
                if (typeof v.flowName === 'string' && typeof v.cron === 'string') {
                  const id = `sched-${rows.size}`;
                  rows.set(v.flowName, {
                    id,
                    enabled: true,
                    removed: false,
                    revision: 1,
                    adoptedAt: new Date('2026-01-01T00:00:00Z'),
                    ...v,
                  });
                  ret.push({ id });
                } else {
                  ret.push({ id: (v.id as string) ?? 'tick-1' });
                }
              }
              const p = Promise.resolve(ret);
              const withRet = Object.assign(p, { returning: () => p });
              return Object.assign(withRet, { onConflictDoNothing: () => withRet });
            }),
          })),
          update: vi.fn(() => ({
            set: vi.fn((vals: Record<string, unknown>) => ({
              where: vi.fn(async () => {
                // Advance the first still-due row
                for (const row of rows.values()) {
                  if (
                    row.nextRunAt instanceof Date &&
                    row.nextRunAt.getTime() <= Date.parse('2026-01-01T12:00:00Z')
                  ) {
                    row.nextRunAt = vals.nextRunAt;
                    break;
                  }
                }
              }),
            })),
          })),
        };
        return fn(tx);
      }),
    };

    const wake = vi.fn(async () => {});
    const scheduler = createFlowScheduler({
      db: db as any,
      registry,
      engine: insertingEngine(registry, wake),
    });
    await scheduler.syncSchedules();
    for (const row of rows.values()) {
      row.nextRunAt = new Date('2026-01-01T11:00:00Z');
    }

    const txBeforePoll = txCount;
    const started = await scheduler.poll();
    expect(started).toBe(total);
    expect(wake).toHaveBeenCalledTimes(total);
    // 120 schedules drained in 3 transactions (50 + 50 + 20) in a single poll()
    expect(txCount - txBeforePoll).toBe(3);
  });

  it('enforces maxCatchUp per schedule across multi-batch polls with >=50 preserveBacklog schedules', async () => {
    const totalSchedules = 60;
    const maxCatchUp = 2;
    const overdueTicks = 5;
    const HOUR = 3_600_000;
    const nowMs = Date.parse('2026-01-02T12:00:00Z');
    const firstDueMs = nowMs - (overdueTicks - 1) * HOUR;

    const registry = new FlowRegistry();
    const rows = new Map<string, Record<string, unknown>>();
    const startedPerSchedule = new Map<string, number>();

    for (let i = 0; i < totalSchedules; i++) {
      const name = `backlog-flow-${i}`;
      registry.register(
        defineFlow({
          name,
          domain: 'test',
          input: z.object({}),
          schedule: {
            cron: 'every:1h',
            timezone: 'UTC',
            catchUpPolicy: ScheduleCatchUpPolicy.CatchUp,
            preserveBacklog: true,
          },
          steps: [{ name: 'step_1', type: FlowStepType.Capability }],
        }),
      );
    }

    const db = {
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx: any = {
          transaction: (nested: (savepoint: unknown) => Promise<unknown>) => nested(tx),
          execute: vi.fn(async (query?: SQL) => {
            if (query) {
              const compiled = dialect.sqlToQuery(query);
              if (compiled.sql.startsWith('UPDATE ')) {
                for (let i = 1; i + 2 < compiled.params.length; i += 3) {
                  const id = compiled.params[i] as string;
                  const nextIso = compiled.params[i + 2] as string | null;
                  const row = rows.get(id);
                  if (row) row.nextRunAt = nextIso ? new Date(nextIso) : null;
                }
                return [];
              }
            }
            return [{ now: new Date(nowMs) }];
          }),
          select: vi.fn(() => ({
            from: vi.fn(() => {
              const all = () => Promise.resolve(Array.from(rows.values()));
              return {
                then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
                  all().then(res, rej),
                where: vi.fn((whereSql: SQL) => {
                  const { sql, params } = dialect.sqlToQuery(whereSql);
                  // Extract IDs excluded via `not in (...)`
                  const excluded = new Set<string>();
                  const notInMatch = sql.match(/"flow_schedules"\."id" not in \(([^)]+)\)/);
                  if (notInMatch?.[1]) {
                    for (const ref of notInMatch[1].matchAll(/\$(\d+)/g)) {
                      const param = params[Number(ref[1]) - 1];
                      if (typeof param === 'string') excluded.add(param);
                    }
                  }
                  return {
                    orderBy: vi.fn(() => ({
                      limit: vi.fn((lim: number) => ({
                        for: vi.fn(async () =>
                          Array.from(rows.values())
                            .filter(
                              (row) =>
                                !excluded.has(row.id as string) &&
                                row.nextRunAt instanceof Date &&
                                row.nextRunAt.getTime() <= nowMs,
                            )
                            .sort(
                              (a, b) =>
                                (a.nextRunAt as Date).getTime() - (b.nextRunAt as Date).getTime(),
                            )
                            .slice(0, lim),
                        ),
                      })),
                    })),
                  };
                }),
              };
            }),
          })),
          insert: vi.fn(() => ({
            values: vi.fn((vals: unknown) => {
              const arr = (Array.isArray(vals) ? vals : [vals]) as Record<string, unknown>[];
              const ret: Array<{ id: string }> = [];
              for (const v of arr) {
                if (typeof v.flowName === 'string' && typeof v.cron === 'string') {
                  const id = `sched-${rows.size}`;
                  rows.set(id, {
                    id,
                    enabled: true,
                    removed: false,
                    revision: 1,
                    adoptedAt: new Date(firstDueMs - HOUR),
                    ...v,
                  });
                  ret.push({ id });
                } else if (typeof v.scheduleId === 'string' && v.outcome === 'started') {
                  startedPerSchedule.set(
                    v.scheduleId,
                    (startedPerSchedule.get(v.scheduleId) ?? 0) + 1,
                  );
                  ret.push({ id: (v.id as string) ?? 'tick-1' });
                } else {
                  ret.push({ id: (v.id as string) ?? 'exec-1' });
                }
              }
              const p = Promise.resolve(ret);
              const withRet = Object.assign(p, { returning: () => p });
              return Object.assign(withRet, { onConflictDoNothing: () => withRet });
            }),
          })),
          update: vi.fn(() => ({
            set: vi.fn((vals: Record<string, unknown>) => ({
              where: vi.fn(async (whereSql: SQL) => {
                const { params } = dialect.sqlToQuery(whereSql);
                const id = params[0] as string;
                const row = rows.get(id);
                if (row) {
                  row.nextRunAt = vals.nextRunAt;
                  if (vals.lastRunAt) row.lastRunAt = vals.lastRunAt;
                }
              }),
            })),
          })),
        };
        return fn(tx);
      }),
    };

    const wake = vi.fn(async () => {});
    const scheduler = createFlowScheduler({
      db: db as any,
      registry,
      engine: insertingEngine(registry, wake),
      maxCatchUp,
    });
    await scheduler.syncSchedules();
    for (const row of rows.values()) {
      row.nextRunAt = new Date(firstDueMs);
    }

    // Poll 1: EVERY one of the 60 schedules starts at most maxCatchUp (2) runs (120 total)
    const poll1 = await scheduler.poll();
    expect(poll1).toBe(totalSchedules * maxCatchUp);
    for (const id of rows.keys()) {
      expect(startedPerSchedule.get(id)).toBe(maxCatchUp);
    }

    // Poll 2: next 2 ticks per schedule (120 more -> 4 each)
    const poll2 = await scheduler.poll();
    expect(poll2).toBe(totalSchedules * maxCatchUp);
    for (const id of rows.keys()) {
      expect(startedPerSchedule.get(id)).toBe(4);
    }

    // Poll 3: final 1 tick per schedule (60 more -> 5 each)
    const poll3 = await scheduler.poll();
    expect(poll3).toBe(totalSchedules);
    for (const id of rows.keys()) {
      expect(startedPerSchedule.get(id)).toBe(overdueTicks);
    }

    // Poll 4: fully caught up
    expect(await scheduler.poll()).toBe(0);
  });

  it('bounds wake() fan-out with a 16-worker pool for large catch-up batches', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'burst-flow',
        domain: 'test',
        input: z.object({}),
        schedule: {
          cron: 'every:1m',
          timezone: 'UTC',
          catchUpPolicy: ScheduleCatchUpPolicy.CatchUp,
        },
        steps: [{ name: 'step_1', type: FlowStepType.Capability }],
      }),
    );

    const nowMs = Date.parse('2026-01-02T12:00:00Z');
    const firstDueMs = nowMs - 149 * 60_000;
    const rows = new Map<string, Record<string, unknown>>();
    const db = {
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx: any = {
          transaction: (nested: (savepoint: unknown) => Promise<unknown>) => nested(tx),
          execute: vi.fn(async (query?: SQL) => {
            if (query) {
              const compiled = dialect.sqlToQuery(query);
              if (compiled.sql.startsWith('UPDATE ')) {
                for (let i = 1; i + 2 < compiled.params.length; i += 3) {
                  const id = compiled.params[i] as string;
                  const nextIso = compiled.params[i + 2] as string | null;
                  const row = rows.get(id);
                  if (row) row.nextRunAt = nextIso ? new Date(nextIso) : null;
                }
                return [];
              }
            }
            return [{ now: new Date(nowMs) }];
          }),
          select: vi.fn(() => ({
            from: vi.fn(() => {
              const all = () => Promise.resolve(Array.from(rows.values()));
              return {
                then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
                  all().then(res, rej),
                where: vi.fn(() => ({
                  orderBy: vi.fn(() => ({
                    limit: vi.fn(() => ({
                      for: vi.fn(async () =>
                        Array.from(rows.values()).filter(
                          (r) => r.nextRunAt instanceof Date && r.nextRunAt.getTime() <= nowMs,
                        ),
                      ),
                    })),
                  })),
                })),
              };
            }),
          })),
          insert: vi.fn(() => ({
            values: vi.fn((vals: unknown) => {
              const arr = (Array.isArray(vals) ? vals : [vals]) as Record<string, unknown>[];
              const ret: Array<{ id: string }> = [];
              for (const v of arr) {
                if (typeof v.flowName === 'string' && typeof v.cron === 'string') {
                  const id = 'sched-burst';
                  rows.set(id, {
                    id,
                    enabled: true,
                    removed: false,
                    revision: 1,
                    adoptedAt: new Date(firstDueMs),
                    ...v,
                  });
                  ret.push({ id });
                } else {
                  ret.push({ id: (v.id as string) ?? 'tick-1' });
                }
              }
              const p = Promise.resolve(ret);
              const withRet = Object.assign(p, { returning: () => p });
              return Object.assign(withRet, { onConflictDoNothing: () => withRet });
            }),
          })),
          update: vi.fn(() => ({
            set: vi.fn((vals: Record<string, unknown>) => ({
              where: vi.fn(async () => {
                const row = rows.get('sched-burst');
                if (row) row.nextRunAt = vals.nextRunAt;
              }),
            })),
          })),
        };
        return fn(tx);
      }),
    };

    let inFlight = 0;
    let maxInFlight = 0;
    const wake = vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight--;
    });

    const scheduler = createFlowScheduler({
      db: db as any,
      registry,
      engine: insertingEngine(registry, wake),
      maxCatchUp: 150,
    });
    await scheduler.syncSchedules();
    const sched = rows.get('sched-burst');
    if (sched) sched.nextRunAt = new Date(firstDueMs);

    const started = await scheduler.poll();
    expect(started).toBe(150);
    expect(wake).toHaveBeenCalledTimes(150);
    expect(maxInFlight).toBeLessThanOrEqual(16);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it('does not falsely skip subsequent catch-up slots when a leading overlap:skip tick already exists', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'skip-conflict-flow',
        domain: 'test',
        input: z.object({}),
        schedule: {
          cron: 'every:1m',
          timezone: 'UTC',
          overlap: 'skip',
          catchUpPolicy: ScheduleCatchUpPolicy.CatchUp,
        },
        steps: [{ name: 'step_1', type: FlowStepType.Capability }],
      }),
    );

    const slot1158 = new Date('2026-01-02T11:58:00Z');
    const slot1159 = new Date('2026-01-02T11:59:00Z');
    const slot1200 = new Date('2026-01-02T12:00:00Z');
    const nowMs = slot1200.getTime();
    const schedId = 'sched-skip-conflict';
    const schedRow: Record<string, unknown> = {
      id: schedId,
      flowName: 'skip-conflict-flow',
      cron: 'every:1m',
      timezone: 'UTC',
      overlap: 'skip',
      definitionHash: '',
      enabled: true,
      removed: false,
      revision: 1,
      adoptedAt: new Date('2026-01-02T11:00:00Z'),
      nextRunAt: slot1158,
      lastRunAt: null,
    };

    const existingTicks: { scheduleId: string; scheduledFor: Date; outcome: string }[] = [
      { scheduleId: schedId, scheduledFor: slot1158, outcome: 'started' },
    ];
    const insertedTicks: Record<string, unknown>[] = [];
    const insertedExecutions: Record<string, unknown>[] = [];

    const db = {
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx: any = {
          transaction: (nested: (savepoint: unknown) => Promise<unknown>) => nested(tx),
          execute: vi.fn(async (query?: SQL) => {
            if (query) {
              const compiled = dialect.sqlToQuery(query);
              if (compiled.sql.startsWith('SELECT t."schedule_id"')) {
                const pairKeys = new Set<string>();
                for (let i = 0; i + 1 < compiled.params.length; i += 2) {
                  pairKeys.add(
                    `${compiled.params[i] as string}:${Date.parse(compiled.params[i + 1] as string)}`,
                  );
                }
                return existingTicks
                  .filter((t) => pairKeys.has(`${t.scheduleId}:${t.scheduledFor.getTime()}`))
                  .map((t) => ({ scheduleId: t.scheduleId, scheduledFor: t.scheduledFor }));
              }
            }
            return [{ now: new Date(nowMs) }];
          }),
          select: vi.fn(() => ({
            from: vi.fn((table: unknown) => {
              const tableName =
                (table as { [key: symbol]: unknown } | undefined)?.[Symbol.for('drizzle:Name')] ??
                '';
              if (tableName === 'flow_schedules') {
                const all = () => Promise.resolve(schedRow.definitionHash ? [schedRow] : []);
                return {
                  then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
                    all().then(res, rej),
                  where: vi.fn(() => ({
                    orderBy: vi.fn(() => ({
                      limit: vi.fn(() => ({
                        for: vi.fn(async () =>
                          schedRow.nextRunAt instanceof Date &&
                          schedRow.nextRunAt.getTime() <= nowMs
                            ? [schedRow]
                            : [],
                        ),
                      })),
                    })),
                  })),
                };
              }
              if (tableName === 'flow_schedule_ticks') {
                return {
                  where: vi.fn(async () =>
                    existingTicks.map((t) => ({
                      scheduleId: t.scheduleId,
                      scheduledFor: t.scheduledFor,
                    })),
                  ),
                };
              }
              // flow_executions: no active running executions
              return {
                where: vi.fn(() => ({
                  limit: vi.fn(async () => []),
                  groupBy: vi.fn(async () => []),
                })),
              };
            }),
          })),
          insert: vi.fn((table: unknown) => ({
            values: vi.fn((vals: unknown) => {
              const arr = (Array.isArray(vals) ? vals : [vals]) as Record<string, unknown>[];
              const tableName =
                (table as { [key: symbol]: unknown } | undefined)?.[Symbol.for('drizzle:Name')] ??
                '';
              if (tableName === 'flow_schedules') {
                Object.assign(schedRow, arr[0], { id: schedId });
                const p = Promise.resolve([{ id: schedId }]);
                const withRet = Object.assign(p, { returning: () => p });
                return Object.assign(withRet, { onConflictDoNothing: () => withRet });
              }
              if (tableName === 'flow_schedule_ticks') {
                const ret: { id: string }[] = [];
                for (const v of arr) {
                  const dup = existingTicks.some(
                    (t) =>
                      t.scheduleId === v.scheduleId &&
                      t.scheduledFor.getTime() === (v.scheduledFor as Date).getTime(),
                  );
                  if (!dup) {
                    existingTicks.push({
                      scheduleId: v.scheduleId as string,
                      scheduledFor: v.scheduledFor as Date,
                      outcome: v.outcome as string,
                    });
                    insertedTicks.push(v);
                    ret.push({ id: v.id as string });
                  }
                }
                const p = Promise.resolve(ret);
                const withRet = Object.assign(p, { returning: () => p });
                return Object.assign(withRet, { onConflictDoNothing: () => withRet });
              }
              for (const v of arr) insertedExecutions.push(v);
              const p = Promise.resolve(arr);
              const withRet = Object.assign(p, { returning: () => p });
              return Object.assign(withRet, { onConflictDoNothing: () => withRet });
            }),
          })),
          update: vi.fn(() => ({
            set: vi.fn((vals: Record<string, unknown>) => ({
              where: vi.fn(async () => {
                if ('nextRunAt' in vals) schedRow.nextRunAt = vals.nextRunAt;
              }),
            })),
          })),
        };
        return fn(tx);
      }),
    };

    const wake = vi.fn(async () => {});
    const scheduler = createFlowScheduler({
      db: db as any,
      registry,
      engine: insertingEngine(registry, wake),
      maxCatchUp: 3,
    });
    await scheduler.syncSchedules();
    schedRow.nextRunAt = slot1158;

    const started = await scheduler.poll();
    expect(started).toBe(1);
    expect(insertedExecutions).toHaveLength(1);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(
      insertedTicks.map((t) => ({
        at: (t.scheduledFor as Date).toISOString(),
        outcome: t.outcome,
      })),
    ).toEqual([
      { at: slot1159.toISOString(), outcome: 'started' },
      { at: slot1200.toISOString(), outcome: 'skipped_overlap' },
    ]);
    expect((schedRow.nextRunAt as Date).toISOString()).toBe('2026-01-02T12:01:00.000Z');
  });

  it('pre-checks existing ticks with exact (schedule_id, scheduled_for) VALUES pairs under mixed backlogs (no global range scan)', async () => {
    const registry = new FlowRegistry();
    const nowMs = Date.parse('2026-02-01T12:00:00Z');
    const thirtyDaysAgoMs = nowMs - 30 * 24 * 60 * 60_000;
    const twoMinAgoMs = nowMs - 2 * 60_000;
    const rows = new Map<string, Record<string, unknown>>();

    for (let i = 0; i < 50; i++) {
      const flowName = `mixed-skip-${i}`;
      registry.register(
        defineFlow({
          name: flowName,
          domain: 'test',
          input: z.object({}),
          schedule: {
            cron: 'every:1m',
            timezone: 'UTC',
            overlap: 'skip',
            catchUpPolicy: ScheduleCatchUpPolicy.CatchUp,
          },
          steps: [{ name: 'step_1', type: FlowStepType.Capability }],
        }),
      );
    }

    const existingTickSqlCalls: { sql: string; paramCount: number }[] = [];
    const db = {
      transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx: any = {
          transaction: (nested: (savepoint: unknown) => Promise<unknown>) => nested(tx),
          execute: vi.fn(async (query?: SQL) => {
            if (query) {
              const compiled = dialect.sqlToQuery(query);
              if (compiled.sql.startsWith('SELECT t."schedule_id"')) {
                existingTickSqlCalls.push({
                  sql: compiled.sql,
                  paramCount: compiled.params.length,
                });
                return [];
              }
              if (compiled.sql.startsWith('UPDATE ')) {
                for (let i = 1; i + 2 < compiled.params.length; i += 3) {
                  const id = compiled.params[i] as string;
                  const nextIso = compiled.params[i + 2] as string | null;
                  const row = rows.get(id);
                  if (row) row.nextRunAt = nextIso ? new Date(nextIso) : null;
                }
                return [];
              }
            }
            return [{ now: new Date(nowMs) }];
          }),
          select: vi.fn(() => ({
            from: vi.fn((table: unknown) => {
              const tableName =
                (table as { [key: symbol]: unknown } | undefined)?.[Symbol.for('drizzle:Name')] ??
                '';
              if (tableName === 'flow_schedules') {
                const all = () => Promise.resolve(Array.from(rows.values()));
                return {
                  then: (res: (v: unknown) => void, rej: (e: unknown) => void) =>
                    all().then(res, rej),
                  where: vi.fn(() => ({
                    orderBy: vi.fn(() => ({
                      limit: vi.fn(() => ({
                        for: vi.fn(async () =>
                          Array.from(rows.values()).filter(
                            (r) => r.nextRunAt instanceof Date && r.nextRunAt.getTime() <= nowMs,
                          ),
                        ),
                      })),
                    })),
                  })),
                };
              }
              return {
                where: vi.fn(() => ({
                  limit: vi.fn(async () => []),
                  groupBy: vi.fn(async () => []),
                })),
              };
            }),
          })),
          insert: vi.fn((table: unknown) => ({
            values: vi.fn((vals: unknown) => {
              const arr = (Array.isArray(vals) ? vals : [vals]) as Record<string, unknown>[];
              const tableName =
                (table as { [key: symbol]: unknown } | undefined)?.[Symbol.for('drizzle:Name')] ??
                '';
              const ret: { id: string }[] = [];
              for (const v of arr) {
                if (tableName === 'flow_schedules') {
                  const id = `sched-${rows.size}`;
                  rows.set(id, {
                    id,
                    enabled: true,
                    removed: false,
                    revision: 1,
                    adoptedAt: new Date(thirtyDaysAgoMs),
                    ...v,
                  });
                  ret.push({ id });
                } else {
                  ret.push({ id: (v.id as string) ?? 'tick-1' });
                }
              }
              const p = Promise.resolve(ret);
              const withRet = Object.assign(p, { returning: () => p });
              return Object.assign(withRet, { onConflictDoNothing: () => withRet });
            }),
          })),
          update: vi.fn(() => ({
            set: vi.fn(() => ({ where: vi.fn(async () => {}) })),
          })),
        };
        return fn(tx);
      }),
    };

    const scheduler = createFlowScheduler({
      db: db as any,
      registry,
      engine: insertingEngine(registry),
      maxCatchUp: 3,
    });
    await scheduler.syncSchedules();
    let idx = 0;
    for (const row of rows.values()) {
      row.nextRunAt = new Date(idx === 0 ? thirtyDaysAgoMs : twoMinAgoMs);
      idx += 1;
    }

    const started = await scheduler.poll();
    expect(started).toBe(50);
    expect(existingTickSqlCalls).toHaveLength(1);
    expect(existingTickSqlCalls[0]?.sql).toContain('JOIN (VALUES');
    expect(existingTickSqlCalls[0]?.sql).not.toContain('>=');
    expect(existingTickSqlCalls[0]?.sql).not.toContain('<=');
    // 50 schedules * 3 planned slots = 150 exact (schedule_id, scheduled_for) pairs = 300 params
    expect(existingTickSqlCalls[0]?.paramCount).toBe(300);
  });
});
