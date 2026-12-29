import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { sql } from 'drizzle-orm';
import { getTableName, is } from 'drizzle-orm';
import type { PgTableWithColumns } from 'drizzle-orm/pg-core';
import { PgTable } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { documentChunksTable, documentsTable } from '../ai/rag/schema.js';
import { auditRecords } from '../audit/schema.js';
import { DataValidationError } from '../errors/index.js';
import { deadLetterTable, idempotencyTable, outboxTable } from '../events/outbox.js';
import {
  flowDeadLetterTable,
  flowExecutionsTable,
  flowSchedulesTable,
  flowScheduleTicksTable,
} from '../flows/schema.js';
import { jobExecutionsTable } from '../jobs/schema.js';
import type { EntityDefinition } from '../types/entity.js';
import { generateDrizzleSchema } from './schema-generator.js';

export interface MigrationConfig {
  db: PostgresJsDatabase;
  migrationsFolder: string;
}

// ── Pending Migration Reader ──

interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

export interface PendingMigration {
  tag: string;
  hash: string;
  statements: string[];
  rawSql: string;
  folderMillis: number;
}

export interface MigrationApplyResult {
  applied: number;
  tags: string[];
}

export interface MigrationReconcileResult {
  adopted: number;
  alreadyApplied: number;
  adoptedTags: string[];
}

function readMigrationJournalEntries(migrationsFolder: string): JournalEntry[] {
  const journalPath = path.join(migrationsFolder, 'meta', '_journal.json');
  if (!fs.existsSync(journalPath)) {
    throw new Error(`Can't find meta/_journal.json in ${migrationsFolder}`);
  }
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf-8')) as {
    entries: JournalEntry[];
  };

  return journal.entries;
}

function readJournalMigrations(migrationsFolder: string): PendingMigration[] {
  const journalEntries = readMigrationJournalEntries(migrationsFolder);

  return journalEntries.map((entry) => {
    const sqlPath = path.join(migrationsFolder, `${entry.tag}.sql`);
    if (!fs.existsSync(sqlPath)) {
      throw new Error(`Missing migration file: ${sqlPath}`);
    }

    const rawSql = fs.readFileSync(sqlPath, 'utf-8');
    const hash = crypto.createHash('sha256').update(rawSql).digest('hex');
    const statements = entry.breakpoints
      ? rawSql
          .split('--> statement-breakpoint')
          .map((statement) => statement.trim())
          .filter(Boolean)
      : [rawSql];

    return {
      tag: entry.tag,
      hash,
      statements,
      rawSql,
      folderMillis: entry.when,
    };
  });
}

async function ensureMigrationsTable(db: PostgresJsDatabase) {
  // Keep tracking metadata in the `drizzle` schema (stock Drizzle's default)
  // so it stays out of `public` and the location is deterministic across
  // sessions regardless of search_path.
  await db.execute(sql`CREATE SCHEMA IF NOT EXISTS "drizzle"`);
  await db.execute(
    sql`CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
      id SERIAL PRIMARY KEY,
      hash TEXT NOT NULL,
      created_at BIGINT
    )`,
  );
  const hasLegacyHistory = await legacyPublicMigrationsTableExists(db);
  if (hasLegacyHistory) await adoptLegacyPublicMigrationHistory(db);
  return { hasLegacyHistory };
}

/**
 * Copy migration history from the legacy `public.__drizzle_migrations` table
 * when projects move tracking into the `drizzle` schema. Idempotent: only
 * copies missing occurrences, including repeated SQL and nullable timestamps.
 *
 * The legacy table is checked in application code first — PostgreSQL still
 * errors on `FROM public.__drizzle_migrations` when the relation is missing,
 * even if the statement includes an `information_schema` guard.
 */
async function legacyPublicMigrationsTableExists(db: PostgresJsDatabase): Promise<boolean> {
  const rows = (await db.execute(sql`
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_name = '__drizzle_migrations'
    LIMIT 1
  `)) as unknown as unknown[];

  return rows.length > 0;
}

