// The database idempotency store driven through the real HTTP surface `createServer` builds,
// against real Postgres: replay, payload conflicts, live claims, lapsed claims, and the
// completion committing inside the capability's business transaction.

import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AuthAdapter } from '../../auth/adapter.js';
import { EntityRegistry } from '../../data/registry.js';
import { defineCapability } from '../../define/defineCapability.js';
import { createDurableTestDatabase, resolveTestPostgresAdmin } from '../../durable/index.js';
import { ConsumerRegistry } from '../../events/consumer-registry.js';
import { EventRegistry } from '../../events/registry.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { executeIdempotent } from '../../execution/execute-idempotent.js';
import { FlowRegistry } from '../../flows/registry.js';
import { createServer, type PlumbusServer } from '../../server/bootstrap.js';
import { createSingleDataPlaneResolver } from '../../tenancy/index.js';
import { createTestContext } from '../../testing/index.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { PlumbusConfig } from '../../types/config.js';
import type { AuthContext } from '../../types/security.js';
import {
  createDatabaseIdempotencyStore,
  requestIdempotencyDdl,
  sweepExpiredIdempotencyRecords,
} from '../database-idempotency-store.js';
import { buildIdempotencyStoreKey, hashPayload } from '../idempotency.js';

const admin = resolveTestPostgresAdmin();
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
});

/** A test database with a pool large enough for concurrent requests. */
async function database(kind: string, ddl: string): Promise<PostgresJsDatabase> {
  const created = await createDurableTestDatabase({ admin, kind, ddl });
  cleanups.push(created.close);
  const client = postgres({
    host: admin.host,
    port: admin.port,
    database: created.name,
    username: admin.user,
    password: admin.password,
    max: 6,
    onnotice: () => {},
  });
  cleanups.push(() => client.end({ timeout: 5 }));
  return drizzle(client);
}

const BUSINESS_DDL = 'CREATE TABLE orders (id text PRIMARY KEY, order_ref text NOT NULL);';

function config(): PlumbusConfig {
  return {
    environment: 'test',
    database: { host: 'x', port: 1, database: 'x', user: 'x', password: 'x' },
    queue: { host: 'x', port: 1 },
    auth: {},
    execution: { transactionalOutbox: true },
  } as unknown as PlumbusConfig;
}

/** Authenticates `Bearer <user>[@<tenant>]`. */
const authAdapter: AuthAdapter = {
  async authenticate(header) {
    const token = header?.replace(/^Bearer /, '');
    if (!token) return null;
    const [userId, tenantId] = token.split('@');
    return {
      userId,
      ...(tenantId ? { tenantId } : {}),
      roles: ['admin'],
      scopes: [],
      provider: 'test',
    } as AuthContext;
  },
};

interface Gate {
  wait: Promise<void>;
  open(): void;
}

