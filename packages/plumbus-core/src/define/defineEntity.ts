import { exactDecimalFields, exactDecimalSize, normalizeDecimal } from '../fields/exact-decimal.js';
import { z } from 'zod';
import {
  buildSearchVectorIndexName,
  camelToSnake,
  normalizeEntityIndex,
  normalizeSearchVectorColumns,
  OPCLASS_RULES,
  PG_IDENTIFIER_MAX_BYTES,
  pgIdentifierByteLength,
  resolveEntityIndexName,
  SEARCH_VECTOR_MAX_COLUMNS,
} from '../data/search-vector.js';
import { deepFreeze } from '../types/deep-freeze.js';
import {
  IndexMethod,
  IndexOpClass,
  SearchConfig,
  SearchWeight,
  type EntityDefinition,
  type EntityIndexDefinition,
  type EntityRetention,
  type IndexWhereValue,
  type SearchVectorDefinition,
} from '../types/entity.js';
import type { FieldDescriptor } from '../types/fields.js';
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
}

const IndexMethodValues = Object.values(IndexMethod) as [IndexMethod, ...IndexMethod[]];
const IndexOpClassValues = Object.values(IndexOpClass) as [IndexOpClass, ...IndexOpClass[]];
const SearchConfigValues = Object.values(SearchConfig) as [SearchConfig, ...SearchConfig[]];
const SearchWeightValues = Object.values(SearchWeight) as [SearchWeight, ...SearchWeight[]];

const IndexMethodSchema = z.enum(IndexMethodValues);
const IndexOpClassSchema = z.enum(IndexOpClassValues);
const SearchConfigSchema = z.enum(SearchConfigValues);
const SearchWeightSchema = z.enum(SearchWeightValues);

const SQL_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const IndexColumnSpecSchema = z.union([
  z.string().min(1),
  z
    .object({
      column: z.string().min(1),
      opclass: IndexOpClassSchema.optional(),
    })
    .strict(),
]);

const IndexWhereValueSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.object({ isNotNull: z.literal(true) }).strict(),
]);

const ExtendedIndexObjectSchema = z
  .object({
    columns: z.array(IndexColumnSpecSchema).min(1),
    unique: z.boolean().optional(),
    method: IndexMethodSchema.optional(),
    opclass: IndexOpClassSchema.optional(),
    where: z.record(z.string(), IndexWhereValueSchema).optional(),
    name: z
      .string()
      .regex(SQL_IDENTIFIER_RE, 'Index name must be a valid SQL identifier')
      .optional(),
  })
  .strict();

const LegacyIndexEntrySchema = z.union([
  z.array(z.string()),
  z.object({
    columns: z.array(z.string()),
    unique: z.boolean().optional(),
  }),
]);

const SearchVectorColumnSchema = z.union([
  z.string().min(1),
  z
    .object({
      field: z.string().min(1),
      weight: SearchWeightSchema.optional(),
    })
    .strict(),
]);

const SearchVectorDefinitionSchema = z
  .object({
    config: SearchConfigSchema,
    columns: z.array(SearchVectorColumnSchema).min(1).max(SEARCH_VECTOR_MAX_COLUMNS),
    indexName: z
      .string()
      .regex(SQL_IDENTIFIER_RE, 'Search vector indexName must be a valid SQL identifier')
      .optional(),
  })
  .strict();

const VECTOR_NAME_RE = /^[a-z][A-Za-z0-9]{0,23}$/;
const RESERVED_VECTOR_NAMES = new Set(['id', 'tenantId', 'createdAt', 'updatedAt', 'deletedAt']);

function isExtendedIndexEntry(rawEntry: string[] | EntityIndexDefinition): boolean {
  if (Array.isArray(rawEntry)) return false;
  if (
    rawEntry.method !== undefined ||
    rawEntry.opclass !== undefined ||
    rawEntry.where !== undefined ||
    rawEntry.name !== undefined
  ) {
    return true;
  }
  return Array.isArray(rawEntry.columns) && rawEntry.columns.some((c) => typeof c !== 'string');
}

