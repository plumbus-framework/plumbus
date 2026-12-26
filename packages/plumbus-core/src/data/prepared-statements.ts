// ── Prepared Statements ──
// postgres.js prepares tagged-template queries, but not `sql.unsafe(text, params)`, which is
// what Drizzle calls for every query it builds. Such a query takes two round trips each time:
// one to parse the text and learn its parameter types, one to run it. Prepared under a name,
// a statement the connection already knows runs in one.
//
// Key export: usePreparedStatements (opt-in: `database.preparedStatements` for the main pool,
// `openDataPlaneConnection({ preparedStatements: true })` for a tenant data plane).

import type postgres from 'postgres';

/** Distinct statements one pool prepares, so also the most one of its connections keeps. */
export const MAX_PREPARED_STATEMENTS = 500;

/** A longer text (a bulk insert, mostly) is never prepared: its parse tree stays on the server. */
export const MAX_PREPARED_STATEMENT_LENGTH = 16_384;

/**
 * Session settings of a pool with prepared statements. Without `force_custom_plan` PostgreSQL
 * may switch a prepared statement to one plan for all parameter values, which can miss a
 * partial index and is wrong for skewed values. With it every execution is planned for its
 * own values, as an unprepared query is.
 */
export const PREPARED_STATEMENT_SETTINGS = { plan_cache_mode: 'force_custom_plan' } as const;

/** Texts remembered after one use, per statement the pool may prepare, before starting over. */
const SEEN_ONCE_FACTOR = 4;

type Unsafe = (text: string, args?: unknown, options?: unknown) => unknown;
type Scope = (sql: postgres.TransactionSql) => unknown;

/** Mirrors the type postgres.js infers for a parameter: it keeps a statement per text and types. */
function parameterType(value: unknown): number {
  if (value instanceof Date) return 1184;
  if (value instanceof Uint8Array) return 17;
  if (typeof value === 'boolean') return 16;
  if (typeof value === 'bigint') return 20;
  if (Array.isArray(value)) return parameterType(value[0]);
  if (typeof value === 'object' && value !== null && 'type' in value) return Number(value.type);
  return 0;
}

/**
 * Decides which statements a pool prepares: one seen for the second time, up to `limit`.
 * A text that is built once (an unusual filter, an inlined value) then never takes a place,
 * and the server memory a connection spends on statements stays bounded.
 */
export function createStatementAdmission(
  limit: number = MAX_PREPARED_STATEMENTS,
): (text: string, args: readonly unknown[]) => boolean {
  const prepared = new Set<string>();
  const seenOnce = new Set<string>();
  return (text, args) => {
    if (text.length > MAX_PREPARED_STATEMENT_LENGTH) return false;
    const key = `${args.map(parameterType).join()} ${text}`;
    if (prepared.has(key)) return true;
    if (prepared.size >= limit) return false;
    if (seenOnce.delete(key)) {
      prepared.add(key);
      return true;
    }
    if (seenOnce.size >= limit * SEEN_ONCE_FACTOR) seenOnce.clear();
    seenOnce.add(key);
    return false;
  };
}

/**
 * Makes `client` run repeated parameterised `unsafe` queries, in and out of transactions, as
 * named prepared statements. Changes the client in place and returns it.
 *
 * Reserved connections (`client.reserve()`, which migrations use) are left alone.
 */
export function usePreparedStatements<T extends postgres.Sql>(client: T, limit?: number): T {
  const admit = createStatementAdmission(limit);

  const prepareUnsafe = (sql: { unsafe: unknown }): void => {
    const unsafe = sql.unsafe as Unsafe;
    sql.unsafe = (text: string, args?: unknown, options?: unknown): unknown => {
      if (!Array.isArray(args) || args.length === 0 || !admit(text, args)) {
        // postgres.js reads the argument count, so an absent argument stays absent.
        if (options !== undefined) return unsafe(text, args, options);
        return args === undefined ? unsafe(text) : unsafe(text, args);
      }
      return unsafe(text, args, {
        ...(options as object | undefined),
        prepare: true,
        // The driver sends further queries down a connection that is running a prepared
        // statement, where they wait behind it. `false` marks the connection as taken, as it
        // is for an unprepared query, so they go to the first free one.
        onexecute: () => false,
      });
    };
  };

  const prepareScope =
    (run: Scope): Scope =>
    (sql) => {
      prepareUnsafe(sql);
      const savepoint = sql.savepoint.bind(sql) as (...args: unknown[]) => unknown;
      (sql as { savepoint: unknown }).savepoint = (...args: unknown[]) =>
        savepoint(...wrapLast(args));
      return run(sql);
    };

  // `begin(options?, fn)` and `savepoint(name?, fn)` both take the callback last.
  const wrapLast = (args: unknown[]): unknown[] => {
    const run = args.at(-1);
    return typeof run === 'function' ? [...args.slice(0, -1), prepareScope(run as Scope)] : args;
  };

  prepareUnsafe(client);
  const begin = client.begin.bind(client) as (...args: unknown[]) => unknown;
  (client as { begin: unknown }).begin = (...args: unknown[]) => begin(...wrapLast(args));
  return client;
}
