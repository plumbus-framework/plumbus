import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import Fastify from 'fastify';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAuthRuntime } from '../../runtime/create-runtime.js';
import { startFakeOidcProvider } from '../../testing/fake-oidc-provider.js';
import {
  checkAuthSchemaCompatibility,
  createPostgresLoginTransactionStore,
  createPostgresSessionStore,
} from '../postgres/index.js';
import { describeLoginTransactionStoreContract, describeSessionStoreContract } from './contract.js';

const pgEnabled = process.env.PLUMBUS_PG_TEST === '1';
const databaseUrl = process.env.PLUMBUS_TEST_DATABASE_URL;
const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '../../../migrations');
const migration = (name: string) => readFileSync(join(migrationsDir, name), 'utf8');
const MIGRATION_0001 = '0001_auth_init.sql';
const MIGRATION_0002 = '0002_auth_login_transaction_client_bucket.sql';
const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const dialect = new PgDialect();

type ExecuteHook = (query: string, run: () => Promise<unknown>) => Promise<unknown> | unknown;

/**
 * Wraps a drizzle database (and the transactions it opens) so `execute` goes through
 * `hook` — to reshape results like other drivers do, or to fail selected statements.
 */
function withExecuteHook<T extends object>(target: T, hook: ExecuteHook): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver) as unknown;
      if (typeof value !== 'function') return value;
      if (prop === 'execute') {
        return (query: SQL) =>
          hook(dialect.sqlToQuery(query).sql, () => value.call(obj, query) as Promise<unknown>);
      }
      if (prop === 'transaction') {
        return (fn: (tx: unknown) => Promise<unknown>, config?: unknown) =>
          value.call(obj, (tx: object) => fn(withExecuteHook(tx, hook)), config);
      }
      return value.bind(obj);
    },
  });
}

/** node-postgres style: `execute` resolves to `{ rows }` instead of the rows array. */
const rowsObjectShape: ExecuteHook = async (_query, run) => ({
  rows: Array.from((await run()) as unknown[]),
});

function sessionRecord(app: string, user: string, i: number, prefix = 'r') {
  const base = Date.parse('2026-01-01T00:00:00.000Z');
  return {
    applicationId: app,
    sessionRef: `${prefix}-ref-${i}`,
    sessionIdHash: `${prefix}-hash-${i}`,
    userLookup: user,
    principalEnvelope: 'env',
    csrfHash: `csrf-${i}`,
    schemaVersion: 1,
    createdAt: new Date(base + i),
    expiresAt: new Date(base + 86_400_000),
  };
}

