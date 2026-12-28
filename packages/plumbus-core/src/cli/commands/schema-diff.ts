import { is, sql } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

/** What `migrate push` would run, over every PostgreSQL schema the app's tables live in. */
export interface SchemaDiff {
  statementsToExecute: string[];
  hasDataLoss: boolean;
  warnings: string[];
  apply(): Promise<void>;
}

const PUBLIC = 'public';

const DROPS_A_SCHEMA = /^\s*DROP SCHEMA\s/;
/** drizzle-kit's warning for such a statement. */
const WARNS_OF_A_SCHEMA = / schema with \d+ tables/;

/** drizzle-kit's own statement for a changed column default. */
const SETS_DEFAULT =
  /^ALTER TABLE (?:"([^"]+)"\.)?"([^"]+)" ALTER COLUMN "([^"]+)" SET DEFAULT ('.*');?\s*$/s;

/**
 * drizzle-kit reads the default `'[]'::jsonb` back differently from how it writes it, and so
 * reports it as changed on every run.
 */
async function setsTheSameDefault(db: PostgresJsDatabase, statement: string): Promise<boolean> {
  const [, schema, table, column, wanted] = SETS_DEFAULT.exec(statement) ?? [];
  if (table === undefined) return false;
  const rows = (await db.execute(sql`
    SELECT column_default AS live FROM information_schema.columns
    WHERE table_schema = ${schema ?? PUBLIC} AND table_name = ${table} AND column_name = ${column}
  `)) as unknown as Array<{ live: string | null }>;
  const live = rows[0]?.live;
  return live === `${wanted}::jsonb` || live === `${wanted}::json`;
}

/** The definitions by PostgreSQL schema; what is not a table belongs to `public`. */
function bySchema(definitions: Record<string, unknown>): Map<string, Record<string, unknown>> {
  const groups = new Map<string, Record<string, unknown>>();
  for (const [name, definition] of Object.entries(definitions)) {
    const schema = is(definition, PgTable) ? (getTableConfig(definition).schema ?? PUBLIC) : PUBLIC;
    groups.set(schema, { ...groups.get(schema), [name]: definition });
  }
  return groups;
}

/**
 * Compare `definitions` with the live database, one PostgreSQL schema at a time. drizzle-kit
 * only looks at the schemas it is told about and never creates one, so without this the
 * framework's own schema (`core_plumbus`) is taken for empty on every run.
 *
 * In `public`, a table that is not defined counts as removed, as always. In any other schema
 * only the defined tables are looked at: the rest belongs to someone else.
 */
export async function diffSchemas(
  db: PostgresJsDatabase,
  definitions: Record<string, unknown>,
): Promise<SchemaDiff> {
  const { pushSchema } = await import('drizzle-kit/api');
  // drizzle-kit#5293: pushSchema expects execute() to return { rows }, but the postgres-js
  // driver returns the rows themselves.
  const bridge = { execute: async (query: never) => ({ rows: await db.execute(query) }) };

  const statements: string[] = [];
  const warnings: string[] = [];
  let hasDataLoss = false;
  for (const [schema, group] of bySchema(definitions)) {
    let tables: string[] | undefined;
    if (schema !== PUBLIC) {
      tables = Object.values(group).map((table) => getTableConfig(table as PgTable).name);
      const found = (await db.execute(
        sql`SELECT 1 FROM pg_namespace WHERE nspname = ${schema}`,
      )) as unknown as unknown[];
      if (found.length === 0) {
        statements.push(`CREATE SCHEMA IF NOT EXISTS "${schema.replaceAll('"', '""')}"`);
      }
    }
    const diff = await pushSchema(group, bridge as never, [schema], tables, undefined);
    // It lists every schema of the database, whatever the filter, and would drop those that
    // these definitions do not name: the framework's own, or another application's.
    const kept = diff.statementsToExecute.filter((statement) => !DROPS_A_SCHEMA.test(statement));
    for (const statement of kept) {
      if (!(await setsTheSameDefault(db, statement))) statements.push(statement);
    }
    const warned = diff.warnings.filter((warning) => !WARNS_OF_A_SCHEMA.test(warning));
    warnings.push(...warned);
    const onlySchemas = kept.length < diff.statementsToExecute.length && warned.length === 0;
    hasDataLoss ||= diff.hasDataLoss && !onlySchemas;
  }
  return {
    statementsToExecute: statements,
    hasDataLoss,
    warnings,
    async apply() {
      for (const statement of statements) await db.execute(sql.raw(statement));
    },
  };
}
