import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { sql } from 'drizzle-orm';
import Fastify from 'fastify';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { EntityRegistry } from '../../data/registry.js';
import { defineCapability } from '../../define/defineCapability.js';
import { EventRegistry } from '../../events/registry.js';
import { buildCapabilityRuntimeDeps } from '../../execution/capability-invocation.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { createExecutionContext } from '../../execution/context-factory.js';
import { executeIdempotent } from '../../execution/index.js';
import { createTransactionRunner } from '../../execution/transactional-outbox.js';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import { createTestContext } from '../../testing/index.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { ExecutionContext } from '../../types/context.js';
import {
  assertTransactionalIdempotency,
  createInMemoryIdempotencyStore,
  createPostgresIdempotencyStore,
  type IdempotencyStore,
  idempotencyKeysTable,
  sweepExpiredIdempotencyKeys,
} from '../index.js';
import { registerAllRoutes } from '../../api/route-generator.js';

let pg: Awaited<ReturnType<typeof startPostgres>>;
const quiet = { warn: vi.fn() };

beforeAll(async () => {
  pg = await startPostgres();
  const statements = await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson({ idempotencyKeysTable }),
  );
  for (const statement of statements) await pg.sql.unsafe(statement);
  await pg.sql.unsafe('CREATE TABLE ledger (id serial PRIMARY KEY, amount integer NOT NULL)');
}, 30_000);

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  quiet.warn.mockClear();
  await pg.sql.unsafe('TRUNCATE plumbus_idempotency_key, audit_records, ledger');
});

/** A context whose capabilities run in a real transaction, as the server builds it. */
function contextFor(
  store: IdempotencyStore | undefined,
  registered: CapabilityContract[] = [],
): ExecutionContext {
  const base = createTestContext({ auth: { userId: 'ada', tenantId: 't1' } });
  const registry = new CapabilityRegistry();
  registry.registerAll(registered);
  return createExecutionContext({
    ...base,
    withTransaction: createTransactionRunner({
      db: pg.db,
      entities: new EntityRegistry(),
      events: new EventRegistry(),
      getAuth: () => base.auth,
      getAudit: () => base.audit,
    }),
    ...(store ? { idempotencyStore: store } : {}),
    ...buildCapabilityRuntimeDeps(registry),
  });
}

function txOf(ctx: ExecutionContext): PostgresJsDatabase {
  const db = ctx.__runtime?.transactionScope?.db;
  if (!db) throw new Error('not in a transaction');
  return db;
}

function recordAmount(
  options: {
    commit?: 'transactional' | 'best-effort';
    ttl?: string;
    onRun?: (ctx: ExecutionContext) => Promise<void>;
    note?: () => string;
  } = {},
) {
  return defineCapability({
    name: 'recordAmount',
    domain: 'ledger',
    kind: 'action',
    description: 'Add a ledger row',
    access: { roles: ['user'] },
    idempotency: {
      mode: 'required',
      ...(options.commit ? { commit: options.commit } : {}),
      ...(options.ttl ? { ttl: options.ttl } : {}),
    },
    input: z.object({ amount: z.number().int() }),
    output: z.object({ amount: z.number(), note: z.string().optional() }),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async (ctx, input) => {
      await txOf(ctx).execute(sql`INSERT INTO ledger (amount) VALUES (${input.amount})`);
      await options.onRun?.(ctx);
      return { amount: input.amount, ...(options.note ? { note: options.note() } : {}) };
    },
  });
}

async function ledgerRows(): Promise<number> {
  const rows = await pg.sql`SELECT count(*)::int AS n FROM ledger`;
  return rows[0]?.n as number;
}

async function keyRow() {
  const rows = await pg.sql`SELECT status, expires_at FROM plumbus_idempotency_key`;
  return rows[0];
}

/** A store whose process dies right after the business commit: nothing after it runs. */
function crashingAfterCommit(store: IdempotencyStore): IdempotencyStore {
  return {
    ...store,
    complete: async () => {
      throw new Error('process killed');
    },
    abort: async () => {},
  };
}

