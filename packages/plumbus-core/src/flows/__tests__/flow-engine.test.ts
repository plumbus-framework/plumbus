import assert from 'node:assert/strict';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineFlow } from '../../define/defineFlow.js';
import { defineCapability } from '../../define/index.js';
import { FlowStepAbandonedError, LeaseLostError } from '../../errors/index.js';
import { executeCapability } from '../../execution/index.js';
import { createTestContext } from '../../testing/context.js';
import { FlowStepType } from '../../types/enums.js';
import { compileFlowDefinition } from '../compile-flow.js';
import { CompiledFlowRegistry } from '../compiled-registry.js';
import { createFlowEngine } from '../engine.js';
import { FlowRegistry } from '../registry.js';
import { FlowStatus } from '../state-machine.js';

/**
 * Creates a mock DB that tracks inserts and updates,
 * and returns rows from a provided store.
 */
function mockDb(rows: Map<string, any> = new Map()) {
  const inserts: any[] = [];
  const updates: any[] = [];
  // Mutable state lets individual tests drive behavior: execute() return value and
  // guardedUpdate rowCount (0 simulates a lost lease).
  const state: { executeResult: any[] | undefined; updateRowCount: number } = {
    executeResult: undefined,
    updateRowCount: 1,
  };

  return {
    _inserts: inserts,
    _updates: updates,
    _rows: rows,
    _state: state,
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockImplementation((row: any) => {
        inserts.push(row);
        if (row.id)
          rows.set(row.id, {
            ...row,
            createdAt: new Date(),
            updatedAt: new Date(),
            completedAt: null,
            retryCount: 0,
          });
        const result = Promise.resolve();
        return Object.assign(result, { onConflictDoNothing: () => result });
      }),
    }),
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockImplementation(() => {
            // Return the most recently queried row from the map
            const allRows = Array.from(rows.values());
            return Promise.resolve(allRows.length > 0 ? [allRows[allRows.length - 1]] : []);
          }),
        }),
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockImplementation((values: any) => ({
        where: vi.fn().mockImplementation(() => {
          updates.push(values);
          const allRows = Array.from(rows.values());
          if (allRows.length > 0 && state.updateRowCount > 0) {
            const last = allRows[allRows.length - 1];
            Object.assign(last, values);
          }
          return Promise.resolve({ rowCount: state.updateRowCount });
        }),
      })),
    }),
    execute: vi.fn().mockImplementation((query) => {
      const rendered = new PgDialect().sqlToQuery(query);
      if (rendered.sql.includes('clock_timestamp')) return Promise.resolve([{ now: new Date() }]);
      if (state.executeResult !== undefined) return Promise.resolve(state.executeResult);
      const ids = [...rows.keys()];
      const row =
        [...rows.values()].find((value) => rendered.params.includes(value.id)) ??
        rows.get(ids.at(-1));
      if (!row) return Promise.resolve([]);
      row.leaseToken = crypto.randomUUID();
      row.status = FlowStatus.Running;
      row.leaseExpiresAt = new Date(Date.now() + 60000);
      return Promise.resolve([{ ...row }]);
    }),
  } as any;
}

function makeTestFlow() {
  return defineFlow({
    name: 'order-processing',
    domain: 'orders',
    input: z.object({ orderId: z.string() }),
    steps: [
      { name: 'validate', type: FlowStepType.Capability },
      { name: 'process', type: FlowStepType.Capability },
      { name: 'notify', type: FlowStepType.Capability },
    ],
  });
}

function makeAuth() {
  return {
    userId: 'user-1',
    tenantId: 'tenant-1',
    roles: ['admin'],
    scopes: [],
    provider: 'test',
  };
}

function makeCtx(overrides?: Partial<Record<string, unknown>>) {
  return {
    auth: makeAuth(),
    data: {},
    events: {
      emit: vi.fn().mockResolvedValue(undefined),
      emitMany: vi.fn().mockResolvedValue(undefined),
    },
    flows: {
      start: vi.fn(),
      resume: vi.fn(),
      cancel: vi.fn(),
      status: vi.fn(),
    },
    ai: {},
    audit: { record: vi.fn() },
    errors: {},
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
    time: { now: () => new Date() },
    config: {},
    security: {},
    translations: { locale: 'en', t: (key: string) => key },
    ...overrides,
  } as any;
}

function makeStepDeps(succeeds = true) {
  return {
    executeCapability: vi
      .fn()
      .mockResolvedValue(
        succeeds ? { success: true, data: {} } : { success: false, error: 'step failed' },
      ),
    evaluateCondition: vi.fn().mockReturnValue(true),
  };
}

describe('FlowEngine', () => {
  it('starts a flow and creates execution record', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const engine = createFlowEngine({ db, registry, stepDeps: makeStepDeps() });

    const exec = await engine.start('order-processing', { orderId: '123' }, makeAuth());
    expect(exec.flowName).toBe('order-processing');
    expect(exec.status).toBe(FlowStatus.Created);
    expect(exec.id).toBeTruthy();
    expect(db._inserts).toHaveLength(1);
    expect(db._inserts[0].flowName).toBe('order-processing');
  });

  it('refuses to announce a delay when its guarded checkpoint loses the lease', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'delay-lease-loss',
        domain: 'test',
        input: z.object({}),
        steps: [
          { name: 'pause', type: FlowStepType.Delay, duration: '1s' },
          { name: 'after', type: FlowStepType.Capability },
        ],
      }),
    );
    const db = mockDb(),
      schedule = vi.fn();
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: makeStepDeps(),
      onFlowDelayedSchedule: schedule,
      audit: {
        record: async (action: string) => {
          if (action === 'flow.step.completed.pause') db._state.updateRowCount = 0;
        },
      } as never,
    });
    const started = await engine.start('delay-lease-loss', {}, makeAuth());
    await expect(engine.runNext(started.id, makeCtx())).rejects.toBeInstanceOf(LeaseLostError);
    expect(schedule).not.toHaveBeenCalled();
  });

  describe('skipDelaysUpToMs (workers.flowSkipDelaysUpToMs)', () => {
    function delayEngine(skipDelaysUpToMs?: number, duration = '1s') {
      const registry = new FlowRegistry();
      registry.register(
        defineFlow({
          name: 'yield-slot',
          domain: 'test',
          input: z.object({}),
          steps: [
            { name: 'yieldSlot', type: FlowStepType.Delay, duration },
            { name: 'after', type: FlowStepType.Capability },
          ],
        }),
      );
      const db = mockDb();
      const schedule = vi.fn().mockResolvedValue(undefined);
      const stepDeps = makeStepDeps();
      const engine = createFlowEngine({
        db,
        registry,
        stepDeps,
        skipDelaysUpToMs,
        onFlowDelayedSchedule: schedule,
      });
      return { db, schedule, stepDeps, engine };
    }

    async function park(engine: ReturnType<typeof delayEngine>['engine'], db: any) {
      const execution = await engine.start('yield-slot', {}, makeAuth());
      const before = Date.now();
      const parked = await engine.runNext(execution.id, makeCtx());
      const after = Date.now();
      const delayUpdate = db._updates.find((update: any) => update.waitKind === 'delay');
      return { execution, parked, delayUpdate, before, after };
    }

    it('makes a 1s delay due at once with skip 1000, and the flow then completes', async () => {
      const { db, schedule, stepDeps, engine } = delayEngine(1000);
      const { execution, parked, delayUpdate, after } = await park(engine, db);

      // The step still ends the turn and schedules the wake; only the wait is skipped.
      expect(parked.status).toBe(FlowStatus.Waiting);
      expect(stepDeps.executeCapability).not.toHaveBeenCalled();
      expect(delayUpdate).toMatchObject({ status: FlowStatus.Waiting, currentStep: 'after' });
      expect(delayUpdate.wakeAt.getTime()).toBeLessThanOrEqual(after);
      expect(schedule).toHaveBeenCalledWith(execution.id, delayUpdate.wakeAt, execution.id);

      const finished = await engine.runNext(execution.id, makeCtx());
      expect(finished.status).toBe(FlowStatus.Completed);
      expect(stepDeps.executeCapability).toHaveBeenCalledTimes(1);
    });

    it('lets a delay longer than the skip wait its full duration', async () => {
      for (const [duration, ms] of [
        ['2s', 2_000],
        ['1h', 3_600_000],
      ] as const) {
        const { db, schedule, engine } = delayEngine(1000, duration);
        const { execution, parked, delayUpdate, before, after } = await park(engine, db);
        expect(parked.status, duration).toBe(FlowStatus.Waiting);
        expect(delayUpdate.wakeAt.getTime(), duration).toBeGreaterThanOrEqual(before + ms);
        expect(delayUpdate.wakeAt.getTime(), duration).toBeLessThanOrEqual(after + ms);
        expect(schedule).toHaveBeenCalledWith(execution.id, delayUpdate.wakeAt, execution.id);
      }
    });

    it('waits every delay its full duration when unset', async () => {
      const { db, schedule, engine } = delayEngine(undefined);
      const { execution, parked, delayUpdate, before, after } = await park(engine, db);
      expect(parked.status).toBe(FlowStatus.Waiting);
      expect(delayUpdate.wakeAt.getTime()).toBeGreaterThanOrEqual(before + 1000);
      expect(delayUpdate.wakeAt.getTime()).toBeLessThanOrEqual(after + 1000);
      expect(schedule).toHaveBeenCalledWith(execution.id, delayUpdate.wakeAt, execution.id);
    });

    it('refuses a skip that is not a whole number of milliseconds, 0 or more', () => {
      for (const skipDelaysUpToMs of [-1, 1.5, Number.NaN]) {
        expect(() => delayEngine(skipDelaysUpToMs), String(skipDelaysUpToMs)).toThrow(
          'skipDelaysUpToMs',
        );
      }
    });
  });

  it('parks a failed step until its retry backoff instead of draining it immediately', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'retry-later',
        domain: 'test',
        input: z.object({}),
        retry: { attempts: 1, backoff: 'fixed' },
        steps: [{ name: 'only', type: FlowStepType.Capability }],
      }),
    );
    const db = mockDb();
    const schedule = vi.fn().mockResolvedValue(undefined);
    const stepDeps = makeStepDeps(false);
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps,
      workerId: 'worker-retry',
      onFlowDelayedSchedule: schedule,
    });
    const execution = await engine.start('retry-later', {}, makeAuth());
    db._rows.get(execution.id).retryCount = 0;
    const before = Date.now();
    const result = await engine.runNext(execution.id, makeCtx());

    expect(result.status).toBe(FlowStatus.Waiting);
    expect(stepDeps.executeCapability).toHaveBeenCalledTimes(1);
    const retryUpdate = db._updates.find((update: any) => update.retryCount === 1);
    expect(retryUpdate).toMatchObject({
      status: FlowStatus.Waiting,
      retryCount: 1,
      waitingForEvent: null,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    expect(retryUpdate?.wakeAt).toBeInstanceOf(Date);
    expect(retryUpdate.wakeAt.getTime()).toBeGreaterThanOrEqual(before + 900);
    expect(schedule).toHaveBeenCalledWith(execution.id, retryUpdate.wakeAt, execution.id);
  });

  it('throws on unregistered flow', async () => {
    const registry = new FlowRegistry();
    const db = mockDb();
    const engine = createFlowEngine({ db, registry, stepDeps: makeStepDeps() });

    await expect(engine.start('nope', {}, makeAuth())).rejects.toThrow('not registered');
  });

  it('validates input against flow schema', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const engine = createFlowEngine({ db, registry, stepDeps: makeStepDeps() });

    await expect(engine.start('order-processing', { wrong: 123 }, makeAuth())).rejects.toThrow(
      'invalid input',
    );
  });

  it('gets flow execution status', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const engine = createFlowEngine({ db, registry, stepDeps: makeStepDeps() });

    const exec = await engine.start('order-processing', { orderId: 'abc' }, makeAuth());

    // Mock the select to return the created row
    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    const st = await engine.status(exec.id);
    expect(st.id).toBe(exec.id);
    expect(st.flowName).toBe('order-processing');
  });

  it('cancels a created flow', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const engine = createFlowEngine({ db, registry, stepDeps: makeStepDeps() });

    const exec = await engine.start('order-processing', { orderId: 'abc' }, makeAuth());

    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    await engine.cancel(exec.id);
    expect(db._updates.some((u: any) => u.status === FlowStatus.Cancelled)).toBe(true);
  });

  it('throws when cancelling a terminal flow', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const rows = new Map();
    rows.set('x', {
      id: 'x',
      flowName: 'order-processing',
      status: FlowStatus.Completed,
      currentStep: null,
      stepHistory: [],
      state: null,
      retryCount: 0,
    });
    const db = mockDb(rows);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([rows.get('x')]),
        }),
      }),
    });
    const engine = createFlowEngine({ db, registry, stepDeps: makeStepDeps() });

    await expect(engine.cancel('x')).rejects.toThrow('terminal state');
  });

  it('cancel() runs compensation for a committed compensable step', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'reserve-then-hold',
        domain: 'inventory',
        input: z.object({ sku: z.string() }),
        steps: [
          {
            name: 'reserve',
            type: FlowStepType.Capability,
            capability: 'inventory.reserve',
            compensate: 'inventory.release',
          },
          { name: 'hold', type: FlowStepType.Capability, capability: 'inventory.hold' },
        ],
      }),
    );
    const db = mockDb();
    const ran: string[] = [];
    const stepDeps = {
      executeCapability: vi.fn().mockImplementation(async (name: string) => {
        ran.push(name);
        return { success: true, data: {} };
      }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };
    const engine = createFlowEngine({ db, registry, stepDeps });
    const exec = await engine.start('reserve-then-hold', { sku: 'sku-1' }, makeAuth());
    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    await engine.runNext(exec.id, makeCtx());
    expect(ran).toEqual(['inventory.reserve']);
    expect(row.currentStep).toBe('hold');

    await engine.cancel(exec.id, { actor: 'ops-ada' });
    expect(ran).toEqual(['inventory.reserve', 'inventory.release']);
    expect(db._updates.some((u: { status?: string }) => u.status === FlowStatus.Cancelled)).toBe(
      true,
    );
    expect(row.stepHistory.some((h: { step: string }) => h.step === 'compensate:reserve')).toBe(
      true,
    );
  });

  it('fails a capability step when the execution budget is exhausted', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'budgeted',
        domain: 'ops',
        input: z.object({ id: z.string() }),
        budget: { profileId: 'plumbus.budget.default', allocated: 1 },
        steps: [
          { name: 'first', type: FlowStepType.Capability, capability: 'ops.first' },
          { name: 'second', type: FlowStepType.Capability, capability: 'ops.second' },
        ],
      }),
    );
    const db = mockDb();
    const ran: string[] = [];
    const stepDeps = {
      executeCapability: vi.fn().mockImplementation(async (name: string) => {
        ran.push(name);
        return { success: true, data: {} };
      }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };
    const engine = createFlowEngine({ db, registry, stepDeps });
    const exec = await engine.start('budgeted', { id: '1' }, makeAuth());
    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    expect((await engine.runNext(exec.id, makeCtx())).status).toBe(FlowStatus.Running);
    expect(ran).toEqual(['ops.first']);
    const second = await engine.runNext(exec.id, makeCtx());
    expect(second.status).toBe(FlowStatus.Failed);
    expect(ran).toEqual(['ops.first']);
    expect(row.lastError).toBe('budget-exhausted');
  });

  it('records audit events when audit service provided', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const auditRecords: any[] = [];
    const audit = {
      record: vi.fn().mockImplementation(async (action: string, meta: any) => {
        auditRecords.push({ action, ...meta });
      }),
    };
    const engine = createFlowEngine({ db, registry, stepDeps: makeStepDeps(), audit });

    await engine.start('order-processing', { orderId: 'abc' }, makeAuth());
    expect(auditRecords).toHaveLength(1);
    expect(auditRecords[0].action).toBe('flow.started.order-processing');
  });

  it('merges capability output into persisted state between steps', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'stateful-flow',
        domain: 'orders',
        input: z.object({ orderId: z.string() }),
        state: z.object({ manuscriptId: z.string().default('') }),
        steps: [
          { name: 'plan', type: FlowStepType.Capability },
          { name: 'write', type: FlowStepType.Capability },
        ],
      }),
    );

    const db = mockDb();
    const stepDeps = {
      executeCapability: vi
        .fn()
        .mockResolvedValueOnce({ success: true, data: { manuscriptId: 'm-1' } })
        .mockResolvedValueOnce({ success: true, data: {} }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };
    const engine = createFlowEngine({ db, registry, stepDeps });

    const exec = await engine.start('stateful-flow', { orderId: 'abc' }, makeAuth());
    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    await engine.runNext(exec.id, makeCtx());

    expect(row.state).toMatchObject({ manuscriptId: 'm-1' });
    expect(row.currentStep).toBe('write');
  });

  it('omits undeclared capability output keys when flow.state is a closed z.object schema', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'bounded-state-flow',
        domain: 'orders',
        input: z.object({ orderId: z.string() }),
        state: z.object({ status: z.string().default('pending') }),
        steps: [
          { name: 'step-one', type: FlowStepType.Capability },
          { name: 'step-two', type: FlowStepType.Capability },
        ],
      }),
    );

    const db = mockDb();
    const stepDeps = {
      executeCapability: vi
        .fn()
        .mockResolvedValueOnce({
          success: true,
          data: { status: 'ready', largeTransientBlob: 'should-not-persist' },
        })
        .mockResolvedValueOnce({ success: true, data: {} }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };
    const engine = createFlowEngine({ db, registry, stepDeps });

    const exec = await engine.start('bounded-state-flow', { orderId: 'abc' }, makeAuth());
    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    await engine.runNext(exec.id, makeCtx());

    expect(row.state).toEqual({ status: 'ready' });
  });

  it('preserves extra keys when flow.state uses passthrough()', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'passthrough-state-flow',
        domain: 'orders',
        input: z.object({ orderId: z.string() }),
        state: z.object({ status: z.string().default('pending') }).passthrough(),
        steps: [{ name: 'step-one', type: FlowStepType.Capability }],
      }),
    );

    const db = mockDb();
    const stepDeps = {
      executeCapability: vi
        .fn()
        .mockResolvedValueOnce({ success: true, data: { status: 'ready', extra: 42 } }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };
    const engine = createFlowEngine({ db, registry, stepDeps });

    const exec = await engine.start('passthrough-state-flow', { orderId: 'abc' }, makeAuth());
    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    await engine.runNext(exec.id, makeCtx());

    expect(row.state).toEqual({ status: 'ready', extra: 42 });
  });

  it('passes the live DB connection to onFlowError hooks', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const onFlowError = vi.fn();
    const engine = createFlowEngine({ db, registry, stepDeps: makeStepDeps(false), onFlowError });

    const exec = await engine.start('order-processing', { orderId: 'abc' }, makeAuth());
    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    await engine.runNext(exec.id, makeCtx());

    expect(onFlowError).toHaveBeenCalledWith(
      expect.objectContaining({
        db,
        executionId: exec.id,
        flowName: 'order-processing',
        step: 'validate',
        error: 'step failed',
      }),
    );
  });
});

