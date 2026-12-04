/**
 * A test's own schemas inside a shared test database. A suite that must not create a database of
 * its own per run (one kept test database per checkout, used by every suite) works in a schema it
 * creates for itself, points its session at it, and drops it at the end; a suite that needs the
 * whole database empty empties it from the inside. These helpers are the only place that DDL is
 * spelled, so an application's tests do not hand-roll schema namespacing.
 *
 * Every name is quoted ({@link quoteIdentifier}); nothing here is for production code paths
 * (package schemas are created by the migration runner).
 */
import { getTableName, type SQL, sql, type Table } from 'drizzle-orm';
import { quoteIdentifier } from '../tenancy/data-plane-provisioning.js';

/** Anything that runs a drizzle `SQL` statement: a connection's `db`, or a transaction. */
export interface TestSqlExecutor {
  execute(query: SQL): Promise<unknown>;
}

/** The statement {@link createTestSchema} runs (for a session that takes SQL text, such as `psql`'s input). */
export function createTestSchemaStatement(
  name: string,
  options: { readonly ifNotExists?: boolean; readonly authorization?: string } = {},
): string {
  const owner =
    options.authorization === undefined
      ? ''
      : ` AUTHORIZATION ${quoteIdentifier(options.authorization)}`;
  return `CREATE SCHEMA ${options.ifNotExists ? 'IF NOT EXISTS ' : ''}${quoteIdentifier(name)}${owner}`;
}

/** Creates schema `name`; `authorization` makes that role its owner. */
export async function createTestSchema(
  db: TestSqlExecutor,
  name: string,
  options: { readonly ifNotExists?: boolean; readonly authorization?: string } = {},
): Promise<void> {
  await db.execute(sql.raw(createTestSchemaStatement(name, options)));
}

/** The statement {@link dropTestSchema} runs (for a session that takes SQL text). */
export function dropTestSchemaStatement(
  name: string,
  options: { readonly ifExists?: boolean } = {},
): string {
  return `DROP SCHEMA ${options.ifExists === false ? '' : 'IF EXISTS '}${quoteIdentifier(name)} CASCADE`;
}

/** Drops schema `name` and everything in it. */
export async function dropTestSchema(
  db: TestSqlExecutor,
  name: string,
  options: { readonly ifExists?: boolean } = {},
): Promise<void> {
  await db.execute(sql.raw(dropTestSchemaStatement(name, options)));
}

/** Drops `name` if it exists and creates it again, empty. */
export async function recreateTestSchema(
  db: TestSqlExecutor,
  name: string,
  options: { readonly authorization?: string } = {},
): Promise<void> {
  await dropTestSchema(db, name);
  await createTestSchema(db, name, options);
}

/**
 * Empties the database the executor is connected to: every schema but PostgreSQL's own
 * (`pg_*`, `information_schema`) is dropped with its contents, and `public` is made again as a
 * new database has it (owned by the database owner, usable by everyone).
 */
export async function emptyTestDatabase(db: TestSqlExecutor): Promise<void> {
  const rows = (await db.execute(sql`SELECT nspname FROM pg_namespace
    WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema'`)) as unknown as
    | Array<{ nspname: string }>
    | { rows: Array<{ nspname: string }> };
  const schemas = Array.isArray(rows) ? rows : rows.rows;
  // IF EXISTS: a session still at work in the database may drop one of its own schemas meanwhile.
  for (const { nspname } of schemas) await dropTestSchema(db, nspname);
  await db.execute(sql.raw('CREATE SCHEMA public AUTHORIZATION pg_database_owner'));
  await db.execute(sql.raw('GRANT USAGE ON SCHEMA public TO PUBLIC'));
}

/** The statement that points a session's unqualified names at `schemas`, in order (for a `psql` session's input). */
export function testSearchPathStatement(schemas: readonly string[]): string {
  if (schemas.length === 0) throw new Error('a search path names at least one schema');
  return `SET search_path TO ${schemas.map(quoteIdentifier).join(', ')}`;
}

/** Points the executor's session (or, with `local`, its transaction) at `schemas`, in order. */
export async function setTestSearchPath(
  db: TestSqlExecutor,
  schemas: readonly string[],
  options: { readonly local?: boolean } = {},
): Promise<void> {
  const statement = testSearchPathStatement(schemas);
  await db.execute(sql.raw(options.local ? statement.replace(/^SET /, 'SET LOCAL ') : statement));
}

/** Makes `schemas`, in order, the default search path of every new session of `role`. */
export async function setTestRoleSearchPath(
  db: TestSqlExecutor,
  role: string,
  schemas: readonly string[],
): Promise<void> {
  if (schemas.length === 0) throw new Error('a search path names at least one schema');
  await db.execute(
    sql.raw(
      `ALTER ROLE ${quoteIdentifier(role)} SET search_path = ${schemas.map(quoteIdentifier).join(', ')}`,
    ),
  );
}

/**
 * The name of a framework table (`outboxTable`, `deadLetterTable`, `auditRecords`, …) as PostgreSQL
 * knows it, for a test that copies or empties the framework's tables in its own schema without
 * spelling their names itself.
 */
export function testTableName(table: Table): string {
  return getTableName(table);
}
