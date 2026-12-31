import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { describe, expect, it } from 'vitest';
import { defineEntity } from '../../define/defineEntity.js';
import { field } from '../../fields/index.js';
import type { EntityIndexDefinition } from '../../types/entity.js';
import {
  buildIndexWhereSql,
  collectExtensionsForStatements,
  collectRequiredExtensions,
  generateDrizzleSchema,
  resolveEntityIndexName,
} from '../index.js';

const doc = (indexes: Array<string[] | EntityIndexDefinition>) =>
  defineEntity({
    name: 'Doc',
    fields: {
      id: field.id(),
      title: field.string({ required: true }),
      body: field.string(),
      meta: field.json(),
      deletedAt: field.timestamp({ nullable: true }),
    },
    indexes,
  });

async function indexDdl(indexes: Array<string[] | EntityIndexDefinition>): Promise<string[]> {
  const table = generateDrizzleSchema(doc(indexes));
  const statements = await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson({ table }),
  );
  return statements.filter((statement) => /^CREATE (UNIQUE )?INDEX/.test(statement));
}

describe('indexes in the core 0.8 form', () => {
  // Names and SQL as core 0.8.13 writes them. A change here renames, and so rebuilds, the
  // indexes of every application that moves up.
  it('keeps the names and SQL of core 0.8', async () => {
    expect(
      await indexDdl([
        { columns: ['body'], method: 'gin', opclass: 'gin_trgm_ops' },
        { columns: ['meta'], method: 'gin', opclass: 'jsonb_path_ops', name: 'doc_meta_gin_idx' },
        { columns: ['meta'], method: 'gin' },
        { columns: ['title'], unique: true, where: { deletedAt: null } },
        { columns: [{ column: 'title', opclass: 'text_pattern_ops' }, 'createdAt'] },
        { columns: ['title'], method: 'hash' },
        { columns: [{ column: 'title' }], name: 'Doc_Title' },
      ]),
    ).toEqual([
      `CREATE INDEX "doc_body_gin_b3fad3c6_idx" ON "doc" USING gin ("body" gin_trgm_ops);`,
      `CREATE INDEX "doc_meta_gin_idx_77adafd5" ON "doc" USING gin ("meta" jsonb_path_ops);`,
      `CREATE INDEX "doc_meta_gin_6de90a1f_idx" ON "doc" USING gin ("meta");`,
      `CREATE UNIQUE INDEX "doc_title_010591e8_idx" ON "doc" USING btree ("title") WHERE "deleted_at" IS NULL;`,
      `CREATE INDEX "doc_title_created_at_44219c14_idx" ON "doc" USING btree ("title" text_pattern_ops,"created_at");`,
      `CREATE INDEX "doc_title_hash_436e5c33_idx" ON "doc" USING hash ("title");`,
      `CREATE INDEX "Doc_Title" ON "doc" USING btree ("title");`,
    ]);
  });

  it('writes the predicate in a fixed order, with quotes escaped', () => {
    expect(
      buildIndexWhereSql({
        status: "user's active",
        deletedAt: null,
        archivedAt: { isNotNull: true },
        featured: true,
        priority: 3,
      }),
    ).toBe(
      `"archived_at" IS NOT NULL AND "deleted_at" IS NULL AND "featured" = true AND "priority" = 3 AND "status" = 'user''s active'`,
    );
    expect(() => buildIndexWhereSql({ 'a" bad': null })).toThrow(/Invalid SQL column identifier/);
    expect(() => buildIndexWhereSql({ rank: Number.NaN })).toThrow(/must be finite/);
  });

  it('renames an index when its method, operator class or predicate changes', () => {
    const name = (entry: EntityIndexDefinition) => resolveEntityIndexName('doc', entry);
    const base = { columns: ['meta'], method: 'gin', name: 'doc_meta_idx' } as const;
    const names = [
      name({ ...base, columns: ['meta'], opclass: 'jsonb_ops' }),
      name({ ...base, columns: ['meta'], opclass: 'jsonb_path_ops' }),
      name({ columns: ['title'], name: 'doc_meta_idx', where: { deletedAt: null } }),
      name({ columns: ['title'], name: 'doc_meta_idx', where: { deletedAt: { isNotNull: true } } }),
    ];
    expect(new Set(names).size).toBe(4);
    for (const each of names) expect(each).toMatch(/^doc_meta_idx_[0-9a-f]{8}$/);
  });
});

describe('indexes in the other form', () => {
  it('keeps their names as declared', () => {
    const { fields } = doc([]);
    const name = (entry: string[] | EntityIndexDefinition) =>
      resolveEntityIndexName('doc', entry, fields);
    expect(name(['title', 'createdAt'])).toBe('doc_title_created_at_idx');
    expect(name({ columns: ['title'], where: 'deleted_at IS NULL', name: 'doc_live' })).toBe(
      'doc_live',
    );
    expect(name({ columns: ['meta'], using: 'gin' })).toBe('doc_meta_idx_gin');
    expect(
      name({
        columns: ['body'],
        using: 'gin',
        columnOptions: { body: { opclass: 'gin_trgm_ops' } },
      }),
    ).toBe('doc_body_idx');
  });
});

describe('the extensions indexes need', () => {
  const trigram: EntityIndexDefinition[] = [
    { columns: ['body'], method: 'gin', opclass: 'gin_trgm_ops' },
    { columns: [{ column: 'body', opclass: 'gist_trgm_ops' }], method: 'gist' },
    { columns: ['body'], using: 'gin', columnOptions: { body: { opclass: 'gin_trgm_ops' } } },
    { columns: [], expressions: ['lower(body) gin_trgm_ops'], using: 'gin', name: 'doc_lower' },
  ];

  it.each(trigram)('finds pg_trgm in %j', (index) => {
    expect(collectRequiredExtensions([doc([index])])).toEqual(['pg_trgm']);
  });

  it('finds none where none is needed, and only for statements that use it', () => {
    expect(
      collectRequiredExtensions([
        doc([['title'], { columns: ['meta'], method: 'gin' }, { columns: ['meta'], using: 'gin' }]),
      ]),
    ).toEqual([]);
    const entities = [doc(trigram.slice(0, 1))];
    expect(
      collectExtensionsForStatements(entities, [
        'CREATE INDEX "i" ON "doc" USING gin ("body" gin_trgm_ops);',
      ]),
    ).toEqual(['pg_trgm']);
    expect(
      collectExtensionsForStatements(entities, ['ALTER TABLE "doc" ADD COLUMN "extra" text;']),
    ).toEqual([]);
  });
});
