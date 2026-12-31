import { createWorkerPool } from '../../worker/bootstrap.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { EntityRegistry } from '../../data/registry.js';
import { EventRegistry } from '../../events/registry.js';
import { ConsumerRegistry } from '../../events/consumer-registry.js';
import { createInMemoryQueue } from '../../events/queue.js';
import { loadConfig } from '../../config/index.js';
import { registerCapabilityConsumers } from '../../runtime/index.js';
import { buildStepDeps } from '../../runtime/bootstrap.js';
import {
  createJobDispatchService,
  publishPendingJobs,
  jobExecutionsTable,
} from '../../jobs/index.js';
import { replayDeadLetterFlow } from '../dead-letter.js';
import { defineCapability } from '../../define/defineCapability.js';
import { afterAll, assert, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { defineFlow } from '../../define/defineFlow.js';
import { LeaseLostError } from '../../errors/index.js';
import { createFlowEngine } from '../engine.js';
import { createFlowService } from '../flow-service.js';
import { createFlowTriggerHandler } from '../triggers.js';
import { FlowRegistry } from '../registry.js';
import {
  flowExecutionsTable,
  flowSchedulesTable,
  flowScheduleTicksTable,
  flowDeadLetterTable,
} from '../schema.js';
import { createFlowScheduler, computeNextRun } from '../scheduler.js';
import { startPostgres } from './postgres-fixture.js';

let pg: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  pg = await startPostgres();
}, 30000);
afterAll(async () => {
  await pg?.close();
});
beforeEach(async () => {
  await pg.reset();
});
const auth = { userId: 'user', tenantId: 'tenant', roles: ['user'], scopes: [], provider: 'test' };
const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
function context() {
  return { auth, ai: {}, data: {}, events: {}, flows: {}, logger } as any;
}
function setup(overrides: any = {}, handler: any = async () => ({ success: true, data: {} })) {
  const registry = new FlowRegistry();
  registry.register(
    defineFlow({
      name: 'test',
      domain: 'test',
      input: z.object({}),
      steps: [{ name: 'one', type: 'capability' }],
      ...overrides,
    }),
  );
  const engine = createFlowEngine({
    db: pg.db,
    registry,
    workerId: 'A',
    logger,
    flowHeartbeatIntervalMs: 10000,
    stepDeps: { executeCapability: handler, evaluateCondition: () => true },
  });
  return { registry, engine };
}
function barrier() {
  let open: () => void = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

describe('flow persistence invariants', () => {
  it('skips locked executions and gives each worker a bounded, disjoint batch', async () => {
    const { engine, registry } = setup();
    const locked = await engine.start('test', {}, auth);
    const ready = await Promise.all(
      Array.from({ length: 20 }, () => engine.start('test', {}, auth)),
    );
    const workers = await Promise.all(
      ['A', 'B', 'C', 'D'].map(async (workerId) => {
        const client = pg.connect({ max: 1 });
        await client.sql`SET lock_timeout = '2s'`;
        return createFlowEngine({
          db: client.db,
          registry,
          workerId,
          stepDeps: { executeCapability: vi.fn(), evaluateCondition: () => true },
        });
      }),
    );
    await pg.sql.begin(async (tx) => {
      await tx`SELECT id FROM flow_executions WHERE id = ${locked.id} FOR UPDATE`;
      const batches = await Promise.all(workers.map((worker) => worker.claimNext(5)));
      expect(batches.map((batch) => batch.length)).toEqual([5, 5, 5, 5]);
      expect(
        batches
          .flat()
          .map((row) => row.id)
          .sort(),
      ).toEqual(ready.map((row) => row.id).sort());
      expect((await Promise.all(workers.map((worker) => worker.claimNext()))).flat()).toEqual([]);
    });
    const last = await Promise.all(workers.map((worker) => worker.claimNext()));
    expect(last.flat()).toMatchObject([{ id: locked.id }]);
  });

  it('ignores a late runner failure with the former token of a completed execution', async () => {
    const { registry } = setup();
    const audit = { record: vi.fn() };
    const onFlowError = vi.fn();
    const engine = createFlowEngine({
      db: pg.db,
      registry,
      audit,
      onFlowError,
      stepDeps: {
        executeCapability: async () => ({ success: true }),
        evaluateCondition: () => true,
      },
    });
    const { id } = await engine.start('test', {}, auth);
    const token = (await engine.claimExecution(id))?.leaseToken;
    assert.isString(token);
    expect((await engine.runNext(id, context(), token)).status).toBe('completed');
    expect(await engine.markFailedFromRunner(id, new Error('stale'), token)).toBe(false);
    expect((await engine.status(id)).status).toBe('completed');
    expect(audit.record).not.toHaveBeenCalledWith('flow.failed.test', expect.anything());
    expect(onFlowError).not.toHaveBeenCalled();
    expect(await pg.db.select().from(flowDeadLetterTable)).toHaveLength(0);
  });

  it.each(['wait', 'delay'])('finishes a terminal %s once the wait is satisfied', async (type) => {
    const { engine } = setup({
      steps: [
        type === 'wait'
          ? { name: 'pause', type, event: 'approved' }
          : { name: 'pause', type, duration: '1m' },
      ],
    });
    const { id } = await engine.start('test', {}, auth);
    expect((await engine.runNext(id, context())).status).toBe('waiting');
    expect(await engine.claimExecution(id)).toBeUndefined();
    if (type === 'wait') {
      expect(
        await engine.resumeWaitingByEvent('approved', {}, { tenantId: auth.tenantId }),
      ).toEqual([id]);
    } else {
      await pg.sql`UPDATE flow_executions SET wake_at = now() - interval '1 second' WHERE id = ${id}`;
    }
    expect((await engine.runNext(id, context())).status).toBe('completed');
    const [row] = await pg.db.select().from(flowExecutionsTable);
    expect(row?.stepHistory).toEqual([expect.objectContaining({ step: 'pause' })]);
  });

  it('cannot overwrite cancellation with an in-flight completion', async () => {
    const entered = barrier();
    const release = barrier();
    const { engine } = setup({}, async () => {
      entered.open();
      await release.wait;
      return { success: true };
    });
    const execution = await engine.start('test', {}, auth);
    const result = engine.runNext(execution.id, context()).catch((error) => error);
    await entered.wait;
    await engine.cancel(execution.id);
    release.open();
    expect(await result).toBeInstanceOf(LeaseLostError);
    expect((await engine.status(execution.id)).status).toBe('cancelled');
  });
  it('fences takeover and same-worker reacquisition, including failure finalizers', async () => {
    const entered = barrier();
    const release = barrier();
    const { engine, registry } = setup({}, async () => {
      entered.open();
      await release.wait;
      return { success: true };
    });
    const other = createFlowEngine({
      db: pg.connect().db,
      registry,
      workerId: 'A',
      stepDeps: {
        executeCapability: async () => ({ success: true }),
        evaluateCondition: () => true,
      },
    });
    const execution = await engine.start('test', {}, auth);
    const claim = await engine.claimExecution(execution.id);
    const result = engine
      .runNext(execution.id, context(), claim?.leaseToken ?? undefined)
      .catch((error) => error);
    await entered.wait;
    await pg.sql`UPDATE flow_executions SET lease_expires_at = now() - interval '1 second' WHERE id = ${execution.id}`;
    const nextClaim = await other.claimExecution(execution.id);
    expect(nextClaim?.leaseToken).not.toBe(claim?.leaseToken);
    expect(
      await engine.markFailedFromRunner(
        execution.id,
        new Error('stale'),
        claim?.leaseToken ?? undefined,
      ),
    ).toBe(false);
    release.open();
    expect(await result).toBeInstanceOf(LeaseLostError);
    expect(
      (await other.runNext(execution.id, context(), nextClaim?.leaseToken ?? undefined)).status,
    ).toBe('completed');
  });
  it('persists retry deadlines and gives each step a fresh budget', async () => {
    const attempts = new Map<string, number>();
    const { engine, registry } = setup(
      {
        steps: [
          { name: 'one', type: 'capability' },
          { name: 'two', type: 'capability' },
        ],
        retry: { maxAttempts: 2, backoff: 'fixed', baseDelayMs: 60 },
      },
      async (name: string) => {
        const attempt = (attempts.get(name) ?? 0) + 1;
        attempts.set(name, attempt);
        return { success: attempt > 1, error: 'transient' };
      },
    );
    const execution = await engine.start('test', {}, auth);
    expect((await engine.runNext(execution.id, context())).status).toBe('waiting');
    expect(await engine.claimExecution(execution.id)).toBeUndefined();
    const restarted = createFlowEngine({
      db: pg.connect().db,
      registry,
      workerId: 'restart',
      stepDeps: {
        executeCapability: async () => ({ success: true }),
        evaluateCondition: () => true,
      },
    });
    expect(await restarted.claimExecution(execution.id)).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((await engine.runNext(execution.id, context())).status).toBe('running');
    expect((await engine.runNext(execution.id, context())).status).toBe('waiting');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((await engine.runNext(execution.id, context())).status).toBe('completed');
    expect(Object.fromEntries(attempts)).toEqual({ one: 2, two: 2 });
  });
  it('does not apply a stale signal to a later activation of the same wait', async () => {
    const { engine } = setup({
      steps: [
        { name: 'wait', type: 'wait', event: 'wake' },
        { name: 'loop', type: 'conditional', if: 'true', then: 'wait', else: 'done' },
        { name: 'done', type: 'capability' },
      ],
    });
    const execution = await engine.start('test', {}, auth);
    await engine.runNext(execution.id, context());
    const [first] = await pg.db.select().from(flowExecutionsTable);
    await engine.resume(execution.id, { first: true });
    await engine.runNext(execution.id, context());
    await engine.runNext(execution.id, context());
    await expect(
      engine.resume(execution.id, { stale: true }, first?.leaseToken),
    ).rejects.toBeInstanceOf(LeaseLostError);
    const [current] = await pg.db.select().from(flowExecutionsTable);
    expect(current?.status).toBe('waiting');
    expect(current?.state).toEqual({ first: true });
  });
  it.each(['resume', 'event'])('completes a flow whose last step waits (%s)', async (how) => {
    const { engine } = setup({ steps: [{ name: 'hold', type: 'wait', event: 'go' }] });
    const { id } = await engine.start('test', {}, auth);
    expect((await engine.runNext(id, context())).status).toBe('waiting');
    if (how === 'resume') await engine.resume(id, { ok: true });
    else await engine.resumeWaitingByEvent('go', { ok: true }, { tenantId: 'tenant' });
    expect((await engine.runNext(id, context())).status).toBe('completed');
    expect((await engine.status(id)).status).toBe('completed');
  });
  it('completes a flow whose last step is a delay', async () => {
    const { engine } = setup({ steps: [{ name: 'nap', type: 'delay', duration: '1s' }] });
    const { id } = await engine.start('test', {}, auth);
    expect((await engine.runNext(id, context())).status).toBe('waiting');
    await pg.db.update(flowExecutionsTable).set({ wakeAt: new Date(Date.now() - 1000) });
    expect((await engine.runNext(id, context())).status).toBe('completed');
  });
  it('runs a claimed flow with the stored input when the caller changes the claimed row', async () => {
    const seen: unknown[] = [];
    const { engine } = setup(
      { input: z.object({ item: z.object({ amount: z.number() }) }) },
      async (_name: string, _ctx: unknown, input: { item: unknown }) => {
        seen.push(input.item);
        return { success: true, data: {} };
      },
    );
    const { id } = await engine.start('test', { item: { amount: 20 } }, auth);
    const [row] = await engine.claimNext(1);
    (row?.input as { item: { amount: number } }).item.amount = 10;
    await engine.runNext(id, context(), row?.leaseToken ?? undefined);
    expect(seen).toEqual([{ amount: 20 }]);
  });
  it('event-driven resume stays inside the event tenant (two tenants + tenantless)', async () => {
    const { engine, registry } = setup({
      steps: [
        { name: 'wait', type: 'wait', event: 'wake' },
        { name: 'done', type: 'capability' },
      ],
    });
    const tenantA = { ...auth, userId: 'a', tenantId: 'tenant-a' };
    const tenantB = { ...auth, userId: 'b', tenantId: 'tenant-b' };
    const systemAuth = { userId: 's', roles: ['system'], scopes: [], provider: 'worker' };
    const a = await engine.start('test', {}, tenantA);
    const b = await engine.start('test', {}, tenantB);
    const none = await engine.start('test', {}, systemAuth);
    for (const id of [a.id, b.id, none.id]) await engine.runNext(id, context());
    const trigger = createFlowTriggerHandler({ registry, engine });
    const envelope = {
      id: '00000000-0000-4000-8000-000000000001',
      eventType: 'wake',
      version: '1',
      occurredAt: new Date(),
      actor: 'b',
      correlationId: 'c',
      payload: { forged: true },
    };

    expect(await trigger.handleEvent({ ...envelope, tenantId: 'tenant-b' })).toEqual([b.id]);
    const statusOf = async (id: string) =>
      (await pg.db.select().from(flowExecutionsTable).where(eq(flowExecutionsTable.id, id)))[0];
    expect((await statusOf(a.id))?.status).toBe('waiting');
    expect((await statusOf(none.id))?.status).toBe('waiting');
    expect((await statusOf(b.id))?.state).toEqual({ forged: true });

    expect(await trigger.handleEvent(envelope)).toEqual([none.id]);
    expect((await statusOf(a.id))?.status).toBe('waiting');
    expect((await statusOf(a.id))?.state).not.toEqual({ forged: true });
  });
  it('ctx.flows resume/cancel/status reject another tenant and, opt-in, another actor', async () => {
    const { engine } = setup({ steps: [{ name: 'wait', type: 'wait', event: 'wake' }] });
    const owner = { ...auth, userId: 'a', tenantId: 'tenant-a' };
    const execution = await engine.start('test', {}, owner);
    await engine.runNext(execution.id, context());
    const foreign = createFlowService(engine, { ...auth, userId: 'b', tenantId: 'tenant-b' });
    await expect(foreign.status(execution.id)).rejects.toThrow('not found');
    await expect(foreign.resume(execution.id, { forged: true })).rejects.toThrow('not found');
    await expect(foreign.cancel(execution.id)).rejects.toThrow('not found');

    const strict = createFlowEngine({
      db: pg.db,
      registry: setup().registry,
      workerId: 'B',
      logger,
      enforceExecutionOwnership: true,
      stepDeps: {
        executeCapability: async () => ({ success: true }),
        evaluateCondition: () => true,
      },
    });
    const colleague = createFlowService(strict, { ...owner, userId: 'a2' });
    await expect(colleague.cancel(execution.id)).rejects.toThrow('not found');
    const [row] = await pg.db.select().from(flowExecutionsTable);
    expect(row?.status).toBe('waiting');
    await createFlowService(strict, owner).cancel(execution.id);
    const [after] = await pg.db.select().from(flowExecutionsTable);
    expect(after?.status).toBe('cancelled');
  });
  it('records the exhausted attempt and automatic dead-letter snapshot', async () => {
    const { engine } = setup({ retry: { maxAttempts: 1 } }, async () => ({
      success: false,
      error: 'failure',
    }));
    const execution = await engine.start('test', {}, auth);
    expect((await engine.runNext(execution.id, context())).status).toBe('failed');
    const rows = await pg.db.select().from(flowDeadLetterTable);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.retryCount).toBe(1);
    expect(rows[0]?.stepHistory).toHaveLength(1);
  });
});