async function adoptLegacyPublicMigrationHistory(db: PostgresJsDatabase): Promise<void> {
  // Preserve legacy id order within timestamp ties, including null timestamps.
  // Each existing copy covers the earliest occurrence of its hash/time pair.
  await db.execute(sql`
    WITH legacy AS (
      SELECT id, hash, created_at,
             row_number() OVER (PARTITION BY hash, created_at ORDER BY id) AS occurrence
      FROM "public"."__drizzle_migrations"
    ), copied AS (
      SELECT hash, created_at, count(*) AS copies
      FROM "drizzle"."__drizzle_migrations"
      GROUP BY hash, created_at
    )
    INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at)
    SELECT legacy.hash, legacy.created_at
    FROM legacy
    LEFT JOIN copied ON copied.hash = legacy.hash
      AND copied.created_at IS NOT DISTINCT FROM legacy.created_at
    WHERE legacy.occurrence > coalesce(copied.copies, 0)
    ORDER BY legacy.created_at ASC NULLS FIRST, legacy.id
  `);
}

interface AppliedMigration {
  id: number;
  hash: string;
  created_at: string | number | bigint | null;
}

async function readMigrationHistory(db: PostgresJsDatabase): Promise<AppliedMigration[]> {
  return (await db.execute(
    sql`SELECT id, hash, created_at FROM "drizzle"."__drizzle_migrations"
        ORDER BY created_at DESC NULLS LAST, id DESC`,
  )) as unknown as AppliedMigration[];
}

// Drizzle records the journal's "when" in created_at. Each history row covers
// one occurrence. Rows arrive newest first, so pop consumes ties in id order.
function matchMigrationHistory(journal: PendingMigration[], history: AppliedMigration[]) {
  // Reserve exact matches before assigning legacy or retimestamped rows.
  // Otherwise an earlier gap could consume a later occurrence of the same SQL.
  const exact = new Map<string, AppliedMigration[]>();
  for (const row of history) {
    if (row.created_at == null) continue;
    const key = `${row.hash}:${row.created_at}`;
    const rows = exact.get(key) ?? [];
    rows.push(row);
    exact.set(key, rows);
  }

  const unmatched = new Set(history);
  let latestTag: string | null = null;
  const gaps = journal.filter((migration) => {
    const row = exact.get(`${migration.hash}:${migration.folderMillis}`)?.pop();
    if (!row) return true;
    unmatched.delete(row);
    if (row === history[0]) latestTag = migration.tag;
    return false;
  });

  const byHash = new Map<string, AppliedMigration[]>();
  for (const row of unmatched) {
    const rows = byHash.get(row.hash) ?? [];
    rows.push(row);
    byHash.set(row.hash, rows);
  }
  const pending = gaps.filter((migration) => {
    const row = byHash.get(migration.hash)?.pop();
    if (!row) return true;
    if (row === history[0]) latestTag = migration.tag;
    return false;
  });
  return { pending, latestTag };
}

async function readMigrationPlan({ db, migrationsFolder }: MigrationConfig) {
  const journal = readJournalMigrations(migrationsFolder);
  await ensureMigrationsTable(db);
  const history = await readMigrationHistory(db);
  const { pending } = matchMigrationHistory(journal, history);
  return { journal, pending };
}

/** List pending entries, including gaps that need review before reconciliation. */
export async function readPendingMigrations(config: MigrationConfig): Promise<PendingMigration[]> {
  return (await readMigrationPlan(config)).pending;
}

// Older runners skipped repeated SQL by hash. Replaying it out of order can
// undo later backfills. Leave history inspection and reconciliation available.
function assertSafeReplay(journal: PendingMigration[], pending: PendingMigration[]): void {
  if (pending.length === journal.length) return;
  const missing = new Set(pending);
  const counts = new Map<string, number>();
  let lastAppliedIndex = -1;
  for (const [index, entry] of journal.entries()) {
    counts.set(entry.hash, (counts.get(entry.hash) ?? 0) + 1);
    if (!missing.has(entry)) lastAppliedIndex = index;
  }
  const skipped = journal
    .slice(0, lastAppliedIndex)
    .filter((entry) => missing.has(entry) && (counts.get(entry.hash) ?? 0) > 1)
    .map((entry) => entry.tag);
  if (skipped.length > 0) {
    throw new DataValidationError(
      `Refusing to replay repeated migration(s) ${skipped.join(', ')} out of order. ` +
        `Later migration ${journal[lastAppliedIndex]?.tag} is already applied. ` +
        'Review the schema and data before using `plumbus migrate reconcile` to adopt pending history.',
    );
  }
}

function extractPgErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const nested = (cause as { code?: unknown }).code;
    if (typeof nested === 'string') return nested;
  }
  return undefined;
}

/**
 * Apply pending migrations from the migrations folder.
 *
 * Each migration runs inside a transaction. On failure, the error includes
 * the migration tag, statement index, and a SQL preview for diagnostics.
 */
