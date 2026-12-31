// ── Data Layer Module ──
// Persistence: entity registry, repository factory, Drizzle schema generation,
// and database migrations. Used by ctx.data in capability handlers.
//
// Key exports: createRepository, EntityRegistry, generateDrizzleSchema, applyMigrations

// Re-export Drizzle operators for use in query conditions
export { gte, ilike, like, lte, sql } from 'drizzle-orm';
export {
  applyMigrations,
  collectSchemas,
  readPendingMigrations,
  reconcileMigrationHistory,
  rollbackLastMigration,
  type MigrationApplyResult,
  type MigrationConfig,
  type MigrationReconcileResult,
  type MigrationRecord,
  type MigrationRollbackResult,
  type PendingMigration,
} from './migration.js';
export {
  extractUnconditionalCreateTableNames,
  formatDriftReport,
  FRAMEWORK_TABLE_NAMES,
  getExistingFrameworkTables,
  inspectFrameworkDrift,
  type ColumnDrift,
  type DriftReport,
  type FrameworkTableName,
  type TableDrift,
} from './drift-inspector.js';
export {
  closeDatabaseConnection,
  connectPostgresDatabase,
  postgresConnectionOptions,
  resolveDatabaseConnection,
  type DatabaseConnection,
} from './connection.js';
export { EntityRegistry } from './registry.js';
export {
  collectMaskedFieldsFromEntities,
  getMaskedFields,
} from './mask-fields.js';
export {
  decryptFieldValue,
  encryptFieldValue,
  getEncryptedFields,
  isEncryptedValue,
  resolveEncryptionKey,
  ENCRYPTION_PREFIX,
} from './field-encryption.js';
export { asColumnList, resolveSelectedFields } from './projection.js';
export { createRepository, type RepositoryOptions } from './repository.js';
export { generateDrizzleSchema, generateSchemas } from './schema-generator.js';
export {
  buildIndexWhereSql,
  buildSearchVectorExpression,
  buildSearchVectorIndexName,
  camelToSnake,
  collectExtensionsForStatements,
  collectRequiredExtensions,
  evaluateInMemoryTextSearch,
  getTsQueryFunction,
  normalizeEntityIndex,
  normalizeSearchVectorColumns,
  OPCLASS_RULES,
  PG_IDENTIFIER_MAX_BYTES,
  pgIdentifierByteLength,
  resolveEntityIndexName,
  SEARCH_VECTOR_MAX_COLUMNS,
  TEXT_SEARCH_MAX_QUERY_LENGTH,
  validateTextSearch,
  tokenizeText,
  type NormalizedEntityIndex,
  type NormalizedSearchVectorColumn,
  type OpClassRule,
} from './search-vector.js';
