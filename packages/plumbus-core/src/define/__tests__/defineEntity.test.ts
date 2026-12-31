import { describe, expect, it } from 'vitest';
import { field } from '../../fields/index.js';
import { buildSearchVectorIndexName } from '../../data/index.js';
import { defineEntity } from '../defineEntity.js';

describe('defineEntity', () => {
  const validConfig = () => ({
    name: 'User',
    fields: {
      id: field.id(),
      email: field.string({ required: true, unique: true, classification: 'personal' as const }),
      name: field.string({ required: true }),
      active: field.boolean({ default: true }),
    },
  });

  it('creates a valid entity definition', () => {
    const entity = defineEntity(validConfig());
    expect(entity.name).toBe('User');
    expect(Object.keys(entity.fields)).toEqual(['id', 'email', 'name', 'active']);
  });

  it('freezes the returned definition', () => {
    const entity = defineEntity(validConfig());
    expect(Object.isFrozen(entity)).toBe(true);
  });

  it('accepts optional fields', () => {
    const entity = defineEntity({
      ...validConfig(),
      description: 'Application user',
      domain: 'identity',
      tags: ['core'],
      owner: 'team-auth',
      indexes: [['email'], ['name', 'active']],
      retention: { duration: '365d' },
      tenantScoped: true,
    });
    expect(entity.indexes).toEqual([['email'], ['name', 'active']]);
    expect(entity.tenantScoped).toBe(true);
  });

  it('throws if name is missing', () => {
    expect(() => defineEntity({ ...validConfig(), name: '' })).toThrow('name is required');
  });

  it('throws if fields is empty', () => {
    expect(() => defineEntity({ ...validConfig(), fields: {} })).toThrow(
      'at least one field is required',
    );
  });

  it('throws if index references unknown field', () => {
    expect(() =>
      defineEntity({
        ...validConfig(),
        indexes: [['nonexistent']],
      }),
    ).toThrow('index references unknown field "nonexistent"');
  });

  it('accepts object index form and validates its columns', () => {
    const entity = defineEntity({
      ...validConfig(),
      indexes: [{ columns: ['name'], unique: true }],
    });
    expect(entity.indexes).toEqual([{ columns: ['name'], unique: true }]);

    expect(() =>
      defineEntity({
        ...validConfig(),
        indexes: [{ columns: ['nope'] }],
      }),
    ).toThrow('index references unknown field "nope"');
  });
});

describe('gin indexes (json containment)', () => {
  it('accepts one json field and refuses any other shape', () => {
    const fields = { id: field.id(), tags: field.json(), title: field.string() };
    expect(() =>
      defineEntity({ name: 'Tagged', fields, indexes: [{ columns: ['tags'], using: 'gin' }] }),
    ).not.toThrow();
    for (const index of [
      { columns: ['title'], using: 'gin' as const },
      { columns: ['tags', 'title'], using: 'gin' as const },
      { columns: ['tags'], using: 'gin' as const, unique: true },
      { columns: ['tags'], using: 'spgist' as never },
    ]) {
      expect(() => defineEntity({ name: 'Tagged', fields, indexes: [index] })).toThrow(/index/);
    }
  });
});

