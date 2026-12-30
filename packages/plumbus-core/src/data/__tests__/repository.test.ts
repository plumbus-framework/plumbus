import { describe, expect, it, vi } from 'vitest';

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    isNull: vi.fn((column: Parameters<typeof actual.isNull>[0]) => actual.isNull(column)),
  };
});

import { isNull, sql } from 'drizzle-orm';
import {
  customType,
  PgDialect,
  bigint as pgBigint,
  pgSchema,
  pgTable,
  text as pgText,
  uuid as pgUuid,
} from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/postgres-js';
import { field } from '../../fields/index.js';
import type { AuditService } from '../../types/audit.js';
import type { EntityDefinition } from '../../types/entity.js';
import type { AuthContext } from '../../types/security.js';
import * as fieldEncryption from '../field-encryption.js';
import { createRepository } from '../repository.js';
import { generateDrizzleSchema } from '../schema-generator.js';

function makeEntity(overrides: Partial<EntityDefinition> = {}): EntityDefinition {
  return {
    name: 'Document',
    fields: {
      id: field.id(),
      title: field.string({ required: true }),
      secret: field.string({ classification: 'sensitive' }),
      token: field.string({ maskedInLogs: true }),
    },
    ...overrides,
  };
}

function makeAuth(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId: 'user-1',
    roles: ['admin'],
    scopes: [],
    provider: 'test',
    tenantId: 'tenant-1',
    ...overrides,
  };
}

// Mock Drizzle database that captures calls
function makeMockDb() {
  const returnRows = [{ id: 'row-1', title: 'Test', secret: 's3cret', token: 'tok' }];

  const chainable = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    limit: vi.fn().mockResolvedValue(returnRows),
    set: vi.fn().mockReturnThis(),
    values: vi.fn().mockReturnThis(),
    returning: vi.fn().mockResolvedValue(returnRows),
  };

  return {
    select: vi.fn().mockReturnValue(chainable),
    insert: vi.fn().mockReturnValue(chainable),
    update: vi.fn().mockReturnValue(chainable),
    delete: vi.fn().mockReturnValue(chainable),
    _chainable: chainable,
    _rows: returnRows,
  };
}

