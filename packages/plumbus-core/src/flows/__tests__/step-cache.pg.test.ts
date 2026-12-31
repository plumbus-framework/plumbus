// The rows an engine keeps between the steps of a drain, and the jsonb deltas it writes, under
// the beta's fences: on a tenant plane reached through spine dispatch, and with compiled
// definition pins. PostgreSQL decides each time who holds the execution.

import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineFlow } from '../../define/defineFlow.js';
import { flowExecutionsDdl } from '../../durable/apply-ddl.js';
import {
  createDurableTestDatabase,
  createDurableTestHarness,
  type DurableTestHarness,
} from '../../durable/harness.js';
import { LeaseLostError } from '../../errors/index.js';
import { createSingleDataPlaneResolver } from '../../tenancy/data-plane-resolver.js';
import type { ExecutionContext } from '../../types/context.js';
import { FlowStepType } from '../../types/enums.js';
import { compileFlowDefinition } from '../compile-flow.js';
import { CompiledFlowRegistry } from '../compiled-registry.js';
import { createFlowEngine } from '../engine.js';
import { FlowRegistry } from '../registry.js';
import { flowExecutionsTable } from '../schema.js';
import { FlowStatus } from '../state-machine.js';

const auth = {
  userId: 'tester',
  roles: ['system'],
  scopes: [],
  provider: 'test',
  tenantId: 'tenant-a',
};

const ctx = {
  auth,
  data: {},
  events: { emit: async () => undefined, emitMany: async () => undefined },
  flows: {},
  ai: {},
  audit: { record: async () => undefined },
  errors: {},
  logger: { debug() {}, info() {}, warn() {}, error() {} },
  time: { now: () => new Date() },
  config: {},
  security: {},
  translations: { locale: 'en', t: (key: string) => key },
} as never;

type Step = (stepCtx: ExecutionContext, input: unknown) => unknown;

