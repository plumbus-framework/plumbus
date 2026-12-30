import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import {
  type DriftReport,
  extractCreateTableNames,
  extractUnconditionalCreateTableNames,
  FRAMEWORK_TABLE_NAMES,
  formatDriftReport,
  inspectFrameworkDrift,
} from '../drift-inspector.js';

describe('FRAMEWORK_TABLE_NAMES', () => {
  it('contains all 22 framework table names', () => {
    expect(FRAMEWORK_TABLE_NAMES).toHaveLength(22);
    expect(FRAMEWORK_TABLE_NAMES).not.toContain('audit_outbox');
  });

  it('includes expected table names', () => {
    expect(FRAMEWORK_TABLE_NAMES).toContain('audit_records');
    expect(FRAMEWORK_TABLE_NAMES).toContain('job_executions');
    expect(FRAMEWORK_TABLE_NAMES).toContain('event_outbox');
    expect(FRAMEWORK_TABLE_NAMES).toContain('event_idempotency');
    expect(FRAMEWORK_TABLE_NAMES).toContain('event_dead_letter');
    expect(FRAMEWORK_TABLE_NAMES).toContain('flow_executions');
    expect(FRAMEWORK_TABLE_NAMES).toContain('flow_dead_letter');
    expect(FRAMEWORK_TABLE_NAMES).toContain('flow_schedules');
    expect(FRAMEWORK_TABLE_NAMES).toContain('flow_schedule_ticks');
    expect(FRAMEWORK_TABLE_NAMES).toContain('flow_start_intents');
    expect(FRAMEWORK_TABLE_NAMES).toContain('documents');
    expect(FRAMEWORK_TABLE_NAMES).toContain('document_chunks');
    expect(FRAMEWORK_TABLE_NAMES).toContain('execution_state');
    expect(FRAMEWORK_TABLE_NAMES).toContain('step_execution');
    expect(FRAMEWORK_TABLE_NAMES).toContain('wait_state');
    expect(FRAMEWORK_TABLE_NAMES).toContain('terminal_state');
    expect(FRAMEWORK_TABLE_NAMES).toContain('dispatch_outbox');
    expect(FRAMEWORK_TABLE_NAMES).toContain('side_effect_log');
    expect(FRAMEWORK_TABLE_NAMES).toContain('human_task');
    expect(FRAMEWORK_TABLE_NAMES).toContain('approval_request');
    expect(FRAMEWORK_TABLE_NAMES).toContain('approval_decision');
    expect(FRAMEWORK_TABLE_NAMES).toContain('request_idempotency');
  });
});

describe('extractUnconditionalCreateTableNames', () => {
  it('ignores CREATE TABLE IF NOT EXISTS, which cannot conflict', () => {
    const sql =
      'CREATE TABLE IF NOT EXISTS "event_outbox" (id uuid);\nCREATE TABLE "documents" (id uuid);';
    expect(extractUnconditionalCreateTableNames(sql)).toEqual(['documents']);
  });
});

describe('extractCreateTableNames', () => {
  it('extracts quoted table names', () => {
    const sql = 'CREATE TABLE "event_outbox" ("id" uuid PRIMARY KEY);';
    expect(extractCreateTableNames(sql)).toEqual(['event_outbox']);
  });

  it('extracts schema-qualified table names', () => {
    const sql = 'CREATE TABLE "core_plumbus"."execution_state" ("execution_id" text PRIMARY KEY);';
    expect(extractCreateTableNames(sql)).toEqual(['execution_state']);
  });

  it('extracts unquoted table names', () => {
    const sql = 'CREATE TABLE flow_executions (id uuid PRIMARY KEY);';
    expect(extractCreateTableNames(sql)).toEqual(['flow_executions']);
  });

  it('extracts multiple CREATE TABLE statements', () => {
    const sql = [
      'CREATE TABLE "event_outbox" ("id" uuid PRIMARY KEY);',
      '--> statement-breakpoint',
      'CREATE TABLE "flow_executions" ("id" uuid PRIMARY KEY);',
    ].join('\n');
    expect(extractCreateTableNames(sql)).toEqual(['event_outbox', 'flow_executions']);
  });

  it('handles IF NOT EXISTS syntax', () => {
    const sql = 'CREATE TABLE IF NOT EXISTS "audit_records" ("id" uuid PRIMARY KEY);';
    expect(extractCreateTableNames(sql)).toEqual(['audit_records']);
  });

  it('returns empty for SQL without CREATE TABLE', () => {
    const sql = 'ALTER TABLE "event_outbox" ADD COLUMN "new_col" text;';
    expect(extractCreateTableNames(sql)).toEqual([]);
  });

  it('handles mixed case CREATE TABLE keywords', () => {
    const sql = 'create table "documents" ("id" varchar PRIMARY KEY);';
    expect(extractCreateTableNames(sql)).toEqual(['documents']);
  });

  it('handles extra whitespace in CREATE TABLE', () => {
    const sql = 'CREATE   TABLE   "event_outbox"  ("id" uuid);';
    expect(extractCreateTableNames(sql)).toEqual(['event_outbox']);
  });
});

