// A cancel made by one engine while another runs the step, on real Postgres: how soon the step
// hears of it, what it is told, and what it must not take for a cancel.

import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineFlow } from '../../define/index.js';
import {
  createDurableTestHarness,
  type DurableTestHarness,
  flowExecutionsDdl,
  loadExecutionState,
} from '../../durable/index.js';
import { createSingleDataPlaneResolver } from '../../tenancy/index.js';
import type { ExecutionContext } from '../../types/context.js';
import { FlowStepType } from '../../types/enums.js';
import { createFlowEngine } from '../engine.js';
import { FlowRegistry } from '../registry.js';

const auth = { userId: 'tester', roles: ['system'], scopes: [], provider: 'test' };
const ctx = { auth, data: {}, events: {}, flows: {}, ai: {} } as unknown as ExecutionContext;

/** A step that ends when its signal aborts, or when `release` is called. */
function slowStep() {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: { signal?: AbortSignal } = {};
  return {
    seen,
    release,
    async executeCapability(_name: string, stepCtx: ExecutionContext) {
      const signal = stepCtx.signal as AbortSignal;
      seen.signal = signal;
      await Promise.race([
        released,
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      ]);
      return { success: true as const, data: {} };
    },
  };
}

async function withEngines(
  options: {
    cancelCheckMs: number;
    heartbeatMs?: number;
    db?: (db: PostgresJsDatabase) => PostgresJsDatabase;
  },
  body: (setup: {
    harness: DurableTestHarness;
    worker: ReturnType<typeof createFlowEngine>;
    api: ReturnType<typeof createFlowEngine>;
    step: ReturnType<typeof slowStep>;
    audits: string[];
    warnings: string[];
  }) => Promise<void>,
): Promise<void> {
  const harness = await createDurableTestHarness();
  const step = slowStep();
  try {
    for (const ddl of flowExecutionsDdl()
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean))
      await harness.spineDb.execute(sql.raw(ddl));
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'slow',
        domain: 'testing',
        input: z.object({}),
        steps: [{ name: 'only', type: FlowStepType.Capability, capability: 'testing.slow' }],
      }),
    );
    const audits: string[] = [];
    const warnings: string[] = [];
    const engine = (workerId: string, db: PostgresJsDatabase) =>
      createFlowEngine({
        db,
        registry,
        workerId,
        stepDeps: { executeCapability: step.executeCapability, evaluateCondition: () => true },
        audit: {
          record: async (action: string) => {
            audits.push(action);
            // A slow audit after the last commit: the row reads `completed` meanwhile.
            if (action.startsWith('flow.completed')) await new Promise((r) => setTimeout(r, 150));
          },
        },
        logger: {
          debug() {},
          info() {},
          warn: (message: string) => {
            warnings.push(message);
          },
          error() {},
        },
        flowLeaseDurationMs: 300_000,
        flowHeartbeatIntervalMs: options.heartbeatMs,
        flowCancelCheckIntervalMs: options.cancelCheckMs,
      });
    await body({
      harness,
      worker: engine('worker', options.db ? options.db(harness.spineDb) : harness.spineDb),
      api: engine('api', harness.spineDb),
      step,
      audits,
      warnings,
    });
  } finally {
    step.release();
    await harness.close();
  }
}

/** Claims the execution on `worker` and runs its step; settles with what `runNext` threw. */
async function run(worker: ReturnType<typeof createFlowEngine>, id: string) {
  const [claimed] = await worker.claimNext(1);
  expect(claimed?.id).toBe(id);
  return worker.runNext(id, ctx).then(
    (result) => ({ result, error: undefined }),
    (error: unknown) => ({ result: undefined, error: error as Error }),
  );
}

