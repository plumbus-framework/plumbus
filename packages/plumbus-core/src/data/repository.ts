import { types as nodeTypes } from 'node:util';
import {
  and,
  asc,
  avg,
  count,
  countDistinct,
  desc,
  eq,
  getTableColumns,
  getTableName,
  gt,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  lte,
  max,
  min,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
  sum,
} from 'drizzle-orm';
import { getTableConfig, type PgTableWithColumns } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { recordAuditBatch } from '../audit/index.js';
import {
  DataForbiddenError,
  DataInternalError,
  DataValidationError,
} from '../errors/data-errors.js';
import { ErrorHints } from '../errors/hints.js';
import {
  type DecimalSize,
  exactDecimalFields,
  requireDecimal,
  sumDecimals,
} from '../fields/index.js';
import type { AuditService } from '../types/audit.js';
import {
  type AggregateOptions,
  type AggregateRow,
  type AggregateValue,
  type ConditionalUpdateResult,
  type CreateManyOptions,
  type FrameworkRepository,
  type Page,
  type PageOptions,
  type QueryFilters,
  type QueryOptions,
  type SetWriteOptions,
  type SetWriteResult,
  TextSearchMode,
  type TextSearchOptions,
  type UpdateOptions,
} from '../types/context.js';
import type { EntityDefinition, SearchVectorDefinition } from '../types/entity.js';
import type { AuthContext } from '../types/security.js';
import {
  decryptFieldValue,
  encryptFieldValue,
  getEncryptedFields,
  isEncryptedValue,
} from './field-encryption.js';
import {
  AUDIT_MASK_TOKEN,
  getAuditSilentFields,
  getMaskedFields,
  maskSensitiveValues,
} from './mask-fields.js';
import { resolveSelectedFields } from './projection.js';
import {
  type CursorValue,
  decodeKeysetValues,
  defaultReadCeilingPolicy,
  encodeKeysetCursor,
  type KeysetKey,
  planReadBound,
  type ReadCeilingOperation,
  type ReadCeilingPolicy,
  resolveKeysetKeys,
} from './read-ceiling.js';
import {
  buildSearchVectorExpression,
  getTsQueryFunction,
  normalizeSearchVectorColumns,
  TEXT_SEARCH_MAX_QUERY_LENGTH,
} from './search-vector.js';

const VALID_TEXT_SEARCH_MODES = new Set<string>(Object.values(TextSearchMode));

/**
 * Column types whose `in` list is sent as one typed array parameter. Other types (enums named by
 * the host, json, timestamps) keep one parameter per value, as before.
 */
const ARRAY_PARAM_TYPE =
  /^(uuid|text|integer|bigint|smallint|real|double precision|boolean|numeric(\(\d+(, ?\d+)?\))?|varchar(\(\d+\))?|character varying(\(\d+\))?)$/;

/**
 * The cast of such an array parameter. drizzle turns off the driver's own encoding of numeric
 * arrays, so one is sent as text and converted by PostgreSQL.
 */
function arrayCast(sqlType: string): SQL {
  return sql.raw(sqlType.startsWith('numeric') ? `text[]::${sqlType}[]` : `${sqlType}[]`);
}

/** `in` values per column that a summary audit row lists before it gives only their number. */
const SUMMARY_IN_LIST_MAX = 1000;

export interface RepositoryOptions {
  entity: EntityDefinition;
  table: PgTableWithColumns<any>;
  db: PostgresJsDatabase;
  auth: AuthContext;
  audit?: AuditService;
  /** Enable soft-delete — sets deletedAt instead of hard delete (default: false) */
  softDelete?: boolean;
  /** Bypass tenant-scope filtering for cross-tenant admin access (default: false) */
  bypassTenantScope?: boolean;
  /** AES-256-GCM key for `encrypted: true` string fields (from PLUMBUS_ENCRYPTION_KEY) */
  encryptionKey?: Buffer;
  /**
   * Rows one read may return without `{ unbounded: true }`, and what happens past it.
   * Default: {@link defaultReadCeilingPolicy} (1000 rows, `warn`). `EntityRegistry` passes the
   * host's policy (`data.readCeiling` / `data.readCeilingMode`).
   */
  readCeiling?: ReadCeilingPolicy;
  /** Optional precomputed masked field names (from EntityRegistry) */
  maskedFields?: string[];
  /** Optional precomputed masked field set (from EntityRegistry) */
  maskedFieldSet?: ReadonlySet<string>;
  /** Optional precomputed encrypted field names (from EntityRegistry) */
  encryptedFields?: string[];
  /** Optional precomputed encrypted field set (from EntityRegistry) */
  encryptedFieldSet?: ReadonlySet<string>;
  /** Optional precomputed audit-silent field set (from EntityRegistry) */
  auditSilentFieldSet?: ReadonlySet<string>;
  /** Optional precomputed Drizzle table columns (from EntityRegistry) */
  tableColumns?: Record<string, unknown>;
  /** Optional precomputed table column name set (from EntityRegistry) */
  columnNameSet?: ReadonlySet<string>;
  /** Optional precomputed exact decimal field map (from EntityRegistry) */
  exactDecimals?: ReadonlyMap<string, DecimalSize>;
}

const timestampColumnsCache = new WeakMap<PgTableWithColumns<any>, readonly string[]>();

/** Columns whose driver mapping takes a `Date` and fails on a string. */
function getTimestampColumns(table: PgTableWithColumns<any>): readonly string[] {
  let names = timestampColumnsCache.get(table);
  if (!names) {
    const columns = (getTableColumns(table) ?? {}) as Record<string, { columnType?: string }>;
    names = Object.keys(columns).filter((name) => columns[name]?.columnType === 'PgTimestamp');
    timestampColumnsCache.set(table, names);
  }
  return names;
}

/** A date and time with a time zone, so the instant does not depend on the server's zone. */
const ISO_INSTANT = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The instant of an ISO string, or `undefined`: a day that does not exist must not roll over. */
function parseIsoInstant(value: string): Date | undefined {
  const day = ISO_INSTANT.exec(value)?.[1];
  if (day === undefined) return undefined;
  const midnight = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day) {
    return undefined;
  }
  const instant = new Date(value);
  return Number.isNaN(instant.getTime()) ? undefined : instant;
}

/**
 * Creates a Repository<T> for an entity that automatically enforces
 * tenant isolation, emits audit records on mutations, and masks
 * sensitive fields in audit logs.
 */
export function createRepository<
  T = Record<string, unknown>,
  TCreate extends Record<string, unknown> = Record<string, any>,
  TUpdate extends Record<string, unknown> = Record<string, any>,
