import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import * as postgresEntry from '../postgres/index.js';

/** `auth_login_transactions` as exported by @plumbus/auth 0.3.2 (migration 0001). */
const V032_COLUMNS = [
  'application_id',
  'browser_binding_hash',
  'created_at',
  'expires_at',
  'id',
  'payload_envelope',
  'provider_id',
  'schema_version',
  'state_hash',
];
const V032_INDEXES = [
  'auth_login_transactions_application_binding_created_idx',
  'auth_login_transactions_application_state_hash_idx',
  'auth_login_transactions_expires_at_idx',
];

function shape(table: Parameters<typeof getTableConfig>[0]) {
  const config = getTableConfig(table);
  return {
    name: config.name,
    columns: config.columns.map((c) => c.name).sort(),
    notNull: config.columns
      .filter((c) => c.notNull)
      .map((c) => c.name)
      .sort(),
    indexes: config.indexes.map((i) => i.config.name).sort(),
  };
}

describe('@plumbus/auth/postgres exported schema', () => {
  it('authLoginTransactions keeps the 0.3.2 (migration 0001) shape exactly', () => {
    expect(shape(postgresEntry.authLoginTransactions)).toEqual({
      name: 'auth_login_transactions',
      columns: V032_COLUMNS,
      notNull: V032_COLUMNS,
      indexes: V032_INDEXES,
    });
    // A select/insert through the export never names the migration-0002 column.
    expect(Object.keys(postgresEntry.authLoginTransactions)).not.toContain('clientBucket');
  });

  it('authLoginTransactionsWithClientBucket adds only the nullable client_bucket column and its index', () => {
    expect(shape(postgresEntry.authLoginTransactionsWithClientBucket)).toEqual({
      name: 'auth_login_transactions',
      columns: [...V032_COLUMNS, 'client_bucket'].sort(),
      notNull: V032_COLUMNS,
      indexes: [...V032_INDEXES, 'auth_login_transactions_client_bucket_created_idx'].sort(),
    });
  });
});
