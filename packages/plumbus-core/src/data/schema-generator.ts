import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgSchema,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type PgSchema,
  type PgTableFn,
  type PgTableWithColumns,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { EntityDefinition, EntityIndexDefinition } from '../types/entity.js';
import type { FieldDescriptor } from '../types/fields.js';
import {
  buildIndexWhereSql,
  isCore08IndexForm,
  normalizeEntityIndex,
  resolveEntityIndexName,
} from './entity-index.js';
import {
  buildSearchVectorExpression,
  buildSearchVectorIndexName,
  camelToSnake,
} from './search-vector.js';

/**
 * Table constructor signature shared by the unqualified `pgTable` and by
 * `pgSchema(name).table`. Schema placement is the only difference between them.
 */
export type SchemaTableBuilder = PgTableFn<string | undefined>;

/**
 * Suggested schema name for Plumbus's own tenant-local tables (audit records,
 * event outbox, idempotency, dead-letter, flow executions/schedules, job
 * executions). Nothing places tables there by itself — see
 * {@link resolveFrameworkSchema} and {@link tableBuilderFor}.
 */
export const FRAMEWORK_SCHEMA = 'core_plumbus';

/**
 * Environment variable that selects the schema for Plumbus's own tenant-local
 * tables. Unset (the default) keeps them unqualified, exactly where existing
 * databases already have them.
 */
export const FRAMEWORK_SCHEMA_ENV_VAR = 'PLUMBUS_FRAMEWORK_SCHEMA';

/**
 * How generated tables are placed into PostgreSQL schemas.
 *
 * Every field is optional and an omitted/empty option object reproduces the
 * unqualified layout the generator has always produced. The framework supplies
 * the mechanism only: which entities count as platform-owned, and what a
 * package schema is called, are the application's decisions.
 *
 * Resolution order (first match wins):
 *  1. `resolveSchema(entity)`, when it returns a non-empty name
 *  2. `schema`
 *  3. `` `${packageSchemaPrefix}${domain}` `` for an entity whose `domain` is
 *     set and is not listed in `coreDomains`
 *  4. `coreSchema`
 *  5. no schema — the table stays unqualified
 */
export interface SchemaNamespaceOptions {
  /** Fixed schema for every generated table. Overrides domain-driven placement. */
  schema?: string;
  /** Schema for platform-owned tables: entities with no `domain`, or one listed in `coreDomains`. */
  coreSchema?: string;
  /** Prefix joined to a package-owned entity's `domain`, e.g. `'pkg_'` + `'billing'` → `pkg_billing`. */
  packageSchemaPrefix?: string;
  /** Domains that belong to the platform rather than to a package; they land in `coreSchema`. */
  coreDomains?: readonly string[];
  /** Full override. Returning `undefined` falls through to the remaining rules. */
  resolveSchema?: (entity: EntityDefinition) => string | undefined;
}

// One PgSchema instance per schema name. Drizzle keys DDL off the name, but
// drizzle-kit only emits `CREATE SCHEMA` for PgSchema instances it is handed,
// so the instances have to be retrievable after the tables are built.
const pgSchemaCache = new Map<string, PgSchema>();

/**
 * The shared `PgSchema` for `name`, created on first use.
 *
 * Hand these to drizzle-kit alongside the tables (see `declaredPgSchemas`) —
 * without them the generated migration references a schema it never creates.
 */
export function getPgSchema(name: string): PgSchema {
  const existing = pgSchemaCache.get(name);
  if (existing) {
    return existing;
  }
  const created = pgSchema(name);
  pgSchemaCache.set(name, created);
  return created;
}

/**
 * Every `PgSchema` created so far, in first-use order. Empty until a schema
 * name is actually requested, so single-schema deployments stay untouched.
 */
export function declaredPgSchemas(): PgSchema[] {
  return [...pgSchemaCache.values()];
}

/**
 * The table constructor for `schemaName`, or the unqualified `pgTable` when no
 * name is given.
 *
 * This is the one mechanism used for both entity tables and Plumbus's own
 * tenant-local tables:
 *
 * ```ts
 * const table = tableBuilderFor(resolveFrameworkSchema());
 * export const auditRecords = table('audit_records', { ... });
 * ```
 */
export function tableBuilderFor(schemaName?: string): SchemaTableBuilder {
  const name = schemaName?.trim();
  if (!name) {
    return pgTable as SchemaTableBuilder;
  }
  return getPgSchema(name).table as SchemaTableBuilder;
}

/**
 * Schema for Plumbus's own tenant-local tables, read from
 * `PLUMBUS_FRAMEWORK_SCHEMA`. Unset or blank → `undefined`, i.e. the
 * unqualified layout existing databases already have.
 *
 * Read at module load by the framework's table modules, so it is configured
 * through the environment rather than through a setter that would run too late
 * to affect a module-level table definition.
 */
