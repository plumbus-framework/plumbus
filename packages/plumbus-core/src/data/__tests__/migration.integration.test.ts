import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import {
  applyMigrations,
  readPendingMigrations,
  reconcileMigrationHistory,
  rollbackLastMigration,
} from '../index.js';

let pg: Awaited<ReturnType<typeof startPostgres>>;
let migrationsFolder: string;

beforeAll(async () => {
  pg = await startPostgres();
  await pg.sql`CREATE TABLE migration_target (value integer)`;
  await pg.sql`CREATE TABLE public.__drizzle_migrations (
    id serial PRIMARY KEY, hash text NOT NULL, created_at bigint
  )`;
}, 30_000);

afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  await pg.sql`TRUNCATE public.__drizzle_migrations, migration_target`;
  await pg.sql`DROP TABLE IF EXISTS drizzle.__drizzle_migrations`;
  await pg.sql`DROP INDEX IF EXISTS migration_idx`;
  migrationsFolder = mkdtempSync(join(tmpdir(), 'plumbus-journal-'));
  mkdirSync(join(migrationsFolder, 'meta'));
  return () => rmSync(migrationsFolder, { recursive: true, force: true });
});

function journal(statements: string[], timestamp?: number) {
  const entries = statements.map((sql, idx) => {
    const tag = `step_${idx + 1}`;
    writeFileSync(join(migrationsFolder, `${tag}.sql`), sql);
    return { idx, version: '7', when: timestamp ?? idx + 1, tag, breakpoints: true };
  });
  writeFileSync(join(migrationsFolder, 'meta', '_journal.json'), JSON.stringify({ entries }));
  return { db: pg.db, migrationsFolder };
}

describe('PostgreSQL migration history', () => {
  it('does not reapply SQL after a timestamp change and matches exact occurrences first', async () => {
    const sql = 'INSERT INTO migration_target VALUES (42)';
    const config = journal([sql], 1000);
    await applyMigrations(config);
    journal([sql], 2000);
    expect(await readPendingMigrations(config)).toEqual([]);
    expect((await applyMigrations(config)).applied).toBe(0);
    expect(await pg.sql`SELECT value FROM migration_target`).toEqual([{ value: 42 }]);

    await pg.sql`UPDATE drizzle.__drizzle_migrations SET created_at = 2`;
    journal([sql, sql]);
    expect((await readPendingMigrations(config)).map((m) => m.tag)).toEqual(['step_1']);
    await expect(applyMigrations(config)).rejects.toThrow(/step_1.*step_2/);
    expect((await rollbackLastMigration(config)).tag).toBe('step_2');
  });

  it('refuses to replay a skipped backfill after a later update, but permits reviewed reconciliation', async () => {
    const config = journal(
      [10, 20, 10, 30].map((value) => `UPDATE migration_target SET value = ${value}`),
    );
    await pg.sql`INSERT INTO migration_target VALUES (0)`;
    await applyMigrations(config);
    // A hash-only runner recorded 1, 2 and 4, leaving the final value at 30.
    await pg.sql`DELETE FROM drizzle.__drizzle_migrations WHERE created_at = 3`;

    await expect(applyMigrations(config)).rejects.toThrow(/step_3.*step_4.*reconcile/);
    expect(await pg.sql`SELECT value FROM migration_target`).toEqual([{ value: 30 }]);
    expect((await readPendingMigrations(config)).map((entry) => entry.tag)).toEqual(['step_3']);
    expect((await reconcileMigrationHistory(config)).adoptedTags).toEqual(['step_3']);
    expect((await applyMigrations(config)).applied).toBe(0);
    expect(await pg.sql`SELECT value FROM migration_target`).toEqual([{ value: 30 }]);
  });

  it('lists every skipped repeat before running even the first pending statement', async () => {
    const config = journal(
      [11, 10, 20, 10, 20, 30].map((value) => `UPDATE migration_target SET value = ${value}`),
    );
    await pg.sql`INSERT INTO migration_target VALUES (0)`;
    await applyMigrations(config);
    await pg.sql`DELETE FROM drizzle.__drizzle_migrations WHERE created_at IN (1, 4, 5)`;

    await expect(applyMigrations(config)).rejects.toThrow(/step_4, step_5.*step_6/);
    expect(await pg.sql`SELECT value FROM migration_target`).toEqual([{ value: 30 }]);
    expect((await readPendingMigrations(config)).map((entry) => entry.tag)).toEqual([
      'step_1',
      'step_4',
      'step_5',
    ]);
  });

  it('refuses rollback when adoption would restore the row on the next read', async () => {
    const add = 'CREATE INDEX migration_idx ON migration_target(value)';
    const config = journal([add, 'DROP INDEX migration_idx', add]);
    await applyMigrations(config);
    await pg.sql`INSERT INTO public.__drizzle_migrations (hash, created_at)
      SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id`;
    const before = await pg.sql`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`;
    const legacy = await pg.sql`SELECT * FROM public.__drizzle_migrations ORDER BY id`;

    await expect(rollbackLastMigration(config)).rejects.toThrow(
      /step_3.*public\.__drizzle_migrations/,
    );
    const fresh = { db: pg.connect().db, migrationsFolder };
    expect(await readPendingMigrations(fresh)).toEqual([]);
    expect(await pg.sql`SELECT * FROM drizzle.__drizzle_migrations ORDER BY id`).toEqual(before);
    expect(await pg.sql`SELECT * FROM public.__drizzle_migrations ORDER BY id`).toEqual(legacy);
  });

  it.each([
    null,
    7,
  ])('preserves legacy ID order for partially copied rows with timestamp %s', async (timestamp) => {
    const config = journal(['SELECT 1', 'SELECT 2', 'SELECT 1', 'SELECT 3'], 7);
    const [a, b, , c] = await readPendingMigrations(config);
    assert(a && b && c);
    // Deliberately use physical order different from id order, and duplicate A.
    await pg.sql`INSERT INTO public.__drizzle_migrations (id, hash, created_at) VALUES
      (4, ${c.hash}, ${timestamp}), (3, ${a.hash}, ${timestamp}),
      (1, ${a.hash}, ${timestamp}), (2, ${b.hash}, ${timestamp})`;
    await pg.sql`INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES (${a.hash}, ${timestamp})`;

    expect(await readPendingMigrations(config)).toEqual([]);
    expect(await readPendingMigrations(config)).toEqual([]);
    expect(
      (await pg.sql`SELECT hash FROM drizzle.__drizzle_migrations ORDER BY id`).map(
        (row) => row.hash,
      ),
    ).toEqual([a.hash, b.hash, a.hash, c.hash]);
    await expect(rollbackLastMigration(config)).rejects.toThrow(
      /step_4.*public\.__drizzle_migrations/,
    );
  });

  it('allows rollback of an additional local occurrence with the same timestamp and hash', async () => {
    const config = journal(['SELECT 1', 'SELECT 1'], 7);
    await applyMigrations(config);
    await pg.sql`INSERT INTO public.__drizzle_migrations (hash, created_at)
      SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id LIMIT 1`;
    expect((await rollbackLastMigration(config)).tag).toBe('step_2');
    expect((await readPendingMigrations(config)).map((entry) => entry.tag)).toEqual(['step_2']);
  });
});