describe('result stored in the business transaction', () => {
  it('leaves one row and one stored answer when the process dies after the commit', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { leaseMs: 60_000, logger: quiet });
    const cap = recordAmount();
    const crashed = crashingAfterCommit(store);
    await expect(
      executeIdempotent(cap, contextFor(crashed), { amount: 5 }, { key: 'k', store: crashed }),
    ).rejects.toThrow('process killed');
    expect(await ledgerRows()).toBe(1);
    expect((await keyRow())?.status).toBe('completed');

    // Another process, at once: no lease to wait for.
    const other = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const retry = await executeIdempotent(
      cap,
      contextFor(other),
      { amount: 5 },
      { key: 'k', store: other },
    );
    expect(retry).toEqual({ success: true, data: { amount: 5 }, replayed: true });
    expect(await ledgerRows()).toBe(1);
  });

  it('leaves nothing when the process dies before the commit, and the retry runs once', async () => {
    const dying = createPostgresIdempotencyStore(pg.db, {
      leaseMs: 40,
      heartbeatMs: 60_000,
      logger: quiet,
    });
    const crashed = { ...dying, abort: async () => {} };
    const failing = recordAmount({ onRun: () => Promise.reject(new Error('killed')) });
    const first = await executeIdempotent(
      failing,
      contextFor(crashed),
      { amount: 5 },
      { key: 'k', store: crashed },
    );
    expect(first.success).toBe(false);
    expect(await ledgerRows()).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const retry = await executeIdempotent(
      recordAmount(),
      contextFor(store),
      { amount: 5 },
      { key: 'k', store },
    );
    expect(retry).toMatchObject({ success: true, replayed: false });
    expect(await ledgerRows()).toBe(1);
  });

  it('refuses a retry with a different input', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const ctx = contextFor(store);
    await executeIdempotent(recordAmount(), ctx, { amount: 5 }, { key: 'k', store });
    const other = await executeIdempotent(recordAmount(), ctx, { amount: 6 }, { key: 'k', store });
    expect(other).toMatchObject({ success: false, error: { code: 'idempotency_conflict' } });
    expect(await ledgerRows()).toBe(1);
  });

  it('rolls back a call whose claim was taken over while it ran', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const cap = recordAmount({
      onRun: async () => {
        await pg.sql`UPDATE plumbus_idempotency_key SET lease_token = gen_random_uuid()`;
      },
    });
    const result = await executeIdempotent(
      cap,
      contextFor(store),
      { amount: 5 },
      { key: 'k', store },
    );
    expect(result).toMatchObject({
      success: false,
      error: { code: 'conflict', metadata: { reason: 'idempotency_claim_lost', retryable: true } },
    });
    expect(await ledgerRows()).toBe(0);
  });

  it('keeps a result forever with ttl: never', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const cap = recordAmount({ ttl: 'never' });
    await executeIdempotent(cap, contextFor(store), { amount: 5 }, { key: 'k', store });
    expect(await keyRow()).toEqual({ status: 'completed', expires_at: null });
  });

  it('stores the result after the commit when the transaction cannot reach the store', async () => {
    await pg.sql.unsafe('CREATE DATABASE elsewhere');
    const rows = await pg.sql`SELECT current_setting('unix_socket_directories') AS host`;
    const { default: postgres } = await import('postgres');
    const { drizzle } = await import('drizzle-orm/postgres-js');
    const client = postgres({
      host: rows[0]?.host as string,
      username: 'plumbus',
      database: 'elsewhere',
      max: 1,
      onnotice: () => {},
    });
    try {
      const statements = await generateMigration(
        generateDrizzleJson({}),
        generateDrizzleJson({ idempotencyKeysTable }),
      );
      for (const statement of statements) await client.unsafe(statement);
      const store = createPostgresIdempotencyStore(drizzle(client), { logger: quiet });
      const run = () =>
        executeIdempotent(recordAmount(), contextFor(store), { amount: 5 }, { key: 'k', store });
      expect(await run()).toMatchObject({ success: true, replayed: false });
      expect(await run()).toMatchObject({ success: true, replayed: true });
      expect(await ledgerRows()).toBe(1);

      const strict = await executeIdempotent(
        recordAmount({ commit: 'transactional' }),
        contextFor(store),
        { amount: 7 },
        { key: 'strict', store },
      );
      expect(strict).toMatchObject({ success: false, error: { code: 'internal' } });
      expect(await ledgerRows()).toBe(1);
    } finally {
      await client.end({ timeout: 1 });
    }
  });
});