export function resolveFrameworkSchema(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const configured = env[FRAMEWORK_SCHEMA_ENV_VAR]?.trim();
  return configured ? configured : undefined;
}

/**
 * The schema an entity's table belongs in, or `undefined` for an unqualified
 * table. See {@link SchemaNamespaceOptions} for the resolution order.
 */
export function resolveEntitySchemaName(
  entity: EntityDefinition,
  options?: SchemaNamespaceOptions,
): string | undefined {
  if (!options) {
    return undefined;
  }

  const overridden = options.resolveSchema?.(entity)?.trim();
  if (overridden) {
    return overridden;
  }

  const fixed = options.schema?.trim();
  if (fixed) {
    return fixed;
  }

  const domain = toSchemaSegment(entity.domain ?? '');
  const prefix = options.packageSchemaPrefix?.trim();
  if (domain && prefix && !isCoreDomain(domain, options.coreDomains)) {
    return `${prefix}${domain}`;
  }

  return options.coreSchema?.trim() || undefined;
}

function isCoreDomain(domain: string, coreDomains?: readonly string[]): boolean {
  if (!coreDomains) {
    return false;
  }
  return coreDomains.some((candidate) => toSchemaSegment(candidate) === domain);
}

/**
 * Normalize a declared domain into a PostgreSQL schema name segment:
 * snake_case, lowercase, with every other character collapsed to `_`.
 */
