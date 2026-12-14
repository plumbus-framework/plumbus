import { getTableColumns } from 'drizzle-orm';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { describe, expect, it } from 'vitest';
import { defineEntity } from '../../define/defineEntity.js';
import { field } from '../../fields/index.js';
import { generateDrizzleSchema } from '../schema-generator.js';
import {
  buildIndexWhereSql,
  buildSearchVectorExpression,
  buildSearchVectorIndexName,
  collectExtensionsForStatements,
  collectRequiredExtensions,
  resolveEntityIndexName,
} from '../search-vector.js';

describe('Stage 1 index helpers & Drizzle DDL', () => {
  it('builds deterministic WHERE SQL with proper escaping', () => {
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
  });

  it('preserves legacy B-tree index naming and disambiguates extended indexes', () => {
    expect(resolveEntityIndexName('article', ['title'])).toBe('article_title_idx');
    expect(resolveEntityIndexName('article', { columns: ['title'], unique: true })).toBe(
      'article_title_idx',
    );
    expect(
      resolveEntityIndexName('article', {
        columns: ['body'],
        method: 'gin',
        opclass: 'gin_trgm_ops',
      }),
    ).toMatch(/^article_body_gin_[0-9a-f]{8}_idx$/);
    expect(
      resolveEntityIndexName('article', {
        columns: ['title'],
        unique: true,
        where: { deletedAt: null },
      }),
    ).toMatch(/^article_title_[0-9a-f]{8}_idx$/);
    expect(
      resolveEntityIndexName('article', {
        columns: ['title'],
        name: 'custom_btree_idx',
      }),
    ).toBe('custom_btree_idx');
    expect(
      resolveEntityIndexName('article', {
        columns: ['body'],
        method: 'gin',
        opclass: 'gin_trgm_ops',
        name: 'custom_trgm_idx',
      }),
    ).toMatch(/^custom_trgm_idx_[0-9a-f]{8}$/);
  });

  it('rejects unsafe SQL column identifiers in where and search vector builders', () => {
    expect(() => buildIndexWhereSql({ 'a" bad': null })).toThrow(/Invalid SQL column identifier/);
    expect(() => buildSearchVectorExpression({ config: 'simple', columns: ['a" bad'] })).toThrow(
      /Invalid SQL column identifier/,
    );
  });

  it('collects required extensions and matches only statements that need them', () => {
    const trgmEntity = defineEntity({
      name: 'Doc',
      fields: { id: field.id(), body: field.string(), meta: field.json() },
      indexes: [
        { columns: ['body'], method: 'gin', opclass: 'gin_trgm_ops' },
        { columns: ['meta'], method: 'gin', opclass: 'jsonb_path_ops' },
      ],
    });
    expect(collectRequiredExtensions([trgmEntity])).toEqual(['pg_trgm']);
    expect(
      collectExtensionsForStatements(
        [trgmEntity],
        ['CREATE INDEX "doc_body_gin_idx" ON "doc" USING gin ("body" gin_trgm_ops);'],
      ),
    ).toEqual(['pg_trgm']);
    expect(
      collectExtensionsForStatements([trgmEntity], ['ALTER TABLE "doc" ADD COLUMN "extra" text;']),
    ).toEqual([]);
  });

  it('emits valid Drizzle DDL for GIN trigram, JSONB, and partial unique indexes', async () => {
    const entity = defineEntity({
      name: 'Doc',
      fields: {
        id: field.id(),
        title: field.string({ required: true }),
        body: field.string(),
        meta: field.json(),
        deletedAt: field.timestamp({ nullable: true }),
      },
      indexes: [
        { columns: ['body'], method: 'gin', opclass: 'gin_trgm_ops', name: 'doc_body_trgm_idx' },
        { columns: ['meta'], method: 'gin', opclass: 'jsonb_path_ops', name: 'doc_meta_gin_idx' },
        {
          columns: ['title'],
          unique: true,
          where: { deletedAt: null },
          name: 'doc_title_active_idx',
        },
      ],
    });

    const table = generateDrizzleSchema(entity);
    const stmts = await generateMigration(generateDrizzleJson({}), generateDrizzleJson({ table }));
    const sqlText = stmts.join('\n');

    const [idx0, idx1, idx2] = entity.indexes ?? [];
    if (!idx0 || !idx1 || !idx2) throw new Error('expected 3 indexes');
    const bodyIdx = resolveEntityIndexName('doc', idx0);
    const metaIdx = resolveEntityIndexName('doc', idx1);
    const titleIdx = resolveEntityIndexName('doc', idx2);

    expect(sqlText).toContain(
      `CREATE INDEX "${bodyIdx}" ON "doc" USING gin ("body" gin_trgm_ops);`,
    );
    expect(sqlText).toContain(
      `CREATE INDEX "${metaIdx}" ON "doc" USING gin ("meta" jsonb_path_ops);`,
    );
    expect(sqlText).toContain(
      `CREATE UNIQUE INDEX "${titleIdx}" ON "doc" USING btree ("title") WHERE "deleted_at" IS NULL;`,
    );
  });
});