describe('rows kept between steps on a tenant plane', () => {
  let harness: DurableTestHarness;
  afterAll(async () => {
    await harness?.close();
  });

  async function setup(steps: Record<string, Step>) {
    harness ??= await createDurableTestHarness();
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'drained',
        domain: 'durable',
        input: z.object({ items: z.array(z.number()) }),
        steps: Object.keys(steps).map((name) => ({
          name,
          type: FlowStepType.Capability,
          capability: name,
        })),
      }),
    );
    const ran: string[] = [];
    const create = () =>
      createFlowEngine({
        db: harness.spineDb,
        registry,
        stepDeps: {
          executeCapability: async (name, stepCtx, input) => {
            ran.push(name);
            return { success: true, data: steps[name]?.(stepCtx, input) };
          },
          evaluateCondition: () => true,
        },
        spineDispatch: {
          db: harness.spineDb,
          resolver: createSingleDataPlaneResolver(harness.tenantDb, {
            coreSchema: harness.coreSchema,
          }),
          coreSchema: harness.coreSchema,
        },
        flowLeaseDurationMs: 30_000,
      });
    const engine = create();
    const { id } = await engine.start('drained', { items: [1] }, auth);
    const claimed = await engine.claimNext(5);
    const token = claimed.find((row) => row.id === id)?.leaseToken ?? undefined;
    expect(token).toBeDefined();
    const load = async () => {
      const [row] = await harness.tenantDb
        .select()
        .from(flowExecutionsTable)
        .where(eq(flowExecutionsTable.id, id));
      if (!row) throw new Error('execution row missing');
      return row;
    };
    return { engine, other: create(), id, token, ran, load };
  }

  it('shows every step the state and input the plane stores', async () => {
    const seen: unknown[] = [];
    const look: Step = (stepCtx, input) => {
      seen.push(
        structuredClone(stepCtx.state),
        structuredClone((input as { items: unknown }).items),
      );
      return undefined;
    };
    const { engine, id, token, load } = await setup({
      first: (_stepCtx, input) => {
        (input as { items: number[] }).items.push(2);
        return { at: new Date('2026-01-02T03:04:05.678Z'), list: [1], gone: undefined, keep: 1 };
      },
      second: look,
      // Changes the state in place and returns the same values: nothing differs any more.
      third: (stepCtx) => {
        const state = stepCtx.state as { list: number[]; keep: number };
        state.list.push(2);
        state.keep = 2;
        return { keep: 2 };
      },
      fourth: look,
      fifth: () => ({ keep: undefined, last: true }),
      sixth: look,
      seventh: look,
    });
    const expected = [
      { at: '2026-01-02T03:04:05.678Z', list: [1], keep: 1 },
      { at: '2026-01-02T03:04:05.678Z', list: [1, 2], keep: 2 },
      { at: '2026-01-02T03:04:05.678Z', list: [1, 2], last: true },
    ];
    for (let step = 1; step <= 6; step += 1) {
      expect((await engine.runNext(id, ctx, token)).status).toBe(FlowStatus.Running);
      const row = await load();
      expect(row.state).toEqual(expected[Math.floor((step - 1) / 2)]);
      expect(row.stepHistory).toHaveLength(step);
      expect(row.input).toEqual({ items: [1] });
    }
    expect((await engine.runNext(id, ctx, token)).status).toBe(FlowStatus.Completed);
    const items = [1];
    expect(seen).toEqual([
      expected[0],
      items,
      expected[1],
      items,
      expected[2],
      items,
      expected[2],
      items,
    ]);
    expect((await load()).stepHistory).toHaveLength(7);
  }, 60_000);

  it('runs no further step once another worker holds the execution', async () => {
    const { engine, id, token, ran, load } = await setup({
      first: () => ({ a: 1 }),
      second: () => ({ b: 2 }),
    });
    await engine.runNext(id, ctx, token);
    const thief = crypto.randomUUID();
    await harness.tenantDb
      .update(flowExecutionsTable)
      .set({ leaseOwner: 'worker-b', leaseToken: thief })
      .where(eq(flowExecutionsTable.id, id));

    await expect(engine.runNext(id, ctx, token)).rejects.toBeInstanceOf(LeaseLostError);
    expect(ran).toEqual(['first']);
    expect(await load()).toMatchObject({
      currentStep: 'second',
      state: { a: 1 },
      leaseToken: thief,
    });
  }, 60_000);

  it('runs no further step once the lease ran out', async () => {
    const { engine, id, token, ran } = await setup({
      first: () => ({ a: 1 }),
      second: () => ({ b: 2 }),
    });
    await engine.runNext(id, ctx, token);
    await harness.tenantDb
      .update(flowExecutionsTable)
      .set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(flowExecutionsTable.id, id));
    await expect(engine.runNext(id, ctx, token)).rejects.toBeInstanceOf(LeaseLostError);
    expect(ran).toEqual(['first']);
  }, 60_000);

  it('runs no further step once another process cancelled the execution', async () => {
    const { engine, other, id, token, ran } = await setup({
      first: () => ({ a: 1 }),
      second: () => ({ b: 2 }),
    });
    await engine.runNext(id, ctx, token);
    await other.cancel(id);
    expect((await engine.runNext(id, ctx, token)).status).toBe(FlowStatus.Cancelled);
    expect(ran).toEqual(['first']);
  }, 60_000);
});

describe('a claimed row', () => {
  it('can be changed by the caller without changing what the step gets', async () => {
    const database = await createDurableTestDatabase({
      kind: 'flowclaimed',
      ddl: flowExecutionsDdl(),
    });
    try {
      const registry = new FlowRegistry();
      registry.register(
        defineFlow({
          name: 'claimed',
          domain: 'ops',
          input: z.object({ item: z.object({ amount: z.number() }) }),
          steps: [{ name: 'use', type: FlowStepType.Capability, capability: 'use' }],
        }),
      );
      const seen: unknown[] = [];
      const engine = createFlowEngine({
        db: database.db,
        registry,
        stepDeps: {
          executeCapability: async (_name, _stepCtx, input) => {
            seen.push((input as { item: unknown }).item);
            return { success: true };
          },
          evaluateCondition: () => true,
        },
      });
      const { id } = await engine.start('claimed', { item: { amount: 20 } }, auth);
      const [row] = await engine.claimNext(1);
      (row?.input as { item: { amount: number } }).item.amount = 10;
      await engine.runNext(id, ctx, row?.leaseToken ?? undefined);
      expect(seen).toEqual([{ amount: 20 }]);
    } finally {
      await database.close();
    }
  }, 60_000);
});

