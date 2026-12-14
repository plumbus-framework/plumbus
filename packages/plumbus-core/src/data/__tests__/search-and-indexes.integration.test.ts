import { generateDrizzleJson, generateMigration, pushSchema } from 'drizzle-kit/api';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { defineEntity } from '../../define/defineEntity.js';
import { field } from '../../fields/index.js';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import {
  buildSearchVectorIndexName,
  collectExtensionsForStatements,
  createRepository,
  generateDrizzleSchema,
  resolveEntityIndexName,
} from '../index.js';

const articleEntity = defineEntity({
  name: 'SearchArticle',
  tenantScoped: true,
  fields: {
    id: field.id(),
    slug: field.string({ required: true }),
    title: field.string({ required: true }),
    body: field.string({ nullable: true }),
    secret: field.string({ nullable: true, encrypted: true }),
    rank: field.number({ default: 0 }),
    views: field.number({ default: 0 }),
    meta: field.json({ nullable: true }),
    deletedAt: field.timestamp({ nullable: true }),
  },
  indexes: [
    {
      columns: ['body'],
      method: 'gin',
      opclass: 'gin_trgm_ops',
      name: 'search_article_body_trgm_idx',
    },
    {
      columns: ['meta'],
      method: 'gin',
      opclass: 'jsonb_path_ops',
      name: 'search_article_meta_gin_idx',
    },
    {
      columns: ['slug'],
      unique: true,
      where: { deletedAt: null },
      name: 'search_article_slug_active_idx',
    },
  ],
  searchVectors: {
    content: {
      config: 'english',
      columns: [{ field: 'title', weight: 'A' }, 'body'],
    },
  },
});

const articleTable = generateDrizzleSchema(articleEntity);

interface ArticleRow {
  id: string;
  slug: string;
  title: string;
  body: string | null;
  secret?: string | null;
  rank: number;
  views: number;
  meta: Record<string, unknown> | null;
  deletedAt: Date | null;
  tenantId: string;
  createdAt: Date;
  updatedAt: Date;
}

const tenantOneAuth = {
  userId: 'u1',
  tenantId: 'tenant-1',
  roles: ['user'],
  scopes: [],
  provider: 'test',
};
const tenantTwoAuth = {
  userId: 'u2',
  tenantId: 'tenant-2',
  roles: ['user'],
  scopes: [],
  provider: 'test',
};

let pg: Awaited<ReturnType<typeof startPostgres>>;
let db: ReturnType<typeof drizzle>;
let repo: ReturnType<typeof createRepository<ArticleRow>>;
let otherTenantRepo: ReturnType<typeof createRepository<ArticleRow>>;
const executedSql: string[] = [];

beforeAll(async () => {
  pg = await startPostgres();

  const stmts = await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson({ articleTable }),
  );
  const exts = collectExtensionsForStatements([articleEntity], stmts);
  expect(exts).toEqual(['pg_trgm']);
  for (const ext of exts) {
    await pg.sql.unsafe(`CREATE EXTENSION IF NOT EXISTS "${ext}"`);
  }
  for (const stmt of stmts) {
    await pg.sql.unsafe(stmt);
  }

  db = drizzle(pg.sql, {
    logger: {
      logQuery: (q) => {
        executedSql.push(q);
      },
    },
  });
}, 30000);

afterAll(async () => {
  await pg?.close();
});

const encryptionKey = Buffer.alloc(32, 9);

beforeEach(async () => {
  await pg.sql`TRUNCATE search_article`;
  repo = createRepository<ArticleRow>({
    entity: articleEntity,
    table: articleTable,
    db,
    auth: tenantOneAuth,
    softDelete: true,
    encryptionKey,
  });
  otherTenantRepo = createRepository<ArticleRow>({
    entity: articleEntity,
    table: articleTable,
    db,
    auth: tenantTwoAuth,
    softDelete: true,
    encryptionKey,
  });
  executedSql.length = 0;
});

