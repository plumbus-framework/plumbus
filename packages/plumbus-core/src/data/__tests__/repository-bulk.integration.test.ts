import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bigint as pgBigint,
  boolean as pgBoolean,
  pgEnum,
  integer as pgInteger,
  jsonb as pgJsonb,
  numeric as pgNumeric,
  pgTable,
  text as pgText,
  timestamp as pgTimestamp,
  uuid as pgUuid,
} from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { field } from '../../fields/index.js';
import type { EntityDefinition } from '../../types/entity.js';
import type { AuthContext } from '../../types/security.js';
import { createRepository } from '../repository.js';

const PG_BIN = process.env.PLUMBUS_TEST_POSTGRES_BIN ?? '/usr/lib/postgresql/16/bin';
const HAS_POSTGRES = existsSync(join(PG_BIN, 'initdb')) && existsSync(join(PG_BIN, 'pg_ctl'));

const statusEnum = pgEnum('bulk_test_status', ['draft', 'published']);

const bulkItemsTable = pgTable('bulk_test_items', {
  id: pgUuid('id').defaultRandom().primaryKey(),
  tenantId: pgText('tenant_id'),
  title: pgText('title').notNull(),
  count: pgInteger('count').notNull(),
  bigVal: pgBigint('big_val', { mode: 'bigint' }).notNull(),
  active: pgBoolean('active').notNull(),
  status: statusEnum('status').notNull(),
  rate: pgNumeric('rate', { precision: 10, scale: 2, mode: 'number' }).default(12.34).notNull(),
  meta: pgJsonb('meta').$type<Record<string, unknown>>(),
  secret: pgText('secret'),
  occurredAt: pgTimestamp('occurred_at', { withTimezone: true }).notNull(),
  createdAt: pgTimestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

const bulkEntity: EntityDefinition = {
  name: 'BulkTestItem',
  tenantScoped: true,
  fields: {
    id: field.id(),
    title: field.string({ required: true }),
    count: field.number({ required: true }),
    bigVal: field.bigint({ required: true }),
    active: field.boolean({ required: true }),
    status: field.enum(['draft', 'published'], { required: true }),
    meta: field.json(),
    secret: field.string({ encrypted: true }),
    occurredAt: field.timestamp({ required: true }),
  },
};

function makeAuth(tenantId = 'tenant-pg-1'): AuthContext {
  return { userId: 'user-pg-1', tenantId, roles: ['admin'], scopes: [], provider: 'test' };
}

describe.skipIf(!HAS_POSTGRES)('createMany jsonb_to_recordset PostgreSQL integration', () => {
  let root: string;
  let dataDir: string;
  let client: ReturnType<typeof postgres>;
  let db: ReturnType<typeof drizzle>;
  const executedSql: string[] = [];

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'plumbus-bulk-pg-'));
    dataDir = join(root, 'data');
    execFileSync(
      join(PG_BIN, 'initdb'),
      ['-D', dataDir, '-U', 'plumbus', '-A', 'trust', '--no-locale'],
      { stdio: 'ignore' },
    );
    execFileSync(
      join(PG_BIN, 'pg_ctl'),
      ['-D', dataDir, '-l', join(root, 'postgres.log'), '-o', `-F -h '' -k ${root}`, '-w', 'start'],
      { stdio: 'ignore' },
    );
    client = postgres({
      host: root,
      username: 'plumbus',
      database: 'postgres',
      max: 2,
      debug: (_conn, query) => {
        executedSql.push(query);
      },
      onnotice: () => {},
    });
    db = drizzle(client);
    await client.unsafe(`
      CREATE TYPE bulk_test_status AS ENUM ('draft', 'published');
      CREATE TABLE bulk_test_items (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        tenant_id text,
        title text NOT NULL,
        count integer NOT NULL,
        big_val bigint NOT NULL,
        active boolean NOT NULL,
        status bulk_test_status NOT NULL,
        rate numeric(10, 2) NOT NULL DEFAULT 12.34,
        meta jsonb,
        secret text,
        occurred_at timestamptz NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE bulk_db_defaults (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        title text NOT NULL,
        state text DEFAULT 'new',
        seq integer NOT NULL DEFAULT 7
      );
    `);
  }, 30_000);

  afterAll(async () => {
    if (client) {
      await client.end({ timeout: 1 });
    }
    if (dataDir) {
      try {
        execFileSync(join(PG_BIN, 'pg_ctl'), ['-D', dataDir, '-m', 'immediate', '-w', 'stop'], {
          stdio: 'ignore',
        });
      } catch {
        // already stopped
      }
    }
    if (root) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('round-trips >=25 rows via jsonb_to_recordset with bigint, enum, jsonb, timestamp, defaulted numeric(mode:number), and encrypted fields', async () => {
    const key = randomBytes(32);
    const repo = createRepository({
      entity: bulkEntity,
      table: bulkItemsTable as any,
      db: db as any,
      auth: makeAuth(),
      encryptionKey: key,
    });

    executedSql.length = 0;
    const baseTime = new Date('2026-05-01T12:00:00.000Z');
    const records = Array.from({ length: 30 }, (_, i) => ({
      title: `Item ${i}`,
      count: i,
      bigVal: 9_223_372_036_854_775_700n + BigInt(i),
      active: i % 2 === 0,
      status: i % 2 === 0 ? 'draft' : 'published',
      meta: { idx: i, tags: ['bulk', `t-${i}`] },
      secret: `secret-${i}`,
      occurredAt: new Date(baseTime.getTime() + i * 1000),
    }));

    const created = (await repo.createMany(records as any)) as Record<string, unknown>[];
    expect(created).toHaveLength(30);
    expect(executedSql.some((q) => q.includes('jsonb_to_recordset'))).toBe(true);

    expect(created[0]?.title).toBe('Item 0');
    expect(created[0]?.bigVal).toBe(9_223_372_036_854_775_700n);
    expect(created[29]?.bigVal).toBe(9_223_372_036_854_775_729n);
    expect(created[0]?.active).toBe(true);
    expect(created[1]?.active).toBe(false);
    expect(created[0]?.rate).toBe(12.34);
    expect(typeof created[0]?.rate).toBe('number');
    expect(created[0]?.secret).toBe('secret-0');
    expect((created[0]?.occurredAt as Date).toISOString()).toBe('2026-05-01T12:00:00.000Z');

    // Verify stored ciphertext decrypts cleanly via findById
    const fetched = (await repo.findById(String(created[0]?.id))) as Record<string, unknown>;
    expect(fetched.secret).toBe('secret-0');
    expect(fetched.bigVal).toBe(9_223_372_036_854_775_700n);
    expect(fetched.rate).toBe(12.34);
  });

  it('chunks >4 MiB batches across multiple jsonb_to_recordset statements inside one transaction', async () => {
    const repo = createRepository({
      entity: bulkEntity,
      table: bulkItemsTable as any,
      db: db as any,
      auth: makeAuth('tenant-pg-bytes'),
    });

    executedSql.length = 0;
    const bigTitle = 'x'.repeat(200_000);
    const records = Array.from({ length: 25 }, (_, i) => ({
      title: `${i}:${bigTitle}`,
      count: i,
      bigVal: BigInt(i),
      active: true,
      status: 'draft',
      occurredAt: new Date('2026-05-01T12:00:00.000Z'),
    }));

    const created = (await repo.createMany(records as any)) as Record<string, unknown>[];
    expect(created).toHaveLength(25);
    const bulkCalls = executedSql.filter((q) => q.includes('jsonb_to_recordset'));
    expect(bulkCalls.length).toBeGreaterThan(1);
  });

  it('uses jsonb_to_recordset inside db.transaction(), invalidates Drizzle caches, and preserves postgres.js transforms', async () => {
    executedSql.length = 0;
    const baseTime = new Date('2026-05-02T00:00:00.000Z');
    const makeRecords = (prefix: string) =>
      Array.from({ length: 25 }, (_, i) => ({
        title: `${prefix}-${i}`,
        count: i,
        bigVal: BigInt(1000 + i),
        active: true,
        status: 'draft',
        occurredAt: baseTime,
      }));

    // 1. Standard Drizzle transaction uses jsonb_to_recordset
    await db.transaction(async (tx) => {
      const txRepo = createRepository({
        entity: bulkEntity,
        table: bulkItemsTable as any,
        db: tx as any,
        auth: makeAuth('tenant-pg-tx'),
      });
      const inserted = (await txRepo.createMany(makeRecords('tx') as any)) as Record<
        string,
        unknown
      >[];
      expect(inserted).toHaveLength(25);
      expect(inserted[0]?.title).toBe('tx-0');
    });
    expect(executedSql.some((q) => q.includes('jsonb_to_recordset'))).toBe(true);

    // 2. postgres.js toPascal + transform.value.from (receives toPascal column name `Title`) +
    //    transform.row.from returning a non-array spread object + Drizzle cache onMutate work
    //    identically both top-level and inside a transaction.
    const onMutate = async (params: { tables?: string[] }) => {
      mutatedTables.push(...(params.tables ?? []));
    };
    const mutatedTables: string[] = [];
    const transformedSql: string[] = [];
    const transformedClient = postgres({
      host: root,
      username: 'plumbus',
      database: 'postgres',
      max: 2,
      transform: {
        ...postgres.toPascal,
        row: {
          from: (row: Record<string, unknown>) => ({ ...row }),
        },
        value: {
          from: (val: unknown, col: { name?: string }) =>
            col.name === 'Title' && typeof val === 'string' ? val.toUpperCase() : val,
        },
      },
      debug: (_conn, query) => {
        transformedSql.push(query);
      },
      onnotice: () => {},
    });
    try {
      const cachedDb = drizzle(transformedClient, {
        cache: {
          strategy: () => 'all',
          get: async () => undefined,
          put: async () => {},
          onMutate,
        } as any,
      });
      const topRepo = createRepository({
        entity: bulkEntity,
        table: bulkItemsTable as any,
        db: cachedDb as any,
        auth: makeAuth('tenant-pg-xform'),
      });
      const topCreated = (await topRepo.createMany(makeRecords('top') as any)) as Record<
        string,
        unknown
      >[];
      expect(topCreated[0]?.title).toBe('TOP-0');
      expect(topCreated[0]?.bigVal).toBe(1000n);
      expect(transformedSql.some((q) => q.includes('jsonb_to_recordset'))).toBe(true);
      expect(mutatedTables).toEqual(['bulk_test_items']);

      transformedSql.length = 0;
      await cachedDb.transaction(async (tx) => {
        const txRepo = createRepository({
          entity: bulkEntity,
          table: bulkItemsTable as any,
          db: tx as any,
          auth: makeAuth('tenant-pg-xform-tx'),
        });
        const txCreated = (await txRepo.createMany(makeRecords('inner') as any)) as Record<
          string,
          unknown
        >[];
        expect(txCreated[0]?.title).toBe('INNER-0');
        expect(txCreated[0]?.bigVal).toBe(1000n);
      });
      expect(transformedSql.some((q) => q.includes('jsonb_to_recordset'))).toBe(true);
      expect(mutatedTables).toEqual(['bulk_test_items', 'bulk_test_items']);
    } finally {
      await transformedClient.end({ timeout: 1 });
    }
  });

  it('keeps defaults that only the database declares when some rows omit the column', async () => {
    const table = pgTable('bulk_db_defaults', {
      id: pgUuid('id').defaultRandom().primaryKey(),
      title: pgText('title').notNull(),
      state: pgText('state'),
      seq: pgInteger('seq'),
    });
    const repo = createRepository({
      entity: {
        name: 'BulkDbDefault',
        tenantScoped: false,
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          state: field.string({ required: false, nullable: true }),
          seq: field.number({ required: false, nullable: true }),
        },
      },
      table: table as any,
      db: db as any,
      auth: makeAuth(),
    });
    for (const size of [10, 60]) {
      const rows = await repo.createMany(
        Array.from({ length: size }, (_, i) =>
          i === 0 ? { title: 'first', state: 'paid', seq: 1 } : { title: `row-${i}` },
        ),
      );
      expect(rows[0]).toMatchObject({ state: 'paid', seq: 1 });
      expect(rows).toHaveLength(size);
      for (const row of rows.slice(1)) expect(row).toMatchObject({ state: 'new', seq: 7 });
    }
  });

  it('reports a NUL character in a bulk insert with the same error code as a single insert', async () => {
    const repo = createRepository({
      entity: {
        name: 'BulkDbDefault',
        tenantScoped: false,
        fields: { id: field.id(), title: field.string({ required: true }) },
      },
      table: pgTable('bulk_db_defaults', {
        id: pgUuid('id').defaultRandom().primaryKey(),
        title: pgText('title').notNull(),
      }) as any,
      db: db as any,
      auth: makeAuth(),
    });
    const bad = Array.from({ length: 30 }, (_, i) => ({ title: i === 3 ? 'a\u0000b' : 'ok' }));
    await expect(repo.createMany(bad)).rejects.toMatchObject({ cause: { code: '22021' } });
  });

  it('stores ISO strings in timestamp columns on every write path', async () => {
    const repo = createRepository<any>({
      entity: bulkEntity,
      table: bulkItemsTable,
      db: db as any,
      auth: makeAuth('tenant-iso'),
    });
    const row = (occurredAt: unknown) => ({
      title: 'iso',
      count: 1,
      bigVal: 1n,
      active: true,
      status: 'draft',
      occurredAt,
    });
    const iso = '2026-12-31T08:09:10.123Z';

    const created = await repo.create(row(iso));
    expect(created.occurredAt).toEqual(new Date(iso));
    const updated = await repo.update(created.id, { occurredAt: '2026-12-31T10:00:00+02:00' });
    expect(updated.occurredAt).toEqual(new Date('2026-12-31T08:00:00Z'));
    const swapped = await repo.updateWhere(created.id, { status: 'draft' }, { occurredAt: iso });
    expect(swapped.row?.occurredAt).toEqual(new Date(iso));
    for (const size of [2, 30]) {
      const many = await repo.createMany(Array.from({ length: size }, () => row(iso)));
      expect(many.map((item) => item.occurredAt)).toEqual(Array(size).fill(new Date(iso)));
    }

    const written = await repo.updateMany(
      { id: created.id },
      { occurredAt: '2026-12-31T11:00:00Z' },
      { limit: 5 },
    );
    expect(written.count).toBe(1);
    expect((await repo.findById(created.id)).occurredAt).toEqual(new Date('2026-12-31T11:00:00Z'));

    // Without a time zone the instant would depend on the server, so it is still refused.
    await expect(repo.create(row('2026-12-31T08:09:10'))).rejects.toThrow();
    await expect(repo.create(row('tomorrow'))).rejects.toThrow();
    await expect(repo.create(row('2026-02-30T08:00:00Z'))).rejects.toThrow();
  });
});
