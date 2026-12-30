import { generateDrizzleJson, generateMigration, pushSchema } from 'drizzle-kit/api';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineEntity } from '../../define/defineEntity.js';
import { field } from '../../fields/index.js';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import { buildSearchVectorIndexName, createRepository, generateDrizzleSchema } from '../index.js';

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
    { columns: ['meta'], using: 'gin' },
    {
      columns: ['slug'],
      unique: true,
      where: 'deleted_at IS NULL',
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

describe('full-text search on PostgreSQL', () => {
  it('is answered from the GIN index', async () => {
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
      executedSql.length = 0;
      await repo.count({}, { textSearch: { vector: 'content', query: 'acceleration' } });
      const ftsPlan = (await pg.sql.unsafe(`EXPLAIN ${executedSql[0]}`, [
        'tenant-1',
        'acceleration',
      ])) as Array<{ 'QUERY PLAN': string }>;
      expect(ftsPlan.map((r) => r['QUERY PLAN']).join('\n')).toContain(ftsIdxName);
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

  const doc = (slug: string, title: string, extra: Partial<ArticleRow> = {}) => ({
    slug,
    title,
    body: null,
    rank: 0,
    views: 0,
    meta: null,
    deletedAt: null,
    ...extra,
  });
  const search = (query: string) => ({ textSearch: { vector: 'content', query } });

  it('filters exists and findPage, in this tenant only', async () => {
    await repo.createMany([1, 2, 3].map((n) => doc(`db-${n}`, `Database part ${n}`)));
    await repo.create(doc('other', 'Gardening'));
    await otherTenantRepo.create(doc('foreign', 'Database Gardening'));

    expect(await repo.exists?.({}, search('database gardening'))).toBe(false);
    expect(await otherTenantRepo.exists?.({}, search('database gardening'))).toBe(true);

    const page = { limit: 2, orderBy: 'slug', ...search('databases') };
    const first = await repo.findPage?.({}, page);
    expect(first?.rows.map((row) => row.slug)).toEqual(['db-1', 'db-2']);
    const second = await repo.findPage?.({}, { ...page, after: first?.nextCursor ?? '' });
    expect(second?.rows.map((row) => row.slug)).toEqual(['db-3']);
    expect(second?.nextCursor).toBeNull();
  });

  it('bounds updateMany and deleteMany, which refuse a blank query', async () => {
    await repo.createMany([doc('a', 'Database A'), doc('b', 'Database B'), doc('c', 'Gardening')]);
    await otherTenantRepo.create(doc('foreign', 'Database Z'));

    const updated = await repo.updateMany?.({}, { views: 7 }, { limit: 10, ...search('database') });
    expect(updated?.count).toBe(2);
    expect(await otherTenantRepo.count({ views: 7 })).toBe(0);

    for (const query of ['', '   ']) {
      await expect(repo.deleteMany?.({}, { limit: 10, ...search(query) })).rejects.toThrow(
        /must not be blank/,
      );
      await expect(
        repo.updateMany?.({}, { views: 1 }, { limit: 10, ...search(query) }),
      ).rejects.toThrow(/must not be blank/);
    }
    expect(await repo.count()).toBe(3);

    const deleted = await repo.deleteMany?.({}, { limit: 1, ...search('database') });
    expect(deleted?.count).toBe(1);
    expect(await repo.count()).toBe(2);
    expect(await otherTenantRepo.count()).toBe(1);
  });

  it('records the search of a summarised write, without its text when a field is masked', async () => {
    const record = vi.fn(async (_event: string, _data?: Record<string, unknown>) => {});
    const audited = createRepository<ArticleRow>({
      entity: articleEntity,
      table: articleTable,
      db,
      auth: tenantOneAuth,
      audit: { record } as never,
      softDelete: true,
      encryptionKey,
    });
    await repo.create(doc('a', 'Database A', { views: 1 }));
    await audited.updateMany?.(
      {},
      { views: 2 },
      { limit: 5, audit: 'summary', ...search('database') },
    );
    expect(record.mock.calls[0]?.[1]?.filter).toMatchObject(search('database'));

    const masked = defineEntity({
      ...articleEntity,
      fields: {
        ...articleEntity.fields,
        body: field.string({ nullable: true, maskedInLogs: true }),
      },
    });
    record.mockClear();
    await createRepository<ArticleRow>({
      entity: masked,
      table: articleTable,
      db,
      auth: tenantOneAuth,
      audit: { record } as never,
      softDelete: true,
      encryptionKey,
    }).deleteMany?.({}, { limit: 5, audit: 'summary', ...search('database') });
    const text = JSON.stringify(record.mock.calls[0]?.[1]);
    expect(text).toContain('textSearch');
    expect(text).not.toContain('database');
  });
});
