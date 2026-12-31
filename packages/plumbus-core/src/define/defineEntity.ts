import { z } from 'zod';
import {
  isCore08IndexForm,
  normalizeEntityIndex,
  OPCLASS_RULES,
  resolveEntityIndexName,
} from '../data/entity-index.js';
import {
  buildSearchVectorIndexName,
  camelToSnake,
  normalizeSearchVectorColumns,
  PG_IDENTIFIER_MAX_BYTES,
  pgIdentifierByteLength,
  SEARCH_VECTOR_MAX_COLUMNS,
} from '../data/search-vector.js';
import {
  type EntityDefinition,
  type EntityIndexDefinition,
  type EntityRetention,
  IndexMethod,
  IndexOpClass,
  type IndexWhereValue,
  SearchConfig,
  type SearchVectorDefinition,
  SearchWeight,
} from '../types/entity.js';
import { exactDecimalFields, exactDecimalSize, normalizeDecimal } from '../fields/exact-decimal.js';
import type { FieldDescriptor } from '../types/fields.js';
import { deepFreeze } from '../types/deep-freeze.js';
import { throwDefineValidationError } from './validation-error.js';

interface DefineEntityInput {
  name: string;
  description?: string;
  domain?: string;
  tags?: string[];
  owner?: string;

  fields: Record<string, FieldDescriptor>;
  indexes?: Array<string[] | EntityIndexDefinition>;
  searchVectors?: Record<string, SearchVectorDefinition>;
  retention?: EntityRetention;
  tenantScoped?: boolean;
  /** `'none'`: no audit row for this entity's mutations (`EntityDefinition.audit`). */
  audit?: 'none';
}

const SQL_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const SearchVectorColumnSchema = z.union([
  z.string().min(1),
  z
    .object({
      field: z.string().min(1),
      weight: z.enum(SearchWeight).optional(),
    })
    .strict(),
]);

const SearchVectorDefinitionSchema = z
  .object({
    config: z.enum(SearchConfig),
    columns: z.array(SearchVectorColumnSchema).min(1).max(SEARCH_VECTOR_MAX_COLUMNS),
    indexName: z
      .string()
      .regex(SQL_IDENTIFIER_RE, 'Search vector indexName must be a valid SQL identifier')
      .optional(),
  })
  .strict();

const VECTOR_NAME_RE = /^[a-z][A-Za-z0-9]{0,23}$/;
const RESERVED_VECTOR_NAMES = new Set(['id', 'tenantId', 'createdAt', 'updatedAt', 'deletedAt']);

export function defineEntity(config: DefineEntityInput): EntityDefinition {
  if (!config.name) {
    throwDefineValidationError('Entity name is required', { field: 'name' });
  }
  if (!config.fields || Object.keys(config.fields).length === 0) {
    throwDefineValidationError(`Entity "${config.name}": at least one field is required`, {
      field: 'fields',
    });
  }

  const indexNames = validateIndexes(config);
  validateSearchVectors(config, indexNames);
  if (config.audit !== undefined && config.audit !== 'none') {
    throwDefineValidationError(`Entity "${config.name}": audit must be 'none' when given`, {
      field: 'audit',
    });
  }

  for (const [name, size] of exactDecimalFields(config.fields)) {
    const { options } = config.fields[name] as FieldDescriptor;
    if (options.encrypted) {
      throwDefineValidationError(
        `Entity "${config.name}": exact decimal field "${name}" cannot be encrypted`,
        { field: `fields.${name}` },
      );
    }
    if (options.default != null && normalizeDecimal(options.default, size) === undefined) {
      throwDefineValidationError(
        `Entity "${config.name}": the default of "${name}" must be a string that fits NUMERIC(${size.precision},${size.scale})`,
        { field: `fields.${name}` },
      );
    }
  }

  return deepFreeze({ ...config });
}

