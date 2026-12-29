import { describe, expect, it } from 'vitest';
import {
  type DriftReport,
  type ColumnDrift,
  extractUnconditionalCreateTableNames,
  formatDriftReport,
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