describe('durable scheduler', () => {
  it('creates one execution per tick across independent schedulers', async () => {
    const { engine, registry } = setup({ schedule: { cron: 'every:1h' } });
    const first = createFlowScheduler({ db: pg.db, registry, engine, logger });
    const second = createFlowScheduler({ db: pg.connect().db, registry, engine, logger });
    await Promise.all([first.syncSchedules(), second.syncSchedules()]);
    const counts = await Promise.all([first.poll(), second.poll()]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await pg.db.select().from(flowExecutionsTable)).toHaveLength(1);
    expect(await pg.db.select().from(flowScheduleTicksTable)).toHaveLength(1);
  });
  it('requires explicit reconciliation to add schedules to an established manifest', async () => {
    const first = setup({ schedule: { cron: 'every:1h' } });
    const active = createFlowScheduler({ db: pg.db, ...first, logger });
    await active.syncSchedules();
    const other = setup({ name: 'late', schedule: { cron: 'every:1h' } });
    const stale = createFlowScheduler({ db: pg.db, ...other, logger });
    expect(await stale.syncSchedules()).toBe(0);
    expect((await pg.db.select().from(flowSchedulesTable)).map((row) => row.flowName)).toEqual([
      'test',
    ]);
    expect((await stale.reconcileSchedules()).changes).toMatchObject([
      { flowName: 'late', action: 'create' },
      { flowName: 'test', action: 'remove' },
    ]);
  });
  it('recovers a committed execution if its wake publication fails', async () => {
    const { engine, registry } = setup({ schedule: { cron: 'every:1h' } });
    const scheduler = createFlowScheduler({
      db: pg.db,
      registry,
      engine: {
        ...engine,
        wake: async () => {
          throw new Error('Redis unavailable');
        },
      },
      logger,
    });
    await scheduler.syncSchedules();
    expect(await scheduler.poll()).toBe(1);
    expect(await scheduler.poll()).toBe(0);
    expect(await engine.claimNext()).toHaveLength(1);
  });
  it('rolls back the tick when execution creation fails', async () => {
    const { engine, registry } = setup({
      schedule: { cron: 'every:1h' },
      input: z.object({ required: z.string() }),
    });
    const scheduler = createFlowScheduler({ db: pg.db, registry, engine, logger });
    await scheduler.syncSchedules();
    await expect(scheduler.poll()).rejects.toThrow('invalid input');
    expect(await pg.db.select().from(flowScheduleTicksTable)).toHaveLength(0);
    expect(await pg.db.select().from(flowExecutionsTable)).toHaveLength(0);
  });
  it.each([
    'input validation',
    'cursor update',
  ])('isolates a failed %s from healthy schedules in the same poll', async (failure) => {
    const schedule = { cron: 'every:1h' };
    const { engine, registry } = setup({
      schedule: { ...schedule, catchUpPolicy: 'catch-up' },
      input: failure === 'input validation' ? z.object({ required: z.string() }) : z.object({}),
    });
    registry.register(
      defineFlow({
        name: 'healthy',
        domain: 'test',
        input: z.object({}),
        steps: [{ name: 'one', type: 'capability' }],
        schedule,
      }),
    );
    const wake = vi.fn(async () => {});
    const scheduler = createFlowScheduler({
      db: pg.db,
      registry,
      engine: { ...engine, wake },
      logger,
    });
    await scheduler.syncSchedules();
    const before = new Date('2025-01-01T00:00:00Z');
    await pg.db
      .update(flowSchedulesTable)
      .set({ nextRunAt: before })
      .where(eq(flowSchedulesTable.flowName, 'test'));

    // Reject the cursor update only after all the catch-up executions have been inserted.
    if (failure === 'cursor update') {
      await pg.sql`ALTER TABLE flow_schedules ADD CONSTRAINT refuse_advance CHECK (flow_name <> 'test' OR last_run_at IS NULL)`;
    }
    try {
      expect(await scheduler.poll()).toBe(1);
      await expect(scheduler.poll()).rejects.toThrow();
    } finally {
      if (failure === 'cursor update') {
        await pg.sql`ALTER TABLE flow_schedules DROP CONSTRAINT refuse_advance`;
      }
    }
    const rows = await pg.db.select().from(flowSchedulesTable);
    expect(rows.find((row) => row.flowName === 'test')).toMatchObject({
      nextRunAt: before,
      lastRunAt: null,
    });
    expect(rows.find((row) => row.flowName === 'healthy')?.lastRunAt).toBeInstanceOf(Date);
    const executions = await pg.db.select().from(flowExecutionsTable);
    expect(executions).toMatchObject([{ flowName: 'healthy' }]);
    expect(await pg.db.select().from(flowScheduleTicksTable)).toMatchObject([
      { executionId: executions[0]?.id },
    ]);
    expect(wake).toHaveBeenCalledExactlyOnceWith(executions[0]?.id);
  });
  it('defers failed and backlogged schedules across batches without waking rolled-back runs', async () => {
    const schedule = { cron: 'every:1h' };
    const { engine, registry } = setup({
      schedule,
      input: z.object({ required: z.string() }),
    });
    for (let i = 0; i < 51; i++) {
      registry.register(
        defineFlow({
          name: `ready-${i}`,
          domain: 'test',
          input: z.object({}),
          steps: [{ name: 'work', type: 'capability' }],
          schedule:
            i === 0 ? { ...schedule, catchUpPolicy: 'catch-up', preserveBacklog: true } : schedule,
        }),
      );
    }
    const wake = vi.fn(async (_id: string) => {});
    const error = vi.fn();
    const scheduler = createFlowScheduler({
      db: pg.db,
      registry,
      engine: { ...engine, wake },
      logger: { ...logger, error },
      maxCatchUp: 2,
    });
    await scheduler.syncSchedules();
    // The first batch must roll back, and both of these cursors will still be due after it.
    await pg.sql`UPDATE flow_schedules SET next_run_at = now() - interval '12 hours'
      WHERE flow_name IN ('test', 'ready-0')`;
    expect(await scheduler.poll()).toBe(52);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      'Schedule failed; its ticks remain due',
      expect.objectContaining({ flowName: 'test' }),
    );
    const executions = await pg.db.select().from(flowExecutionsTable);
    expect(executions.filter((row) => row.flowName === 'ready-0')).toHaveLength(2);
    expect(executions.some((row) => row.flowName === 'test')).toBe(false);
    expect(wake.mock.calls.map(([id]) => id).sort()).toEqual(
      executions.map((row) => row.id).sort(),
    );
  });
  it('reconciles changed/removed definitions with revision checks and preserves disabled state', async () => {
    const original = setup({ schedule: { cron: 'every:1h' } });
    const oldScheduler = createFlowScheduler({ db: pg.db, ...original, logger });
    await oldScheduler.syncSchedules();
    await pg.db.update(flowSchedulesTable).set({ enabled: false });
    const changed = setup({ schedule: { cron: 'every:2h' } });
    const next = createFlowScheduler({ db: pg.connect().db, ...changed, logger });
    const preview = await next.reconcileSchedules();
    expect(preview.changes).toMatchObject([
      {
        flowName: 'test',
        action: 'update',
        previous: { cron: 'every:1h' },
        next: { cron: 'every:2h' },
      },
    ]);
    await next.reconcileSchedules({ apply: true, expectedRevision: preview.revision });
    await expect(
      next.reconcileSchedules({ apply: true, expectedRevision: preview.revision }),
    ).rejects.toThrow('revision');
    const [row] = await pg.db.select().from(flowSchedulesTable);
    expect(row).toMatchObject({ cron: 'every:2h', enabled: false });
    const removed = createFlowScheduler({
      db: pg.db,
      engine: original.engine,
      registry: new FlowRegistry(),
      logger,
    });
    const removePreview = await removed.reconcileSchedules();
    await removed.reconcileSchedules({
      apply: true,
      expectedRevision: removePreview.revision,
      allowRemove: ['test'],
    });
    await oldScheduler.syncSchedules();
    expect((await pg.db.select().from(flowSchedulesTable))[0]?.removed).toBe(true);
  });
  async function seedSchedule() {
    const original = setup({ schedule: { cron: 'every:1h' } });
    await createFlowScheduler({ db: pg.db, ...original, logger }).syncSchedules();
    return { db: pg.db, engine: original.engine, registry: new FlowRegistry(), logger };
  }

  it('applies an unapproved removal with a warning by default', async () => {
    const deployment = await seedSchedule();
    const warnings = vi.fn();
    const incomplete = createFlowScheduler({
      ...deployment,
      logger: { ...logger, warn: warnings },
    });
    const preview = await incomplete.reconcileSchedules();
    await incomplete.reconcileSchedules({ apply: true, expectedRevision: preview.revision });
    expect((await pg.db.select().from(flowSchedulesTable))[0]?.removed).toBe(true);
    expect(warnings).toHaveBeenCalledWith(
      expect.stringContaining('without approval'),
      expect.objectContaining({ flowNames: ['test'] }),
    );
  });
  it('does not warn about a removal when the apply rolls back', async () => {
    const deployment = await seedSchedule();
    const warnings = vi.fn();
    // Runs the reconciliation, then fails the transaction so it rolls back.
    const failingCommit = {
      transaction: (fn: (tx: unknown) => Promise<unknown>) =>
        pg.db.transaction(async (tx) => {
          await fn(tx);
          throw new Error('commit failed');
        }),
    } as any;
    const incomplete = createFlowScheduler({
      ...deployment,
      db: failingCommit,
      logger: { ...logger, warn: warnings },
    });
    const preview = await createFlowScheduler(deployment).reconcileSchedules();
    await expect(
      incomplete.reconcileSchedules({ apply: true, expectedRevision: preview.revision }),
    ).rejects.toThrow('commit failed');
    expect(warnings).not.toHaveBeenCalled();
    expect((await pg.db.select().from(flowSchedulesTable))[0]?.removed).toBe(false);
  });
  it('lets requireRemovalApproval: false override the environment variable', async () => {
    const deployment = await seedSchedule();
    vi.stubEnv('PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL', 'true');
    try {
      const incomplete = createFlowScheduler({ ...deployment, requireRemovalApproval: false });
      const preview = await incomplete.reconcileSchedules();
      await incomplete.reconcileSchedules({ apply: true, expectedRevision: preview.revision });
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await pg.db.select().from(flowSchedulesTable))[0]?.removed).toBe(true);
  });
  it('writes nothing when a refused apply also contains a create', async () => {
    const deployment = await seedSchedule();
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'late',
        domain: 'test',
        input: z.object({}),
        schedule: { cron: 'every:2h' },
        steps: [{ name: 'one', type: 'capability' }],
      }),
    );
    const scheduler = createFlowScheduler({
      ...deployment,
      registry,
      requireRemovalApproval: true,
    });
    const preview = await scheduler.reconcileSchedules();
    expect(preview.changes.map((change) => change.action).sort()).toEqual(['create', 'remove']);
    await expect(
      scheduler.reconcileSchedules({ apply: true, expectedRevision: preview.revision }),
    ).rejects.toThrow('would remove test');
    const rows = await pg.db.select().from(flowSchedulesTable);
    expect(rows.map((row) => [row.flowName, row.removed, row.revision])).toEqual([
      ['test', false, 1],
    ]);
  });
  it('rejects an allowRemove that is not true or an array of names', async () => {
    const { engine, registry } = setup({ schedule: { cron: 'every:1h' } });
    const scheduler = createFlowScheduler({ db: pg.db, registry, engine, logger });
    await expect(
      scheduler.reconcileSchedules({ apply: true, allowRemove: 'test' as any }),
    ).rejects.toThrow('allowRemove must be true or an array of flow names');
  });
  it('does not warn about approved removals', async () => {
    const deployment = await seedSchedule();
    const warnings = vi.fn();
    const incomplete = createFlowScheduler({
      ...deployment,
      logger: { ...logger, warn: warnings },
      requireRemovalApproval: true,
    });
    const preview = await incomplete.reconcileSchedules();
    await incomplete.reconcileSchedules({
      apply: true,
      expectedRevision: preview.revision,
      allowRemove: ['test'],
    });
    expect((await pg.db.select().from(flowSchedulesTable))[0]?.removed).toBe(true);
    expect(warnings).not.toHaveBeenCalled();
  });
  it('enables refusal from PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL', async () => {
    const deployment = await seedSchedule();
    vi.stubEnv('PLUMBUS_SCHEDULE_REQUIRE_REMOVAL_APPROVAL', 'true');
    try {
      const incomplete = createFlowScheduler(deployment);
      const preview = await incomplete.reconcileSchedules();
      await expect(
        incomplete.reconcileSchedules({ apply: true, expectedRevision: preview.revision }),
      ).rejects.toThrow('would remove test');
    } finally {
      vi.unstubAllEnvs();
    }
    expect((await pg.db.select().from(flowSchedulesTable))[0]?.removed).toBe(false);
  });
  it('refuses an unapproved removal with requireRemovalApproval and names the flows', async () => {
    const deployment = await seedSchedule();
    // An incomplete registry: the flow module failed to load or its export was renamed.
    const incomplete = createFlowScheduler({ ...deployment, requireRemovalApproval: true });
    const preview = await incomplete.reconcileSchedules();
    expect(preview.changes).toMatchObject([{ flowName: 'test', action: 'remove' }]);
    await expect(
      incomplete.reconcileSchedules({ apply: true, expectedRevision: preview.revision }),
    ).rejects.toThrow('would remove test');
    await expect(
      incomplete.reconcileSchedules({
        apply: true,
        expectedRevision: preview.revision,
        allowRemove: ['other'],
      }),
    ).rejects.toThrow('would remove test');
    const [row] = await pg.db.select().from(flowSchedulesTable);
    expect(row).toMatchObject({ removed: false, revision: 1 });
    const applied = await incomplete.reconcileSchedules({
      apply: true,
      expectedRevision: preview.revision,
      allowRemove: true,
    });
    expect(applied).toMatchObject({ applied: true, changes: [{ action: 'remove' }] });
    expect((await pg.db.select().from(flowSchedulesTable))[0]?.removed).toBe(true);
  });
  it('applies additions without allowRemove when nothing is removed', async () => {
    const first = setup({ schedule: { cron: 'every:1h' } });
    await createFlowScheduler({ db: pg.db, ...first, logger }).syncSchedules();
    first.registry.register(
      defineFlow({
        name: 'late',
        domain: 'test',
        input: z.object({}),
        schedule: { cron: 'every:1h' },
        steps: [{ name: 'one', type: 'capability' }],
      }),
    );
    const scheduler = createFlowScheduler({ db: pg.db, ...first, logger });
    const preview = await scheduler.reconcileSchedules();
    await scheduler.reconcileSchedules({ apply: true, expectedRevision: preview.revision });
    expect(
      (await pg.db.select().from(flowSchedulesTable)).map((row) => row.flowName).sort(),
    ).toEqual(['late', 'test']);
  });
  it('preserves next-first-run and skips overlapping active executions', async () => {
    const { engine, registry } = setup({
      schedule: { cron: 'every:1h', firstRun: 'next', overlap: 'skip' },
    });
    const scheduler = createFlowScheduler({ db: pg.db, engine, registry, logger });
    await scheduler.syncSchedules();
    expect(await scheduler.poll()).toBe(0);
    const [schedule] = await pg.db.select().from(flowSchedulesTable);
    if (!schedule) throw new Error('No schedule');
    await pg.db
      .update(flowSchedulesTable)
      .set({ nextRunAt: new Date(Date.now() - 10000) })
      .where(eq(flowSchedulesTable.id, schedule.id));
    expect(await scheduler.poll()).toBe(1);
    await pg.db
      .update(flowSchedulesTable)
      .set({ nextRunAt: new Date(Date.now() - 5000) })
      .where(eq(flowSchedulesTable.id, schedule.id));
    expect(await scheduler.poll()).toBe(0);
    expect((await pg.db.select().from(flowScheduleTicksTable)).map((row) => row.outcome)).toContain(
      'skipped_overlap',
    );
  });
});