/** Framework columns every generated table has (`tenantId` only on tenant-scoped entities). */
function frameworkColumns(config: DefineEntityInput): Set<string> {
  const columns = new Set(['id', 'createdAt', 'updatedAt']);
  if (config.tenantScoped) columns.add('tenantId');
  return columns;
}

const SQL_IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;
/** An index name: mixed case is kept, since every statement quotes it. */
const INDEX_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;
const INDEX_METHODS = new Set(['btree', 'gin', 'gist', 'hash', 'brin']);

/** A fragment of SQL the app wrote: one expression or predicate, never a second statement. */
function assertSqlFragment(config: DefineEntityInput, what: string, text: unknown): void {
  if (typeof text !== 'string' || text.trim().length === 0 || text.includes(';')) {
    throwDefineValidationError(
      `Entity "${config.name}": index ${what} must be one non-empty SQL expression without ';'`,
      { field: 'indexes' },
    );
  }
}

/** Validate every index; returns the names they take. */
function validateIndexes(config: DefineEntityInput): Set<string> {
  const tableName = camelToSnake(config.name);
  const names = new Set<string>();
  if (config.tenantScoped) names.add(`${tableName}_tenant_id_idx`);
  for (const entry of config.indexes ?? []) {
    if (isEmptyIndex(entry)) continue;
    const core08 = isCore08IndexForm(entry);
    if (core08) validateCore08Index(config, entry);
    else validateIndex(config, entry);
    const name = resolveEntityIndexName(tableName, entry, config.fields);
    if (core08 && pgIdentifierByteLength(name) > PG_IDENTIFIER_MAX_BYTES) {
      throwDefineValidationError(
        `Entity "${config.name}": index name "${name}" exceeds PostgreSQL's ${PG_IDENTIFIER_MAX_BYTES}-byte limit; provide a shorter explicit "name"`,
        { field: 'indexes' },
      );
    }
    // Plain entries may repeat, as they always could.
    if (names.has(name) && (core08 || (!Array.isArray(entry) && entry.name !== undefined))) {
      throwDefineValidationError(`Entity "${config.name}": duplicate index name "${name}"`, {
        field: 'indexes',
      });
    }
    names.add(name);
  }
  return names;
}

/** `[]` and `{ columns: [] }` declare no index, as in core 0.8. */
function isEmptyIndex(entry: string[] | EntityIndexDefinition): boolean {
  if (Array.isArray(entry)) return entry.length === 0;
  const { columns, unique: _unique, ...options } = entry;
  return Array.isArray(columns) && columns.length === 0 && Object.keys(options).length === 0;
}

const IndexColumnSpecSchema = z.union([
  z.string().min(1),
  z.object({ column: z.string().min(1), opclass: z.enum(IndexOpClass).optional() }).strict(),
]);

const Core08IndexSchema = z
  .object({
    columns: z.array(IndexColumnSpecSchema).min(1),
    unique: z.boolean().optional(),
    method: z.enum(IndexMethod).optional(),
    opclass: z.enum(IndexOpClass).optional(),
    where: z
      .record(
        z.string(),
        z.union([
          z.string(),
          z.number(),
          z.boolean(),
          z.null(),
          z.object({ isNotNull: z.literal(true) }).strict(),
        ]),
      )
      .optional(),
    name: z
      .string()
      .regex(SQL_IDENTIFIER_RE, 'Index name must be a valid SQL identifier')
      .optional(),
  })
  .strict();

function core08FieldType(
  config: DefineEntityInput,
  name: string,
): FieldDescriptor['type'] | undefined {
  if (Object.hasOwn(config.fields, name)) return config.fields[name]?.type;
  if (name === 'tenantId' && config.tenantScoped) return 'string';
  if (name === 'createdAt' || name === 'updatedAt') return 'timestamp';
  return undefined;
}