describe('nested keyed calls', () => {
  const catchingParent = defineCapability({
    name: 'catchingParent',
    domain: 'ledger',
    kind: 'action',
    description: 'Carries on when recordAmount fails',
    access: { roles: ['user'] },
    input: z.object({}),
    output: z.object({}),
    effects: {
      data: [],
      events: [],
      external: [],
      ai: false,
      capabilities: ['ledger.recordAmount'],
    },
    handler: async (ctx) => {
      await ctx.capabilities
        .invoke('ledger.recordAmount', { amount: 5 }, { idempotencyKey: 'n' })
        .catch(() => undefined);
      return {};
    },
  });

  it.each([
    ['its result cannot be stored', { note: () => 'x'.repeat(100) }],
    ['its handler fails after writing', { onRun: () => Promise.reject(new Error('late')) }],
  ])('a parent that catches a strict call cannot commit its writes when %s', async (_name, how) => {
    const store = createPostgresIdempotencyStore(pg.db, { maxResultBytes: 60, logger: quiet });
    const child = recordAmount({
      commit: 'transactional',
      ...how,
    }) as unknown as CapabilityContract;
    const { executeCapability } = await import('../../execution/index.js');
    for (let i = 0; i < 2; i++) {
      const result = await executeCapability(catchingParent, contextFor(store, [child]), {});
      expect(result.success).toBe(false);
    }
    expect(await ledgerRows()).toBe(0);
    expect(await keyRow()).toBeUndefined();
  });

  it('rolls back a caught handler failure even with best-effort idempotency', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const child = recordAmount({
      onRun: async (ctx) => {
        throw ctx.errors.validation('failed after ledger insert');
      },
    }) as unknown as CapabilityContract;
    const { executeCapability } = await import('../../execution/index.js');
    const result = await executeCapability(catchingParent, contextFor(store, [child]), {});
    expect(result).toMatchObject({
      success: false,
      error: { message: 'failed after ledger insert' },
    });
    expect(await ledgerRows()).toBe(0);
    expect(await keyRow()).toBeUndefined();
  });

  it('refuses a strict call inside a transaction runner that cannot give its writes up', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { maxResultBytes: 60, logger: quiet });
    const child = recordAmount({
      commit: 'transactional',
      note: () => 'x'.repeat(100),
    }) as unknown as CapabilityContract;
    const ctx = contextFor(store, [child]);
    const { executeCapability } = await import('../../execution/index.js');
    // An app's own runner: a real transaction, without the optional callbacks.
    const custom: ExecutionContext = {
      ...ctx,
      __runtime: {
        ...ctx.__runtime,
        withTransaction: (work) =>
          pg.db.transaction((tx) => work({ data: ctx.data, events: ctx.events, db: tx as never })),
      },
    };
    for (let i = 0; i < 2; i++) await executeCapability(catchingParent, custom, {});
    expect(await ledgerRows()).toBe(0);
    expect(await keyRow()).toBeUndefined();
  });

  const parent = (fail: boolean) =>
    defineCapability({
      name: 'parent',
      domain: 'ledger',
      kind: 'action',
      description: 'Calls recordAmount',
      access: { roles: ['user'] },
      input: z.object({}),
      output: z.object({}),
      effects: {
        data: [],
        events: [],
        external: [],
        ai: false,
        capabilities: ['ledger.recordAmount'],
      },
      handler: async (ctx) => {
        await ctx.capabilities.invoke(
          'ledger.recordAmount',
          { amount: 5 },
          { idempotencyKey: 'n' },
        );
        if (fail) throw new Error('parent failed');
        return {};
      },
    });

  it('commit and roll back together with the parent', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const child = recordAmount({ commit: 'transactional' }) as unknown as CapabilityContract;
    const { executeCapability } = await import('../../execution/index.js');

    await executeCapability(parent(true), contextFor(store, [child]), {});
    expect(await ledgerRows()).toBe(0);
    expect(await keyRow()).toBeUndefined();

    // The parent commits, and the process dies before any post-commit work.
    const crashed = crashingAfterCommit(store);
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await executeCapability(parent(false), contextFor(crashed, [child]), {});
    stderr.mockRestore();
    expect(result.success).toBe(true);
    expect(await ledgerRows()).toBe(1);
    expect((await keyRow())?.status).toBe('completed');
  });
});

