// ── Entity index definitions ──
// Two ways to write an index mean the same table work:
//   • `using`, `columnOptions`, `expressions`, and `where` as SQL text;
//   • the form core 0.8 uses: `method`, `opclass`, `{ column, opclass }` columns, and `where`
//     as an object.
// The core 0.8 form keeps core 0.8's index names and SQL, so an application that moves up keeps
// its indexes: no rebuild, nothing for `migrate generate` to do.
//
// Key exports: isCore08IndexForm, normalizeEntityIndex, resolveEntityIndexName,
// buildIndexWhereSql, collectRequiredExtensions, collectExtensionsForStatements

import {
  type EntityDefinition,
  type EntityIndexDefinition,
  IndexMethod,
  type IndexOpClass,
  type IndexWherePredicate,
  type IndexWhereValue,
} from '../types/entity.js';
import type { FieldDescriptor } from '../types/fields.js';
import { assertSafeSqlColumn, camelToSnake, shortHash } from './search-vector.js';

export interface OpClassRule {
  methods: readonly IndexMethod[];
  fieldTypes: readonly FieldDescriptor['type'][];
  extension: string | null;
  forbidEncrypted: boolean;
}

/** What each operator class of the core 0.8 form may be used with. */
export const OPCLASS_RULES: Record<IndexOpClass, OpClassRule> = {
  gin_trgm_ops: {
    methods: [IndexMethod.gin],
    fieldTypes: ['string', 'enum'],
    extension: 'pg_trgm',
    forbidEncrypted: true,
  },
  gist_trgm_ops: {
    methods: [IndexMethod.gist],
    fieldTypes: ['string', 'enum'],
    extension: 'pg_trgm',
    forbidEncrypted: true,
  },
  jsonb_ops: {
    methods: [IndexMethod.gin],
    fieldTypes: ['json'],
    extension: null,
    forbidEncrypted: false,
  },
  jsonb_path_ops: {
    methods: [IndexMethod.gin],
    fieldTypes: ['json'],
    extension: null,
    forbidEncrypted: false,
  },
  text_pattern_ops: {
    methods: [IndexMethod.btree],
    fieldTypes: ['string', 'enum'],
    extension: null,
    forbidEncrypted: true,
  },
  varchar_pattern_ops: {
    methods: [IndexMethod.btree],
    fieldTypes: ['string', 'enum'],
    extension: null,
    forbidEncrypted: true,
  },
};

/** An entry in the core 0.8 form: its `where` is an object. */
interface Core08IndexDefinition extends EntityIndexDefinition {
  where?: IndexWherePredicate;
}

/**
 * Whether an entry uses the core 0.8 form. Entries both forms write alike (`['email']`,
 * `{ columns, unique, name }`) are not: they give the same index either way.
 */
export function isCore08IndexForm(
  entry: string[] | EntityIndexDefinition,
): entry is Core08IndexDefinition {
  if (Array.isArray(entry)) return false;
  return (
    entry.method !== undefined ||
    entry.opclass !== undefined ||
    (entry.where !== undefined && typeof entry.where !== 'string') ||
    (Array.isArray(entry.columns) && entry.columns.some((column) => typeof column === 'object'))
  );
}

export interface NormalizedIndexColumn {
  column: string;
  opclass?: IndexOpClass;
}

export interface NormalizedEntityIndex {
  columns: NormalizedIndexColumn[];
  unique: boolean;
  method: IndexMethod;
  where?: IndexWherePredicate;
  name?: string;
}

/** A core 0.8 form entry with its shorthands resolved. */
export function normalizeEntityIndex(entry: EntityIndexDefinition): NormalizedEntityIndex {
  const columns = entry.columns.map((spec): NormalizedIndexColumn => {
    const column = typeof spec === 'string' ? spec : spec.column;
    const opclass = (typeof spec === 'string' ? undefined : spec.opclass) ?? entry.opclass;
    return opclass ? { column, opclass } : { column };
  });
  return {
    columns,
    unique: entry.unique === true,
    method: entry.method ?? IndexMethod.btree,
    ...(entry.where && typeof entry.where !== 'string' ? { where: entry.where } : {}),
    ...(entry.name ? { name: entry.name } : {}),
  };
}

function isNotNullMarker(value: IndexWhereValue): value is { isNotNull: true } {
  return typeof value === 'object' && value !== null && value.isNotNull === true;
}

function sqlLiteral(value: string | number | boolean): string {
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error(`Index where predicate numeric value must be finite, got ${value}`);
  }
  return String(value);
}