describe('indexes beyond fields: framework columns, order, expressions, partial, operator classes', () => {
  const fields = { id: field.id(), displayName: field.string(), state: field.string() };

  it('accepts framework columns, sort options, expressions with a name, a predicate and an opclass', () => {
    expect(() =>
      defineEntity({
        name: 'Account',
        tenantScoped: true,
        fields,
        indexes: [
          {
            columns: ['tenantId', 'createdAt', 'id'],
            columnOptions: { createdAt: { order: 'desc', nulls: 'last' } },
          },
          { columns: [], expressions: ['lower(display_name)'], name: 'account_lower_name_idx' },
          { columns: ['state'], where: "state = 'open'" },
          {
            columns: ['displayName'],
            columnOptions: { displayName: { opclass: 'gin_trgm_ops' } },
            using: 'gin',
          },
          { columns: ['updatedAt'], using: 'brin' },
        ],
      }),
    ).not.toThrow();
  });

  it('refuses unknown columns, tenantId on an untenanted entity, unnamed expressions and second statements', () => {
    for (const index of [
      { columns: ['tenantId'] },
      { columns: ['nope'] },
      { columns: ['state'], columnOptions: { email: { order: 'desc' } } },
      { columns: [], expressions: ['lower(display_name)'] },
      { columns: [], using: 'btree' },
      { columns: ['state'], where: "state = 'x'; DROP TABLE account" },
      { columns: [], expressions: [''], name: 'x_idx' },
      { columns: ['state'], columnOptions: { state: { order: 'sideways' as never } } },
      { columns: ['state'], columnOptions: { state: { opclass: 'x; drop' } } },
      { columns: ['state'], name: 'Bad-Name' },
    ]) {
      expect(() => defineEntity({ name: 'Account', fields, indexes: [index as never] })).toThrow(
        /index/,
      );
    }
  });
});