function getOwnFieldDescriptor(
  config: DefineEntityInput,
  fieldName: string,
): FieldDescriptor | undefined {
  return Object.hasOwn(config.fields, fieldName) ? config.fields[fieldName] : undefined;
}

function getFieldType(
  fieldName: string,
  config: DefineEntityInput,
): FieldDescriptor['type'] | null {
  const explicit = getOwnFieldDescriptor(config, fieldName);
  if (explicit) return explicit.type;
  if (fieldName === 'tenantId' && config.tenantScoped) return 'string';
  if (fieldName === 'createdAt' || fieldName === 'updatedAt') return 'timestamp';
  return null;
}

function validateWhereValueType(
  entityName: string,
  fieldName: string,
  fieldType: FieldDescriptor['type'],
  descriptor: FieldDescriptor | undefined,
  value: IndexWhereValue,
): void {
  if (value === null || (typeof value === 'object' && value.isNotNull === true)) {
    return;
  }
  const exact = exactDecimalSize(descriptor);
  const ok = exact
    ? normalizeDecimal(value, exact) !== undefined
    : ((fieldType === 'string' ||
        fieldType === 'enum' ||
        fieldType === 'id' ||
        fieldType === 'relation') &&
        typeof value === 'string') ||
      ((fieldType === 'number' || fieldType === 'decimal') && typeof value === 'number') ||
      (fieldType === 'boolean' && typeof value === 'boolean');

  if (!ok) {
    throwDefineValidationError(
      `Entity "${entityName}": index where predicate value for "${fieldName}" (${fieldType}) has incompatible type "${typeof value}"`,
      { field: 'indexes' },
    );
  }

  if (
    descriptor?.type === 'enum' &&
    typeof value === 'string' &&
    !descriptor.values.includes(value)
  ) {
    throwDefineValidationError(
      `Entity "${entityName}": index where predicate value "${value}" is not a valid enum value for "${fieldName}" (${descriptor.values.join(', ')})`,
      { field: 'indexes' },
    );
  }
}