it('uses consistent stepped and weekday cron semantics', () => {
  expect(
    computeNextRun('5/10 * * * *', new Date('2026-01-01T00:05:00Z'), 'UTC').toISOString(),
  ).toBe('2026-01-01T00:15:00.000Z');
  expect(computeNextRun('0 0 1 * MON', new Date('2026-01-01T00:00:00Z'), 'UTC').toISOString()).toBe(
    '2026-01-05T00:00:00.000Z',
  );
});

const testJob = defineCapability({
  name: 'job',
  domain: 'test',
  kind: 'job',
  input: z.object({ value: z.number() }),
  output: z.object({}),
  access: { roles: ['user'], tenantScoped: true },
  effects: { data: [], events: [], external: [], ai: false },
  handler: async () => ({}),
});

describe('durable jobs and replay', () => {
  function jobService(queue: any, identity = auth) {
    return createJobDispatchService({
      db: pg.db,
      jobQueue: queue,
      auth: identity,
      source: 'flow',
      resolveCapability: () => testJob,
    });
  }
  it('persists a transaction-scoped job before publishing and recovers publication failure', async () => {
    const queue = { publish: vi.fn().mockRejectedValue(new Error('offline')) };
    const jobs = jobService(queue as any);
    const deferred: Array<() => Promise<void>> = [];
    const id = await pg.db.transaction(async (tx) => {
      const bound = jobs.inTransaction?.(tx as any, deferred);
      if (!bound) throw new Error('No transactional dispatcher');
      const id = await bound.enqueue('test.job', { value: 1 });
      expect(queue.publish).not.toHaveBeenCalled();
      return id;
    });
    await deferred[0]?.();
    const [row] = await pg.db.select().from(jobExecutionsTable);
    expect(row).toMatchObject({
      id,
      status: 'queued',
      dispatchPending: true,
      tenantId: 'tenant',
      source: 'flow',
      authSnapshotJson: { userId: 'user' },
    });
    await pg.db.update(jobExecutionsTable).set({ dispatchAfter: new Date(0) });
    queue.publish.mockResolvedValue(undefined);
    await publishPendingJobs(pg.db, queue as any);
    expect((await pg.db.select().from(jobExecutionsTable))[0]?.dispatchPending).toBe(false);
  });
  it('rolls back dispatch intent and prevents unauthorized or conflicting reuse', async () => {
    const queue = { publish: vi.fn(async () => {}) };
    const jobs = jobService(queue as any);
    await expect(
      pg.db.transaction(async (tx) => {
        await jobs.inTransaction?.(tx as any, []).enqueue('test.job', { value: 1 });
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await pg.db.select().from(jobExecutionsTable)).toEqual([]);
    expect(queue.publish).not.toHaveBeenCalled();
    const id = await jobs.enqueue('test.job', { value: 1 });
    expect(await jobs.enqueue('test.job', { value: 1 }, { jobId: id })).toBe(id);
    await expect(jobs.enqueue('test.job', { value: 2 }, { jobId: id })).rejects.toThrow(
      'conflicts',
    );
    await expect(
      jobService(queue as any, { ...auth, tenantId: 'other' }).enqueue(
        'test.job',
        { value: 1 },
        { jobId: id },
      ),
    ).rejects.toThrow('conflicts');
    await expect(
      jobService(queue as any, { ...auth, roles: [] }).enqueue('test.job', { value: 1 }),
    ).rejects.toThrow();
  });
  it('delivers one transform of the original JSON job input and compares normalized retries', async () => {
    const increment = vi.fn((value: number) => value + 1);
    const job = defineCapability({
      name: 'convert',
      domain: 'test',
      kind: 'job',
      input: z.object({
        value: z.number().transform(increment),
        code: z.string().transform(Number),
      }),
      output: z.object({ value: z.number(), code: z.number() }),
      access: { roles: ['user'] },
      effects: { data: [], events: [], external: [], ai: false },
      handler: async (_ctx, input) => input,
    });
    const capabilities = new CapabilityRegistry();
    capabilities.register(job);
    const consumers = new ConsumerRegistry();
    registerCapabilityConsumers({
      db: pg.db,
      capabilities,
      consumers,
      entities: new EntityRegistry(),
      events: new EventRegistry(),
      config: loadConfig({ env: {} }),
    });
    const jobQueue = createInMemoryQueue();
    const publish = vi.spyOn(jobQueue, 'publish');
    const jobs = createJobDispatchService({
      db: pg.db,
      jobQueue,
      auth,
      resolveCapability: (name) => capabilities.get(name),
    });
    const raw = { value: 1, code: '01' };
    await expect(jobs.enqueue('test.convert', { ...raw, code: 1 })).rejects.toThrow(
      'Invalid job input',
    );
    const id = await jobs.enqueue('test.convert', { ...raw, token: 'strip-me' });
    expect(await jobs.enqueue('test.convert', { ...raw, code: '1' }, { jobId: id })).toBe(id);
    await expect(jobs.enqueue('test.convert', { ...raw, value: 2 }, { jobId: id })).rejects.toThrow(
      'conflicts',
    );
    expect(publish).toHaveBeenCalledTimes(1);
    const envelope = publish.mock.calls[0]?.[0];
    const consumer = consumers.getById('job:test:convert');
    expect(envelope?.payload).toMatchObject({ input: raw });
    expect(envelope?.payload).not.toHaveProperty('input.token');
    assert.isDefined(envelope);
    assert.isDefined(consumer);
    increment.mockClear();
    await consumer.handler(envelope);
    expect(increment).toHaveBeenCalledTimes(1);
    expect(await pg.db.select().from(jobExecutionsTable)).toMatchObject([
      { id, inputJson: raw, status: 'completed', outputJson: { value: 2, code: 1 } },
    ]);
  });
  it('compares Set values on job ID reuse without losing them to JSON serialization', async () => {
    const capability = defineCapability({
      name: 'sets',
      domain: 'test',
      kind: 'job',
      input: z.object({ keys: z.array(z.string()).transform((items) => new Set(items)) }),
      output: z.object({}),
      access: { roles: ['user'] },
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => ({}),
    });
    const jobs = createJobDispatchService({
      db: pg.db,
      jobQueue: createInMemoryQueue(),
      auth,
      resolveCapability: () => capability,
    });
    const id = await jobs.enqueue('test.sets', { keys: ['first'] });
    expect(await jobs.enqueue('test.sets', { keys: ['first', 'first'] }, { jobId: id })).toBe(id);
    await expect(jobs.enqueue('test.sets', { keys: ['second'] }, { jobId: id })).rejects.toThrow(
      'conflicts',
    );
  });
  it('compares reusable job IDs using their validated JSON representation', async () => {
    const capability = defineCapability({
      name: 'encoded',
      domain: 'test',
      kind: 'job',
      input: z.object({ when: z.coerce.date(), amount: z.coerce.bigint() }),
      output: z.object({}),
      access: { roles: ['user'] },
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => ({}),
    });
    const jobs = createJobDispatchService({
      db: pg.db,
      jobQueue: { publish: async () => {} } as any,
      auth,
      resolveCapability: () => capability,
    });
    const id = await jobs.enqueue('test.encoded', {
      when: new Date('2026-01-01T00:00:00Z'),
      amount: 123n,
    });
    expect(
      await jobs.enqueue(
        'test.encoded',
        { when: '2026-01-01T00:00:00Z', amount: '123' },
        { jobId: id },
      ),
    ).toBe(id);
    const [row] = await pg.db.select().from(jobExecutionsTable);
    expect(row?.inputJson).toEqual({ when: '2026-01-01T00:00:00.000Z', amount: '123' });
  });
  it('creates one replay across concurrent requests without mutating the terminal source', async () => {
    const { engine, registry } = setup({}, async () => ({ success: false, error: 'failed' }));
    const execution = await engine.start('test', {}, auth);
    await engine.runNext(execution.id, context());
    const ids = await Promise.all(
      [pg.db, pg.connect().db].map((db) => replayDeadLetterFlow(db, registry, execution.id)),
    );
    expect(ids[0]).toBe(ids[1]);
    expect(ids[0]).not.toBe(execution.id);
    expect((await engine.status(execution.id)).status).toBe('failed');
    const rows = await pg.db.select().from(flowExecutionsTable);
    expect(rows.find((row) => row.id === ids[0])).toMatchObject({
      status: 'created',
      replayOf: execution.id,
      currentStep: 'one',
      actor: 'user',
      tenantId: 'tenant',
    });
  });
});

it('dispatches a job from a real worker flow capability with caller auth and correlation', async () => {
  const startJob = defineCapability({
    name: 'startJob',
    domain: 'test',
    kind: 'action',
    input: z.object({}),
    output: z.object({ id: z.string() }),
    access: { roles: ['user'], tenantScoped: true },
    effects: { data: [], events: [], external: [], ai: false },
    handler: async (ctx) => ({ id: await ctx.jobs.enqueue('test.job', { value: 1 }) }),
  });
  const capabilities = new CapabilityRegistry();
  capabilities.registerAll([testJob, startJob]);
  const registry = new FlowRegistry();
  registry.register(
    defineFlow({
      name: 'dispatch',
      domain: 'test',
      input: z.object({}),
      steps: [{ name: 'enqueue', type: 'capability', capability: 'test.startJob' }],
    }),
  );
  const queue = createInMemoryQueue();
  const pool = createWorkerPool({
    config: loadConfig({ env: {} }),
    db: pg.db,
    queue,
    jobsQueue: queue,
    capabilities,
    entities: new EntityRegistry(),
    eventRegistry: new EventRegistry(),
    consumers: new ConsumerRegistry(),
    flows: registry,
    stepDeps: buildStepDeps(capabilities),
    logger,
  });
  const execution = await pool.flowEngine.start('dispatch', {}, auth, {
    correlationId: 'flow-correlation',
  });
  expect((await pool.flowEngine.runNext(execution.id, context())).status).toBe('completed');
  const [row] = await pg.db.select().from(jobExecutionsTable);
  expect(row).toMatchObject({
    tenantId: 'tenant',
    authSnapshotJson: { userId: 'user', roles: ['user'] },
    correlationId: 'flow-correlation',
    source: 'flow',
  });
  await queue.close();
});