describe('indexes in the core 0.8 form', () => {
  const richConfig = () => ({
    name: 'Article',
    tenantScoped: true,
    fields: {
      id: field.id(),
      title: field.string({ required: true }),
      body: field.string(),
      status: field.enum(['draft', 'published'], { default: 'draft' }),
      metadata: field.json(),
      secret: field.string({ encrypted: true }),
      deletedAt: field.timestamp({ nullable: true }),
      views: field.number({ default: 0 }),
      featured: field.boolean({ default: false }),
    },
  });

  it('accepts GIN trigram, JSONB, B-tree pattern, per-column opclass, and structured partial indexes', () => {
    const entity = defineEntity({
      ...richConfig(),
      indexes: [
        { columns: ['body'], method: 'gin', opclass: 'gin_trgm_ops' },
        { columns: [{ column: 'metadata', opclass: 'jsonb_path_ops' }], method: 'gin' },
        { columns: ['title'], opclass: 'text_pattern_ops' },
        { columns: ['title'], unique: true, where: { deletedAt: null, status: 'published' } },
        { columns: ['views'], where: { featured: true, deletedAt: { isNotNull: true } } },
        { columns: ['status'], method: 'hash', name: 'article_status_hash_custom' },
      ],
    });
    expect(entity.indexes).toHaveLength(6);
    expect(Object.isFrozen(entity.indexes)).toBe(true);
  });

  it('rejects unique on non-btree index methods', () => {
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['body'], method: 'gin', opclass: 'gin_trgm_ops', unique: true }],
      }),
    ).toThrow(/unique indexes are only supported with method "btree"/);
  });

  it('rejects incompatible method + opclass combinations', () => {
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['body'], method: 'btree', opclass: 'gin_trgm_ops' }],
      }),
    ).toThrow(/requires method "gin"/);

    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['title'], method: 'gin', opclass: 'text_pattern_ops' }],
      }),
    ).toThrow(/requires method "btree"/);
  });

  it('rejects incompatible field types for opclasses', () => {
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['views'], method: 'gin', opclass: 'gin_trgm_ops' }],
      }),
    ).toThrow(/cannot be used on field "views" of type "number"/);

    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['title'], method: 'gin', opclass: 'jsonb_path_ops' }],
      }),
    ).toThrow(/cannot be used on field "title" of type "string"/);
  });

  it('rejects encrypted fields on trigram or pattern opclass indexes', () => {
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['secret'], method: 'gin', opclass: 'gin_trgm_ops' }],
      }),
    ).toThrow(/cannot index encrypted field "secret"/);

    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['secret'], opclass: 'text_pattern_ops' }],
      }),
    ).toThrow(/cannot index encrypted field "secret"/);
  });

  it('validates structured where predicate keys and value types', () => {
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['title'], where: {} }],
      }),
    ).toThrow(/at least one field/);

    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['title'], where: { unknownCol: null } }],
      }),
    ).toThrow(/unknown field "unknownCol"/);

    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['title'], where: { featured: 'yes' } }],
      }),
    ).toThrow(/incompatible type/);
  });

  it('rejects duplicate index names and extended index names > 63 bytes', () => {
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [
          { columns: ['title'], name: 'same_name' },
          { columns: ['body'], name: 'same_name' },
        ],
      }),
    ).toThrow(/duplicate index name "same_name"/);

    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['title'], name: 'a'.repeat(64) }],
      }),
    ).toThrow(/63-byte limit/);
  });

  it('validates method against column types and column count', () => {
    // Plain GIN on json is valid (default jsonb_ops)
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['metadata'], method: 'gin' }],
      }),
    ).not.toThrow();

    // GIN without opclass on string/number is rejected
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['body'], method: 'gin' }],
      }),
    ).toThrow(/requires an explicit opclass/);

    // GiST without opclass is rejected
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['views'], method: 'gist' }],
      }),
    ).toThrow(/requires an explicit opclass/);

    // Multi-column hash is rejected
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['title', 'status'], method: 'hash' }],
      }),
    ).toThrow(/hash indexes support at most one column/);
  });

  it('rejects invalid enum values in where predicates and prototype keys as unknown fields', () => {
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['title'], where: { status: 'nonexistent' } }],
      }),
    ).toThrow(/not a valid enum value/);

    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['constructor'], method: 'gin', opclass: 'gin_trgm_ops' }],
      }),
    ).toThrow(/unknown field "constructor"/);
  });

  it('accepts the plain shapes core 0.8 accepts (empty, repeated, tenantId)', () => {
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [[], { columns: [] }, ['title'], ['title'], ['tenantId']],
      }),
    ).not.toThrow();
  });

  it('refuses to combine the two forms', () => {
    for (const index of [
      { columns: ['metadata'], method: 'gin', using: 'gin' },
      {
        columns: ['title'],
        where: { deletedAt: null },
        columnOptions: { title: { order: 'desc' } },
      },
      { columns: [{ column: 'title' }], expressions: ['lower(title)'], name: 'x_idx' },
      { columns: ['title'], opclass: 'text_pattern_ops', where: 'deleted_at IS NULL' },
    ]) {
      expect(() => defineEntity({ ...richConfig(), indexes: [index as never] })).toThrow(
        /cannot combine .* write it one way/,
      );
    }
  });

  it('refuses options core 0.8 does not know', () => {
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['title'], method: 'btree', order: 'desc' } as never],
      }),
    ).toThrow(/invalid index definition/);
    expect(() =>
      defineEntity({ ...richConfig(), indexes: [{ columns: ['title'], where: null as never }] }),
    ).toThrow(/invalid index definition/);
  });

  it('compares an exact decimal field with a string that fits it', () => {
    const price = field.decimal({ precision: 10, scale: 2 });
    const define = (value: string | number) =>
      defineEntity({
        name: 'Item',
        fields: { id: field.id(), price },
        indexes: [{ columns: ['id'], where: { price: value } }],
      });
    expect(() => define('1.50')).not.toThrow();
    expect(() => define('1.555')).toThrow(/incompatible type/);
  });

  it('refuses a search vector that takes the name of an index', () => {
    const columns = ['title'];
    const vector = { config: 'simple' as const, columns, indexName: 'article' };
    const name = buildSearchVectorIndexName('article', 'content', vector);
    expect(() =>
      defineEntity({
        ...richConfig(),
        indexes: [{ columns: ['views'], name }],
        searchVectors: { content: vector },
      }),
    ).toThrow(/collides with an existing index/);
  });
});

