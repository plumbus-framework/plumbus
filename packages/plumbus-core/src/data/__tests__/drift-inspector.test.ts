import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  type DriftReport,
  type ColumnDrift,
  extractUnconditionalCreateTableNames,
  formatDriftReport,
  FRAMEWORK_TABLE_NAMES,
  inspectFrameworkDrift,
} from '../drift-inspector.js';

describe('extractUnconditionalCreateTableNames', () => {
  it('ignores CREATE TABLE IF NOT EXISTS, which cannot conflict', () => {
    const sql =
      'CREATE TABLE IF NOT EXISTS "event_outbox" (id uuid);\nCREATE TABLE "documents" (id uuid);';
    expect(extractUnconditionalCreateTableNames(sql)).toEqual(['documents']);
  });

  it('extracts quoted table names', () => {
    const sql = 'CREATE TABLE "event_outbox" ("id" uuid PRIMARY KEY);';
    expect(extractUnconditionalCreateTableNames(sql)).toEqual(['event_outbox']);
  });

  it('extracts unquoted table names', () => {
    const sql = 'CREATE TABLE flow_executions (id uuid PRIMARY KEY);';
    expect(extractUnconditionalCreateTableNames(sql)).toEqual(['flow_executions']);
  });

  it('extracts multiple CREATE TABLE statements', () => {
    const sql = [
      'CREATE TABLE "event_outbox" ("id" uuid PRIMARY KEY);',
      '--> statement-breakpoint',
      'CREATE TABLE "flow_executions" ("id" uuid PRIMARY KEY);',
    ].join('\n');
    expect(extractUnconditionalCreateTableNames(sql)).toEqual(['event_outbox', 'flow_executions']);
  });

  it('returns empty for SQL without CREATE TABLE', () => {
    const sql = 'ALTER TABLE "event_outbox" ADD COLUMN "new_col" text;';
    expect(extractUnconditionalCreateTableNames(sql)).toEqual([]);
  });

  it('handles mixed case CREATE TABLE keywords', () => {
    const sql = 'create table "documents" ("id" varchar PRIMARY KEY);';
    expect(extractUnconditionalCreateTableNames(sql)).toEqual(['documents']);
  });

  it('handles extra whitespace in CREATE TABLE', () => {
    const sql = 'CREATE   TABLE   "event_outbox"  ("id" uuid);';
    expect(extractUnconditionalCreateTableNames(sql)).toEqual(['event_outbox']);
  });
});

describe('formatDriftReport', () => {
  function formatTable(tableName: string, columnDrifts: ColumnDrift[]) {
    return formatDriftReport({
      hasDrift: true,
      existingFrameworkTables: [tableName],
      missingFrameworkTables: [],
      tables: [{ tableName, exists: true, columnDrifts }],
    }).join('\n');
  }

  it('lists pre-existing framework tables', () => {
    const report: DriftReport = {
      hasDrift: false,
      existingFrameworkTables: ['event_outbox', 'flow_executions'],
      missingFrameworkTables: [],
      tables: [
        { tableName: 'event_outbox', exists: true, columnDrifts: [] },
        { tableName: 'flow_executions', exists: true, columnDrifts: [] },
      ],
    };
    const lines = formatDriftReport(report);
    expect(lines[0]).toContain('event_outbox');
    expect(lines[0]).toContain('flow_executions');
  });

  it('reports missing columns', () => {
    const output = formatTable('event_outbox', [
      { column: 'correlation_id', kind: 'missing_in_db', expected: 'text' },
    ]);
    expect(output).toContain('correlation_id');
    expect(output).toContain('missing');
  });

  it('reports type mismatches', () => {
    const output = formatTable('event_outbox', [
      {
        column: 'retry_count',
        kind: 'type_mismatch',
        expected: 'text',
        actual: 'integer',
      },
    ]);
    expect(output).toContain('retry_count');
    expect(output).toContain('type mismatch');
    expect(output).toContain('text');
    expect(output).toContain('integer');
  });

  it('reports extra columns in DB', () => {
    const output = formatTable('event_outbox', [
      { column: 'extra_col', kind: 'extra_in_db', actual: 'text' },
    ]);
    expect(output).toContain('extra_col');
    expect(output).toContain('exists in DB but not in schema');
  });

  it('includes recovery instructions', () => {
    const output = formatTable('event_outbox', [
      { column: 'x', kind: 'missing_in_db', expected: 'text' },
    ]);
    expect(output).toContain('Recovery');
    expect(output).toContain('plumbus migrate reconcile');
  });

  it('reports nullability mismatch', () => {
    const output = formatTable('flow_executions', [
      {
        column: 'status',
        kind: 'nullability_mismatch',
        expected: 'not null',
        actual: 'nullable',
      },
    ]);
    expect(output).toContain('status');
    expect(output).toContain('nullability');
  });
});

