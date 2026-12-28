import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { defineEntity } from '../../define/defineEntity.js';
import { field } from '../../fields/index.js';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import { createRepository } from '../repository.js';
import { generateDrizzleSchema } from '../schema-generator.js';

const entity = defineEntity({
  name: 'Note',
  fields: { id: field.id(), title: field.string(), sentAt: field.timestamp({ required: false }) },
});

let pg: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  pg = await startPostgres();
  await pg.sql.unsafe(`CREATE TABLE note (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title text NOT NULL,
    sent_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  // Five rows within one millisecond, as a bulk insert by the database writes them.
  for (let i = 1; i <= 5; i += 1) {
    await pg.sql`INSERT INTO note (title, created_at, sent_at)
      VALUES (${`n${i}`}, ${`2026-03-01T10:00:00.00010${i}Z`}, ${`2026-03-01T12:00:00.00010${i}+02:00`})`;
  }
}, 60_000);
afterAll(() => pg?.close());

describe('findPage over timestamps with microseconds', () => {
  const repo = () =>
    createRepository<{ title: string; createdAt: Date }>({
      entity,
      table: generateDrizzleSchema(entity) as never,
      db: pg.db,
      auth: { roles: [], scopes: [], provider: 'test' },
    });

  async function titles(column: string, dir: 'asc' | 'desc', fields?: string[]) {
    const seen: string[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const result = await repo().findPage?.(undefined, {
        limit: 2,
        orderBy: [{ column, dir }],
        ...(after !== undefined ? { after } : {}),
        ...(fields !== undefined ? { fields } : {}),
      } as never);
      seen.push(...(result?.rows ?? []).map((row) => row.title));
      if (!result?.nextCursor) return { seen, last: result?.rows.at(-1) };
      after = result.nextCursor;
    }
    return { seen: [...seen, 'the pages never end'], last: undefined };
  }

  it.each(['createdAt', 'sentAt'])('returns every row once, both ways (%s)', async (column) => {
    expect((await titles(column, 'asc')).seen).toEqual(['n1', 'n2', 'n3', 'n4', 'n5']);
    expect((await titles(column, 'desc')).seen).toEqual(['n5', 'n4', 'n3', 'n2', 'n1']);
  });

  it('adds nothing to the rows, with and without `fields`', async () => {
    const whole = await titles('createdAt', 'asc');
    expect(Object.keys(whole.last ?? {}).sort()).toEqual([
      'createdAt',
      'id',
      'sentAt',
      'title',
      'updatedAt',
    ]);
    expect((whole.last as { createdAt: unknown }).createdAt).toBeInstanceOf(Date);
    const narrow = await titles('createdAt', 'asc', ['title']);
    expect(narrow.seen).toHaveLength(5);
    expect(narrow.last).toEqual({ title: 'n5' });
  });

  it('refuses a cursor whose time is not one', async () => {
    const page = await repo().findPage?.(undefined, { limit: 1, orderBy: 'createdAt' } as never);
    const cursor = JSON.parse(Buffer.from(String(page?.nextCursor), 'base64url').toString());
    cursor.v[0] = { d: 'yesterday' };
    const forged = Buffer.from(JSON.stringify(cursor)).toString('base64url');
    await expect(
      repo().findPage?.(undefined, { limit: 1, orderBy: 'createdAt', after: forged } as never),
    ).rejects.toMatchObject({ code: 'validation' });
  });
});