describe('searchVectors', () => {
  const ftsConfig = () => ({
    name: 'Article',
    tenantScoped: true,
    fields: {
      id: field.id(),
      title: field.string({ required: true }),
      body: field.string(),
      category: field.enum(['news', 'guide']),
      views: field.number(),
      metadata: field.json(),
      secret: field.string({ encrypted: true }),
    },
  });

  it('accepts valid searchVectors and freezes them', () => {
    const entity = defineEntity({
      ...ftsConfig(),
      searchVectors: {
        content: {
          config: 'english',
          columns: [{ field: 'title', weight: 'A' }, 'body', { field: 'category', weight: 'C' }],
        },
      },
    });
    expect(entity.searchVectors?.content?.config).toBe('english');
    expect(Object.isFrozen(entity.searchVectors)).toBe(true);
    expect(Object.isFrozen(entity.searchVectors?.content)).toBe(true);
  });

  it('rejects bad vector names and field/system name collisions', () => {
    expect(() =>
      defineEntity({
        ...ftsConfig(),
        searchVectors: { Bad_Name: { config: 'simple', columns: ['title'] } },
      }),
    ).toThrow(/must match/);

    expect(() =>
      defineEntity({
        ...ftsConfig(),
        searchVectors: { title: { config: 'simple', columns: ['title'] } },
      }),
    ).toThrow(/collides with a field or system column/);

    expect(() =>
      defineEntity({
        ...ftsConfig(),
        searchVectors: { deletedAt: { config: 'simple', columns: ['title'] } },
      }),
    ).toThrow(/collides with a field or system column/);
  });

  it('rejects unknown config, empty or >8 columns, duplicates, non-string/enum, and encrypted fields', () => {
    expect(() =>
      defineEntity({
        ...ftsConfig(),
        searchVectors: { content: { config: 'klingon' as any, columns: ['title'] } },
      }),
    ).toThrow(/invalid search vector/);

    expect(() =>
      defineEntity({
        ...ftsConfig(),
        searchVectors: { content: { config: 'simple', columns: [] } },
      }),
    ).toThrow(/invalid search vector/);

    expect(() =>
      defineEntity({
        ...ftsConfig(),
        fields: {
          id: field.id(),
          c1: field.string(),
          c2: field.string(),
          c3: field.string(),
          c4: field.string(),
          c5: field.string(),
          c6: field.string(),
          c7: field.string(),
          c8: field.string(),
          c9: field.string(),
        },
        searchVectors: {
          content: {
            config: 'simple',
            columns: ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8', 'c9'],
          },
        },
      }),
    ).toThrow(/invalid search vector/);

    expect(() =>
      defineEntity({
        ...ftsConfig(),
        searchVectors: { content: { config: 'simple', columns: ['title', 'title'] } },
      }),
    ).toThrow(/more than once/);

    expect(() =>
      defineEntity({
        ...ftsConfig(),
        searchVectors: { content: { config: 'simple', columns: ['unknown'] } },
      }),
    ).toThrow(/unknown field "unknown"/);

    expect(() =>
      defineEntity({
        ...ftsConfig(),
        searchVectors: { content: { config: 'simple', columns: ['views'] } },
      }),
    ).toThrow(/must be string or enum/);

    expect(() =>
      defineEntity({
        ...ftsConfig(),
        searchVectors: { content: { config: 'simple', columns: ['metadata'] } },
      }),
    ).toThrow(/must be string or enum/);

    expect(() =>
      defineEntity({
        ...ftsConfig(),
        searchVectors: { content: { config: 'simple', columns: ['secret'] } },
      }),
    ).toThrow(/cannot index encrypted field "secret"/);
  });

  it('rejects over-long FTS index names unless indexName override is given, and rejects prototype keys', () => {
    expect(() =>
      defineEntity({
        ...ftsConfig(),
        name: 'VeryLongOrganizationEnterpriseDocumentRevisionHistoryRecord',
        searchVectors: { fullTextSearchContent: { config: 'simple', columns: ['title'] } },
      }),
    ).toThrow(/63-byte limit/);

    const overridden = defineEntity({
      ...ftsConfig(),
      name: 'VeryLongOrganizationEnterpriseDocumentRevisionHistoryRecord',
      searchVectors: {
        fullTextSearchContent: {
          config: 'simple',
          columns: ['title'],
          indexName: 'org_doc_rev_content',
        },
      },
    });
    expect(overridden.searchVectors?.fullTextSearchContent?.indexName).toBe('org_doc_rev_content');

    expect(() =>
      defineEntity({
        ...ftsConfig(),
        searchVectors: { content: { config: 'simple', columns: ['constructor'] } },
      }),
    ).toThrow(/unknown field "constructor"/);
  });
});
