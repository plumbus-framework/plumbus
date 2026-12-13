import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const authSessions = pgTable(
  'auth_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    applicationId: text('application_id').notNull(),
    sessionRef: text('session_ref').notNull(),
    sessionIdHash: text('session_id_hash').notNull(),
    userLookup: text('user_lookup').notNull(),
    principalEnvelope: text('principal_envelope').notNull(),
    csrfHash: text('csrf_hash').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('auth_sessions_application_session_id_hash_idx').on(
      table.applicationId,
      table.sessionIdHash,
    ),
    uniqueIndex('auth_sessions_application_session_ref_idx').on(
      table.applicationId,
      table.sessionRef,
    ),
    index('auth_sessions_application_user_created_idx').on(
      table.applicationId,
      table.userLookup,
      table.createdAt,
    ),
    index('auth_sessions_expires_at_idx').on(table.expiresAt),
  ],
);

/** Columns of `auth_login_transactions` created by migrations/0001_auth_init.sql. */
function loginTransactionBaseColumns() {
  return {
    id: uuid('id').defaultRandom().primaryKey(),
    applicationId: text('application_id').notNull(),
    stateHash: text('state_hash').notNull(),
    browserBindingHash: text('browser_binding_hash').notNull(),
    providerId: text('provider_id').notNull(),
    payloadEnvelope: text('payload_envelope').notNull(),
    schemaVersion: integer('schema_version').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  };
}

/**
 * `auth_login_transactions` exactly as created by migrations/0001_auth_init.sql — the
 * same columns and indexes as in @plumbus/auth 0.3.2. App code and drift checks that use
 * this export keep working on a database without migration 0002. The store also uses it
 * for every statement that does not need `client_bucket`, and for all statements on a
 * database where migration 0002 has not been applied (drizzle lists every column of a
 * table in `insert … values` and bare `returning()`).
 */
export const authLoginTransactions = pgTable(
  'auth_login_transactions',
  loginTransactionBaseColumns(),
  (table) => [
    uniqueIndex('auth_login_transactions_application_state_hash_idx').on(
      table.applicationId,
      table.stateHash,
    ),
    index('auth_login_transactions_application_binding_created_idx').on(
      table.applicationId,
      table.browserBindingHash,
      table.createdAt,
    ),
    index('auth_login_transactions_expires_at_idx').on(table.expiresAt),
  ],
);

/**
 * `auth_login_transactions` after migrations/0002_auth_login_transaction_client_bucket.sql
 * (recommended, not required): adds the nullable `client_bucket` column and its index.
 * Use it only against a database where migration 0002 has been applied; the built-in
 * store detects a database without it and never reads or writes the column.
 */
export const authLoginTransactionsWithClientBucket = pgTable(
  'auth_login_transactions',
  {
    ...loginTransactionBaseColumns(),
    clientBucket: text('client_bucket'),
  },
  (table) => [
    uniqueIndex('auth_login_transactions_application_state_hash_idx').on(
      table.applicationId,
      table.stateHash,
    ),
    index('auth_login_transactions_application_binding_created_idx').on(
      table.applicationId,
      table.browserBindingHash,
      table.createdAt,
    ),
    index('auth_login_transactions_expires_at_idx').on(table.expiresAt),
    index('auth_login_transactions_client_bucket_created_idx').on(
      table.clientBucket,
      table.createdAt,
    ),
  ],
);