describe("commit: 'transactional'", () => {
  it('refuses a result that cannot be stored, and rolls the work back', async () => {
    const store = createPostgresIdempotencyStore(pg.db, { maxResultBytes: 50, logger: quiet });
    const result = await executeIdempotent(
      recordAmount({ commit: 'transactional', note: () => 'x'.repeat(100) }),
      contextFor(store),
      { amount: 5 },
      { key: 'k', store },
    );
    expect(result).toMatchObject({ success: false, error: { code: 'internal' } });
    expect(await ledgerRows()).toBe(0);
    expect(await keyRow()).toBeUndefined();
  });

  it('refuses the call when nothing can commit atomically, before the handler runs', async () => {
    const onRun = vi.fn(async () => {});
    const cap = recordAmount({ commit: 'transactional', onRun });
    const memory = createInMemoryIdempotencyStore();
    const inMemory = await executeIdempotent(
      cap,
      contextFor(memory),
      { amount: 5 },
      { key: 'k', store: memory },
    );
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    const noTransaction = await executeIdempotent(
      cap,
      createTestContext({ auth: { userId: 'ada', tenantId: 't1' } }),
      { amount: 5 },
      { key: 'k', store },
    );
    expect(inMemory).toMatchObject({ success: false, error: { code: 'internal' } });
    expect(noTransaction).toMatchObject({ success: false, error: { code: 'internal' } });
    expect(onRun).not.toHaveBeenCalled();
    expect(await keyRow()).toBeUndefined();
  });

  it('refuses a store at startup that cannot do it', () => {
    const strict = [recordAmount({ commit: 'transactional' }) as unknown as CapabilityContract];
    const { completeInTransaction: _without, ...older } = createPostgresIdempotencyStore(pg.db);
    expect(() => assertTransactionalIdempotency(strict, undefined)).toThrow(/recordAmount/);
    expect(() => assertTransactionalIdempotency(strict, createInMemoryIdempotencyStore())).toThrow(
      /in-memory/,
    );
    expect(() => assertTransactionalIdempotency(strict, older)).toThrow(/completeInTransaction/);
    expect(() =>
      assertTransactionalIdempotency(strict, createPostgresIdempotencyStore(pg.db)),
    ).not.toThrow();
    expect(() =>
      assertTransactionalIdempotency([recordAmount() as unknown as CapabilityContract], undefined),
    ).not.toThrow();
  });

  it.each([
    ['a job', { kind: 'job' as const }],
    ['transactional: false', { transactional: false }],
    ['AI effects', { effects: { data: [], events: [], external: [], ai: true } }],
    ['external effects', { effects: { data: [], events: [], external: ['stripe'], ai: false } }],
  ])('is refused by defineCapability for %s', (_name, override) => {
    expect(() =>
      defineCapability({
        name: 'x',
        domain: 'ledger',
        kind: 'action',
        description: 'x',
        access: { roles: ['user'] },
        idempotency: { mode: 'required', commit: 'transactional' },
        input: z.object({}),
        output: z.object({}),
        effects: { data: [], events: [], external: [], ai: false },
        handler: async () => ({}),
        ...override,
      }),
    ).toThrow(/idempotency\.commit/);
  });
});

