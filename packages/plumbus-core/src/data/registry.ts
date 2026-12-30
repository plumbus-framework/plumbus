import { getTableColumns } from 'drizzle-orm';
import type { PgTableWithColumns } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { type DecimalSize, exactDecimalFields } from '../fields/index.js';
import type {
  AuditService,
  AuthContext,
  DataService,
  EntityDefinition,
  Repository,
} from '../types/index.js';
import { getEncryptedFields } from './field-encryption.js';
import {
  collectMaskedFieldsFromEntities,
  getAuditSilentFields,
  getMaskedFields,
} from './mask-fields.js';
import { defaultReadCeilingPolicy, type ReadCeilingPolicy } from './read-ceiling.js';
import { createRepository } from './repository.js';
import { generateDrizzleSchema } from './schema-generator.js';

interface RegisteredEntityMeta {
  index: number;
  entity: EntityDefinition;
  table: PgTableWithColumns<any>;
  tableColumns: Record<string, unknown>;
  columnNameSet: ReadonlySet<string>;
  maskedFields: string[];
  maskedFieldSet: ReadonlySet<string> | undefined;
  encryptedFields: string[];
  encryptedFieldSet: ReadonlySet<string> | undefined;
  auditSilentFieldSet: ReadonlySet<string>;
  exactDecimals: ReadonlyMap<string, DecimalSize>;
}

/**
 * EntityRegistry holds all registered entities, their Drizzle schemas,
 * and constructs data services (per-request Repository instances)
 * scoped to the caller's auth context.
 */
export class EntityRegistry {
  private entities = new Map<string, EntityDefinition>();
  private tables = new Map<string, PgTableWithColumns<any>>();
  private meta = new Map<string, RegisteredEntityMeta>();
  private cachedMaskedFieldNames: string[] | null = null;
  private cachedEntityNames: string[] | null = null;
  private readCeiling: ReadCeilingPolicy = defaultReadCeilingPolicy();

  /**
   * Bound every read of the data services this registry builds from now on: at most
   * `policy.maxRows` rows per read without `{ unbounded: true }`, reported or refused past it.
   * The server and worker bootstraps call this with the host's `data` configuration.
   */
  configureReadCeiling(policy: ReadCeilingPolicy): void {
    this.readCeiling = policy;
  }

  /** The read ceiling the data services of this registry apply. */
  getReadCeiling(): ReadCeilingPolicy {
    return this.readCeiling;
  }

  /**
   * Register an entity definition. Generates and caches its Drizzle schema
   * plus precomputed masked, encrypted, and exact-decimal field metadata.
   */
  register(entity: EntityDefinition): void {
    if (this.entities.has(entity.name)) {
      throw new Error(`Entity "${entity.name}" is already registered`);
    }
    const table = generateDrizzleSchema(entity);
    const tableColumns = getTableColumns(table) as Record<string, unknown>;
    const maskedFields = getMaskedFields(entity);
    const encryptedFields = getEncryptedFields(entity);
    this.entities.set(entity.name, entity);
    this.tables.set(entity.name, table);
    this.meta.set(entity.name, {
      index: this.meta.size,
      entity,
      table,
      tableColumns,
      columnNameSet: new Set(Object.keys(tableColumns)),
      maskedFields,
      maskedFieldSet: maskedFields.length > 0 ? new Set(maskedFields) : undefined,
      encryptedFields,
      encryptedFieldSet: encryptedFields.length > 0 ? new Set(encryptedFields) : undefined,
      auditSilentFieldSet: new Set(getAuditSilentFields(entity)),
      exactDecimals: exactDecimalFields(entity.fields),
    });
    this.cachedMaskedFieldNames = null;
    this.cachedEntityNames = null;
  }

  private getEntityNames(): string[] {
    if (!this.cachedEntityNames) {
      this.cachedEntityNames = Array.from(this.meta.keys());
    }
    return this.cachedEntityNames;
  }