describe('Stage 1 & Stage 2 PostgreSQL integration', () => {
  it('enforces partial unique index only on non-deleted rows', async () => {
    const first = await repo.create({
      slug: 'hello-world',
      title: 'First',
      body: 'active row',
      rank: 1,
      views: 1,
      meta: null,
      deletedAt: null,
    });

    // Duplicate active slug fails unique partial index
    await expect(
      repo.create({
        slug: 'hello-world',
        title: 'Duplicate',
        body: 'should fail',
        rank: 2,
        views: 1,
        meta: null,
        deletedAt: null,
      }),
    ).rejects.toThrow();

    // Soft-delete first row, then creating a new active row with the same slug succeeds
    await repo.delete(first.id);
    const replacement = await repo.create({
      slug: 'hello-world',
      title: 'Replacement',
      body: 'new active row',
      rank: 3,
      views: 1,
      meta: null,
      deletedAt: null,
    });
    expect(replacement.slug).toBe('hello-world');
  });

  it('uses GIN trigram index for ILIKE search and GIN FTS index for textSearch in EXPLAIN', async () => {
    const bulk = Array.from({ length: 120 }, (_, i) => ({
      slug: `doc-${i}`,
      title: i === 42 ? 'Postgres Trigram Indexing' : `Filler Document ${i}`,
      body:
        i === 42
          ? 'PostgreSQL full text search and trigram acceleration work seamlessly.'
          : `Routine boilerplate text number ${i} without special keywords.`,
      rank: i,
      views: i,
      meta: { tag: i % 2 === 0 ? 'even' : 'odd' },
      deletedAt: null,
    }));
    await repo.createMany(bulk);
    await pg.sql`ANALYZE search_article`;

    // Force index scan preference (small table would otherwise choose seq scan)
    await pg.sql`SET enable_seqscan = off`;
    try {
      const contentVec = articleEntity.searchVectors?.content;
      if (!contentVec) throw new Error('expected content search vector');
      const ftsIdxName = buildSearchVectorIndexName('search_article', 'content', contentVec);
      const ftsPlan = (await pg.sql.unsafe(
        `EXPLAIN SELECT id FROM search_article WHERE tenant_id = 'tenant-1' AND (setweight(to_tsvector('english'::regconfig, coalesce("title", '')), 'A') || to_tsvector('english'::regconfig, coalesce("body", ''))) @@ websearch_to_tsquery('english'::regconfig, 'acceleration')`,
      )) as Array<{ 'QUERY PLAN': string }>;
      expect(ftsPlan.map((r) => r['QUERY PLAN']).join('\n')).toContain(ftsIdxName);

      const trgmIndexEntry = articleEntity.indexes?.[0];
      if (!trgmIndexEntry) throw new Error('expected trigram index');
      const trgmIdxName = resolveEntityIndexName('search_article', trgmIndexEntry);
      const trgmPlan = (await pg.sql.unsafe(
        `EXPLAIN SELECT id FROM search_article WHERE body ILIKE '%acceleration%'`,
      )) as Array<{ 'QUERY PLAN': string }>;
      expect(trgmPlan.map((r) => r['QUERY PLAN']).join('\n')).toContain(trgmIdxName);
    } finally {
      await pg.sql`SET enable_seqscan = on`;
    }
  });

  it('supports english stemming, stop words, cross-column phrases, weight ranking, and entity rank column', async () => {
    const aWeighted = await repo.create({
      slug: 'a-weighted',
      title: 'Database Migration',
      body: 'Short guide for engineers.',
      rank: 100,
      views: 10,
      meta: null,
      deletedAt: null,
    });
    const dWeighted = await repo.create({
      slug: 'd-weighted',
      title: 'Weekly Notes',
      body: 'We ran a database migration yesterday.',
      rank: 1,
      views: 50,
      meta: null,
      deletedAt: null,
    });
    const stemDoc = await repo.create({
      slug: 'stem-doc',
      title: 'Quick Brown',
      body: 'Fox was running quickly across the meadow.',
      rank: 50,
      views: 20,
      meta: null,
      deletedAt: null,
    });
    // Soft-deleted and other-tenant rows must never appear
    await repo.create({
      slug: 'deleted-doc',
      title: 'Database Migration Deleted',
      body: 'Should stay hidden.',
      rank: 0,
      views: 999,
      meta: null,
      deletedAt: new Date(),
    });
    await otherTenantRepo.create({
      slug: 'other-tenant',
      title: 'Database Migration Other',
      body: 'Tenant two secret.',
      rank: 0,
      views: 999,
      meta: null,
      deletedAt: null,
    });

    // Weight ranking: A-weighted title match outranks D-weighted body match
    const ranked = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: 'database' } },
    );
    expect(ranked.map((r) => r.id)).toEqual([aWeighted.id, dWeighted.id]);

    // Zero synthetic column leakage
    const firstRanked = ranked[0];
    if (!firstRanked) throw new Error('expected ranked row');
    expect(Object.keys(firstRanked).sort()).toEqual([
      'body',
      'createdAt',
      'deletedAt',
      'id',
      'meta',
      'rank',
      'secret',
      'slug',
      'tenantId',
      'title',
      'updatedAt',
      'views',
    ]);

    // Explicit orderBy: 'rank' sorts by entity's own `rank` column and omits ts_rank
    executedSql.length = 0;
    const byRankCol = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: 'database' }, orderBy: 'rank', orderDir: 'asc' },
    );
    expect(byRankCol.map((r) => r.id)).toEqual([dWeighted.id, aWeighted.id]);
    expect(executedSql[0]).not.toContain('ts_rank');

    // English stemming: "run" matches "running"
    const stemmed = await repo.findMany({}, { textSearch: { vector: 'content', query: 'run' } });
    expect(stemmed.map((r) => r.id)).toEqual([stemDoc.id]);

    // Stop-words-only query matches nothing
    const stopOnly = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: 'the and of' } },
    );
    expect(stopOnly).toEqual([]);

    // Cross-column phrase match ("brown fox" spans title -> body)
    const crossCol = await repo.findMany(
      {},
      { textSearch: { vector: 'content', query: 'brown fox', mode: 'phrase' } },
    );
    expect(crossCol.map((r) => r.id)).toEqual([stemDoc.id]);

    // count, aggregate, and findManyFields honor textSearch + tenant + soft-delete
    const filter = { textSearch: { vector: 'content', query: 'database' } };
    expect(await repo.count({}, filter)).toBe(2);
    expect(await repo.aggregate({}, { ...filter, sum: 'views', count: true })).toEqual([
      { sum_views: 60, count: 2 },
    ]);
    const projected = await repo.findManyFields?.({}, ['id', 'slug'], filter);
    expect(projected?.map((r) => r.slug)).toEqual(['a-weighted', 'd-weighted']);
  });

  it('pushSchema is idempotent and swaps hashed FTS index when searchVectors definition changes', async () => {
    const wrappedDb = {
      execute: async (query: any) => {
        const rows = await db.execute(query);
        return { rows };
      },
    };

    const push1 = await pushSchema(
      { articleTable },
      wrappedDb as any,
      ['public'],
      ['search_article'],
    );
    expect(push1.statementsToExecute).toEqual([]);

    // Change searchVectors config -> hash changes -> pushSchema drops old index and creates new one
    const updatedEntity = defineEntity({
      name: 'SearchArticle',
      tenantScoped: true,
      fields: articleEntity.fields,
      indexes: articleEntity.indexes,
      searchVectors: {
        content: {
          config: 'simple',
          columns: [{ field: 'title', weight: 'B' }, 'body'],
        },
      },
    });
    const updatedTable = generateDrizzleSchema(updatedEntity);
    const oldVec = articleEntity.searchVectors?.content;
    const newVec = updatedEntity.searchVectors?.content;
    if (!oldVec || !newVec) throw new Error('expected search vectors');
    const oldIdx = buildSearchVectorIndexName('search_article', 'content', oldVec);
    const newIdx = buildSearchVectorIndexName('search_article', 'content', newVec);
    expect(newIdx).not.toBe(oldIdx);

    const push2 = await pushSchema(
      { updatedTable },
      wrappedDb as any,
      ['public'],
      ['search_article'],
    );
    const swapSql = push2.statementsToExecute.join('\n');
    expect(swapSql).toContain(`DROP INDEX`);
    expect(swapSql).toContain(oldIdx);
    expect(swapSql).toContain(`CREATE INDEX`);
    expect(swapSql).toContain(newIdx);
    await push2.apply();

    // Subsequent push is a clean no-op
    const push3 = await pushSchema(
      { updatedTable },
      wrappedDb as any,
      ['public'],
      ['search_article'],
    );
    expect(push3.statementsToExecute).toEqual([]);

    // Restore original index so test isolation holds if more tests follow
    const pushRestore = await pushSchema(
      { articleTable },
      wrappedDb as any,
      ['public'],
      ['search_article'],
    );
    await pushRestore.apply();
  });

  it('pushSchema detects opclass and where-predicate edits on named Stage 1 indexes', async () => {
    const wrappedDb = {
      execute: async (query: any) => {
        const rows = await db.execute(query);
        return { rows };
      },
    };

    const editedEntity = defineEntity({
      name: 'SearchArticle',
      tenantScoped: true,
      fields: articleEntity.fields,
      indexes: [
        {
          columns: ['body'],
          method: 'gin',
          opclass: 'gin_trgm_ops',
          name: 'search_article_body_trgm_idx',
        },
        {
          columns: ['meta'],
          method: 'gin',
          opclass: 'jsonb_ops', // changed from jsonb_path_ops on the SAME explicit name
          name: 'search_article_meta_gin_idx',
        },
        {
          columns: ['slug'],
          unique: true,
          where: { deletedAt: null, rank: 0 }, // changed where predicate on the SAME explicit name
          name: 'search_article_slug_active_idx',
        },
      ],
      searchVectors: articleEntity.searchVectors,
    });
    const editedTable = generateDrizzleSchema(editedEntity);

    const pushEdit = await pushSchema(
      { editedTable },
      wrappedDb as any,
      ['public'],
      ['search_article'],
    );
    const editSql = pushEdit.statementsToExecute.join('\n');
    expect(editSql).toContain('jsonb_ops');
    expect(editSql).toContain('"rank" = 0');
    await pushEdit.apply();

    // Subsequent push is a clean no-op
    const pushNoop = await pushSchema(
      { editedTable },
      wrappedDb as any,
      ['public'],
      ['search_article'],
    );
    expect(pushNoop.statementsToExecute).toEqual([]);

    // Restore original schema
    const pushRestore = await pushSchema(
      { articleTable },
      wrappedDb as any,
      ['public'],
      ['search_article'],
    );
    await pushRestore.apply();
  });
});
