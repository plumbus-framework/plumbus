import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EntityRegistry } from '../../data/registry.js';
import { defineCapability } from '../../define/defineCapability.js';
import { defineFlow } from '../../define/defineFlow.js';
import { LeaseLostError } from '../../errors/index.js';
import { EventRegistry } from '../../events/registry.js';
import { createExecutionContext } from '../../execution/context-factory.js';
import { executeCapability } from '../../execution/index.js';
import { createTransactionRunner } from '../../execution/transactional-outbox.js';
import { createTestContext } from '../../testing/index.js';
import { buildCapabilityRuntimeDeps } from '../../execution/capability-invocation.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { ExecutionContext } from '../../types/context.js';
import { createFlowEngine } from '../engine.js';
import { requireFlowLease, withFlowLease } from '../lease.js';
import { FlowRegistry } from '../registry.js';
import { startPostgres } from './postgres-fixture.js';

let pg: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  pg = await startPostgres();
  await pg.sql.unsafe('CREATE TABLE result (value text NOT NULL)');
}, 30_000);
afterAll(async () => {
  await pg?.close();
});
beforeEach(async () => {
  await pg.reset();
  await pg.sql.unsafe('TRUNCATE result');
});

const auth = { userId: 'user', tenantId: 'tenant', roles: ['user'], scopes: [], provider: 'test' };
const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };

function transactionalContext(nested: CapabilityContract[] = [], db = pg.db): ExecutionContext {
  const base = createTestContext({ auth });
  const registry = new CapabilityRegistry();
  registry.registerAll(nested);
  return createExecutionContext({
    ...base,
    ...buildCapabilityRuntimeDeps(registry),
    withTransaction: createTransactionRunner({
      db,
      entities: new EntityRegistry(),
      events: new EventRegistry(),
      getAuth: () => base.auth,
      getAudit: () => base.audit,
    }),
  });
}

function saveResult(value: string, body: (ctx: ExecutionContext) => Promise<void>) {
  return defineCapability({
    name: 'save',
    domain: 'test',
    kind: 'action',
    description: 'Save a result',
    access: { roles: ['user'] },
    input: z.object({}),
    output: z.object({}),
    effects: { data: [], events: [], external: [], ai: false, capabilities: ['test.nested'] },
    handler: async (ctx) => {
      const tx = await ctx.__runtime?.transactionScope?.acquire?.();
      await tx?.execute(sql`INSERT INTO result (value) VALUES (${value})`);
      await body(ctx);
      return {};
    },
  });
}

function engineFor(
  workerId: string,
  capability: ReturnType<typeof saveResult>,
  fenceWrites: boolean,
  db = pg.db,
) {
  const registry = new FlowRegistry();
  registry.register(
    defineFlow({
      name: 'test',
      domain: 'test',
      input: z.object({}),
      steps: [{ name: 'save', type: 'capability' }],
      ...(fenceWrites ? { fenceWrites: true } : {}),
    }),
  );
  return createFlowEngine({
    db,
    registry,
    workerId,
    logger,
    // The stalled worker's timers do not run either.
    flowHeartbeatIntervalMs: 60_000,
    stepDeps: {
      executeCapability: (_name, ctx, input) => executeCapability(capability, ctx, input) as never,
      evaluateCondition: () => true,
    },
  });
}

/** Worker A stalls past its lease inside its transaction, B takes over and finishes, A wakes up. */
async function stallAndTakeOver(options: {
  fenceWrites: boolean;
  nested?: CapabilityContract;
  afterWaking?: (ctx: ExecutionContext) => Promise<void>;
}): Promise<{ outcome: unknown; values: string[] }> {
  const second = pg.connect().db;
  const fresh = engineFor(
    'B',
    saveResult('fresh', async () => {}),
    options.fenceWrites,
    second,
  );
  let executionId = '';
  const stale = engineFor(
    'A',
    saveResult('stale', async (ctx) => {
      await pg.sql`UPDATE flow_executions SET lease_expires_at = now() - interval '1 second'`;
      await fresh.claimExecution(executionId);
      await fresh.runNext(executionId, transactionalContext());
      await options.afterWaking?.(ctx);
    }),
    options.fenceWrites,
  );
  executionId = (await stale.start('test', {}, auth)).id;
  await stale.claimExecution(executionId);
  const outcome = await stale
    .runNext(executionId, transactionalContext(options.nested ? [options.nested] : []))
    .catch((err) => err);
  const rows = await pg.sql`SELECT value FROM result ORDER BY value`;
  expect((await stale.status(executionId)).status).toBe('completed');
  return { outcome, values: rows.map((row) => row.value as string) };
}