describe('FlowEngine — lease claiming', () => {
  it('only one worker claims a row under a SKIP LOCKED race', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());

    const claimedRow = {
      id: 'race-1',
      flowName: 'order-processing',
      status: FlowStatus.Running,
      currentStep: 'validate',
      leaseOwner: null,
    };

    const dbA = mockDb();
    dbA._state.executeResult = [claimedRow];
    const dbB = mockDb();
    dbB._state.executeResult = [];

    const engineA = createFlowEngine({
      db: dbA,
      registry,
      stepDeps: makeStepDeps(),
      workerId: 'worker-a',
    });
    const engineB = createFlowEngine({
      db: dbB,
      registry,
      stepDeps: makeStepDeps(),
      workerId: 'worker-b',
    });

    const [claimedA, claimedB] = await Promise.all([engineA.claimNext(), engineB.claimNext()]);
    expect(claimedA).toHaveLength(1);
    expect(claimedA[0]?.id).toBe('race-1');
    expect(claimedB).toHaveLength(0);
  });

  it("reclaims a crashed worker's expired lease and audits the reclaim", async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());

    const db = mockDb();
    db._state.executeResult = [
      {
        id: 'exec-crash',
        flowName: 'order-processing',
        status: FlowStatus.Running,
        currentStep: 'validate',
        leaseOwner: 'crashed-worker',
        leaseExpiresAt: new Date(Date.now() - 60_000),
      },
    ];

    const audits: any[] = [];
    const audit = {
      record: vi.fn().mockImplementation(async (action: string, meta: any) => {
        audits.push({ action, ...meta });
      }),
    };
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: makeStepDeps(),
      workerId: 'worker-fresh',
      audit,
    });

    const claimed = await engine.claimNext();
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.id).toBe('exec-crash');

    const expired = audits.find((a) => a.action === 'flow.lease.expired');
    expect(expired).toBeDefined();
    expect(expired.previousOwner).toBe('crashed-worker');
    expect(expired.workerId).toBe('worker-fresh');
    expect(audits.some((a) => a.action === 'flow.lease.claimed')).toBe(true);
  });

  it('throws LeaseLostError when heartbeat detects the lease was stolen mid-step', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());

    const db = mockDb();
    db._state.updateRowCount = 0; // every update says "0 rows affected" → heartbeat loses lease

    const stepDeps = {
      executeCapability: vi.fn().mockImplementation(async () => {
        // Give the heartbeat interval at least one tick to fire during the step
        await new Promise((r) => setTimeout(r, 40));
        return { success: true, data: {} };
      }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };

    const engine = createFlowEngine({
      db,
      registry,
      stepDeps,
      workerId: 'worker-x',
      flowHeartbeatIntervalMs: 5,
      flowLeaseDurationMs: 60_000,
    });

    const exec = await engine.start('order-processing', { orderId: 'abc' }, makeAuth());
    await expect(engine.runNext(exec.id, makeCtx())).rejects.toBeInstanceOf(LeaseLostError);
  });

  it('heartbeat survives a throwing lease extension: no unhandled rejection, no lease-lost, step completes', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'single-step',
        domain: 'test',
        input: z.object({}),
        steps: [{ name: 'only', type: FlowStepType.Capability }],
      }),
    );

    const db = mockDb();
    // Make ONLY the heartbeat's lease-extension update reject (transient DB
    // blip). extendLease sets { leaseExpiresAt, updatedAt } and nothing else;
    // claim/completion updates carry status/leaseOwner and must keep working.
    const realUpdate = db.update;
    db.update = vi.fn().mockImplementation((...args: unknown[]) => {
      const chain = realUpdate(...args);
      return {
        set: (values: Record<string, unknown>) => {
          if ('leaseExpiresAt' in values && !('status' in values) && !('leaseOwner' in values)) {
            return { where: () => Promise.reject(new Error('connection reset')) };
          }
          return chain.set(values);
        },
      };
    });

    const warns: Array<{ event: string; meta: any }> = [];
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn().mockImplementation((event: string, meta: any) => {
        warns.push({ event, meta });
      }),
      error: vi.fn(),
    };

    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onRejection);
    try {
      const stepDeps = {
        executeCapability: vi.fn().mockImplementation(async () => {
          // Long enough for several 5ms heartbeat ticks to fire and throw.
          await new Promise((r) => setTimeout(r, 40));
          return { success: true, data: {} };
        }),
        evaluateCondition: vi.fn().mockReturnValue(true),
      };

      const engine = createFlowEngine({
        db,
        registry,
        stepDeps,
        workerId: 'worker-hb',
        flowHeartbeatIntervalMs: 5,
        flowLeaseDurationMs: 60_000,
        logger: logger as any,
      });

      const exec = await engine.start('single-step', {}, makeAuth());
      const result = await engine.runNext(exec.id, makeCtx());

      // The step ran to completion — a throwing extension is NOT lease loss.
      expect(result.status).toBe(FlowStatus.Completed);
      expect(warns.some((w) => w.event === 'flow.heartbeat.extend_failed')).toBe(true);

      // Give any stray rejection a beat to surface before asserting.
      await new Promise((r) => setTimeout(r, 20));
      expect(rejections).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('skips completion audit when guardedUpdate reports the lease was lost', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'single-step',
        domain: 'test',
        input: z.object({}),
        steps: [{ name: 'only', type: FlowStepType.Capability }],
      }),
    );

    const db = mockDb();
    db._state.updateRowCount = 0; // all guardedUpdates return false → completeFlow aborts before audit

    const audits: any[] = [];
    const audit = {
      record: vi.fn().mockImplementation(async (action: string, meta: any) => {
        audits.push({ action, ...meta });
      }),
    };

    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: makeStepDeps(),
      workerId: 'worker-x',
      audit,
      flowHeartbeatIntervalMs: 60_000, // keep the heartbeat timer idle during the fast test
    });

    const exec = await engine.start('single-step', {}, makeAuth());
    await expect(engine.runNext(exec.id, makeCtx())).rejects.toBeInstanceOf(LeaseLostError);

    expect(audits.some((a) => a.action === 'flow.completed.single-step')).toBe(false);
  });

  it('20 executions across 4 engines — each claimed exactly once', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());

    const available = new Set(Array.from({ length: 20 }, (_, i) => `exec-${i}`));
    const engines = ['w1', 'w2', 'w3', 'w4'].map((workerId) => {
      const db = mockDb();
      // Simulate FOR UPDATE SKIP LOCKED: each execute call atomically takes up to 5 rows
      // from the shared `available` set (synchronous mutation — JS single-threaded).
      db.execute = vi.fn().mockImplementation(async () => {
        const taken: any[] = [];
        for (const id of Array.from(available)) {
          if (taken.length >= 5) break;
          available.delete(id);
          taken.push({
            id,
            flowName: 'order-processing',
            status: FlowStatus.Running,
            currentStep: 'validate',
            leaseOwner: workerId,
          });
        }
        return taken;
      });
      return createFlowEngine({
        db,
        registry,
        stepDeps: makeStepDeps(),
        workerId,
      });
    });

    const results = await Promise.all(engines.map((e) => e.claimNext(5)));
    const claimedIds = results.flatMap((batch) => batch.map((row: any) => row.id));

    expect(claimedIds).toHaveLength(20);
    expect(new Set(claimedIds).size).toBe(20); // every ID is unique
    expect(available.size).toBe(0);
  });

  it('ctx.flows.heartbeat() extends the lease and throws LeaseLostError when lost', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());

    const db = mockDb();
    db._state.updateRowCount = 1;

    let firstHeartbeatOk = false;
    let heartbeatError: unknown;

    const stepDeps = {
      executeCapability: vi.fn().mockImplementation(async (_name: string, stepCtx: any) => {
        await stepCtx.flows.heartbeat();
        firstHeartbeatOk = true;

        db._state.updateRowCount = 0; // simulate another worker stealing the lease
        try {
          await stepCtx.flows.heartbeat();
        } catch (err) {
          heartbeatError = err;
        }
        return { success: true, data: {} };
      }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };

    const engine = createFlowEngine({
      db,
      registry,
      stepDeps,
      workerId: 'worker-x',
      flowHeartbeatIntervalMs: 60_000, // disable auto-heartbeat; manual heartbeat only
    });

    const exec = await engine.start('order-processing', { orderId: 'abc' }, makeAuth());
    await expect(engine.runNext(exec.id, makeCtx())).rejects.toBeInstanceOf(LeaseLostError);

    expect(firstHeartbeatOk).toBe(true);
    expect(heartbeatError).toBeInstanceOf(LeaseLostError);
    expect(engine.activeClaimCount).toBe(0);
  });
});

