import { getTableColumns } from 'drizzle-orm';
import type { PgTableWithColumns } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { AuditService } from '../types/audit.js';
import type { DataService, Repository } from '../types/context.js';
import type { EntityDefinition } from '../types/entity.js';
import type { AuthContext } from '../types/security.js';
import { defaultReadCeilingPolicy, type ReadCeilingPolicy } from './read-ceiling.js';
import { getEncryptedFields } from './field-encryption.js';
import { createRepository } from './repository.js';
import {
  collectMaskedFieldsFromEntities,
  getAuditSilentFields,
  getMaskedFields,
} from './mask-fields.js';
import { generateDrizzleSchema } from './schema-generator.js';

interface RegisteredEntityMeta {
  entity: EntityDefinition;
  table: PgTableWithColumns<any>;
  tableColumns: Record<string, unknown>;
  columnNameSet: ReadonlySet<string>;
  maskedFields: string[];
  maskedFieldSet?: ReadonlySet<string>;
  encryptedFields: string[];
  encryptedFieldSet?: ReadonlySet<string>;
  auditSilentFieldSet: ReadonlySet<string>;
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
   * plus precomputed masked and encrypted field lists.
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
      entity,
      table,
      tableColumns,
      columnNameSet: new Set(Object.keys(tableColumns)),
      maskedFields,
      maskedFieldSet: maskedFields.length > 0 ? new Set(maskedFields) : undefined,
      encryptedFields,
      encryptedFieldSet: encryptedFields.length > 0 ? new Set(encryptedFields) : undefined,
      auditSilentFieldSet: new Set(getAuditSilentFields(entity)),
    });
    this.cachedMaskedFieldNames = null;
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
    const dataService: Record<string, Repository> = {};

    const readCeiling = this.readCeiling;
    for (const [name, entry] of this.meta) {
      Object.defineProperty(dataService, name, {
        enumerable: true,
        configurable: true,
        get() {
          const repo = createRepository({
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
          });
          Object.defineProperty(dataService, name, {
            value: repo,
            enumerable: true,
            writable: true,
            configurable: true,
          });
          return repo;
        },
      });
    }

    return dataService;
  }
}
