import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { getTableColumns } from 'drizzle-orm';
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
  evaluateInMemoryTextSearch,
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

describe('evaluateInMemoryTextSearch (cached tokenization & parity)', () => {
  const vectorDef = {
    config: 'english' as const,
    columns: [
      { field: 'title', weight: 'A' as const },
      { field: 'summary', weight: 'B' as const },
      { field: 'body', weight: 'D' as const },
    ],
  };

  it('immediately invalidates cached tokens when a row is mutated in place', () => {
    const row: Record<string, unknown> = {
      id: 'row-1',
      title: 'Quarterly billing report',
      summary: 'Enterprise settlements',
      body: 'No refunds recorded',
    };
    const rows = [row];

    // Prime cache
    expect(evaluateInMemoryTextSearch(rows, vectorDef, 'billing', 'websearch')).toHaveLength(1);
    expect(evaluateInMemoryTextSearch(rows, vectorDef, 'refunds', 'websearch')).toHaveLength(1);

    // Mutate title and body in place on the exact same object reference
    row.title = 'Annual audit summary';
    row.body = null;

    expect(evaluateInMemoryTextSearch(rows, vectorDef, 'billing', 'websearch')).toHaveLength(0);
    expect(evaluateInMemoryTextSearch(rows, vectorDef, 'refunds', 'websearch')).toHaveLength(0);
    const auditHits = evaluateInMemoryTextSearch(rows, vectorDef, 'audit', 'websearch');
    expect(auditHits).toHaveLength(1);
    expect(auditHits[0]?.score).toBeCloseTo(1.0);
  });

  it('does not serve stale tokens when a field holds a mutated non-primitive object', () => {
    const box = {
      text: 'alpha',
      toString() {
        return this.text;
      },
    };
    const rows = [{ id: 'obj-1', title: box, summary: null, body: undefined }];

    expect(evaluateInMemoryTextSearch(rows, vectorDef, 'alpha', 'websearch')).toHaveLength(1);
    box.text = 'omega';
    expect(evaluateInMemoryTextSearch(rows, vectorDef, 'alpha', 'websearch')).toHaveLength(0);
    expect(evaluateInMemoryTextSearch(rows, vectorDef, 'omega', 'websearch')).toHaveLength(1);
  });

  it('handles non-string, null, undefined, and boolean field values cleanly', () => {
    const rows = [
      { id: 'n1', title: 2026, summary: true, body: null },
      { id: 'n2', title: undefined, summary: null, body: 'order 9981 confirmed' },
    ];

    const yearHits = evaluateInMemoryTextSearch(rows, vectorDef, '2026 true', 'plain');
    expect(yearHits.map((m) => m.row.id)).toEqual(['n1']);
    expect(yearHits[0]?.score).toBeCloseTo(1.4);

    const numHits = evaluateInMemoryTextSearch(rows, vectorDef, '"order 9981"', 'websearch');
    expect(numHits.map((m) => m.row.id)).toEqual(['n2']);
    expect(numHits[0]?.score).toBeCloseTo(0.2);
  });

  it('maintains separate cached token views across multiple search vectors on the same rows', () => {
    const titleOnly = {
      config: 'simple' as const,
      columns: [{ field: 'title', weight: 'A' as const }],
    };
    const bodyWeightedA = {
      config: 'simple' as const,
      columns: [{ field: 'body', weight: 'A' as const }],
    };
    const rows = [{ id: 'm1', title: 'postgres', body: 'drizzle' }];

    expect(evaluateInMemoryTextSearch(rows, titleOnly, 'postgres', 'websearch')).toHaveLength(1);
    expect(evaluateInMemoryTextSearch(rows, titleOnly, 'drizzle', 'websearch')).toHaveLength(0);
    expect(evaluateInMemoryTextSearch(rows, bodyWeightedA, 'drizzle', 'websearch')).toHaveLength(1);
    expect(evaluateInMemoryTextSearch(rows, bodyWeightedA, 'postgres', 'websearch')).toHaveLength(
      0,
    );
    // Re-query first vector to confirm no cache thrash or overwrite
    const again = evaluateInMemoryTextSearch(rows, titleOnly, 'postgres', 'websearch');
    expect(again).toHaveLength(1);
    expect(again[0]?.score).toBeCloseTo(1.0);
  });

  it('preserves phrase, negation, OR, and multi-field weighting parity across 2,000 rows', () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      id: `r-${i}`,
      title:
        i % 4 === 0
          ? `Financial report ${i} for enterprise billing`
          : `Operational update ${i} for region ${i % 10}`,
      summary: i % 2 === 0 ? 'Billing reconciliation and invoice settlement' : 'General notes',
      body:
        i % 10 === 0
          ? 'Contains refund notice and financial report archive.'
          : 'Routine financial report processing for customers.',
    }));

    // Run twice to exercise both cold-build and warm-cache paths and assert exact parity
    const cold = evaluateInMemoryTextSearch(
      rows,
      vectorDef,
      '"financial report" billing -refund',
      'websearch',
    );
    const warm = evaluateInMemoryTextSearch(
      rows,
      vectorDef,
      '"financial report" billing -refund',
      'websearch',
    );

    expect(warm).toEqual(cold);
    // Rows with i % 2 === 0 (has billing in summary/title) AND i % 10 !== 0 (no refund) = 800 rows
    expect(warm).toHaveLength(800);

    // i = 4 has "financial", "report", "billing" all in A-weighted title -> score = 3.0
    const row4 = warm.find((m) => m.row.id === 'r-4');
    expect(row4?.score).toBeCloseTo(3.0);

    // i = 2 has "financial report" in D-weighted body (0.1 + 0.1) and "billing" in B-weighted summary (0.4) -> 0.6
    const row2 = warm.find((m) => m.row.id === 'r-2');
    expect(row2?.score).toBeCloseTo(0.6);

    // Phrase negation excludes exact phrase while keeping rows with separated terms
    const negPhrase = evaluateInMemoryTextSearch(
      rows,
      vectorDef,
      'billing -"financial report"',
      'websearch',
    );
    expect(negPhrase).toHaveLength(0);
  });

  it('produces permutation-invariant floating-point scores across mixed weights, reads changed accessors once, and bounds extra vector cache', () => {
    const row = {
      id: 'perm-1',
      title: 'alpha',
      summary: 'beta',
      body: 'gamma delta',
    };
    // Mixed weights A (1.0), B (0.4), D (0.1) + D (0.1) where IEEE-754 addition order differs
    // without canonical sorting (0.1 + 0.1 + 0.4 + 1.0 vs 1.0 + 0.4 + 0.1 + 0.1)
    const q1 = evaluateInMemoryTextSearch([row], vectorDef, 'alpha beta gamma delta', 'websearch');
    const q2 = evaluateInMemoryTextSearch([row], vectorDef, 'delta gamma beta alpha', 'websearch');
    const q3 = evaluateInMemoryTextSearch([row], vectorDef, 'beta delta alpha gamma', 'websearch');
    expect(q1[0]?.score).toBe(q2[0]?.score);
    expect(q2[0]?.score).toBe(q3[0]?.score);

    // Single-read accessor invalidation: changing an accessor-backed field reads it only once
    let getterCalls = 0;
    let currentTitle = 'first';
    const accRow: Record<string, unknown> = { body: 'stable' };
    Object.defineProperty(accRow, 'title', {
      enumerable: true,
      get() {
        getterCalls += 1;
        return currentTitle;
      },
    });
    expect(evaluateInMemoryTextSearch([accRow], vectorDef, 'first', 'websearch')).toHaveLength(1);
    expect(getterCalls).toBe(1);
    currentTitle = 'second';
    getterCalls = 0;
    expect(evaluateInMemoryTextSearch([accRow], vectorDef, 'second', 'websearch')).toHaveLength(1);
    expect(getterCalls).toBe(1);

    // Exercise >20 distinct field-name keys (>16 extra-vector cap) cleanly
    const wideRow: Record<string, string> = {};
    for (let i = 0; i < 24; i++) {
      wideRow[`f_${i}`] = `tok${i}`;
    }
    for (let i = 0; i < 24; i++) {
      const dynamicVec: SearchVectorDefinition = {
        config: 'english',
        columns: [{ field: `f_${i}`, weight: i % 2 === 0 ? 'A' : 'B' }],
        indexName: `dyn_vec_${i}`,
      };
      const matches = evaluateInMemoryTextSearch([wideRow], dynamicVec, `tok${i}`, 'websearch');
      expect(matches).toHaveLength(1);
    }
    // Re-querying an evicted early extra vector still produces accurate results
    const evictedVec: SearchVectorDefinition = {
      config: 'english',
      columns: [{ field: 'f_1', weight: 'B' }],
      indexName: 'dyn_vec_1',
    };
    const reRead = evaluateInMemoryTextSearch([wideRow], evictedVec, 'tok1', 'websearch');
    expect(reRead).toHaveLength(1);
    expect(reRead[0]?.score).toBeCloseTo(0.4);
  });
});