/** An index in the core 0.8 form, by core 0.8's rules. */
function validateCore08Index(config: DefineEntityInput, entry: EntityIndexDefinition): void {
  const fail: (problem: string) => never = (problem) =>
    throwDefineValidationError(`Entity "${config.name}": ${problem}`, { field: 'indexes' });

  const other = (['using', 'columnOptions', 'expressions'] as const).find(
    (key) => entry[key] !== undefined,
  );
  if (other || typeof entry.where === 'string') {
    fail(
      `an index cannot combine "method", "opclass", { column, opclass } columns or an object "where" with ${other ? `"${other}"` : 'an SQL "where"'}; write it one way`,
    );
  }
  const parsed = Core08IndexSchema.safeParse(entry);
  if (!parsed.success) {
    fail(`invalid index definition: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  }

  const index = normalizeEntityIndex(entry);
  if (index.unique && index.method !== IndexMethod.btree) {
    fail(`unique indexes are only supported with method "btree", got "${index.method}"`);
  }
  if (index.method === IndexMethod.hash && index.columns.length > 1) {
    fail(`hash indexes support at most one column, got ${index.columns.length}`);
  }
  for (const { column, opclass } of index.columns) {
    const type = core08FieldType(config, column);
    if (!type) fail(`index references unknown field "${column}"`);
    if (!opclass) {
      if (index.method === IndexMethod.gin && type !== 'json') {
        fail(
          `gin index on "${column}" (${type}) requires an explicit opclass (e.g. "gin_trgm_ops" for strings) or a json field`,
        );
      }
      if (index.method === IndexMethod.gist) {
        fail(
          `gist index on "${column}" (${type}) requires an explicit opclass (e.g. "gist_trgm_ops")`,
        );
      }
      continue;
    }
    const rule = OPCLASS_RULES[opclass];
    if (!rule.methods.includes(index.method)) {
      const methods = rule.methods.map((method) => `"${method}"`).join(' or ');
      fail(`opclass "${opclass}" requires method ${methods}, got "${index.method}"`);
    }
    if (!rule.fieldTypes.includes(type)) {
      fail(`opclass "${opclass}" cannot be used on field "${column}" of type "${type}"`);
    }
    if (rule.forbidEncrypted && config.fields[column]?.options.encrypted === true) {
      fail(`opclass "${opclass}" cannot index encrypted field "${column}"`);
    }
  }

  if (!index.where) return;
  const conditions = Object.entries(index.where);
  if (conditions.length === 0) {
    fail('index where predicate must specify at least one field');
  }
  for (const [name, value] of conditions) {
    const type = core08FieldType(config, name);
    if (!type) fail(`index where predicate references unknown field "${name}"`);
    if (!SQL_IDENTIFIER_RE.test(camelToSnake(name))) {
      fail(`index where predicate field "${name}" is not a valid SQL identifier`);
    }
    const problem = whereValueProblem(config, name, type, value);
    if (problem) fail(problem);
  }
}

/** Why `value` cannot be compared with the field in an index predicate, if it cannot. */
function whereValueProblem(
  config: DefineEntityInput,
  name: string,
  type: FieldDescriptor['type'],
  value: IndexWhereValue,
): string | undefined {
  if (value === null || typeof value === 'object') return undefined;
  const descriptor = Object.hasOwn(config.fields, name) ? config.fields[name] : undefined;
  const exact = exactDecimalSize(descriptor);
  const fits = exact
    ? normalizeDecimal(value, exact) !== undefined
    : typeof value === 'string'
      ? type === 'string' || type === 'enum' || type === 'id' || type === 'relation'
      : typeof value === 'number'
        ? type === 'number' || type === 'decimal'
        : type === 'boolean';
  if (!fits) {
    return `index where predicate value for "${name}" (${type}) has incompatible type "${typeof value}"`;
  }
  if (descriptor?.type === 'enum' && !descriptor.values.includes(String(value))) {
    return `index where predicate value "${value}" is not a valid enum value for "${name}" (${descriptor.values.join(', ')})`;
  }
  return undefined;
}

/**
 * An index: keys that are fields or framework columns, optional expressions, a known method,
 * an optional partial predicate. `gin` on one json field without an operator class keeps its
 * historic meaning (`jsonb_path_ops`, cannot be unique).
 */
function validateIndex(config: DefineEntityInput, entry: string[] | EntityIndexDefinition): void {
  const def: EntityIndexDefinition = Array.isArray(entry) ? { columns: entry } : entry;
  const known = new Set([...Object.keys(config.fields), ...frameworkColumns(config)]);
  if (!Array.isArray(def.columns)) {
    throwDefineValidationError(`Entity "${config.name}": an index needs columns (may be [])`, {
      field: 'indexes',
    });
  }
  for (const column of def.columns) {
    if (typeof column !== 'string' || !known.has(column)) {
      throwDefineValidationError(
        `Entity "${config.name}": index references unknown field "${String(column)}"`,
        { field: 'indexes' },
      );
    }
  }
  for (const [column, key] of Object.entries(def.columnOptions ?? {})) {
    if (!def.columns.includes(column)) {
      throwDefineValidationError(
        `Entity "${config.name}": columnOptions names "${column}", which is not among the index columns`,
        { field: 'indexes' },
      );
    }
    if (key.order !== undefined && key.order !== 'asc' && key.order !== 'desc') {
      throwDefineValidationError(`Entity "${config.name}": index order must be 'asc' or 'desc'`, {
        field: 'indexes',
      });
    }
    if (key.nulls !== undefined && key.nulls !== 'first' && key.nulls !== 'last') {
      throwDefineValidationError(`Entity "${config.name}": index nulls must be 'first' or 'last'`, {
        field: 'indexes',
      });
    }
    if (key.opclass !== undefined && !SQL_IDENTIFIER.test(key.opclass)) {
      throwDefineValidationError(
        `Entity "${config.name}": index opclass must be an operator class name (received "${key.opclass}")`,
        { field: 'indexes' },
      );
    }
  }
  const expressions = def.expressions ?? [];
  for (const expression of expressions) assertSqlFragment(config, 'expression', expression);
  if (def.columns.length === 0 && expressions.length === 0) {
    throwDefineValidationError(`Entity "${config.name}": an index needs columns or expressions`, {
      field: 'indexes',
    });
  }
  if (def.where !== undefined) assertSqlFragment(config, 'where', def.where);
  if (def.name !== undefined && !INDEX_NAME.test(def.name)) {
    throwDefineValidationError(
      `Entity "${config.name}": index name must be an SQL identifier within PostgreSQL's 63-byte limit`,
      { field: 'indexes' },
    );
  }
  if (expressions.length > 0 && def.name === undefined) {
    throwDefineValidationError(`Entity "${config.name}": an index with expressions needs a name`, {
      field: 'indexes',
    });
  }
  const method = def.using ?? 'btree';
  if (!INDEX_METHODS.has(method)) {
    throwDefineValidationError(
      `Entity "${config.name}": index method must be one of btree, gin, gist, hash, brin (received "${String(def.using)}")`,
      { field: 'indexes' },
    );
  }
  if (method === 'gin') validateGin(config, def);
}

