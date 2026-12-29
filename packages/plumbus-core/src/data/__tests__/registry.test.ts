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

  it('preserves JS Proxy invariants for preventExtensions, seal, freeze, Object.create, and defineProperty', () => {
    const registry = new EntityRegistry();
    registry.registerAll([makeEntity('Alpha'), makeEntity('Beta')]);
    const auth = { userId: 'u1', roles: ['user'], scopes: [], provider: 'test', tenantId: 't1' };

    // 1. Object.preventExtensions materializes pending entities so enumeration never throws
    const dsPrevent = registry.createDataService({ db: {} as any, auth });
    Object.preventExtensions(dsPrevent);
    expect(Object.isExtensible(dsPrevent)).toBe(false);
    expect(Object.keys(dsPrevent)).toEqual(['Alpha', 'Beta']);
    expect(dsPrevent.Alpha).toBeDefined();
    expect(dsPrevent.Beta).toBeDefined();
    expect(Reflect.set(dsPrevent, 'NewKey', {} as any)).toBe(false);
    expect('NewKey' in dsPrevent).toBe(false);

    // 2. Object.seal preserves keys and blocks deletion without throwing
    const dsSeal = registry.createDataService({ db: {} as any, auth });
    Object.seal(dsSeal);
    expect(Object.isSealed(dsSeal)).toBe(true);
    expect(Object.keys(dsSeal)).toEqual(['Alpha', 'Beta']);
    expect(Reflect.deleteProperty(dsSeal, 'Alpha')).toBe(false);
    expect('Alpha' in dsSeal).toBe(true);
    expect(dsSeal.Alpha).toBeDefined();

    // 3. Object.freeze preserves keys and blocks mutation without throwing
    const dsFreeze = registry.createDataService({ db: {} as any, auth });
    Object.freeze(dsFreeze);
    expect(Object.isFrozen(dsFreeze)).toBe(true);
    expect(Object.keys(dsFreeze)).toEqual(['Alpha', 'Beta']);
    const frozenAlpha = dsFreeze.Alpha;
    expect(frozenAlpha).toBeDefined();
    expect(Reflect.set(dsFreeze, 'Alpha', {} as any)).toBe(false);
    expect(dsFreeze.Alpha).toBe(frozenAlpha);

    // 4. Object.create(ds) child writes stay isolated on the child and do not mutate parent ds
    const dsParent = registry.createDataService({ db: {} as any, auth });
    const child = Object.create(dsParent) as Record<string, unknown>;
    const childMock = { childOnly: true };
    child.Alpha = childMock;
    expect(Object.hasOwn(child, 'Alpha')).toBe(true);
    expect(child.Alpha).toBe(childMock);
    expect(dsParent.Alpha).not.toBe(childMock);
    expect(dsParent.Alpha?.findById).toBeTypeOf('function');
    // Also verify when parent property is already materialized
    const materializedBeta = dsParent.Beta;
    child.Beta = childMock;
    expect(child.Beta).toBe(childMock);
    expect(dsParent.Beta).toBe(materializedBeta);

    // 5. Partial Object.defineProperty on an unmaterialized entity preserves enumerable/configurable/writable defaults
    const dsDefine = registry.createDataService({ db: {} as any, auth });
    const replacement = { mocked: true } as any;
    Object.defineProperty(dsDefine, 'Alpha', { value: replacement });
    const desc = Object.getOwnPropertyDescriptor(dsDefine, 'Alpha');
    expect(desc).toEqual({
      value: replacement,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(Object.keys(dsDefine)).toEqual(['Alpha', 'Beta']);
    expect(dsDefine.Alpha).toBe(replacement);

    // Partial non-value descriptor ({ writable: false }) materializes and keeps the real repository
    Object.defineProperty(dsDefine, 'Beta', { writable: false });
    const betaDesc = Object.getOwnPropertyDescriptor(dsDefine, 'Beta');
    expect(betaDesc?.writable).toBe(false);
    expect(betaDesc?.enumerable).toBe(true);
    expect(betaDesc?.configurable).toBe(true);
    expect(dsDefine.Beta?.findById).toBeTypeOf('function');
  });

  it('does not recurse infinitely when restoring an unmaterialized entity descriptor', () => {
    const registry = new EntityRegistry();
    registry.registerAll([makeEntity('Alpha'), makeEntity('Beta')]);
    const auth = { userId: 'u1', roles: ['user'], scopes: [], provider: 'test', tenantId: 't1' };

    const ds = registry.createDataService({ db: {} as any, auth });
    const origAlphaDesc = Object.getOwnPropertyDescriptor(ds, 'Alpha');
    expect(origAlphaDesc?.get).toBeTypeOf('function');
    expect(origAlphaDesc?.set).toBeTypeOf('function');
    if (!origAlphaDesc) {
      expect.unreachable('Expected Alpha descriptor to be defined');
    }

    // Replace Alpha with a mock, then restore the original unmaterialized descriptor
    const mockRepo = { mocked: true } as any;
    Object.defineProperty(ds, 'Alpha', {
      value: mockRepo,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(ds.Alpha).toBe(mockRepo);

    Object.defineProperty(ds, 'Alpha', origAlphaDesc);
    const restoredRepo = ds.Alpha;
    expect(restoredRepo).toBeDefined();
    expect(restoredRepo).not.toBe(mockRepo);
    expect(restoredRepo?.findById).toBeTypeOf('function');
    // Subsequent accesses return the same memoized repository without recursing
    expect(ds.Alpha).toBe(restoredRepo);

    // Assigning to a restored unmaterialized descriptor still works without throwing TypeError
    const reassignedMock = { reassigned: true } as any;
    ds.Alpha = reassignedMock;
    expect(ds.Alpha).toBe(reassignedMock);
    expect(Object.getOwnPropertyDescriptor(ds, 'Alpha')?.value).toBe(reassignedMock);

    // Wrapping an unmaterialized descriptor getter also works without recursing or clobbering
    const origBetaDesc = Object.getOwnPropertyDescriptor(ds, 'Beta');
    let wrapperCalls = 0;
    Object.defineProperty(ds, 'Beta', {
      enumerable: true,
      configurable: true,
      get() {
        wrapperCalls++;
        return origBetaDesc?.get?.call(this);
      },
    });
    const betaRepo = ds.Beta;
    expect(betaRepo?.findById).toBeTypeOf('function');
    expect(ds.Beta).toBe(betaRepo);
    expect(wrapperCalls).toBe(2);
  });

  it('forwards proxy receiver to custom getters and setters while entities are unmaterialized', () => {
    const registry = new EntityRegistry();
    registry.registerAll([makeEntity('Alpha'), makeEntity('Beta')]);
    const auth = { userId: 'u1', roles: ['user'], scopes: [], provider: 'test', tenantId: 't1' };

    // Custom getter returning `this.Alpha` while Alpha is still lazy
    const dsGet = registry.createDataService({ db: {} as any, auth }) as Record<string, any>;
    Object.defineProperty(dsGet, 'alias', {
      enumerable: true,
      configurable: true,
      get() {
        return this.Alpha;
      },
    });
    const viaAlias = dsGet.alias;
    expect(viaAlias).toBeDefined();
    expect(viaAlias.findById).toBeTypeOf('function');
    expect(dsGet.Alpha).toBe(viaAlias);

    // Custom setter assigning `this.Alpha` while Alpha is still lazy
    const dsSet = registry.createDataService({ db: {} as any, auth }) as Record<string, any>;
    Object.defineProperty(dsSet, 'alias', {
      enumerable: true,
      configurable: true,
      get() {
        return this.Alpha;
      },
      set(value: unknown) {
        this.Alpha = value;
      },
    });
    const mockRepo = { customAssigned: true };
    dsSet.alias = mockRepo;
    expect(dsSet.Alpha).toBe(mockRepo);
    expect(dsSet.alias).toBe(mockRepo);

    // Subsequent reassignment through the custom setter updates the already-materialized property
    const mockRepo2 = { customAssigned: 2 };
    dsSet.alias = mockRepo2;
    expect(dsSet.Alpha).toBe(mockRepo2);
    expect(dsSet.alias).toBe(mockRepo2);
  });

  it('preserves lazy repository getter on partial setter-only defineProperty and respects explicit get: undefined', () => {
    const registry = new EntityRegistry();
    registry.registerAll([makeEntity('Alpha'), makeEntity('Beta')]);
    const auth = { userId: 'u1', roles: ['user'], scopes: [], provider: 'test', tenantId: 't1' };
    const ds = registry.createDataService({ db: {} as any, auth });

    // Partial setter-only descriptor preserves the virtual lazy getter
    const writtenValues: unknown[] = [];
    Object.defineProperty(ds, 'Alpha', {
      set(value: unknown) {
        writtenValues.push(value);
      },
    });

    const alphaRepo = ds.Alpha;
    expect(alphaRepo).toBeDefined();
    expect(alphaRepo?.findById).toBeTypeOf('function');
    // Repeat reads return the same memoized repository without clobbering the custom setter
    expect(ds.Alpha).toBe(alphaRepo);

    const assignedValue = { customWrite: true } as any;
    ds.Alpha = assignedValue;
    expect(writtenValues).toEqual([assignedValue]);
    expect(ds.Alpha).toBe(alphaRepo);

    // Explicit { get: undefined, set } follows standard JS semantics and replaces the getter with undefined
    const betaWrites: unknown[] = [];
    Object.defineProperty(ds, 'Beta', {
      get: undefined,
      set(value: unknown) {
        betaWrites.push(value);
      },
    });
    expect(ds.Beta).toBeUndefined();
    ds.Beta = assignedValue;
    expect(betaWrites).toEqual([assignedValue]);
  });

  it('preserves virtual setter on partial getter-only defineProperty and respects explicit set: undefined', () => {
    const registry = new EntityRegistry();
    registry.registerAll([makeEntity('Alpha'), makeEntity('Beta')]);
    const auth = { userId: 'u1', roles: ['user'], scopes: [], provider: 'test', tenantId: 't1' };
    const ds = registry.createDataService({ db: {} as any, auth });

    const customRepo = { customGet: true } as any;
    const assignedRepo = { customAssigned: true } as any;

    // Partial getter-only descriptor preserves the virtual setter
    Object.defineProperty(ds, 'Alpha', {
      get() {
        return customRepo;
      },
    });
    expect(ds.Alpha).toBe(customRepo);
    expect(() => {
      ds.Alpha = assignedRepo;
    }).not.toThrow();
    expect(ds.Alpha).toBe(assignedRepo);

    // Explicit { get, set: undefined } follows standard JS semantics and throws TypeError on assignment
    Object.defineProperty(ds, 'Beta', {
      get() {
        return customRepo;
      },
      set: undefined,
    });
    expect(ds.Beta).toBe(customRepo);
    expect(() => {
      ds.Beta = assignedRepo;
    }).toThrow(TypeError);
    expect(ds.Beta).toBe(customRepo);
  });
});