export function defineEntity(config: DefineEntityInput): EntityDefinition {
  if (!config.name) {
    throwDefineValidationError('Entity name is required', { field: 'name' });
  }
  if (!config.fields || Object.keys(config.fields).length === 0) {
    throwDefineValidationError(`Entity "${config.name}": at least one field is required`, {
      field: 'fields',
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

  const tableName = camelToSnake(config.name);
  const usedIndexNames = new Set<string>();

  if (config.tenantScoped) {
    usedIndexNames.add(`${tableName}_tenant_id_idx`);
  }

  // ── Validate indexes (Stage 1) ──
  if (config.indexes) {
    for (const rawEntry of config.indexes) {
      const extended = isExtendedIndexEntry(rawEntry);
      const parsed = extended
        ? ExtendedIndexObjectSchema.safeParse(rawEntry)
        : LegacyIndexEntrySchema.safeParse(rawEntry);

      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => i.message).join('; ');
        throwDefineValidationError(`Entity "${config.name}": invalid index definition: ${msg}`, {
          field: 'indexes',
        });
      }

      const norm = normalizeEntityIndex(rawEntry);

      // Legacy empty entries (e.g. `[]` or `{ columns: [] }`) are skipped by schema-generator,
      // matching 0.8.x behavior without breaking existing apps on upgrade.
      if (!extended && norm.columns.length === 0) {
        continue;
      }

      if (norm.unique && norm.method !== IndexMethod.btree) {
        throwDefineValidationError(
          `Entity "${config.name}": unique indexes are only supported with method "btree", got "${norm.method}"`,
          { field: 'indexes' },
        );
      }

      if (norm.method === IndexMethod.hash && norm.columns.length > 1) {
        throwDefineValidationError(
          `Entity "${config.name}": hash indexes support at most one column, got ${norm.columns.length}`,
          { field: 'indexes' },
        );
      }

      for (const colSpec of norm.columns) {
        const fieldType = getFieldType(colSpec.column, config);
        if (!fieldType) {
          throwDefineValidationError(
            `Entity "${config.name}": index references unknown field "${colSpec.column}"`,
            { field: 'indexes' },
          );
        }

        if (colSpec.opclass) {
          const rule = OPCLASS_RULES[colSpec.opclass];
          if (!rule.methods.includes(norm.method)) {
            throwDefineValidationError(
              `Entity "${config.name}": opclass "${colSpec.opclass}" requires method ${rule.methods.map((m) => `"${m}"`).join(' or ')}, got "${norm.method}"`,
              { field: 'indexes' },
            );
          }
          if (!rule.fieldTypes.includes(fieldType)) {
            throwDefineValidationError(
              `Entity "${config.name}": opclass "${colSpec.opclass}" cannot be used on field "${colSpec.column}" of type "${fieldType}"`,
              { field: 'indexes' },
            );
          }
          const descriptor = getOwnFieldDescriptor(config, colSpec.column);
          if (rule.forbidEncrypted && descriptor?.options.encrypted === true) {
            throwDefineValidationError(
              `Entity "${config.name}": opclass "${colSpec.opclass}" cannot index encrypted field "${colSpec.column}"`,
              { field: 'indexes' },
            );
          }
        } else if (norm.method === IndexMethod.gin && fieldType !== 'json') {
          throwDefineValidationError(
            `Entity "${config.name}": gin index on "${colSpec.column}" (${fieldType}) requires an explicit opclass (e.g. "gin_trgm_ops" for strings) or a json field`,
            { field: 'indexes' },
          );
        } else if (norm.method === IndexMethod.gist) {
          throwDefineValidationError(
            `Entity "${config.name}": gist index on "${colSpec.column}" (${fieldType}) requires an explicit opclass (e.g. "gist_trgm_ops")`,
            { field: 'indexes' },
          );
        }
      }

      if (norm.where) {
        const whereKeys = Object.keys(norm.where);
        if (whereKeys.length === 0) {
          throwDefineValidationError(
            `Entity "${config.name}": index where predicate must specify at least one field`,
            { field: 'indexes' },
          );
        }
        for (const key of whereKeys) {
          const fieldType = getFieldType(key, config);
          if (!fieldType) {
            throwDefineValidationError(
              `Entity "${config.name}": index where predicate references unknown field "${key}"`,
              { field: 'indexes' },
            );
          }
          if (!SQL_IDENTIFIER_RE.test(camelToSnake(key))) {
            throwDefineValidationError(
              `Entity "${config.name}": index where predicate field "${key}" is not a valid SQL identifier`,
              { field: 'indexes' },
            );
          }
          const val = norm.where[key];
          if (val !== undefined) {
            validateWhereValueType(
              config.name,
              key,
              fieldType,
              getOwnFieldDescriptor(config, key),
              val,
            );
          }
        }
      }

      const idxName = resolveEntityIndexName(tableName, rawEntry);
      if (extended && pgIdentifierByteLength(idxName) > PG_IDENTIFIER_MAX_BYTES) {
        throwDefineValidationError(
          `Entity "${config.name}": index name "${idxName}" exceeds PostgreSQL's ${PG_IDENTIFIER_MAX_BYTES}-byte limit; provide a shorter explicit "name"`,
          { field: 'indexes' },
        );
      }
      if (extended && usedIndexNames.has(idxName)) {
        throwDefineValidationError(`Entity "${config.name}": duplicate index name "${idxName}"`, {
          field: 'indexes',
        });
      }
      usedIndexNames.add(idxName);
    }
  }

  // ── Validate searchVectors (Stage 2) ──
  if (config.searchVectors) {
    for (const [vectorName, def] of Object.entries(config.searchVectors)) {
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

        const descriptor = getOwnFieldDescriptor(config, col.field);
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
      if (usedIndexNames.has(ftsIdxName)) {
        throwDefineValidationError(
          `Entity "${config.name}": search vector "${vectorName}" index name "${ftsIdxName}" collides with an existing index`,
          { field: 'searchVectors' },
        );
      }
      usedIndexNames.add(ftsIdxName);
    }
  }

  return deepFreeze({ ...config });
}