  /**
   * Register multiple entities at once.
   */
  registerAll(entities: EntityDefinition[]): void {
    for (const entity of entities) {
      this.register(entity);
    }
  }

  /**
   * Get a registered entity definition by name.
   */
  getEntity(name: string): EntityDefinition | undefined {
    return this.entities.get(name);
  }

  /**
   * Get the Drizzle table for a registered entity.
   */
  getTable(name: string): PgTableWithColumns<any> | undefined {
    return this.tables.get(name);
  }

  /**
   * Get all registered entity definitions.
   */
  getAllEntities(): EntityDefinition[] {
    return Array.from(this.entities.values());
  }

  /** Unique field names masked in logs across all registered entities. */
  getMaskedFieldNames(): string[] {
    if (!this.cachedMaskedFieldNames) {
      this.cachedMaskedFieldNames = collectMaskedFieldsFromEntities(this.getAllEntities());
    }
    return this.cachedMaskedFieldNames;
  }

  /**
   * Get all Drizzle table schemas (for migration generation).
   */
  getAllTables(): Record<string, PgTableWithColumns<any>> {
    return Object.fromEntries(this.tables);
  }

  /**
   * Build a DataService — a record of repositories keyed by entity name,
   * each scoped to the given auth context for tenant isolation and audit.
   * Individual repositories are lazily instantiated on first access per request.
   */
  createDataService(options: {
    db: PostgresJsDatabase;
    auth: AuthContext;
    audit?: AuditService;
    /** Bypass tenant-scope filtering for cross-tenant admin access */
    bypassTenantScope?: boolean;
    /** AES-256-GCM key for encrypted string fields */
    encryptionKey?: Buffer;
  }): DataService {
    const meta = this.meta;
    const snapshotSize = meta.size;
    const cache: Record<string, Repository> = {};
    let materialized: Map<string, Repository> | undefined;
    let deleted: Set<string> | undefined;
    let hasCustomKeys = false;
    const registry = this;
    const readCeiling = this.readCeiling;

    const getEntry = (prop: string): RegisteredEntityMeta | undefined => {
      if (deleted?.has(prop)) return undefined;
      const entry = meta.get(prop);
      return entry !== undefined && entry.index < snapshotSize ? entry : undefined;
    };

    const getOrCreate = (prop: string, entry: RegisteredEntityMeta): Repository => {
      let repo = materialized?.get(prop);
      if (repo === undefined) {
        repo = createRepository({
          entity: entry.entity,
          table: entry.table,
          db: options.db,
          auth: options.auth,
          audit: options.audit,
          bypassTenantScope: options.bypassTenantScope,
          encryptionKey: options.encryptionKey,
          readCeiling,
          maskedFields: entry.maskedFields,
          maskedFieldSet: entry.maskedFieldSet,
          encryptedFields: entry.encryptedFields,
          encryptedFieldSet: entry.encryptedFieldSet,
          auditSilentFieldSet: entry.auditSilentFieldSet,
          tableColumns: entry.tableColumns,
          columnNameSet: entry.columnNameSet,
          exactDecimals: entry.exactDecimals,
        });
        if (!materialized) materialized = new Map();
        materialized.set(prop, repo);
      }
      if (!Object.hasOwn(cache, prop) && !deleted?.has(prop) && Object.isExtensible(cache)) {
        Object.defineProperty(cache, prop, {
          value: repo,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      return repo;
    };

    const proxy: DataService = new Proxy(cache, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && !Object.hasOwn(target, prop)) {
          const entry = getEntry(prop);
          if (entry !== undefined) {
            return getOrCreate(prop, entry);
          }
        }
        return Reflect.get(target, prop, receiver);
      },
      has(target, prop) {
        if (typeof prop === 'string') {
          if (Object.hasOwn(target, prop)) return true;
          if (getEntry(prop) !== undefined) return true;
        }
        return Reflect.has(target, prop);
      },
      set(target, prop, value, receiver) {
        if (
          receiver === proxy &&
          typeof prop === 'string' &&
          !Object.hasOwn(target, prop) &&
          getEntry(prop) !== undefined
        ) {
          return Reflect.defineProperty(target, prop, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
        return Reflect.set(target, prop, value, receiver);
      },
      defineProperty(target, prop, descriptor) {
        let descToApply = descriptor;
        if (typeof prop === 'string' && !Object.hasOwn(target, prop)) {
          const entry = getEntry(prop);
          if (entry !== undefined) {
            const hasAccessor = 'get' in descriptor || 'set' in descriptor;
            const hasData = 'value' in descriptor || 'writable' in descriptor;
            if (!hasAccessor && 'value' in descriptor) {
              descToApply = {
                writable: true,
                enumerable: true,
                configurable: true,
                ...descriptor,
              };
            } else if (hasAccessor && !hasData) {
              descToApply = {
                enumerable: true,
                configurable: true,
                ...(!('get' in descriptor)
                  ? {
                      get() {
                        return getOrCreate(prop, entry);
                      },
                    }
                  : {}),
                ...(!('set' in descriptor)
                  ? {
                      set(value: Repository) {
                        Object.defineProperty(this, prop, {
                          value,
                          writable: true,
                          enumerable: true,
                          configurable: true,
                        });
                      },
                    }
                  : {}),
                ...descriptor,
              };
            } else if (!hasAccessor) {
              getOrCreate(prop, entry);
            }
          }
        }
        const ok = Reflect.defineProperty(target, prop, descToApply);
        if (ok) {
          if (typeof prop === 'string') {
            deleted?.delete(prop);
            const entry = meta.get(prop);
            if (entry === undefined || entry.index >= snapshotSize) {
              hasCustomKeys = true;
            }
          } else {
            hasCustomKeys = true;
          }
        }
        return ok;
      },
      deleteProperty(target, prop) {
        const ok = Reflect.deleteProperty(target, prop);
        if (ok && typeof prop === 'string') {
          const entry = meta.get(prop);
          if (entry !== undefined && entry.index < snapshotSize) {
            if (!deleted) deleted = new Set();
            deleted.add(prop);
          }
        }
        return ok;
      },
      preventExtensions(target) {
        const allNames = registry.getEntityNames();
        for (let i = 0; i < snapshotSize; i++) {
          const name = allNames[i];
          if (name !== undefined && !Object.hasOwn(target, name)) {
            const entry = getEntry(name);
            if (entry !== undefined) {
              getOrCreate(name, entry);
            }
          }
        }
        return Reflect.preventExtensions(target);
      },
      ownKeys(target) {
        const allNames = registry.getEntityNames();
        if (!hasCustomKeys && !deleted && allNames.length === snapshotSize) {
          return allNames;
        }
        const keys: (string | symbol)[] = [];
        for (let i = 0; i < snapshotSize; i++) {
          const name = allNames[i];
          if (name !== undefined && !deleted?.has(name)) {
            keys.push(name);
          }
        }
        if (hasCustomKeys) {
          for (const key of Reflect.ownKeys(target)) {
            if (typeof key === 'string') {
              const entry = meta.get(key);
              if (entry !== undefined && entry.index < snapshotSize && !deleted?.has(key)) {
                continue;
              }
            }
            keys.push(key);
          }
        }
        return keys;
      },
      getOwnPropertyDescriptor(target, prop) {
        if (typeof prop === 'string') {
          if (Object.hasOwn(target, prop)) {
            return Reflect.getOwnPropertyDescriptor(target, prop);
          }
          const entry = getEntry(prop);
          if (entry !== undefined) {
            return {
              enumerable: true,
              configurable: true,
              get() {
                return getOrCreate(prop, entry);
              },
              set(value: Repository) {
                Object.defineProperty(this, prop, {
                  value,
                  writable: true,
                  enumerable: true,
                  configurable: true,
                });
              },
            };
          }
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    return proxy;
  }
}
