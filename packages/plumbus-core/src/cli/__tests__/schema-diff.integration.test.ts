import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { collectSchemas } from '../../data/migration.js';
import { defineEntity } from '../../define/defineEntity.js';
import { field } from '../../fields/index.js';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import { diffSchemas } from '../commands/schema-diff.js';

const task = defineEntity({
  name: 'Task',
  fields: { id: field.id(), title: field.string(), done: field.boolean() },
  indexes: [['title']],
});

let pg: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  pg = await startPostgres();
}, 60_000);
afterAll(() => pg?.close());

async function emptyDatabase(name: string) {
  await pg.sql.unsafe(`CREATE DATABASE ${name}`);
  return pg.connect({ database: name });
}

describe('migrate push against a real database', () => {
  it('builds an empty database, framework schema included, and then finds nothing to do', async () => {
    const { db, sql } = await emptyDatabase('push_empty');
    const definitions = collectSchemas([task], {});
    const first = await diffSchemas(db, definitions);
    expect(first.statementsToExecute[0]).toMatch(/^CREATE SCHEMA|^CREATE TABLE/);
    await first.apply();

    const tables = await sql`SELECT table_schema, count(*)::int AS n FROM information_schema.tables
      WHERE table_schema IN ('public', 'core_plumbus') GROUP BY 1 ORDER BY 1`;
    expect(tables.map((row) => row.table_schema)).toEqual(['core_plumbus', 'public']);
    expect(tables.reduce((sum, row) => sum + row.n, 0)).toBe(Object.keys(definitions).length);
    const [index] = await sql`SELECT count(*)::int AS n FROM pg_indexes WHERE tablename = 'task'`;
    expect(index?.n).toBe(2);

    const second = await diffSchemas(db, definitions);
    expect(second.statementsToExecute).toEqual([]);
    expect(second.hasDataLoss).toBe(false);
  }, 60_000);

  it("leaves other tables of the framework's schema alone", async () => {
    const { db, sql } = await emptyDatabase('push_shared');
    const definitions = collectSchemas([task], {});
    await (await diffSchemas(db, definitions)).apply();
    await sql.unsafe('CREATE TABLE core_plumbus.someone_elses (id int PRIMARY KEY)');
    const diff = await diffSchemas(db, definitions);
    expect(diff.statementsToExecute).toEqual([]);
    expect(diff.hasDataLoss).toBe(false);
  }, 60_000);

  it('still reports a changed default and a removed table as data loss', async () => {
    const { db, sql } = await emptyDatabase('push_changes');
    const definitions = collectSchemas([task], {});
    await (await diffSchemas(db, definitions)).apply();
    await sql.unsafe(`ALTER TABLE flow_executions ALTER COLUMN step_history SET DEFAULT '[1]'`);
    await sql.unsafe('CREATE TABLE leftover (id int PRIMARY KEY)');
    await sql.unsafe('INSERT INTO leftover VALUES (1)');
    const diff = await diffSchemas(db, definitions);
    expect(diff.statementsToExecute).toEqual([
      'ALTER TABLE "leftover" DISABLE ROW LEVEL SECURITY;',
      expect.stringMatching(/^DROP TABLE "leftover"/),
      expect.stringMatching(/"step_history" SET DEFAULT '\[\]'/),
    ]);
    expect(diff.hasDataLoss).toBe(true);
    expect(diff.warnings).toHaveLength(1);
  }, 60_000);
});