/**
 * `gin`: either the historic form (exactly one json field, `jsonb_path_ops`, never unique) or
 * keys and expressions with an explicit operator class (e.g. trigram `gin_trgm_ops`).
 */
function validateGin(config: DefineEntityInput, def: EntityIndexDefinition): void {
  if (def.unique === true) {
    throwDefineValidationError(`Entity "${config.name}": a gin index cannot be unique`, {
      field: 'indexes',
    });
  }
  const keys = (def.columns as string[]).map((column) => ({
    column,
    ...def.columnOptions?.[column],
  }));
  const explicit =
    keys.some((key) => key.opclass !== undefined) || (def.expressions ?? []).length > 0;
  if (explicit) return;
  const [first, ...rest] = keys;
  if (!first || rest.length > 0 || config.fields[first.column]?.type !== 'json') {
    throwDefineValidationError(
      `Entity "${config.name}": a gin index covers exactly one json field unless it names an operator class (columns: ${JSON.stringify(def.columns)})`,
      { field: 'indexes' },
    );
  }
}

/** Search vectors: known text fields that are not encrypted, a known configuration, a short name. */
function validateSearchVectors(config: DefineEntityInput, usedNames: Set<string>): void {
  const tableName = camelToSnake(config.name);
  for (const [vectorName, def] of Object.entries(config.searchVectors ?? {})) {
    if (!VECTOR_NAME_RE.test(vectorName)) {
      throwDefineValidationError(
        `Entity "${config.name}": search vector name "${vectorName}" must match ${VECTOR_NAME_RE.source}`,
        { field: 'searchVectors' },
      );
    }
    if (Object.hasOwn(config.fields, vectorName) || RESERVED_VECTOR_NAMES.has(vectorName)) {
      throwDefineValidationError(
        `Entity "${config.name}": search vector name "${vectorName}" collides with a field or system column`,
        { field: 'searchVectors' },
      );
    }

    const parsed = SearchVectorDefinitionSchema.safeParse(def);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => i.message).join('; ');
      throwDefineValidationError(
        `Entity "${config.name}": invalid search vector "${vectorName}": ${msg}`,
        { field: 'searchVectors' },
      );
    }

    const cols = normalizeSearchVectorColumns(def);
    const seenCols = new Set<string>();
    for (const col of cols) {
      if (seenCols.has(col.field)) {
        throwDefineValidationError(
          `Entity "${config.name}": search vector "${vectorName}" lists field "${col.field}" more than once`,
          { field: 'searchVectors' },
        );
      }
      seenCols.add(col.field);

      const descriptor = Object.hasOwn(config.fields, col.field)
        ? config.fields[col.field]
        : undefined;
      if (!descriptor) {
        throwDefineValidationError(
          `Entity "${config.name}": search vector "${vectorName}" references unknown field "${col.field}"`,
          { field: 'searchVectors' },
        );
      }
      if (!SQL_IDENTIFIER_RE.test(camelToSnake(col.field))) {
        throwDefineValidationError(
          `Entity "${config.name}": search vector "${vectorName}" field "${col.field}" is not a valid SQL identifier`,
          { field: 'searchVectors' },
        );
      }
      if (descriptor.type !== 'string' && descriptor.type !== 'enum') {
        throwDefineValidationError(
          `Entity "${config.name}": search vector "${vectorName}" field "${col.field}" must be string or enum, got "${descriptor.type}"`,
          { field: 'searchVectors' },
        );
      }
      if (descriptor.options.encrypted === true) {
        throwDefineValidationError(
          `Entity "${config.name}": search vector "${vectorName}" cannot index encrypted field "${col.field}"`,
          { field: 'searchVectors' },
        );
      }
    }

    const ftsIdxName = buildSearchVectorIndexName(tableName, vectorName, def);
    if (pgIdentifierByteLength(ftsIdxName) > PG_IDENTIFIER_MAX_BYTES) {
      throwDefineValidationError(
        `Entity "${config.name}": search vector "${vectorName}" index name "${ftsIdxName}" exceeds PostgreSQL's ${PG_IDENTIFIER_MAX_BYTES}-byte limit; provide a shorter "indexName"`,
        { field: 'searchVectors' },
      );
    }
    if (usedNames.has(ftsIdxName)) {
      throwDefineValidationError(
        `Entity "${config.name}": search vector "${vectorName}" index name "${ftsIdxName}" collides with an existing index`,
        { field: 'searchVectors' },
      );
    }
    usedNames.add(ftsIdxName);
  }
}