export async function applyMigrations(config: MigrationConfig): Promise<MigrationApplyResult> {
  const { journal, pending } = await readMigrationPlan(config);

  if (pending.length === 0) {
    return { applied: 0, tags: [] };
  }

  assertSafeReplay(journal, pending);
  const appliedTags: string[] = [];
  for (const migration of pending) {
    await config.db.transaction(async (tx) => {
      for (let i = 0; i < migration.statements.length; i++) {
        const stmt = migration.statements[i] ?? '';
        try {
          await tx.execute(sql.raw(stmt));
        } catch (stmtErr) {
          const preview = stmt.length > 200 ? `${stmt.slice(0, 200)}...` : stmt;
          const errMessage = stmtErr instanceof Error ? stmtErr.message : String(stmtErr);
          const pgCode = extractPgErrorCode(stmtErr);
          const isCreateExtension = /^\s*CREATE\s+EXTENSION\b/i.test(stmt);
          const usesExtensionOpclass = /\b(?:gin|gist)_trgm_ops\b/i.test(stmt);
          const needsExtensionHint =
            (isCreateExtension &&
              (pgCode === '42501' || pgCode === '0A000' || pgCode === '42704')) ||
            (usesExtensionOpclass && pgCode === '42704');
          const extensionHint = needsExtensionHint
            ? '\n  Hint: On managed PostgreSQL (RDS, Cloud SQL, Supabase, Neon), a privileged role may need to pre-install the required extension (e.g. `CREATE EXTENSION IF NOT EXISTS "pg_trgm";`) and ensure its schema is on `search_path`.'
            : '';
          throw new Error(
            `Migration "${migration.tag}" failed at statement ${i + 1}/${migration.statements.length}:\n` +
              `  SQL: ${preview}\n` +
              `  Error: ${errMessage}${extensionHint}`,
          );
        }
      }
      await tx.execute(
        sql`INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES (${migration.hash}, ${migration.folderMillis})`,
      );
    });
    appliedTags.push(migration.tag);
  }

  return { applied: appliedTags.length, tags: appliedTags };
}

/**
 * Reconcile migration history by marking journal migrations as applied
 * without executing schema changes. Intended for adoption/recovery when
 * the live database already matches the current Plumbus schema.
 */
export async function reconcileMigrationHistory(
  config: MigrationConfig,
): Promise<MigrationReconcileResult> {
  const { journal: journalMigrations, pending: missingMigrations } =
    await readMigrationPlan(config);

  if (missingMigrations.length === 0) {
    return {
      adopted: 0,
      alreadyApplied: journalMigrations.length,
      adoptedTags: [],
    };
  }

  await config.db.transaction(async (tx) => {
    for (const migration of missingMigrations) {
      await tx.execute(
        sql`INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at)
            VALUES (${migration.hash}, ${migration.folderMillis})`,
      );
    }
  });

  return {
    adopted: missingMigrations.length,
    alreadyApplied: journalMigrations.length - missingMigrations.length,
    adoptedTags: missingMigrations.map((migration) => migration.tag),
  };
}

/**
 * Collect all Drizzle table schemas from entity definitions,
 * plus framework-internal tables (e.g. audit_records).
 * Used by drizzle-kit config to introspect the schema for migration generation.
 */