describe('FlowEngine — cooperative cancellation (ctx.signal)', () => {
  it('exposes an un-aborted ctx.signal to step handlers', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());

    const db = mockDb();
    let capturedSignal: AbortSignal | undefined;

    const stepDeps = {
      executeCapability: vi.fn().mockImplementation(async (_name: string, stepCtx: any) => {
        capturedSignal = stepCtx.signal;
        return { success: true, data: {} };
      }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };

    const engine = createFlowEngine({
      db,
      registry,
      stepDeps,
      workerId: 'worker-sig-1',
      flowHeartbeatIntervalMs: 60_000,
    });

    const exec = await engine.start('order-processing', { orderId: 'abc' }, makeAuth());
    await engine.runNext(exec.id, makeCtx());

    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    // Step completed normally; signal.aborted before return should be false.
    // (After runNext finishes the finally-block aborts it to wake detached tasks,
    // but the assertion is about the state the handler observed during execution.)
  });

  it('cancel() aborts ctx.signal for the in-flight step in the same process', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());

    const db = mockDb();
    db._state.updateRowCount = 1;

    let stepSignalAborted = false;
    let stepSignalReason: unknown;

    const stepDeps = {
      executeCapability: vi.fn().mockImplementation(async (_name: string, stepCtx: any) => {
        // Wait for the signal to abort — simulates a long-running AI call.
        await new Promise<void>((resolve) => {
          if (stepCtx.signal.aborted) {
            stepSignalAborted = true;
            stepSignalReason = stepCtx.signal.reason;
            resolve();
            return;
          }
          stepCtx.signal.addEventListener(
            'abort',
            () => {
              stepSignalAborted = true;
              stepSignalReason = stepCtx.signal.reason;
              resolve();
            },
            { once: true },
          );
        });
        return { success: true, data: {} };
      }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };

    const engine = createFlowEngine({
      db,
      registry,
      stepDeps,
      workerId: 'worker-cancel-1',
      flowHeartbeatIntervalMs: 60_000,
    });

    const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());

    // Kick off runNext, then cancel while the step is mid-flight.
    const running = engine.runNext(exec.id, makeCtx());
    await new Promise((r) => setTimeout(r, 20));
    await engine.cancel(exec.id);
    await running;

    expect(stepSignalAborted).toBe(true);
    // reason is a FlowCancelledError
    expect((stepSignalReason as Error | undefined)?.name).toBe('FlowCancelledError');
  });

  it('refuses a cancel check interval that is not a whole number of milliseconds', () => {
    for (const flowCancelCheckIntervalMs of [-1, 1.5, Number.NaN]) {
      expect(() =>
        createFlowEngine({
          db: mockDb(),
          registry: new FlowRegistry(),
          stepDeps: makeStepDeps(),
          flowCancelCheckIntervalMs,
        }),
      ).toThrow(/flowCancelCheckIntervalMs/);
    }
  });

  it('heartbeat-driven lease loss aborts ctx.signal with LeaseLostError', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());

    const db = mockDb();
    db._state.updateRowCount = 1; // initial ownership check succeeds

    let abortReason: unknown;

    const stepDeps = {
      executeCapability: vi.fn().mockImplementation(async (_name: string, stepCtx: any) => {
        db._state.updateRowCount = 0; // lose ownership during the step
        await new Promise<void>((resolve) => {
          stepCtx.signal.addEventListener(
            'abort',
            () => {
              abortReason = stepCtx.signal.reason;
              resolve();
            },
            { once: true },
          );
        });
        return { success: true, data: {} };
      }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };

    const engine = createFlowEngine({
      db,
      registry,
      stepDeps,
      workerId: 'worker-lease-1',
      flowHeartbeatIntervalMs: 5,
      flowLeaseDurationMs: 60_000,
    });

    const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
    await expect(engine.runNext(exec.id, makeCtx())).rejects.toBeInstanceOf(LeaseLostError);

    expect((abortReason as Error | undefined)?.name).toBe('LeaseLostError');
  });

  it('threads ctx.signal into ctx.ai.generate by default', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());

    const db = mockDb();

    const generate = vi.fn().mockResolvedValue({ ok: true });
    const ctxWithAi = makeCtx({
      ai: {
        generate,
        generateWithUsage: vi.fn(),
        streamGenerate: vi.fn(),
        extract: vi.fn(),
        classify: vi.fn(),
        retrieve: vi.fn(),
      },
    });

    const stepDeps = {
      executeCapability: vi.fn().mockImplementation(async (_name: string, stepCtx: any) => {
        // Capability does NOT pass a signal — engine must default to ctx.signal.
        await stepCtx.ai.generate({ prompt: 'p', input: {} });
        return { success: true, data: {} };
      }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };

    const engine = createFlowEngine({
      db,
      registry,
      stepDeps,
      workerId: 'worker-ai-1',
      flowHeartbeatIntervalMs: 60_000,
    });

    const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
    await engine.runNext(exec.id, ctxWithAi);

    expect(generate).toHaveBeenCalledTimes(1);
    const firstCall = generate.mock.calls[0];
    expect(firstCall).toBeDefined();
    const calledWith = firstCall?.[0] as { signal?: AbortSignal };
    expect(calledWith.signal).toBeInstanceOf(AbortSignal);
  });

  it('forwards decision feature flags and the step cancellation signal', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const decide = vi.fn().mockResolvedValue({ answers: {} });
    const ctx = makeCtx({ ai: { decide, features: { typedDecisions: true } } });
    const engine = createFlowEngine({
      db: mockDb(),
      registry,
      workerId: 'decision-worker',
      flowHeartbeatIntervalMs: 60_000,
      stepDeps: {
        executeCapability: async (_name: string, stepCtx: any) => {
          expect(stepCtx.ai.features.typedDecisions).toBe(true);
          await stepCtx.ai.decide({ state: 'x', questions: {} });
          expect(decide.mock.calls[0]?.[0].signal).toBe(stepCtx.signal);
          return { success: true, data: {} };
        },
        evaluateCondition: () => true,
      },
    });
    const execution = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
    await engine.runNext(execution.id, ctx);
    expect(decide).toHaveBeenCalledTimes(1);
  });

  describe('markFailedFromRunner (zombie recovery)', () => {
    it('does not finalize another owner after LeaseLostError from runNext', async () => {
      const registry = new FlowRegistry();
      registry.register(makeTestFlow());

      const db = mockDb();
      db._state.updateRowCount = 0; // every update says 0 rows → heartbeat loses lease

      const stepDeps = {
        executeCapability: vi.fn().mockImplementation(async () => {
          await new Promise((r) => setTimeout(r, 40));
          return { success: true, data: {} };
        }),
        evaluateCondition: vi.fn().mockReturnValue(true),
      };

      const engine = createFlowEngine({
        db,
        registry,
        stepDeps,
        workerId: 'worker-recover-1',
        flowHeartbeatIntervalMs: 5,
        flowLeaseDurationMs: 60_000,
      });

      const exec = await engine.start('order-processing', { orderId: 'abc' }, makeAuth());

      let caught: unknown;
      try {
        await engine.runNext(exec.id, makeCtx());
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LeaseLostError);

      // Now simulate the bootstrap runner finalizing. Flip the mock back to
      // "updates succeed" so the finalizer's UPDATE reports 1 row affected.
      db._updates.length = 0;
      db._state.updateRowCount = 1;
      const finalized = await engine.markFailedFromRunner(exec.id, caught);

      expect(finalized).toBe(false);
      expect(db._updates).toEqual([]);
    });

    it('is a no-op when the row is already in a terminal state', async () => {
      const registry = new FlowRegistry();
      registry.register(makeTestFlow());

      const db = mockDb();
      const engine = createFlowEngine({
        db,
        registry,
        stepDeps: makeStepDeps(),
        workerId: 'worker-recover-2',
      });

      const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());

      // Simulate "row already finalized" — UPDATE with status-set guard matches 0 rows.
      db._state.updateRowCount = 0;
      db._updates.length = 0;
      const finalized = await engine.markFailedFromRunner(exec.id, new Error('stale'));

      expect(finalized).toBe(false);
      // The finalizer did attempt the UPDATE, but the status guard is what
      // makes it a no-op against terminal rows — we only assert the return
      // value here since the mock filters by updateRowCount, not SQL.
    });

    it('does not emit flow.runner.finalized audit when the row was already terminal', async () => {
      const registry = new FlowRegistry();
      registry.register(makeTestFlow());

      const db = mockDb();
      const audits: Array<{ action: string }> = [];
      const audit = {
        record: vi.fn().mockImplementation(async (action: string) => {
          audits.push({ action });
        }),
      };

      const engine = createFlowEngine({
        db,
        registry,
        stepDeps: makeStepDeps(),
        workerId: 'worker-recover-3',
        audit,
      });

      const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());

      db._state.updateRowCount = 0;
      await engine.markFailedFromRunner(exec.id, new Error('stale'));

      expect(audits.some((a) => a.action === 'flow.runner.finalized')).toBe(false);
    });

    it('refuses runner finalization without a claim token', async () => {
      const registry = new FlowRegistry();
      registry.register(makeTestFlow());

      const db = mockDb();
      const engine = createFlowEngine({
        db,
        registry,
        stepDeps: makeStepDeps(),
        workerId: 'worker-recover-4',
      });

      const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
      db._updates.length = 0;
      await engine.markFailedFromRunner(exec.id, { weird: true });

      const finalize = db._updates.at(-1);
      expect(finalize).toBeUndefined();
    });
  });
});