describe('Stage 2 search-vector helpers & Drizzle DDL', () => {
  it('builds canonical weighted/unweighted expressions with coalesce', () => {
    expect(
      buildSearchVectorExpression({
        config: 'english',
        columns: [{ field: 'title', weight: 'A' }, 'body'],
      }),
    ).toBe(
      `(setweight(to_tsvector('english'::regconfig, coalesce("title", '')), 'A') || to_tsvector('english'::regconfig, coalesce("body", '')))`,
    );

    expect(
      buildSearchVectorExpression({
        config: 'simple',
        columns: ['summary'],
      }),
    ).toBe(`(to_tsvector('simple'::regconfig, coalesce("summary", '')))`);
  });

  it('produces deterministic hashed index names that change on any definition edit', () => {
    const base = {
      config: 'english' as const,
      columns: [{ field: 'title', weight: 'A' as const }, 'body'],
    };
    const n1 = buildSearchVectorIndexName('article', 'content', base);
    const n2 = buildSearchVectorIndexName('article', 'content', base);
    expect(n1).toBe(n2);
    expect(n1).toMatch(/^article_content_fts_[0-9a-f]{8}$/);

    // Config change
    expect(
      buildSearchVectorIndexName('article', 'content', { ...base, config: 'simple' }),
    ).not.toBe(n1);
    // Weight change
    expect(
      buildSearchVectorIndexName('article', 'content', {
        config: 'english',
        columns: [{ field: 'title', weight: 'B' }, 'body'],
      }),
    ).not.toBe(n1);
    // Order change
    expect(
      buildSearchVectorIndexName('article', 'content', {
        config: 'english',
        columns: ['body', { field: 'title', weight: 'A' }],
      }),
    ).not.toBe(n1);
    // Column set change
    expect(
      buildSearchVectorIndexName('article', 'content', {
        config: 'english',
        columns: [{ field: 'title', weight: 'A' }],
      }),
    ).not.toBe(n1);
    // indexName override produces <indexName>_fts_<hash8>
    expect(
      buildSearchVectorIndexName('very_long_table', 'content', {
        ...base,
        indexName: 'short_base',
      }),
    ).toMatch(/^short_base_fts_[0-9a-f]{8}$/);
  });

  it('adds zero synthetic columns to pgTable and diffs create/no-op/modify/remove cleanly', async () => {
    const v1 = defineEntity({
      name: 'Article',
      fields: { id: field.id(), title: field.string({ required: true }), body: field.string() },
      searchVectors: {
        content: { config: 'english', columns: [{ field: 'title', weight: 'A' }, 'body'] },
      },
    });
    const t1 = generateDrizzleSchema(v1);

    // Zero synthetic columns on table
    expect(Object.keys(getTableColumns(t1)).sort()).toEqual([
      'body',
      'createdAt',
      'id',
      'title',
      'updatedAt',
    ]);

    const vec1 = v1.searchVectors?.content;
    if (!vec1) throw new Error('expected content search vector');
    const idxName1 = buildSearchVectorIndexName('article', 'content', vec1);
    const snap0 = generateDrizzleJson({});
    const snap1 = generateDrizzleJson({ t1 });

    // Create
    const createStmts = await generateMigration(snap0, snap1);
    expect(createStmts.join('\n')).toContain(`CREATE INDEX "${idxName1}" ON "article" USING gin (`);

    // No-op
    expect(await generateMigration(snap1, generateDrizzleJson({ t1 }))).toEqual([]);

    // Modify config/weights → DROP old + CREATE new
    const v2 = defineEntity({
      name: 'Article',
      fields: { id: field.id(), title: field.string({ required: true }), body: field.string() },
      searchVectors: {
        content: { config: 'simple', columns: [{ field: 'title', weight: 'B' }, 'body'] },
      },
    });
    const t2 = generateDrizzleSchema(v2);
    const vec2 = v2.searchVectors?.content;
    if (!vec2) throw new Error('expected content search vector');
    const idxName2 = buildSearchVectorIndexName('article', 'content', vec2);
    const snap2 = generateDrizzleJson({ t2 });
    const modStmts = await generateMigration(snap1, snap2);
    expect(modStmts.join('\n')).toContain(`DROP INDEX "${idxName1}"`);
    expect(modStmts.join('\n')).toContain(`CREATE INDEX "${idxName2}" ON "article" USING gin (`);

    // Remove → DROP only
    const v3 = defineEntity({
      name: 'Article',
      fields: { id: field.id(), title: field.string({ required: true }), body: field.string() },
    });
    const t3 = generateDrizzleSchema(v3);
    const snap3 = generateDrizzleJson({ t3 });
    const rmStmts = await generateMigration(snap2, snap3);
    expect(rmStmts.join('\n')).toContain(`DROP INDEX "${idxName2}"`);
    expect(rmStmts.join('\n')).not.toContain('CREATE INDEX');
  });

  it('rejects Stage 1 index name collision with a generated Stage 2 FTS index name', () => {
    const ftsIdxName = buildSearchVectorIndexName('article', 'content', {
      config: 'english',
      columns: ['title'],
    });
    expect(() =>
      defineEntity({
        name: 'Article',
        fields: { id: field.id(), title: field.string() },
        indexes: [{ columns: ['title'], name: ftsIdxName }],
        searchVectors: { content: { config: 'english', columns: ['title'] } },
      }),
    ).toThrow(/collides with an existing index/);
  });
});
