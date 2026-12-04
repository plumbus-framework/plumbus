import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { pgTable, text } from 'drizzle-orm/pg-core';
import {
  createTestSchema,
  dropTestSchema,
  emptyTestDatabase,
  recreateTestSchema,
  setTestRoleSearchPath,
  setTestSearchPath,
  testSearchPathStatement,
  testTableName,
} from '../schemas.js';

const dialect = new PgDialect();
function recorder(rows: Array<{ nspname: string }> = []) {
  const statements: string[] = [];
  return {
    statements,
    db: {
      execute: async (query: SQL) => {
        statements.push(dialect.sqlToQuery(query).sql);
        return rows;
      },
    },
  };
}

describe("a test's own schemas", () => {
  it('creates, drops and recreates a schema under a quoted name', async () => {
    const { db, statements } = recorder();
    await createTestSchema(db, 'qvt_a"b', { ifNotExists: true, authorization: 'owner role' });
    await dropTestSchema(db, 'qvt_a"b');
    await recreateTestSchema(db, 'qvt_c');
    expect(statements).toEqual([
      'CREATE SCHEMA IF NOT EXISTS "qvt_a""b" AUTHORIZATION "owner role"',
      'DROP SCHEMA IF EXISTS "qvt_a""b" CASCADE',
      'DROP SCHEMA IF EXISTS "qvt_c" CASCADE',
      'CREATE SCHEMA "qvt_c"',
    ]);
  });

  it('empties a database: every schema of its own dropped, public made again', async () => {
    const { db, statements } = recorder([{ nspname: 'public' }, { nspname: 'pkg_x' }]);
    await emptyTestDatabase(db);
    expect(statements.slice(1)).toEqual([
      'DROP SCHEMA IF EXISTS "public" CASCADE',
      'DROP SCHEMA IF EXISTS "pkg_x" CASCADE',
      'CREATE SCHEMA public AUTHORIZATION pg_database_owner',
      'GRANT USAGE ON SCHEMA public TO PUBLIC',
    ]);
  });

  it('points a session or a transaction at its schemas', async () => {
    const { db, statements } = recorder();
    expect(testSearchPathStatement(['own', 'public'])).toBe('SET search_path TO "own", "public"');
    await setTestSearchPath(db, ['own'], { local: true });
    expect(statements).toEqual(['SET LOCAL search_path TO "own"']);
    expect(() => testSearchPathStatement([])).toThrow();
  });

  it("sets a role's default search path and names a framework table", async () => {
    const { db, statements } = recorder();
    await setTestRoleSearchPath(db, 'run role', ['run role', 'public']);
    expect(statements).toEqual(['ALTER ROLE "run role" SET search_path = "run role", "public"']);
    expect(testTableName(pgTable('event_outbox', { id: text('id') }))).toBe('event_outbox');
  });
});