describe('a worker that lost its step while it was stalled', () => {
  it('commits its old result without fencing (the reported problem)', async () => {
    expect((await stallAndTakeOver({ fenceWrites: false })).values).toEqual(['fresh', 'stale']);
  });

  it('commits nothing with defineFlow({ fenceWrites: true })', async () => {
    const { outcome, values } = await stallAndTakeOver({ fenceWrites: true });
    expect(values).toEqual(['fresh']);
    expect(outcome).toBeInstanceOf(LeaseLostError);
  });

  it('commits nothing when the handler calls requireFlowLease', async () => {
    const { values } = await stallAndTakeOver({
      fenceWrites: false,
      afterWaking: async (ctx) => requireFlowLease(ctx),
    });
    expect(values).toEqual(['fresh']);
  });

  it('commits nothing when a nested call asked for it and its caller ignored an error', async () => {
    const nested = defineCapability({
      ...saveResult('unused', async () => {}),
      name: 'nested',
      effects: { data: [], events: [], external: [], ai: false },
      handler: async (ctx) => {
        requireFlowLease(ctx);
        throw new Error('ignored by the caller');
      },
    });
    const { values } = await stallAndTakeOver({
      fenceWrites: false,
      nested: nested as unknown as CapabilityContract,
      afterWaking: (ctx) =>
        ctx.capabilities.invoke('test.nested', {}).then(
          () => undefined,
          () => undefined,
        ),
    });
    expect(values).toEqual(['fresh']);
  });
});

/** Runs one step of a flow to its end; `hung` when it does not get there. */
async function runStep(
  capability: ReturnType<typeof saveResult>,
  options: {
    fenceWrites?: boolean;
    heartbeatMs?: number;
    leaseMs?: number;
    context?: ExecutionContext;
    onEngine?: (engine: ReturnType<typeof createFlowEngine>, id: string) => void;
  } = {},
) {
  const registry = new FlowRegistry();
  registry.register(
    defineFlow({
      name: 'test',
      domain: 'test',
      input: z.object({}),
      steps: [{ name: 'save', type: 'capability' }],
      ...(options.fenceWrites ? { fenceWrites: true } : {}),
    }),
  );
  const engine = createFlowEngine({
    db: pg.connect({ max: 4 }).db,
    registry,
    workerId: 'A',
    logger,
    flowHeartbeatIntervalMs: options.heartbeatMs ?? 60_000,
    ...(options.leaseMs ? { flowLeaseDurationMs: options.leaseMs } : {}),
    stepDeps: {
      executeCapability: (_name, ctx, input) => executeCapability(capability, ctx, input) as never,
      evaluateCondition: () => true,
    },
  });
  const { id } = await engine.start('test', {}, auth);
  await engine.claimExecution(id);
  options.onEngine?.(engine, id);
  return Promise.race([
    engine.runNext(id, options.context ?? transactionalContext()).catch((err) => err),
    new Promise((resolve) => setTimeout(resolve, 4_000, 'hung').unref()),
  ]);
}
const values = async () =>
  (await pg.sql`SELECT value FROM result ORDER BY value`).map((row) => row.value);