describe('a cancel from another process', () => {
  it('stops the running step long before the next heartbeat, and is recorded once', async () => {
    await withEngines({ cancelCheckMs: 50 }, async ({ worker, api, step, audits }) => {
      const { id } = await api.start('slow', {}, auth);
      const running = run(worker, id);
      await vi.waitFor(() => expect(step.seen.signal).toBeDefined());
      expect(step.seen.signal?.aborted).toBe(false);
      await api.cancel(id);
      // The heartbeat of this lease is 100 s away.
      expect((await running).error?.name).toBe('LeaseLostError');
      expect((step.seen.signal?.reason as Error).name).toBe('FlowCancelledError');
      expect(audits.filter((action) => action === 'flow.lease.lost')).toHaveLength(1);
      expect((await api.status(id)).status).toBe('cancelled');
    });
  }, 20_000);

  it('tells a step whose execution another worker took over that its lease is lost', async () => {
    await withEngines({ cancelCheckMs: 50 }, async ({ harness, worker, api, step }) => {
      const { id } = await api.start('slow', {}, auth);
      const running = run(worker, id);
      await vi.waitFor(() => expect(step.seen.signal).toBeDefined());
      await harness.spineDb.execute(
        sql`UPDATE flow_executions SET lease_owner = 'other', lease_token = gen_random_uuid() WHERE id = ${id}::uuid`,
      );
      expect((await running).error?.name).toBe('LeaseLostError');
      expect((step.seen.signal?.reason as Error).name).toBe('LeaseLostError');
    });
  }, 20_000);

  it('leaves a healthy step alone, through many looks, heartbeats and a failing read', async () => {
    let failing = false;
    const flaky = (db: PostgresJsDatabase) =>
      new Proxy(db, {
        get(target, key) {
          if (key === 'select' && failing) {
            return () => {
              throw new Error('connection reset');
            };
          }
          const value = Reflect.get(target, key, target) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    await withEngines(
      { cancelCheckMs: 10, heartbeatMs: 35, db: flaky },
      async ({ worker, api, step, audits, warnings }) => {
        const { id } = await api.start('slow', {}, auth);
        const running = run(worker, id);
        await vi.waitFor(() => expect(step.seen.signal).toBeDefined());
        failing = true;
        await vi.waitFor(() => expect(warnings).toContain('flow.cancel_check.failed'));
        failing = false;
        await vi.waitFor(() =>
          expect(
            audits.filter((action) => action === 'flow.lease.extended').length,
          ).toBeGreaterThanOrEqual(3),
        );
        expect(step.seen.signal?.aborted).toBe(false);
        step.release();
        expect((await running).result?.status).toBe('completed');
        expect(audits).not.toContain('flow.lease.lost');
      },
    );
  }, 20_000);

  it("does not take the step's own completion for a lost lease", async () => {
    await withEngines({ cancelCheckMs: 10 }, async ({ worker, api, step, audits }) => {
      const { id } = await api.start('slow', {}, auth);
      const running = run(worker, id);
      await vi.waitFor(() => expect(step.seen.signal).toBeDefined());
      step.release();
      expect((await running).result?.status).toBe('completed');
      expect(audits.some((action) => action.startsWith('flow.completed'))).toBe(true);
      expect(audits).not.toContain('flow.lease.lost');
    });
  }, 20_000);

  it('looks at nothing with the check off', async () => {
    await withEngines({ cancelCheckMs: 0 }, async ({ worker, api, step }) => {
      const { id } = await api.start('slow', {}, auth);
      const running = run(worker, id);
      await vi.waitFor(() => expect(step.seen.signal).toBeDefined());
      await api.cancel(id);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(step.seen.signal?.aborted).toBe(false);
      step.release();
      expect((await running).error?.name).toBe('LeaseLostError');
    });
  }, 20_000);
});

describe('what a running step is checked against', () => {
  it('starts no branch of a parallel step cancelled while the step was being recorded', async () => {
    const harness = await createDurableTestHarness();
    try {
      for (const ddl of flowExecutionsDdl()
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean))
        await harness.spineDb.execute(sql.raw(ddl));
      const registry = new FlowRegistry();
      registry.register(
        defineFlow({
          name: 'fork',
          domain: 'testing',
          input: z.object({}),
          steps: [
            { name: 'fork', type: FlowStepType.Parallel, branches: ['left', 'right'] },
            { name: 'left', type: FlowStepType.Capability, capability: 'testing.left' },
            { name: 'right', type: FlowStepType.Capability, capability: 'testing.right' },
          ],
        }),
      );
      const ran: string[] = [];
      const stepDeps = {
        async executeCapability(name: string) {
          ran.push(name);
          return { success: true as const, data: {} };
        },
        evaluateCondition: () => true,
      };
      const api = createFlowEngine({ db: harness.spineDb, registry, workerId: 'api', stepDeps });
      const { id } = await api.start('fork', {}, auth);
      const worker = createFlowEngine({
        db: harness.spineDb,
        registry,
        workerId: 'worker',
        stepDeps,
        flowCancelCheckIntervalMs: 10,
        audit: {
          record: async (action: string) => {
            if (action !== 'flow.step.completed.fork') return;
            await api.cancel(id);
            await new Promise((resolve) => setTimeout(resolve, 200));
          },
        },
      });
      expect((await run(worker, id)).error?.name).toBe('LeaseLostError');
      expect(ran).toEqual([]);
    } finally {
      await harness.close();
    }
  }, 20_000);

  // More executions than the engine remembers the plane of, met while the step runs or while
  // its failure is being recorded (its claim is already dropped then).
  it.each([
    'running',
    'failing',
  ] as const)('keeps the tenant plane of an execution that is %s however many others it meets', async (when) => {
    const harness = await createDurableTestHarness();
    const step = slowStep();
    try {
      const registry = new FlowRegistry();
      registry.register(
        defineFlow({
          name: 'slow',
          domain: 'testing',
          input: z.object({}),
          steps: [{ name: 'only', type: FlowStepType.Capability, capability: 'testing.slow' }],
        }),
      );
      const meetOthers = async (id: string) => {
        await harness.spineDb.execute(sql`
            INSERT INTO opaque_dispatch
            SELECT (jsonb_populate_record(d, jsonb_build_object(
              'dispatch_id', 'other-' || n, 'execution_id', other.id, 'outbox_id', 'other-' || n
            ))).*
            FROM opaque_dispatch d,
              (SELECT n, gen_random_uuid()::text AS id FROM generate_series(1, 10001) n) other
            WHERE d.execution_id = ${id}
          `);
        const others = [
          ...(await harness.spineDb.execute<{ id: string }>(
            sql`SELECT execution_id AS id FROM opaque_dispatch WHERE execution_id <> ${id}`,
          )),
        ];
        expect(others).toHaveLength(10_001);
        for (let at = 0; at < others.length; at += 200) {
          await Promise.all(
            others
              .slice(at, at + 200)
              .map((other) => worker.status(other.id).catch(() => undefined)),
          );
        }
      };
      const errorHook: unknown[] = [];
      const worker = createFlowEngine({
        db: harness.spineDb,
        registry,
        workerId: 'worker',
        stepDeps: {
          executeCapability: async (name: string, stepCtx: ExecutionContext) => {
            const done = await step.executeCapability(name, stepCtx);
            return when === 'failing' ? { success: false as const, error: 'broken' } : done;
          },
          evaluateCondition: () => true,
        },
        audit: {
          record: async (action: string, meta?: Record<string, unknown>) => {
            if (action === 'flow.failed.slow') await meetOthers(String(meta?.executionId));
          },
        },
        onFlowError: (info) => {
          errorHook.push(info.db);
        },
        spineDispatch: {
          db: harness.spineDb,
          resolver: createSingleDataPlaneResolver(harness.tenantDb),
          coreSchema: harness.coreSchema,
        },
        flowCancelCheckIntervalMs: 20,
      });
      const { id } = await worker.start('slow', {}, { ...auth, tenantId: 'tenant-a' });
      const running = run(worker, id);
      await vi.waitFor(() => expect(step.seen.signal).toBeDefined());
      if (when === 'running') {
        await meetOthers(id);
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(step.seen.signal?.aborted).toBe(false);
      }
      step.release();
      const failed = when === 'failing';
      expect((await running).result?.status).toBe(failed ? 'failed' : 'completed');
      expect(errorHook).toEqual(failed ? [harness.tenantDb] : []);
      expect(await loadExecutionState(harness.tenantDb, id, harness.coreSchema)).toMatchObject({
        status: failed ? 'failed' : 'succeeded',
        terminal: true,
      });
    } finally {
      step.release();
      await harness.close();
    }
  }, 60_000);

  // The outbox pump published the hint before the worker running the step did, so another claim
  // leases it. A tenant-epoch bump puts the hint back on offer too, and does end the claim.
  it.each([
    { by: 'another worker', ends: false },
    { by: 'another slot of its engine', ends: false },
    { by: 'a tenant-epoch bump', ends: true },
  ])('its hint taken by $by: ends the step: $ends', async ({ by, ends }) => {
    const harness = await createDurableTestHarness();
    const step = slowStep();
    try {
      const registry = new FlowRegistry();
      registry.register(
        defineFlow({
          name: 'slow',
          domain: 'testing',
          input: z.object({}),
          steps: [{ name: 'only', type: FlowStepType.Capability, capability: 'testing.slow' }],
        }),
      );
      const engine = (workerId: string) =>
        createFlowEngine({
          db: harness.spineDb,
          registry,
          workerId,
          stepDeps: { executeCapability: step.executeCapability, evaluateCondition: () => true },
          spineDispatch: {
            db: harness.spineDb,
            resolver: createSingleDataPlaneResolver(harness.tenantDb),
            coreSchema: harness.coreSchema,
          },
          flowHeartbeatIntervalMs: 200,
        });
      const worker = engine('worker');
      const { id } = await worker.start('slow', {}, { ...auth, tenantId: 'tenant-a' });
      const running = run(worker, id);
      await vi.waitFor(() => expect(step.seen.signal).toBeDefined());

      const onOffer = sql`delivery_state = 'ready', lease_ref_id = NULL, lease_expires_at = NULL`;
      if (ends) {
        await harness.spineDb.execute(
          sql`UPDATE opaque_dispatch SET ${onOffer}, tenant_epoch = tenant_epoch + 1`,
        );
      } else {
        await harness.spineDb.execute(sql`UPDATE opaque_dispatch SET ${onOffer}`);
        const other = by === 'another worker' ? engine('other') : worker;
        expect(await other.claimNext(1)).toEqual([]);
        await vi.waitFor(async () =>
          expect([
            ...(await harness.spineDb.execute(
              sql`SELECT delivery_state, lease_ref_id FROM opaque_dispatch`,
            )),
          ]).toEqual([{ delivery_state: 'leased', lease_ref_id: 'worker' }]),
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 450));
      expect(step.seen.signal?.aborted).toBe(ends);
      step.release();
      const outcome = await running;
      expect(outcome.result?.status ?? outcome.error?.name).toBe(
        ends ? 'LeaseLostError' : 'completed',
      );
      if (!ends) {
        expect([
          ...(await harness.spineDb.execute(sql`SELECT delivery_state FROM opaque_dispatch`)),
        ]).toEqual([{ delivery_state: 'acknowledged' }]);
      }
    } finally {
      step.release();
      await harness.close();
    }
  }, 20_000);
});