describe('createRepository', () => {
  it('creates a repository with expected methods', () => {
    const entity = makeEntity();
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth(),
    });

    expect(repo.findById).toBeTypeOf('function');
    expect(repo.create).toBeTypeOf('function');
    expect(repo.update).toBeTypeOf('function');
    expect(repo.delete).toBeTypeOf('function');
    expect(repo.findMany).toBeTypeOf('function');
  });

  it('findById queries the database', async () => {
    const entity = makeEntity();
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth(),
    });

    const result = await repo.findById('row-1');
    expect(result).toEqual(db._rows[0]);
    expect(db.select).toHaveBeenCalled();
  });

  it('create inserts and returns the row', async () => {
    const entity = makeEntity();
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth(),
    });

    const result = await repo.create({ title: 'New' } as any);
    expect(result).toEqual(db._rows[0]);
    expect(db.insert).toHaveBeenCalled();
  });

  it('create injects tenantId for tenant-scoped entities', async () => {
    const entity = makeEntity({ tenantScoped: true });
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();
    const auth = makeAuth({ tenantId: 't-42' });

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth,
    });

    await repo.create({ title: 'Test' } as any);
    // Verify values() was called with tenantId injected
    const valuesCall = db._chainable.values.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(valuesCall?.tenantId).toBe('t-42');
  });

  it('throws when tenant-scoped entity used without tenantId', async () => {
    const entity = makeEntity({ tenantScoped: true });
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();
    const auth = makeAuth({ tenantId: undefined });

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth,
    });

    await expect(repo.create({ title: 'X' } as any)).rejects.toThrow('requires auth.tenantId');
  });

  it('records audit event when tenant context is missing (H6)', async () => {
    const entity = makeEntity({ tenantScoped: true });
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();
    const auth = makeAuth({ tenantId: undefined, userId: 'u-1' });
    const audit = { record: vi.fn().mockResolvedValue(undefined) };

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth,
      audit,
    });

    await expect(repo.findMany()).rejects.toThrow('requires auth.tenantId');
    expect(audit.record).toHaveBeenCalledWith(
      `${entity.name}.tenant_denied`,
      expect.objectContaining({
        operation: 'findMany',
        actor: 'u-1',
        reason: 'missing_tenant_context',
        outcome: 'denied',
      }),
    );
  });

  it('update calls db.update with set and where', async () => {
    const entity = makeEntity();
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth(),
    });

    const result = await repo.update('row-1', { title: 'Updated' } as any);
    expect(result).toEqual(db._rows[0]);
    expect(db.update).toHaveBeenCalled();
  });

  it('delete calls db.delete with where', async () => {
    const entity = makeEntity();
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth(),
    });

    await repo.delete('row-1');
    expect(db.delete).toHaveBeenCalled();
  });

  it('findMany returns all rows', async () => {
    const entity = makeEntity();
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();
    // findMany uses select().from().where() without limit
    db._chainable.where = vi.fn().mockResolvedValue(db._rows);

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth(),
    });

    const results = await repo.findMany();
    expect(results).toEqual(db._rows);
  });

  it('audit service records mutations with masked fields', async () => {
    const entity = makeEntity();
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();
    const audit: AuditService = { record: vi.fn().mockResolvedValue(undefined) };

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth(),
      audit,
    });

    await repo.create({ title: 'Audited', secret: 'password', token: 'abc' } as any);

    expect(audit.record).toHaveBeenCalledWith(
      'Document.create',
      expect.objectContaining({
        title: 'Audited',
        secret: '***', // masked due to classification=sensitive
        token: '***', // masked due to maskedInLogs=true
        _maskedFields: ['secret', 'token'],
      }),
    );
  });

  it('an update that changes only auditSilent fields writes no audit record', async () => {
    const entity = makeEntity({
      fields: {
        id: field.id(),
        title: field.string({ required: true }),
        lastSeenAt: field.timestamp({ nullable: true, auditSilent: true }),
      },
    });
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();
    const audit: AuditService = { record: vi.fn().mockResolvedValue(undefined) };
    const repo = createRepository({ entity, table, db: db as any, auth: makeAuth(), audit });

    await repo.update('doc-1', { lastSeenAt: new Date() } as any);
    expect(audit.record).not.toHaveBeenCalled();

    // Any other field in the same update is a real mutation and is audited as before.
    await repo.update('doc-1', { lastSeenAt: new Date(), title: 'Renamed' } as any);
    expect(audit.record).toHaveBeenCalledWith(
      'Document.update',
      expect.objectContaining({ title: 'Renamed' }),
    );
  });

  it("writes no audit record for an entity declared audit: 'none', but still records a cross-tenant refusal", async () => {
    const entity = makeEntity({ audit: 'none' });
    const table = generateDrizzleSchema(entity);
    const audit: AuditService = { record: vi.fn().mockResolvedValue(undefined) };
    const repo = createRepository({
      entity,
      table,
      db: makeMockDb() as any,
      auth: makeAuth(),
      audit,
    });

    await repo.create({ title: 'Bookkeeping' } as any);
    await repo.update('doc-1', { title: 'Moved on' } as any);
    await repo.delete('doc-1');
    expect(audit.record).not.toHaveBeenCalled();

    const scoped = makeEntity({ audit: 'none', tenantScoped: true });
    const scopedRepo = createRepository({
      entity: scoped,
      table: generateDrizzleSchema(scoped),
      db: makeMockDb() as any,
      auth: makeAuth({ tenantId: undefined, userId: 'u-1' }),
      audit,
    });
    await expect(scopedRepo.findMany()).rejects.toThrow('requires auth.tenantId');
    expect(audit.record).toHaveBeenCalledWith(
      `${scoped.name}.tenant_denied`,
      expect.objectContaining({ outcome: 'denied' }),
    );
  });

  it('does not call audit when no audit service provided', async () => {
    const entity = makeEntity();
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth(),
    });

    // Should not throw
    await repo.create({ title: 'No audit' } as any);
  });

  it('refuses update without WHERE when entity has no id and is not tenant-scoped', async () => {
    const entity = makeEntity({
      tenantScoped: false,
      fields: { title: field.string({ required: true }) },
    });
    const table = {} as ReturnType<typeof generateDrizzleSchema>;
    const db = makeMockDb();
    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth(),
    });

    await expect(repo.update('any', { title: 'x' } as any)).rejects.toThrow(/Refusing to update/);
    expect(db.update).not.toHaveBeenCalled();
  });

  it('refuses delete without WHERE when entity has no id and is not tenant-scoped', async () => {
    const entity = makeEntity({
      tenantScoped: false,
      fields: { title: field.string({ required: true }) },
    });
    const table = {} as ReturnType<typeof generateDrizzleSchema>;
    const db = makeMockDb();
    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth(),
    });

    await expect(repo.delete('any')).rejects.toThrow(/Refusing to delete/);
    expect(db.delete).not.toHaveBeenCalled();
  });

  it('bypassTenantScope skips tenant filtering for tenant-scoped entities', async () => {
    const entity = makeEntity({ tenantScoped: true });
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();
    db._chainable.where = vi.fn().mockResolvedValue(db._rows);

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth({ tenantId: 'admin' }),
      bypassTenantScope: true,
    });

    const results = await repo.findMany();
    expect(results).toEqual(db._rows);
    // where() is called but tenant filter should be skipped (undefined)
    expect(db._chainable.where).toHaveBeenCalled();
  });

  it('bypassTenantScope does not inject tenantId on create', async () => {
    const entity = makeEntity({ tenantScoped: true });
    const table = generateDrizzleSchema(entity);
    const db = makeMockDb();

    const repo = createRepository({
      entity,
      table,
      db: db as any,
      auth: makeAuth({ tenantId: 'admin' }),
      bypassTenantScope: true,
    });

    await repo.create({ title: 'Cross-tenant' } as any);
    const valuesCall = db._chainable.values.mock.calls[0]?.[0] as Record<string, unknown>;
    // When bypassing, tenantId should NOT be injected
    expect(valuesCall?.tenantId).toBeUndefined();
  });

  describe('createMany', () => {
    it('returns [] for empty input and does not touch the database', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      const audit: AuditService = { record: vi.fn().mockResolvedValue(undefined) };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
        audit,
      });

      const result = await repo.createMany([]);
      expect(result).toEqual([]);
      expect(db.insert).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('inserts all records in a single call and returns rows', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const rows = [
        { id: 'r-1', title: 'A' },
        { id: 'r-2', title: 'B' },
        { id: 'r-3', title: 'C' },
      ];
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue(rows),
        set: vi.fn().mockReturnThis(),
        values: vi.fn().mockReturnThis(),
        returning: vi.fn().mockResolvedValue(rows),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      const result = await repo.createMany([{ title: 'A' }, { title: 'B' }, { title: 'C' }] as any);

      expect(result).toEqual(rows);
      expect(db.insert).toHaveBeenCalledTimes(1);
      expect(chainable.values).toHaveBeenCalledTimes(1);
      const valuesArg = chainable.values.mock.calls[0]?.[0] as unknown[];
      expect(Array.isArray(valuesArg)).toBe(true);
      expect(valuesArg).toHaveLength(3);
    });

    it('injects tenantId into every record for tenant-scoped entities', async () => {
      const entity = makeEntity({ tenantScoped: true });
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      const auth = makeAuth({ tenantId: 't-7' });

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth,
      });

      await repo.createMany([{ title: 'One' }, { title: 'Two' }] as any);
      const valuesArg = db._chainable.values.mock.calls[0]?.[0] as Record<string, unknown>[];
      expect(valuesArg).toHaveLength(2);
      expect(valuesArg[0]?.tenantId).toBe('t-7');
      expect(valuesArg[1]?.tenantId).toBe('t-7');
    });

    it('throws when tenant-scoped entity used without tenantId', async () => {
      const entity = makeEntity({ tenantScoped: true });
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      const auth = makeAuth({ tenantId: undefined });

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth,
      });

      await expect(repo.createMany([{ title: 'X' }] as any)).rejects.toThrow(
        'requires auth.tenantId',
      );
    });

    it('writes exactly one summary audit row per batch', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      const audit: AuditService = { record: vi.fn().mockResolvedValue(undefined) };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
        audit,
      });

      await repo.createMany([
        { title: 'A', secret: 's1', token: 't1' },
        { title: 'B', secret: 's2', token: 't2' },
        { title: 'C', secret: 's3', token: 't3' },
      ] as any);

      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith(
        'Document.createMany',
        expect.objectContaining({
          count: 3,
          sample: expect.objectContaining({
            title: 'A',
            secret: '***',
            token: '***',
          }),
        }),
      );
    });

    it('does not call audit when no audit service provided', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      // Should not throw
      await repo.createMany([{ title: 'A' }, { title: 'B' }] as any);
      expect(db.insert).toHaveBeenCalledTimes(1);
    });

    it('wraps multi-chunk createMany inserts in a transaction for atomicity', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      const txInsert = vi.fn(() => ({
        values: vi.fn((chunk: unknown[]) => ({
          returning: vi.fn().mockResolvedValue(chunk),
        })),
      }));
      const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ insert: txInsert }),
      );
      (db as Record<string, unknown>).transaction = transaction;

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      const items = Array.from({ length: 600 }, (_, i) => ({ title: `Row ${i}` }));
      const created = await repo.createMany(items as any);
      expect(created).toHaveLength(600);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(txInsert).toHaveBeenCalledTimes(2);
    });
  });

  describe('findMany with options', () => {
    it('applies limit and offset', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const rows = [
        { id: 'r-1', title: 'A' },
        { id: 'r-2', title: 'B' },
      ];
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        offset: vi.fn().mockResolvedValue(rows),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      const result = await repo.findMany({}, { limit: 2, offset: 10 });
      expect(result).toEqual(rows);
      expect(chainable.limit).toHaveBeenCalledWith(2);
      expect(chainable.offset).toHaveBeenCalledWith(10);
    });

    it('honours a limit above 100 as given (no silent clamp)', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        offset: vi.fn().mockResolvedValue([]),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      await repo.findMany({}, { limit: 500, offset: 0 });
      expect(chainable.limit).toHaveBeenCalledWith(500);
    });

    it('clamps negative offset to 0', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        offset: vi.fn().mockResolvedValue([]),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      await repo.findMany({}, { offset: -10 });
      expect(chainable.offset).toHaveBeenCalledWith(0);
    });

    it('applies orderBy when column exists on table', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue([]),
        offset: vi.fn().mockResolvedValue([]),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      await repo.findMany({}, { orderBy: 'title', orderDir: 'asc' });
      expect(chainable.orderBy).toHaveBeenCalled();
    });

    it('ignores orderBy when column does not exist on table', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue([]),
        offset: vi.fn().mockResolvedValue([]),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      await repo.findMany({}, { orderBy: 'nonexistent_column' });
      expect(chainable.orderBy).not.toHaveBeenCalled();
    });

    it('returns all results when no options provided (backward compat)', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const rows = [{ id: '1' }, { id: '2' }, { id: '3' }];
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue(rows),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      const result = await repo.findMany();
      expect(result).toEqual(rows);
    });
  });

  describe('count', () => {
    it('returns total matching rows', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue([{ count: 42 }]),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      const total = await repo.count();
      expect(total).toBe(42);
    });

    it('applies query filters to count', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue([{ count: 5 }]),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      const total = await repo.count({ title: 'test' } as any);
      expect(total).toBe(5);
      expect(chainable.where).toHaveBeenCalled();
    });
  });

  describe('count with search/in/notEq', () => {
    it('honors search filter', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue([{ count: 2 }]),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      const total = await repo.count({}, { search: { columns: ['title'], term: 'test' } });
      expect(total).toBe(2);
      expect(chainable.where).toHaveBeenCalled();
    });

    it('escapes LIKE metacharacters in the search term so it matches literally', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue([{ id: 'row-1', title: 'Test' }]),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
      });

      await repo.findMany({}, { search: { columns: ['title'], term: '50%_x' } });

      const whereArg = chainable.where.mock.calls[0]?.[0];
      const { params } = new PgDialect().sqlToQuery(whereArg);
      // %, _ and \ are backslash-escaped, then wrapped in %…% for a literal substring match.
      expect(params).toContain('%50\\%\\_x%');
    });
  });

  describe('field encryption', () => {
    it('encrypts encrypted fields on create and decrypts on read', async () => {
      const { randomBytes } = await import('node:crypto');
      const key = randomBytes(32);
      const entity = makeEntity({
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          secret: field.string({ encrypted: true }),
        },
      });
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      const chainable = db._chainable;

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
        encryptionKey: key,
      });

      await repo.create({ title: 'Doc', secret: 'plain-secret' } as any);

      const inserted = chainable.values.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(typeof inserted.secret).toBe('string');
      expect(String(inserted.secret).startsWith('plumbus:enc:v1:')).toBe(true);

      db._rows[0] = { ...db._rows[0], secret: inserted.secret };
      const decrypted = await repo.findById('row-1');
      expect((decrypted as { secret?: string }).secret).toBe('plain-secret');
    });

    it('encrypts encrypted fields on createMany', async () => {
      const { randomBytes } = await import('node:crypto');
      const key = randomBytes(32);
      const entity = makeEntity({
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          secret: field.string({ encrypted: true }),
        },
      });
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      const chainable = db._chainable;

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
        encryptionKey: key,
      });

      await repo.createMany([
        { title: 'A', secret: 'one' },
        { title: 'B', secret: 'two' },
      ] as any);

      const inserted = chainable.values.mock.calls[0]?.[0] as Record<string, unknown>[];
      expect(inserted).toHaveLength(2);
      for (const row of inserted) {
        expect(String(row.secret).startsWith('plumbus:enc:v1:')).toBe(true);
      }
    });
  });

  describe('aggregate', () => {
    // Mock db whose select().from().where() chain also supports groupBy/orderBy
    // and resolves to fixed aggregate rows, so we can assert the built projection
    // and numeric coercion of the driver's string results.
    function makeAggregateDb(rows: Record<string, unknown>[]) {
      const chain: any = {
        groupBy: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue(rows),
        then: (resolve: (v: unknown) => unknown) => resolve(rows),
      };
      chain.from = vi.fn().mockReturnValue(chain);
      chain.where = vi.fn().mockReturnValue(chain);
      const select = vi.fn().mockReturnValue(chain);
      return { db: { select } as any, chain, select };
    }

    it('builds SUM/COUNT projection, groups, and coerces string results to numbers', async () => {
      const entity = makeEntity({
        name: 'Ledger',
        fields: { id: field.id(), projectId: field.string(), cost: field.decimal() },
      });
      const table = generateDrizzleSchema(entity);
      // postgres-js returns numeric SUM and bigint COUNT as strings.
      const { db, select, chain } = makeAggregateDb([
        { projectId: 'p1', sum_cost: '4.00', count: '2' },
        { projectId: 'p2', sum_cost: '4.25', count: '2' },
      ]);
      const repo = createRepository({ entity, table, db, auth: makeAuth() });

      const result = await repo.aggregate(
        {},
        { groupBy: 'projectId', sum: 'cost', count: true, orderBy: 'sum_cost', orderDir: 'desc' },
      );

      // Projection carries the expected aggregate aliases + group column.
      const projection = select.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(Object.keys(projection).sort()).toEqual(['count', 'projectId', 'sum_cost']);
      expect(chain.groupBy).toHaveBeenCalledTimes(1);
      expect(chain.orderBy).toHaveBeenCalledTimes(1);

      // Driver strings coerced to numbers.
      expect(result).toEqual([
        { projectId: 'p1', sum_cost: 4, count: 2 },
        { projectId: 'p2', sum_cost: 4.25, count: 2 },
      ]);
    });

    it('coerces a NULL SUM (empty scope) to 0', async () => {
      const entity = makeEntity({
        name: 'Ledger',
        fields: { id: field.id(), cost: field.decimal() },
      });
      const table = generateDrizzleSchema(entity);
      const { db } = makeAggregateDb([{ sum_cost: null, count: '0' }]);
      const repo = createRepository({ entity, table, db, auth: makeAuth() });

      const result = await repo.aggregate({}, { sum: 'cost', count: true });
      expect(result).toEqual([{ sum_cost: 0, count: 0 }]);
    });

    it('throws when no group column or aggregate function is requested', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const { db } = makeAggregateDb([]);
      const repo = createRepository({ entity, table, db, auth: makeAuth() });
      await expect(repo.aggregate({}, {})).rejects.toThrow(/at least one/);
    });

    it('rejects aggregating an encrypted field', async () => {
      const entity = makeEntity({
        name: 'Secret',
        fields: {
          id: field.id(),
          amount: field.decimal(),
          token: field.string({ encrypted: true }),
        },
      });
      const table = generateDrizzleSchema(entity);
      const { db } = makeAggregateDb([]);
      const repo = createRepository({
        entity,
        table,
        db,
        auth: makeAuth(),
        encryptionKey: Buffer.alloc(32, 1),
      });
      await expect(repo.aggregate({}, { sum: 'token' })).rejects.toThrow(/encrypted/);
    });
  });

  describe('updateWhere', () => {
    function makeLeaseEntity(): EntityDefinition {
      return makeEntity({
        name: 'LeaseRow',
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          leaseToken: field.string({ optional: true }),
          revision: field.number({ optional: true }),
        },
      });
    }

    it('updateWhere applies when predicate matches and returns matched:true', async () => {
      const entity = makeLeaseEntity();
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      const updated = [{ id: 'row-1', title: 'Updated', leaseToken: null, revision: 1 }];
      db._chainable.returning.mockResolvedValueOnce(updated);
      const repo = createRepository({ entity, table, db: db as any, auth: makeAuth() });

      const result = await repo.updateWhere(
        'row-1',
        { revision: 0 },
        { revision: 1, title: 'Updated' },
      );
      expect(result.matched).toBe(true);
      expect(result.row?.title).toBe('Updated');
    });

    it('updateWhere returns matched:false when predicate loses (concurrent value)', async () => {
      const entity = makeLeaseEntity();
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      db._chainable.returning.mockResolvedValueOnce([]);
      const repo = createRepository({ entity, table, db: db as any, auth: makeAuth() });

      const result = await repo.updateWhere('row-1', { revision: 0 }, { revision: 1 });
      expect(result).toEqual({ matched: false, row: null });
    });

    it('updateWhere treats a null predicate value as IS NULL', async () => {
      const entity = makeLeaseEntity();
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      db._chainable.returning.mockResolvedValueOnce([
        { id: 'row-1', title: 'Test', leaseToken: 'tok', revision: 0 },
      ]);
      const repo = createRepository({ entity, table, db: db as any, auth: makeAuth() });

      vi.mocked(isNull).mockClear();
      const result = await repo.updateWhere('row-1', { leaseToken: null }, { leaseToken: 'tok' });
      expect(result.matched).toBe(true);
      expect(isNull).toHaveBeenCalled();
    });
  });

  describe('createMany batch chunking', () => {
    it('chunks large createMany inserts into bounded batches below Postgres param limits', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const batchSizes: number[] = [];
      const db = {
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockImplementation((chunk: Record<string, unknown>[]) => {
            batchSizes.push(chunk.length);
            return {
              returning: vi
                .fn()
                .mockResolvedValue(
                  chunk.map((row, idx) => ({ id: `id-${batchSizes.length}-${idx}`, ...row })),
                ),
            };
          }),
        }),
      };

      const repo = createRepository({ entity, table, db: db as any, auth: makeAuth() });
      const records = Array.from({ length: 1200 }, (_, i) => ({ title: `Row ${i}` }));
      const inserted = await repo.createMany(records as any);

      expect(inserted).toHaveLength(1200);
      expect(batchSizes).toEqual([500, 500, 200]);
    });
  });

  describe('findPage fields projection', () => {
    it('narrows SQL select to requested fields plus keyset columns and strips unrequested keyset columns', async () => {
      const entity = makeEntity({
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          body: field.string({ optional: true }),
          createdAt: field.timestamp(),
        },
      });
      const table = generateDrizzleSchema(entity);
      const t1 = new Date('2026-01-01T00:00:00Z');
      const t2 = new Date('2026-01-02T00:00:00Z');
      const rows = [
        { id: 'r1', title: 'One', createdAt: t1 },
        { id: 'r2', title: 'Two', createdAt: t2 },
      ];
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        limit: vi.fn().mockResolvedValue(rows),
      };
      const select = vi.fn().mockReturnValue(chainable);
      const db = { select };

      const repo = createRepository({ entity, table, db: db as any, auth: makeAuth() });
      const page = await repo.findPage(
        {},
        { limit: 1, orderBy: 'createdAt', orderDir: 'asc', fields: ['title'] },
      );

      const projection = select.mock.calls[0]?.[0] as Record<string, unknown>;
      // `__keyset_0`: the cursor's own copy of createdAt, with its microseconds.
      expect(Object.keys(projection).sort()).toEqual(['__keyset_0', 'createdAt', 'id', 'title']);
      expect(page.nextCursor).toBeTruthy();
      expect(page.rows).toEqual([{ title: 'One' }]);
    });
  });

  describe('findMany & findManyFields hot-path semantics', () => {
    it('returns plain rows directly without losing falsy-filtering semantics', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const rawRows = [{ id: '1', title: 'A' }, undefined, { id: '2', title: 'B' }];
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue(rawRows),
      };
      const db = { select: vi.fn().mockReturnValue(chainable) };
      const repo = createRepository({ entity, table, db: db as any, auth: makeAuth() });

      const rows = await repo.findMany();
      expect(rows).toEqual([
        { id: '1', title: 'A' },
        { id: '2', title: 'B' },
      ]);
      // findMany passes no projection object to db.select()
      expect(db.select).toHaveBeenCalledWith();
    });

    it('projects selected columns repeatedly using cached table columns and rejects unknown fields', async () => {
      const entity = makeEntity();
      const table = generateDrizzleSchema(entity);
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue([{ id: '1', title: 'A' }]),
      };
      const db = { select: vi.fn().mockReturnValue(chainable) };
      const repo = createRepository({ entity, table, db: db as any, auth: makeAuth() });

      const first = await repo.findManyFields({}, ['id', 'title']);
      const second = await repo.findManyFields({}, ['id']);
      expect(first).toEqual([{ id: '1', title: 'A' }]);
      expect(second).toEqual([{ id: '1', title: 'A' }]);
      expect(Object.keys(db.select.mock.calls[0]?.[0] ?? {})).toEqual(['id', 'title']);
      expect(Object.keys(db.select.mock.calls[1]?.[0] ?? {})).toEqual(['id']);

      await expect(repo.findManyFields({}, ['doesNotExist' as any])).rejects.toThrow(
        /unknown entity field/,
      );
      await expect(repo.findManyFields({}, [] as any)).rejects.toThrow(/nonempty array/);
    });

    it('decrypts encrypted rows in findMany without mutating original row objects', async () => {
      const { randomBytes } = await import('node:crypto');
      const { encryptFieldValue } = await import('../field-encryption.js');
      const key = randomBytes(32);
      const entity = makeEntity({
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          secret: field.string({ encrypted: true }),
        },
      });
      const table = generateDrizzleSchema(entity);
      const cipher1 = encryptFieldValue('alpha', key);
      const cipher2 = encryptFieldValue('beta', key);
      const rawRows = [
        { id: '1', title: 'One', secret: cipher1 },
        { id: '2', title: 'Two', secret: cipher2 },
        { id: '3', title: 'Plain', secret: 'unencrypted-legacy' },
      ];
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue(rawRows),
      };
      const db = { select: vi.fn().mockReturnValue(chainable) };
      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
        encryptionKey: key,
      });

      const rows = await repo.findMany();
      expect(rows).toEqual([
        { id: '1', title: 'One', secret: 'alpha' },
        { id: '2', title: 'Two', secret: 'beta' },
        { id: '3', title: 'Plain', secret: 'unencrypted-legacy' },
      ]);
      // Original row objects remain unmodified
      expect(rawRows[0]?.secret).toBe(cipher1);
      expect(rawRows[1]?.secret).toBe(cipher2);
    });

    it('isolates returned query arrays and decrypted row copies from reused DB driver results', async () => {
      const { randomBytes } = await import('node:crypto');
      const key = randomBytes(32);

      // 1. Plain entity: mutating the returned array must not mutate a reused driver array
      const plainEntity = makeEntity();
      const plainTable = generateDrizzleSchema(plainEntity);
      const reusedPlainArray = [
        { id: '1', title: 'Alpha' },
        { id: '2', title: 'Beta' },
      ];
      const plainDb = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockReturnThis(),
          where: vi.fn().mockResolvedValue(reusedPlainArray),
        }),
      };
      const plainRepo = createRepository({
        entity: plainEntity,
        table: plainTable,
        db: plainDb as any,
        auth: makeAuth(),
      });

      const plainFirst = await plainRepo.findMany();
      expect(plainFirst).not.toBe(reusedPlainArray);
      plainFirst.push({ id: '99', title: 'Injected' } as any);
      plainFirst.shift();
      expect(reusedPlainArray).toEqual([
        { id: '1', title: 'Alpha' },
        { id: '2', title: 'Beta' },
      ]);
      expect(await plainRepo.findMany()).toEqual([
        { id: '1', title: 'Alpha' },
        { id: '2', title: 'Beta' },
      ]);

      // 2. Entity with encrypted column holding plaintext (both with and without encryptionKey):
      //    mutating returned row objects and arrays must not mutate the reused DB result.
      const encEntity = makeEntity({
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          secret: field.string({ encrypted: true }),
        },
      });
      const encTable = generateDrizzleSchema(encEntity);
      const reusedEncRow = { id: '1', title: 'Legacy', secret: 'plaintext-legacy' };
      const reusedEncArray = [reusedEncRow];
      const encChainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValue(reusedEncArray),
        limit: vi.fn().mockResolvedValue(reusedEncArray),
      };
      const encDb = { select: vi.fn().mockReturnValue(encChainable) };

      for (const encryptionKey of [key, undefined]) {
        const encRepo = createRepository({
          entity: encEntity,
          table: encTable,
          db: encDb as any,
          auth: makeAuth(),
          encryptionKey,
        });

        const rows = await encRepo.findMany();
        expect(rows).not.toBe(reusedEncArray);
        expect(rows[0]).not.toBe(reusedEncRow);
        (rows[0] as Record<string, unknown>).title = 'Mutated';
        (rows[0] as Record<string, unknown>).secret = 'MutatedSecret';
        rows.pop();

        expect(reusedEncArray).toHaveLength(1);
        expect(reusedEncRow).toEqual({ id: '1', title: 'Legacy', secret: 'plaintext-legacy' });
      }
    });
  });

  describe('field encryption plaintext overlay', () => {
    it('overlays caller plaintext on create, createMany, update, and updateWhere without redundant decryption', async () => {
      const { randomBytes } = await import('node:crypto');
      const key = randomBytes(32);
      const entity = makeEntity({
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          secretA: field.string({ encrypted: true }),
          secretB: field.string({ encrypted: true }),
        },
      });
      const table = generateDrizzleSchema(entity);

      let storedRows: Record<string, unknown>[] = [];
      const chainable: any = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        set: vi.fn((vals: Record<string, unknown>) => {
          storedRows = storedRows.map((r) => ({ ...r, ...vals }));
          return chainable;
        }),
        values: vi.fn((vals: Record<string, unknown> | Record<string, unknown>[]) => {
          const list = Array.isArray(vals) ? vals : [vals];
          storedRows = list.map((v, i) => ({ id: `row-${i + 1}`, ...v }));
          return chainable;
        }),
        returning: vi.fn(async () => storedRows.map((r) => ({ ...r }))),
      };
      const db = {
        select: vi.fn().mockReturnValue(chainable),
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
        delete: vi.fn().mockReturnValue(chainable),
      };

      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
        encryptionKey: key,
      });

      const decryptSpy = vi.spyOn(fieldEncryption, 'decryptFieldValue');
      try {
        // 1. create() — both encrypted fields supplied -> 0 decrypt calls!
        const input = { title: 'One', secretA: 'alpha', secretB: 'beta' };
        const created = (await repo.create(input as any)) as Record<string, unknown>;
        expect(created.secretA).toBe('alpha');
        expect(created.secretB).toBe('beta');
        expect(decryptSpy).not.toHaveBeenCalled();

        // Mutating caller input does not affect returned object
        input.secretA = 'mutated';
        expect(created.secretA).toBe('alpha');

        // 2. partial update() — secretA supplied (overlay, 0 decrypts), secretB untouched (1 decrypt!)
        const updated = (await repo.update('row-1', { secretA: 'alpha-2' } as any)) as Record<
          string,
          unknown
        >;
        expect(updated.secretA).toBe('alpha-2');
        expect(updated.secretB).toBe('beta');
        expect(decryptSpy).toHaveBeenCalledTimes(1);

        // 3. partial updateWhere() — secretB supplied (overlay), secretA untouched (1 more decrypt!)
        decryptSpy.mockClear();
        const condRes = await repo.updateWhere('row-1', { title: 'One' }, { secretB: 'beta-2' });
        expect(condRes.matched).toBe(true);
        expect((condRes.row as Record<string, unknown>).secretA).toBe('alpha-2');
        expect((condRes.row as Record<string, unknown>).secretB).toBe('beta-2');
        expect(decryptSpy).toHaveBeenCalledTimes(1);

        // 4. createMany() — all supplied fields overlaid with 0 decrypt calls!
        decryptSpy.mockClear();
        const batch = (await repo.createMany([
          { title: 'A', secretA: 'sa-1', secretB: 'sb-1' },
          { title: 'B', secretA: 'sa-2', secretB: 'sb-2' },
        ] as any)) as Record<string, unknown>[];
        expect(batch.map((r) => [r.secretA, r.secretB])).toEqual([
          ['sa-1', 'sb-1'],
          ['sa-2', 'sb-2'],
        ]);
        expect(decryptSpy).not.toHaveBeenCalled();

        // 5. Pre-encrypted value passed directly is still decrypted on return
        decryptSpy.mockClear();
        const preEncrypted = fieldEncryption.encryptFieldValue('already-enc', key);
        const createdPre = (await repo.create({
          title: 'Pre',
          secretA: preEncrypted,
        } as any)) as Record<string, unknown>;
        expect(createdPre.secretA).toBe('already-enc');
        expect(decryptSpy).toHaveBeenCalledTimes(1);
      } finally {
        decryptSpy.mockRestore();
      }
    });
  });

  describe('createMany bulk fast path (jsonb_to_recordset) & bad conditions', () => {
    /**
     * Build a real Drizzle PostgresJsDatabase backed by a fake postgres.js client
     * so we test real Drizzle PgDialect compilation, db.execute(), and db.transaction().
     */
    function makeFakePgDb(
      onQuery: (sqlStr: string, params: unknown[], meta: { arrayMode: boolean }) => unknown,
    ) {
      const queries: Array<{ sql: string; params: unknown[]; arrayMode: boolean }> = [];
      let txCount = 0;
      let commitCount = 0;
      let rollbackCount = 0;

      function makeClient() {
        function unsafe(query: string, params: unknown[] = []) {
          let arrayMode = false;
          const run = async () => {
            queries.push({ sql: query, params, arrayMode });
            return onQuery(query, params, { arrayMode });
          };
          let promise: Promise<unknown> | undefined;
          const getPromise = () => {
            if (!promise) promise = run();
            return promise;
          };
          return {
            values() {
              arrayMode = true;
              return getPromise();
            },
            then(onFulfilled: any, onRejected: any) {
              return getPromise().then(onFulfilled, onRejected);
            },
            catch(onRejected: any) {
              return getPromise().catch(onRejected);
            },
            finally(onFinally: any) {
              return getPromise().finally(onFinally);
            },
          };
        }
        return {
          options: { parsers: {}, serializers: {} },
          unsafe,
          async begin(fn: (tx: any) => Promise<any>) {
            txCount++;
            try {
              const res = await fn(makeClient());
              commitCount++;
              return res;
            } catch (err) {
              rollbackCount++;
              throw err;
            }
          },
          async savepoint(fn: (tx: any) => Promise<any>) {
            return fn(makeClient());
          },
        };
      }

      const db = drizzle(makeClient() as any);
      return {
        db,
        queries,
        getStats: () => ({ txCount, commitCount, rollbackCount }),
      };
    }

    it('uses jsonb_to_recordset with exact Postgres type casts for >= 25 rows and maps driver values back', async () => {
      const entity: EntityDefinition = {
        name: 'TypedItem',
        tenantScoped: true,
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          count: field.number(),
          bigNum: field.bigint(),
          amount: field.decimal({ precision: 18, scale: 2 }),
          ratio: field.decimal(),
          active: field.boolean({ default: true }),
          occurredAt: field.timestamp(),
          meta: field.json(),
          status: field.enum(['open', 'closed']),
        },
      };
      const table = generateDrizzleSchema(entity);
      const nowIso = '2026-12-29T08:40:13.000Z';

      // Returning positional array rows (matching Drizzle's arrayMode `.values()` path)
      const fake = makeFakePgDb((sqlStr, params, meta) => {
        if (sqlStr.includes('jsonb_to_recordset')) {
          expect(meta.arrayMode).toBe(true);
          const parsed = JSON.parse(params[0] as string) as Record<string, unknown>[];
          // Simulate postgres.js raw driver outputs (bigint/numeric as strings, timestamps as ISO strings)
          return parsed.map((row, idx) => [
            `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
            row.title,
            row.count ?? null,
            row.bigNum != null ? String(row.bigNum) : null,
            row.amount ?? null,
            row.ratio != null ? String(row.ratio) : null,
            true, // DB default (column omitted from INSERT)
            row.occurredAt ?? null,
            row.meta ?? null,
            row.status ?? null,
            row.tenantId,
            nowIso,
            nowIso,
          ]);
        }
        return [];
      });

      const repo = createRepository({
        entity,
        table,
        db: fake.db,
        auth: makeAuth({ tenantId: 't-bulk' }),
      });

      const ts = new Date('2026-06-15T12:30:00.000Z');
      const input = Array.from({ length: 30 }, (_, i) => ({
        title:
          i === 0
            ? `Special 'quotes' "double" \\ slash \n newline; DROP TABLE typed_item; -- 🚀🔥`
            : `Item ${i}`,
        count: i % 3 === 0 ? null : i,
        bigNum: 9_007_199_254_740_990 - i,
        amount: i % 4 === 0 ? null : '9007199254740993.01',
        ratio: i * 0.5,
        occurredAt: i % 5 === 0 ? null : ts,
        meta: i % 2 === 0 ? { nested: { tags: ['a', '🚀'], n: i } } : null,
        status: i % 2 === 0 ? 'open' : 'closed',
      }));

      const created = (await repo.createMany(input as any)) as Record<string, unknown>[];

      expect(fake.queries).toHaveLength(1);
      const q = fake.queries[0];
      expect(q).toBeDefined();
      expect(q?.params).toHaveLength(1);
      expect(q?.sql).toContain('INSERT INTO "typed_item"');
      expect(q?.sql).toContain('FROM jsonb_to_recordset($1::jsonb) AS _bulk(');
      expect(q?.sql).toContain('"title" text');
      expect(q?.sql).toContain('"count" integer');
      expect(q?.sql).toContain('"bigNum" bigint');
      expect(q?.sql).toContain('"amount" numeric(18, 2)');
      expect(q?.sql).toContain('"ratio" double precision');
      expect(q?.sql).toContain('"occurredAt" timestamp with time zone');
      expect(q?.sql).toContain('"meta" jsonb');
      expect(q?.sql).toContain('"tenantId" text');
      // Columns omitted from all rows (id, active, createdAt, updatedAt) must NOT be in INSERT list
      expect(q?.sql).not.toContain('"active" boolean');
      expect(q?.sql).not.toContain('"createdAt" timestamp');
      // RETURNING uses unaliased SQL column names in positional array mode (preserving
      // postgres.js transform.value.from column names and avoiding column/row rename issues)
      expect(q?.sql).toContain('RETURNING "id", "title", "count", "big_num"');
      expect(q?.sql).not.toContain('"big_num" AS "bigNum"');
      expect(q?.arrayMode).toBe(true);

      // Verify returned rows & driver mapping
      expect(created).toHaveLength(30);
      expect(created[0]?.title).toBe(
        `Special 'quotes' "double" \\ slash \n newline; DROP TABLE typed_item; -- 🚀🔥`,
      );
      expect(created[0]?.count).toBeNull();
      expect(created[0]?.bigNum).toBe(9_007_199_254_740_990);
      expect(created[0]?.amount).toBeNull();
      expect(created[1]?.amount).toBe('9007199254740993.01');
      expect(created[1]?.ratio).toBe(0.5);
      expect(created[1]?.occurredAt).toEqual(ts);
      expect(created[0]?.meta).toEqual({ nested: { tags: ['a', '🚀'], n: 0 } });
      expect(created[0]?.tenantId).toBe('t-bulk');
      expect(created[0]?.createdAt).toBeInstanceOf(Date);
    });

    it('handles BigInt (mode: bigint) and schema-qualified pgEnum columns cleanly in bulk SQL', async () => {
      const customSchema = pgSchema('billing');
      const statusEnum = customSchema.enum('invoice_status', ['draft', 'paid']);
      const table = customSchema.table('invoices', {
        id: pgUuid('id').defaultRandom().primaryKey(),
        cents: pgBigint('cents', { mode: 'bigint' }).notNull(),
        status: statusEnum('status').notNull(),
        note: pgText('note'),
      });
      const entity: EntityDefinition = {
        name: 'Invoice',
        fields: {
          id: field.id(),
          cents: field.bigint({ required: true }),
          status: field.enum(['draft', 'paid'], { required: true }),
          note: field.string(),
        },
      };

      const fake = makeFakePgDb((sqlStr, params) => {
        if (sqlStr.includes('jsonb_to_recordset')) {
          const parsed = JSON.parse(params[0] as string) as Record<string, unknown>[];
          return parsed.map((row, idx) => [
            `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
            String(row.cents),
            row.status,
            row.note ?? null,
          ]);
        }
        return [];
      });

      const repo = createRepository({ entity, table: table as any, db: fake.db, auth: makeAuth() });
      const rows = Array.from({ length: 25 }, (_, i) => ({
        cents: 9_223_372_036_854_775_700n + BigInt(i),
        status: i % 2 === 0 ? 'draft' : 'paid',
        note: i % 2 === 0 ? `Note ${i}` : null,
      }));

      const created = (await repo.createMany(rows as any)) as Record<string, unknown>[];

      expect(fake.queries).toHaveLength(1);
      const q = fake.queries[0];
      expect(q?.sql).toContain('INSERT INTO "billing"."invoices"');
      expect(q?.sql).toContain('"cents" bigint');
      expect(q?.sql).toContain('"status" "billing"."invoice_status"');
      expect(created[0]?.cents).toBe(9_223_372_036_854_775_700n);
      expect(created[24]?.cents).toBe(9_223_372_036_854_775_724n);
      expect(created[1]?.note).toBeNull();
    });

    it('falls back to Drizzle .insert() when rows are heterogeneous on a column with a DB DEFAULT', async () => {
      const entity: EntityDefinition = {
        name: 'DefaultedItem',
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          status: field.string({ default: 'pending' }),
        },
      };
      const table = generateDrizzleSchema(entity);
      const colOrder = Object.keys(table);

      const fake = makeFakePgDb((sqlStr) => {
        // Expect standard Drizzle INSERT ... VALUES (..., default), not jsonb_to_recordset
        expect(sqlStr).not.toContain('jsonb_to_recordset');
        const matches = sqlStr.match(/\)\s*,\s*\(/g);
        const chunkLen = (matches ? matches.length : 0) + 1;
        return Array.from({ length: chunkLen }, (_, r) =>
          colOrder.map((c) => {
            if (c === 'id') return `id-${r}`;
            if (c === 'title') return `Row ${r}`;
            if (c === 'status') return r === 0 ? 'custom' : 'pending';
            return new Date();
          }),
        );
      });

      const repo = createRepository({ entity, table, db: fake.db, auth: makeAuth() });
      const items = Array.from({ length: 30 }, (_, i) =>
        i === 0 ? { title: `Row ${i}`, status: 'custom' } : { title: `Row ${i}` },
      );

      const created = (await repo.createMany(items as any)) as Record<string, unknown>[];
      expect(created).toHaveLength(30);
      expect(fake.queries).toHaveLength(1);
      expect(fake.queries[0]?.sql).toContain('default');
    });

    it('falls back cleanly for < 25 rows, NaN/Invalid Date, SQL expressions, and unsupported custom column types', async () => {
      const byteaType = customType<{ data: string }>({
        dataType() {
          return 'bytea';
        },
      });
      const customTable = pgTable('custom_bin', {
        id: pgUuid('id').defaultRandom().primaryKey(),
        payload: byteaType('payload'),
      });
      const customEntity: EntityDefinition = {
        name: 'CustomBin',
        fields: { id: field.id(), payload: field.string() },
      };

      const fake1 = makeFakePgDb((sqlStr) => {
        expect(sqlStr).not.toContain('jsonb_to_recordset');
        return Array.from({ length: 30 }, (_, i) => [`id-${i}`, `p-${i}`]);
      });
      const repo1 = createRepository({
        entity: customEntity,
        table: customTable as any,
        db: fake1.db,
        auth: makeAuth(),
      });
      await repo1.createMany(Array.from({ length: 30 }, (_, i) => ({ payload: `p-${i}` })) as any);
      expect(fake1.queries).toHaveLength(1);

      // Standard table with < 25 rows, NaN, and SQL expression
      const entity = makeEntity({
        fields: {
          id: field.id(),
          title: field.string(),
          score: field.decimal(),
        },
      });
      const table = generateDrizzleSchema(entity);
      const colOrder = Object.keys(table);
      const fake2 = makeFakePgDb((sqlStr) => {
        expect(sqlStr).not.toContain('jsonb_to_recordset');
        const matches = sqlStr.match(/\)\s*,\s*\(/g);
        const chunkLen = (matches ? matches.length : 0) + 1;
        return Array.from({ length: chunkLen }, (_, i) => colOrder.map(() => `v-${i}`));
      });
      const repo2 = createRepository({ entity, table, db: fake2.db, auth: makeAuth() });

      // < 25 rows
      await repo2.createMany(Array.from({ length: 10 }, (_, i) => ({ title: `T${i}` })) as any);
      // >= 25 rows with NaN
      await repo2.createMany(
        Array.from({ length: 25 }, (_, i) => ({
          title: `T${i}`,
          score: i === 5 ? Number.NaN : i,
        })) as any,
      );
      // >= 25 rows with Drizzle SQL expression
      await repo2.createMany(
        Array.from({ length: 25 }, (_, i) => ({
          title: i === 0 ? sql`upper('hello')` : `T${i}`,
        })) as any,
      );
      expect(fake2.queries).toHaveLength(3);
    });

    it('rolls back cleanly with zero partial writes and no audit row when DB connection drops mid-bulk-insert', async () => {
      const entity = makeEntity({
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
        },
      });
      const table = generateDrizzleSchema(entity);
      const audit: AuditService = { record: vi.fn().mockResolvedValue(undefined) };

      // 1. Single-statement failure (<= 10,000 rows)
      const fakeSingle = makeFakePgDb(() => {
        throw new Error('ECONNRESET: connection dropped');
      });
      const repoSingle = createRepository({
        entity,
        table,
        db: fakeSingle.db,
        auth: makeAuth(),
        audit,
      });

      let singleErr: unknown;
      try {
        await repoSingle.createMany(
          Array.from({ length: 50 }, (_, i) => ({ title: `R${i}` })) as any,
        );
      } catch (err) {
        singleErr = err;
      }
      expect(singleErr).toBeInstanceOf(Error);
      expect(String((singleErr as { cause?: Error })?.cause?.message ?? singleErr)).toContain(
        'ECONNRESET',
      );
      expect(audit.record).not.toHaveBeenCalled();

      // 2. Multi-chunk (> 10,000 rows) drops on chunk 2 -> transaction rolls back chunk 1!
      let callNum = 0;
      const fakeMulti = makeFakePgDb((_sqlStr, params) => {
        callNum++;
        if (callNum === 2) {
          throw new Error('ECONNRESET: connection dropped mid-chunk-2');
        }
        const parsed = JSON.parse(params[0] as string) as Record<string, unknown>[];
        return parsed.map((r, i) => ({
          id: `id-${i}`,
          title: r.title,
          createdAt: new Date(),
          updatedAt: new Date(),
        }));
      });
      const repoMulti = createRepository({
        entity,
        table,
        db: fakeMulti.db,
        auth: makeAuth(),
        audit,
      });

      let multiErr: unknown;
      try {
        await repoMulti.createMany(
          Array.from({ length: 10_050 }, (_, i) => ({ title: `R${i}` })) as any,
        );
      } catch (err) {
        multiErr = err;
      }
      expect(multiErr).toBeInstanceOf(Error);
      expect(String((multiErr as { cause?: Error })?.cause?.message ?? multiErr)).toContain(
        'ECONNRESET: connection dropped mid-chunk-2',
      );

      expect(fakeMulti.getStats()).toEqual({ txCount: 1, commitCount: 0, rollbackCount: 1 });
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('snapshots plaintext before DB await so caller mutations during in-flight writes never corrupt returned values', async () => {
      const { randomBytes } = await import('node:crypto');
      const key = randomBytes(32);
      const entity = makeEntity({
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          secretA: field.string({ encrypted: true }),
        },
      });
      const table = generateDrizzleSchema(entity);

      let storedRows: Record<string, unknown>[] = [];
      let releaseWrite!: () => void;
      const makeGate = () =>
        new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
      let currentGate = makeGate();

      const chainable: any = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        set: vi.fn((vals: Record<string, unknown>) => {
          storedRows = storedRows.map((r) => ({ ...r, ...vals }));
          return chainable;
        }),
        values: vi.fn((vals: Record<string, unknown> | Record<string, unknown>[]) => {
          const list = Array.isArray(vals) ? vals : [vals];
          storedRows = list.map((v, i) => ({ id: `row-${i + 1}`, ...v }));
          return chainable;
        }),
        returning: vi.fn(async () => {
          await currentGate;
          return storedRows.map((r) => ({ ...r }));
        }),
      };
      const db = {
        insert: vi.fn().mockReturnValue(chainable),
        update: vi.fn().mockReturnValue(chainable),
      };
      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
        encryptionKey: key,
      });

      // create()
      const createInput = { title: 'One', secretA: 'first' };
      const createP = repo.create(createInput as any);
      await Promise.resolve();
      createInput.secretA = 'second';
      releaseWrite();
      expect(((await createP) as Record<string, unknown>).secretA).toBe('first');

      // createMany()
      currentGate = makeGate();
      const batchInput = [{ title: 'Two', secretA: 'batch-first' }];
      const batchP = repo.createMany(batchInput as any);
      await Promise.resolve();
      const firstBatchItem = batchInput[0];
      if (firstBatchItem) firstBatchItem.secretA = 'batch-second';
      releaseWrite();
      expect(((await batchP) as Record<string, unknown>[])[0]?.secretA).toBe('batch-first');

      // update()
      currentGate = makeGate();
      const updInput = { secretA: 'upd-first' };
      const updP = repo.update('row-1', updInput as any);
      await Promise.resolve();
      updInput.secretA = 'upd-second';
      releaseWrite();
      expect(((await updP) as Record<string, unknown>).secretA).toBe('upd-first');

      // updateWhere()
      currentGate = makeGate();
      const uwInput = { secretA: 'uw-first' };
      const uwP = repo.updateWhere?.('row-1', { title: 'Two' }, uwInput);
      await Promise.resolve();
      uwInput.secretA = 'uw-second';
      releaseWrite();
      expect(((await uwP)?.row as Record<string, unknown>)?.secretA).toBe('uw-first');
    });

    it('decodes defaulted numeric(mode: number) RETURNING columns, enforces 4 MiB byte-budget chunking, and falls back for lone surrogates and JS-type mismatches', async () => {
      const {
        numeric: pgNumeric,
        boolean: pgBoolean,
        timestamp: pgTimestamp,
      } = await import('drizzle-orm/pg-core');
      const richTable = pgTable('rich_items', {
        id: pgUuid('id').defaultRandom().primaryKey(),
        title: pgText('title').notNull(),
        active: pgBoolean('active'),
        happenedAt: pgTimestamp('happened_at'),
        rate: pgNumeric('rate', { precision: 10, scale: 2, mode: 'number' }).default(12.34),
      });
      const richEntity: EntityDefinition = {
        name: 'RichItem',
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
        },
      };

      // 1. Defaulted numeric({ mode: 'number' }) returned as string from PG is decoded to number
      const fakeDecode = makeFakePgDb((sqlStr, params) => {
        expect(sqlStr).toContain('jsonb_to_recordset');
        const parsed = JSON.parse(params[0] as string) as Record<string, unknown>[];
        return parsed.map((row, idx) => [
          `id-${idx}`,
          row.title,
          row.active ?? null,
          row.happenedAt ?? null,
          '12.34',
        ]);
      });
      const repoDecode = createRepository({
        entity: richEntity,
        table: richTable as any,
        db: fakeDecode.db,
        auth: makeAuth(),
      });
      const decoded = (await repoDecode.createMany(
        Array.from({ length: 25 }, (_, i) => ({ title: `Row ${i}` })) as any,
      )) as Record<string, unknown>[];
      expect(decoded[0]?.rate).toBe(12.34);
      expect(typeof decoded[0]?.rate).toBe('number');

      // 2. Byte-budget chunking (> 4 MiB splits into multiple jsonb_to_recordset statements in a transaction)
      const fakeByteChunk = makeFakePgDb((sqlStr, params) => {
        expect(sqlStr).toContain('jsonb_to_recordset');
        const parsed = JSON.parse(params[0] as string) as Record<string, unknown>[];
        return parsed.map((row, idx) => [`id-${idx}`, row.title, null, null, '12.34']);
      });
      const repoBytes = createRepository({
        entity: richEntity,
        table: richTable as any,
        db: fakeByteChunk.db,
        auth: makeAuth(),
      });
      const largeText = 'a'.repeat(200_000); // 25 * 200 KB ~= 5 MB > 4 MiB budget
      const createdLarge = await repoBytes.createMany(
        Array.from({ length: 25 }, () => ({ title: largeText })) as any,
      );
      expect(createdLarge).toHaveLength(25);
      expect(fakeByteChunk.queries.length).toBeGreaterThan(1);
      expect(fakeByteChunk.getStats().txCount).toBe(1);

      // 3. Lone surrogate string falls back to Drizzle
      const fakeSurrogate = makeFakePgDb((sqlStr) => {
        expect(sqlStr).not.toContain('jsonb_to_recordset');
        return Array.from({ length: 25 }, (_, i) => [`id-${i}`, `t-${i}`, null, null, '12.34']);
      });
      const repoSurrogate = createRepository({
        entity: richEntity,
        table: richTable as any,
        db: fakeSurrogate.db,
        auth: makeAuth(),
      });
      await repoSurrogate.createMany(
        Array.from({ length: 25 }, (_, i) => ({
          title: i === 0 ? 'bad-\ud800-surrogate' : `ok-${i}`,
        })) as any,
      );

      // 4. JS-type mismatches (string for PgBoolean, string for PgTimestamp) fall back to Drizzle
      const fakeBoolMismatch = makeFakePgDb((sqlStr) => {
        expect(sqlStr).not.toContain('jsonb_to_recordset');
        return Array.from({ length: 25 }, (_, i) => [`id-${i}`, `t-${i}`, true, null, '12.34']);
      });
      const repoBool = createRepository({
        entity: richEntity,
        table: richTable as any,
        db: fakeBoolMismatch.db,
        auth: makeAuth(),
      });
      await repoBool.createMany(
        Array.from({ length: 25 }, (_, i) => ({ title: `ok-${i}`, active: 'true' })) as any,
      );

      const fakeTsMismatch = makeFakePgDb((sqlStr) => {
        expect(sqlStr).not.toContain('jsonb_to_recordset');
        return Array.from({ length: 25 }, (_, i) => [
          `id-${i}`,
          `t-${i}`,
          null,
          new Date(),
          '12.34',
        ]);
      });
      const repoTs = createRepository({
        entity: richEntity,
        table: richTable as any,
        db: fakeTsMismatch.db,
        auth: makeAuth(),
      });
      // Falls back to Drizzle, which rejects a raw string on a Date-mode PgTimestamp column
      // (identical to the <25-row Drizzle path).
      await expect(
        repoTs.createMany(
          Array.from({ length: 25 }, (_, i) => ({
            title: `ok-${i}`,
            happenedAt: '2026-01-01T00:00:00Z',
          })) as any,
        ),
      ).rejects.toThrow(/toISOString/);
      expect(fakeTsMismatch.queries).toHaveLength(0);
    });

    it('skips plaintext overlay for lone surrogates and falls back for json, keyAsName casing, >63-byte aliases, jsonb invalid Date/toJSON, and >4 MiB rows', async () => {
      const { randomBytes } = await import('node:crypto');
      const { json: pgJson, jsonb: pgJsonb } = await import('drizzle-orm/pg-core');

      // 1. Encrypted lone surrogate skips overlay so returned value matches UTF-8 decrypted U+FFFD
      const key = randomBytes(32);
      const encEntity = makeEntity({
        fields: {
          id: field.id(),
          title: field.string({ required: true }),
          secret: field.string({ encrypted: true }),
        },
      });
      const encTable = generateDrizzleSchema(encEntity);
      let storedRow: Record<string, unknown> = {};
      const encChain: any = {
        values: vi.fn((v: Record<string, unknown>) => {
          storedRow = { id: 'enc-1', ...v };
          return encChain;
        }),
        returning: vi.fn(async () => [{ ...storedRow }]),
      };
      const encRepo = createRepository({
        entity: encEntity,
        table: encTable,
        db: { insert: vi.fn().mockReturnValue(encChain) } as any,
        auth: makeAuth(),
        encryptionKey: key,
      });
      const createdEnc = (await encRepo.create({
        title: 'Surrogate',
        secret: 'a\ud800b',
      } as any)) as Record<string, unknown>;
      expect(createdEnc.secret).toBe('a\ufffdb');

      // 2. PgJson column falls back to Drizzle at 25 rows
      const jsonTable = pgTable('json_items', {
        id: pgUuid('id').defaultRandom().primaryKey(),
        payload: pgJson('payload'),
      });
      const jsonEntity: EntityDefinition = {
        name: 'JsonItem',
        fields: { id: field.id(), payload: field.json() },
      };
      const fakeJson = makeFakePgDb((sqlStr) => {
        expect(sqlStr).not.toContain('jsonb_to_recordset');
        return Array.from({ length: 25 }, (_, i) => [`id-${i}`, { b: 1, a: 2 }]);
      });
      await createRepository({
        entity: jsonEntity,
        table: jsonTable as any,
        db: fakeJson.db,
        auth: makeAuth(),
      }).createMany(Array.from({ length: 25 }, () => ({ payload: { b: 1, a: 2 } })) as any);
      expect(fakeJson.queries).toHaveLength(1);

      // 3. Unnamed (`keyAsName`) column for Drizzle `casing` falls back to Drizzle at 25 rows
      const casedTable = pgTable('cased_items', {
        id: pgUuid().defaultRandom().primaryKey(),
        firstName: pgText().notNull(),
      });
      const casedEntity: EntityDefinition = {
        name: 'CasedItem',
        fields: { id: field.id(), firstName: field.string({ required: true }) },
      };
      const fakeCased = makeFakePgDb((sqlStr) => {
        expect(sqlStr).not.toContain('jsonb_to_recordset');
        return Array.from({ length: 25 }, (_, i) => [`id-${i}`, `Name ${i}`]);
      });
      await createRepository({
        entity: casedEntity,
        table: casedTable as any,
        db: fakeCased.db,
        auth: makeAuth(),
      }).createMany(Array.from({ length: 25 }, (_, i) => ({ firstName: `Name ${i}` })) as any);
      expect(fakeCased.queries).toHaveLength(1);

      // 4. Omitted defaulted column whose property name exceeds 63 UTF-8 bytes falls back
      const longProp = 'a'.repeat(65);
      const longAliasTable = pgTable('long_alias_items', {
        id: pgUuid('id').defaultRandom().primaryKey(),
        title: pgText('title').notNull(),
        [longProp]: pgText('short_col').default('ok'),
      });
      const longAliasEntity: EntityDefinition = {
        name: 'LongAliasItem',
        fields: { id: field.id(), title: field.string({ required: true }) },
      };
      const fakeLongAlias = makeFakePgDb((sqlStr) => {
        expect(sqlStr).not.toContain('jsonb_to_recordset');
        return Array.from({ length: 25 }, (_, i) => [`id-${i}`, `T ${i}`, 'ok']);
      });
      await createRepository({
        entity: longAliasEntity,
        table: longAliasTable as any,
        db: fakeLongAlias.db,
        auth: makeAuth(),
      }).createMany(Array.from({ length: 25 }, (_, i) => ({ title: `T ${i}` })) as any);
      expect(fakeLongAlias.queries).toHaveLength(1);

      // 5. PgJsonb invalid Date, custom toJSON(), and single row > 4 MiB all fall back
      const jsonbTable = pgTable('jsonb_edge_items', {
        id: pgUuid('id').defaultRandom().primaryKey(),
        title: pgText('title').notNull(),
        data: pgJsonb('data'),
      });
      const jsonbEntity: EntityDefinition = {
        name: 'JsonbEdgeItem',
        fields: { id: field.id(), title: field.string({ required: true }), data: field.json() },
      };
      for (const badData of [new Date(Number.NaN), { toJSON: () => null }]) {
        const fakeBadJsonb = makeFakePgDb((sqlStr) => {
          expect(sqlStr).not.toContain('jsonb_to_recordset');
          return Array.from({ length: 25 }, (_, i) => [`id-${i}`, `T ${i}`, null]);
        });
        await createRepository({
          entity: jsonbEntity,
          table: jsonbTable as any,
          db: fakeBadJsonb.db,
          auth: makeAuth(),
        }).createMany(
          Array.from({ length: 25 }, (_, i) => ({ title: `T ${i}`, data: badData })) as any,
        );
        expect(fakeBadJsonb.queries).toHaveLength(1);
      }

      const fakeOversizedRow = makeFakePgDb((sqlStr) => {
        expect(sqlStr).not.toContain('jsonb_to_recordset');
        return Array.from({ length: 25 }, (_, i) => [`id-${i}`, `T ${i}`, null]);
      });
      const huge = 'x'.repeat(4 * 1024 * 1024 + 16);
      await createRepository({
        entity: jsonbEntity,
        table: jsonbTable as any,
        db: fakeOversizedRow.db,
        auth: makeAuth(),
      }).createMany(
        Array.from({ length: 25 }, (_, i) => ({ title: i === 0 ? huge : `T ${i}` })) as any,
      );
      expect(fakeOversizedRow.queries).toHaveLength(1);

      // 6. Date with overridden toJSON/toISOString/valueOf/getTime and boxed NaN (including cross-realm) fall back
      const { runInNewContext } = await import('node:vm');
      const customToJsonDate = Object.assign(new Date('2026-01-01T00:00:00Z'), {
        toJSON: () => null,
      });
      const customValueOfDate = Object.assign(new Date('2026-01-01T00:00:00Z'), {
        valueOf: () => Number.NaN,
      });
      const crossRealmBoxedNaN = runInNewContext('new Number(NaN)');
      for (const badVal of [
        customToJsonDate,
        customValueOfDate,
        new Number(Number.NaN),
        crossRealmBoxedNaN,
      ]) {
        const fakeEdge = makeFakePgDb((sqlStr) => {
          expect(sqlStr).not.toContain('jsonb_to_recordset');
          return Array.from({ length: 25 }, (_, i) => [`id-${i}`, `T ${i}`, null]);
        });
        await createRepository({
          entity: jsonbEntity,
          table: jsonbTable as any,
          db: fakeEdge.db,
          auth: makeAuth(),
        }).createMany(
          Array.from({ length: 25 }, (_, i) => ({ title: `T ${i}`, data: badVal })) as any,
        );
        expect(fakeEdge.queries).toHaveLength(1);
      }

      // Timestamp column with Date whose valueOf() returns NaN also falls back
      const tsEntity: EntityDefinition = {
        name: 'TsEdgeItem',
        fields: { id: field.id(), occurredAt: field.timestamp({ required: true }) },
      };
      const tsTable = generateDrizzleSchema(tsEntity);
      const fakeTsEdge = makeFakePgDb((sqlStr) => {
        expect(sqlStr).not.toContain('jsonb_to_recordset');
        return Array.from({ length: 25 }, (_, i) => [`id-${i}`, '2026-01-01T00:00:00.000Z']);
      });
      await createRepository({
        entity: tsEntity,
        table: tsTable as any,
        db: fakeTsEdge.db,
        auth: makeAuth(),
      }).createMany(Array.from({ length: 25 }, () => ({ occurredAt: customValueOfDate })) as any);
      expect(fakeTsEdge.queries).toHaveLength(1);

      // Bulk createMany works inside db.transaction() (even though Drizzle transactions carry a
      // Noop $cache) AND triggers Drizzle query-cache onMutate invalidation on both db and tx
      const onMutate = vi.fn().mockResolvedValue(undefined);
      const customCache = {
        strategy: () => 'all',
        get: vi.fn().mockResolvedValue(undefined),
        put: vi.fn().mockResolvedValue(undefined),
        onMutate,
      };
      const fakeTx = makeFakePgDb((sqlStr, params, meta) => {
        expect(sqlStr).toContain('jsonb_to_recordset');
        expect(meta.arrayMode).toBe(true);
        const parsed = JSON.parse(params[0] as string) as Array<{ title: string }>;
        return parsed.map((r, i) => [`tx-id-${i}`, r.title, null]);
      });
      (fakeTx.db as any).session.cache = customCache;
      (fakeTx.db as any).session.options = { cache: customCache };

      const topRows = (await createRepository({
        entity: jsonbEntity,
        table: jsonbTable as any,
        db: fakeTx.db,
        auth: makeAuth(),
      }).createMany(
        Array.from({ length: 25 }, (_, i) => ({ title: `Top ${i}` })) as any,
      )) as Record<string, unknown>[];
      expect(topRows).toHaveLength(25);
      expect(topRows[0]?.id).toBe('tx-id-0');
      expect(onMutate).toHaveBeenCalledTimes(1);
      expect(onMutate).toHaveBeenLastCalledWith({ tables: ['jsonb_edge_items'] });

      await fakeTx.db.transaction(async (tx) => {
        const txRows = (await createRepository({
          entity: jsonbEntity,
          table: jsonbTable as any,
          db: tx as any,
          auth: makeAuth(),
        }).createMany(
          Array.from({ length: 25 }, (_, i) => ({ title: `Tx ${i}` })) as any,
        )) as Record<string, unknown>[];
        expect(txRows).toHaveLength(25);
        expect(txRows[24]?.title).toBe('Tx 24');
      });
      expect(onMutate).toHaveBeenCalledTimes(2);
      expect(onMutate).toHaveBeenLastCalledWith({ tables: ['jsonb_edge_items'] });

      // Minimal mock db without session.prepareQuery still falls back safely when transforms/cache are set
      const minimalInsertReturning = vi
        .fn()
        .mockResolvedValue(
          Array.from({ length: 25 }, (_, i) => ({ id: `m-${i}`, title: `M ${i}`, data: null })),
        );
      const minimalDb = {
        execute: vi.fn(),
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockReturnValue({ returning: minimalInsertReturning }),
        }),
        $client: { options: { transform: { value: { from: (v: unknown) => v } } } },
      };
      await createRepository({
        entity: jsonbEntity,
        table: jsonbTable as any,
        db: minimalDb as any,
        auth: makeAuth(),
      }).createMany(Array.from({ length: 25 }, (_, i) => ({ title: `M ${i}` })) as any);
      expect(minimalDb.execute).not.toHaveBeenCalled();
      expect(minimalDb.insert).toHaveBeenCalledTimes(1);

      // pgTableCreator prefixed tables invalidate Drizzle cache by BaseName (not physical prefixed name),
      // and array-like objects returned by transform.row.from (e.g. `row => ({ ...row })`) decode positionally
      const { pgTableCreator } = await import('drizzle-orm/pg-core');
      const createPrefixedTable = pgTableCreator((name) => `app_${name}`);
      const prefixedTable = createPrefixedTable('prefixed_items', {
        id: pgUuid('id').defaultRandom().primaryKey(),
        title: pgText('title').notNull(),
      });
      const prefixedEntity: EntityDefinition = {
        name: 'PrefixedItem',
        fields: { id: field.id(), title: field.string({ required: true }) },
      };
      const prefixedOnMutate = vi.fn().mockResolvedValue(undefined);
      const prefixedCache = {
        strategy: () => 'all',
        get: vi.fn().mockResolvedValue(undefined),
        put: vi.fn().mockResolvedValue(undefined),
        onMutate: prefixedOnMutate,
      };
      const fakePrefixed = makeFakePgDb((sqlStr, params) => {
        expect(sqlStr).toContain('INSERT INTO "app_prefixed_items"');
        expect(sqlStr).toContain('jsonb_to_recordset');
        const parsed = JSON.parse(params[0] as string) as Array<{ title: string }>;
        // Simulate `transform.row.from = row => ({ ...row })` producing numeric-indexed objects
        return parsed.map((r, i) => ({ ...[`pref-id-${i}`, r.title] }));
      });
      (fakePrefixed.db as any).session.cache = prefixedCache;
      const prefixedRows = (await createRepository({
        entity: prefixedEntity,
        table: prefixedTable as any,
        db: fakePrefixed.db,
        auth: makeAuth(),
      }).createMany(
        Array.from({ length: 25 }, (_, i) => ({ title: `Pref ${i}` })) as any,
      )) as Record<string, unknown>[];
      expect(prefixedRows[0]).toEqual({ id: 'pref-id-0', title: 'Pref 0' });
      expect(prefixedRows[24]).toEqual({ id: 'pref-id-24', title: 'Pref 24' });
      expect(prefixedOnMutate).toHaveBeenCalledWith({ tables: ['prefixed_items'] });

      // Custom column mapFromDriverValue is invoked for `undefined` (matching Drizzle's `!== null`
      // check when postgres.js `transform.value.from` maps NULL -> undefined) while skipping `null`.
      // Omit `note` from INSERT so the 25-row batch takes the `jsonb_to_recordset` bulk path while
      // `note` is still projected in `RETURNING`.
      const customText = customType<{ data: string; driverData: string | undefined }>({
        dataType: () => 'text',
        fromDriver: (v) => (v === undefined ? '(missing)' : v),
      });
      const undefTable = pgTable('undef_decoder_items', {
        id: pgUuid('id').defaultRandom().primaryKey(),
        title: pgText('title').notNull(),
        note: customText('note'),
      });
      const undefEntity: EntityDefinition = {
        name: 'UndefDecoderItem',
        fields: { id: field.id(), title: field.string({ required: true }), note: field.string() },
      };
      const fakeUndef = makeFakePgDb((sqlStr, params) => {
        if (sqlStr.includes('jsonb_to_recordset')) {
          const parsed = JSON.parse(params[0] as string) as Array<{ title: string }>;
          return parsed.map((r, i) => [`u-${i}`, r.title, i === 0 ? undefined : null]);
        }
        return Array.from({ length: 24 }, (_, i) => [
          `u-${i}`,
          `T-${i}`,
          i === 0 ? undefined : null,
        ]);
      });
      const undefRepo = createRepository({
        entity: undefEntity,
        table: undefTable as any,
        db: fakeUndef.db,
        auth: makeAuth(),
      });
      const undef24 = (await undefRepo.createMany(
        Array.from({ length: 24 }, (_, i) => ({ title: `T-${i}` })) as any,
      )) as Record<string, unknown>[];
      const undef25 = (await undefRepo.createMany(
        Array.from({ length: 25 }, (_, i) => ({ title: `T-${i}` })) as any,
      )) as Record<string, unknown>[];
      expect(fakeUndef.queries).toHaveLength(2);
      expect(fakeUndef.queries[0]?.sql).not.toContain('jsonb_to_recordset');
      expect(fakeUndef.queries[1]?.sql).toContain('jsonb_to_recordset');
      expect(undef24).toHaveLength(24);
      expect(undef25).toHaveLength(25);
      expect(undef24[0]?.note).toBe('(missing)');
      expect(undef25[0]?.note).toBe('(missing)');
      expect(undef24[1]?.note).toBeNull();
      expect(undef25[1]?.note).toBeNull();
    });
  });

  describe('textSearch validation and guards', () => {
    it('rejects unknown vector, prototype key, invalid mode, and over-long query', async () => {
      const entity: EntityDefinition = {
        ...makeEntity(),
        searchVectors: { content: { config: 'english', columns: ['title'] } },
      };
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      const repo = createRepository({ entity, table, db: db as any, auth: makeAuth() });

      await expect(
        repo.findMany({}, { textSearch: { vector: 'missing', query: 'hello' } }),
      ).rejects.toMatchObject({ code: 'validation' });
      await expect(
        repo.findMany({}, { textSearch: { vector: 'toString', query: 'hello' } }),
      ).rejects.toMatchObject({ code: 'validation' });
      await expect(
        repo.findMany(
          {},
          { textSearch: { vector: 'content', query: 'hello', mode: 'raw' as any } },
        ),
      ).rejects.toMatchObject({ code: 'validation' });
      await expect(
        repo.findMany({}, { textSearch: { vector: 'content', query: 'a'.repeat(1025) } }),
      ).rejects.toMatchObject({ code: 'validation' });
      await expect(
        repo.findMany({}, { textSearch: { vector: 'content', query: 'hello\u0000world' } }),
      ).rejects.toMatchObject({ code: 'validation' });
    });

    it('rejects encrypted vector columns at query time even if entity bypassed defineEntity', async () => {
      const entity: EntityDefinition = {
        name: 'SecretDoc',
        fields: {
          id: field.id(),
          secretTitle: field.string({ encrypted: true }),
        },
        searchVectors: { content: { config: 'simple', columns: ['secretTitle'] } },
      };
      const table = generateDrizzleSchema(entity);
      const db = makeMockDb();
      const repo = createRepository({
        entity,
        table,
        db: db as any,
        auth: makeAuth(),
        encryptionKey: Buffer.alloc(32, 1),
      });

      await expect(
        repo.findMany({}, { textSearch: { vector: 'content', query: 'secret' } }),
      ).rejects.toThrow(/encrypted/);
    });

    it('treats empty or whitespace-only textSearch query as a no-op', async () => {
      const entity: EntityDefinition = {
        ...makeEntity(),
        searchVectors: { content: { config: 'english', columns: ['title'] } },
      };
      const table = generateDrizzleSchema(entity);
      const chainable = {
        from: vi.fn().mockReturnThis(),
        where: vi.fn().mockResolvedValueOnce([{ id: '1', title: 'Hello' }]),
        orderBy: vi.fn().mockReturnThis(),
      };
      const db = { select: vi.fn().mockReturnValue(chainable) };
      const repo = createRepository({ entity, table, db: db as any, auth: makeAuth() });

      const rows = await repo.findMany({}, { textSearch: { vector: 'content', query: '   ' } });
      expect(rows).toHaveLength(1);
      expect(chainable.orderBy).not.toHaveBeenCalled();
    });
  });
});