function gate(): Gate {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

interface Probe {
  runs: string[];
  /** Requests whose order ref is listed here wait inside their transaction for the gate. */
  holds: Map<string, Gate>;
  entered: Map<string, () => void>;
}

function placeOrder(probe: Probe, transactional = true): CapabilityContract {
  return {
    name: 'placeOrder',
    kind: 'action',
    domain: 'shop',
    description: 'Place an order',
    input: z.object({ orderRef: z.string(), note: z.string().optional() }),
    output: z.object({ orderId: z.string() }),
    access: { roles: ['admin'] },
    effects: { data: ['orders'], events: [], external: [], ai: false },
    // The fixture database has no audit table.
    audit: { enabled: false },
    ...(transactional ? {} : { transactional: false }),
    api: {
      operationId: 'ordersCreate',
      method: 'POST',
      path: '/orders',
      idempotency: { required: true, header: 'Idempotency-Key', ttl: '1h' },
    },
    exposeAs: ['api'],
    async handler(ctx, input: { orderRef: string }) {
      const orderId = `${input.orderRef}-${probe.runs.length + 1}`;
      probe.runs.push(orderId);
      // A lazily opened transaction opens here (the raw handle is `undefined` until then).
      const scope = ctx.__runtime?.transactionScope;
      const tx = scope ? await (scope.acquire?.() ?? scope.db) : undefined;
      if (tx) {
        await tx.execute(
          sql`INSERT INTO orders (id, order_ref) VALUES (${orderId}, ${input.orderRef})`,
        );
      }
      probe.entered.get(orderId)?.();
      await probe.holds.get(orderId)?.wait;
      return { orderId };
    },
  } as unknown as CapabilityContract;
}

function server(
  db: PostgresJsDatabase,
  capability: CapabilityContract,
  extra: Parameters<typeof createServer>[0] extends infer C ? Partial<C> : never = {},
  leaseMs = 60_000,
): PlumbusServer {
  const capabilities = new CapabilityRegistry();
  capabilities.register(capability);
  const instance = createServer({
    config: config(),
    db,
    capabilities,
    entities: new EntityRegistry(),
    events: new EventRegistry(),
    consumers: new ConsumerRegistry(),
    flows: new FlowRegistry(),
    authAdapter,
    idempotencyStore: createDatabaseIdempotencyStore({ leaseMs }),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    ...extra,
  });
  cleanups.push(() => instance.app.close());
  return instance;
}

function post(instance: PlumbusServer, key: string, body: unknown, user = 'u1') {
  return instance.app.inject({
    method: 'POST',
    url: '/api/shop/place-order',
    headers: { authorization: `Bearer ${user}`, 'idempotency-key': key },
    payload: body as Record<string, unknown>,
  });
}

async function rows<T>(db: PostgresJsDatabase, query: ReturnType<typeof sql>): Promise<T[]> {
  return [...((await db.execute(query)) as unknown as T[])];
}

function probe(): Probe {
  return { runs: [], holds: new Map(), entered: new Map() };
}

describe('database idempotency store over HTTP', () => {
  it('runs once and replays the stored answer; another payload under the key is 422', async () => {
    const db = await database('idem_replay', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const app = server(db, placeOrder(state));

    const first = await post(app, 'k-1', { orderRef: 'A' });
    const second = await post(app, 'k-1', { orderRef: 'A' });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(state.runs).toEqual(['A-1']);

    const conflict = await post(app, 'k-1', { orderRef: 'B' });
    expect(conflict.statusCode).toBe(422);
    expect(state.runs).toEqual(['A-1']);

    const [record] = await rows<{ state: string; payload_hash: string; tenant_scope: string }>(
      db,
      sql`SELECT state, payload_hash, tenant_scope FROM request_idempotency`,
    );
    expect(record).toMatchObject({ state: 'completed', tenant_scope: 'spine' });
    // A sha256 of the canonical request, not the request itself.
    expect(record?.payload_hash).toMatch(/^[0-9a-f]{64}$/);
    // Keys never match across callers.
    const otherCaller = await post(app, 'k-1', { orderRef: 'B' }, 'u2');
    expect(otherCaller.statusCode).toBe(200);
    expect(state.runs).toEqual(['A-1', 'B-2']);
  }, 30_000);

  it('answers 409 with Retry-After while the first request runs, then replays it', async () => {
    const db = await database('idem_busy', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const held = gate();
    state.holds.set('A-1', held);
    const entered = new Promise<void>((resolve) => state.entered.set('A-1', resolve));
    // Two server copies on one database: the retry lands on the other one.
    const copyA = server(db, placeOrder(state));
    const copyB = server(db, placeOrder(state));

    const first = post(copyA, 'k-busy', { orderRef: 'A' });
    await entered;
    const retry = await post(copyB, 'k-busy', { orderRef: 'A' });
    expect(retry.statusCode).toBe(409);
    expect(Number(retry.headers['retry-after'])).toBeGreaterThan(0);
    expect(retry.json().error.metadata.reason).toBe('idempotency-in-progress');

    held.open();
    expect((await first).statusCode).toBe(200);
    const replay = await post(copyB, 'k-busy', { orderRef: 'A' });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual({ data: { orderId: 'A-1' } });
    expect(state.runs).toEqual(['A-1']);
  }, 30_000);

  it('re-runs a request whose claim lapsed without a completion (the claiming process died)', async () => {
    const db = await database('idem_lapsed', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const app = server(db, placeOrder(state));
    // A process claimed the key, then died before its business transaction committed.
    const dead = createDatabaseIdempotencyStore({ leaseMs: 60_000 });
    const principal = { userId: 'u1' };
    const input = { orderRef: 'A' };
    const authority = hashPayload({ roles: ['admin'], scopes: [] });
    const claimed = await dead.claim(
      buildIdempotencyStoreKey('ordersCreate', principal, 'k-lapsed'),
      hashPayload({ input, authority }),
      principal,
      { database: db, plane: 'spine' },
    );
    expect(claimed.status).toBe('new');

    // Within the lease: the retry is told to come back.
    const early = await post(app, 'k-lapsed', input);
    expect(early.statusCode).toBe(409);
    expect(state.runs).toEqual([]);

    // The lease lapses with no completion: nothing committed, so the request runs.
    await db.execute(
      sql`UPDATE request_idempotency SET lease_expires_at = now() - interval '1 second'`,
    );
    const retried = await post(app, 'k-lapsed', input);
    expect(retried.statusCode).toBe(200);
    expect(state.runs).toEqual(['A-1']);
    expect(await rows(db, sql`SELECT id FROM orders`)).toEqual([{ id: 'A-1' }]);
  }, 30_000);

  it('commits the completion with the business writes: a run overtaken by a retry rolls back', async () => {
    const db = await database('idem_atomic', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const held = gate();
    state.holds.set('A-1', held);
    const entered = new Promise<void>((resolve) => state.entered.set('A-1', resolve));
    const app = server(db, placeOrder(state));

    // The first run has written its order inside its transaction and is still running...
    const slow = post(app, 'k-atomic', { orderRef: 'A' });
    await entered;
    // ...when its lease lapses and a retry takes the key over and completes.
    await db.execute(
      sql`UPDATE request_idempotency SET lease_expires_at = now() - interval '1 second'`,
    );
    const retry = await post(app, 'k-atomic', { orderRef: 'A' });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toEqual({ data: { orderId: 'A-2' } });

    // The first run cannot record its completion, so its whole transaction rolls back.
    held.open();
    const overtaken = await slow;
    expect(overtaken.statusCode).toBe(409);
    expect(await rows(db, sql`SELECT id FROM orders`)).toEqual([{ id: 'A-2' }]);
    const replay = await post(app, 'k-atomic', { orderRef: 'A' });
    expect(replay.json()).toEqual({ data: { orderId: 'A-2' } });
  }, 30_000);

  it('a business failure leaves no completion and releases the key', async () => {
    const db = await database('idem_fail', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const failing = {
      ...placeOrder(state),
      async handler(ctx: {
        __runtime?: {
          transactionScope?: {
            db?: PostgresJsDatabase;
            acquire?: () => Promise<PostgresJsDatabase>;
          };
        };
      }) {
        const scope = ctx.__runtime?.transactionScope;
        const tx = scope ? await (scope.acquire?.() ?? scope.db) : undefined;
        await tx?.execute(sql`INSERT INTO orders (id, order_ref) VALUES ('X', 'X')`);
        throw new Error('business rule failed after a write');
      },
    } as unknown as CapabilityContract;
    const app = server(db, failing);
    const response = await post(app, 'k-fail', { orderRef: 'A' });
    expect(response.statusCode).toBe(500);
    expect(await rows(db, sql`SELECT id FROM orders`)).toEqual([]);
    expect(await rows(db, sql`SELECT key_hash FROM request_idempotency`)).toEqual([]);
  }, 30_000);

  it('records a non-transactional capability after it returns (documented gap)', async () => {
    const db = await database('idem_plain', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const app = server(db, placeOrder(state, false));
    expect((await post(app, 'k-plain', { orderRef: 'A' })).statusCode).toBe(200);
    expect((await post(app, 'k-plain', { orderRef: 'A' })).statusCode).toBe(200);
    expect(state.runs).toEqual(['A-1']);
    const [record] = await rows<{ state: string }>(db, sql`SELECT state FROM request_idempotency`);
    expect(record?.state).toBe('completed');
  }, 30_000);

  it('keeps a tenant request key on the tenant plane, in the framework schema', async () => {
    const spine = await database('idem_spine', requestIdempotencyDdl());
    const tenant = await database(
      'idem_tenant',
      `${BUSINESS_DDL}CREATE SCHEMA core_plumbus;${requestIdempotencyDdl('core_plumbus')}`,
    );
    const state = probe();
    const app = server(spine, placeOrder(state), {
      dataPlaneResolver: createSingleDataPlaneResolver(tenant, { coreSchema: 'core_plumbus' }),
    });
    const first = await post(app, 'k-t', { orderRef: 'A' }, 'u1@tenant-a');
    const second = await post(app, 'k-t', { orderRef: 'A' }, 'u1@tenant-a');
    expect(first.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    expect(state.runs).toEqual(['A-1']);
    expect(
      await rows(tenant, sql`SELECT tenant_scope, state FROM core_plumbus.request_idempotency`),
    ).toEqual([{ tenant_scope: 'tenant-a', state: 'completed' }]);
    expect(await rows(spine, sql`SELECT key_hash FROM request_idempotency`)).toEqual([]);
    expect(await rows(tenant, sql`SELECT id FROM orders`)).toEqual([{ id: 'A-1' }]);
  }, 30_000);

  it('sweeps records past their TTL', async () => {
    const db = await database('idem_sweep', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const app = server(db, placeOrder(state));
    await post(app, 'k-old', { orderRef: 'A' });
    await post(app, 'k-new', { orderRef: 'B' });
    await db.execute(
      sql`UPDATE request_idempotency SET expires_at = now() - interval '1 minute'
          WHERE key_hash = (SELECT key_hash FROM request_idempotency ORDER BY created_at LIMIT 1)`,
    );
    expect(await sweepExpiredIdempotencyRecords(db)).toBe(1);
    expect(await rows(db, sql`SELECT count(*)::int AS n FROM request_idempotency`)).toEqual([
      { n: 1 },
    ]);
    // An expired key is free again: the request runs anew.
    await db.execute(sql`UPDATE request_idempotency SET expires_at = now() - interval '1 minute'`);
    expect((await post(app, 'k-new', { orderRef: 'B' })).json()).toEqual({
      data: { orderId: 'B-3' },
    });
  }, 30_000);

  /** `count` expired records and `live` unexpired ones, straight into the table. */
  async function seedRecords(db: PostgresJsDatabase, count: number, live = 0): Promise<void> {
    await db.execute(sql`
      INSERT INTO request_idempotency (key_hash, principal_id, tenant_scope, payload_hash, state, expires_at)
      SELECT 'expired-' || g, 'u', 'spine', 'p', 'completed', now() - interval '1 minute'
      FROM generate_series(1, ${count}) g
    `);
    if (live > 0) {
      await db.execute(sql`
        INSERT INTO request_idempotency (key_hash, principal_id, tenant_scope, payload_hash, state, expires_at)
        SELECT 'live-' || g, 'u', 'spine', 'p', 'completed', now() + interval '1 hour'
        FROM generate_series(1, ${live}) g
      `);
    }
  }

  const countRecords = async (db: PostgresJsDatabase) =>
    Number(
      (await rows<{ n: number }>(db, sql`SELECT count(*)::int AS n FROM request_idempotency`))[0]
        ?.n,
    );

  it('sweeps in batches until no expired record is left', async () => {
    const db = await database('idem_sweep_loop', requestIdempotencyDdl());
    await seedRecords(db, 2_500, 3);
    expect(await sweepExpiredIdempotencyRecords(db, { batchSize: 1_000 })).toBe(2_500);
    expect(await countRecords(db)).toBe(3);
  }, 30_000);

  it('stops a sweep at its batch cap and keeps the former single-statement limit', async () => {
    const db = await database('idem_sweep_cap', requestIdempotencyDdl());
    await seedRecords(db, 50);
    expect(await sweepExpiredIdempotencyRecords(db, { batchSize: 10, maxBatches: 2 })).toBe(20);
    expect(await sweepExpiredIdempotencyRecords(db, { limit: 5 })).toBe(5);
    expect(await sweepExpiredIdempotencyRecords(db, { batchSize: 10, maxDurationMs: 0 })).toBe(10);
    expect(await countRecords(db)).toBe(15);
  }, 30_000);

  it('the store sweeps beside a request, without holding it, and comes back for a backlog', async () => {
    const db = await database('idem_sweep_store', BUSINESS_DDL + requestIdempotencyDdl());
    await seedRecords(db, 30);
    const store = createDatabaseIdempotencyStore({
      sweepIntervalMs: 60_000,
      sweep: { batchSize: 10, maxBatches: 2 },
    });
    const claimOn = (key: string) =>
      store.claim(key, 'payload', { userId: 'u1' }, { database: db, plane: 'spine' });
    expect((await claimOn('k-1')).status).toBe('new');
    // The first sweep took its cap (20 of 30) in the background.
    await expect.poll(() => countRecords(db), { timeout: 5_000 }).toBe(11);
    // Capped with expired rows left: the next sweep may start after a minute, not the
    // interval — and not again right now.
    expect((await claimOn('k-2')).status).toBe('new');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await countRecords(db)).toBe(12);
  }, 30_000);
});

describe('database idempotency store: resolveDatabase (records on another plane)', () => {
  /**
   * The host keeps request repositories on the control plane (the request's database) but
   * wants each tenant's keys and stored answers on that tenant's own database.
   */
  async function planes() {
    const spine = await database('idem_spine', BUSINESS_DDL + requestIdempotencyDdl());
    const tenant = await database(
      'idem_tenant',
      `CREATE SCHEMA IF NOT EXISTS core_plumbus;\n${requestIdempotencyDdl('core_plumbus')}`,
    );
    const lease = { held: 0, taken: 0 };
    const seen: Array<{ tenantId?: string; plane: string; spine: boolean; userId?: string }> = [];
    const store = createDatabaseIdempotencyStore({
      resolveDatabase: ({ principal, auth, plane, database: requestDb }) => {
        seen.push({
          tenantId: principal.tenantId,
          plane,
          spine: requestDb === spine,
          userId: auth?.userId,
        });
        if (!principal.tenantId) return undefined;
        lease.held += 1;
        lease.taken += 1;
        let released = false;
        return {
          database: tenant,
          plane: 'tenant',
          release: () => {
            if (released) throw new Error('released twice');
            released = true;
            lease.held -= 1;
          },
        };
      },
    });
    return { spine, tenant, lease, seen, store };
  }

  function tenantPost(instance: PlumbusServer, key: string, body: unknown, user = 'u1') {
    return instance.app.inject({
      method: 'POST',
      url: '/api/shop/place-order',
      headers: { authorization: `Bearer ${user}@tenant-a`, 'idempotency-key': key },
      payload: body as Record<string, unknown>,
    });
  }

  it("keeps a tenant's key and answer on the tenant's database, completes after commit, and replays", async () => {
    const { spine, tenant, lease, seen, store } = await planes();
    const state = probe();
    const app = server(spine, placeOrder(state), { idempotencyStore: store });

    const first = await tenantPost(app, 'k-t1', { orderRef: 'A' });
    expect(first.statusCode).toBe(200);
    // The business write committed on the request's database (the spine)…
    expect(await rows(spine, sql`SELECT id FROM orders`)).toEqual([{ id: 'A-1' }]);
    // …and the key and its stored answer are on the tenant's database only.
    expect(await rows(spine, sql`SELECT key_hash FROM request_idempotency`)).toEqual([]);
    const [record] = await rows<{ state: string; tenant_scope: string; response: unknown }>(
      tenant,
      sql`SELECT state, tenant_scope, response FROM core_plumbus.request_idempotency`,
    );
    expect(record).toMatchObject({
      state: 'completed',
      tenant_scope: 'tenant-a',
      response: { v: { orderId: 'A-1' } },
    });

    const replay = await tenantPost(app, 'k-t1', { orderRef: 'A' });
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(first.json());
    expect(state.runs).toEqual(['A-1']);
    const conflict = await tenantPost(app, 'k-t1', { orderRef: 'B' });
    expect(conflict.statusCode).toBe(422);

    // One resolution per request, every one released (the claim, the replay, the conflict).
    expect(lease).toEqual({ held: 0, taken: 3 });
    expect(seen[0]).toEqual({ tenantId: 'tenant-a', plane: 'spine', spine: true, userId: 'u1' });
  }, 30_000);

  it('releases the key on the tenant database when the capability fails, and gives the lease back', async () => {
    const { spine, tenant, lease, store } = await planes();
    const failing = {
      ...placeOrder(probe()),
      async handler() {
        throw new Error('boom');
      },
    } as unknown as CapabilityContract;
    const app = server(spine, failing, { idempotencyStore: store });
    const response = await tenantPost(app, 'k-fail', { orderRef: 'A' });
    expect(response.statusCode).toBe(500);
    expect(await rows(tenant, sql`SELECT key_hash FROM core_plumbus.request_idempotency`)).toEqual(
      [],
    );
    expect(lease).toEqual({ held: 0, taken: 1 });
  }, 30_000);

  it('an untenanted request (resolveDatabase returns undefined) keeps its key on the request database', async () => {
    const { spine, tenant, store } = await planes();
    const state = probe();
    const app = server(spine, placeOrder(state), { idempotencyStore: store });
    expect((await post(app, 'k-spine', { orderRef: 'S' })).statusCode).toBe(200);
    expect(await rows(spine, sql`SELECT state FROM request_idempotency`)).toEqual([
      { state: 'completed' },
    ]);
    expect(await rows(tenant, sql`SELECT key_hash FROM core_plumbus.request_idempotency`)).toEqual(
      [],
    );
  }, 30_000);

  it('keeps the key of a caller with no request database (a nested invoke) where resolveDatabase puts it', async () => {
    const { tenant, lease, seen, store } = await planes();
    const runs = { count: 0 };
    const capability = defineCapability({
      name: 'charge',
      domain: 'billing',
      kind: 'action',
      access: { roles: ['admin'] },
      idempotency: { mode: 'required' },
      input: z.object({ amount: z.number() }),
      output: z.object({ id: z.string() }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => {
        runs.count += 1;
        return { id: `ch_${runs.count}` };
      },
    });
    const tenantCtx = createTestContext({
      auth: { userId: 'u1', tenantId: 'tenant-a', roles: ['admin'] },
    });
    const first = await executeIdempotent(
      capability,
      tenantCtx,
      { amount: 1 },
      { key: 'k-nested', store },
    );
    expect(first).toMatchObject({ success: true, replayed: false, data: { id: 'ch_1' } });
    const again = await executeIdempotent(
      capability,
      tenantCtx,
      { amount: 1 },
      { key: 'k-nested', store },
    );
    expect(again).toMatchObject({ success: true, replayed: true, data: { id: 'ch_1' } });
    expect(runs.count).toBe(1);
    expect(await rows(tenant, sql`SELECT state FROM core_plumbus.request_idempotency`)).toEqual([
      { state: 'completed' },
    ]);
    // Asked without a request database; every resolution given back (the claim and the replay).
    expect(seen[0]).toMatchObject({ tenantId: 'tenant-a', spine: false, userId: 'u1' });
    expect(lease).toEqual({ held: 0, taken: 2 });

    // No tenant and no request database: nowhere to keep the key, so the claim is refused.
    const untenanted = createTestContext({
      auth: { userId: 'u2', tenantId: undefined, roles: ['admin'] },
    });
    await expect(
      executeIdempotent(capability, untenanted, { amount: 1 }, { key: 'k-none', store }),
    ).rejects.toMatchObject({ metadata: { reason: 'idempotency-database-missing' } });
    expect(runs.count).toBe(1);
  }, 30_000);

  it('a resolveDatabase that throws refuses the request without running the capability', async () => {
    const spine = await database('idem_refuse', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const store = createDatabaseIdempotencyStore({
      resolveDatabase: () => {
        throw new Error('no plane for this tenant');
      },
    });
    const app = server(spine, placeOrder(state), { idempotencyStore: store });
    const response = await post(app, 'k-x', { orderRef: 'A' });
    expect(response.statusCode).toBeGreaterThanOrEqual(500);
    expect(state.runs).toEqual([]);
  }, 30_000);

  it('heartbeats the lease while a slow request runs past leaseMs so a retry still sees 409', async () => {
    const db = await database('idem_hb', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const held = gate();
    state.holds.set('A-1', held);
    const entered = new Promise<void>((resolve) => state.entered.set('A-1', resolve));
    const app = server(db, placeOrder(state, false), {}, 450);

    const slow = post(app, 'k-hb', { orderRef: 'A' });
    await entered;
    // Wait longer than leaseMs (450 ms); heartbeat (150 ms) keeps the claim alive.
    await new Promise((resolve) => setTimeout(resolve, 750));
    const retry = await post(app, 'k-hb', { orderRef: 'A' });
    expect(retry.statusCode).toBe(409);

    held.open();
    const finished = await slow;
    expect(finished.statusCode).toBe(200);
    expect(state.runs).toEqual(['A-1']);
  }, 30_000);
});

describe("idempotency.commit: 'transactional' on the generated routes", () => {
  type Handler = CapabilityContract['handler'];

  function strictOrder(state: Probe, extra: Partial<CapabilityContract> = {}): CapabilityContract {
    const { api: _api, ...plain } = placeOrder(state);
    return {
      ...plain,
      idempotency: { mode: 'required', commit: 'transactional', ttl: 'never' },
      ...extra,
    } as unknown as CapabilityContract;
  }

  it('stores the answer with the writes, for good, and answers a retry from it', async () => {
    const db = await database('idem_strict', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const store = createDatabaseIdempotencyStore();
    // Whatever would run after the commit does not: the answer must be there already.
    const app = server(db, strictOrder(state), {
      idempotencyStore: {
        ...store,
        complete: async () => {
          throw new Error('process killed');
        },
      },
    });
    const first = await post(app, 'k', { orderRef: 'A' });
    expect(first.statusCode).toBe(200);
    expect(await rows(db, sql`SELECT state, expires_at::text FROM request_idempotency`)).toEqual([
      { state: 'completed', expires_at: 'infinity' },
    ]);
    expect((await post(app, 'k', { orderRef: 'A' })).json()).toEqual(first.json());
    expect((await post(app, 'k', { orderRef: 'B' })).statusCode).toBe(409);
    expect(state.runs).toEqual(['A-1']);
    expect(await sweepExpiredIdempotencyRecords(db)).toBe(0);
  }, 30_000);

  it('requires the key, and stores nothing without one', async () => {
    const db = await database('idem_strict_key', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const app = server(db, strictOrder(state));
    const response = await app.app.inject({
      method: 'POST',
      url: '/api/shop/place-order',
      headers: { authorization: 'Bearer u1' },
      payload: { orderRef: 'A' },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.metadata.reason).toBe('idempotency-key-required');
    expect(state.runs).toEqual([]);
  }, 30_000);

  it('stores the answer of a handler that never opened its transaction', async () => {
    const db = await database('idem_strict_lazy', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    const handler = (async () => {
      state.runs.push('read-only');
      return { orderId: 'none' };
    }) as unknown as Handler;
    const app = server(db, strictOrder(state, { handler }));
    expect((await post(app, 'k', { orderRef: 'A' })).statusCode).toBe(200);
    expect((await post(app, 'k', { orderRef: 'A' })).json()).toEqual({ data: { orderId: 'none' } });
    expect(state.runs).toEqual(['read-only']);
  }, 30_000);

  it('asks the capability again before it returns a stored answer', async () => {
    const db = await database('idem_strict_auth', BUSINESS_DDL + requestIdempotencyDdl());
    const state = probe();
    let allowed = true;
    const authorize = (async (ctx: { errors: { forbidden(message: string): Error } }) => {
      if (!allowed) throw ctx.errors.forbidden('Not any more');
    }) as unknown as CapabilityContract['authorize'];
    const app = server(db, strictOrder(state, { authorize }));
    expect((await post(app, 'k', { orderRef: 'A' })).statusCode).toBe(200);
    allowed = false;
    const refused = await post(app, 'k', { orderRef: 'A' });
    expect(refused.statusCode).toBe(403);
    expect(refused.body).not.toContain('A-1');
  }, 30_000);

  it('commits nothing when the key is kept on another database', async () => {
    const db = await database('idem_strict_here', BUSINESS_DDL + requestIdempotencyDdl());
    const other = await database('idem_strict_there', requestIdempotencyDdl());
    const state = probe();
    const app = server(db, strictOrder(state), {
      idempotencyStore: createDatabaseIdempotencyStore({
        resolveDatabase: () => ({ database: other, plane: 'spine' }),
      }),
    });
    expect((await post(app, 'k', { orderRef: 'A' })).statusCode).toBe(500);
    expect(await rows(db, sql`SELECT id FROM orders`)).toEqual([]);
    expect(await rows(other, sql`SELECT key_hash FROM request_idempotency`)).toEqual([]);
  }, 30_000);

  it('does not start with an in-memory store', () => {
    const state = probe();
    expect(() =>
      server({} as PostgresJsDatabase, strictOrder(state), { idempotencyStore: undefined }),
    ).toThrow(/shop\.placeOrder/);
  });
});