>(options: RepositoryOptions): FrameworkRepository<T, TCreate, TUpdate> {
  const {
    entity,
    table,
    db,
    auth,
    audit,
    softDelete = false,
    bypassTenantScope = false,
    encryptionKey,
  } = options;
  const readCeiling = options.readCeiling ?? defaultReadCeilingPolicy();

  /** Where this entity's mutations are recorded: nowhere for an entity declared `audit: 'none'`. */
  const mutationAudit = entity.audit === 'none' ? undefined : audit;
  const maskedFields = options.maskedFields ?? getMaskedFields(entity);
  const maskedFieldSet =
    options.maskedFieldSet ?? (maskedFields.length > 0 ? new Set(maskedFields) : undefined);
  const auditSilentFields = options.auditSilentFieldSet ?? new Set(getAuditSilentFields(entity));
  /** True when the update changes nothing but `auditSilent` fields (plus the framework's `updatedAt`). */
  function isAuditSilentUpdate(updates: Record<string, unknown>): boolean {
    if (auditSilentFields.size === 0) return false;
    let hasOther = false;
    for (const key in updates) {
      if (!Object.hasOwn(updates, key) || key === 'updatedAt') continue;
      if (!auditSilentFields.has(key)) return false;
      hasOther = true;
    }
    return hasOther;
  }
  const encryptedFields = options.encryptedFields ?? getEncryptedFields(entity);
  const encryptedFieldSet =
    options.encryptedFieldSet ??
    (encryptedFields.length > 0 ? new Set(encryptedFields) : undefined);
  let cachedTableColumns = options.tableColumns;
  let cachedColumnNameSet = options.columnNameSet;
  function getColumnMeta(): {
    columns: Record<string, unknown>;
    columnNames: ReadonlySet<string>;
  } {
    if (!cachedTableColumns) {
      cachedTableColumns = getTableColumns(table) as Record<string, unknown>;
    }
    if (!cachedColumnNameSet) {
      cachedColumnNameSet = new Set(Object.keys(cachedTableColumns));
    }
    return { columns: cachedTableColumns, columnNames: cachedColumnNameSet };
  }
  const isTenantScoped = entity.tenantScoped === true;
  const hasDeletedAt = 'deletedAt' in table;
  const exactDecimals = options.exactDecimals ?? exactDecimalFields(entity.fields);

  async function assertTenantContext(operation: string): Promise<void> {
    if (!isTenantScoped || bypassTenantScope) return;
    if (auth.tenantId) return;
    if (audit) {
      await audit.record(`${entity.name}.tenant_denied`, {
        operation,
        actor: auth.userId,
        reason: 'missing_tenant_context',
        // A refusal: recorded as `denied`, so it survives the rollback of the transaction
        // that attempted the access (success records of a rolled-back transaction are dropped).
        outcome: 'denied',
      });
    }
    throw new DataForbiddenError(
      `${ErrorHints.tenantContextRequired} Tenant-scoped entity "${entity.name}" requires auth.tenantId`,
      { entity: entity.name, operation },
    );
  }

  function tenantFilter(): SQL | undefined {
    if (!isTenantScoped || bypassTenantScope) return undefined;
    if (!auth.tenantId) {
      // assertTenantContext() should run before tenantFilter(); defensive only.
      throw new DataForbiddenError(
        `${ErrorHints.tenantContextRequired} Tenant-scoped entity "${entity.name}" requires auth.tenantId`,
        { entity: entity.name },
      );
    }
    const tenantCol = (table as any).tenantId;
    if (!tenantCol) return undefined;
    return eq(tenantCol, auth.tenantId);
  }

  /** Filter out soft-deleted records when soft-delete is enabled */
  function softDeleteFilter(): SQL | undefined {
    if (!softDelete || !hasDeletedAt) return undefined;
    return isNull((table as any).deletedAt);
  }

  function maskData(data: Record<string, unknown>): Record<string, unknown> {
    if (!maskedFieldSet) return data;
    return maskSensitiveValues(data, maskedFieldSet, AUDIT_MASK_TOKEN) as Record<string, unknown>;
  }

  function assertQueryableField(fieldName: string, operation: string): void {
    if (!encryptionKey || !encryptedFieldSet) return;
    if (!encryptedFieldSet.has(fieldName)) return;
    throw new DataValidationError(`Cannot query encrypted field "${fieldName}"`, {
      entity: entity.name,
      field: fieldName,
      operation,
    });
  }

  function collectQueryFieldNames(query?: Partial<T>, options?: QueryOptions): string[] {
    const names: string[] = [];
    if (query) {
      for (const key of Object.keys(query)) {
        names.push(key);
      }
    }
    if (options?.in) {
      for (const key of Object.keys(options.in)) {
        names.push(key);
      }
    }
    if (options?.notIn) {
      for (const key of Object.keys(options.notIn)) {
        names.push(key);
      }
    }
    if (options?.notEq) {
      for (const key of Object.keys(options.notEq)) {
        names.push(key);
      }
    }
    if (options?.search?.columns) {
      for (const col of options.search.columns) {
        names.push(col);
      }
    }
    if (options?.dateFilters) {
      for (const key of Object.keys(options.dateFilters)) {
        names.push(key);
      }
    }
    if (options?.contains) {
      for (const key of Object.keys(options.contains)) {
        names.push(key);
      }
    }
    if (options?.orderBy) {
      const specs =
        typeof options.orderBy === 'string' ? [{ column: options.orderBy }] : options.orderBy;
      for (const spec of specs) {
        names.push(spec.column);
      }
    }
    return names;
  }

  function assertQueryableFields(
    query?: Partial<T>,
    options?: QueryOptions,
    operation = 'findMany',
  ): void {
    if (!encryptionKey || !encryptedFieldSet) return;
    for (const fieldName of collectQueryFieldNames(query, options)) {
      assertQueryableField(fieldName, operation);
    }
  }

  /**
   * Encrypt the configured fields of `stored` in place. Returns their plaintext strings, for
   * `decryptWrittenRow` (a snapshot, so later changes by the caller cannot corrupt it).
   */
  function encryptStoredFields(
    stored: Record<string, unknown>,
  ): Record<string, string> | undefined {
    if (!encryptionKey) return undefined;
    let plaintexts: Record<string, string> | undefined;
    for (const field of encryptedFields) {
      const value = stored[field];
      if (typeof value === 'string' && value.length > 0 && !isEncryptedValue(value)) {
        // Only snapshot well-formed strings for plaintext overlay: AES-GCM encodes UTF-8,
        // which replaces lone surrogates with U+FFFD, so malformed strings must decrypt
        // back from ciphertext to preserve write/read agreement.
        if (!hasLoneSurrogate(value)) {
          if (!plaintexts) plaintexts = Object.create(null) as Record<string, string>;
          plaintexts[field] = value;
        }
        stored[field] = encryptFieldValue(value, encryptionKey);
      }
    }
    return plaintexts;
  }

  /**
   * Prepare a shallow copy of `record` for storage: encrypted fields encrypted, exact decimals
   * checked. The caller's input is never changed.
   */
  function toStoredFields(
    record: Record<string, unknown>,
    extra?: Record<string, unknown>,
  ): { stored: Record<string, unknown>; plaintexts: Record<string, string> | undefined } {
    const stored: Record<string, unknown> = extra ? { ...record, ...extra } : { ...record };
    const plaintexts = encryptStoredFields(stored);
    normalizeColumnValues(stored);
    return { stored, plaintexts };
  }

  /** Check exact decimals, and turn ISO strings for timestamp columns into a `Date`. In place. */
  function normalizeColumnValues(stored: Record<string, unknown>): void {
    for (const [field, size] of exactDecimals) {
      if (stored[field] == null) continue;
      stored[field] = requireDecimal(stored[field], size, { entity: entity.name, field });
    }
    convertIsoTimestamps(stored);
  }

  /** Turn ISO strings for timestamp columns into a `Date`, the only form the driver accepts. */
  function convertIsoTimestamps(stored: Record<string, unknown>): void {
    for (const field of getTimestampColumns(table)) {
      const value = stored[field];
      if (typeof value !== 'string') continue;
      const instant = parseIsoInstant(value);
      if (instant) stored[field] = instant;
    }
  }

  function decryptRecordFields(record: Record<string, unknown>): Record<string, unknown> {
    if (encryptedFields.length === 0) return record;
    const decrypted = { ...record };
    if (encryptionKey) {
      for (let i = 0; i < encryptedFields.length; i++) {
        const field = encryptedFields[i];
        if (field === undefined) continue;
        const value = decrypted[field];
        if (typeof value === 'string' && isEncryptedValue(value)) {
          decrypted[field] = decryptFieldValue(value, encryptionKey);
        }
      }
    }
    return decrypted;
  }

  function decryptRow(row: T | undefined): T | null {
    if (!row) return null;
    if (encryptedFields.length === 0) return row;
    return decryptRecordFields(row as Record<string, unknown>) as T;
  }

  /** Always a new array: the driver (or a query cache) may hand out the same one again. */
  function decryptRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const row of rows) {
      if (row) out.push(decryptRecordFields(row));
    }
    return out;
  }

  /**
   * Decrypt a row returned from a write mutation (`create`, `createMany`, `update`, `updateWhere`).
   * For encrypted fields supplied in the write payload whose returned ciphertext matches
   * the ciphertext we just produced, overlay the pre-encryption plaintext snapshot directly
   * instead of running redundant AES-256-GCM decryption. Fields not supplied in the write
   * payload (e.g., untouched encrypted columns on `update`) or modified by the database are
   * decrypted normally.
   */
  function decryptWrittenRow(
    row: T | undefined,
    plaintexts: Record<string, string> | undefined,
    stored: Record<string, unknown>,
  ): T | null {
    if (!row) return null;
    if (encryptedFields.length === 0) return row;
    const record = row as Record<string, unknown>;
    let decrypted: Record<string, unknown> | undefined;
    for (const field of encryptedFields) {
      const value = record[field];
      if (typeof value !== 'string' || !isEncryptedValue(value)) continue;
      const orig = plaintexts?.[field];
      if (orig !== undefined && stored[field] === value) {
        if (!decrypted) decrypted = { ...record };
        decrypted[field] = orig;
      } else if (encryptionKey) {
        if (!decrypted) decrypted = { ...record };
        decrypted[field] = decryptFieldValue(value, encryptionKey);
      }
    }
    return (decrypted ?? record) as T;
  }

  async function auditMutation(action: string, data: Record<string, unknown>): Promise<void> {
    if (!mutationAudit) return;
    await mutationAudit.record(`${entity.name}.${action}`, {
      ...maskData(data),
      _maskedFields: maskedFields,
    });
  }

  /**
   * `col = ANY($1::type[])`: one array parameter however long the list, so no list crosses
   * PostgreSQL's 65,535 bind-parameter limit and every length shares one statement text. Each
   * value goes through the column's own driver mapping first, as `inArray` would have done.
   */
  function anyOf(column: any, values: ReadonlyArray<string | number>): SQL {
    const sqlType = typeof column.getSQLType === 'function' ? String(column.getSQLType()) : '';
    if (!ARRAY_PARAM_TYPE.test(sqlType)) return inArray(column, values as any[]);
    const encoded = values.map((value) =>
      typeof column.mapToDriverValue === 'function' ? column.mapToDriverValue(value) : value,
    );
    return sql`${column} = ANY(${sql.param(encoded)}::${arrayCast(sqlType)})`;
  }

  /**
   * `col <> ALL($1::type[])`: the column holds none of `values`, sent as one array parameter
   * like `anyOf`. Other column types: `col NOT IN (…)`.
   */
  function noneOf(column: any, values: ReadonlyArray<string | number>): SQL {
    const sqlType = typeof column.getSQLType === 'function' ? String(column.getSQLType()) : '';
    if (!ARRAY_PARAM_TYPE.test(sqlType)) return notInArray(column, values as any[]);
    const encoded = values.map((value) =>
      typeof column.mapToDriverValue === 'function' ? column.mapToDriverValue(value) : value,
    );
    return sql`${column} <> ALL(${sql.param(encoded)}::${arrayCast(sqlType)})`;
  }

  /** `col @> $1::jsonb` for a json field; any other field is refused. */
  function containsCondition(fieldName: string, value: unknown): SQL {
    const descriptor = entity.fields[fieldName];
    const column = (table as any)[fieldName];
    if (!descriptor || descriptor.type !== 'json' || !column) {
      throw new DataValidationError(
        `contains on "${entity.name}": "${fieldName}" is not a json field of the entity`,
        { entity: entity.name, field: fieldName, operation: 'contains' },
      );
    }
    if (value === undefined) {
      throw new DataValidationError(
        `contains on "${entity.name}": no value given for "${fieldName}"`,
        { entity: entity.name, field: fieldName, operation: 'contains' },
      );
    }
    return sql`${column} @> ${JSON.stringify(value)}::jsonb`;
  }

  interface ResolvedTextSearch {
    exprSql: SQL;
    tsQuerySql: SQL;
  }

  function resolveTextSearch(
    options: QueryOptions | undefined,
    operation: string,
  ): ResolvedTextSearch | null {
    const ts = options?.textSearch;
    if (!ts) return null;

    const vectors = entity.searchVectors;
    if (!vectors || !Object.hasOwn(vectors, ts.vector)) {
      throw new DataValidationError(
        `Unknown search vector "${ts.vector}" on entity "${entity.name}"`,
        { entity: entity.name, field: 'textSearch', vector: ts.vector, operation },
      );
    }
    const def = vectors[ts.vector] as SearchVectorDefinition;

    const mode = ts.mode ?? TextSearchMode.websearch;
    if (!VALID_TEXT_SEARCH_MODES.has(mode)) {
      throw new DataValidationError(`Invalid textSearch mode "${String(mode)}"`, {
        entity: entity.name,
        field: 'textSearch',
        mode,
        operation,
      });
    }

    if (typeof ts.query !== 'string') {
      throw new DataValidationError('textSearch.query must be a string', {
        entity: entity.name,
        field: 'textSearch',
        operation,
      });
    }
    if (ts.query.includes('\u0000')) {
      throw new DataValidationError('textSearch.query must not contain NUL bytes', {
        entity: entity.name,
        field: 'textSearch',
        operation,
      });
    }
    if (ts.query.length > TEXT_SEARCH_MAX_QUERY_LENGTH) {
      throw new DataValidationError(
        `textSearch.query exceeds maximum length of ${TEXT_SEARCH_MAX_QUERY_LENGTH} characters`,
        {
          entity: entity.name,
          field: 'textSearch',
          length: ts.query.length,
          maxLength: TEXT_SEARCH_MAX_QUERY_LENGTH,
          operation,
        },
      );
    }

    for (const col of normalizeSearchVectorColumns(def)) {
      assertQueryableField(col.field, operation);
    }

    if (ts.query.trim().length === 0) {
      // For a read, a blank query is no filter. A write with it would change every row.
      if (operation === 'deleteMany' || operation === 'updateMany') {
        throw new DataValidationError(`${operation}: textSearch.query must not be blank`, {
          entity: entity.name,
          field: 'textSearch',
          operation,
        });
      }
      return null;
    }

    const exprSql = sql.raw(buildSearchVectorExpression(def));
    const tsQueryFn = getTsQueryFunction(mode);
    const tsQuerySql = sql`${sql.raw(tsQueryFn)}(${sql.raw(`'${def.config}'::regconfig`)}, ${ts.query})`;

    return { exprSql, tsQuerySql };
  }

  function buildConditions(
    query?: Partial<T>,
    options?: QueryOptions,
    operation = 'findMany',
    textSearch = resolveTextSearch(options, operation),
  ): SQL[] {
    assertQueryableFields(query, options);
    const conditions: SQL[] = [];
    const tf = tenantFilter();
    if (tf) conditions.push(tf);
    const sdf = softDeleteFilter();
    if (sdf) conditions.push(sdf);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        const c = (table as any)[k];
        if (c) conditions.push(eq(c, v as any));
      }
    }
    if (options?.dateFilters) {
      for (const [k, r] of Object.entries(options.dateFilters)) {
        const c = (table as any)[k];
        if (!c) continue;
        if (r.gte) conditions.push(gte(c, r.gte));
        if (r.lte) conditions.push(lte(c, r.lte));
      }
    }
    if (options?.in) {
      for (const [k, vals] of Object.entries(options.in)) {
        const c = (table as any)[k];
        if (!c) continue;
        // An empty allow-list allows nothing. Dropping the filter instead (as earlier
        // releases did) turned "rows for none of these ids" into "every row".
        conditions.push(vals.length ? anyOf(c, vals) : sql`false`);
      }
    }
    if (options?.contains) {
      for (const [k, value] of Object.entries(options.contains)) {
        conditions.push(containsCondition(k, value));
      }
    }
    if (options?.notIn) {
      for (const [k, vals] of Object.entries(options.notIn)) {
        const c = (table as any)[k];
        if (!c) continue;
        // An empty exclusion list excludes nothing. A NULL column is excluded, as by `notEq`
        // (`col <> ALL(...)` is NULL, not TRUE, for a NULL column).
        if (vals.length) conditions.push(noneOf(c, vals));
      }
    }
    if (options?.notEq) {
      for (const [k, v] of Object.entries(options.notEq)) {
        const c = (table as any)[k];
        if (c) conditions.push(ne(c, v as any));
      }
    }
    if (options?.search?.term) {
      const cols = options.search.columns.map((c) => (table as any)[c]).filter(Boolean);
      if (cols.length) {
        // Escape LIKE metacharacters so a user term matches literally. Postgres ILIKE
        // treats % and _ as wildcards and \ as the default escape char; without this a
        // term like "50%" or "a_b" would match far more rows (and diverges from the
        // literal-substring semantics of the in-memory test repository).
        const escaped = options.search.term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
        const like = `%${escaped}%`;
        const ors = cols.map((c: any) => ilike(c, like));
        conditions.push((ors.length === 1 ? ors[0] : or(...ors)) as SQL);
      }
    }
    if (textSearch) conditions.push(sql`${textSearch.exprSql} @@ ${textSearch.tsQuerySql}`);
    return conditions;
  }

  /**
   * The statement shape every set-based write shares: the filters (tenant scope, soft delete,
   * the caller's query and filters), and the bounded id subquery that picks at most `limit`
   * of the matching rows in a stable order. The outer statement repeats the filters, so a row
   * changed by another transaction since the subquery read it is re-checked before it is
   * written (PostgreSQL re-evaluates the outer WHERE on the newest row version).
   */
  function planSetWrite(
    operation: 'deleteMany' | 'updateMany',
    query: Partial<T> | undefined,
    setOptions: SetWriteOptions,
  ): { limit: number; conditions: SQL[]; inner: any } {
    const limit = setOptions?.limit;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new DataValidationError(`${operation} needs limit: a whole number of at least 1`, {
        entity: entity.name,
        operation,
        field: 'limit',
      });
    }
    if (
      setOptions.audit !== undefined &&
      setOptions.audit !== 'per-row' &&
      setOptions.audit !== 'summary'
    ) {
      throw new DataValidationError(`${operation} audit must be 'per-row' or 'summary'`, {
        entity: entity.name,
        operation,
        field: 'audit',
      });
    }
    const conditions = buildConditions(query, filtersOf(setOptions), operation);
    const idColumn = (table as any).id;
    let inner: any = db.select({ id: idColumn }).from(table).where(combine(conditions));
    inner = setOptions.orderBy
      ? applyOrder(inner, { orderBy: setOptions.orderBy, orderDir: setOptions.orderDir ?? 'asc' })
      : inner.orderBy(asc(idColumn));
    inner = inner.limit(limit);
    return { limit, conditions, inner };
  }

  /** `textSearch` as an audit row records it: no query text when a searched field is masked. */
  function auditedTextSearch(
    textSearch: TextSearchOptions | undefined,
    maskedSet: ReadonlySet<string>,
  ): TextSearchOptions | undefined {
    const def = textSearch && entity.searchVectors?.[textSearch.vector];
    if (!def) return undefined;
    const masked = normalizeSearchVectorColumns(def).some((column) => maskedSet.has(column.field));
    return masked ? { ...textSearch, query: AUDIT_MASK_TOKEN } : textSearch;
  }

  /** The filter of a set-based write as a summary audit row records it, masked. */
  function auditedFilter(query: Partial<T> | undefined, setOptions: SetWriteOptions) {
    const maskedSet = new Set(maskedFields);
    const maskValue = (fieldName: string, value: unknown) =>
      maskedSet.has(fieldName) ? AUDIT_MASK_TOKEN : value;
    const maskEach = (record: Record<string, unknown> | undefined) =>
      record
        ? Object.fromEntries(Object.entries(record).map(([k, v]) => [k, maskValue(k, v)]))
        : undefined;
    const listsOf = (lists: Record<string, Array<string | number>> | undefined) =>
      lists
        ? Object.fromEntries(
            Object.entries(lists).map(([k, vals]) => {
              const shown = maskedSet.has(k) ? vals.map(() => AUDIT_MASK_TOKEN) : vals;
              return [
                k,
                shown.length > SUMMARY_IN_LIST_MAX
                  ? {
                      values: shown.slice(0, SUMMARY_IN_LIST_MAX),
                      total: shown.length,
                      truncated: true,
                    }
                  : shown,
              ];
            }),
          )
        : undefined;
    const inLists = listsOf(setOptions.in);
    const search = setOptions.search
      ? {
          columns: setOptions.search.columns,
          term: setOptions.search.columns.some((c) => maskedSet.has(c))
            ? AUDIT_MASK_TOKEN
            : setOptions.search.term,
        }
      : undefined;
    return Object.fromEntries(
      Object.entries({
        where: query ? maskData(query as Record<string, unknown>) : undefined,
        in: inLists,
        notIn: listsOf(setOptions.notIn),
        notEq: maskEach(setOptions.notEq),
        dateFilters: maskEach(setOptions.dateFilters as Record<string, unknown> | undefined),
        contains: maskEach(setOptions.contains),
        search,
        textSearch: auditedTextSearch(setOptions.textSearch, maskedSet),
        orderBy: setOptions.orderBy,
      }).filter(([, v]) => v !== undefined),
    );
  }

  /**
   * Audit rows of a set-based write: per row (the rows a loop of single writes leaves) or one
   * summary row. Nothing when no row changed.
   */
  async function auditSetWrite(
    action: 'delete' | 'update',
    ids: string[],
    query: Partial<T> | undefined,
    setOptions: SetWriteOptions,
    limit: number,
    updateData?: Record<string, unknown>,
  ): Promise<void> {
    if (!mutationAudit || ids.length === 0) return;
    if ((setOptions.audit ?? 'per-row') === 'per-row') {
      const values = updateData ? maskData(updateData) : undefined;
      await recordAuditBatch(
        mutationAudit,
        ids.map((id) => ({
          eventType: `${entity.name}.${action}`,
          // Exactly what `delete(id)` / `update(id, …)` record for one row.
          metadata: { id, ...values, _maskedFields: maskedFields },
        })),
      );
      return;
    }
    await mutationAudit.record(`${entity.name}.${action}Many`, {
      count: ids.length,
      limit,
      filter: auditedFilter(query, setOptions),
      ...(updateData ? { values: maskData(updateData) } : {}),
      _maskedFields: maskedFields,
    });
  }

  function combine(conds: SQL[]): SQL | undefined {
    return conds.length > 1 ? and(...conds) : conds[0];
  }

  function applyOrder(qb: any, options?: QueryOptions): any {
    if (!options?.orderBy) return qb;
    const spec =
      typeof options.orderBy === 'string'
        ? [{ column: options.orderBy, dir: options.orderDir }]
        : options.orderBy;
    const cols = spec
      .map((s) => {
        const c = (table as any)[s.column];
        if (!c) return null;
        return (s.dir ?? options.orderDir) === 'asc' ? asc(c) : desc(c);
      })
      .filter(Boolean) as SQL[];
    return cols.length ? qb.orderBy(...cols) : qb;
  }

  /** Only the WHERE filters of a call (no order, limit or aggregate keys). */
  function filtersOf(options?: QueryFilters): QueryOptions | undefined {
    return options
      ? {
          dateFilters: options.dateFilters,
          search: options.search,
          textSearch: options.textSearch,
          in: options.in,
          notIn: options.notIn,
          notEq: options.notEq,
          contains: options.contains,
        }
      : undefined;
  }

  /** A `findPage` sort key's column: it must exist and be queryable (never encrypted). */
  function keysetColumn(key: KeysetKey): any {
    assertQueryableField(key.column, 'findPage');
    const column = (table as any)[key.column];
    if (!column) {
      throw new DataValidationError(
        `findPage on "${entity.name}": "${key.column}" is not a column of the entity`,
        { entity: entity.name, field: key.column, operation: 'findPage' },
      );
    }
    return column;
  }

  /**
   * Rows strictly after the cursor row in the order `keys`:
   * (k1 > v1) OR (k1 = v1 AND k2 > v2) OR … — `<` for a descending key.
   */
  function keysetAfter(keys: KeysetKey[], columns: any[], cursor: CursorValue[]): SQL {
    const values = cursor.map((value) =>
      typeof value === 'object' ? sql`${value.d}::timestamptz` : value,
    );
    const branches: SQL[] = keys.map((key, i) => {
      const parts: SQL[] = [];
      for (let j = 0; j < i; j++) parts.push(eq(columns[j], values[j]));
      parts.push(key.dir === 'asc' ? gt(columns[i], values[i]) : lt(columns[i], values[i]));
      return (parts.length === 1 ? parts[0] : and(...parts)) as SQL;
    });
    return (branches.length === 1 ? branches[0] : or(...branches)) as SQL;
  }

  /** Shared by findMany and findManyFields; `fields` narrows the SQL columns. */
  async function queryMany(
    query: Partial<T> | undefined,
    options: QueryOptions | undefined,
    fields?: readonly unknown[],
    operation: ReadCeilingOperation = 'findMany',
  ): Promise<Record<string, unknown>[]> {
    await assertTenantContext('findMany');
    const bound = planReadBound(readCeiling, entity.name, operation, options);
    let selection: Record<string, unknown> | undefined;
    if (fields !== undefined) {
      const { columns, columnNames } = getColumnMeta();
      const selected = resolveSelectedFields(fields, columnNames);
      if (selected) {
        selection = {};
        for (const name of selected) {
          selection[name] = columns[name];
        }
      }
    }
    const textSearch = resolveTextSearch(options, operation);
    const where = combine(buildConditions(query, options, operation, textSearch));
    let qb = (selection ? db.select(selection as any) : db.select()).from(table).where(where);
    if (textSearch && !options?.orderBy) {
      qb = qb.orderBy(
        desc(sql`ts_rank(${textSearch.exprSql}, ${textSearch.tsQuerySql})`),
        asc((table as any).id),
      ) as typeof qb;
    } else {
      qb = applyOrder(qb, options);
    }
    if (bound.sqlLimit !== undefined) {
      qb = qb.limit(bound.sqlLimit) as typeof qb;
    }
    if (options?.offset != null) {
      qb = qb.offset(Math.max(0, options.offset)) as typeof qb;
    }
    const result = await qb;
    const rows = Array.isArray(result) ? result : [];
    bound.check(rows.length);
    return decryptRows(rows);
  }

  return {
    async findById(id: string): Promise<T | null> {
      await assertTenantContext('findById');
      const conditions: SQL[] = [];
      const idCol = (table as any).id;
      if (idCol) {
        conditions.push(eq(idCol, id));
      }
      const tf = tenantFilter();
      if (tf) conditions.push(tf);
      const sdf = softDeleteFilter();
      if (sdf) conditions.push(sdf);

      const where = conditions.length > 1 ? and(...conditions) : conditions[0];

      const rows = await db.select().from(table).where(where).limit(1);

      return decryptRow(rows[0] as T | undefined);
    },

    async create(data: TCreate): Promise<T> {
      await assertTenantContext('create');
      const { stored: record, plaintexts } = toStoredFields(data);

      // Inject tenantId for tenant-scoped entities
      if (isTenantScoped && !bypassTenantScope && auth.tenantId) {
        record.tenantId = auth.tenantId;
      }

      const rows = await db.insert(table).values(record).returning();
      const created = decryptWrittenRow(rows[0] as T | undefined, plaintexts, record);
      if (!created) {
        throw new DataInternalError(`Failed to create "${entity.name}" record`, {
          entity: entity.name,
        });
      }
      await auditMutation('create', record);
      return created;
    },

    async createMany(records: TCreate[], createOptions?: CreateManyOptions): Promise<T[]> {
      const auditMode = createOptions?.audit ?? 'summary';
      if (auditMode !== 'summary' && auditMode !== 'per-row') {
        throw new DataValidationError(`createMany audit must be 'per-row' or 'summary'`, {
          entity: entity.name,
          operation: 'createMany',
          field: 'audit',
        });
      }
      if (records.length === 0) return [];
      await assertTenantContext('createMany');

      const injectTenantId =
        isTenantScoped && !bypassTenantScope && auth.tenantId ? auth.tenantId : undefined;
      const prepared: Record<string, unknown>[] = new Array(records.length);
      const preparedPlaintexts: Array<Record<string, string> | undefined> = new Array(
        records.length,
      );
      for (let i = 0; i < records.length; i++) {
        const { stored: record, plaintexts } = toStoredFields(records[i] as TCreate);
        if (injectTenantId) {
          record.tenantId = injectTenantId;
        }
        prepared[i] = record;
        preparedPlaintexts[i] = plaintexts;
      }

      let rows: unknown[];
      const preparedExecutor = getPreparedBulkExecutor(db);
      const bulkTableMeta =
        prepared.length >= BULK_INSERT_MIN_ROWS &&
        (preparedExecutor !== null ||
          (typeof (db as { execute?: unknown }).execute === 'function' &&
            !hasIncompatibleBulkDbOptions(db)))
          ? getCachedBulkTableMeta(table)
          : null;
      const bulkPlan = bulkTableMeta !== null ? buildBulkInsertPlan(bulkTableMeta, prepared) : null;

      if (bulkPlan && bulkTableMeta) {
        const executeBulkChunk = async (
          executor: PostgresJsDatabase,
          jsonPayload: string,
        ): Promise<Record<string, unknown>[]> => {
          const chunkPrepared = getPreparedBulkExecutor(executor);
          if (chunkPrepared !== null) {
            // Execute through Drizzle's prepared query in array mode (`RETURNING "col", ...`
            // with no AS aliases) so transactions, Drizzle query-cache `onMutate` invalidation,
            // and postgres.js column/row/value transforms all match Drizzle's own `.insert()`.
            const query = sql`INSERT INTO ${sql.raw(bulkTableMeta.tableRef)} (${sql.raw(bulkPlan.insertColsSql)}) SELECT ${sql.raw(bulkPlan.selectColsSql)} FROM jsonb_to_recordset(${jsonPayload}::jsonb) AS _bulk(${sql.raw(bulkPlan.recordsetDefSql)}) RETURNING ${sql.raw(bulkTableMeta.returningPositionalColsSql)}`;
            const rawResult = await chunkPrepared.session
              .prepareQuery(
                chunkPrepared.dialect.sqlToQuery(query),
                undefined,
                undefined,
                true,
                (rawRows: unknown) => rawRows,
                { type: 'insert', tables: [bulkTableMeta.cacheTableName] },
              )
              .execute();
            if (!Array.isArray(rawResult)) {
              throw new DataInternalError(`Failed to create "${entity.name}" records in bulk`, {
                entity: entity.name,
              });
            }
            return mapPositionalBulkReturnedRows(
              rawResult,
              bulkTableMeta.allColumns,
              bulkTableMeta.driverMapFlags,
            );
          }

          const query = sql`INSERT INTO ${sql.raw(bulkTableMeta.tableRef)} (${sql.raw(bulkPlan.insertColsSql)}) SELECT ${sql.raw(bulkPlan.selectColsSql)} FROM jsonb_to_recordset(${jsonPayload}::jsonb) AS _bulk(${sql.raw(bulkPlan.recordsetDefSql)}) RETURNING ${sql.raw(bulkTableMeta.returningColsSql)}`;
          const rawResult = await executor.execute(query);
          const rawRows = Array.isArray(rawResult)
            ? rawResult
            : Array.isArray((rawResult as { rows?: unknown[] } | null)?.rows)
              ? (rawResult as { rows: unknown[] }).rows
              : null;
          if (!rawRows) {
            throw new DataInternalError(`Failed to create "${entity.name}" records in bulk`, {
              entity: entity.name,
            });
          }
          return mapBulkReturnedRows(
            rawRows as Record<string, unknown>[],
            bulkTableMeta.driverMapColumns,
          );
        };

        if (bulkPlan.payloads.length === 1) {
          rows = await executeBulkChunk(db, bulkPlan.payloads[0] as string);
        } else {
          const runBulkChunks = async (executor: PostgresJsDatabase): Promise<unknown[]> => {
            const collected: unknown[] = [];
            for (const payload of bulkPlan.payloads) {
              const inserted = await executeBulkChunk(executor, payload);
              collected.push(...inserted);
            }
            return collected;
          };
          rows =
            typeof (db as { transaction?: unknown }).transaction === 'function'
              ? await db.transaction((tx) => runBulkChunks(tx as unknown as PostgresJsDatabase))
              : await runBulkChunks(db);
        }
      } else {
        // Chunk multi-row INSERTs to stay safely below PostgreSQL's 65,535 bind-parameter limit.
        // When multiple chunks are needed, wrap them in a transaction so createMany stays atomic.
        const colCount = Math.max(1, Object.keys(prepared[0] ?? {}).length);
        const maxRowsPerBatch = Math.max(1, Math.min(500, Math.floor(32_000 / colCount)));
        if (prepared.length <= maxRowsPerBatch) {
          rows = await db.insert(table).values(prepared).returning();
        } else {
          const insertChunks = async (executor: PostgresJsDatabase): Promise<unknown[]> => {
            const collected: unknown[] = [];
            for (let i = 0; i < prepared.length; i += maxRowsPerBatch) {
              const chunk = prepared.slice(i, i + maxRowsPerBatch);
              const inserted = await executor.insert(table).values(chunk).returning();
              collected.push(...inserted);
            }
            return collected;
          };
          rows =
            typeof (db as { transaction?: unknown }).transaction === 'function'
              ? await db.transaction((tx) => insertChunks(tx as unknown as PostgresJsDatabase))
              : await insertChunks(db);
        }
      }

      if (mutationAudit && auditMode === 'per-row') {
        // Exactly the row `create(data)` records for each record, inserted together.
        await recordAuditBatch(
          mutationAudit,
          prepared.map((record) => ({
            eventType: `${entity.name}.create`,
            metadata: { ...maskData(record), _maskedFields: maskedFields },
          })),
        );
      } else {
        // One summary audit row per batch instead of N per-row audits.
        // auditMutation applies maskData() recursively, so avoid double-masking here.
        await auditMutation('createMany', {
          count: prepared.length,
          sample: prepared[0] ?? {},
        });
      }

      return rows.map((row, idx) => {
        const stored = prepared[idx];
        const decrypted = stored
          ? decryptWrittenRow(row as T | undefined, preparedPlaintexts[idx], stored)
          : decryptRow(row as T | undefined);
        if (!decrypted) {
          throw new DataInternalError(`Failed to create "${entity.name}" record in batch`, {
            entity: entity.name,
          });
        }
        return decrypted;
      }) as T[];
    },

    async update(id: string, updates: TUpdate, updateOptions?: UpdateOptions): Promise<any> {
      await assertTenantContext('update');
      const conditions: SQL[] = [];
      const idCol = (table as any).id;
      if (idCol) {
        conditions.push(eq(idCol, id));
      }
      const tf = tenantFilter();
      if (tf) conditions.push(tf);

      const where = conditions.length > 1 ? and(...conditions) : conditions[0];
      if (!where) {
        throw new DataInternalError(
          `Refusing to update "${entity.name}" without a WHERE predicate (no id and no tenant filter)`,
          { entity: entity.name, id },
        );
      }

      const { stored: updateData, plaintexts } = toStoredFields(updates, {
        updatedAt: new Date(),
      });

      // `returning: false` reads back only the id, to tell a missing row; the row's other
      // (possibly wide) columns are not read.
      const quiet = updateOptions?.returning === false;
      const rows = quiet
        ? await db
            .update(table)
            .set(updateData)
            .where(where)
            .returning({ id: (table as any).id })
        : await db.update(table).set(updateData).where(where).returning();

      const updated = decryptWrittenRow(rows[0] as T | undefined, plaintexts, updateData);
      if (!updated) {
        throw new DataInternalError(`Failed to update "${entity.name}" record ${id}`, {
          entity: entity.name,
          id,
        });
      }
      if (!isAuditSilentUpdate(updates as Record<string, unknown>)) {
        await auditMutation('update', { id, ...updateData });
      }
      return quiet ? undefined : updated;
    },

    async updateWhere(
      id: string,
      predicate: Record<string, unknown>,
      updates: Record<string, unknown>,
    ): Promise<ConditionalUpdateResult<T>> {
      await assertTenantContext('updateWhere');
      const conditions: SQL[] = [];
      const idCol = (table as any).id;
      if (idCol) {
        conditions.push(eq(idCol, id));
      }
      const tf = tenantFilter();
      if (tf) conditions.push(tf);
      // Equality predicate; a `null` value maps to SQL `IS NULL` (drizzle `eq`
      // never renders `col = NULL`). Unknown columns are ignored.
      for (const [k, v] of Object.entries(predicate)) {
        const c = (table as any)[k];
        if (!c) continue;
        conditions.push(v === null ? isNull(c) : eq(c, v as any));
      }

      const where = conditions.length > 1 ? and(...conditions) : conditions[0];
      if (!where) {
        throw new DataInternalError(
          `Refusing to updateWhere "${entity.name}" without a WHERE predicate (no id and no tenant filter)`,
          { entity: entity.name, id },
        );
      }

      const { stored: updateData, plaintexts } = toStoredFields(updates, {
        updatedAt: new Date(),
      });

      const rows = await db.update(table).set(updateData).where(where).returning();
      const updated = decryptWrittenRow(rows[0] as T | undefined, plaintexts, updateData);
      if (!updated) {
        return { matched: false, row: null };
      }
      if (!isAuditSilentUpdate(updates as Record<string, unknown>)) {
        await auditMutation('update', { id, ...updateData });
      }
      return { matched: true, row: updated };
    },

    async delete(id: string): Promise<void> {
      await assertTenantContext('delete');
      const conditions: SQL[] = [];
      const idCol = (table as any).id;
      if (idCol) {
        conditions.push(eq(idCol, id));
      }
      const tf = tenantFilter();
      if (tf) conditions.push(tf);

      const where = conditions.length > 1 ? and(...conditions) : conditions[0];
      if (!where) {
        throw new DataInternalError(
          `Refusing to delete "${entity.name}" without a WHERE predicate (no id and no tenant filter)`,
          { entity: entity.name, id },
        );
      }

      if (softDelete && hasDeletedAt) {
        await db
          .update(table)
          .set({ deletedAt: new Date() } as any)
          .where(where);
      } else {
        await db.delete(table).where(where);
      }
      await auditMutation('delete', { id });
    },

    async deleteMany(query: Partial<T> | undefined, setOptions: SetWriteOptions) {
      await assertTenantContext('deleteMany');
      const { limit, conditions, inner } = planSetWrite('deleteMany', query, setOptions);
      const outer = and(inArray((table as any).id, inner), ...conditions) as SQL;
      const rows =
        softDelete && hasDeletedAt
          ? await db
              .update(table)
              .set({ deletedAt: new Date() } as any)
              .where(outer)
              .returning({ id: (table as any).id })
          : await db
              .delete(table)
              .where(outer)
              .returning({ id: (table as any).id });
      const ids = (Array.isArray(rows) ? rows : []).map((row) => String((row as any).id));
      await auditSetWrite('delete', ids, query, setOptions, limit);
      return { count: ids.length, ids } satisfies SetWriteResult;
    },

    async updateMany(
      query: Partial<T> | undefined,
      values: TUpdate,
      setOptions: SetWriteOptions,
    ): Promise<SetWriteResult> {
      await assertTenantContext('updateMany');
      const changes = { ...(values as Record<string, unknown>) };
      const columns = getTableColumns(table);
      for (const key of Object.keys(changes)) {
        if (key === 'id' || key === 'tenantId' || !columns[key]) {
          throw new DataValidationError(`updateMany on "${entity.name}" cannot set "${key}"`, {
            entity: entity.name,
            field: key,
            operation: 'updateMany',
          });
        }
      }
      if (Object.keys(changes).length === 0) {
        throw new DataValidationError(`updateMany on "${entity.name}" needs at least one value`, {
          entity: entity.name,
          operation: 'updateMany',
        });
      }
      const { limit, conditions, inner } = planSetWrite('updateMany', query, setOptions);
      const updateData: Record<string, unknown> = { ...changes, updatedAt: new Date() };
      encryptStoredFields(updateData);
      normalizeColumnValues(updateData);
      const rows = await db
        .update(table)
        .set(updateData)
        .where(and(inArray((table as any).id, inner), ...conditions) as SQL)
        .returning({ id: (table as any).id });
      const ids = (Array.isArray(rows) ? rows : []).map((row) => String((row as any).id));
      if (!isAuditSilentUpdate(changes)) {
        await auditSetWrite('update', ids, query, setOptions, limit, updateData);
      }
      return { count: ids.length, ids };
    },

    findMany(query?: Partial<T>, options?: QueryOptions): Promise<T[]> {
      return queryMany(query, options) as Promise<T[]>;
    },

    findManyFields<K extends keyof T>(
      query: Partial<T> | undefined,
      fields: readonly K[],
      options?: QueryOptions,
    ): Promise<Pick<T, K>[]> {
      return queryMany(query, options, fields ?? null, 'findManyFields') as Promise<Pick<T, K>[]>;
    },

    async exists(query?: Partial<T>, options?: QueryFilters): Promise<boolean> {
      await assertTenantContext('exists');
      const where = combine(buildConditions(query, filtersOf(options), 'exists'));
      const rows = await db.select({ one: sql<number>`1` }).from(table).where(where).limit(1);
      return Array.isArray(rows) && rows.length > 0;
    },

    async findPage(query: Partial<T> | undefined, options: PageOptions): Promise<Page<T>> {
      await assertTenantContext('findPage');
      if (!Number.isInteger(options?.limit) || options.limit < 1) {
        throw new DataValidationError('findPage needs limit: a whole number of at least 1', {
          entity: entity.name,
          operation: 'findPage',
          field: 'limit',
        });
      }
      const bound = planReadBound(readCeiling, entity.name, 'findPage', { limit: options.limit });
      const pageSize = bound.sqlLimit ?? options.limit;
      const keys = resolveKeysetKeys(options.orderBy, options.orderDir);
      const keyColumns = keys.map((key) => keysetColumn(key));
      const conditions = buildConditions(query, filtersOf(options), 'findPage');
      if (options.after !== undefined) {
        const values = decodeKeysetValues(entity.name, keys, options.after);
        conditions.push(keysetAfter(keys, keyColumns, values));
      }
      const order = keys.map((key, i) =>
        key.dir === 'asc' ? asc(keyColumns[i]) : desc(keyColumns[i]),
      );
      let selection: Record<string, unknown> | undefined;
      let selectedFields: string[] | undefined;
      if (options.fields !== undefined) {
        const { columns, columnNames } = getColumnMeta();
        const selected = resolveSelectedFields(options.fields, columnNames);
        if (selected) {
          selectedFields = selected;
          selection = {};
          for (const name of selected) {
            selection[name] = columns[name];
          }
          for (const key of keys) {
            if (!(key.column in selection)) {
              selection[key.column] = columns[key.column];
            }
          }
        }
      }
      // Alias of each timestamp key's full value: the driver's `Date` drops the microseconds.
      const exactAliases = new Map<string, string>();
      keys.forEach((key, i) => {
        if (keyColumns[i].getSQLType?.().startsWith('timestamp')) {
          exactAliases.set(key.column, `__keyset_${i}`);
        }
      });
      if (exactAliases.size > 0) {
        selection = { ...(selection ?? getColumnMeta().columns) };
        for (const [name, alias] of exactAliases) {
          selection[alias] =
            sql<string>`to_char(${(table as any)[name]} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
        }
      }
      const queryBuilder = selection ? db.select(selection as any) : db.select();
      const result = await queryBuilder
        .from(table)
        .where(combine(conditions))
        .orderBy(...order)
        .limit(pageSize + 1);
      const rows = (Array.isArray(result) ? result : []) as Record<string, unknown>[];
      const more = rows.length > pageSize;
      const pageRows = more ? rows.slice(0, pageSize) : rows;
      const last = pageRows[pageRows.length - 1];
      const exactTimes = new Map<string, string>();
      for (const [name, alias] of exactAliases) {
        const time = last?.[alias];
        if (typeof time === 'string') exactTimes.set(name, time);
        for (const row of rows) delete row[alias];
      }
      const nextCursor =
        more && last ? encodeKeysetCursor(entity.name, keys, last, exactTimes) : null;
      const decrypted = decryptRows(pageRows);
      const projected =
        selectedFields === undefined
          ? decrypted
          : decrypted.map((row) => {
              const out: Record<string, unknown> = {};
              for (const name of selectedFields) {
                if (name in row) out[name] = row[name];
              }
              return out;
            });
      return {
        rows: projected as T[],
        nextCursor,
      };
    },

    async count(query?: Partial<T>, options?: QueryFilters): Promise<number> {
      await assertTenantContext('count');
      const where = combine(buildConditions(query, filtersOf(options), 'count'));
      const res = await db.select({ count: count() }).from(table).where(where);
      return Number(res[0]?.count ?? 0);
    },

    async aggregate(query?: Partial<T>, options?: AggregateOptions): Promise<AggregateRow[]> {
      await assertTenantContext('aggregate');

      // WHERE reuses the shared builder (tenant scope, soft-delete, encrypted-
      // field guard, and the query/dateFilters/search/in/notEq filters). Only
      // the filter subset is forwarded — an aggregate `orderBy` may reference
      // aggregate aliases (e.g. `sum_cost`) that are not table columns, so it
      // must not flow into the WHERE/field-validation pass.
      const where = combine(buildConditions(query, filtersOf(options), 'aggregate'));

      const selection: Record<string, any> = {};
      // `sum_*`/`count`/`countDistinct_*` are always numeric; `sum_*` additionally
      // coerces a NULL (empty) result to 0. `avg_*` is numeric-or-null. `min_*`/
      // `max_*` and group columns pass through untouched.
      const numericAliases = new Set<string>();
      const sumAliases = new Set<string>();
      // Sums and averages of exact decimals stay strings; an empty SUM is '0' with the scale.
      const exactSums = new Map<string, number>();

      const groupByExprs: SQL[] = [];
      for (const g of asColumnList(options?.groupBy)) {
        assertQueryableField(g, 'aggregate');
        const col = (table as any)[g];
        if (!col) continue;
        selection[g] = col;
        groupByExprs.push(col);
      }

      const addAgg = (
        cols: string[],
        fn: (c: any) => SQL,
        prefix: string,
        numeric: boolean,
        zeroFill = false,
      ) => {
        for (const c of cols) {
          assertQueryableField(c, 'aggregate');
          const col = (table as any)[c];
          if (!col) continue;
          const alias = `${prefix}_${c}`;
          selection[alias] = fn(col);
          const exact = prefix === 'countDistinct' ? undefined : exactDecimals.get(c);
          if (exact) {
            if (zeroFill) exactSums.set(alias, exact.scale);
            continue;
          }
          if (numeric) numericAliases.add(alias);
          if (zeroFill) sumAliases.add(alias);
        }
      };
      addAgg(asColumnList(options?.sum), (c) => sum(c) as SQL, 'sum', true, true);
      addAgg(asColumnList(options?.avg), (c) => avg(c) as SQL, 'avg', true);
      addAgg(asColumnList(options?.min), (c) => min(c) as SQL, 'min', false);
      addAgg(asColumnList(options?.max), (c) => max(c) as SQL, 'max', false);
      addAgg(
        asColumnList(options?.countDistinct),
        (c) => countDistinct(c) as SQL,
        'countDistinct',
        true,
      );
      if (options?.count) {
        selection.count = count();
        numericAliases.add('count');
      }

      if (Object.keys(selection).length === 0) {
        throw new DataValidationError(
          `aggregate() on "${entity.name}" requires at least one group column or aggregate function`,
          { entity: entity.name, operation: 'aggregate' },
        );
      }

      let qb: any = db.select(selection).from(table).where(where);
      if (groupByExprs.length) qb = qb.groupBy(...groupByExprs);

      if (options?.orderBy) {
        const specs =
          typeof options.orderBy === 'string'
            ? [{ column: options.orderBy, dir: options.orderDir }]
            : options.orderBy;
        const orderExprs = specs
          .map((s) => {
            const expr = (selection[s.column] ?? (table as any)[s.column]) as SQL | undefined;
            if (!expr) return null;
            return (s.dir ?? options.orderDir) === 'asc' ? asc(expr) : desc(expr);
          })
          .filter(Boolean) as SQL[];
        if (orderExprs.length) qb = qb.orderBy(...orderExprs);
      }

      const bound = planReadBound(readCeiling, entity.name, 'aggregate', options);
      if (bound.sqlLimit !== undefined) {
        qb = qb.limit(bound.sqlLimit);
      }

      const result = await qb;
      const rows = Array.isArray(result) ? result : [];
      bound.check(rows.length);
      return rows.map((row) => {
        const out: AggregateRow = {};
        for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
          const exactScale = exactSums.get(k);
          if (exactScale !== undefined) {
            out[k] = v == null ? sumDecimals([], exactScale) : String(v);
          } else if (sumAliases.has(k)) {
            out[k] = v == null ? 0 : Number(v);
          } else if (numericAliases.has(k)) {
            out[k] = v == null ? null : Number(v);
          } else {
            out[k] = v as AggregateValue;
          }
        }
        return out;
      });
    },
  };
}

/** Normalize a string | string[] | undefined column spec to a string[]. */
function asColumnList(value?: string | string[]): string[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

// ── Bulk Insert Helpers (jsonb_to_recordset) ──

const BULK_INSERT_MIN_ROWS = 25;
const BULK_INSERT_MAX_ROWS_PER_STATEMENT = 10_000;
/** Strict max UTF-8 payload size per jsonb_to_recordset statement (4 MiB). */
const BULK_INSERT_MAX_BYTES_PER_STATEMENT = 4 * 1024 * 1024;
const PG_MAX_IDENTIFIER_BYTES = 63;
const SAFE_SQL_TYPE_PATTERN = /^[a-z][a-z0-9\s(),]*$/i;

const SUPPORTED_BULK_COLUMN_TYPES = new Set([
  'PgUUID',
  'PgText',
  'PgVarchar',
  'PgChar',
  'PgInteger',
  'PgSmallInt',
  'PgBigInt53',
  'PgBigInt64',
  'PgNumeric',
  'PgDoublePrecision',
  'PgReal',
  'PgBoolean',
  'PgTimestamp',
  'PgTimestampString',
  'PgDate',
  'PgDateString',
  'PgJsonb',
  'PgEnumColumn',
]);

/**
 * Column types whose Drizzle `mapFromDriverValue` is a pure identity function
 * when not overridden on the column instance. Every other column type (including
 * `PgNumericNumber`, `PgNumericBigInt`, `PgCustomColumn`, integers, dates, JSON)
 * runs `col.mapFromDriverValue` on non-null `RETURNING` values.
 */
const IDENTITY_DRIVER_COLUMN_TYPES = new Set([
  'PgUUID',
  'PgText',
  'PgVarchar',
  'PgChar',
  'PgBoolean',
  'PgEnumColumn',
]);

interface BulkColumnInfo {
  index: number;
  prop: string;
  col: any;
  columnType: string | undefined;
  quotedSqlName: string;
  quotedPropName: string;
  bulkSqlType: string | null;
  hasDefault: boolean;
}

interface BulkTableMeta {
  tableRef: string;
  cacheTableName: string;
  allColumns: BulkColumnInfo[];
  columnsByProp: Map<string, BulkColumnInfo>;
  driverMapColumns: BulkColumnInfo[];
  driverMapFlags: boolean[];
  returningColsSql: string;
  returningPositionalColsSql: string;
  hasClientDefaultFn: boolean;
}

interface BulkInsertPlan {
  insertColsSql: string;
  selectColsSql: string;
  recordsetDefSql: string;
  payloads: string[];
}

const bulkTableMetaCache = new WeakMap<PgTableWithColumns<any>, BulkTableMeta | null>();

function getCachedBulkTableMeta(table: PgTableWithColumns<any>): BulkTableMeta | null {
  if (bulkTableMetaCache.has(table)) {
    return bulkTableMetaCache.get(table) ?? null;
  }
  const meta = extractBulkTableMeta(table);
  bulkTableMetaCache.set(table, meta);
  return meta;
}

function quotePgIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

function hasLoneSurrogate(str: string): boolean {
  const maybeWellFormed = (str as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof maybeWellFormed === 'function') {
    return !maybeWellFormed.call(str);
  }
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if a `JSON.stringify` output contains a surrogate `\uD800`..`\uDFFF` escape
 * (which PostgreSQL's `::jsonb` parser rejects). Literal text like `\\uD800` has an even
 * number of preceding backslashes and is NOT flagged.
 */
function hasLoneSurrogateJsonEscape(json: string): boolean {
  let idx = json.indexOf('\\u');
  while (idx !== -1) {
    if (idx + 5 < json.length) {
      const d1 = json.charCodeAt(idx + 2);
      const d2 = json.charCodeAt(idx + 3);
      // Surrogate hex range: [dD][89a-fA-F][0-9a-fA-F]{2}
      if (
        (d1 === 0x64 || d1 === 0x44) &&
        ((d2 >= 0x38 && d2 <= 0x39) || (d2 >= 0x61 && d2 <= 0x66) || (d2 >= 0x41 && d2 <= 0x46))
      ) {
        let backslashes = 1;
        for (let j = idx - 1; j >= 0 && json.charCodeAt(j) === 0x5c; j--) {
          backslashes++;
        }
        if ((backslashes & 1) === 1) {
          return true;
        }
      }
    }
    idx = json.indexOf('\\u', idx + 2);
  }
  return false;
}

interface PreparedBulkExecutor {
  dialect: {
    sqlToQuery(query: SQL): { sql: string; params: unknown[] };
  };
  session: {
    prepareQuery(
      query: { sql: string; params: unknown[] },
      fields: undefined,
      name: undefined,
      isResponseInArrayMode: boolean,
      customResultMapper: (rows: unknown) => unknown,
      queryMetadata: { type: 'insert'; tables: string[] },
    ): { execute(): Promise<unknown> };
  };
}

function getPreparedBulkExecutor(db: PostgresJsDatabase): PreparedBulkExecutor | null {
  const candidate = db as {
    dialect?: { sqlToQuery?: unknown };
    _?: { session?: { prepareQuery?: unknown } };
    session?: { prepareQuery?: unknown };
  };
  const session = candidate._?.session ?? candidate.session;
  if (
    typeof candidate.dialect?.sqlToQuery === 'function' &&
    typeof session?.prepareQuery === 'function'
  ) {
    return {
      dialect: candidate.dialect as PreparedBulkExecutor['dialect'],
      session: session as PreparedBulkExecutor['session'],
    };
  }
  return null;
}

function hasIncompatibleBulkDbOptions(db: PostgresJsDatabase): boolean {
  // Raw `db.execute()` (used only when Drizzle's `session.prepareQuery` is unavailable)
  // bypasses Drizzle's query-cache invalidation hooks and postgres.js positional decoding.
  if ((db as { $cache?: unknown }).$cache !== undefined) {
    return true;
  }
  const transform = (
    db as {
      $client?: {
        options?: {
          transform?: {
            column?: { from?: unknown };
            row?: { from?: unknown };
            value?: { from?: unknown };
          };
        };
      };
    }
  ).$client?.options?.transform;
  if (
    typeof transform?.column?.from === 'function' ||
    typeof transform?.row?.from === 'function' ||
    typeof transform?.value?.from === 'function'
  ) {
    return true;
  }
  return false;
}

function isPlainDateWithDefaultSerialization(val: unknown): val is Date {
  if (!(val instanceof Date) || Object.getPrototypeOf(val) !== Date.prototype) {
    return false;
  }
  if (
    Object.hasOwn(val, 'toJSON') ||
    Object.hasOwn(val, 'toISOString') ||
    Object.hasOwn(val, 'valueOf') ||
    Object.hasOwn(val, 'getTime') ||
    Object.hasOwn(val, Symbol.toPrimitive)
  ) {
    return false;
  }
  return Number.isFinite(Date.prototype.getTime.call(val));
}

function isValidBulkColumnValue(columnType: string | undefined, val: unknown): boolean {
  switch (columnType) {
    case 'PgBoolean':
      return typeof val === 'boolean';
    case 'PgTimestamp':
    case 'PgDate':
      return isPlainDateWithDefaultSerialization(val);
    case 'PgTimestampString':
    case 'PgDateString':
    case 'PgNumeric':
    case 'PgText':
    case 'PgVarchar':
    case 'PgChar':
    case 'PgUUID':
    case 'PgEnumColumn':
      return typeof val === 'string' && !hasLoneSurrogate(val);
    case 'PgInteger':
    case 'PgSmallInt':
    case 'PgBigInt53':
      return typeof val === 'number' && Number.isInteger(val);
    case 'PgDoublePrecision':
    case 'PgReal':
      return typeof val === 'number' && Number.isFinite(val);
    case 'PgBigInt64':
      return typeof val === 'bigint';
    case 'PgJsonb': {
      const t = typeof val;
      if (t === 'string') return !hasLoneSurrogate(val as string);
      if (t === 'boolean') return true;
      if (t === 'number') return Number.isFinite(val);
      if (nodeTypes.isDate(val)) return isPlainDateWithDefaultSerialization(val);
      if (nodeTypes.isBoxedPrimitive(val)) {
        // Boxed primitives (including cross-realm `new Number(NaN)` -> JSON `null`) differ
        // between `jsonb_to_recordset` (SQL NULL) and Drizzle's standalone JSONB bind.
        return false;
      }
      if (t === 'object' && val !== null) {
        if (Buffer.isBuffer(val) || ArrayBuffer.isView(val) || isSqlLike(val as object)) {
          return false;
        }
        // Custom `toJSON()` receives the enclosing column property key inside the recordset
        // row object rather than `""` (as in Drizzle's standalone `JSON.stringify(val)`), and
        // returning `null` would map to SQL `NULL` rather than JSONB `'null'`. Fall back.
        if (typeof (val as { toJSON?: unknown }).toJSON === 'function') {
          return false;
        }
        return true;
      }
      return false;
    }
    default:
      return false;
  }
}

function resolveBulkSqlType(col: any): string | null {
  const columnType = col?.columnType as string | undefined;
  if (!columnType || !SUPPORTED_BULK_COLUMN_TYPES.has(columnType)) return null;
  if (col.generated || col.generatedIdentity) return null;

  if (columnType === 'PgEnumColumn') {
    const enumName = (col.enum?.enumName ?? col.getSQLType?.()) as string | undefined;
    if (!enumName) return null;
    const enumSchema = col.enum?.schema as string | undefined;
    return enumSchema
      ? `${quotePgIdent(enumSchema)}.${quotePgIdent(enumName)}`
      : quotePgIdent(enumName);
  }

  const sqlType = col.getSQLType?.() as string | undefined;
  if (!sqlType || !SAFE_SQL_TYPE_PATTERN.test(sqlType)) return null;
  return sqlType;
}

function extractBulkTableMeta(table: PgTableWithColumns<any>): BulkTableMeta | null {
  try {
    const tableName = getTableName(table);
    const columns = getTableColumns(table);
    if (!tableName || !columns) return null;

    const entries = Object.entries(columns);
    if (entries.length === 0) return null;

    const schema = getTableConfig(table).schema;
    const tableRef = schema
      ? `${quotePgIdent(schema)}.${quotePgIdent(tableName)}`
      : quotePgIdent(tableName);
    // Match Drizzle's `extractUsedTable(table)` which keys query-cache invalidation by
    // `Table.Symbol.BaseName` (critical for `pgTableCreator`-prefixed tables).
    const baseNameSymbol = Symbol.for('drizzle:BaseName');
    const rawBaseName = (table as unknown as Record<symbol, unknown>)[baseNameSymbol];
    const cacheBaseName = typeof rawBaseName === 'string' && rawBaseName ? rawBaseName : tableName;
    const cacheTableName = schema ? `${schema}.${cacheBaseName}` : cacheBaseName;

    const allColumns: BulkColumnInfo[] = [];
    const columnsByProp = new Map<string, BulkColumnInfo>();
    const driverMapColumns: BulkColumnInfo[] = [];
    const driverMapFlags: boolean[] = [];
    const returningParts: string[] = [];
    const returningPositionalParts: string[] = [];
    let hasClientDefaultFn = false;

    for (let index = 0; index < entries.length; index++) {
      const [prop, col] = entries[index] as [string, any];
      if (!col || typeof col.name !== 'string') return null;

      // Drizzle `casing` (e.g. `snake_case`) rewrites unnamed (`keyAsName`) columns at SQL
      // build time; raw `col.name` would bypass that transform. Fall back to Drizzle.
      if (col.keyAsName) return null;

      // `AS _bulk("prop" type)` and `RETURNING col AS "prop"` emit property names as PostgreSQL
      // identifiers; identifiers > 63 UTF-8 bytes are silently truncated by PG.
      if (Buffer.byteLength(prop, 'utf8') > PG_MAX_IDENTIFIER_BYTES) return null;

      if (col.defaultFn || col.onUpdateFn || col.generated || col.generatedIdentity) {
        hasClientDefaultFn = true;
      }

      const quotedSqlName = quotePgIdent(col.name);
      const quotedPropName = quotePgIdent(prop);
      const bulkSqlType = resolveBulkSqlType(col);
      const columnType = col.columnType as string | undefined;

      const info: BulkColumnInfo = {
        index,
        prop,
        col,
        columnType,
        quotedSqlName,
        quotedPropName,
        bulkSqlType,
        hasDefault: Boolean(col.hasDefault),
      };

      allColumns.push(info);
      columnsByProp.set(prop, info);

      const needsDriverMap =
        typeof col.mapFromDriverValue === 'function' &&
        (!columnType ||
          !IDENTITY_DRIVER_COLUMN_TYPES.has(columnType) ||
          Object.hasOwn(col, 'mapFromDriverValue'));
      driverMapFlags.push(needsDriverMap);
      if (needsDriverMap) {
        driverMapColumns.push(info);
      }

      returningParts.push(
        col.name === prop ? quotedSqlName : `${quotedSqlName} AS ${quotedPropName}`,
      );
      returningPositionalParts.push(quotedSqlName);
    }

    return {
      tableRef,
      cacheTableName,
      allColumns,
      columnsByProp,
      driverMapColumns,
      driverMapFlags,
      returningColsSql: returningParts.join(', '),
      returningPositionalColsSql: returningPositionalParts.join(', '),
      hasClientDefaultFn,
    };
  } catch {
    return null;
  }
}

function isSqlLike(value: object): boolean {
  return 'queryChunks' in value || typeof (value as { getSQL?: unknown }).getSQL === 'function';
}

function buildBulkInsertPlan(
  meta: BulkTableMeta,
  prepared: Record<string, unknown>[],
): BulkInsertPlan | null {
  if (meta.hasClientDefaultFn || prepared.length < BULK_INSERT_MIN_ROWS) return null;

  const presentCounts = new Int32Array(meta.allColumns.length);
  let needsProjection = false;

  for (let i = 0; i < prepared.length; i++) {
    const row = prepared[i] as Record<string, unknown>;
    for (const key in row) {
      if (!Object.hasOwn(row, key)) continue;
      const val = row[key];
      const info = meta.columnsByProp.get(key);
      if (!info) {
        if (val !== undefined) needsProjection = true;
        continue;
      }
      if (val === undefined) continue;
      if (info.bulkSqlType === null) return null;

      presentCounts[info.index] = (presentCounts[info.index] ?? 0) + 1;

      if (val === null) continue;
      if (!isValidBulkColumnValue(info.columnType, val)) return null;
      if (typeof val === 'bigint') {
        needsProjection = true;
      }
    }
  }

  const includedColumns: BulkColumnInfo[] = [];
  for (let i = 0; i < meta.allColumns.length; i++) {
    const info = meta.allColumns[i] as BulkColumnInfo;
    const count = presentCounts[i] ?? 0;
    if (count === 0) continue;
    // If some rows omit a column that other rows supply, fall back to Drizzle's multi-row
    // VALUES(..., DEFAULT, ...). The database may have a default the entity does not declare
    // (a hand-edited migration), and jsonb_to_recordset would write NULL instead.
    if (count < prepared.length) return null;
    includedColumns.push(info);
  }

  if (includedColumns.length === 0) return null;

  const insertColsSql = includedColumns.map((c) => c.quotedSqlName).join(', ');
  const selectColsSql = includedColumns.map((c) => c.quotedPropName).join(', ');
  const recordsetDefSql = includedColumns
    .map((c) => `${c.quotedPropName} ${c.bulkSqlType as string}`)
    .join(', ');

  const payloads: string[] = [];
  let chunkParts: string[] = [];
  let chunkBytes = 2; // '[' + ']'

  try {
    for (let r = 0; r < prepared.length; r++) {
      const src = prepared[r] as Record<string, unknown>;
      let rowJson: string;
      if (!needsProjection) {
        rowJson = JSON.stringify(src);
      } else {
        const dst: Record<string, unknown> = {};
        for (let c = 0; c < includedColumns.length; c++) {
          const prop = (includedColumns[c] as BulkColumnInfo).prop;
          const v = src[prop];
          if (v !== undefined) {
            dst[prop] = typeof v === 'bigint' ? v.toString() : v;
          }
        }
        rowJson = JSON.stringify(dst);
      }

      // NUL cannot be stored either way; let the regular insert report it as it always has.
      if (hasLoneSurrogateJsonEscape(rowJson) || rowJson.includes('\\u0000')) {
        return null;
      }

      const rowBytes = Buffer.byteLength(rowJson, 'utf8');
      if (rowBytes + 2 > BULK_INSERT_MAX_BYTES_PER_STATEMENT) {
        return null;
      }

      const addedBytes = chunkParts.length === 0 ? rowBytes : rowBytes + 1;
      if (
        chunkParts.length > 0 &&
        (chunkParts.length >= BULK_INSERT_MAX_ROWS_PER_STATEMENT ||
          chunkBytes + addedBytes > BULK_INSERT_MAX_BYTES_PER_STATEMENT)
      ) {
        payloads.push(`[${chunkParts.join(',')}]`);
        chunkParts = [rowJson];
        chunkBytes = 2 + rowBytes;
      } else {
        chunkParts.push(rowJson);
        chunkBytes += addedBytes;
      }
    }
    if (chunkParts.length > 0) {
      payloads.push(`[${chunkParts.join(',')}]`);
    }
  } catch {
    return null;
  }

  return { insertColsSql, selectColsSql, recordsetDefSql, payloads };
}

function mapPositionalBulkReturnedRows(
  rows: unknown[],
  allColumns: readonly BulkColumnInfo[],
  driverMapFlags: readonly boolean[],
): Record<string, unknown>[] {
  const mapped: Record<string, unknown>[] = new Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const rawRow = rows[i];
    if (rawRow && typeof rawRow === 'object') {
      // Read positionally (`rawRow[j]`) for both plain arrays and array-like objects
      // returned by `postgres.js` `transform.row.from` (e.g. `row => ({ ...row })`),
      // matching Drizzle's own `mapResultRow`.
      const positional = rawRow as Record<number, unknown>;
      const obj: Record<string, unknown> = {};
      for (let j = 0; j < allColumns.length; j++) {
        const info = allColumns[j] as BulkColumnInfo;
        const raw = positional[j];
        obj[info.prop] = raw !== null && driverMapFlags[j] ? info.col.mapFromDriverValue(raw) : raw;
      }
      mapped[i] = obj;
    } else {
      mapped[i] = {};
    }
  }
  return mapped;
}

function mapBulkReturnedRows(
  rows: Record<string, unknown>[],
  driverMapColumns: readonly BulkColumnInfo[],
): Record<string, unknown>[] {
  if (driverMapColumns.length === 0) return rows;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    for (let j = 0; j < driverMapColumns.length; j++) {
      const info = driverMapColumns[j] as BulkColumnInfo;
      const raw = row[info.prop];
      if (raw !== null) {
        row[info.prop] = info.col.mapFromDriverValue(raw);
      }
    }
  }
  return rows;
}

export { getMaskedFields } from './mask-fields.js';
