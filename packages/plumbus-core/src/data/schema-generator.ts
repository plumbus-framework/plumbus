import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type PgTableWithColumns,
} from 'drizzle-orm/pg-core';
import { IndexMethod, type EntityDefinition } from '../types/entity.js';
import type { FieldDescriptor } from '../types/fields.js';
import {
  buildIndexWhereSql,
  buildSearchVectorExpression,
  buildSearchVectorIndexName,
  camelToSnake,
  normalizeEntityIndex,
  resolveEntityIndexName,
} from './search-vector.js';

/**
 * Convert an EntityDefinition into a Drizzle pgTable schema.
 * Returns the Drizzle table object ready for use in queries and migrations.
 */
export function generateDrizzleSchema(entity: EntityDefinition): PgTableWithColumns<any> {
  const tableName = camelToSnake(entity.name);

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

  // Use 3-arg form: pgTable(name, columns, (table) => indexes)
  return pgTable(tableName, columns, (table) => {
    const indexes: any[] = [];

    if (entity.indexes) {
      for (const entry of entity.indexes) {
        if (!entry) continue;
        const norm = normalizeEntityIndex(entry);
        if (norm.columns.length === 0) continue;

        const idxName = resolveEntityIndexName(tableName, entry);
        const colExprs = norm.columns
          .map((spec) => {
            const col = (table as any)[spec.column];
            if (!col) return null;
            return spec.opclass ? col.op(spec.opclass) : col;
          })
          .filter(Boolean);

        if (colExprs.length > 0) {
          const [first, ...rest] = colExprs;
          let idxBuilder: any;
          if (norm.method === IndexMethod.btree) {
            idxBuilder = (norm.unique ? uniqueIndex(idxName) : index(idxName)).on(first, ...rest);
          } else {
            idxBuilder = index(idxName).using(norm.method, first, ...rest);
          }
          if (norm.where && Object.keys(norm.where).length > 0) {
            idxBuilder = idxBuilder.where(sql.raw(buildIndexWhereSql(norm.where)));
          }
          indexes.push(idxBuilder);
        }
      }
    }

    // Declarative full-text search vectors → GIN expression indexes (no synthetic column)
    if (entity.searchVectors) {
      for (const [vectorName, vectorDef] of Object.entries(entity.searchVectors)) {
        const ftsIdxName = buildSearchVectorIndexName(tableName, vectorName, vectorDef);
        const expr = buildSearchVectorExpression(vectorDef);
        indexes.push(index(ftsIdxName).using('gin', sql.raw(expr)));
      }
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
 */
export function generateSchemas(
  entities: EntityDefinition[],
): Map<string, PgTableWithColumns<any>> {
  const schemas = new Map<string, PgTableWithColumns<any>>();
  for (const entity of entities) {
    schemas.set(entity.name, generateDrizzleSchema(entity));
  }
  return schemas;
}