describe.runIf(pgEnabled && Boolean(databaseUrl))('postgres auth stores', () => {
  const sql = postgres(databaseUrl ?? '', { max: 10 });
  const db = drizzle(sql);
  let sessionStore: ReturnType<typeof createPostgresSessionStore>;
  let transactionStore: ReturnType<typeof createPostgresLoginTransactionStore>;

  beforeAll(async () => {
    await sql.unsafe(migration(MIGRATION_0001));
    await sql.unsafe(migration(MIGRATION_0002));
    sessionStore = createPostgresSessionStore(db);
    transactionStore = createPostgresLoginTransactionStore(db);
  });

  beforeEach(async () => {
    await sql`TRUNCATE auth_sessions, auth_login_transactions`;
  });

  afterAll(async () => {
    await sql`TRUNCATE auth_sessions, auth_login_transactions`;
    await sql.end({ timeout: 5 });
  });

  describeSessionStoreContract('postgres', () => sessionStore);
  describeLoginTransactionStoreContract('postgres', () => transactionStore);

  it('checkAuthSchemaCompatibility passes on migrated schema', async () => {
    await expect(checkAuthSchemaCompatibility(db)).resolves.toBeUndefined();
  });

  it('checkAuthSchemaCompatibility fails when a column is dropped', async () => {
    await sql`ALTER TABLE auth_sessions DROP COLUMN IF EXISTS csrf_hash`;
    try {
      await expect(checkAuthSchemaCompatibility(db)).rejects.toThrow(/csrf_hash/);
    } finally {
      await sql`ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS csrf_hash text NOT NULL DEFAULT ''`;
    }
  });

  it('checkAuthSchemaCompatibility only warns (recommends migration 0002) when client_bucket is missing', async () => {
    await sql`ALTER TABLE auth_login_transactions DROP COLUMN IF EXISTS client_bucket`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(checkAuthSchemaCompatibility(db)).resolves.toBeUndefined();
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringMatching(
          /auth_login_transactions\.client_bucket missing; apply @plumbus\/auth migrations\/0002_auth_login_transaction_client_bucket\.sql.*Recommended, not required/,
        ),
      ]);
    } finally {
      warn.mockRestore();
      await sql.unsafe(migration(MIGRATION_0002));
    }
    await expect(checkAuthSchemaCompatibility(db)).resolves.toBeUndefined();
  });

  it('checkAuthSchemaCompatibility reads node-postgres style { rows } results', async () => {
    const rowsDb = withExecuteHook(db, rowsObjectShape);
    await expect(checkAuthSchemaCompatibility(rowsDb)).resolves.toBeUndefined();
    await sql`ALTER TABLE auth_sessions DROP COLUMN IF EXISTS csrf_hash`;
    try {
      await expect(checkAuthSchemaCompatibility(rowsDb)).rejects.toThrow(/csrf_hash/);
    } finally {
      await sql`ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS csrf_hash text NOT NULL DEFAULT ''`;
    }
  });

  describe('maxOutstandingTransactions', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const pending = (id: string, ms: number, clientBucket?: string | null) => ({
      applicationId: 'app-cap',
      stateHash: `state-${id}`,
      browserBindingHash: `bind-${id}`,
      providerId: 'oidc',
      payloadEnvelope: 'env',
      ...(clientBucket === undefined ? {} : { clientBucket }),
      schemaVersion: 1,
      createdAt: new Date(base + ms),
      expiresAt: new Date(base + 600_000),
    });
    const consume = (store: ReturnType<typeof createPostgresLoginTransactionStore>, id: string) =>
      store.consume({
        applicationId: 'app-cap',
        stateHash: `state-${id}`,
        browserBindingHash: `bind-${id}`,
        providerId: 'oidc',
        now: new Date(base + 1_000),
      });
    const rowCount = async () =>
      Number((await sql`select count(*)::int as n from auth_login_transactions`)[0]?.n);

    it("a flood from one client bucket evicts its own rows, never a legitimate user's pending login", async () => {
      const store = createPostgresLoginTransactionStore(db, { maxOutstandingTransactions: 20 });
      await store.create(pending('alice', 0, 'bucket-alice'));
      await store.create(pending('legacy', 1)); // pre-migration style row: no bucket
      for (let i = 0; i < 120; i++) {
        await store.create(pending(`flood-${i}`, 10 + i, 'bucket-bad'));
      }
      expect(await rowCount()).toBe(20);
      expect(await consume(store, 'alice')).toMatchObject({ clientBucket: 'bucket-alice' });
      const legacy = await consume(store, 'legacy');
      expect(legacy).not.toBeNull();
      expect(legacy).not.toHaveProperty('clientBucket');
      expect(await consume(store, 'flood-0')).toBeNull();
      expect(await consume(store, 'flood-119')).not.toBeNull();
    });

    it('evicts the oldest row when every bucket holds one, and sweeps expired rows first', async () => {
      const store = createPostgresLoginTransactionStore(db, { maxOutstandingTransactions: 3 });
      await store.create({ ...pending('expired', 0, 'b-x'), expiresAt: new Date(base + 5) });
      await store.create(pending('one', 1, 'b-1'));
      await store.create(pending('two', 2, null));
      await store.create(pending('three', 10, 'b-3')); // the expired row makes room
      expect(await consume(store, 'one')).not.toBeNull();
      await store.create(pending('one-again', 11, 'b-1'));
      await store.create(pending('four', 12, 'b-4')); // all singletons: oldest ('two') goes
      expect(await rowCount()).toBe(3);
      expect(await consume(store, 'two')).toBeNull();
      for (const id of ['three', 'one-again', 'four']) {
        expect(await consume(store, id)).not.toBeNull();
      }
    });

    it('makes room for the new login even when the table already exceeds the cap', async () => {
      const uncapped = createPostgresLoginTransactionStore(db, {
        maxOutstandingTransactions: false,
      });
      await uncapped.create(pending('alice', 0, 'alice'));
      for (let i = 1; i <= 4; i++) await uncapped.create(pending(String(i), i, 'other'));
      const store = createPostgresLoginTransactionStore(db, { maxOutstandingTransactions: 3 });
      await store.create(pending('new', 5, 'new'));
      expect(await rowCount()).toBe(3);
      for (const id of ['alice', '4', 'new']) expect(await consume(store, id)).not.toBeNull();
    });

    it('false disables the cap; invalid caps are rejected', async () => {
      const store = createPostgresLoginTransactionStore(db, { maxOutstandingTransactions: false });
      for (let i = 0; i < 30; i++) await store.create(pending(`n-${i}`, i, 'bucket'));
      expect(await rowCount()).toBe(30);
      for (const bad of [0, -1, 1.5]) {
        expect(() =>
          createPostgresLoginTransactionStore(db, { maxOutstandingTransactions: bad }),
        ).toThrow(/maxOutstandingTransactions/);
      }
    });

    it('large cap (> 256) exercises catalog estimate path, exact verification, and multi-bucket fair eviction on live PG', async () => {
      const cap = 300;
      // Bulk-seed 1 legitimate row + 302 rows across two balanced attacker buckets before creating the store
      // so the store has no pre-existing headroom cache and exercises estimateRowCount -> countUpTo -> evictFair.
      await sql`
        insert into auth_login_transactions (
          application_id, state_hash, browser_binding_hash, provider_id,
          payload_envelope, schema_version, created_at, expires_at, client_bucket
        )
        values (
          'app-cap', 'state-alice', 'bind-alice', 'oidc', 'env', 1,
          ${new Date(base).toISOString()}::timestamptz,
          ${new Date(base + 600_000).toISOString()}::timestamptz,
          'bucket-alice'
        )
      `;
      await sql`
        insert into auth_login_transactions (
          application_id, state_hash, browser_binding_hash, provider_id,
          payload_envelope, schema_version, created_at, expires_at, client_bucket
        )
        select
          'app-cap',
          'state-bulk-' || g,
          'bind-bulk-' || g,
          'oidc',
          'env',
          1,
          ${new Date(base + 10).toISOString()}::timestamptz + (g * interval '1 millisecond'),
          ${new Date(base + 600_000).toISOString()}::timestamptz,
          case when g % 2 = 0 then 'bucket-bad-a' else 'bucket-bad-b' end
        from generate_series(1, 302) as g
      `;
      await sql`ANALYZE auth_login_transactions`;

      const store = createPostgresLoginTransactionStore(db, { maxOutstandingTransactions: cap });
      // Table has 303 rows (3 over cap): 1 create evicts 4 rows (2 from bad-a, 2 from bad-b) and inserts 1 -> 300 rows.
      await store.create(pending('bob', 5_000, 'bucket-bob'));
      expect(await rowCount()).toBe(cap);
      expect(await consume(store, 'alice')).not.toBeNull();
      expect(await consume(store, 'bob')).not.toBeNull();
      const [{ badA } = { badA: 0 }] =
        await sql`select count(*)::int as "badA" from auth_login_transactions where client_bucket = 'bucket-bad-a'`;
      const [{ badB } = { badB: 0 }] =
        await sql`select count(*)::int as "badB" from auth_login_transactions where client_bucket = 'bucket-bad-b'`;
      expect(badA).toBe(149);
      expect(badB).toBe(149);
    });

    it('concurrent creates starting at 363 rows (cap 300) never double-evict excess live rows on live PG', async () => {
      const cap = 300;
      await sql`
        insert into auth_login_transactions (
          application_id, state_hash, browser_binding_hash, provider_id,
          payload_envelope, schema_version, created_at, expires_at, client_bucket
        )
        select
          'app-cap',
          'state-conc-' || g,
          'bind-conc-' || g,
          'oidc',
          'env',
          1,
          ${new Date(base + 10).toISOString()}::timestamptz + (g * interval '1 millisecond'),
          ${new Date(base + 600_000).toISOString()}::timestamptz,
          'bucket-heavy'
        from generate_series(1, 363) as g
      `;
      await sql`ANALYZE auth_login_transactions`;

      const store1 = createPostgresLoginTransactionStore(db, { maxOutstandingTransactions: cap });
      const store2 = createPostgresLoginTransactionStore(db, { maxOutstandingTransactions: cap });
      await Promise.all([
        store1.create(pending('conc-new-1', 10_000, 'bucket-legit-1')),
        store2.create(pending('conc-new-2', 10_001, 'bucket-legit-2')),
      ]);

      const remaining = await rowCount();
      expect(remaining).toBeGreaterThanOrEqual(299);
      expect(remaining).toBeLessThanOrEqual(301);
    });

    /** Bulk-insert `count` rows of one client bucket, `created_at` 1 ms apart. */
    const seedRows = (prefix: string, count: number, expiresAtMs: number) => sql`
      insert into auth_login_transactions (
        application_id, state_hash, browser_binding_hash, provider_id,
        payload_envelope, schema_version, created_at, expires_at, client_bucket
      )
      select
        'app-cap', ${prefix}::text || g, ${prefix}::text || g, 'oidc', 'env', 1,
        ${new Date(base).toISOString()}::timestamptz + (g * interval '1 millisecond'),
        ${new Date(base + expiresAtMs).toISOString()}::timestamptz,
        'bucket-flood'
      from generate_series(1, ${count}::int) as g
    `;

    it('holds a 100,000-row cap flat under a sustained flood', async () => {
      const cap = 100_000;
      await seedRows('seed-', cap, 3_600_000);
      await sql`ANALYZE auth_login_transactions`;
      const floodSql = postgres(databaseUrl ?? '', { max: 40 });
      try {
        const floodDb = drizzle(floodSql);
        const stores = Array.from({ length: 4 }, () =>
          createPostgresLoginTransactionStore(floodDb, { maxOutstandingTransactions: cap }),
        );
        const deadline = Date.now() + 8_000;
        let created = 0;
        let flooding = true;
        const workers = Array.from({ length: 160 }, async (_, w) => {
          while (Date.now() < deadline) {
            const id = created++;
            await stores[w % stores.length]?.create({
              ...pending(`sustained-${id}`, 200_000 + id, 'bucket-flood'),
              expiresAt: new Date(base + 3_600_000),
            });
          }
        });
        let peak = 0;
        const sampler = (async () => {
          while (flooding) {
            peak = Math.max(peak, await rowCount());
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        })();
        await Promise.all(workers);
        flooding = false;
        await sampler;

        // Enough creates that inserts outrunning evictions would show up as growth.
        expect(created).toBeGreaterThan(1_000);
        // Soft cap: at most one eviction batch of overshoot at any moment, however long it runs.
        expect(peak).toBeLessThanOrEqual(cap + 1_000);
        await stores[0]?.create({
          ...pending('sustained-last', 900_000, 'bucket-flood'),
          expiresAt: new Date(base + 3_600_000),
        });
        expect(await rowCount()).toBe(cap);
      } finally {
        await floodSql.end({ timeout: 5 });
      }
    }, 60_000);

    it('expired-row deletes never wait for rows another transaction is deleting', async () => {
      await seedRows('exp-', 1_200, 5_000);
      const store = createPostgresLoginTransactionStore(db, { maxOutstandingTransactions: 300 });
      const now = new Date(base + 10_000);
      await sql.begin(async (tx) => {
        await tx`
          delete from auth_login_transactions
           where id in (select id from auth_login_transactions order by expires_at, id limit 100)`;
        // Uncommitted: without SKIP LOCKED both statements would block until this commits.
        await tx`set local idle_in_transaction_session_timeout = '10s'`;
        await expect(store.deleteExpired(now)).resolves.toBe(1_100);
        await store.create(pending('while-locked', 10_000, 'bucket-legit'));
      });
      expect(await rowCount()).toBe(1);
    });

    it('concurrent creates and sweeps over a backlog of expired rows never deadlock', async () => {
      const cap = 300;
      for (let round = 0; round < 3; round++) {
        await sql`TRUNCATE auth_login_transactions`;
        await seedRows(`exp-${round}-`, 30_000, 5_000);
        const stores = Array.from({ length: 8 }, () =>
          createPostgresLoginTransactionStore(db, { maxOutstandingTransactions: cap }),
        );
        const results = await Promise.allSettled([
          ...Array.from({ length: 80 }, (_, i) =>
            stores[i % stores.length]?.create(pending(`r${round}-${i}`, 10_000 + i, `b-${i}`)),
          ),
          ...stores.map((store) => store.deleteExpired(new Date(base + 10_000))),
        ]);
        expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
        // Every expired row is gone and every live login survived.
        expect(await rowCount()).toBe(80);
      }
    }, 60_000);

    it('a role without UPDATE keeps deleting expired rows (no row locks, one warning)', async () => {
      const role = `auth_least_${process.pid}`;
      await sql.unsafe(`create role ${role}; grant ${role} to current_user;
        grant select, insert, delete on auth_login_transactions to ${role}`);
      const roleSql = postgres(databaseUrl ?? '', { max: 2, connection: { role } });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await seedRows('exp-', 1_200, 5_000);
        const store = createPostgresLoginTransactionStore(drizzle(roleSql), {
          maxOutstandingTransactions: 300,
        });
        await store.create(pending('least', 10_000, 'bucket-legit'));
        expect(await rowCount()).toBe(1);
        await expect(store.deleteExpired(new Date(base + 10_000))).resolves.toBe(0);
        expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
          expect.stringMatching(/FOR UPDATE SKIP LOCKED \(SQLSTATE 42501\)/),
        ]);

        // Inside caller transactions (fresh store instances so 42501 triggers inside tx):
        // both expiry sweep and overflow eviction must fall back via nested savepoint and commit.
        const roleDb = drizzle(roleSql);
        await sql`TRUNCATE auth_login_transactions`;
        await seedRows('tx-exp-', 50, 5_000);
        await roleDb.transaction(async (tx) => {
          const txStore = createPostgresLoginTransactionStore(tx as unknown as typeof roleDb);
          await expect(txStore.deleteExpired(new Date(base + 10_000))).resolves.toBe(50);
          await txStore.create(pending('after-tx-sweep', 20_000, 'bucket-legit'));
        });
        expect(await rowCount()).toBe(1);

        // Overflow eviction hitting 42501 directly inside a caller transaction:
        // grant UPDATE initially so drainExpiredBatches succeeds with SKIP LOCKED, then
        // revoke UPDATE immediately before the locking overflow_budget statement executes.
        await sql`TRUNCATE auth_login_transactions`;
        await seedRows('tx-live-', 40, 600_000);
        await sql.unsafe(`grant update on table auth_login_transactions to ${role}`);
        const overflowQueries: string[] = [];
        let revokedForOverflow = false;
        await roleDb.transaction(async (tx) => {
          const hookedTx = withExecuteHook(tx, async (queryText, run) => {
            const lower = queryText.toLowerCase();
            if (lower.includes('with overflow_budget as')) {
              overflowQueries.push(lower);
              if (!revokedForOverflow && lower.includes('for update skip locked')) {
                revokedForOverflow = true;
                await sql.unsafe(`revoke update on table auth_login_transactions from ${role}`);
              }
            }
            return run();
          });
          const txStore = createPostgresLoginTransactionStore(
            hookedTx as unknown as typeof roleDb,
            {
              maxOutstandingTransactions: 40,
            },
          );
          await txStore.create(pending('after-tx-overflow', 20_000, 'bucket-new'));
        });
        expect(overflowQueries).toHaveLength(2);
        expect(overflowQueries[0]).toContain('for update skip locked');
        expect(overflowQueries[1]).not.toContain('for update skip locked');
        expect(await rowCount()).toBe(40);
      } finally {
        warn.mockRestore();
        await roleSql.end({ timeout: 5 });
        await sql.unsafe(`drop owned by ${role}; drop role ${role}`);
      }
    });

    it('unreadable counts never grant headroom', async () => {
      const cap = 300;
      await seedRows('seed-', cap, 600_000);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const opaque: ExecuteHook = async (_query, run) => {
          await run();
          return { command: 'SELECT' };
        };
        const store = createPostgresLoginTransactionStore(withExecuteHook(db, opaque), {
          maxOutstandingTransactions: cap,
        });
        for (let i = 0; i < 40; i++) {
          await store.create(pending(`opaque-${i}`, 10_000 + i, 'bucket-flood'));
        }
        expect(await rowCount()).toBe(cap);
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('consume is single-winner under parallel contention', async () => {
    await transactionStore.create({
      applicationId: 'app-1',
      stateHash: 'race-state',
      browserBindingHash: 'race-bind',
      providerId: 'cognito',
      payloadEnvelope: 'env',
      schemaVersion: 1,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      expiresAt: new Date('2026-01-01T01:00:00.000Z'),
    });
    const query = {
      applicationId: 'app-1',
      stateHash: 'race-state',
      browserBindingHash: 'race-bind',
      providerId: 'cognito',
      now: new Date('2026-01-01T00:30:00.000Z'),
    };
    const results = await Promise.all(
      Array.from({ length: 10 }, () => transactionStore.consume(query)),
    );
    const winners = results.filter((row) => row !== null);
    expect(winners).toHaveLength(1);
  });

  it('createWithSessionCap never exceeds maxSessionsPerUser under parallel creates on many connections', async () => {
    const keep = 3;
    const parallel = 24;
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    for (let round = 0; round < 5; round++) {
      await sql`TRUNCATE auth_sessions`;
      const results = await Promise.all(
        Array.from({ length: parallel }, (_, i) =>
          sessionStore.createWithSessionCap?.(
            {
              applicationId: 'app-race',
              sessionRef: `ref-${round}-${i}`,
              sessionIdHash: `hash-${round}-${i}`,
              userLookup: 'user-race',
              principalEnvelope: 'env',
              csrfHash: `csrf-${i}`,
              schemaVersion: 1,
              createdAt: new Date(base + i),
              expiresAt: new Date(base + 86_400_000),
            },
            keep,
          ),
        ),
      );
      const count = await sessionStore.countForUser({
        applicationId: 'app-race',
        userLookup: 'user-race',
      });
      expect(count).toBeLessThanOrEqual(keep);
      expect(count).toBe(keep);
      const evicted = results.reduce<number>((sum, n) => sum + (n ?? 0), 0);
      expect(evicted).toBe(parallel - keep);
    }
  });

  it('createWithSessionCap holds the cap when the database default isolation is REPEATABLE READ', async () => {
    // Every connection of this pool starts transactions as REPEATABLE READ by default.
    const rrSql = postgres(databaseUrl ?? '', {
      max: 10,
      connection: { default_transaction_isolation: 'repeatable read' },
    });
    try {
      const rrDb = drizzle(rrSql);
      const [{ iso } = { iso: '' }] =
        await rrSql`select current_setting('default_transaction_isolation') as iso`;
      expect(iso).toBe('repeatable read');
      const rrStore = createPostgresSessionStore(rrDb);
      const keep = 3;
      const parallel = 24;
      const base = Date.parse('2026-01-01T00:00:00.000Z');
      for (let round = 0; round < 5; round++) {
        await sql`TRUNCATE auth_sessions`;
        await Promise.all(
          Array.from({ length: parallel }, (_, i) =>
            rrStore.createWithSessionCap?.(
              {
                applicationId: 'app-rr',
                sessionRef: `rr-${round}-${i}`,
                sessionIdHash: `rr-hash-${round}-${i}`,
                userLookup: 'user-rr',
                principalEnvelope: 'env',
                csrfHash: `csrf-${i}`,
                schemaVersion: 1,
                createdAt: new Date(base + i),
                expiresAt: new Date(base + 86_400_000),
              },
              keep,
            ),
          ),
        );
        const count = await rrStore.countForUser({
          applicationId: 'app-rr',
          userLookup: 'user-rr',
        });
        expect(count).toBe(keep);
      }
    } finally {
      await rrSql.end({ timeout: 5 });
    }
  });

  it('inside a caller REPEATABLE READ transaction session-cap writes proceed (as in 0.3.2) and warn once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await db.transaction(
        async (tx) => {
          const nested = createPostgresSessionStore(tx as unknown as typeof db);
          await nested.createWithSessionCap?.(sessionRecord('app-nested', 'user-nested', 1), 2);
          await nested.createWithSessionCap?.(sessionRecord('app-nested', 'user-nested', 2), 2);
          await nested.createWithSessionCap?.(sessionRecord('app-nested', 'user-nested', 3), 2);
        },
        { isolationLevel: 'repeatable read' },
      );
      // Sequential writes still respect the cap; only concurrent ones could exceed it.
      expect(
        await sessionStore.countForUser({ applicationId: 'app-nested', userLookup: 'user-nested' }),
      ).toBe(2);
      const messages = warn.mock.calls.map((call) => String(call[0]));
      expect(messages).toEqual([
        expect.stringMatching(/caller transaction running at REPEATABLE READ/),
      ]);
    } finally {
      warn.mockRestore();
    }

    // Inside a READ COMMITTED caller transaction the lock is taken and nothing is logged.
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await db.transaction(
        async (tx) => {
          const nested = createPostgresSessionStore(tx as unknown as typeof db);
          await nested.createWithSessionCap?.(sessionRecord('app-nested-rc', 'user-nested', 1), 2);
        },
        { isolationLevel: 'read committed' },
      );
      expect(quiet).not.toHaveBeenCalled();
    } finally {
      quiet.mockRestore();
    }
    expect(
      await sessionStore.countForUser({
        applicationId: 'app-nested-rc',
        userLookup: 'user-nested',
      }),
    ).toBe(1);
  });

  describe('driver result shapes and databases without advisory locks', () => {
    async function raceCreates(store: ReturnType<typeof createPostgresSessionStore>, app: string) {
      const evictions = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          store.createWithSessionCap?.(sessionRecord(app, 'user-shape', i, app), 3),
        ),
      );
      return {
        kept: await sessionStore.countForUser({ applicationId: app, userLookup: 'user-shape' }),
        evicted: evictions.reduce<number>((sum, n) => sum + (n ?? 0), 0),
      };
    }

    it('node-postgres style { rows } results: the cap holds under parallel creates', async () => {
      const store = createPostgresSessionStore(withExecuteHook(db, rowsObjectShape));
      for (let round = 0; round < 3; round++) {
        await sql`TRUNCATE auth_sessions`;
        expect(await raceCreates(store, `app-rows-${round}`)).toEqual({ kept: 3, evicted: 13 });
      }
    });

    it('an unreadable isolation level is not an error: retries in explicit READ COMMITTED and holds the cap even on REPEATABLE READ default', async () => {
      const opaque: ExecuteHook = async (_query, run) => {
        await run();
        return { command: 'SELECT' };
      };
      const store = createPostgresSessionStore(withExecuteHook(db, opaque));
      for (let round = 0; round < 3; round++) {
        await sql`TRUNCATE auth_sessions`;
        expect(await raceCreates(store, `app-opaque-${round}`)).toEqual({ kept: 3, evicted: 13 });
      }

      const rrSql = postgres(databaseUrl ?? '', {
        max: 10,
        connection: { default_transaction_isolation: 'repeatable read' },
      });
      try {
        const rrStore = createPostgresSessionStore(withExecuteHook(drizzle(rrSql), opaque));
        for (let round = 0; round < 3; round++) {
          await sql`TRUNCATE auth_sessions`;
          expect(await raceCreates(rrStore, `app-opaque-rr-${round}`)).toEqual({
            kept: 3,
            evicted: 13,
          });
        }
      } finally {
        await rrSql.end({ timeout: 5 });
      }
    });

    it('a database without advisory locks: logins keep working, one warning, no further lock attempts', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      let lockAttempts = 0;
      const noLocks: ExecuteHook = (query, run) => {
        if (query.includes('pg_advisory_xact_lock')) {
          lockAttempts += 1;
          throw new Error('function pg_advisory_xact_lock does not exist', {
            cause: { code: '42883' },
          });
        }
        return run();
      };
      try {
        const store = createPostgresSessionStore(withExecuteHook(db, noLocks));
        for (let i = 0; i < 5; i++) {
          await expect(
            store.createWithSessionCap?.(sessionRecord('app-nolock', 'u', i), 2),
          ).resolves.toBeTypeOf('number');
        }
        await expect(
          store.evictOldestForUser({ applicationId: 'app-nolock', userLookup: 'u', keep: 1 }),
        ).resolves.toBe(1);
        expect(lockAttempts).toBe(1);
        expect(
          await sessionStore.countForUser({ applicationId: 'app-nolock', userLookup: 'u' }),
        ).toBe(1);
        const messages = warn.mock.calls.map((call) => String(call[0]));
        expect(messages).toEqual([expect.stringMatching(/SQLSTATE 42883/)]);
      } finally {
        warn.mockRestore();
      }
    });

    it('a transient failure before the work runs falls back for that call only', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      let lockAttempts = 0;
      const flaky: ExecuteHook = (query, run) => {
        if (query.includes('pg_advisory_xact_lock')) {
          lockAttempts += 1;
          if (lockAttempts === 1) throw Object.assign(new Error('blip'), { code: '57014' });
        }
        return run();
      };
      try {
        const store = createPostgresSessionStore(withExecuteHook(db, flaky));
        await store.createWithSessionCap?.(sessionRecord('app-flaky', 'u', 1), 2);
        await store.createWithSessionCap?.(sessionRecord('app-flaky', 'u', 2), 2);
        expect(lockAttempts).toBe(2);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('errors from the work itself are not retried', async () => {
      await sessionStore.create(sessionRecord('app-dup', 'u', 1));
      const store = createPostgresSessionStore(db);
      await expect(
        store.createWithSessionCap?.(sessionRecord('app-dup', 'u', 1), 2),
      ).rejects.toThrow();
      expect(await sessionStore.countForUser({ applicationId: 'app-dup', userLookup: 'u' })).toBe(
        1,
      );
    });
  });

  it('the per-user session lock does not serialize or evict other users and applications', async () => {
    const keep = 2;
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        sessionStore.createWithSessionCap?.(
          {
            applicationId: i % 2 === 0 ? 'app-a' : 'app-b',
            sessionRef: `ref-${i}`,
            sessionIdHash: `hash-${i}`,
            userLookup: `user-${i % 3}`,
            principalEnvelope: 'env',
            csrfHash: `csrf-${i}`,
            schemaVersion: 1,
            createdAt: new Date(base + i),
            expiresAt: new Date(base + 86_400_000),
          },
          keep,
        ),
      ),
    );
    for (const applicationId of ['app-a', 'app-b']) {
      for (const userLookup of ['user-0', 'user-1', 'user-2']) {
        const count = await sessionStore.countForUser({ applicationId, userLookup });
        expect(count).toBe(2);
      }
    }
  });
});

