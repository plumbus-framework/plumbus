// Prepared statements against a real PostgreSQL. A relay in front of the server counts round
// trips: a message group from the client that follows an answer from the server is a new one.

import { createServer, connect as netConnect, type AddressInfo, type Server } from 'node:net';
import { type SQL, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../config/loader.js';
import { createDurableTestDatabase, resolveTestPostgresAdmin } from '../../durable/index.js';
import {
  type OpenDataPlaneConnectionOptions,
  type OpenedDataPlaneConnection,
  openDataPlaneConnection,
} from '../../tenancy/index.js';
import { closeDatabaseConnection, connectPostgresDatabase } from '../connection.js';

const TIMEOUT = 30_000;
const admin = resolveTestPostgresAdmin();
let database: Awaited<ReturnType<typeof createDurableTestDatabase>>;
let relay: Server;
let roundTrips = 0;

beforeAll(async () => {
  database = await createDurableTestDatabase({
    admin,
    kind: 'prepared',
    ddl: `CREATE TABLE item (id integer PRIMARY KEY, label text, active boolean, at timestamptz, data jsonb);
      INSERT INTO item SELECT n, 'item ' || n, n % 2 = 0, now(), '{"n": 1}' FROM generate_series(1, 20) n`,
  });
  relay = createServer((client) => {
    const server = netConnect({ host: admin.host, port: admin.port });
    let answered = true;
    client.on('data', (chunk) => {
      if (answered) roundTrips += 1;
      answered = false;
      server.write(chunk);
    });
    server.on('data', (chunk) => {
      answered = true;
      client.write(chunk);
    });
    client.on('close', () => server.destroy());
    server.on('close', () => client.destroy());
    client.on('error', () => server.destroy());
    server.on('error', () => client.destroy());
  });
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
}, TIMEOUT);

afterAll(async () => {
  await new Promise((resolve) => relay.close(resolve));
  await database.close();
}, TIMEOUT);

async function withPlane<T>(
  options: Omit<OpenDataPlaneConnectionOptions, 'target'>,
  run: (plane: OpenedDataPlaneConnection) => Promise<T>,
): Promise<T> {
  const plane = await openDataPlaneConnection({
    target: {
      host: '127.0.0.1',
      port: (relay.address() as AddressInfo).port,
      database: database.name,
      user: admin.user,
      password: admin.password,
    },
    maxConnections: 1,
    ...options,
  });
  try {
    return await run(plane);
  } finally {
    await plane.close();
  }
}

async function tripsOf(run: () => Promise<unknown>): Promise<number> {
  const before = roundTrips;
  await run();
  return roundTrips - before;
}

const byId = (id: number): SQL => sql`SELECT label FROM item WHERE id = ${id}`;

describe('prepared statements on a data plane', () => {
  it(
    'runs a repeated query in one round trip instead of two, in and out of a transaction',
    async () => {
      const measure = (preparedStatements: boolean) =>
        withPlane({ preparedStatements }, async ({ db }) => {
          for (const id of [1, 2]) await db.execute(byId(id));
          return {
            query: await tripsOf(() => db.execute(byId(3))),
            // BEGIN and COMMIT are one each.
            transaction: await tripsOf(() => db.transaction((tx) => tx.execute(byId(4)))),
            // SAVEPOINT is a tagged query, so postgres.js prepares it already.
            savepoint: await tripsOf(() =>
              db.transaction((tx) => tx.transaction((nested) => nested.execute(byId(5)))),
            ),
          };
        });
      const off = await measure(false);
      const on = await measure(true);
      expect(off).toMatchObject({ query: 2, transaction: 4 });
      expect(on).toEqual({
        query: 1,
        transaction: 3,
        savepoint: off.savepoint - 1,
      });
    },
    TIMEOUT,
  );

  it(
    'returns the same rows for every parameter type, prepared or not',
    async () => {
      const at = new Date('2026-01-02T03:04:05.678Z').toISOString();
      const queries = [
        sql`SELECT * FROM item WHERE id = ANY(${sql.param([1, 2, 3])}::int[]) ORDER BY id`,
        sql`SELECT count(*) FROM item WHERE active = ${true} AND at > ${at}::timestamptz`,
        sql`SELECT ${JSON.stringify({ a: [1, null] })}::jsonb AS data, ${null}::text AS nothing`,
        sql`SELECT ${9007199254740993n}::numeric AS big, ${1.5}::float8 AS ratio`,
        sql`SELECT ${at}::timestamptz AS at, ${true}::boolean AS flag`,
      ];
      const collect = (preparedStatements: boolean) =>
        withPlane({ preparedStatements }, async ({ db }) => {
          const answers: unknown[] = [];
          for (let round = 0; round < 3; round += 1) {
            for (const query of queries) answers.push([...(await db.execute(query))]);
          }
          return answers;
        });
      expect(await collect(true)).toEqual(await collect(false));
    },
    TIMEOUT,
  );

  it(
    'plans every execution for its own values and keeps no statement that ran once',
    async () => {
      await withPlane({ preparedStatements: true }, async ({ db }) => {
        for (let id = 1; id <= 10; id += 1) await db.execute(byId(id));
        await db.execute(sql`SELECT label FROM item WHERE id = ${1} AND active`);
        const kept = await db.execute(
          sql`SELECT generic_plans::int, custom_plans::int FROM pg_prepared_statements WHERE statement LIKE '%FROM item%'`,
        );
        expect([...kept]).toEqual([{ generic_plans: 0, custom_plans: 9 }]);
      });
    },
    TIMEOUT,
  );

  it(
    'lets sessionSettings choose another plan_cache_mode',
    async () => {
      const mode = (options: Omit<OpenDataPlaneConnectionOptions, 'target'>) =>
        withPlane(options, async ({ db }) => [...(await db.execute(sql`SHOW plan_cache_mode`))][0]);
      expect(await mode({})).toEqual({ plan_cache_mode: 'auto' });
      expect(await mode({ preparedStatements: true })).toEqual({
        plan_cache_mode: 'force_custom_plan',
      });
      expect(
        await mode({ preparedStatements: true, sessionSettings: { plan_cache_mode: 'auto' } }),
      ).toEqual({ plan_cache_mode: 'auto' });
    },
    TIMEOUT,
  );

  it(
    'does not queue a query behind a slow one while another connection frees up first',
    async () => {
      await withPlane({ preparedStatements: true, maxConnections: 2 }, async ({ db }) => {
        const sleep = (seconds: number) => db.execute(sql`SELECT pg_sleep(${seconds}::float8)`);
        // Both connections learn the statement.
        for (let round = 0; round < 3; round += 1) await Promise.all([sleep(0.05), sleep(0.05)]);
        const finished: string[] = [];
        const note = (name: string) => () => finished.push(name);
        await Promise.all([
          sleep(1).then(note('slow')),
          sleep(0.1).then(note('short')),
          sleep(0).then(note('late')),
        ]);
        expect(finished).toEqual(['short', 'late', 'slow']);
      });
    },
    TIMEOUT,
  );

  it(
    'runs a prepared query again when a migration changed its result type',
    async () => {
      await withPlane({ preparedStatements: true }, async ({ db }) => {
        await db.execute(sql`CREATE TABLE changing (id integer, amount integer)`);
        await db.execute(sql`INSERT INTO changing VALUES (1, 5)`);
        const read = async () => [
          ...(await db.execute(sql`SELECT amount FROM changing WHERE id = ${1}`)),
        ];
        for (let round = 0; round < 3; round += 1) expect(await read()).toEqual([{ amount: 5 }]);
        await db.execute(sql`ALTER TABLE changing ALTER COLUMN amount TYPE text`);
        expect(await read()).toEqual([{ amount: '5' }]);
        expect(await read()).toEqual([{ amount: '5' }]);
      });
    },
    TIMEOUT,
  );

  it(
    'rolls back a failed transaction and keeps the connection usable',
    async () => {
      await withPlane({ preparedStatements: true }, async ({ db }) => {
        const insert = (id: number) => sql`INSERT INTO item (id, label) VALUES (${id}, ${'new'})`;
        for (const id of [101, 102]) await db.execute(insert(id));
        await expect(
          db.transaction(async (tx) => {
            await tx.execute(insert(103));
            await tx.execute(insert(101));
          }),
        ).rejects.toThrow();
        const rows = await db.execute(sql`SELECT id FROM item WHERE id > ${100} ORDER BY id`);
        expect([...rows]).toEqual([{ id: 101 }, { id: 102 }]);
      });
    },
    TIMEOUT,
  );

  it('refuses a value that is not a boolean', async () => {
    await expect(withPlane({ preparedStatements: 'yes' as never }, async () => 1)).rejects.toThrow(
      'preparedStatements must be a boolean',
    );
  });
});

describe('prepared statements on the main pool', () => {
  it(
    'follows DATABASE_PREPARED_STATEMENTS',
    async () => {
      const keptWith = async (value?: string) => {
        const config = loadConfig({
          env: {
            DATABASE_HOST: admin.host,
            DATABASE_PORT: String(admin.port),
            DATABASE_NAME: database.name,
            DATABASE_USER: admin.user,
            DATABASE_PASSWORD: admin.password,
            DATABASE_POOL_SIZE: '1',
            DATABASE_PREPARED_STATEMENTS: value,
          },
        });
        const connection = await connectPostgresDatabase(config.database);
        try {
          for (const id of [1, 2, 3]) await connection.db.execute(byId(id));
          const kept = await connection.db.execute(
            sql`SELECT 1 FROM pg_prepared_statements WHERE statement LIKE '%FROM item%'`,
          );
          return kept.length;
        } finally {
          await closeDatabaseConnection(connection);
        }
      };
      expect(await keptWith()).toBe(0);
      expect(await keptWith('false')).toBe(0);
      expect(await keptWith('true')).toBe(1);
    },
    TIMEOUT,
  );
});
