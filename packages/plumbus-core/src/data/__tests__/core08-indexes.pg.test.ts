// Indexes written the way core 0.8 writes them, on a real PostgreSQL: they exist under the names
// core 0.8 gave them, the planner uses them, and a changed definition replaces the index.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateDrizzleJson, generateMigration, pushSchema } from 'drizzle-kit/api';
import { drizzle } from 'drizzle-orm/postgres-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineEntity } from '../../define/defineEntity.js';
import { field } from '../../fields/index.js';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import type { EntityIndexDefinition } from '../../types/entity.js';
import {
  applyMigrations,
  collectExtensionsForStatements,
  generateDrizzleSchema,
  resolveEntityIndexName,
} from '../index.js';

const page = (indexes: EntityIndexDefinition[]) =>
  defineEntity({
    name: 'Page',
    fields: {
      id: field.id(),
      slug: field.string({ required: true }),
      body: field.string(),
      meta: field.json(),
      rank: field.number({ default: 0 }),
      deletedAt: field.timestamp({ nullable: true }),
    },
    indexes,
  });

const trigram: EntityIndexDefinition = {
  columns: ['body'],
  method: 'gin',
  opclass: 'gin_trgm_ops',
};
const json: EntityIndexDefinition = {
  columns: ['meta'],
  method: 'gin',
  opclass: 'jsonb_path_ops',
  name: 'page_meta_idx',
};
const live: EntityIndexDefinition = {
  columns: ['slug'],
  unique: true,
  where: { deletedAt: null },
  name: 'page_slug_live_idx',
};
const entity = page([trigram, json, live]);

let pg: Awaited<ReturnType<typeof startPostgres>>;
let db: ReturnType<typeof drizzle>;

beforeAll(async () => {
  pg = await startPostgres();
  db = drizzle(pg.sql);
  const statements = await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson({ page: generateDrizzleSchema(entity) }),
  );
  for (const extension of collectExtensionsForStatements([entity], statements)) {
    await pg.sql.unsafe(`CREATE EXTENSION IF NOT EXISTS "${extension}"`);
  }
  for (const statement of statements) await pg.sql.unsafe(statement);
}, 30_000);

afterAll(async () => {
  await pg?.close();
});

const push = (definition: typeof entity) =>
  pushSchema(
    { page: generateDrizzleSchema(definition) },
    { execute: async (query: any) => ({ rows: await db.execute(query) }) } as any,
    ['public'],
    ['page'],
  );

describe('core 0.8 indexes on PostgreSQL', () => {
  it('exist as declared and serve the queries they are for', async () => {
    const rows = await pg.sql<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'page'`;
    const definition = (index: EntityIndexDefinition) =>
      rows.find((row) => row.indexname === resolveEntityIndexName('page', index))?.indexdef;
    expect(definition(trigram)).toMatch(/USING gin \(body gin_trgm_ops\)/);
    expect(definition(json)).toMatch(/USING gin \(meta jsonb_path_ops\)/);
    expect(definition(live)).toMatch(/UNIQUE .*\(slug\) WHERE \(deleted_at IS NULL\)/);

    const plan = await pg.sql.begin(async (tx) => {
      await tx`SET LOCAL enable_seqscan = off`;
      return tx`EXPLAIN SELECT id FROM page WHERE body ILIKE '%acceleration%'`;
    });
    expect(plan.map((row) => row['QUERY PLAN']).join('\n')).toContain(
      resolveEntityIndexName('page', trigram),
    );
  });

  it('keep a unique value to the rows the predicate covers', async () => {
    const insert = () => pg.sql`INSERT INTO page (id, slug) VALUES (gen_random_uuid(), 'home')`;
    await insert();
    await expect(insert()).rejects.toMatchObject({ code: '23505' });
    await pg.sql`UPDATE page SET deleted_at = now()`;
    await expect(insert()).resolves.toBeDefined();
  });

  it('are replaced when the operator class or predicate changes under the same name', async () => {
    expect((await push(entity)).statementsToExecute).toEqual([]);

    const changed = page([
      trigram,
      { ...json, opclass: 'jsonb_ops' },
      { ...live, where: { deletedAt: null, rank: 0 } },
    ]);
    const edit = await push(changed);
    const sql = edit.statementsToExecute.join('\n');
    expect(sql).toContain(`DROP INDEX "${resolveEntityIndexName('page', json)}"`);
    expect(sql).toContain('"rank" = 0');
    expect(sql).not.toContain('gin_trgm_ops');
    await edit.apply();
    expect((await push(changed)).statementsToExecute).toEqual([]);
  });
});

describe('a migration that needs an extension', () => {
  const folder = mkdtempSync(join(tmpdir(), 'plumbus-extension-'));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  /** Apply one statement as a role that owns no more than its database rights. */
  async function applyAsPlainRole(statement: string): Promise<unknown> {
    mkdirSync(join(folder, 'meta'), { recursive: true });
    writeFileSync(join(folder, '0001_ext.sql'), statement);
    writeFileSync(
      join(folder, 'meta', '_journal.json'),
      JSON.stringify({ entries: [{ idx: 0, version: '7', when: 1, tag: '0001_ext' }] }),
    );
    const client = pg.connect({ max: 1, database: 'bare' });
    await client.sql`SET ROLE plain`;
    return applyMigrations({ db: client.db, migrationsFolder: folder }).then(
      () => undefined,
      (error: unknown) => error,
    );
  }

  beforeAll(async () => {
    await pg.sql.unsafe('CREATE ROLE plain');
    await pg.sql.unsafe('CREATE DATABASE bare');
    await pg.sql.unsafe('GRANT CREATE ON DATABASE bare TO plain');
    const owner = pg.connect({ max: 1, database: 'bare' });
    await owner.sql.unsafe('CREATE TABLE doc (body text)');
    await owner.sql.unsafe('ALTER TABLE doc OWNER TO plain');
    await owner.sql.unsafe('GRANT CREATE ON SCHEMA public TO plain');
  });

  it.each([
    // Any database role may create pg_trgm on a stock server; file_fdw stands in for a managed
    // one, where a role may not.
    'CREATE EXTENSION IF NOT EXISTS "file_fdw";',
    'CREATE INDEX "doc_body" ON "doc" USING gin ("body" gin_trgm_ops);',
  ])('says how to get it when it cannot be had: %s', async (statement) => {
    expect(String(await applyAsPlainRole(statement))).toMatch(
      /privileged role may need to pre-install .*pg_trgm/,
    );
  });

  it('gives no such advice for another failure', async () => {
    const error = String(await applyAsPlainRole('CREATE TABLE "doc" ("id" uuid);'));
    expect(error).toContain('failed at statement 1/1');
    expect(error).not.toContain('pre-install');
  });
});