function toSchemaSegment(value: string): string {
  return camelToSnake(value.trim())
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

// Memoize generated Drizzle table definitions per (EntityDefinition, resolvedSchemaName)
// so hot-path callers invoking generateDrizzleSchema() per request reuse the same PgTable.
const drizzleSchemaCache = new WeakMap<EntityDefinition, Map<string, PgTableWithColumns<any>>>();

/**
 * Convert an EntityDefinition into a Drizzle pgTable schema.
 * Returns the Drizzle table object ready for use in queries and migrations.
 *
 * Without `options` the table is unqualified, exactly as before. With a schema
 * resolved from `options` it is emitted through `pgSchema(name).table(...)`.
 */
export function generateDrizzleSchema(
  entity: EntityDefinition,
  options?: SchemaNamespaceOptions,
): PgTableWithColumns<any> {
  const schemaName = resolveEntitySchemaName(entity, options);
  const cacheKey = schemaName ?? '';
  let bySchema = drizzleSchemaCache.get(entity);
  const cached = bySchema?.get(cacheKey);
  if (cached) {
    return cached;
  }

  const tableName = camelToSnake(entity.name);
  const table = tableBuilderFor(schemaName);

  // Build columns using stand-alone constructors
  const columns: Record<string, any> = {};

  for (const [fieldName, descriptor] of Object.entries(entity.fields)) {
    const colName = camelToSnake(fieldName);
    columns[fieldName] = mapFieldToColumn(colName, descriptor);
  }

  // Auto-add tenantId for tenant-scoped entities
  if (entity.tenantScoped && !entity.fields.tenantId) {
    columns.tenantId = text('tenant_id').notNull();
  }

  // Auto-add timestamps
  if (!entity.fields.createdAt) {
    columns.createdAt = timestamp('created_at', { withTimezone: true }).defaultNow().notNull();
  }
  if (!entity.fields.updatedAt) {
    columns.updatedAt = timestamp('updated_at', { withTimezone: true }).defaultNow().notNull();
  }

  // Use 3-arg form: table(name, columns, (table) => indexes)
  const builtTable = table(tableName, columns, (table) => {
    const indexes: any[] = [];

    if (entity.indexes) {
      for (const entry of entity.indexes) {
        if (!entry) continue;
        const built = buildIndex(entity, tableName, table as Record<string, any>, entry);
        if (built) indexes.push(built);
      }
    }

    // Full-text search vectors: GIN expression indexes, no column of their own.
    for (const [vectorName, vector] of Object.entries(entity.searchVectors ?? {})) {
      indexes.push(
        index(buildSearchVectorIndexName(tableName, vectorName, vector)).using(
          'gin',
          sql.raw(buildSearchVectorExpression(vector)),
        ),
      );
    }

    // Auto-index tenantId for tenant-scoped entities
    if (entity.tenantScoped) {
      const tenantCol = (table as any).tenantId;
      if (tenantCol) {
        const tenantIdx = `${tableName}_tenant_id_idx`;
        indexes.push(index(tenantIdx).on(tenantCol));
      }
    }

    return indexes;
  }) as PgTableWithColumns<any>;

  if (!bySchema) {
    bySchema = new Map();
    drizzleSchemaCache.set(entity, bySchema);
  }
  bySchema.set(cacheKey, builtTable);
  return builtTable;
}

/** The Drizzle index of one entity index entry (fields, framework columns, expressions). */
function buildIndex(
  entity: EntityDefinition,
  tableName: string,
  table: Record<string, any>,
  entry: string[] | EntityIndexDefinition,
): any {
  if (isCore08IndexForm(entry)) return buildCore08Index(tableName, table, entry);
  const def: EntityIndexDefinition = Array.isArray(entry) ? { columns: entry } : entry;
  const keys = (def.columns as string[]).map((column) => ({
    column,
    ...def.columnOptions?.[column],
  }));
  const expressions = def.expressions ?? [];
  if (keys.length === 0 && expressions.length === 0) return undefined;
  const name = resolveEntityIndexName(tableName, entry, entity.fields);
  const method = def.using ?? 'btree';
  // Historic form: `gin` on one json field without an operator class serves `contains`.
  const jsonGin =
    method === 'gin' &&
    expressions.length === 0 &&
    keys.length === 1 &&
    keys[0]?.opclass === undefined &&
    entity.fields[keys[0]?.column ?? '']?.type === 'json';
  const parts = keys.map((key) => {
    let column = table[key.column];
    if (!column) return undefined;
    if (jsonGin) return column.op('jsonb_path_ops');
    if (key.opclass) column = column.op(key.opclass);
    if (key.order === 'desc') column = column.desc();
    else if (key.order === 'asc') column = column.asc();
    // PostgreSQL's own default (`DESC` sorts NULLs first): drizzle would write `DESC NULLS
    // LAST`, which a plain `ORDER BY col DESC` cannot read from the index.
    const nulls = key.nulls ?? (key.order === 'desc' ? 'first' : undefined);
    if (nulls === 'first') column = column.nullsFirst();
    else if (nulls === 'last') column = column.nullsLast();
    return column;
  });
  const columns = [
    ...parts.filter(Boolean),
    ...expressions.map((expression) => sql.raw(expression)),
  ];
  if (columns.length === 0) return undefined;
  const builder = def.unique === true ? uniqueIndex(name) : index(name);
  let built =
    method === 'btree'
      ? builder.on(...(columns as [any, ...any[]]))
      : builder.using(method, ...(columns as [any, ...any[]]));
  if (typeof def.where === 'string' && def.where) built = built.where(sql.raw(def.where));
  return built;
}

/** An index in the core 0.8 form, built the way core 0.8 builds it. */
function buildCore08Index(
  tableName: string,
  table: Record<string, any>,
  entry: EntityIndexDefinition,
): any {
  const def = normalizeEntityIndex(entry);
  const columns = def.columns
    .map((spec) => {
      const column = table[spec.column];
      return column && spec.opclass ? column.op(spec.opclass) : column;
    })
    .filter(Boolean) as [any, ...any[]];
  if (columns.length === 0) return undefined;
  const name = resolveEntityIndexName(tableName, entry);
  const builder = def.unique ? uniqueIndex(name) : index(name);
  const built =
    def.method === 'btree' ? builder.on(...columns) : builder.using(def.method, ...columns);
  const where = def.where ? buildIndexWhereSql(def.where) : '';
  return where ? built.where(sql.raw(where)) : built;
}

function mapFieldToColumn(colName: string, descriptor: FieldDescriptor): any {
  let col: any;

  switch (descriptor.type) {
    case 'id':
      col = uuid(colName).defaultRandom().primaryKey();
      break;
    case 'string':
      col = text(colName);
      break;
    case 'number':
      col = descriptor.size === 'bigint' ? bigint(colName, { mode: 'number' }) : integer(colName);
      break;
    case 'decimal':
      col =
        descriptor.precision !== undefined && descriptor.scale !== undefined
          ? numeric(colName, { precision: descriptor.precision, scale: descriptor.scale })
          : doublePrecision(colName);
      break;
    case 'boolean':
      col = boolean(colName);
      break;
    case 'timestamp':
      col = timestamp(colName, { withTimezone: true });
      // createdAt / updatedAt get defaultNow() so inserts can omit them
      if (colName === 'created_at' || colName === 'updated_at') {
        col = col.defaultNow();
      }
      break;
    case 'json':
      col = jsonb(colName);
      break;
    case 'enum':
      col = text(colName);
      break;
    case 'relation':
      col = uuid(colName);
      break;
    default:
      col = text(colName);
  }

  // Apply constraints from options
  const opts = descriptor.options;

  if (descriptor.type !== 'id') {
    if (opts.required && !opts.nullable) {
      col = col.notNull();
    }
    if (opts.default !== undefined) {
      col = col.default(opts.default);
    }
    if (opts.unique) {
      col = col.unique();
    }
  }

  return col;
}

/**
 * Generate schemas for multiple entities at once.
 *
 * `options` applies to every entity; per-entity placement still follows the
 * entity's own declared `domain`.
 */
export function generateSchemas(
  entities: EntityDefinition[],
  options?: SchemaNamespaceOptions,
): Map<string, PgTableWithColumns<any>> {
  const schemas = new Map<string, PgTableWithColumns<any>>();
  for (const entity of entities) {
    schemas.set(entity.name, generateDrizzleSchema(entity, options));
  }
  return schemas;
}