describe('formatDriftReport', () => {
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
    const report: DriftReport = {
      hasDrift: true,
      existingFrameworkTables: ['event_outbox'],
      missingFrameworkTables: [],
      tables: [
        {
          tableName: 'event_outbox',
          exists: true,
          columnDrifts: [{ column: 'correlation_id', kind: 'missing_in_db', expected: 'text' }],
        },
      ],
    };
    const output = formatDriftReport(report).join('\n');
    expect(output).toContain('correlation_id');
    expect(output).toContain('missing');
  });

  it('reports type mismatches', () => {
    const report: DriftReport = {
      hasDrift: true,
      existingFrameworkTables: ['event_outbox'],
      missingFrameworkTables: [],
      tables: [
        {
          tableName: 'event_outbox',
          exists: true,
          columnDrifts: [
            {
              column: 'retry_count',
              kind: 'type_mismatch',
              expected: 'text',
              actual: 'integer',
            },
          ],
        },
      ],
    };
    const output = formatDriftReport(report).join('\n');
    expect(output).toContain('retry_count');
    expect(output).toContain('type mismatch');
    expect(output).toContain('text');
    expect(output).toContain('integer');
  });

  it('reports extra columns in DB', () => {
    const report: DriftReport = {
      hasDrift: true,
      existingFrameworkTables: ['event_outbox'],
      missingFrameworkTables: [],
      tables: [
        {
          tableName: 'event_outbox',
          exists: true,
          columnDrifts: [{ column: 'extra_col', kind: 'extra_in_db', actual: 'text' }],
        },
      ],
    };
    const output = formatDriftReport(report).join('\n');
    expect(output).toContain('extra_col');
    expect(output).toContain('exists in DB but not in schema');
  });

  it('includes recovery instructions', () => {
    const report: DriftReport = {
      hasDrift: true,
      existingFrameworkTables: ['event_outbox'],
      missingFrameworkTables: [],
      tables: [
        {
          tableName: 'event_outbox',
          exists: true,
          columnDrifts: [{ column: 'x', kind: 'missing_in_db', expected: 'text' }],
        },
      ],
    };
    const output = formatDriftReport(report).join('\n');
    expect(output).toContain('Recovery');
    expect(output).toContain('plumbus migrate reconcile');
  });

  it('reports nullability mismatch', () => {
    const report: DriftReport = {
      hasDrift: true,
      existingFrameworkTables: ['flow_executions'],
      missingFrameworkTables: [],
      tables: [
        {
          tableName: 'flow_executions',
          exists: true,
          columnDrifts: [
            {
              column: 'status',
              kind: 'nullability_mismatch',
              expected: 'not null',
              actual: 'nullable',
            },
          ],
        },
      ],
    };
    const output = formatDriftReport(report).join('\n');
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

    // Per schema (public, core_plumbus): 1 query for the tables + 1 batched pg_attribute query.
    expect(db.execute).toHaveBeenCalledTimes(4);
    expect(report.existingFrameworkTables).toEqual([...FRAMEWORK_TABLE_NAMES]);
    expect(report.missingFrameworkTables).toEqual([]);
    expect(report.tables.map((t) => t.tableName)).toEqual([...FRAMEWORK_TABLE_NAMES]);

    const attrQueries = executedSql.filter((q) => q.sql.includes('pg_attribute'));
    expect(attrQueries).toHaveLength(2);
    for (const query of attrQueries) {
      expect(query.sql).toContain('c.relname AS table_name');
      expect(query.sql).toContain('c.relname IN (');
    }
    // Each table is looked up once, in the schema it is declared in.
    const lookups = attrQueries.map((q) => ({
      schema: q.params.at(-1),
      names: q.params.slice(0, -1),
    }));
    expect(lookups.map((l) => l.schema).sort()).toEqual(['core_plumbus', 'public']);
    expect(lookups.flatMap((l) => l.names).sort()).toEqual([...FRAMEWORK_TABLE_NAMES].sort());
    expect(lookups.find((l) => l.schema === 'core_plumbus')?.names).toContain('execution_state');
    expect(lookups.find((l) => l.schema === 'public')?.names).toContain('event_outbox');
  });

  it('skips pg_attribute query completely when no framework tables exist', async () => {
    const db = {
      execute: vi.fn(async () => []),
    };

    const report = await inspectFrameworkDrift(db as any, []);

    // The table list of each schema, and nothing else.
    expect(db.execute).toHaveBeenCalledTimes(2);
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

    // Two table lists, and one column query: only `public` has framework tables here.
    expect(db.execute).toHaveBeenCalledTimes(3);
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