describe('inspectFrameworkDrift', () => {
  it('fetches all existing framework table columns in a single batched pg_attribute query', async () => {
    const dialect = new PgDialect();
    const executedSql: Array<{ sql: string; params: unknown[] }> = [];

    const db = {
      execute: vi.fn(async (query: any) => {
        const compiled = dialect.sqlToQuery(query);
        executedSql.push(compiled);
        if (compiled.sql.includes('information_schema.tables')) {
          return FRAMEWORK_TABLE_NAMES.map((name) => ({ table_name: name }));
        }
        return FRAMEWORK_TABLE_NAMES.map((name) => ({
          table_name: name,
          column_name: 'id',
          data_type: 'uuid',
          is_nullable: false,
        }));
      }),
    };

    const report = await inspectFrameworkDrift(db as any, []);

    // 1 query for information_schema.tables + 1 batched pg_attribute query = 2 total (not 12)
    expect(db.execute).toHaveBeenCalledTimes(2);
    expect(report.existingFrameworkTables).toEqual([...FRAMEWORK_TABLE_NAMES]);
    expect(report.missingFrameworkTables).toEqual([]);
    expect(report.tables.map((t) => t.tableName)).toEqual([...FRAMEWORK_TABLE_NAMES]);

    const attrQuery = executedSql[1];
    expect(attrQuery).toBeDefined();
    expect(attrQuery?.sql).toContain('c.relname AS table_name');
    expect(attrQuery?.sql).toContain('c.relname IN (');
    expect(attrQuery?.params).toEqual([...FRAMEWORK_TABLE_NAMES, 'public']);
  });

  it('skips pg_attribute query completely when no framework tables exist', async () => {
    const db = {
      execute: vi.fn(async () => []),
    };

    const report = await inspectFrameworkDrift(db as any, []);

    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(report.hasDrift).toBe(false);
    expect(report.existingFrameworkTables).toEqual([]);
    expect(report.missingFrameworkTables).toEqual([...FRAMEWORK_TABLE_NAMES]);
    expect(report.tables.every((t) => !t.exists && t.columnDrifts.length === 0)).toBe(true);
  });

  it('detects missing, extra, type, and nullability drifts per table from batched results', async () => {
    const dialect = new PgDialect();
    const db = {
      execute: vi.fn(async (query: any) => {
        const compiled = dialect.sqlToQuery(query);
        if (compiled.sql.includes('information_schema.tables')) {
          return [{ table_name: 'event_outbox' }, { table_name: 'documents' }];
        }
        return [
          {
            table_name: 'event_outbox',
            column_name: 'id',
            data_type: 'text', // type_mismatch (expected uuid)
            is_nullable: true, // nullability_mismatch (expected not null)
          },
          {
            table_name: 'event_outbox',
            column_name: 'legacy_extra',
            data_type: 'text', // extra_in_db
            is_nullable: true,
          },
          {
            table_name: 'documents',
            column_name: 'id',
            data_type: 'uuid',
            is_nullable: false,
          },
        ];
      }),
    };

    const report = await inspectFrameworkDrift(db as any, []);

    expect(db.execute).toHaveBeenCalledTimes(2);
    expect(report.hasDrift).toBe(true);
    expect(report.existingFrameworkTables).toEqual(['event_outbox', 'documents']);
    expect(report.missingFrameworkTables).not.toContain('event_outbox');
    expect(report.missingFrameworkTables).not.toContain('documents');

    const outbox = report.tables.find((t) => t.tableName === 'event_outbox');
    expect(outbox?.exists).toBe(true);
    expect(outbox?.columnDrifts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ column: 'id', kind: 'type_mismatch', actual: 'text' }),
        expect.objectContaining({
          column: 'id',
          kind: 'nullability_mismatch',
          expected: 'not null',
          actual: 'nullable',
        }),
        expect.objectContaining({ column: 'legacy_extra', kind: 'extra_in_db' }),
        expect.objectContaining({ kind: 'missing_in_db' }),
      ]),
    );
  });
});