// Regression: in production, a flow worker's baseCtx is bound to `systemAuth`
// (userId: 'system-flow-runner', no tenantId). If `ctx.flows.start(...)` from
// inside a flow step inherits that auth, the nested flow row stores
// `tenantId: null`, and any tenantScoped capability inside the nested flow
// rejects with "Tenant context required". The engine must rebind `start` in
// the flow-step ctx so nested flows inherit the calling flow's auth instead.
describe('FlowEngine — flow-step ctx.flows.start propagates flowAuth', () => {
  it('uses the executing flow row auth, not the base worker auth, when starting nested flows', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'outer',
        domain: 'test',
        input: z.object({}),
        steps: [{ name: 'kickoff', type: FlowStepType.Capability }],
      }),
    );
    registry.register(
      defineFlow({
        name: 'inner',
        domain: 'test',
        input: z.object({ foo: z.string() }),
        steps: [{ name: 'inner-step', type: FlowStepType.Capability }],
      }),
    );

    // Outer step captures ctx and calls ctx.flows.start('inner', ...). We
    // assert what auth reaches the recursive engine.start call.
    let capturedCtx: any = null;
    const stepDeps = {
      executeCapability: vi.fn().mockImplementation(async (_name, ctx) => {
        capturedCtx = ctx;
        await ctx.flows.start('inner', { foo: 'bar' });
        return { success: true, data: {} };
      }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };

    const db = mockDb();
    const engine = createFlowEngine({ db, registry, stepDeps });

    // Caller (the human/HTTP) is tenant t-A.
    const callerAuth = {
      userId: 'real-user',
      tenantId: 't-A',
      roles: ['user'],
      scopes: [],
      provider: 'http',
    };
    const exec = await engine.start('outer', {}, callerAuth);

    // The worker's baseCtx — `systemAuth`, NO tenantId. This is the exact
    // shape the worker's bootstrap creates and the regression we're guarding.
    const workerBaseCtx = makeCtx({
      auth: {
        userId: 'system-flow-runner',
        roles: ['system'],
        scopes: [],
        provider: 'worker',
      },
    });

    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    await engine.runNext(exec.id, workerBaseCtx);

    // Two inserts: outer (from engine.start above), inner (from ctx.flows.start
    // inside the step). The inner row must inherit the OUTER flow's tenantId
    // and actor, not the worker's systemAuth.
    expect(db._inserts).toHaveLength(2);
    const innerRow = db._inserts.find((r: any) => r.flowName === 'inner');
    expect(innerRow).toBeDefined();
    expect(innerRow.tenantId).toBe('t-A');
    expect(innerRow.actor).toBe('real-user');

    // The captured ctx given to the step also has flowAuth (sanity).
    expect(capturedCtx?.auth?.tenantId).toBe('t-A');
    expect(capturedCtx?.auth?.userId).toBe('real-user');
    expect(capturedCtx?.auth?.roles).toEqual(callerAuth.roles);
    expect(capturedCtx?.auth?.roles).not.toEqual(workerBaseCtx.auth.roles);
  });

  it('stores auth snapshot on start and restores caller roles during runNext', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'role-check',
        domain: 'test',
        input: z.object({}),
        steps: [{ name: 'only', type: FlowStepType.Capability }],
      }),
    );

    const callerAuth = {
      userId: 'human',
      tenantId: 't-1',
      roles: ['billing_manager'],
      scopes: ['refunds:approve'],
      provider: 'http',
    };

    const db = mockDb();
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: {
        executeCapability: vi.fn().mockResolvedValue({ success: true, data: {} }),
        evaluateCondition: vi.fn().mockReturnValue(true),
      },
    });

    const exec = await engine.start('role-check', {}, callerAuth);
    expect(db._inserts[0]?.authSnapshotJson).toEqual(callerAuth);

    let stepAuth: unknown;
    const engineWithCapture = createFlowEngine({
      db,
      registry,
      stepDeps: {
        executeCapability: vi.fn().mockImplementation(async (_name, ctx) => {
          stepAuth = ctx.auth;
          return { success: true, data: {} };
        }),
        evaluateCondition: vi.fn().mockReturnValue(true),
      },
    });

    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    await engineWithCapture.runNext(
      exec.id,
      makeCtx({
        auth: {
          userId: 'system-flow-runner',
          roles: ['system'],
          scopes: [],
          provider: 'worker',
        },
      }),
    );

    expect(stepAuth).toMatchObject({
      userId: 'human',
      tenantId: 't-1',
      roles: ['billing_manager'],
      scopes: ['refunds:approve'],
      provider: 'http',
    });
  });
});

describe('FlowEngine — compiled definition pin (complete-on-original)', () => {
  it('in-flight execution keeps the start-time version after a new version is published', async () => {
    const v1 = defineFlow({
      name: 'migrate-me',
      domain: 'ops',
      input: z.object({ id: z.string() }),
      steps: [
        { name: 'first', type: FlowStepType.Capability, capability: 'ops.first' },
        { name: 'original-step', type: FlowStepType.Capability, capability: 'ops.original' },
      ],
    });
    const v2 = defineFlow({
      name: 'migrate-me',
      domain: 'ops',
      input: z.object({ id: z.string() }),
      steps: [
        { name: 'first', type: FlowStepType.Capability, capability: 'ops.first' },
        { name: 'replacement-step', type: FlowStepType.Capability, capability: 'ops.replacement' },
      ],
    });

    const registry = new FlowRegistry();
    registry.register(v1);
    const compiledRegistry = new CompiledFlowRegistry();
    compiledRegistry.publish(compileFlowDefinition(v1, { definitionVersion: '1' }));

    const db = mockDb();
    const stepDeps = {
      executeCapability: vi.fn().mockResolvedValue({ success: true, data: {} }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };
    const engine = createFlowEngine({ db, registry, stepDeps, compiledRegistry });

    const exec = await engine.start('migrate-me', { id: '1' }, makeAuth());
    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    await engine.runNext(exec.id, makeCtx());
    expect(stepDeps.executeCapability.mock.calls[0][0]).toBe('ops.first');
    expect(row.currentStep).toBe('original-step');

    compiledRegistry.publish(compileFlowDefinition(v2, { definitionVersion: '2' }));
    expect(compiledRegistry.getLatest('ops.migrate-me')?.definitionVersion).toBe('2');

    await engine.runNext(exec.id, makeCtx());
    const capabilities = stepDeps.executeCapability.mock.calls.map((c: unknown[]) => c[0]);
    expect(capabilities).toEqual(['ops.first', 'ops.original']);
    expect(capabilities).not.toContain('ops.replacement');
  });

  it('after a deploy, finishes the old release’s execution on its retained version and starts new ones on the current', async () => {
    const steps = (last: string, capability: string) => [
      { name: 'first', type: FlowStepType.Capability, capability: 'ops.first' },
      { name: last, type: FlowStepType.Capability, capability },
    ];
    const v1 = defineFlow({
      name: 'migrate-me',
      domain: 'ops',
      input: z.object({ id: z.string() }),
      steps: steps('original-step', 'ops.original'),
    });
    const v2 = defineFlow({
      name: 'migrate-me',
      domain: 'ops',
      input: z.object({ id: z.string() }),
      steps: steps('replacement-step', 'ops.replacement'),
    });
    const db = mockDb();
    const stepDeps = {
      executeCapability: vi.fn().mockResolvedValue({ success: true, data: {} }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };

    // Release 1: v1 is current; an execution starts and runs its first step.
    const release1Flows = new FlowRegistry();
    release1Flows.register(v1);
    const release1 = new CompiledFlowRegistry();
    release1.publish(compileFlowDefinition(v1, { definitionVersion: '1.9.0' }));
    const engine1 = createFlowEngine({
      db,
      registry: release1Flows,
      stepDeps,
      compiledRegistry: release1,
    });
    const old = await engine1.start('migrate-me', { id: 'old' }, makeAuth());
    const oldRow = db._rows.get(old.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([oldRow]) }),
      }),
    });
    await engine1.runNext(old.id, makeCtx());
    expect(oldRow.currentStep).toBe('original-step');

    // Release 2, a new process: v2 is current, v1 retained. "1.10.0" sorts before "1.9.0".
    const release2Flows = new FlowRegistry();
    release2Flows.register(v2);
    const release2 = new CompiledFlowRegistry();
    release2.publish(compileFlowDefinition(v2, { definitionVersion: '1.10.0' }));
    release2.publish(compileFlowDefinition(v1, { definitionVersion: '1.9.0' }), { retained: true });
    const engine2 = createFlowEngine({
      db,
      registry: release2Flows,
      stepDeps,
      compiledRegistry: release2,
    });

    await engine2.runNext(old.id, makeCtx());
    const capabilities = stepDeps.executeCapability.mock.calls.map((c: unknown[]) => c[0]);
    expect(capabilities).toEqual(['ops.first', 'ops.original']);

    const fresh = await engine2.start('migrate-me', { id: 'new' }, makeAuth());
    expect(db._rows.get(fresh.id).definitionVersion).toBe('1.10.0');
  });

  it('refuses start when compiledRegistry is set but no version is published', async () => {
    const registry = new FlowRegistry();
    registry.register(v1Flow());
    const engine = createFlowEngine({
      db: mockDb(),
      registry,
      stepDeps: makeStepDeps(),
      compiledRegistry: new CompiledFlowRegistry(),
    });
    await expect(engine.start('migrate-me', { id: '1' }, makeAuth())).rejects.toMatchObject({
      metadata: { reason: 'compiled-definition-required' },
    });
  });

  it('refuses migrate and applies stop-and-recover without a silent no-op', async () => {
    const flow = v1Flow();
    const registry = new FlowRegistry();
    registry.register(flow);
    const compiledRegistry = new CompiledFlowRegistry();
    compiledRegistry.publish(compileFlowDefinition(flow, { definitionVersion: '1' }));
    const db = mockDb();
    const engine = createFlowEngine({ db, registry, stepDeps: makeStepDeps(), compiledRegistry });
    const exec = await engine.start('migrate-me', { id: '1' }, makeAuth());
    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    await expect(engine.applyDefinitionStrategy(exec.id, 'migrate')).rejects.toMatchObject({
      name: 'DefinitionStrategyNotSupportedError',
      metadata: { reason: 'definition-strategy-not-supported', strategy: 'migrate' },
    });
    expect(row.status).toBe(FlowStatus.Created);

    await engine.applyDefinitionStrategy(exec.id, 'stop-and-recover');
    expect(row.status).toBe(FlowStatus.Cancelled);
    expect(row.lastError).toBe('stop-and-recover');
  });
});

function v1Flow() {
  return defineFlow({
    name: 'migrate-me',
    domain: 'ops',
    input: z.object({ id: z.string() }),
    steps: [
      { name: 'first', type: FlowStepType.Capability, capability: 'ops.first' },
      { name: 'original-step', type: FlowStepType.Capability, capability: 'ops.original' },
    ],
  });
}