describe('sweeping expired keys', () => {
  const claimAndOutliveLease = async (whileRunning: () => Promise<unknown>, strict = false) => {
    const store = createPostgresIdempotencyStore(pg.db, {
      leaseMs: 20,
      heartbeatMs: 60_000,
      logger: quiet,
    });
    const cap = recordAmount({
      ttl: 'never',
      ...(strict ? { commit: 'transactional' as const } : {}),
      onRun: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        await whileRunning();
      },
    });
    return executeIdempotent(cap, contextFor(store), { amount: 5 }, { key: 'k', store });
  };

  it('never deletes a result that is being committed', async () => {
    const client = pg.connect({ max: 1 });
    let swept: Promise<number> | undefined;
    // Hold the completing transaction open while the sweep looks at the expired claim.
    const store = createPostgresIdempotencyStore(pg.db, {
      leaseMs: 20,
      heartbeatMs: 60_000,
      logger: quiet,
    });
    const slowCommit: IdempotencyStore = {
      ...store,
      completeInTransaction: async (...args) => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        const stored = await store.completeInTransaction?.(...args);
        swept = sweepExpiredIdempotencyKeys(client.db);
        await new Promise((resolve) => setTimeout(resolve, 100));
        return stored === true;
      },
    };
    const run = () =>
      executeIdempotent(
        recordAmount({ ttl: 'never' }),
        contextFor(slowCommit),
        { amount: 5 },
        { key: 'k', store: slowCommit },
      );
    expect(await run()).toMatchObject({ success: true, replayed: false });
    expect(await swept).toBe(0);
    expect(await run()).toMatchObject({ success: true, replayed: true });
    expect(await ledgerRows()).toBe(1);
  });

  it.each([false, true])('rolls back a call whose claim was swept (strict: %s)', async (strict) => {
    const result = await claimAndOutliveLease(
      () => sweepExpiredIdempotencyKeys(pg.connect({ max: 1 }).db),
      strict,
    );
    expect(result).toMatchObject({
      success: false,
      error: { code: 'conflict', metadata: { reason: 'idempotency_claim_lost' } },
    });
    expect(await ledgerRows()).toBe(0);
  });
});

describe("core's generated HTTP routes", () => {
  async function post(
    capability: ReturnType<typeof recordAmount>,
    headers: Record<string, string>,
    times: number,
  ) {
    const app = Fastify();
    const store = createPostgresIdempotencyStore(pg.db, { logger: quiet });
    registerAllRoutes(app, [capability as unknown as CapabilityContract], {
      db: pg.db,
      authAdapter: {
        authenticate: async () => ({
          userId: 'ada',
          roles: ['user'],
          scopes: [],
          provider: 'test',
        }),
      },
      createDependencies: (auth) => ({
        ...contextFor(store),
        auth,
        ...contextFor(store).__runtime,
      }),
    } as Parameters<typeof registerAllRoutes>[2]);
    const statuses: number[] = [];
    for (let i = 0; i < times; i++) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/ledger/record-amount',
        headers: { authorization: 'Bearer x', ...headers },
        payload: { amount: 5 },
      });
      statuses.push(response.statusCode);
    }
    await app.close();
    return statuses;
  }

  it('honor the key of a strict capability, and require it', async () => {
    const strict = recordAmount({ commit: 'transactional' });
    expect(await post(strict, { 'idempotency-key': 'k' }, 2)).toEqual([200, 200]);
    expect(await ledgerRows()).toBe(1);
    expect(await post(strict, {}, 1)).toEqual([400]);
    expect(await ledgerRows()).toBe(1);
  });

  it('ignore the header for every other capability, as before', async () => {
    expect(await post(recordAmount(), { 'idempotency-key': 'k' }, 2)).toEqual([200, 200]);
    expect(await ledgerRows()).toBe(2);
  });

  it('are refused at startup when transactions are switched off', () => {
    const strict = [recordAmount({ commit: 'transactional' }) as unknown as CapabilityContract];
    const store = createPostgresIdempotencyStore(pg.db);
    expect(() =>
      assertTransactionalIdempotency(strict, store, { transactionalOutbox: false }),
    ).toThrow(/transactionalOutbox/);
  });
});