export function collectSchemas(
  entities: EntityDefinition[],
  extraSchemas?: Record<string, unknown>,
): Record<string, PgTableWithColumns<any>> {
  const schemas: Record<string, PgTableWithColumns<any>> = {};
  const tableNames = new Set<string>();

  for (const entity of entities) {
    const table = generateDrizzleSchema(entity);
    schemas[entity.name] = table;
    tableNames.add(getTableName(table));
  }
  // Framework-internal tables
  schemas.__audit_records = auditRecords as unknown as PgTableWithColumns<any>;
  tableNames.add(getTableName(auditRecords));
  // Event outbox tables
  schemas.__event_outbox = outboxTable as unknown as PgTableWithColumns<any>;
  tableNames.add(getTableName(outboxTable));
  schemas.__event_idempotency = idempotencyTable as unknown as PgTableWithColumns<any>;
  tableNames.add(getTableName(idempotencyTable));
  schemas.__event_dead_letter = deadLetterTable as unknown as PgTableWithColumns<any>;
  tableNames.add(getTableName(deadLetterTable));
  // Flow tables
  schemas.__flow_executions = flowExecutionsTable as unknown as PgTableWithColumns<any>;
  tableNames.add(getTableName(flowExecutionsTable));
  schemas.__flow_dead_letter = flowDeadLetterTable as unknown as PgTableWithColumns<any>;
  tableNames.add(getTableName(flowDeadLetterTable));
  schemas.__flow_schedule_ticks = flowScheduleTicksTable as unknown as PgTableWithColumns<any>;
  tableNames.add(getTableName(flowScheduleTicksTable));
  schemas.__flow_schedules = flowSchedulesTable as unknown as PgTableWithColumns<any>;
  tableNames.add(getTableName(flowSchedulesTable));
  schemas.__job_executions = jobExecutionsTable as unknown as PgTableWithColumns<any>;
  tableNames.add(getTableName(jobExecutionsTable));
  // RAG tables
  schemas.__documents = documentsTable as unknown as PgTableWithColumns<any>;
  tableNames.add(getTableName(documentsTable));
  schemas.__document_chunks = documentChunksTable as unknown as PgTableWithColumns<any>;
  tableNames.add(getTableName(documentChunksTable));

  if (extraSchemas) {
    for (const [snapshotKey, table] of Object.entries(extraSchemas)) {
      if (!is(table, PgTable)) {
        continue;
      }
      const pgTable = table as PgTableWithColumns<any>;
      const tableName = getTableName(pgTable);
      if (tableNames.has(tableName)) {
        throw new Error(
          `Migration schema collision: table '${tableName}' is defined by both framework/entity schemas and extra schema '${snapshotKey}'`,
        );
      }
      schemas[`ext_${snapshotKey}`] = pgTable;
      tableNames.add(tableName);
    }
  }

  return schemas;
}

// ── Migration History Tracking ──

export interface MigrationRecord {
  id: number;
  name: string;
  appliedAt: string;
  sql: string;
}

export interface MigrationRollbackResult {
  /** Journal tag when it resolves, otherwise the recorded hash. Null when nothing was rolled back. */
  rolledBack: string | null;
  /** sha256 of the migration SQL, as recorded in the history table. */
  hash: string | null;
  /** Journal tag for `hash`, or null when the migration file is no longer present. */
  tag: string | null;
  status: 'rolled_back' | 'no_migrations';
}

/**
 * Roll back the last applied migration by deleting its row from the migration
 * history table, so `applyMigrations` treats it as pending again.
 *
 * This does **not** execute reverse DDL: Drizzle generates no down-migrations,
 * so tables, columns, and indexes the migration created stay in place. Drop or
 * restore those manually when the schema itself has to change.
 *
 * For safety, rollback is limited to one migration at a time.
 */
export async function rollbackLastMigration(
  config: MigrationConfig,
): Promise<MigrationRollbackResult> {
  const { db, migrationsFolder } = config;

  // Creates the history table when absent, so a database that has never been
  // migrated reports `no_migrations` instead of erroring on a missing relation.
  const { hasLegacyHistory } = await ensureMigrationsTable(db);

  const rows = await readMigrationHistory(db);
  const lastMigration = rows[0];
  if (!lastMigration) {
    return { rolledBack: null, hash: null, tag: null, status: 'no_migrations' };
  }

  let tag: string | null = null;
  try {
    tag = matchMigrationHistory(readJournalMigrations(migrationsFolder), rows).latestTag;
  } catch {
    // History may outlive the journal or SQL files. Roll back by id regardless.
  }

  // Delete by id, not hash — a hash can legitimately repeat across rows and
  // must not take unrelated history with it.
  const remove = sql`DELETE FROM "drizzle"."__drizzle_migrations" WHERE id = ${lastMigration.id}`;
  if (hasLegacyHistory) {
    // Guard the delete itself. Adoption would restore this occurrence unless
    // there are more local copies than legacy copies of the same hash/time.
    const pair = sql`hash = ${lastMigration.hash} AND created_at IS NOT DISTINCT FROM ${lastMigration.created_at}`;
    const deleted = await db.execute(sql`${remove}
      AND (SELECT count(*) FROM "drizzle"."__drizzle_migrations" WHERE ${pair})
        > (SELECT count(*) FROM "public"."__drizzle_migrations" WHERE ${pair})
      RETURNING id`);
    if (deleted.length === 0) {
      throw new DataValidationError(
        `Cannot roll back ${tag ?? lastMigration.hash}: adoption from public.__drizzle_migrations would restore it. ` +
          'Complete the legacy history cutover before retrying.',
      );
    }
  } else {
    await db.execute(remove);
  }

  return {
    rolledBack: tag ?? lastMigration.hash,
    hash: lastMigration.hash,
    tag,
    status: 'rolled_back',
  };
}