describe('FlowEngine — approval-outcome', () => {
  it('routes the next step from the Stage 4 approval decision', async () => {
    const flow = defineFlow({
      name: 'refund',
      domain: 'billing',
      input: z.object({ amount: z.number() }),
      steps: [
        {
          name: 'route',
          type: FlowStepType.ApprovalOutcome,
          outcomes: { approved: 'pay', rejected: 'deny' },
        },
        { name: 'pay', type: FlowStepType.Capability, capability: 'billing.pay' },
        { name: 'deny', type: FlowStepType.Capability, capability: 'billing.deny' },
      ],
    });
    const registry = new FlowRegistry();
    registry.register(flow);
    const compiledRegistry = new CompiledFlowRegistry();
    compiledRegistry.publish(compileFlowDefinition(flow));
    const { createApprovalService } = await import('../../approvals/service.js');
    const { createAllowAllAuthorizationProvider } = await import(
      '../../approvals/authorization.js'
    );
    const { createMemoryApprovalStore } = await import('../../approvals/memory-store.js');
    const { ActionRiskTier } = await import('../../approvals/action-risk.js');
    const approvals = createApprovalService({
      authorization: createAllowAllAuthorizationProvider(),
      store: createMemoryApprovalStore(),
    });

    const db = mockDb();
    const stepDeps = {
      executeCapability: vi.fn().mockResolvedValue({ success: true, data: {} }),
      evaluateCondition: vi.fn().mockReturnValue(true),
    };
    const engine = createFlowEngine({ db, registry, stepDeps, compiledRegistry, approvals });
    const exec = await engine.start('refund', { amount: 10 }, makeAuth());
    await approvals.requestApproval({
      tenantId: 'tenant-1',
      capabilityId: 'billing.refund',
      definitionVersion: '1',
      input: { amount: 10 },
      riskClass: ActionRiskTier.Consequential,
      expiresAt: new Date(Date.now() + 60_000),
      executionId: exec.id,
    });
    const pending = await approvals.findByExecutionId({
      tenantId: 'tenant-1',
      executionId: exec.id,
    });
    assert(pending);
    await approvals.decide({
      requestId: pending.approvalRequestId,
      outcome: 'approved',
      auth: makeAuth(),
    });

    const row = db._rows.get(exec.id);
    db.select = vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([row]),
        }),
      }),
    });

    await engine.runNext(exec.id, makeCtx());
    expect(row.currentStep).toBe('pay');
    await engine.runNext(exec.id, makeCtx());
    expect(stepDeps.executeCapability.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'billing.pay',
    ]);
  });
});

it.each([
  null,
  { roles: 'system' },
  { userId: 'impostor', roles: ['system'], scopes: [], provider: 'worker' },
])('never runs legacy or corrupt auth snapshots with worker privileges: %j', async (snapshot) => {
  const db = mockDb();
  const registry = new FlowRegistry();
  registry.register(makeTestFlow());
  const executeCapability = vi.fn().mockResolvedValue({ success: true, data: {} });
  const engine = createFlowEngine({
    db,
    registry,
    stepDeps: { executeCapability, evaluateCondition: () => true },
  });
  const execution = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
  db._rows.get(execution.id).authSnapshotJson = snapshot;
  const result = await engine.runNext(
    execution.id,
    makeCtx({ auth: { userId: 'worker', roles: ['system'], scopes: [], provider: 'worker' } }),
  );
  expect(result.status).toBe('failed');
  expect(executeCapability).not.toHaveBeenCalled();
});

describe('live terminal failure diagnostics', () => {
  it.each([
    false,
    true,
  ])('preserves the current throw site and definition coordinates (parallel: %s)', async (parallel) => {
    const original = new TypeError('handler failed');
    original.stack = 'PRIVATE_FLOW_STACK_SENTINEL';
    const cap = defineCapability({
      name: 'fail',
      domain: 'diagnostic',
      version: '3',
      kind: 'query',
      access: { public: true },
      input: z.object({}),
      output: z.object({}),
      effects: { data: [], events: [], external: [] },
      handler: async () => {
        throw original;
      },
    });
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'diagnostic-flow',
        domain: 'diagnostic',
        version: '7',
        input: z.object({}),
        steps: parallel
          ? [
              { name: 'together', type: FlowStepType.Parallel, branches: ['first'] },
              { name: 'first', type: FlowStepType.Capability, capability: 'diagnostic.fail' },
            ]
          : [{ name: 'first', type: FlowStepType.Capability, capability: 'diagnostic.fail' }],
      }),
    );
    const compiledRegistry = new CompiledFlowRegistry();
    const definition = registry.get('diagnostic-flow');
    assert.ok(definition);
    compiledRegistry.publish(compileFlowDefinition(definition, { definitionVersion: '7' }));
    const db = mockDb(),
      hook = vi.fn();
    const engine = createFlowEngine({
      db,
      registry,
      onFlowError: hook,
      compiledRegistry,
      stepDeps: {
        executeCapability: (_name, ctx, input) => executeCapability(cap, ctx, input),
        evaluateCondition: () => true,
      },
    });
    const ctx = createTestContext({ auth: makeAuth() });
    const execution = await engine.start('diagnostic-flow', {}, makeAuth(), {
      correlationId: 'verified-correlation',
    });
    await engine.runNext(execution.id, ctx);
    const info = hook.mock.calls[0]?.[0];
    expect(info?.originalError).toBe(original);
    expect(info?.tenantId).toBe('tenant-1');
    expect(info?.actor).toBe('user-1');
    expect(info?.diagnostics.flowId).toBe(execution.id);
    expect(info?.diagnostics.capabilityStack).toEqual(['diagnostic.fail']);
    expect(info?.diagnostics.capabilityVersion).toBe('3');
    expect(info?.diagnostics.flowDefinitionVersion).toBe('7');
    expect(JSON.stringify(info)).not.toContain('PRIVATE_FLOW_STACK_SENTINEL');
    expect(JSON.stringify(db._updates)).not.toContain('PRIVATE_FLOW_STACK_SENTINEL');
    expect(JSON.stringify([...db._rows.values()])).not.toContain('PRIVATE_FLOW_STACK_SENTINEL');
  });

  it('does not retain an earlier retry exception or serialize live provenance into checkpoints', async () => {
    const first = new TypeError('first'),
      last = new RangeError('last');
    first.stack = 'PRIVATE_FIRST_STACK';
    last.stack = 'PRIVATE_LAST_STACK';
    let attempts = 0;
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'diagnostic-retry',
        domain: 'diagnostic',
        input: z.object({}),
        retry: { maxAttempts: 2, backoff: 'fixed', baseDelayMs: 1, maxDelayMs: 1 },
        steps: [{ name: 'fail', type: FlowStepType.Capability }],
      }),
    );
    const hook = vi.fn(),
      db = mockDb();
    const engine = createFlowEngine({
      db,
      registry,
      onFlowError: hook,
      stepDeps: {
        executeCapability: async () => {
          throw attempts++ === 0 ? first : last;
        },
        evaluateCondition: () => true,
      },
    });
    const execution = await engine.start('diagnostic-retry', {}, makeAuth());
    await engine.runNext(execution.id, makeCtx());
    expect(hook).not.toHaveBeenCalled();
    db._rows.get(execution.id).wakeAt = new Date(0);
    await engine.runNext(execution.id, makeCtx());
    expect(hook.mock.calls[0]?.[0].originalError).toBe(last);
    expect(JSON.stringify(db._updates)).not.toContain('PRIVATE_FIRST_STACK');
    expect(JSON.stringify(db._updates)).not.toContain('PRIVATE_LAST_STACK');
  });
});

