import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SQL } from 'drizzle-orm';
import { getTableName } from 'drizzle-orm';
import type { PgTableWithColumns } from 'drizzle-orm/pg-core';
import { getTableConfig, PgDialect, pgTable, uuid } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { field } from '../../fields/index.js';
import type { EntityDefinition } from '../../types/entity.js';
import {
  applyMigrations,
  collectSchemas,
  readPendingMigrations,
  reconcileMigrationHistory,
  rollbackLastMigration,
} from '../migration.js';
import { generateDrizzleSchema } from '../schema-generator.js';

function makeEntity(name: string): EntityDefinition {
  return {
    name,
    fields: {
      id: field.id(),
      label: field.string({ required: true }),
    },
  };
}

function getSchema(schemas: Record<string, PgTableWithColumns<any>>, key: string) {
  const table = schemas[key];
  expect(table).toBeDefined();
  return table as PgTableWithColumns<any>;
}

function writeMigrationFixture(
  baseDir: string,
  files: Array<{ tag: string; sql: string; when: number }>,
) {
  const metaDir = path.join(baseDir, 'meta');
  fs.mkdirSync(metaDir, { recursive: true });

  for (const file of files) {
    fs.writeFileSync(path.join(baseDir, `${file.tag}.sql`), file.sql, 'utf-8');
  }

  fs.writeFileSync(
    path.join(metaDir, '_journal.json'),
    JSON.stringify(
      {
        entries: files.map((file, index) => ({
          idx: index,
          version: '7',
          when: file.when,
          tag: file.tag,
          breakpoints: true,
        })),
      },
      null,
      2,
    ),
    'utf-8',
  );
}