describe.runIf(pgEnabled && Boolean(databaseUrl))(
  'postgres auth stores on a database with only migration 0001 (upgrade without migrating)',
  () => {
    const schema = `auth_unmigrated_${process.pid}`;
    const admin = postgres(databaseUrl ?? '', { max: 1 });
    // Every connection resolves the unqualified auth tables in a schema that has only 0001.
    const sql = postgres(databaseUrl ?? '', { max: 10, connection: { search_path: schema } });
    const queries: string[] = [];
    const db = drizzle(sql, { logger: { logQuery: (query) => queries.push(query) } });
    let fake: Awaited<ReturnType<typeof startFakeOidcProvider>>;

    beforeAll(async () => {
      await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
      await sql.unsafe(migration(MIGRATION_0001));
      fake = await startFakeOidcProvider();
    });

    beforeEach(async () => {
      await sql`TRUNCATE auth_sessions, auth_login_transactions`;
      queries.length = 0;
    });

    afterAll(async () => {
      await fake.close();
      await sql.end({ timeout: 5 });
      await admin.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end({ timeout: 5 });
    });

    const columnExists = async () =>
      (
        await sql`select count(*)::int as n from information_schema.columns
                   where table_schema = ${schema} and table_name = 'auth_login_transactions'
                     and column_name = 'client_bucket'`
      )[0]?.n === 1;

    it('a full login → session → logout works, never naming client_bucket, with one warning', async () => {
      expect(await columnExists()).toBe(false);
      const warnings: string[] = [];
      const warn = vi
        .spyOn(console, 'warn')
        .mockImplementation((message: unknown) => warnings.push(String(message)));
      const app = Fastify();
      const runtime = createAuthRuntime({
        applicationId: 'app-unmigrated',
        externalBaseUrl: 'http://127.0.0.1:3000',
        applicationBaseUrl: 'http://127.0.0.1:5173',
        defaultReturnPath: '/',
        errorPath: '/login/error',
        environment: 'development',
        session: { ttl: '1h' },
        providers: {
          test: {
            type: 'oidc',
            issuer: fake.issuer,
            clientId: 'test-client',
            clientSecret: 'test-secret',
            scopes: ['openid'],
          },
        },
        sessionStore: createPostgresSessionStore(db),
        transactionStore: createPostgresLoginTransactionStore(db),
        storageProtection: { activeKey: { id: 'k1', value: TEST_KEY } },
        resolveIdentity: async () => ({ status: 'admitted', userId: 'user-1' }),
        resolveAuthorization: async () => ({ status: 'authorized', roles: [], scopes: [] }),
        deployment: { assumeSameSite: true },
      });
      try {
        await runtime.initialize();
        runtime.registerRoutes(app);
        await app.ready();
        for (let attempt = 0; attempt < 3; attempt++) {
          const start = await app.inject({ method: 'GET', url: '/auth/login/test?returnTo=/' });
          expect(start.statusCode).toBe(302);
          const binding = String(start.headers['set-cookie'] ?? '').split(';')[0] ?? '';
          const providerRes = await fetch(start.headers.location ?? '', { redirect: 'manual' });
          const callback = new URL(providerRes.headers.get('location') ?? '');
          const callbackRes = await app.inject({
            method: 'GET',
            url: `${callback.pathname}${callback.search}`,
            headers: { cookie: binding },
          });
          expect(callbackRes.statusCode).toBe(303);
          expect(callbackRes.headers.location).toBe('http://127.0.0.1:5173/');
          const sessionCookie = String(callbackRes.headers['set-cookie'] ?? '').split(';')[0] ?? '';
          const session = (
            await app.inject({
              method: 'GET',
              url: '/auth/session',
              headers: { cookie: sessionCookie },
            })
          ).json();
          expect(session.authenticated).toBe(true);
          const logout = await app.inject({
            method: 'POST',
            url: '/auth/logout',
            headers: {
              cookie: sessionCookie,
              origin: 'http://127.0.0.1:5173',
              'x-csrf-token': session.csrfToken,
            },
          });
          expect(logout.json().loggedOut).toBe(true);
        }
      } finally {
        await app.close();
        await runtime.close?.();
        warn.mockRestore();
      }
      expect(queries.some((q) => q.includes('auth_login_transactions'))).toBe(true);
      expect(queries.filter((q) => q.includes('client_bucket'))).toEqual([]);
      const bucketWarnings = warnings.filter((m) => m.includes('client_bucket'));
      expect(bucketWarnings).toEqual([
        expect.stringMatching(/client_bucket is missing \(apply @plumbus\/auth migrations\/0002/),
      ]);
    });

    it('the cap evicts oldest-first without the column; per-client eviction after 0002 is applied (no restart)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const nowSpy = vi.spyOn(Date, 'now');
      const base = Date.parse('2026-01-01T00:00:00.000Z');
      const pending = (id: string, ms: number, clientBucket?: string) => ({
        applicationId: 'app-cap',
        stateHash: `state-${id}`,
        browserBindingHash: `bind-${id}`,
        providerId: 'oidc',
        payloadEnvelope: 'env',
        ...(clientBucket === undefined ? {} : { clientBucket }),
        schemaVersion: 1,
        createdAt: new Date(base + ms),
        expiresAt: new Date(base + 600_000),
      });
      const consume = (store: ReturnType<typeof createPostgresLoginTransactionStore>, id: string) =>
        store.consume({
          applicationId: 'app-cap',
          stateHash: `state-${id}`,
          browserBindingHash: `bind-${id}`,
          providerId: 'oidc',
          now: new Date(base + 1_000),
        });
      try {
        const store = createPostgresLoginTransactionStore(db, { maxOutstandingTransactions: 5 });
        await store.create(pending('alice', 0, 'bucket-alice'));
        for (let i = 0; i < 10; i++)
          await store.create(pending(`flood-${i}`, 10 + i, 'bucket-bad'));
        const rows = await sql`select count(*)::int as n from auth_login_transactions`;
        expect(rows[0]?.n).toBe(5);
        // Without the column there is no client identity: oldest-first evicts alice too.
        expect(await consume(store, 'alice')).toBeNull();
        const survivor = await consume(store, 'flood-9');
        expect(survivor).not.toBeNull();
        expect(survivor).not.toHaveProperty('clientBucket');
        expect(queries.filter((q) => q.includes('client_bucket'))).toEqual([]);

        // The operator applies 0002 while the app runs; the store re-probes after 5 min.
        await sql.unsafe(migration(MIGRATION_0002));
        await sql`TRUNCATE auth_login_transactions`;
        nowSpy.mockReturnValue(Date.now() + 6 * 60 * 1000);
        await store.create(pending('bob', 100, 'bucket-bob'));
        for (let i = 0; i < 10; i++)
          await store.create(pending(`flood2-${i}`, 110 + i, 'bucket-bad'));
        expect(await consume(store, 'bob')).toMatchObject({ clientBucket: 'bucket-bob' });
        expect(queries.some((q) => q.includes('client_bucket'))).toBe(true);
        expect(
          warn.mock.calls.map((call) => String(call[0])).filter((m) => m.includes('client_bucket')),
        ).toHaveLength(1);
      } finally {
        nowSpy.mockRestore();
        warn.mockRestore();
        await sql`ALTER TABLE auth_login_transactions DROP COLUMN IF EXISTS client_bucket`;
      }
      expect(await columnExists()).toBe(false);
    });
  },
);

describe('postgres auth store batched deleteExpired', () => {
  it('deletes expired sessions and transactions in bounded batches until fewer than 1000 rows remain', async () => {
    const makeBatchDb = (sizes: number[]) => {
      let calls = 0;
      return {
        getCalls: () => calls,
        select: () => ({
          from: () => ({
            where: () => ({
              limit: () => ({ __subquery: true, for: () => ({ __subquery: true }) }),
            }),
          }),
        }),
        delete: () => ({
          where: () => ({
            returning: async () => {
              const size = sizes[calls++] ?? 0;
              return Array.from({ length: size }, (_, i) => ({ id: `id-${i}` }));
            },
          }),
        }),
      };
    };

    const sessionDb = makeBatchDb([1000, 1000, 42]);
    const sessionStore = createPostgresSessionStore(sessionDb as never);
    await expect(sessionStore.deleteExpired(new Date())).resolves.toBe(2042);
    expect(sessionDb.getCalls()).toBe(3);

    const txDb = makeBatchDb([1000, 0]);
    const txStore = createPostgresLoginTransactionStore(txDb as never);
    await expect(txStore.deleteExpired(new Date())).resolves.toBe(1000);
    expect(txDb.getCalls()).toBe(2);
  });
});