/** Keeps the claim's row locked until `release`, as a concurrent update would. */
async function lockClaim() {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const locked = new Promise<void>((resolve) => {
    void pg
      .connect({ max: 1 })
      .db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM flow_executions FOR UPDATE`);
        resolve();
        await held;
      })
      .catch(() => undefined);
  });
  await locked;
  return release;
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a fenced step', () => {
  it('locks nothing while its handler runs: heartbeats and cancelling itself still work', async () => {
    const step = saveResult('mine', async (ctx) => {
      requireFlowLease(ctx);
      await ctx.flows.heartbeat();
      await pg.sql`UPDATE flow_executions SET status = 'cancelled', lease_token = NULL`;
    });
    expect(await runStep(step, { heartbeatMs: 5 })).toBeInstanceOf(LeaseLostError);
    expect(await values()).toEqual([]);
  });

  it('keeps the lease its commit renewed when a heartbeat was queued behind it', async () => {
    let remainingMs = 0;
    const step = saveResult('mine', async (ctx) => {
      // The check before the commit waits for the row from now on. The timer's update joins the
      // queue behind it at 900 ms, and both go through at 1700 ms.
      const release = await lockClaim();
      setTimeout(release, 1_700);
      ctx.__runtime?.deferredPostCommit?.push(async () => {
        await pause(50);
        const [row] = await pg.sql`
          SELECT extract(epoch FROM lease_expires_at - clock_timestamp()) * 1000 AS ms
          FROM flow_executions`;
        remainingMs = Number(row?.ms);
      });
    });
    expect(
      await runStep(step, { fenceWrites: true, heartbeatMs: 900, leaseMs: 2_000 }),
    ).toMatchObject({ status: 'completed' });
    expect(await values()).toEqual(['mine']);
    // Counted from when the timer fired, less than 1200 ms would be left.
    expect(remainingMs).toBeGreaterThan(1_500);
  });

  it('commits nothing when the worker shut down while the check waited', async () => {
    let engine: ReturnType<typeof createFlowEngine> | undefined;
    const step = saveResult('mine', async () => {
      const release = await lockClaim();
      setTimeout(() => {
        engine?.abandonActiveSteps();
        setTimeout(release, 30);
      }, 60);
    });
    const outcome = await runStep(step, {
      fenceWrites: true,
      onEngine: (created) => {
        engine = created;
      },
    });
    expect(outcome).toBeInstanceOf(LeaseLostError);
    expect(await values()).toEqual([]);
  });

  it('keeps its lease alive during slow work after the commit', async () => {
    let leases: unknown[] = [];
    const step = saveResult('mine', async (ctx) => {
      ctx.__runtime?.deferredPostCommit?.push(async () => {
        await pause(500);
        leases =
          await pg.sql`SELECT lease_expires_at > clock_timestamp() AS alive FROM flow_executions`;
      });
    });
    expect(await runStep(step, { fenceWrites: true, heartbeatMs: 50, leaseMs: 300 })).toMatchObject(
      { status: 'completed' },
    );
    expect(leases).toEqual([{ alive: true }]);
  });

  it.each([
    [
      'its transaction runner gives no database handle',
      (ctx: ExecutionContext) => ({
        ...ctx.__runtime,
        withTransaction: ((work) =>
          pg.db.transaction(() => work({ data: ctx.data, events: ctx.events }))) as NonNullable<
          typeof ctx.__runtime
        >['withTransaction'],
      }),
    ],
    [
      'it has no transaction runner',
      (ctx: ExecutionContext) => ({ ...ctx.__runtime, withTransaction: undefined }),
    ],
  ])('does not run when %s', async (_name, runtime) => {
    const ran = vi.fn(async () => {});
    const ctx = transactionalContext();
    await runStep(saveResult('mine', ran), {
      fenceWrites: true,
      context: { ...ctx, __runtime: runtime(ctx) },
    });
    expect(ran).not.toHaveBeenCalled();
    await runStep(saveResult('mine', ran), { context: { ...ctx, __runtime: runtime(ctx) } });
    expect(ran).toHaveBeenCalledOnce();
  });
});

describe('requireFlowLease', () => {
  it('does nothing outside a flow step, and refuses a step without a transaction', () => {
    const ctx = createTestContext();
    expect(() => requireFlowLease(ctx)).not.toThrow();
    const inStep = {
      ...ctx,
      __runtime: { ...ctx.__runtime, flowLease: { assert: async () => {}, enforce: false } },
    };
    expect(() => requireFlowLease(inStep)).toThrow('needs a database transaction');
  });
});

describe('withFlowLease', () => {
  it('saves the result of a step that runs outside a transaction, only while it is owned', async () => {
    const outcomes: unknown[] = [];
    const save = (ctx: ExecutionContext, value: string) =>
      withFlowLease(ctx, pg.db, async (tx) => {
        await tx.execute(sql`INSERT INTO result (value) VALUES (${value})`);
        await ctx.flows.heartbeat();
        return value;
      });
    const step = defineCapability({
      ...saveResult('unused', async () => {}),
      effects: { data: [], events: [], external: ['api'], ai: false },
      handler: async (ctx) => {
        outcomes.push(await save(ctx, 'owned'));
        const lost = withFlowLease(ctx, pg.db, async (tx) => {
          await tx.execute(sql`INSERT INTO result (value) VALUES ('lost')`);
          await pg.sql`UPDATE flow_executions SET lease_token = gen_random_uuid()`;
        });
        outcomes.push(await lost.catch((err) => err));
        return {};
      },
    }) as ReturnType<typeof saveResult>;
    await runStep(step, { fenceWrites: true });
    expect(outcomes).toEqual(['owned', expect.any(LeaseLostError)]);
    expect(await values()).toEqual(['owned']);
  });

  it('is a plain transaction outside a flow step', async () => {
    await withFlowLease(createTestContext(), pg.db, (tx) =>
      tx.execute(sql`INSERT INTO result (value) VALUES ('plain')`),
    );
    expect(await values()).toEqual(['plain']);
  });
});

describe('a flow that runs from another database than its step writes to', () => {
  it('is refused with the reason instead of a lost lease', async () => {
    await pg.sql.unsafe('CREATE DATABASE elsewhere');
    const elsewhere = pg.connect({ database: 'elsewhere' });
    // The other database has the table, as every tenant plane does, but not this execution.
    const [{ ddl } = { ddl: '' }] = await pg.sql`
      SELECT 'CREATE TABLE flow_executions (' || string_agg(
        quote_ident(column_name) || ' ' || CASE WHEN data_type = 'ARRAY' THEN 'text[]' ELSE data_type END, ', '
      ) || ')' AS ddl
      FROM information_schema.columns WHERE table_name = 'flow_executions'`;
    await elsewhere.sql.unsafe(ddl as string);
    await elsewhere.sql.unsafe('CREATE TABLE result (value text NOT NULL)');

    const engine = engineFor(
      'A',
      saveResult('misplaced', async () => {}),
      true,
    );
    const { id } = await engine.start('test', {}, auth);
    await engine.claimExecution(id);
    await engine.runNext(id, transactionalContext([], elsewhere.db)).catch(() => undefined);
    expect(await elsewhere.sql`SELECT value FROM result`).toEqual([]);
    const [row] = await pg.sql`SELECT last_error FROM flow_executions WHERE id = ${id}`;
    expect(row?.last_error).toContain('another database');
  }, 30_000);
});
