import {
  and,
  asc,
  avg,
  count,
  countDistinct,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  max,
  min,
  ne,
  or,
  sql,
  sum,
  type SQL,
} from 'drizzle-orm';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { getTableConfig, type PgTableWithColumns } from 'drizzle-orm/pg-core';
import { resolveSelectedFields } from './projection.js';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AuditService } from '../types/audit.js';
import {
  TextSearchMode,
  type AggregateOptions,
  type AggregateRow,
  type AggregateValue,
  type ConditionalUpdateResult,
  type QueryOptions,
  type Repository,
} from '../types/context.js';
import type { EntityDefinition, SearchVectorDefinition } from '../types/entity.js';
import { exactDecimalFields, requireDecimal, sumDecimals } from '../fields/exact-decimal.js';
import { ErrorHints } from '../errors/hints.js';
import {
  DataForbiddenError,
  DataInternalError,
  DataValidationError,
} from '../errors/data-errors.js';
import type { AuthContext } from '../types/security.js';
import {
  decryptFieldValue,
  encryptFieldValue,
  getEncryptedFields,
  isEncryptedValue,
} from './field-encryption.js';
import { getMaskedFields, maskSensitiveValues, AUDIT_MASK_TOKEN } from './mask-fields.js';
import {
  buildSearchVectorExpression,
  getTsQueryFunction,
  normalizeSearchVectorColumns,
  TEXT_SEARCH_MAX_QUERY_LENGTH,
} from './search-vector.js';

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
  /** Optional precomputed masked field names (from EntityRegistry) */
  maskedFields?: string[];
  /** Optional precomputed encrypted field names (from EntityRegistry) */
  encryptedFields?: string[];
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
>(options: RepositoryOptions): Repository<T, TCreate, TUpdate> {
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

  const maskedFields = options.maskedFields ?? getMaskedFields(entity);
  const maskedFieldSet = maskedFields.length > 0 ? new Set(maskedFields) : undefined;
  const encryptedFields = options.encryptedFields ?? getEncryptedFields(entity);
  const isTenantScoped = entity.tenantScoped === true;
  const hasDeletedAt = 'deletedAt' in table;
  const exactDecimals = exactDecimalFields(entity.fields);
  const bulkTableMeta = extractBulkTableMeta(table);

  async function assertTenantContext(operation: string): Promise<void> {
    if (!isTenantScoped || bypassTenantScope) return;
    if (auth.tenantId) return;
    if (audit) {
      await audit.record(`${entity.name}.tenant_denied`, {
        operation,
        actor: auth.userId,
        reason: 'missing_tenant_context',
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
    if (!encryptionKey || encryptedFields.length === 0) return;
    if (!encryptedFields.includes(fieldName)) return;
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
    for (const fieldName of collectQueryFieldNames(query, options)) {
      assertQueryableField(fieldName, operation);
    }
  }

  /**
   * Prepare a shallow copy of `record` for storage: encrypts configured encrypted fields
   * and validates/normalizes exact decimal fields without mutating caller input.
   */
  function toStoredFields(
    record: Record<string, unknown>,
    extra?: Record<string, unknown>,
  ): Record<string, unknown> {
    const stored: Record<string, unknown> = extra ? { ...record, ...extra } : { ...record };
    if (encryptionKey && encryptedFields.length > 0) {
      for (const field of encryptedFields) {
        const value = stored[field];
        if (typeof value === 'string' && value.length > 0 && !isEncryptedValue(value)) {
          stored[field] = encryptFieldValue(value, encryptionKey);
        }
      }
    }
    if (exactDecimals.size > 0) {
      for (const [field, size] of exactDecimals) {
        if (stored[field] == null) continue;
        stored[field] = requireDecimal(stored[field], size, { entity: entity.name, field });
      }
    }
    return stored;
  }

  function decryptRecordFields(record: Record<string, unknown>): Record<string, unknown> {
    if (encryptedFields.length === 0) return record;
    const decrypted = { ...record };
    for (const field of encryptedFields) {
      const value = decrypted[field];
      if (typeof value === 'string' && isEncryptedValue(value)) {
        decrypted[field] = encryptionKey ? decryptFieldValue(value, encryptionKey) : value;
      }
    }
    return decrypted;
  }

  function decryptRow(row: T | undefined): T | null {
    if (!row) return null;
    return decryptRecordFields(row as Record<string, unknown>) as T;
  }

  /**
   * Decrypt a row returned from a write mutation (`create`, `createMany`, `update`, `updateWhere`).
   * For encrypted fields supplied in the write payload whose returned ciphertext matches
   * the ciphertext we just produced, overlay the caller's original plaintext string directly
   * instead of running redundant AES-256-GCM decryption. Fields not supplied in the write
   * payload (e.g., untouched encrypted columns on `update`) or modified by the database are
   * decrypted normally.
   */
  function decryptWrittenRow(
    row: T | undefined,
    original: Record<string, unknown>,
    stored: Record<string, unknown>,
  ): T | null {
    if (!row) return null;
    if (encryptedFields.length === 0) return row;
    const record = row as Record<string, unknown>;
    let decrypted: Record<string, unknown> | undefined;
    for (const field of encryptedFields) {
      const value = record[field];
      if (typeof value !== 'string' || !isEncryptedValue(value)) continue;
      const orig = original[field];
      if (
        typeof orig === 'string' &&
        orig.length > 0 &&
        !isEncryptedValue(orig) &&
        stored[field] === value
      ) {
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
    if (!audit) return;
    await audit.record(`${entity.name}.${action}`, {
      ...maskData(data),
      _maskedFields: maskedFields,
    });
  }

  const VALID_TEXT_SEARCH_MODES = new Set<string>(Object.values(TextSearchMode));

  interface ResolvedTextSearch {
    vectorName: string;
    def: SearchVectorDefinition;
    query: string;
    mode: TextSearchMode;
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
      return null;
    }

    const exprSql = sql.raw(buildSearchVectorExpression(def));
    const tsQueryFn = getTsQueryFunction(mode);
    const tsQuerySql = sql`${sql.raw(tsQueryFn)}(${sql.raw(`'${def.config}'::regconfig`)}, ${ts.query})`;

    return {
      vectorName: ts.vector,
      def,
      query: ts.query,
      mode,
      exprSql,
      tsQuerySql,
    };
  }

  function buildConditions(
    query?: Partial<T>,
    options?: QueryOptions,
    operation = 'findMany',
  ): { conditions: SQL[]; textSearch: ResolvedTextSearch | null } {
    assertQueryableFields(query, options, operation);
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
        if (c && vals.length) conditions.push(inArray(c, vals));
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
    const activeTextSearch = resolveTextSearch(options, operation);
    if (activeTextSearch) {
      conditions.push(sql`${activeTextSearch.exprSql} @@ ${activeTextSearch.tsQuerySql}`);
    }
    return { conditions, textSearch: activeTextSearch };
  }

  function combine(conds: SQL[]): SQL | undefined {
    return conds.length > 1 ? and(...conds) : conds[0];
  }

  function applyOrder(
    qb: any,
    options?: QueryOptions,
    activeTextSearch?: ResolvedTextSearch | null,
  ): any {
    if (options?.orderBy) {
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

    if (activeTextSearch) {
      const rankExpr = desc(
        sql`ts_rank(${activeTextSearch.exprSql}, ${activeTextSearch.tsQuerySql})`,
      );
      const idCol = (table as any).id;
      return idCol ? qb.orderBy(rankExpr, asc(idCol)) : qb.orderBy(rankExpr);
    }

    return qb;
  }

  /** Shared by findMany and findManyFields; `fields` narrows the SQL columns. */
  async function queryMany(
    query: Partial<T> | undefined,
    options: QueryOptions | undefined,
    fields?: readonly unknown[],
  ): Promise<Record<string, unknown>[]> {
    await assertTenantContext('findMany');
    const columns = getTableColumns(table);
    const selected = resolveSelectedFields(fields, new Set(Object.keys(columns)));
    const selection = selected
      ? Object.fromEntries(selected.map((name) => [name, columns[name]]))
      : undefined;
    const { conditions, textSearch: activeTextSearch } = buildConditions(
      query,
      options,
      'findMany',
    );
    const where = combine(conditions);
    let qb = (selection ? db.select(selection as any) : db.select()).from(table).where(where);
    qb = applyOrder(qb, options, activeTextSearch);
    if (options?.limit != null) {
      qb = qb.limit(Math.max(1, Math.min(100, options.limit))) as typeof qb;
    }
    if (options?.offset != null) {
      qb = qb.offset(Math.max(0, options.offset)) as typeof qb;
    }
    const result = await qb;
    const rows = Array.isArray(result) ? result : [];
    return rows.flatMap((row) => {
      const decrypted = decryptRow(row as T);
      return decrypted ? [decrypted] : [];
    });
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
      const record: Record<string, unknown> = toStoredFields(data);

      // Inject tenantId for tenant-scoped entities
      if (isTenantScoped && !bypassTenantScope && auth.tenantId) {
        record.tenantId = auth.tenantId;
      }

      const rows = await db.insert(table).values(record).returning();
      const created = decryptWrittenRow(rows[0] as T | undefined, data, record);
      if (!created) {
        throw new DataInternalError(`Failed to create "${entity.name}" record`, {
          entity: entity.name,
        });
      }
      await auditMutation('create', record);
      return created;
    },

    async createMany(records: TCreate[]): Promise<T[]> {
      if (records.length === 0) return [];
      await assertTenantContext('createMany');

      const injectTenantId =
        isTenantScoped && !bypassTenantScope && auth.tenantId ? auth.tenantId : undefined;
      const prepared = records.map((data) => {
        const record: Record<string, unknown> = toStoredFields(data);
        if (injectTenantId) {
          record.tenantId = injectTenantId;
        }
        return record;
      });

      let rows: unknown[];
      const canUseBulk =
        bulkTableMeta !== null &&
        prepared.length >= BULK_INSERT_MIN_ROWS &&
        typeof (db as { execute?: unknown }).execute === 'function';
      const bulkPlan = canUseBulk ? buildBulkInsertPlan(bulkTableMeta, prepared) : null;

      if (bulkPlan && bulkTableMeta) {
        const executeBulkChunk = async (
          executor: PostgresJsDatabase,
          jsonPayload: string,
        ): Promise<Record<string, unknown>[]> => {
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

      // One summary audit row per batch instead of N per-row audits.
      // auditMutation applies maskData() recursively, so avoid double-masking here.
      await auditMutation('createMany', {
        count: prepared.length,
        sample: prepared[0] ?? {},
      });

      return rows.map((row, idx) => {
        const orig = records[idx];
        const stored = prepared[idx];
        const decrypted =
          orig && stored
            ? decryptWrittenRow(row as T | undefined, orig, stored)
            : decryptRow(row as T | undefined);
        if (!decrypted) {
          throw new DataInternalError(`Failed to create "${entity.name}" record in batch`, {
            entity: entity.name,
          });
        }
        return decrypted;
      }) as T[];
    },

    async update(id: string, updates: TUpdate): Promise<T> {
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

      const updateData: Record<string, unknown> = toStoredFields(updates, {
        updatedAt: new Date(),
      });

      const rows = await db.update(table).set(updateData).where(where).returning();

      const updated = decryptWrittenRow(rows[0] as T | undefined, updates, updateData);
      if (!updated) {
        throw new DataInternalError(`Failed to update "${entity.name}" record ${id}`, {
          entity: entity.name,
          id,
        });
      }
      await auditMutation('update', { id, ...updateData });
      return updated;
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

      const updateData: Record<string, unknown> = toStoredFields(updates, {
        updatedAt: new Date(),
      });

      const rows = await db.update(table).set(updateData).where(where).returning();
      const updated = decryptWrittenRow(rows[0] as T | undefined, updates, updateData);
      if (!updated) {
        return { matched: false, row: null };
      }
      await auditMutation('update', { id, ...updateData });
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

    findMany(query?: Partial<T>, options?: QueryOptions): Promise<T[]> {
      return queryMany(query, options) as Promise<T[]>;
    },

    findManyFields<K extends keyof T>(
      query: Partial<T> | undefined,
      fields: readonly K[],
      options?: QueryOptions,
    ): Promise<Pick<T, K>[]> {
      return queryMany(query, options, fields ?? null) as Promise<Pick<T, K>[]>;
    },

    async count(
      query?: Partial<T>,
      options?: Pick<QueryOptions, 'dateFilters' | 'search' | 'textSearch' | 'in' | 'notEq'>,
    ): Promise<number> {
      await assertTenantContext('count');
      const where = combine(buildConditions(query, options, 'count').conditions);
      const res = await db.select({ count: count() }).from(table).where(where);
      return Number(res[0]?.count ?? 0);
    },

    async aggregate(query?: Partial<T>, options?: AggregateOptions): Promise<AggregateRow[]> {
      await assertTenantContext('aggregate');

      // WHERE reuses the shared builder (tenant scope, soft-delete, encrypted-
      // field guard, and the query/dateFilters/search/textSearch/in/notEq filters). Only
      // the filter subset is forwarded — an aggregate `orderBy` may reference
      // aggregate aliases (e.g. `sum_cost`) that are not table columns, so it
      // must not flow into the WHERE/field-validation pass.
      const filterOpts: QueryOptions | undefined = options
        ? {
            dateFilters: options.dateFilters,
            search: options.search,
            textSearch: options.textSearch,
            in: options.in,
            notEq: options.notEq,
          }
        : undefined;
      const where = combine(buildConditions(query, filterOpts, 'aggregate').conditions);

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

      if (options?.limit != null) {
        qb = qb.limit(Math.max(1, Math.min(1000, options.limit)));
      }

      const result = await qb;
      const rows = Array.isArray(result) ? result : [];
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
  'PgJson',
  'PgEnumColumn',
]);

const DRIVER_MAP_COLUMN_TYPES = new Set([
  'PgInteger',
  'PgSmallInt',
  'PgBigInt53',
  'PgBigInt64',
  'PgNumeric',
  'PgDoublePrecision',
  'PgReal',
  'PgTimestamp',
  'PgTimestampString',
  'PgDate',
  'PgDateString',
  'PgJsonb',
  'PgJson',
]);

interface BulkColumnInfo {
  index: number;
  prop: string;
  col: any;
  quotedSqlName: string;
  quotedPropName: string;
  bulkSqlType: string | null;
  hasDefault: boolean;
  isJson: boolean;
}

interface BulkTableMeta {
  tableRef: string;
  allColumns: BulkColumnInfo[];
  columnsByProp: Map<string, BulkColumnInfo>;
  driverMapColumns: BulkColumnInfo[];
  returningColsSql: string;
  hasClientDefaultFn: boolean;
}

interface BulkInsertPlan {
  insertColsSql: string;
  selectColsSql: string;
  recordsetDefSql: string;
  payloads: string[];
}

function quotePgIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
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

    const allColumns: BulkColumnInfo[] = [];
    const columnsByProp = new Map<string, BulkColumnInfo>();
    const driverMapColumns: BulkColumnInfo[] = [];
    const returningParts: string[] = [];
    let hasClientDefaultFn = false;

    for (let index = 0; index < entries.length; index++) {
      const [prop, col] = entries[index] as [string, any];
      if (!col || typeof col.name !== 'string') return null;

      if (col.defaultFn || col.onUpdateFn || col.generated || col.generatedIdentity) {
        hasClientDefaultFn = true;
      }

      const quotedSqlName = quotePgIdent(col.name);
      const quotedPropName = quotePgIdent(prop);
      const propFitsIdent = Buffer.byteLength(prop, 'utf8') <= PG_MAX_IDENTIFIER_BYTES;
      const bulkSqlType = propFitsIdent ? resolveBulkSqlType(col) : null;
      const columnType = col.columnType as string | undefined;

      const info: BulkColumnInfo = {
        index,
        prop,
        col,
        quotedSqlName,
        quotedPropName,
        bulkSqlType,
        hasDefault: Boolean(col.hasDefault),
        isJson: columnType === 'PgJsonb' || columnType === 'PgJson',
      };

      allColumns.push(info);
      columnsByProp.set(prop, info);

      if (
        columnType &&
        DRIVER_MAP_COLUMN_TYPES.has(columnType) &&
        typeof col.mapFromDriverValue === 'function'
      ) {
        driverMapColumns.push(info);
      }

      returningParts.push(
        col.name === prop ? quotedSqlName : `${quotedSqlName} AS ${quotedPropName}`,
      );
    }

    return {
      tableRef,
      allColumns,
      columnsByProp,
      driverMapColumns,
      returningColsSql: returningParts.join(', '),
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
      const t = typeof val;
      if (t === 'string' || t === 'boolean') continue;
      if (t === 'number') {
        if (!Number.isFinite(val)) return null;
        continue;
      }
      if (t === 'bigint') {
        if (info.isJson) return null;
        needsProjection = true;
        continue;
      }
      if (val instanceof Date) {
        if (Number.isNaN(val.getTime())) return null;
        continue;
      }
      if (t === 'object') {
        if (
          Buffer.isBuffer(val) ||
          ArrayBuffer.isView(val) ||
          isSqlLike(val as object) ||
          !info.isJson
        ) {
          return null;
        }
        continue;
      }
      return null;
    }
  }

  const includedColumns: BulkColumnInfo[] = [];
  for (let i = 0; i < meta.allColumns.length; i++) {
    const info = meta.allColumns[i] as BulkColumnInfo;
    const count = presentCounts[i] ?? 0;
    if (count === 0) continue;
    // If some rows omit a column that has a DB DEFAULT while other rows supply it,
    // fall back to Drizzle's multi-row VALUES(..., DEFAULT, ...) so DB defaults are preserved.
    if (count < prepared.length && info.hasDefault) return null;
    includedColumns.push(info);
  }

  if (includedColumns.length === 0) return null;

  const insertColsSql = includedColumns.map((c) => c.quotedSqlName).join(', ');
  const selectColsSql = includedColumns.map((c) => c.quotedPropName).join(', ');
  const recordsetDefSql = includedColumns
    .map((c) => `${c.quotedPropName} ${c.bulkSqlType as string}`)
    .join(', ');

  const payloads: string[] = [];
  try {
    for (let offset = 0; offset < prepared.length; offset += BULK_INSERT_MAX_ROWS_PER_STATEMENT) {
      const end = Math.min(prepared.length, offset + BULK_INSERT_MAX_ROWS_PER_STATEMENT);
      const chunk =
        offset === 0 && end === prepared.length ? prepared : prepared.slice(offset, end);
      if (!needsProjection) {
        payloads.push(JSON.stringify(chunk));
      } else {
        const projected = new Array<Record<string, unknown>>(chunk.length);
        for (let r = 0; r < chunk.length; r++) {
          const src = chunk[r] as Record<string, unknown>;
          const dst: Record<string, unknown> = {};
          for (let c = 0; c < includedColumns.length; c++) {
            const prop = (includedColumns[c] as BulkColumnInfo).prop;
            const v = src[prop];
            if (v !== undefined) {
              dst[prop] = typeof v === 'bigint' ? v.toString() : v;
            }
          }
          projected[r] = dst;
        }
        payloads.push(JSON.stringify(projected));
      }
    }
  } catch {
    return null;
  }

  return { insertColsSql, selectColsSql, recordsetDefSql, payloads };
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
      if (raw != null) {
        row[info.prop] = info.col.mapFromDriverValue(raw);
      }
    }
  }
  return rows;
}

export { getMaskedFields } from './mask-fields.js';