function sha256(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('collectSchemas', () => {
  it('includes user-defined entity tables', () => {
    const schemas = collectSchemas([makeEntity('Order'), makeEntity('Customer')]);
    expect(schemas.Order).toBeDefined();
    expect(schemas.Customer).toBeDefined();
  });

  it('includes the audit_records framework table', () => {
    const schemas = collectSchemas([]);
    expect(getTableName(getSchema(schemas, '__audit_records'))).toBe('audit_records');
  });

  it('includes event outbox framework tables', () => {
    const schemas = collectSchemas([]);
    expect(getTableName(getSchema(schemas, '__event_outbox'))).toBe('event_outbox');
    expect(getTableName(getSchema(schemas, '__event_idempotency'))).toBe('event_idempotency');
    expect(getTableName(getSchema(schemas, '__event_dead_letter'))).toBe('event_dead_letter');
  });

  it('includes flow framework tables', () => {
    const schemas = collectSchemas([]);
    expect(getTableName(getSchema(schemas, '__flow_executions'))).toBe('flow_executions');
    expect(getTableName(getSchema(schemas, '__flow_dead_letter'))).toBe('flow_dead_letter');
    expect(getTableName(getSchema(schemas, '__flow_schedules'))).toBe('flow_schedules');
  });

  it('includes RAG document tables', () => {
    const schemas = collectSchemas([]);
    expect(getTableName(getSchema(schemas, '__documents'))).toBe('documents');
    expect(getTableName(getSchema(schemas, '__document_chunks'))).toBe('document_chunks');
  });

  it('includes all 11 framework tables with zero entities', () => {
    const schemas = collectSchemas([]);
    const frameworkKeys = Object.keys(schemas).filter((k) => k.startsWith('__'));
    expect(frameworkKeys).toHaveLength(11);
  });

  it('defines secondary performance indexes on framework tables', () => {
    const schemas = collectSchemas([]);
    const indexNames = (key: string) =>
      getTableConfig(getSchema(schemas, key)).indexes.map((idx) => idx.config.name);

    expect(indexNames('__job_executions')).toEqual(
      expect.arrayContaining(['job_executions_dispatch_idx', 'job_executions_tenant_created_idx']),
    );
    expect(indexNames('__event_outbox')).toEqual(
      expect.arrayContaining([
        'event_outbox_status_occurred_at_idx',
        'event_outbox_status_dispatched_at_idx',
      ]),
    );
    expect(indexNames('__event_idempotency')).toEqual(['event_idempotency_event_consumer_idx']);
    expect(indexNames('__event_dead_letter')).toEqual(
      expect.arrayContaining(['event_dead_letter_failed_at_idx']),
    );
    expect(indexNames('__flow_executions')).toEqual(
      expect.arrayContaining([
        'flow_exec_waiting_event_idx',
        'flow_exec_waiting_event_tenant_idx',
        'flow_exec_status_created_idx',
        'flow_exec_waiting_wake_idx',
      ]),
    );
    expect(indexNames('__flow_dead_letter')).toEqual(
      expect.arrayContaining(['flow_dead_letter_failed_at_idx']),
    );
    expect(indexNames('__flow_schedules')).toEqual(
      expect.arrayContaining(['flow_schedules_next_run_idx', 'flow_schedules_due_idx']),
    );
    expect(indexNames('__audit_records')).toEqual(
      expect.arrayContaining(['audit_records_tenant_timestamp_idx', 'audit_records_timestamp_idx']),
    );
  });

  it('keeps every framework index name within Postgres 63-byte limit and compiles partial predicates', () => {
    const schemas = collectSchemas([]);
    const dialect = new PgDialect();
    const frameworkKeys = Object.keys(schemas).filter((k) => k.startsWith('__'));

    for (const key of frameworkKeys) {
      const cfg = getTableConfig(getSchema(schemas, key));
      for (const idx of cfg.indexes) {
        const name = idx.config.name;
        expect(name, `index on ${key} must have a name`).toBeTruthy();
        expect(
          Buffer.byteLength(name as string, 'utf8'),
          `index "${name}" on ${key} exceeds Postgres 63-byte identifier limit`,
        ).toBeLessThanOrEqual(63);
        if (idx.config.where) {
          const compiled = dialect.sqlToQuery(idx.config.where);
          expect(compiled.sql.length).toBeGreaterThan(0);
        }
      }
    }

    // Verify flow_dead_letter keeps its unique constraint on execution_id for NOT EXISTS probes
    const flowDlq = getTableConfig(getSchema(schemas, '__flow_dead_letter'));
    const hasExecutionIdUnique =
      flowDlq.uniqueConstraints.some((u) => u.columns.some((c) => c.name === 'execution_id')) ||
      flowDlq.columns.some((c) => c.name === 'execution_id' && c.isUnique);
    expect(hasExecutionIdUnique).toBe(true);
  });

  it('throws when an extra schema collides with an entity table name', () => {
    const entity = makeEntity('Order');
    const entityTable = generateDrizzleSchema(entity);
    const duplicate = pgTable(getTableName(entityTable), {
      id: uuid('id').primaryKey(),
    });
    expect(() => collectSchemas([entity], { authSessions: duplicate })).toThrow(
      /Migration schema collision/,
    );
  });
});

describe('migration history helpers', () => {
  it('reads only unapplied migrations from the journal', async () => {
    const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-migrations-'));
    tempDirs.push(migrationsDir);

    const firstSql = 'CREATE TABLE "orders" ("id" uuid PRIMARY KEY);';
    const secondSql = [
      'ALTER TABLE "orders" ADD COLUMN "slug" text;',
      '--> statement-breakpoint',
      'CREATE INDEX "orders_slug_idx" ON "orders" ("slug");',
    ].join('\n');

    writeMigrationFixture(migrationsDir, [
      { tag: '0001_init', sql: firstSql, when: 1000 },
      { tag: '0002_slug', sql: secondSql, when: 2000 },
    ]);

    const db = {
      execute: vi
        .fn()
        .mockResolvedValueOnce([]) // CREATE SCHEMA IF NOT EXISTS "drizzle"
        .mockResolvedValueOnce([]) // CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations"
        .mockResolvedValueOnce([]) // legacy public.__drizzle_migrations existence check
        .mockResolvedValueOnce([{ hash: sha256(firstSql) }]),
    };

    const pending = await readPendingMigrations({
      db: db as any,
      migrationsFolder: migrationsDir,
    });

    expect(pending).toHaveLength(1);
    expect(pending[0]?.tag).toBe('0002_slug');
    expect(pending[0]?.statements).toHaveLength(2);
  });

  it('skips legacy migration adoption when public tracking table is absent', async () => {
    const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-migrations-'));
    tempDirs.push(migrationsDir);

    const firstSql = 'CREATE TABLE "orders" ("id" uuid PRIMARY KEY);';
    writeMigrationFixture(migrationsDir, [{ tag: '0001_init', sql: firstSql, when: 1000 }]);

    const execute = vi
      .fn()
      .mockResolvedValueOnce([]) // CREATE SCHEMA IF NOT EXISTS "drizzle"
      .mockResolvedValueOnce([]) // CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations"
      .mockResolvedValueOnce([]) // legacy public.__drizzle_migrations existence check (absent)
      .mockResolvedValueOnce([]); // applied hashes

    const pending = await readPendingMigrations({
      db: { execute } as any,
      migrationsFolder: migrationsDir,
    });

    expect(pending).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it('reconciles only missing migration records', async () => {
    const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-migrations-'));
    tempDirs.push(migrationsDir);

    const firstSql = 'CREATE TABLE "orders" ("id" uuid PRIMARY KEY);';
    const secondSql = 'ALTER TABLE "orders" ADD COLUMN "slug" text;';

    writeMigrationFixture(migrationsDir, [
      { tag: '0001_init', sql: firstSql, when: 1000 },
      { tag: '0002_slug', sql: secondSql, when: 2000 },
    ]);

    const tx = {
      execute: vi.fn(async () => []),
    };
    const db = {
      execute: vi
        .fn()
        .mockResolvedValueOnce([]) // CREATE SCHEMA IF NOT EXISTS "drizzle"
        .mockResolvedValueOnce([]) // CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations"
        .mockResolvedValueOnce([]) // legacy public.__drizzle_migrations existence check
        .mockResolvedValueOnce([{ hash: sha256(firstSql) }]),
      transaction: vi.fn(async (callback: (client: typeof tx) => Promise<void>) => callback(tx)),
    };

    const result = await reconcileMigrationHistory({
      db: db as any,
      migrationsFolder: migrationsDir,
    });

    expect(result).toEqual({
      adopted: 1,
      alreadyApplied: 1,
      adoptedTags: ['0002_slug'],
    });
    expect(tx.execute).toHaveBeenCalledTimes(1);
  });
});

describe('repeated migration SQL', () => {
  const add = 'CREATE INDEX "orders_slug_idx" ON "orders" ("slug");';
  const drop = 'DROP INDEX "orders_slug_idx";';
  const first = { id: 1, hash: sha256(add), created_at: '1000' };
  const second = { id: 2, hash: sha256(drop), created_at: '2000' };
  const third = { id: 3, hash: sha256(add), created_at: '3000' };

  function fixture(history: Array<{ id: number; hash: string; created_at: string | null }>) {
    const migrationsFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-repeat-'));
    tempDirs.push(migrationsFolder);
    writeMigrationFixture(migrationsFolder, [
      { tag: '0001_add', sql: add, when: 1000 },
      { tag: '0002_drop', sql: drop, when: 2000 },
      { tag: '0003_restore', sql: add, when: 3000 },
    ]);

    const dialect = new PgDialect();
    const executed: Array<{ sql: string; params: unknown[] }> = [];
    const tx = { execute: async (query: SQL) => executed.push(dialect.sqlToQuery(query)) };
    const db = {
      execute: async (query: SQL) => {
        const { sql, params } = dialect.sqlToQuery(query);
        if (sql.startsWith('SELECT') && sql.includes('FROM "drizzle"."__drizzle_migrations"')) {
          expect(sql).toContain('created_at');
          return history;
        }
        if (sql.startsWith('DELETE')) {
          expect(params).toEqual([history[0]?.id]);
          history.shift();
        }
        return [];
      },
      transaction: async (callback: (client: typeof tx) => Promise<void>) => callback(tx),
    };
    return { config: { db: db as any, migrationsFolder }, executed };
  }

  it('applies the same final index creation on fresh and incremental installs', async () => {
    const fresh = fixture([]);
    expect((await applyMigrations(fresh.config)).tags).toEqual([
      '0001_add',
      '0002_drop',
      '0003_restore',
    ]);
    const upgrade = fixture([second, first]);
    expect(await applyMigrations(upgrade.config)).toEqual({ applied: 1, tags: ['0003_restore'] });
    expect(upgrade.executed).toEqual(fresh.executed.slice(-2));
    expect(upgrade.executed[0]?.sql).toBe(add);
    expect(upgrade.executed[1]?.params).toEqual([third.hash, 3000]);
  });

  it('reconciles only the missing occurrence even if the later one is already recorded', async () => {
    const { config, executed } = fixture([third, second]);
    expect(await reconcileMigrationHistory(config)).toEqual({
      adopted: 1,
      alreadyApplied: 2,
      adoptedTags: ['0001_add'],
    });
    expect(executed.map((query) => query.params)).toEqual([[first.hash, 1000]]);
  });

  it('uses a legacy row without a timestamp once, in journal order', async () => {
    const { config } = fixture([second, { ...first, created_at: null }]);
    expect((await readPendingMigrations(config)).map((entry) => entry.tag)).toEqual([
      '0003_restore',
    ]);
  });

  it('matches timestamp ties by occurrence, including legacy rows without timestamps', async () => {
    const { config } = fixture([
      { ...third, created_at: null },
      { ...second, created_at: null },
      { ...first, created_at: null },
    ]);
    expect(await readPendingMigrations(config)).toEqual([]);
    expect((await rollbackLastMigration(config)).tag).toBe('0003_restore');
    expect((await readPendingMigrations(config)).map((entry) => entry.tag)).toEqual([
      '0003_restore',
    ]);
  });

  it('reports the rolled-back tag and makes only that occurrence pending again', async () => {
    const { config } = fixture([third, second, first]);
    expect((await rollbackLastMigration(config)).tag).toBe('0003_restore');
    expect((await readPendingMigrations(config)).map((entry) => entry.tag)).toEqual([
      '0003_restore',
    ]);
  });
});

describe('rollbackLastMigration', () => {
  const dialect = new PgDialect();

  /**
   * `ensureMigrationsTable` issues three statements before any caller query:
   * CREATE SCHEMA, CREATE TABLE, and the legacy-table existence probe.
   */
  function ensureMigrationsTableCalls() {
    return [[], [], []] as const;
  }

  function buildQuery(query: unknown) {
    // Mirrors what PgDatabase.execute does with its argument. A plain
    // `{ sql, params }` object has no getSQL() and blows up here — that is the
    // exact shape this function used to pass to the driver.
    return dialect.sqlToQuery((query as SQL).getSQL());
  }

  it('deletes the newest history row and reports its journal tag', async () => {
    const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-migrations-'));
    tempDirs.push(migrationsDir);

    const firstSql = 'CREATE TABLE "orders" ("id" uuid PRIMARY KEY);';
    const secondSql = 'ALTER TABLE "orders" ADD COLUMN "slug" text;';
    writeMigrationFixture(migrationsDir, [
      { tag: '0001_init', sql: firstSql, when: 1000 },
      { tag: '0002_slug', sql: secondSql, when: 2000 },
    ]);

    const execute = vi.fn();
    for (const call of ensureMigrationsTableCalls()) {
      execute.mockResolvedValueOnce(call);
    }
    execute
      .mockResolvedValueOnce([{ id: 7, hash: sha256(secondSql) }]) // newest history row
      .mockResolvedValueOnce([]); // DELETE

    const result = await rollbackLastMigration({
      db: { execute } as any,
      migrationsFolder: migrationsDir,
    });

    expect(result).toEqual({
      status: 'rolled_back',
      rolledBack: '0002_slug',
      tag: '0002_slug',
      hash: sha256(secondSql),
    });

    const select = buildQuery(execute.mock.calls[3]?.[0]);
    expect(select.sql).toContain('"drizzle"."__drizzle_migrations"');
    expect(select.sql).toContain('ORDER BY created_at DESC NULLS LAST');

    // Deleting by id keeps a duplicated hash from taking unrelated rows with it,
    // and the value must travel as a bound parameter, not string interpolation.
    const del = buildQuery(execute.mock.calls[4]?.[0]);
    expect(del.sql).toContain('DELETE FROM "drizzle"."__drizzle_migrations" WHERE id =');
    expect(del.params).toEqual([7]);
  });

  it('reports no_migrations on an empty history without issuing a delete', async () => {
    const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-migrations-'));
    tempDirs.push(migrationsDir);
    writeMigrationFixture(migrationsDir, [
      { tag: '0001_init', sql: 'CREATE TABLE "orders" ("id" uuid PRIMARY KEY);', when: 1000 },
    ]);

    const execute = vi.fn();
    for (const call of ensureMigrationsTableCalls()) {
      execute.mockResolvedValueOnce(call);
    }
    execute.mockResolvedValueOnce([]); // no history rows

    const result = await rollbackLastMigration({
      db: { execute } as any,
      migrationsFolder: migrationsDir,
    });

    expect(result).toEqual({
      status: 'no_migrations',
      rolledBack: null,
      tag: null,
      hash: null,
    });
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it('falls back to the hash when the journal no longer describes the migration', async () => {
    const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-migrations-'));
    tempDirs.push(migrationsDir);
    // No journal written at all — history rows outlive the files that made them.

    const orphanHash = sha256('CREATE TABLE "gone" ("id" uuid PRIMARY KEY);');
    const execute = vi.fn();
    for (const call of ensureMigrationsTableCalls()) {
      execute.mockResolvedValueOnce(call);
    }
    execute.mockResolvedValueOnce([{ id: 3, hash: orphanHash }]).mockResolvedValueOnce([]);

    const result = await rollbackLastMigration({
      db: { execute } as any,
      migrationsFolder: migrationsDir,
    });

    expect(result).toEqual({
      status: 'rolled_back',
      rolledBack: orphanHash,
      tag: null,
      hash: orphanHash,
    });
  });

  it('creates the history table first so an unmigrated database does not error', async () => {
    const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-migrations-'));
    tempDirs.push(migrationsDir);

    const execute = vi.fn().mockResolvedValue([]);

    await rollbackLastMigration({ db: { execute } as any, migrationsFolder: migrationsDir });

    const createSchema = buildQuery(execute.mock.calls[0]?.[0]);
    const createTable = buildQuery(execute.mock.calls[1]?.[0]);
    expect(createSchema.sql).toContain('CREATE SCHEMA IF NOT EXISTS "drizzle"');
    expect(createTable.sql).toContain(
      'CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations"',
    );
  });
});

describe('applyMigrations extension SQLSTATE hints', () => {
  it('attaches managed-Postgres hint on SQLSTATE 42501 for CREATE EXTENSION and 42704 for gin_trgm_ops, not unrelated errors', async () => {
    const runWithError = async (sqlText: string, err: Error) => {
      const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plumbus-migrations-'));
      tempDirs.push(migrationsDir);
      writeMigrationFixture(migrationsDir, [{ tag: '0001_ext', sql: sqlText, when: 1000 }]);

      const tx = { execute: vi.fn().mockRejectedValueOnce(err) };
      const db = {
        execute: vi
          .fn()
          .mockResolvedValueOnce([]) // CREATE SCHEMA
          .mockResolvedValueOnce([]) // CREATE TABLE
          .mockResolvedValueOnce([]) // legacy table check
          .mockResolvedValueOnce([]), // applied hashes
        transaction: vi.fn(async (cb: (client: typeof tx) => Promise<void>) => cb(tx)),
      };
      return applyMigrations({ db: db as any, migrationsFolder: migrationsDir });
    };

    const permErr = Object.assign(new Error('permission denied'), { code: '42501' });
    await expect(
      runWithError('CREATE EXTENSION IF NOT EXISTS "pg_trgm";', permErr),
    ).rejects.toThrow(/managed PostgreSQL/);

    const missingOpErr = Object.assign(new Error('non-English locale message'), {
      cause: { code: '42704' },
    });
    await expect(
      runWithError(
        'CREATE INDEX "doc_body_gin" ON "doc" USING gin ("body" gin_trgm_ops);',
        missingOpErr,
      ),
    ).rejects.toThrow(/managed PostgreSQL/);

    const unrelatedErr = Object.assign(new Error('syntax error'), { code: '42601' });
    await expect(runWithError('CREATE TABLE "doc" ("id" uuid);', unrelatedErr)).rejects.not.toThrow(
      /managed PostgreSQL/,
    );
  });
});
