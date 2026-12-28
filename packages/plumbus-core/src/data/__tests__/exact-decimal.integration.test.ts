import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import { defineEntity } from '../../define/defineEntity.js';
import { decimalString, field } from '../../fields/index.js';
import { averageDecimals, compareDecimals, normalizeDecimal } from '../../fields/exact-decimal.js';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import { buildMcpToolDefinition } from '../../mcp/index.js';
import { createTestContext } from '../../testing/index.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { Repository } from '../../types/context.js';
import { createRepository } from '../repository.js';
import { generateDrizzleSchema } from '../schema-generator.js';

const Price = defineEntity({
  name: 'Price',
  description: 'A price',
  tenantScoped: false,
  fields: {
    id: field.id(),
    label: field.string(),
    amount: field.decimal({ precision: 18, scale: 2 }),
    rate: field.decimal({ precision: 5, scale: 2, default: '1.00' }),
    loose: field.decimal(),
  },
});
const table = generateDrizzleSchema(Price);

let pg: Awaited<ReturnType<typeof startPostgres>>;
beforeAll(async () => {
  pg = await startPostgres();
  const statements = await generateMigration(
    generateDrizzleJson({}),
    generateDrizzleJson({ price: table }),
  );
  for (const statement of statements) await pg.sql.unsafe(statement);
}, 30_000);
afterAll(async () => {
  await pg?.close();
});
beforeEach(async () => {
  await pg.sql.unsafe('TRUNCATE price');
});

const auth = { userId: 'u', roles: [], scopes: [], provider: 'test' };
const postgresRepo = (): Repository =>
  createRepository({ entity: Price, table, db: pg.db, auth }) as unknown as Repository;
const memoryRepo = (): Repository =>
  createTestContext({ entities: [Price] }).data.Price as Repository;

describe.each([
  ['PostgreSQL', postgresRepo],
  ['the test context', memoryRepo],
])('exact decimals in %s', (_name, open) => {
  it('keeps every digit, and sums to 9007199254740993.03', async () => {
    const repo = open();
    const row = await repo.create({ label: 'a', amount: '9007199254740993.01' });
    expect(row.amount).toBe('9007199254740993.01');
    await repo.create({ label: 'b', amount: '0.02' });
    expect(await repo.aggregate({}, { sum: 'amount', min: 'amount', max: 'amount' })).toEqual([
      {
        sum_amount: '9007199254740993.03',
        min_amount: '0.02',
        max_amount: '9007199254740993.01',
      },
    ]);
  });

  it('accepts 999.99 in NUMERIC(5,2) and refuses 1000.00 and 1.001, on every write', async () => {
    const repo = open();
    const row = await repo.create({ label: 'a', rate: '999.99' });
    for (const rate of ['1000.00', '1.001', '1e2', 'NaN', '', ' 1.00', 1.5]) {
      await expect(repo.create({ label: 'x', rate })).rejects.toThrow(/NUMERIC|exact decimal/);
      await expect(repo.createMany([{ label: 'x', rate }])).rejects.toThrow();
      await expect(repo.update(String(row.id), { rate })).rejects.toThrow();
      await expect(repo.updateWhere?.(String(row.id), {}, { rate })).rejects.toThrow();
    }
    expect(await repo.count()).toBe(1);
    expect((await repo.findById(String(row.id)))?.rate).toBe('999.99');
  });

  it('returns the scale, finds by value, and allows null', async () => {
    const repo = open();
    const row = await repo.create({ label: 'a', rate: '-007.5' });
    expect(row.rate).toBe('-7.50');
    expect(await repo.findMany({ rate: '-7.5' })).toHaveLength(1);
    expect(await repo.findMany({}, { in: { rate: ['1', '-7.5'] } })).toHaveLength(1);
    expect((await repo.update(String(row.id), { rate: null })).rate).toBeNull();
  });

  it('sorts and pages by value, not as text', async () => {
    const repo = open();
    await repo.createMany(
      ['10.00', '9.50', '-1.00', '100.00'].map((amount) => ({ label: 'a', amount })),
    );
    const page = (offset: number) =>
      repo.findMany({}, { orderBy: 'amount', orderDir: 'asc', limit: 2, offset });
    const rows = [...(await page(0)), ...(await page(2))];
    expect(rows.map((row) => row.amount)).toEqual(['-1.00', '9.50', '10.00', '100.00']);
  });

  it.each([
    ['asc', ['1.00', '2.00', null]],
    ['desc', [null, '2.00', '1.00']],
  ] as const)('puts NULL where PostgreSQL does (%s)', async (orderDir, expected) => {
    const repo = open();
    await repo.createMany(['2.00', null, '1.00'].map((amount) => ({ label: 'a', amount })));
    const rows = await repo.findMany({}, { orderBy: 'amount', orderDir });
    expect(rows.map((row) => row.amount)).toEqual(expected);
  });

  it('averages, groups and orders aggregates exactly', async () => {
    const repo = open();
    await repo.createMany([
      { label: 'a', amount: '1.00' },
      { label: 'a', amount: '2.00' },
      { label: 'b', amount: '10.00' },
    ]);
    expect(
      await repo.aggregate(
        {},
        { groupBy: 'label', sum: 'amount', avg: 'amount', orderBy: 'sum_amount', orderDir: 'desc' },
      ),
    ).toEqual([
      { label: 'b', sum_amount: '10.00', avg_amount: '10.0000000000000000' },
      { label: 'a', sum_amount: '3.00', avg_amount: '1.5000000000000000' },
    ]);
    expect(await repo.aggregate({ label: 'none' }, { sum: 'amount', avg: 'amount' })).toEqual([
      { sum_amount: '0.00', avg_amount: null },
    ]);
  });

  it('leaves field.decimal() a number', async () => {
    const row = await open().create({ label: 'a', loose: 1.5 });
    expect(row.loose).toBe(1.5);
  });
});

