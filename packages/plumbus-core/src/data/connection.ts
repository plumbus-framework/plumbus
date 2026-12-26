import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import type { DatabaseConfig } from '../types/config.js';
import { PREPARED_STATEMENT_SETTINGS, usePreparedStatements } from './prepared-statements.js';

/** Typed database handle for CLI and server bootstrap (M3). */
export interface DatabaseConnection {
  db: PostgresJsDatabase;
  /** Live postgres.js client; omitted when tests inject `db` only. */
  sql?: postgres.Sql;
}

/** The postgres.js options every framework connection built from `config.database` shares. */
export interface PostgresConnectionOptions {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  ssl?: boolean;
  /** Maximum pool size forwarded from `config.database.poolSize` when `poolEnforce` is true. */
  max?: number;
  /** Idle connection timeout in seconds (forwarded from `poolIdleTimeoutSec` when `poolEnforce` is true). */
  idle_timeout?: number;
  /** Connection establish timeout in seconds (forwarded from `poolConnectTimeoutSec` when `poolEnforce` is true). */
  connect_timeout?: number;
}

/**
 * postgres.js options for the configured database — the one place they are assembled, so
 * every connection made from `config.database` (the server and worker pool, `plumbus seed`,
 * `plumbus run`, `migrate`'s maintenance connections) carries the same TLS decision.
 *
 * `ssl` is passed through as configured: `loadConfig` sets it in production (and from
 * `DATABASE_SSL=true`), and `true` makes postgres.js negotiate TLS and verify the server's
 * certificate (add a private CA with `NODE_EXTRA_CA_CERTS`). Leaving it out used to connect
 * in plain text even when the configuration asked for TLS, which a Postgres that requires TLS
 * refuses — Amazon RDS for PostgreSQL 15+ (`rds.force_ssl=1`) answers `28000 no encryption`.
 *
 * @param database Defaults to the configured database; maintenance work passes `'postgres'`.
 */
export function postgresConnectionOptions(
  config: DatabaseConfig,
  database: string = config.database,
): PostgresConnectionOptions {
  const enforcePool = config.poolEnforce === true;
  const poolMax =
    enforcePool &&
    typeof config.poolSize === 'number' &&
    Number.isFinite(config.poolSize) &&
    config.poolSize > 0
      ? Math.floor(config.poolSize)
      : undefined;
  const idleTimeout =
    enforcePool &&
    typeof config.poolIdleTimeoutSec === 'number' &&
    Number.isFinite(config.poolIdleTimeoutSec) &&
    config.poolIdleTimeoutSec >= 0
      ? Math.floor(config.poolIdleTimeoutSec)
      : undefined;
  const connectTimeout =
    enforcePool &&
    typeof config.poolConnectTimeoutSec === 'number' &&
    Number.isFinite(config.poolConnectTimeoutSec) &&
    config.poolConnectTimeoutSec > 0
      ? Math.floor(config.poolConnectTimeoutSec)
      : undefined;
  return {
    host: config.host,
    port: config.port,
    database,
    username: config.user,
    password: config.password,
    ...(config.ssl === undefined ? {} : { ssl: config.ssl }),
    ...(poolMax !== undefined ? { max: poolMax } : {}),
    ...(idleTimeout !== undefined ? { idle_timeout: idleTimeout } : {}),
    ...(connectTimeout !== undefined ? { connect_timeout: connectTimeout } : {}),
  };
}

/**
 * Server-side session timeouts for the main pool, as postgres.js `connection` parameters
 * (sent in the startup packet). Empty when neither timeout is configured.
 */
function postgresSessionTimeouts(config: {
  statementTimeoutMs?: number;
  idleInTransactionTimeoutMs?: number;
}): { statement_timeout?: number; idle_in_transaction_session_timeout?: number } {
  return {
    ...(config.statementTimeoutMs === undefined
      ? {}
      : { statement_timeout: config.statementTimeoutMs }),
    ...(config.idleInTransactionTimeoutMs === undefined
      ? {}
      : { idle_in_transaction_session_timeout: config.idleInTransactionTimeoutMs }),
  };
}

/**
 * Default idle timeout (seconds) for the process's main Postgres pool so idle spine
 * connections scale down instead of remaining open indefinitely. Explicit
 * `DATABASE_POOL_IDLE_TIMEOUT_SEC=0` restores postgres.js's never-close behavior.
 */
export const DEFAULT_DATABASE_POOL_IDLE_TIMEOUT_SEC = 30;

/**
 * Open the process's main pool (server, worker, operational CLI commands). `config.poolSize`
 * (`DATABASE_POOL_SIZE`) is the pool's `max`; left unset, postgres.js opens up to 10.
 * `idle_timeout` defaults to `DEFAULT_DATABASE_POOL_IDLE_TIMEOUT_SEC` (30 s) unless
 * `config.poolIdleTimeoutSec` overrides it (`0` disables idle closing).
 * `statementTimeoutMs` / `idleInTransactionTimeoutMs` become the sessions' server-side
 * `statement_timeout` / `idle_in_transaction_session_timeout`; only this pool carries them —
 * `migrate`'s maintenance connections do not, so long DDL is never cut.
 * `preparedStatements` runs repeated queries as named prepared statements, each still planned
 * for its own parameter values.
 */
export async function connectPostgresDatabase(config: DatabaseConfig): Promise<DatabaseConnection> {
  const postgresModule = (await import('postgres')).default;
  const { drizzle } = await import('drizzle-orm/postgres-js');
  const session = {
    ...(config.preparedStatements ? PREPARED_STATEMENT_SETTINGS : {}),
    ...postgresSessionTimeouts(config),
  };
  const idleTimeout =
    typeof config.poolIdleTimeoutSec === 'number' &&
    Number.isFinite(config.poolIdleTimeoutSec) &&
    config.poolIdleTimeoutSec >= 0
      ? Math.floor(config.poolIdleTimeoutSec)
      : DEFAULT_DATABASE_POOL_IDLE_TIMEOUT_SEC;
  const connectTimeout =
    typeof config.poolConnectTimeoutSec === 'number' &&
    Number.isFinite(config.poolConnectTimeoutSec) &&
    config.poolConnectTimeoutSec > 0
      ? Math.floor(config.poolConnectTimeoutSec)
      : undefined;
  const sql = postgresModule({
    ...postgresConnectionOptions(config),
    ...(config.poolSize === undefined ? {} : { max: config.poolSize }),
    idle_timeout: idleTimeout,
    ...(connectTimeout === undefined ? {} : { connect_timeout: connectTimeout }),
    ...(Object.keys(session).length > 0 ? { connection: session } : {}),
  });
  if (config.preparedStatements) usePreparedStatements(sql);
  return { db: drizzle(sql), sql };
}

export async function resolveDatabaseConnection(
  config: DatabaseConfig,
  options: { db?: PostgresJsDatabase; connection?: DatabaseConnection },
): Promise<DatabaseConnection> {
  if (options.connection) {
    return options.connection;
  }
  if (options.db) {
    return { db: options.db };
  }
  return connectPostgresDatabase(config);
}

/** End the pool; queries still running get `timeoutSeconds` (default 5) before they are cut. */
export async function closeDatabaseConnection(
  connection: DatabaseConnection,
  timeoutSeconds = 5,
): Promise<void> {
  if (connection.sql) {
    await connection.sql.end({ timeout: timeoutSeconds });
  }
}
