import { describe, expect, it } from 'vitest';
import { field } from '../../fields/index.js';
import type { EntityDefinition } from '../../types/entity.js';
import { EntityRegistry } from '../registry.js';

function makeEntity(name: string, overrides: Partial<EntityDefinition> = {}): EntityDefinition {
  return {
    name,
    fields: {
      id: field.id(),
      title: field.string({ required: true }),
    },
    ...overrides,
  };
}

describe('EntityRegistry', () => {
  it('registers and retrieves an entity', () => {
    const registry = new EntityRegistry();
    const entity = makeEntity('Task');
    registry.register(entity);

    expect(registry.getEntity('Task')).toBe(entity);
    expect(registry.getTable('Task')).toBeDefined();
  });

  it('throws on duplicate registration', () => {
    const registry = new EntityRegistry();
    registry.register(makeEntity('Task'));

    expect(() => registry.register(makeEntity('Task'))).toThrow(
      'Entity "Task" is already registered',
    );
  });

  it('returns undefined for unknown entity', () => {
    const registry = new EntityRegistry();
    expect(registry.getEntity('Missing')).toBeUndefined();
    expect(registry.getTable('Missing')).toBeUndefined();
  });

  it('registers multiple entities at once', () => {
    const registry = new EntityRegistry();
    registry.registerAll([makeEntity('A'), makeEntity('B'), makeEntity('C')]);
    expect(registry.getAllEntities()).toHaveLength(3);
  });

  it('getAllTables returns record keyed by entity name', () => {
    const registry = new EntityRegistry();
    registry.registerAll([makeEntity('Foo'), makeEntity('Bar')]);
    const tables = registry.getAllTables();
    expect(Object.keys(tables)).toEqual(['Foo', 'Bar']);
  });

  it('createDataService returns repos for all entities', () => {
    const registry = new EntityRegistry();
    registry.registerAll([makeEntity('Order'), makeEntity('Item')]);

    // Use a mock db — the DataService creation just wires up repos
    const mockDb = {} as any;
    const auth = { userId: 'u1', roles: ['admin'], scopes: [], provider: 'test' };

    const dataService = registry.createDataService({ db: mockDb, auth });
    expect(Object.keys(dataService)).toEqual(['Order', 'Item']);
    expect(dataService.Order).toBeDefined();
    expect(dataService.Item).toBeDefined();
  });

  it('createDataService accepts bypassTenantScope option', () => {
    const registry = new EntityRegistry();
    registry.registerAll([makeEntity('Order', { tenantScoped: true })]);

    const mockDb = {} as any;
    const auth = {
      userId: 'u1',
      roles: ['admin'],
      scopes: [],
      provider: 'test',
      tenantId: 'admin',
    };

    // Should not throw — bypassTenantScope is accepted
    const dataService = registry.createDataService({ db: mockDb, auth, bypassTenantScope: true });
    expect(dataService.Order).toBeDefined();
  });

  it('getMaskedFieldNames collects unique masked fields across entities', () => {
    const registry = new EntityRegistry();
    registry.registerAll([
      makeEntity('User', {
        fields: {
          id: field.id(),
          email: field.string({ maskedInLogs: true }),
        },
      }),
      makeEntity('Order', {
        fields: {
          id: field.id(),
          total: field.number({ classification: 'sensitive' }),
        },
      }),
    ]);
    expect(registry.getMaskedFieldNames().sort()).toEqual(['email', 'total']);
  });

  it('lazily instantiates repositories on first access and memoizes them per DataService', () => {
    const registry = new EntityRegistry();
    registry.registerAll([makeEntity('User'), makeEntity('Order')]);

    const auth = {
      userId: 'u1',
      roles: ['user'],
      scopes: [],
      provider: 'test',
      tenantId: 't1',
    };
    const dataService = registry.createDataService({ db: {} as any, auth });

    // Enumerable keys match registered entities before any getter runs.
    expect(Object.keys(dataService).sort()).toEqual(['Order', 'User']);
    expect(Object.getOwnPropertyDescriptor(dataService, 'User')?.get).toBeTypeOf('function');
    expect(Object.getOwnPropertyDescriptor(dataService, 'Order')?.get).toBeTypeOf('function');

    // Accessing User materializes and memoizes User without materializing Order.
    const userRepo = dataService.User;
    expect(userRepo).toBeDefined();
    expect(dataService.User).toBe(userRepo);
    expect(Object.getOwnPropertyDescriptor(dataService, 'User')?.get).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(dataService, 'Order')?.get).toBeTypeOf('function');
  });

  it('preserves full Proxy object semantics for in, keys, descriptors, spread, delete, and custom properties', () => {
    const registry = new EntityRegistry();
    registry.registerAll([makeEntity('Alpha'), makeEntity('Beta')]);

    const auth = { userId: 'u1', roles: ['user'], scopes: [], provider: 'test', tenantId: 't1' };
    const ds = registry.createDataService({ db: {} as any, auth });

    expect('Alpha' in ds).toBe(true);
    expect('Beta' in ds).toBe(true);
    expect('Missing' in ds).toBe(false);
    expect((ds as Record<string, unknown>).Missing).toBeUndefined();
    expect(typeof ds.toString).toBe('function');

    // Descriptor getter can be invoked directly to materialize the repo
    const alphaDesc = Object.getOwnPropertyDescriptor(ds, 'Alpha');
    expect(alphaDesc?.enumerable).toBe(true);
    expect(alphaDesc?.configurable).toBe(true);
    const fromGetter = alphaDesc?.get?.();
    expect(fromGetter).toBeDefined();
    expect(ds.Alpha).toBe(fromGetter);

    // Object.entries and spread materialize all remaining repos
    const spread = { ...ds };
    expect(Object.keys(spread)).toEqual(['Alpha', 'Beta']);
    expect(spread.Alpha).toBe(fromGetter);
    expect(spread.Beta).toBe(ds.Beta);

    // Deleting an entity hides it; re-assigning restores it; custom properties work
    delete (ds as Record<string, unknown>).Beta;
    expect('Beta' in ds).toBe(false);
    expect(ds.Beta).toBeUndefined();
    expect(Object.keys(ds)).toEqual(['Alpha']);

    const mockRepo = { custom: true } as any;
    (ds as Record<string, unknown>).Beta = mockRepo;
    expect('Beta' in ds).toBe(true);
    expect(ds.Beta).toBe(mockRepo);
    expect(Object.keys(ds)).toEqual(['Alpha', 'Beta']);

    (ds as Record<string, unknown>).CustomExtra = mockRepo;
    expect('CustomExtra' in ds).toBe(true);
    expect(Object.keys(ds)).toEqual(['Alpha', 'Beta', 'CustomExtra']);
  });

  it('snapshots registered entities per createDataService and invalidates cached keys on register()', () => {
    const registry = new EntityRegistry();
    registry.register(makeEntity('First'));

    const auth = { userId: 'u1', roles: ['user'], scopes: [], provider: 'test', tenantId: 't1' };
    const dsBefore = registry.createDataService({ db: {} as any, auth });
    expect(Object.keys(dsBefore)).toEqual(['First']);

    // Register a new entity after dsBefore was created
    registry.register(makeEntity('Second'));

    // Earlier DataService keeps its snapshot; new DataService sees both
    expect(Object.keys(dsBefore)).toEqual(['First']);
    expect('Second' in dsBefore).toBe(false);
    expect(dsBefore.Second).toBeUndefined();

    const dsAfter = registry.createDataService({ db: {} as any, auth });
    expect(Object.keys(dsAfter)).toEqual(['First', 'Second']);
    expect('Second' in dsAfter).toBe(true);
    expect(dsAfter.Second).toBeDefined();
  });

  it('forwards precomputed maskedFieldSet and exactDecimals to repositories', async () => {
    const registry = new EntityRegistry();
    registry.register(
      makeEntity('Invoice', {
        fields: {
          id: field.id(),
          secretNote: field.string({ maskedInLogs: true }),
          amount: field.decimal({ precision: 10, scale: 2 }),
        },
      }),
    );

    const audited: Array<{ action: string; meta: Record<string, unknown> }> = [];
    const audit = {
      async record(action: string, meta?: Record<string, unknown>) {
        audited.push({ action, meta: meta ?? {} });
      },
    };
    const insertedValues: unknown[] = [];
    const chainable = {
      values: (v: unknown) => {
        insertedValues.push(v);
        return chainable;
      },
      returning: async () => [{ id: 'inv-1', secretNote: 'top-secret', amount: '12.30' }],
    };
    const mockDb = { insert: () => chainable } as any;
    const auth = { userId: 'u1', roles: ['user'], scopes: [], provider: 'test', tenantId: 't1' };

    const ds = registry.createDataService({ db: mockDb, auth, audit });
    await ds.Invoice?.create({ secretNote: 'top-secret', amount: '12.3' } as any);

    expect(insertedValues[0]).toMatchObject({ amount: '12.30' });
    expect(audited[0]?.meta.secretNote).toBe('***');

    // Invalid exact decimal is rejected via precomputed exactDecimals
    await expect(ds.Invoice?.create({ secretNote: 'x', amount: '12.345' } as any)).rejects.toThrow(
      /NUMERIC\(10,2\)/,
    );
  });
});