it('averages like PostgreSQL over many magnitudes', async () => {
  const sets = [
    ['0.00', '0.00', '0.01'],
    ['0.01'],
    ['-0.01', '-0.02', '-0.02'],
    ['99999999.99', '0.01', '3.33'],
    ['1234.56', '1234.57', '1234.57', '1.00', '2.00', '3.00', '4.00'],
    ['9007199254740993.01', '0.02', '0.02'],
    ['20000.00', '10000.00', '1.00'],
    ['0.00'],
  ];
  for (const set of sets) {
    const rows = await pg.sql`
      SELECT avg(v::numeric(18,2))::text AS avg FROM unnest(${set}::text[]) AS v`;
    expect(averageDecimals(set, 2)).toBe(rows[0]?.avg);
  }
});

describe('definitions', () => {
  it('creates NUMERIC(p,s) only when asked: decimal() causes no migration', async () => {
    const columns = await pg.sql`
      SELECT column_name, data_type, numeric_precision, numeric_scale, column_default
      FROM information_schema.columns
      WHERE table_name = 'price' AND column_name IN ('amount', 'rate', 'loose') ORDER BY 1`;
    expect(columns).toMatchObject([
      { column_name: 'amount', data_type: 'numeric', numeric_precision: 18, numeric_scale: 2 },
      { column_name: 'loose', data_type: 'double precision' },
      { column_name: 'rate', data_type: 'numeric', column_default: '1.00' },
    ]);
    expect(field.decimal({ required: true })).toEqual({
      type: 'decimal',
      options: { required: true },
    });
  });

  it.each([
    [{ precision: 5 }],
    [{ scale: 2 }],
    [{ precision: 2, scale: 3 }],
    [{ precision: 0, scale: 0 }],
    [{ precision: 1001, scale: 0 }],
    [{ precision: 5, scale: 1.5 }],
  ])('refuses %j', (size) => {
    expect(() => field.decimal(size)).toThrow(/precision/);
  });

  it('refuses a default that does not fit, and encryption', () => {
    const entity = (options: Record<string, unknown>) => () =>
      defineEntity({
        name: 'X',
        description: 'x',
        fields: { id: field.id(), v: field.decimal({ precision: 5, scale: 2, ...options }) },
      });
    expect(entity({ default: 1 })).toThrow(/default/);
    expect(entity({ default: '1.001' })).toThrow(/default/);
    expect(entity({ encrypted: true })).toThrow(/encrypted/);
  });
});

describe('decimalString', () => {
  const amount = decimalString({ precision: 5, scale: 2 });
  it.each(['0', '-0.5', '999.99', '1.2'])('accepts %s', (value) => {
    expect(amount.safeParse(value).success).toBe(true);
    expect(normalizeDecimal(value, { precision: 5, scale: 2 })).toBeDefined();
  });
  it.each(['1000', '1.001', '01', '1.', '.5', '1e2', 'NaN', 1, '1\n'])('refuses %j', (value) => {
    expect(amount.safeParse(value).success).toBe(false);
  });
  it('covers sizes with only whole or only decimal digits', () => {
    expect(decimalString({ precision: 3, scale: 0 }).safeParse('999').success).toBe(true);
    expect(decimalString({ precision: 3, scale: 0 }).safeParse('9.9').success).toBe(false);
    expect(decimalString({ precision: 2, scale: 2 }).safeParse('0.99').success).toBe(true);
    expect(decimalString({ precision: 2, scale: 2 }).safeParse('1.00').success).toBe(false);
  });
  it('is a string in the MCP tool schemas', () => {
    const capability = defineCapability({
      name: 'total',
      domain: 'ledger',
      kind: 'query',
      description: 'Total',
      access: { public: true },
      input: z.object({ amount }),
      output: z.object({ amount }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async (_ctx, input) => input,
    });
    const tool = buildMcpToolDefinition(capability as unknown as CapabilityContract, {
      outputSchema: true,
    });
    expect(tool.inputSchema.properties).toMatchObject({ amount: { type: 'string' } });
    expect(tool.outputSchema?.properties).toEqual({ amount: { type: 'string' } });
  });
});

it('compares by value across scales and signs', () => {
  expect(compareDecimals('10', '9.99')).toBe(1);
  expect(compareDecimals('-1', '0.5')).toBe(-1);
  expect(compareDecimals('1.50', '1.5')).toBe(0);
});