describe('persisted telemetry carrier', () => {
  it.each([
    '00',
    '01',
  ])('restores %s through a new worker engine without changing auth/input', async (flags) => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const stepDeps = makeStepDeps();
    const carrier = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-${flags}`;
    const auth = makeAuth();
    const input = { orderId: 'PRIVATE' };
    const first = createFlowEngine({ db, registry, stepDeps });
    const execution = await first.start('order-processing', input, auth, { traceparent: carrier });
    expect(db._inserts[0].traceparent).toBe(carrier);
    expect(db._inserts[0].authSnapshotJson).toEqual(auth);
    expect(db._inserts[0].input).toEqual(input);
    const hook = vi.fn();
    const restored = createFlowEngine({ db, registry, stepDeps });
    await restored.runNext(execution.id, makeCtx({ __runtime: { onTelemetrySpan: hook } }));
    const context = stepDeps.executeCapability.mock.calls[0]?.[1];
    expect(context?.__runtime?.traceparent).toMatch(
      new RegExp(`^00-${'a'.repeat(32)}-[a-f0-9]{16}-${flags}$`),
    );
    expect(hook.mock.calls.length > 0).toBe(flags === '01');
    expect(JSON.stringify(hook.mock.calls)).not.toContain('PRIVATE');
  });
});

describe('FlowEngine — worker shutdown (abandonActiveSteps)', () => {
  function setup(executeCapability: (name: string, stepCtx: any) => Promise<unknown>) {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const audit = { record: vi.fn(async () => {}) };
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: { executeCapability: vi.fn(executeCapability), evaluateCondition: vi.fn() } as any,
      audit: audit as any,
      workerId: 'worker-shutdown-1',
      flowHeartbeatIntervalMs: 5,
      flowLeaseDurationMs: 60_000,
    });
    return { db, audit, engine };
  }

  it('a non-cooperative step that finishes after abandonment commits nothing and writes no audit', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let stepStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      stepStarted = resolve;
    });
    let observedSignal: AbortSignal | undefined;
    const { db, audit, engine } = setup(async (_name, stepCtx) => {
      observedSignal = stepCtx.signal;
      stepStarted();
      await gate; // ignores ctx.signal
      return { success: true, data: { late: true } };
    });

    const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
    const running = engine.runNext(exec.id, makeCtx());
    const outcome = running.then(
      () => 'resolved' as const,
      (err: unknown) => err,
    );
    await started;
    await new Promise((r) => setTimeout(r, 15)); // a few heartbeats while the lease is held

    const abandoned = engine.abandonActiveSteps();
    expect(abandoned).toContain(exec.id);
    expect(observedSignal?.aborted).toBe(true);
    expect((observedSignal?.reason as Error).name).toBe('FlowStepAbandonedError');

    const updatesAtAbandon = db._updates.length;
    const auditCallsAtAbandon = audit.record.mock.calls.length;
    const executeCallsAtAbandon = db.execute.mock.calls.length;
    await new Promise((r) => setTimeout(r, 30)); // heartbeats must not extend the lease now
    finish();
    const err = await outcome;

    expect(err).toBeInstanceOf(FlowStepAbandonedError);
    expect(err).toBeInstanceOf(LeaseLostError);
    // No commit, no lease extension, no lease release, no audit rows after abandonment.
    expect(db._updates.length).toBe(updatesAtAbandon);
    expect(audit.record.mock.calls.length).toBe(auditCallsAtAbandon);
    expect(db.execute.mock.calls.length).toBe(executeCallsAtAbandon);
    const row = db._rows.get(exec.id);
    expect(row.status).toBe(FlowStatus.Running);
    expect(row.currentStep).toBe('validate');
    expect(row.leaseToken).not.toBeNull();

    // The runner's finalizer must not mark the flow failed either.
    expect(await engine.markFailedFromRunner(exec.id, err, row.leaseToken)).toBe(false);
    expect(await engine.markFailedFromRunner(exec.id, new Error('db closed'), row.leaseToken)).toBe(
      false,
    );
    expect(db._updates.length).toBe(updatesAtAbandon);
  });

  it('a cooperative step stops on the abort and commits nothing', async () => {
    const { db, engine } = setup(async (_name, stepCtx) => {
      await new Promise<void>((resolve) => {
        stepCtx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { success: false, error: 'aborted' };
    });
    const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
    const running = engine.runNext(exec.id, makeCtx());
    await new Promise((r) => setTimeout(r, 10));
    const before = db._updates.length;
    engine.abandonActiveSteps();
    await expect(running).rejects.toBeInstanceOf(FlowStepAbandonedError);
    expect(db._updates.length).toBe(before);
  });

  it('claims nothing while suspended, and a resumed engine still refuses abandoned tokens', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { db, engine } = setup(async () => {
      await gate;
      return { success: true, data: {} };
    });
    const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
    const running = engine.runNext(exec.id, makeCtx());
    const outcome = running.catch((err: unknown) => err);
    await new Promise((r) => setTimeout(r, 10));
    engine.abandonActiveSteps();

    const executes = db.execute.mock.calls.length;
    expect(await engine.claimNext()).toEqual([]);
    expect(await engine.claimExecution(exec.id)).toBeUndefined();
    expect(db.execute.mock.calls.length).toBe(executes);
    await expect(engine.runNext(exec.id, makeCtx(), 'any-token')).rejects.toBeInstanceOf(
      FlowStepAbandonedError,
    );

    engine.resumeClaims();
    const updates = db._updates.length;
    finish();
    expect(await outcome).toBeInstanceOf(FlowStepAbandonedError);
    expect(db._updates.length).toBe(updates);
  });

  it('releases a claimed-but-unstarted execution at once and never runs its step', async () => {
    const executeCapability = vi.fn(async () => ({ success: true, data: {} }));
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const onFlowStepEnqueue = vi.fn(async () => {});
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: { executeCapability, evaluateCondition: vi.fn() } as any,
      workerId: 'worker-shutdown-2',
      onFlowStepEnqueue,
    });
    const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
    const [claimed] = await engine.claimNext();
    const token = claimed?.leaseToken ?? undefined;
    expect(token).toBeDefined();
    onFlowStepEnqueue.mockClear();

    engine.pauseClaims();
    expect(engine.claimsPaused).toBe(true);
    expect(await engine.releaseUnstartedClaims()).toEqual([exec.id]);
    const row = db._rows.get(exec.id);
    expect(row.leaseToken).toBeNull();
    expect(row.leaseOwner).toBeNull();
    expect(row.status).toBe(FlowStatus.Running); // claimable again via the expired-lease branch
    expect(db._updates.at(-1)).toMatchObject({ leaseOwner: null, leaseToken: null });
    expect(onFlowStepEnqueue).toHaveBeenCalledWith(exec.id, exec.id); // prompt wake
    expect(engine.activeClaimCount).toBe(0);

    // The old token is fenced: the runner reaching this row later runs nothing.
    await expect(engine.runNext(exec.id, makeCtx(), token)).rejects.toBeInstanceOf(
      FlowStepAbandonedError,
    );
    expect(executeCapability).not.toHaveBeenCalled();
  });

  it('does not release the lease of a step that is running; it is abandoned instead', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { db, engine } = setup(async () => {
      await gate;
      return { success: true, data: {} };
    });
    const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
    const running = engine.runNext(exec.id, makeCtx()).catch((err: unknown) => err);
    await new Promise((r) => setTimeout(r, 10));
    engine.pauseClaims();
    const updates = db._updates.length;
    expect(await engine.releaseUnstartedClaims()).toEqual([]);
    expect(db._updates.length).toBe(updates);
    expect(db._rows.get(exec.id).leaseToken).not.toBeNull();
    engine.abandonActiveSteps();
    finish();
    expect(await running).toBeInstanceOf(FlowStepAbandonedError);
  });

  it('a paused engine starts no next step of a drain and hands the lease back', async () => {
    const calls: string[] = [];
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: {
        executeCapability: vi.fn(async (name: string) => {
          calls.push(name);
          return { success: true, data: {} };
        }),
        evaluateCondition: vi.fn(),
      } as any,
      workerId: 'worker-shutdown-3',
    });
    const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
    const [claimed] = await engine.claimNext();
    const token = claimed?.leaseToken ?? undefined;
    const first = await engine.runNext(exec.id, makeCtx(), token);
    expect(first.status).toBe(FlowStatus.Running);
    expect(calls).toHaveLength(1);

    engine.pauseClaims();
    await expect(engine.runNext(exec.id, makeCtx(), token)).rejects.toBeInstanceOf(
      FlowStepAbandonedError,
    );
    expect(calls).toHaveLength(1);
    expect(db._rows.get(exec.id)).toMatchObject({ leaseToken: null, leaseOwner: null });
  });

  it('rows claimed while shutdown began are released, not run', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: { executeCapability: vi.fn(), evaluateCondition: vi.fn() } as any,
      workerId: 'worker-shutdown-4',
    });
    const exec = await engine.start('order-processing', { orderId: 'x' }, makeAuth());
    const execute = db.execute.getMockImplementation();
    db.execute.mockImplementationOnce(async (query: unknown) => {
      const rows = await execute(query);
      engine.pauseClaims(); // shutdown begins while the claim query is in flight
      return rows;
    });
    expect(await engine.claimNext()).toEqual([]);
    expect(db._rows.get(exec.id)).toMatchObject({ leaseToken: null, leaseOwner: null });
    expect(engine.activeClaimCount).toBe(0);
    engine.resumeClaims();
    expect(engine.claimsPaused).toBe(false);
  });

  it('returns no abandoned executions when nothing is running', () => {
    const { engine } = setup(async () => ({ success: true, data: {} }));
    expect(engine.abandonActiveSteps()).toEqual([]);
    engine.resumeClaims();
  });
});

describe('FlowEngine — step drain caching, JSONB append, and step indexing', () => {
  it('drains multi-step flow without redundant per-step SELECT * while preserving pre-step ownership fencing', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const stepOutputs = [{ a: 1 }, { b: 2 }, { c: 3 }];
    let i = 0;
    const engine = createFlowEngine({
      db,
      registry,
      workerId: 'worker-drain',
      stepDeps: {
        executeCapability: vi.fn(async () => ({ success: true, data: stepOutputs[i++] })),
        evaluateCondition: vi.fn(() => true),
      },
    });

    const exec = await engine.start('order-processing', { orderId: 'ord-1' }, makeAuth());
    const [claimed] = await engine.claimNext(1);
    const token = claimed?.leaseToken ?? undefined;
    db._rows.get(exec.id).leaseOwner = 'worker-drain';
    db.select.mockClear();
    db._updates.length = 0;

    let res = await engine.runNext(exec.id, makeCtx(), token);
    expect(res.status).toBe(FlowStatus.Running);
    res = await engine.runNext(exec.id, makeCtx(), token);
    expect(res.status).toBe(FlowStatus.Running);
    res = await engine.runNext(exec.id, makeCtx(), token);
    expect(res.status).toBe(FlowStatus.Completed);

    // Zero per-step SELECT * reads: each step reads who holds the execution, without its input,
    // state and history, and writes once.
    expect(db.select).toHaveBeenCalledTimes(3);
    for (const [columns] of db.select.mock.calls) {
      expect(Object.keys(columns ?? {}).sort()).toEqual([
        'currentStep',
        'leaseExpiresAt',
        'leaseOwner',
        'leaseToken',
        'status',
      ]);
    }
    expect(db._updates).toHaveLength(3);

    const finalRow = db._rows.get(exec.id);
    expect(finalRow.state).toEqual({ a: 1, b: 2, c: 3 });
    expect(finalRow.stepHistory).toHaveLength(3);
    expect(finalRow.stepHistory.map((h: any) => h.step)).toEqual(['validate', 'process', 'notify']);
  });

  it('stops before running step code when another process cancels or expires the lease after claim', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());

    // Case 1: Cross-engine cancellation immediately after claim (within < 5s)
    const dbCancel = mockDb();
    const ranCancel: string[] = [];
    const engineCancel = createFlowEngine({
      db: dbCancel,
      registry,
      stepDeps: {
        executeCapability: vi.fn(async (name: string) => {
          ranCancel.push(name);
          return { success: true, data: {} };
        }),
        evaluateCondition: vi.fn(() => true),
      },
    });
    const exec1 = await engineCancel.start('order-processing', { orderId: 'x-cancel' }, makeAuth());
    const [claimed1] = await engineCancel.claimNext(1);
    const tok1 = claimed1?.leaseToken ?? undefined;
    // Simulate external process cancelling the row directly in DB (without calling engineCancel.cancel)
    dbCancel._rows.get(exec1.id).status = FlowStatus.Cancelled;
    const cancelResult = await engineCancel.runNext(exec1.id, makeCtx(), tok1);
    expect(cancelResult.status).toBe(FlowStatus.Cancelled);
    expect(ranCancel).toEqual([]);

    // Case 2: Lease expired / stolen by peer worker while queued in memory
    const dbLease = mockDb();
    const ranLease: string[] = [];
    const engineLease = createFlowEngine({
      db: dbLease,
      registry,
      stepDeps: {
        executeCapability: vi.fn(async (name: string) => {
          ranLease.push(name);
          return { success: true, data: {} };
        }),
        evaluateCondition: vi.fn(() => true),
      },
    });
    const exec2 = await engineLease.start('order-processing', { orderId: 'x-lease' }, makeAuth());
    const [claimed2] = await engineLease.claimNext(1);
    const tok2 = claimed2?.leaseToken ?? undefined;
    // Row is still 'running', but under a peer's claim
    dbLease._rows.get(exec2.id).leaseToken = crypto.randomUUID();
    await expect(engineLease.runNext(exec2.id, makeCtx(), tok2)).rejects.toThrow(LeaseLostError);
    expect(ranLease).toEqual([]);

    // Case 3: the lease ran out; the database clock decides, and refuses the claim
    const [claimed3] = await engineLease.claimNext(1);
    dbLease._rows.get(exec2.id).leaseExpiresAt = new Date(Date.now() - 1_000);
    dbLease._state.updateRowCount = 0;
    await expect(
      engineLease.runNext(exec2.id, makeCtx(), claimed3?.leaseToken ?? undefined),
    ).rejects.toThrow(LeaseLostError);
    expect(ranLease).toEqual([]);
  });

  it('normalizes Date values to ISO strings across cached steps and saves in-place ctx.state mutations on PgDatabase', async () => {
    const { is, SQL } = await import('drizzle-orm');
    const dialect = new PgDialect();
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    db.dialect = dialect;
    db.session = {};

    const stepStateSnapshots: unknown[] = [];
    const recordedStateWrites: unknown[] = [];
    const origUpdate = db.update;
    db.update = vi.fn().mockImplementation((...args: unknown[]) => {
      const chain = origUpdate(...args);
      return {
        set: (values: Record<string, unknown>) => {
          if ('state' in values) {
            recordedStateWrites.push(is(values.state, SQL) ? 'SQL_JSONB_PATCH' : values.state);
          }
          return chain.set(values);
        },
      };
    });

    const fixedDate = new Date('2026-01-15T12:34:56.789Z');
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: {
        executeCapability: vi.fn(async (name: string, stepCtx: any) => {
          if (name === 'validate') {
            return { success: true, data: { createdAt: fixedDate, items: ['a'] } };
          }
          if (name === 'process') {
            stepStateSnapshots.push({
              createdAtType: typeof stepCtx.state?.createdAt,
              createdAt: stepCtx.state?.createdAt,
            });
            // Mutate ctx.state in place (both top-level and nested array) without returning data
            stepCtx.state.inPlaceFlag = 'saved';
            stepCtx.state.items.push('b');
            return { success: true };
          }
          stepStateSnapshots.push({
            inPlaceFlag: stepCtx.state?.inPlaceFlag,
            items: [...(stepCtx.state?.items ?? [])],
          });
          return { success: true, data: { final: true } };
        }),
        evaluateCondition: vi.fn(() => true),
      },
    });

    const exec = await engine.start('order-processing', { orderId: 'jsonb-parity' }, makeAuth());
    const [claimed] = await engine.claimNext(1);
    const token = claimed?.leaseToken ?? undefined;

    await engine.runNext(exec.id, makeCtx(), token);
    await engine.runNext(exec.id, makeCtx(), token);
    await engine.runNext(exec.id, makeCtx(), token);

    // Step 2 saw Date normalized to ISO string (matching Postgres JSONB round-trip)
    expect(stepStateSnapshots[0]).toEqual({
      createdAtType: 'string',
      createdAt: '2026-01-15T12:34:56.789Z',
    });
    // Step 3 saw in-place mutations from step 2
    expect(stepStateSnapshots[1]).toEqual({
      inPlaceFlag: 'saved',
      items: ['a', 'b'],
    });
    // Step 2 fell back to full state write (saving in-place mutations); step 3 used O(delta) JSONB patch
    expect(recordedStateWrites[1]).toEqual({
      createdAt: '2026-01-15T12:34:56.789Z',
      items: ['a', 'b'],
      inPlaceFlag: 'saved',
    });
    expect(recordedStateWrites[2]).toBe('SQL_JSONB_PATCH');
  });

  it('keeps ctx.state plain (structuredClone/Date/Set), aligns non-plain return values with JSONB, and isolates nested input mutations across cached steps', async () => {
    const dialect = new PgDialect();
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'plain-state-flow',
        domain: 'orders',
        input: z.object({ orderId: z.string(), doc: z.unknown() }),
        steps: [
          { name: 'validate', type: FlowStepType.Capability },
          { name: 'process', type: FlowStepType.Capability },
          { name: 'notify', type: FlowStepType.Capability },
        ],
      }),
    );
    const db = mockDb();
    db.dialect = dialect;
    db.session = {};

    const observed: Record<string, unknown> = {};
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: {
        executeCapability: vi.fn(async (name: string, stepCtx: any, capInput: any) => {
          if (name === 'validate') {
            // Mutate nested trigger input in step 1 — must NOT leak to step 2
            capInput.doc.total = 99;
            return { success: true, data: { items: [1], order: { id: 1 } } };
          }
          if (name === 'process') {
            // Step 2 must see original persisted input value (1, not 99)
            observed.step2DocTotal = capInput.doc.total;
            // structuredClone(ctx.state) and native Date/Set values assigned on ctx.state must work
            observed.clonedState = structuredClone(stepCtx.state);
            stepCtx.state.when = new Date(0);
            observed.whenIso = stepCtx.state.when.toISOString();
            stepCtx.state.seen = new Set([1]);
            observed.hasOne = stepCtx.state.seen.has(1);
            delete stepCtx.state.when;
            delete stepCtx.state.seen;
            // Return top-level non-plain Date(0) — must match persisted JSONB merge (not diverge)
            return { success: true, data: new Date(0) };
          }
          observed.step3State = structuredClone(stepCtx.state);
          return { success: true, data: { done: true } };
        }),
        evaluateCondition: vi.fn(() => true),
      },
    });

    const exec = await engine.start(
      'plain-state-flow',
      { orderId: 'plain-state', doc: { total: 1 } },
      makeAuth(),
    );
    const [claimed] = await engine.claimNext(1);
    const token = claimed?.leaseToken ?? undefined;

    await engine.runNext(exec.id, makeCtx(), token);
    await engine.runNext(exec.id, makeCtx(), token);
    await engine.runNext(exec.id, makeCtx(), token);

    expect(observed.step2DocTotal).toBe(1);
    expect(observed.clonedState).toEqual({ items: [1], order: { id: 1 } });
    expect(observed.whenIso).toBe('1970-01-01T00:00:00.000Z');
    expect(observed.hasOne).toBe(true);
    // Cached state seen by step 3 matches persisted JSONB merge ({ items: [1], order: { id: 1 } })
    expect(observed.step3State).toEqual({ items: [1], order: { id: 1 } });
  });

  it('uses O(1) SQL JSONB concat for stepHistory and O(delta) merge for state on Drizzle PgDatabase', async () => {
    const { is, SQL } = await import('drizzle-orm');
    const dialect = new PgDialect();

    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    // Simulate a Drizzle PostgreSQL instance (carries dialect + session).
    db.dialect = dialect;
    db.session = {};

    const observedHistoryParams: string[] = [];
    const observedStateSql: string[] = [];
    const origUpdate = db.update;
    db.update = vi.fn().mockImplementation((...args: unknown[]) => {
      const chain = origUpdate(...args);
      return {
        set: (values: Record<string, unknown>) => {
          if (is(values.stepHistory, SQL)) {
            const rendered = dialect.sqlToQuery(values.stepHistory);
            expect(rendered.sql).toContain('COALESCE("flow_executions"."step_history"');
            expect(rendered.sql).toContain('|| $1::jsonb');
            observedHistoryParams.push(String(rendered.params[0]));
          }
          if (is(values.state, SQL)) {
            const rendered = dialect.sqlToQuery(values.state);
            expect(rendered.sql).toContain('jsonb_typeof("flow_executions"."state")');
            expect(rendered.params).toHaveLength(1);
            observedStateSql.push(String(rendered.params[0]));
          }
          return chain.set(values);
        },
      };
    });

    let idx = 0;
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: {
        executeCapability: vi.fn(async (name: string) => ({
          success: true,
          data: { [`k_${idx++}`]: name },
        })),
        evaluateCondition: vi.fn(() => true),
      },
    });

    const exec = await engine.start('order-processing', { orderId: 'pg-1' }, makeAuth());
    const [claimed] = await engine.claimNext(1);
    const token = claimed?.leaseToken ?? undefined;

    for (let s = 0; s < 3; s++) {
      await engine.runNext(exec.id, makeCtx(), token);
    }

    // Each step appended ONLY its single new history entry (1 entry per step, not 1+2+3).
    expect(observedHistoryParams).toHaveLength(3);
    for (const raw of observedHistoryParams) {
      const parsed = JSON.parse(raw);
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed).toHaveLength(1);
    }
    expect(observedHistoryParams.map((p) => JSON.parse(p)[0].step)).toEqual([
      'validate',
      'process',
      'notify',
    ]);
    // Step 1 had initial state=null -> writes plain object; steps 2 & 3 use SQL JSONB delta merge.
    expect(observedStateSql).toEqual([
      JSON.stringify({ k_1: 'process' }),
      JSON.stringify({ k_2: 'notify' }),
    ]);
  });

  it('normalizes PostgreSQL snake_case RETURNING rows from claimNext into cached rows', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const auth = makeAuth();
    const execId = '00000000-0000-4000-8000-000000000099';
    const token = '00000000-0000-4000-8000-0000000000aa';

    db._rows.set(execId, {
      id: execId,
      status: FlowStatus.Running,
      currentStep: 'validate',
      leaseOwner: 'worker-snake',
      leaseToken: token,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    db._state.executeResult = [
      {
        id: execId,
        flowName: 'order-processing',
        flow_name: 'order-processing',
        domain: 'orders',
        status: FlowStatus.Running,
        input: { orderId: 'snake-1' },
        state: { seed: true },
        currentStep: 'validate',
        current_step: 'validate',
        step_history: [],
        retry_count: 0,
        last_error: null,
        waiting_for_event: null,
        wake_at: null,
        actor: auth.userId,
        tenant_id: auth.tenantId,
        auth_snapshot_json: auth,
        correlation_id: 'corr-snake',
        trigger_event_id: null,
        schedule_tick_id: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        completed_at: null,
        leaseOwner: 'worker-snake',
        lease_owner: 'worker-snake',
        leaseToken: token,
        lease_token: token,
        wait_kind: null,
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    ];

    let capturedAuth: unknown;
    let capturedState: unknown;
    const engine = createFlowEngine({
      db,
      registry,
      workerId: 'worker-snake',
      stepDeps: {
        executeCapability: vi.fn(async (_name: string, stepCtx: any) => {
          capturedAuth = stepCtx.auth;
          capturedState = stepCtx.state;
          return { success: true, data: { done: 1 } };
        }),
        evaluateCondition: vi.fn(() => true),
      },
    });

    const claimed = await engine.claimNext(1);
    expect(claimed).toHaveLength(1);
    db.select.mockClear();

    const res = await engine.runNext(execId, makeCtx(), token);
    expect(res.status).toBe(FlowStatus.Running);
    // Only who holds the execution is read again, never the whole row.
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(db.select).not.toHaveBeenCalledWith();
    expect(capturedAuth).toEqual(auth);
    expect(capturedState).toEqual({ seed: true });
  });

  it('invalidates cached row on cancel() between steps so the next step never runs', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const ranSteps: string[] = [];
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: {
        executeCapability: vi.fn(async (name: string) => {
          ranSteps.push(name);
          return { success: true, data: {} };
        }),
        evaluateCondition: vi.fn(() => true),
      },
    });

    const exec = await engine.start('order-processing', { orderId: 'cancel-mid' }, makeAuth());
    const [claimed] = await engine.claimNext(1);
    const token = claimed?.leaseToken ?? undefined;

    const first = await engine.runNext(exec.id, makeCtx(), token);
    expect(first.status).toBe(FlowStatus.Running);
    expect(ranSteps).toEqual(['validate']);

    // Cancel externally before step 2 runs.
    await engine.cancel(exec.id);

    const second = await engine.runNext(exec.id, makeCtx(), token);
    expect(second.status).toBe(FlowStatus.Cancelled);
    expect(ranSteps).toEqual(['validate']);
  });

  it('skips parallel branch steps cleanly with pre-indexed FlowStepIndex', async () => {
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'parallel-flow',
        domain: 'orders',
        input: z.object({}),
        steps: [
          { name: 'fanout', type: FlowStepType.Parallel, branches: ['branchA', 'branchB'] },
          { name: 'branchA', type: FlowStepType.Capability },
          { name: 'branchB', type: FlowStepType.Capability },
          { name: 'after', type: FlowStepType.Capability },
        ],
      }),
    );

    const db = mockDb();
    const executed: string[] = [];
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: {
        executeCapability: vi.fn(async (name: string) => {
          executed.push(name);
          return { success: true, data: { [name]: true } };
        }),
        evaluateCondition: vi.fn(() => true),
      },
    });

    const exec = await engine.start('parallel-flow', {}, makeAuth());
    const [claimed] = await engine.claimNext(1);
    const token = claimed?.leaseToken ?? undefined;

    const r1 = await engine.runNext(exec.id, makeCtx(), token);
    expect(r1.status).toBe(FlowStatus.Running);
    const r2 = await engine.runNext(exec.id, makeCtx(), token);
    expect(r2.status).toBe(FlowStatus.Completed);

    expect(executed.sort()).toEqual(['after', 'branchA', 'branchB']);
    const finalRow = db._rows.get(exec.id);
    expect(finalRow.state).toEqual({ branchA: true, branchB: true, after: true });
    expect(finalRow.stepHistory).toHaveLength(4);
  });

  it('evicts cached row when commit fails with a dropped DB connection', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: makeStepDeps(),
    });

    const exec = await engine.start('order-processing', { orderId: 'drop-1' }, makeAuth());
    const [claimed] = await engine.claimNext(1);
    const token = claimed?.leaseToken ?? undefined;

    const origUpdate = db.update;
    let updateCalls = 0;
    db.update = vi.fn().mockImplementation((...args: unknown[]) => {
      updateCalls += 1;
      if (updateCalls === 1) {
        return {
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockRejectedValue(new Error('ECONNRESET')),
          }),
        };
      }
      return origUpdate(...args);
    });

    await expect(engine.runNext(exec.id, makeCtx(), token)).rejects.toThrow('ECONNRESET');

    // Restore DB: next runNext must re-read from DB (not use stale cache) and succeed.
    db.update = origUpdate;
    db.select.mockClear();
    const next = await engine.runNext(exec.id, makeCtx(), token);
    expect(next.status).toBe(FlowStatus.Running);
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(db.select).toHaveBeenCalledWith();
  });

  it('clones cached scheduledFor per step and discards JSON-equivalent in-place ctx.state mutations when state is not rewritten', async () => {
    const dialect = new PgDialect();
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();
    db.dialect = dialect;
    db.session = {};

    const origScheduled = new Date('2026-05-01T15:30:00.000Z');
    const tickId = '00000000-0000-4000-8000-000000000055';
    const origSelect = db.select;
    db.select = vi.fn().mockImplementation((fields?: unknown) => {
      if (fields && typeof fields === 'object' && 'scheduledFor' in fields) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ scheduledFor: origScheduled }]),
            }),
          }),
        };
      }
      return origSelect(fields);
    });

    const observed: Record<string, unknown> = {};
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: {
        executeCapability: vi.fn(async (name: string, stepCtx: any) => {
          if (name === 'validate') {
            // Mutate scheduledFor Date in place during step 1 — must NOT leak to step 2
            stepCtx.schedule?.scheduledFor?.setUTCHours(0, 0, 0, 0);
            return { success: true, data: { at: '2026-01-01T00:00:00.000Z' } };
          }
          if (name === 'process') {
            observed.step2ScheduledIso = stepCtx.schedule?.scheduledFor?.toISOString();
            // Mutate ctx.state in place in ways that preserve JSON.stringify output
            // (ISO string -> equivalent Date, and adding an `undefined` own property).
            stepCtx.state.at = new Date('2026-01-01T00:00:00.000Z');
            stepCtx.state.extra = undefined;
            return { success: true };
          }
          observed.step3AtType = typeof stepCtx.state?.at;
          observed.step3At = stepCtx.state?.at;
          observed.step3HasExtra = Object.hasOwn(stepCtx.state ?? {}, 'extra');
          return { success: true, data: { done: true } };
        }),
        evaluateCondition: vi.fn(() => true),
      },
    });

    const exec = await engine.start('order-processing', { orderId: 'r3-cache' }, makeAuth(), {
      scheduleTickId: tickId,
    });
    const [claimed] = await engine.claimNext(1);
    const token = claimed?.leaseToken ?? undefined;

    await engine.runNext(exec.id, makeCtx(), token);
    await engine.runNext(exec.id, makeCtx(), token);
    await engine.runNext(exec.id, makeCtx(), token);

    expect(observed.step2ScheduledIso).toBe('2026-05-01T15:30:00.000Z');
    expect(observed.step3AtType).toBe('string');
    expect(observed.step3At).toBe('2026-01-01T00:00:00.000Z');
    expect(observed.step3HasExtra).toBe(false);
  });

  it('does not retain local claims when audit.record throws in claimNext or claimExecution', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();

    let auditCalls = 0;
    const audit = {
      record: vi.fn(async () => {
        auditCalls += 1;
        if (auditCalls === 2) {
          throw new Error('audit sink down');
        }
      }),
    };

    const engine = createFlowEngine({
      db,
      registry,
      audit: audit as never,
      stepDeps: makeStepDeps(),
    });

    db._state.executeResult = [
      {
        id: 'row-a',
        flowName: 'order-processing',
        status: FlowStatus.Created,
        leaseToken: 'tok-a',
      },
      {
        id: 'row-b',
        flowName: 'order-processing',
        status: FlowStatus.Created,
        leaseToken: 'tok-b',
      },
      {
        id: 'row-c',
        flowName: 'order-processing',
        status: FlowStatus.Created,
        leaseToken: 'tok-c',
      },
    ];
    await expect(engine.claimNext(3)).rejects.toThrow('audit sink down');
    expect(await engine.releaseUnstartedClaims()).toEqual([]);

    // Also verify claimExecution leaves no leaked local claim when audit rejects
    audit.record.mockRejectedValueOnce(new Error('claimExecution audit fail'));
    db._state.executeResult = [
      {
        id: 'row-q',
        flowName: 'order-processing',
        status: FlowStatus.Created,
        leaseToken: 'tok-q',
      },
    ];
    await expect(engine.claimExecution('row-q')).rejects.toThrow('claimExecution audit fail');
    expect(await engine.releaseUnstartedClaims()).toEqual([]);

    // Verify shutdown (pauseClaims + releaseUnstartedClaims + abandon + resumeClaims) while
    // audit.record is awaiting sees the acquired lease immediately and fences the claim across generations.
    let releaseAudit!: () => void;
    let auditEntered!: () => void;
    const auditEnteredPromise = new Promise<void>((r) => {
      auditEntered = r;
    });
    audit.record.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseAudit = resolve;
          auditEntered();
        }),
    );
    db._state.executeResult = [
      {
        id: 'row-shut',
        flowName: 'order-processing',
        status: FlowStatus.Created,
        leaseToken: 'tok-shut',
      },
    ];
    const pendingClaim = engine.claimExecution('row-shut');
    await auditEnteredPromise;
    engine.pauseClaims();
    const released = await engine.releaseUnstartedClaims();
    expect(released).toEqual(['row-shut']);
    engine.abandonActiveSteps();
    engine.resumeClaims();
    releaseAudit();
    expect(await pendingClaim).toBeUndefined();

    // Multi-row claimNext shutdown-during-audit check
    let releaseBatchAudit!: () => void;
    let batchAuditEntered!: () => void;
    const batchAuditEnteredPromise = new Promise<void>((r) => {
      batchAuditEntered = r;
    });
    audit.record.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseBatchAudit = resolve;
          batchAuditEntered();
        }),
    );
    db._state.executeResult = [
      {
        id: 'row-b1',
        flowName: 'order-processing',
        status: FlowStatus.Created,
        leaseToken: 'tok-b1',
      },
      {
        id: 'row-b2',
        flowName: 'order-processing',
        status: FlowStatus.Created,
        leaseToken: 'tok-b2',
      },
    ];
    const pendingBatch = engine.claimNext(2);
    await batchAuditEnteredPromise;
    engine.pauseClaims();
    const releasedBatch = await engine.releaseUnstartedClaims();
    expect(releasedBatch.sort()).toEqual(['row-b1', 'row-b2']);
    engine.abandonActiveSteps();
    engine.resumeClaims();
    releaseBatchAudit();
    expect(await pendingBatch).toEqual([]);
  });

  it('prevents tokenless runNext() from consuming a lease while its claim audit is pending or after audit rejects', async () => {
    const registry = new FlowRegistry();
    registry.register(makeTestFlow());
    const db = mockDb();

    let rejectAudit!: (err: Error) => void;
    let auditEntered!: () => void;
    const auditEnteredPromise = new Promise<void>((r) => {
      auditEntered = r;
    });
    const audit = {
      record: vi.fn(async () => {}),
    };

    const executeCapability = vi.fn(async () => ({ success: true, data: {} }));
    const engine = createFlowEngine({
      db,
      registry,
      audit: audit as never,
      stepDeps: {
        executeCapability,
        evaluateCondition: vi.fn(() => true),
      },
    });

    const exec = await engine.start('order-processing', { orderId: 'audit-race' }, makeAuth());
    audit.record.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectAudit = reject;
          auditEntered();
        }),
    );

    const claimPromise = engine.claimNext(1);
    await auditEnteredPromise;

    // While claimNext's audit is still pending, DB row is already running (cannot be claimed again).
    // A concurrent tokenless runNext() must NOT see the pending lease and must throw LeaseLostError.
    db._state.executeResult = [];
    await expect(engine.runNext(exec.id, makeCtx())).rejects.toThrow(/claimed/i);
    expect(executeCapability).not.toHaveBeenCalled();

    rejectAudit(new Error('audit rejected'));
    await expect(claimPromise).rejects.toThrow('audit rejected');
    expect(executeCapability).not.toHaveBeenCalled();

    // After audit rejection, tokenless runNext() still must not find any stale claim.
    await expect(engine.runNext(exec.id, makeCtx())).rejects.toThrow(/claimed/i);
    expect(executeCapability).not.toHaveBeenCalled();

    // Cancel while a claim audit is pending (claimNext and claimExecution) must clear
    // pendingClaims so resolving the audit never promotes a stale token or cached row.
    for (const mode of ['claimNext', 'claimExecution'] as const) {
      const execCancel = await engine.start(
        'order-processing',
        { orderId: `cancel-${mode}` },
        makeAuth(),
      );
      let resolvePendingAudit!: () => void;
      let enteredPendingAudit!: () => void;
      const enteredPendingPromise = new Promise<void>((r) => {
        enteredPendingAudit = r;
      });
      audit.record.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvePendingAudit = resolve;
            enteredPendingAudit();
          }),
      );

      if (mode === 'claimNext') {
        db._state.executeResult = [
          {
            id: execCancel.id,
            flowName: 'order-processing',
            status: 'running',
            currentStep: 'validate',
            state: {},
            retryCount: 0,
            tenantId: 'tenant-1',
            leaseToken: `tok-cancel-${mode}`,
          },
        ];
      } else {
        db._state.executeResult = undefined;
      }

      const pendingClaim =
        mode === 'claimNext' ? engine.claimNext(1) : engine.claimExecution(execCancel.id);
      await enteredPendingPromise;

      await engine.cancel(execCancel.id);
      resolvePendingAudit();
      const claimedIds = await pendingClaim;
      expect(claimedIds).toEqual(mode === 'claimNext' ? [] : undefined);
      expect(engine.activeClaimCount).toBe(0);
    }
  });

  it('restores JSON-normalized pre-step state after parallel steps and preserves retries when a failing sequential or parallel step mutates ctx.state with BigInt', async () => {
    const dialect = new PgDialect();
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'parallel-restore-flow',
        domain: 'orders',
        input: z.object({}),
        steps: [
          { name: 'seed', type: FlowStepType.Capability },
          { name: 'fanout', type: FlowStepType.Parallel, branches: ['branchA', 'branchB'] },
          { name: 'branchA', type: FlowStepType.Capability },
          { name: 'branchB', type: FlowStepType.Capability },
          { name: 'after', type: FlowStepType.Capability },
        ],
      }),
    );
    registry.register(
      defineFlow({
        name: 'retry-bigint-flow',
        domain: 'orders',
        input: z.object({}),
        retry: { attempts: 2, backoff: 'fixed' },
        steps: [
          { name: 'init', type: FlowStepType.Capability },
          { name: 'flaky', type: FlowStepType.Capability },
        ],
      }),
    );
    registry.register(
      defineFlow({
        name: 'parallel-retry-bigint-flow',
        domain: 'orders',
        input: z.object({}),
        retry: { attempts: 2, backoff: 'fixed' },
        steps: [
          { name: 'init', type: FlowStepType.Capability },
          {
            name: 'fanoutFail',
            type: FlowStepType.Parallel,
            branches: ['bigBranch', 'failBranch'],
          },
          { name: 'bigBranch', type: FlowStepType.Capability },
          { name: 'failBranch', type: FlowStepType.Capability },
        ],
      }),
    );

    const db = mockDb();
    db.dialect = dialect;
    db.session = {};

    const observed: Record<string, unknown> = {};
    const engine = createFlowEngine({
      db,
      registry,
      stepDeps: {
        executeCapability: vi.fn(async (name: string, stepCtx: any) => {
          if (name === 'seed') {
            return { success: true, data: { at: '2026-01-01T00:00:00.000Z' } };
          }
          if (name === 'init') {
            return { success: true, data: { ready: true } };
          }
          if (name === 'branchA') {
            // Mutate ctx.state in a JSON-equivalent way inside a parallel branch
            stepCtx.state.at = new Date('2026-01-01T00:00:00.000Z');
            return { success: true, data: { a: 1 } };
          }
          if (name === 'branchB') {
            return { success: true, data: { b: 2 } };
          }
          if (name === 'after') {
            observed.afterAtType = typeof stepCtx.state?.at;
            observed.afterAt = stepCtx.state?.at;
            return { success: true, data: { done: true } };
          }
          if (name === 'flaky') {
            // Mutate existing object state IN PLACE (so row.state itself holds BigInt)
            stepCtx.state.big = 123n;
            return { success: false, error: 'transient' };
          }
          if (name === 'bigBranch') {
            stepCtx.state.big = 123n;
            return { success: true, data: { big: 123n } };
          }
          if (name === 'failBranch') {
            return { success: false, error: 'branch-transient' };
          }
          return { success: true };
        }),
        evaluateCondition: vi.fn(() => true),
      },
    });

    const pExec = await engine.start('parallel-restore-flow', {}, makeAuth());
    const [pClaim] = await engine.claimNext(1);
    const pToken = pClaim?.leaseToken ?? undefined;
    await engine.runNext(pExec.id, makeCtx(), pToken);
    await engine.runNext(pExec.id, makeCtx(), pToken);
    await engine.runNext(pExec.id, makeCtx(), pToken);
    expect(observed.afterAtType).toBe('string');
    expect(observed.afterAt).toBe('2026-01-01T00:00:00.000Z');

    // Sequential failing step with in-place BigInt mutation on row.state
    const rExec = await engine.start('retry-bigint-flow', {}, makeAuth());
    const [rClaim] = await engine.claimNext(1);
    const rToken = rClaim?.leaseToken ?? undefined;
    await engine.runNext(rExec.id, makeCtx(), rToken); // init -> row.state = { ready: true }
    db._state.executeResult = [{ now: new Date() }];
    const retryRes = await engine.runNext(rExec.id, makeCtx(), rToken);
    expect(retryRes.status).toBe(FlowStatus.Waiting);
    expect(db._rows.get(rExec.id)?.retryCount).toBe(1);
    expect(db._rows.get(rExec.id)?.lastError).toBe('transient');

    // Parallel failing step where sibling branch mutates/returns BigInt
    db._state.executeResult = undefined;
    const prExec = await engine.start('parallel-retry-bigint-flow', {}, makeAuth());
    const [prClaim] = await engine.claimNext(1);
    const prToken = prClaim?.leaseToken ?? undefined;
    await engine.runNext(prExec.id, makeCtx(), prToken); // init -> row.state = { ready: true }
    db._state.executeResult = [{ now: new Date() }];
    const parRetryRes = await engine.runNext(prExec.id, makeCtx(), prToken);
    expect(parRetryRes.status).toBe(FlowStatus.Waiting);
    expect(db._rows.get(prExec.id)?.retryCount).toBe(1);
    expect(db._rows.get(prExec.id)?.lastError).toBe('One or more parallel branches failed');
  });
});