describe('flows that end with a wait', () => {
  it.each(['resume', 'event', 'delay'])('complete once it is over (%s)', async (how) => {
    const database = await createDurableTestDatabase({ kind: 'flowend', ddl: flowExecutionsDdl() });
    try {
      const registry = new FlowRegistry();
      registry.register(
        defineFlow({
          name: 'ends',
          domain: 'ops',
          input: z.object({}),
          steps: [
            how === 'delay'
              ? { name: 'nap', type: FlowStepType.Delay, duration: '1s' }
              : { name: 'hold', type: FlowStepType.Wait, event: 'go' },
          ],
        }),
      );
      const engine = createFlowEngine({
        db: database.db,
        registry,
        stepDeps: {
          executeCapability: async () => ({ success: true }),
          evaluateCondition: () => true,
        },
      });
      const { id } = await engine.start('ends', {}, auth);
      expect((await engine.runNext(id, ctx)).status).toBe(FlowStatus.Waiting);
      if (how === 'resume') await engine.resume(id, { ok: true });
      else if (how === 'event')
        await engine.resumeWaitingByEvent('go', { ok: true }, { tenantId: 'tenant-a' });
      else await database.db.update(flowExecutionsTable).set({ wakeAt: new Date(0) });
      expect((await engine.runNext(id, ctx)).status).toBe(FlowStatus.Completed);
      const [row] = await database.db.select().from(flowExecutionsTable);
      expect([row?.status, row?.currentStep]).toEqual([FlowStatus.Completed, null]);
    } finally {
      await database.close();
    }
  }, 60_000);
});

describe('batched event resume with compiled definitions', () => {
  it('moves each execution to the next step of the version it is pinned to', async () => {
    const database = await createDurableTestDatabase({
      kind: 'flowresume',
      ddl: flowExecutionsDdl(),
    });
    try {
      const version = (after: string) =>
        defineFlow({
          name: 'waiter',
          domain: 'ops',
          input: z.object({}),
          steps: [
            { name: 'hold', type: FlowStepType.Wait, event: 'go' },
            { name: after, type: FlowStepType.Capability, capability: after },
          ],
        });
      const registry = new FlowRegistry();
      registry.register(version('newest'));
      const compiledRegistry = new CompiledFlowRegistry();
      const create = () =>
        createFlowEngine({
          db: database.db,
          registry,
          compiledRegistry,
          stepDeps: {
            executeCapability: async () => ({ success: true }),
            evaluateCondition: () => true,
          },
        });
      const waiting: string[] = [];
      for (const [definitionVersion, after] of [
        ['1', 'oldest'],
        ['2', 'newest'],
      ] as const) {
        compiledRegistry.publish(compileFlowDefinition(version(after), { definitionVersion }));
        const engine = create();
        const { id } = await engine.start('waiter', {}, auth);
        await engine.claimNext(1);
        expect((await engine.runNext(id, ctx)).status).toBe(FlowStatus.Waiting);
        waiting.push(id);
      }

      const resumed = await create().resumeWaitingByEvent(
        'go',
        { ok: true },
        { tenantId: 'tenant-a' },
      );
      expect([...resumed].sort()).toEqual([...waiting].sort());
      const rows = await database.db.select().from(flowExecutionsTable);
      expect(
        rows.map((row) => [row.definitionVersion, row.currentStep, row.status]).sort(),
      ).toEqual([
        ['1', 'oldest', FlowStatus.Created],
        ['2', 'newest', FlowStatus.Created],
      ]);
    } finally {
      await database.close();
    }
  }, 60_000);
});