/** The SQL of a `where` object, in a fixed order. */
export function buildIndexWhereSql(where: IndexWherePredicate): string {
  const clauses: string[] = [];
  for (const key of Object.keys(where).sort()) {
    const value = where[key];
    if (value === undefined) continue;
    const column = assertSafeSqlColumn(key);
    if (value === null) clauses.push(`${column} IS NULL`);
    else if (isNotNullMarker(value)) clauses.push(`${column} IS NOT NULL`);
    else clauses.push(`${column} = ${sqlLiteral(value)}`);
  }
  return clauses.join(' AND ');
}

function hasJsonGinShorthand(
  entry: EntityIndexDefinition,
  fields: EntityDefinition['fields'],
): boolean {
  const [first, ...rest] = entry.columns;
  return (
    entry.using === 'gin' &&
    (entry.expressions ?? []).length === 0 &&
    typeof first === 'string' &&
    rest.length === 0 &&
    entry.columnOptions?.[first]?.opclass === undefined &&
    fields[first]?.type === 'json'
  );
}

/**
 * The PostgreSQL name of an index.
 *
 * In the core 0.8 form, a name covers the method, operator classes and predicate with a hash
 * (`migrate push` does not notice a change in those under an unchanged name). The hashed text
 * must stay as core 0.8 writes it: a different one renames, and so rebuilds, existing indexes.
 */
export function resolveEntityIndexName(
  tableName: string,
  entry: string[] | EntityIndexDefinition,
  fields: EntityDefinition['fields'] = {},
): string {
  if (!isCore08IndexForm(entry)) {
    const def: EntityIndexDefinition = Array.isArray(entry) ? { columns: entry } : entry;
    const columns = (def.columns as string[]).map(camelToSnake).join('_');
    const name = def.name ?? `${tableName}_${columns}_idx`;
    return hasJsonGinShorthand(def, fields) ? `${name}_gin` : name;
  }

  const index = normalizeEntityIndex(entry);
  const columns = index.columns.map((spec) => camelToSnake(spec.column)).join('_');
  const where = index.where ? buildIndexWhereSql(index.where) : '';
  const plain =
    index.method === IndexMethod.btree && !where && index.columns.every((spec) => !spec.opclass);
  if (plain) return index.name ?? `${tableName}_${columns}_idx`;

  const hash = shortHash(
    JSON.stringify({
      method: index.method,
      unique: index.unique,
      columns: index.columns.map((spec) => [camelToSnake(spec.column), spec.opclass ?? null]),
      where: where || null,
    }),
  );
  if (index.name) return `${index.name}_${hash}`;
  return index.method === IndexMethod.btree
    ? `${tableName}_${columns}_${hash}_idx`
    : `${tableName}_${columns}_${index.method}_${hash}_idx`;
}

/** Operator classes that come from an extension, by class name. */
const EXTENSION_OF_OPCLASS = Object.entries(OPCLASS_RULES).flatMap(([opclass, rule]) =>
  rule.extension
    ? [{ extension: rule.extension, pattern: new RegExp(`\\b${opclass}\\b`, 'i') }]
    : [],
);

function extensionsNamedIn(sql: string): string[] {
  return EXTENSION_OF_OPCLASS.filter(({ pattern }) => pattern.test(sql)).map(
    ({ extension }) => extension,
  );
}

/** The PostgreSQL extensions the entities' indexes need (`pg_trgm` for trigram classes). */
export function collectRequiredExtensions(entities: readonly EntityDefinition[]): string[] {
  const needed = new Set<string>();
  for (const entity of entities) {
    for (const entry of entity.indexes ?? []) {
      if (!entry || Array.isArray(entry)) continue;
      const sql = isCore08IndexForm(entry)
        ? normalizeEntityIndex(entry).columns.map((spec) => spec.opclass)
        : [
            ...Object.values(entry.columnOptions ?? {}).map((options) => options.opclass),
            ...(entry.expressions ?? []),
          ];
      for (const extension of extensionsNamedIn(sql.join(' '))) needed.add(extension);
    }
  }
  return [...needed].sort();
}

/** Of those extensions, the ones these DDL statements use. */
export function collectExtensionsForStatements(
  entities: readonly EntityDefinition[],
  statements: readonly string[],
): string[] {
  const used = new Set(statements.flatMap(extensionsNamedIn));
  return collectRequiredExtensions(entities).filter((extension) => used.has(extension));
}
