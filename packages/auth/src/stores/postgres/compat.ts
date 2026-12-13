import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { resultRows } from './driver.js';

const EXPECTED_COLUMNS: Record<string, string[]> = {
  auth_sessions: [
    'id',
    'application_id',
    'session_ref',
    'session_id_hash',
    'user_lookup',
    'principal_envelope',
    'csrf_hash',
    'schema_version',
    'created_at',
    'expires_at',
  ],
  auth_login_transactions: [
    'id',
    'application_id',
    'state_hash',
    'browser_binding_hash',
    'provider_id',
    'payload_envelope',
    'schema_version',
    'created_at',
    'expires_at',
  ],
};

/**
 * Columns added by later, recommended migrations. A missing one is reported with
 * `console.warn` instead of failing the check: the stores detect it and keep working
 * (see `createPostgresLoginTransactionStore`).
 */
const RECOMMENDED_COLUMNS: Record<string, Record<string, string>> = {
  auth_login_transactions: {
    client_bucket:
      'migrations/0002_auth_login_transaction_client_bucket.sql (per-client eviction when the login-transaction table is full)',
  },
};

/**
 * Verifies the auth tables exist with the columns of migration 0001 (throws otherwise).
 * Columns from later recommended migrations only produce a warning.
 */
export async function checkAuthSchemaCompatibility(db: PostgresJsDatabase): Promise<void> {
  for (const [tableName, columns] of Object.entries(EXPECTED_COLUMNS)) {
    const rows = resultRows(
      await db.execute(
        sql`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${tableName}`,
      ),
    );

    if (rows.length === 0) {
      throw new Error(`auth schema incompatible: missing table ${tableName}`);
    }

    const present = new Set(rows.map((row) => row.column_name));
    for (const column of columns) {
      if (!present.has(column)) {
        throw new Error(`auth schema incompatible: ${tableName}.${column} missing`);
      }
    }
    for (const [column, migration] of Object.entries(RECOMMENDED_COLUMNS[tableName] ?? {})) {
      if (!present.has(column)) {
        console.warn(
          `[@plumbus/auth] auth schema: ${tableName}.${column} missing; apply @plumbus/auth ${migration}. ` +
            'Recommended, not required: auth keeps working without it.',
        );
      }
    }
  }
}
