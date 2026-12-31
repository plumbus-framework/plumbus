// createMany's jsonb_to_recordset path through the connections a host really uses: a pool with
// `database.preparedStatements`, and a capability's lazily opened transaction.

import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuditService } from '../../audit/index.js';
import { createDurableTestDatabase, resolveTestPostgresAdmin } from '../../durable/index.js';
import { EventRegistry } from '../../events/registry.js';
import { createTransactionRunner } from '../../execution/transactional-outbox.js';
import { field } from '../../fields/index.js';
import type { AuthContext } from '../../types/security.js';
import {
  closeDatabaseConnection,
  connectPostgresDatabase,
  type DatabaseConnection,
} from '../connection.js';
import { EntityRegistry } from '../registry.js';

const TIMEOUT = 30_000;
const ROWS = 30;
const AUDIT_DDL = `CREATE TABLE audit_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor text NOT NULL,
  tenant_id text,
  "timestamp" timestamptz NOT NULL DEFAULT now(),
  component text NOT NULL,
  action text NOT NULL,
  outcome text NOT NULL,
  metadata jsonb,
  masked_fields jsonb
)`;

const auth: AuthContext = {
  userId: 'u1',
  tenantId: 't1',
  roles: [],
  scopes: [],
  provider: 'test',
};
const encryptionKey = randomBytes(32);
const admin = resolveTestPostgresAdmin();
let database: Awaited<ReturnType<typeof createDurableTestDatabase>>;
let connection: DatabaseConnection;
const entities = new EntityRegistry();
entities.register({
  name: 'Line',
  tenantScoped: true,
  fields: {
    id: field.id(),
    label: field.string({ required: true }),
    secret: field.string({ encrypted: true }),
    amount: field.decimal({ precision: 10, scale: 2 }),
    data: field.json(),
  },
});

beforeAll(async () => {
  const table = entities.getTable('Line');
  if (!table) throw new Error('Line table was not generated');
  const { name, columns } = getTableConfig(table);
  const defaults: Record<string, string> = {
    uuid: ' DEFAULT gen_random_uuid()',
    'timestamp with time zone': ' DEFAULT now()',
  };
  const columnDdl = columns.map((column) => {
    const type = column.getSQLType();
    return `"${column.name}" ${type}${column.hasDefault ? (defaults[type] ?? '') : ''}`;
  });
  database = await createDurableTestDatabase({
    admin,
    kind: 'bulk_host',
    ddl: `${AUDIT_DDL}; CREATE TABLE "${name}" (${columnDdl.join(', ')})`,
  });
  connection = await connectPostgresDatabase({
    host: admin.host,
    port: admin.port,
    database: database.name,
    user: admin.user,
    password: admin.password,
    poolSize: 1,
    preparedStatements: true,
  });
}, TIMEOUT);

afterAll(async () => {
  if (connection) await closeDatabaseConnection(connection);
  await database?.close();
}, TIMEOUT);

const lines = (batch: string) =>
  Array.from({ length: ROWS }, (_, i) => ({
    label: `${batch}-${i}`,
    secret: `secret ${batch} ${i}`,
    amount: '10.5',
    data: { i, nested: ['a', { b: null }] },
  }));

async function countOf(query: ReturnType<typeof sql>): Promise<number> {
  const rows = (await connection.db.execute(query)) as unknown as Array<{ n: number | string }>;
  return Number(rows[0]?.n);
}

describe('bulk createMany on host connections', () => {
  it(
    'gives the same rows unprepared and as a named prepared statement',
    async () => {
      const repo = entities.createDataService({ db: connection.db, auth, encryptionKey }).Line;
      for (const batch of ['p1', 'p2', 'p3']) {
        const created = await repo?.createMany(lines(batch));
        expect(created).toHaveLength(ROWS);
        expect(created?.[7]).toMatchObject({
          label: `${batch}-7`,
          tenantId: 't1',
          secret: `secret ${batch} 7`,
          amount: '10.50',
          data: { i: 7, nested: ['a', { b: null }] },
        });
        expect(await repo?.findById(String(created?.[7]?.id))).toEqual(created?.[7]);
      }
      // The recordset path was taken, and prepared once its text repeated.
      expect(
        await countOf(
          sql`SELECT count(*) AS n FROM pg_prepared_statements WHERE statement LIKE '%jsonb_to_recordset%' AND statement NOT LIKE '%pg_prepared_statements%'`,
        ),
      ).toBe(1);
    },
    TIMEOUT,
  );

  it(
    "commits and rolls back with a lazily opened transaction, per-row audit included, on the pool's only connection",
    async () => {
      const audit = createAuditService({ db: connection.db, auth });
      const withTransaction = createTransactionRunner({
        db: connection.db,
        entities,
        events: new EventRegistry(),
        getAuth: () => auth,
        getAudit: () => audit,
        encryptionKey,
      });
      const lineCount = (batch: string) =>
        countOf(sql`SELECT count(*) AS n FROM line WHERE label LIKE ${`${batch}-%`}`);
      const auditCount = () =>
        countOf(sql`SELECT count(*) AS n FROM audit_records WHERE action = 'Line.create'`);

      await withTransaction(
        async (scope) => {
          await scope.data.Line?.createMany(lines('kept'), { audit: 'per-row' });
        },
        { begin: 'lazy' },
      );
      expect(await lineCount('kept')).toBe(ROWS);
      expect(await auditCount()).toBe(ROWS);

      await expect(
        withTransaction(
          async (scope) => {
            await scope.data.Line?.createMany(lines('gone'), { audit: 'per-row' });
            throw new Error('refused after the writes');
          },
          { begin: 'lazy' },
        ),
      ).rejects.toThrow('refused after the writes');
      expect(await lineCount('gone')).toBe(0);
      expect(await auditCount()).toBe(ROWS);
    },
    TIMEOUT,
  );
});
