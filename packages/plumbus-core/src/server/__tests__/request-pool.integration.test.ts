import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PromptRegistry } from '../../ai/prompt-registry.js';
import { loadConfig } from '../../config/index.js';
import { EntityRegistry } from '../../data/registry.js';
import { defineCapability } from '../../define/defineCapability.js';
import { defineEntity } from '../../define/defineEntity.js';
import { ConsumerRegistry } from '../../events/consumer-registry.js';
import { EventRegistry } from '../../events/registry.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { field } from '../../fields/index.js';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import { FlowRegistry } from '../../flows/registry.js';
import { resolveRuntimeQueues } from '../../runtime/queue-factory.js';
import { startWorkerPool } from '../../runtime/start-worker-pool.js';
import { z } from '../../zod/index.js';
import { createServer } from '../bootstrap.js';

const note = defineEntity({
  name: 'Note',
  description: 'A note',
  tenantScoped: true,
  fields: { id: field.id(), title: field.string({ classification: 'internal' }) },
});

const auth = { userId: 'u1', roles: ['user'], scopes: [], tenantId: 't1', provider: 'test' };
const logger = { info() {}, debug() {}, warn() {}, error() {} };
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Transactions `slowly` has open now, and the most there were at once. */
let active = 0;
let peak = 0;

async function slowly(ms: number): Promise<void> {
  active += 1;
  peak = Math.max(peak, active);
  if (ms > 0) await wait(ms);
  active -= 1;
}

/** The write's audit row needs a second connection while the transaction holds the first. */
const writeNote = (ms: number) =>
  defineCapability({
    name: 'writeNote',
    domain: 'notes',
    kind: 'action',
    description: 'Writes a note inside the capability transaction',
    access: { roles: ['user'] },
    input: z.object({}).passthrough(),
    output: z.object({}),
    effects: { data: ['Note'], events: [], external: [], ai: false },
    handler: async (ctx) => {
      await ctx.data.Note?.findMany({ title: 'none' });
      await slowly(ms);
      await ctx.data.Note?.create({ title: 'from request' });
      return {};
    },
  });

const onNoteRequested = defineCapability({
  name: 'onNoteRequested',
  domain: 'notes',
  kind: 'eventHandler',
  description: 'Writes a note for each event',
  trigger: { event: 'note.requested' },
  access: { public: true },
  input: z.object({}).passthrough(),
  output: z.object({}),
  effects: { data: ['Note'], events: [], external: [], ai: false },
  handler: async (ctx) => {
    await ctx.data.Note?.findMany({ title: 'none' });
    await slowly(200);
    await ctx.data.Note?.create({ title: 'from event' });
    return {};
  },
});

describe('simultaneous requests and the PostgreSQL pool', () => {
  let pg: Awaited<ReturnType<typeof startPostgres>>;

  beforeAll(async () => {
    pg = await startPostgres();
    await pg.sql.unsafe(
      'CREATE TABLE note (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text NOT NULL, tenant_id text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now())',
    );
  }, 30_000);
  afterAll(async () => pg?.close(), 30_000);
  beforeEach(async () => {
    await pg.reset();
    await pg.sql`TRUNCATE note`;
    active = 0;
    peak = 0;
  });

  /** A server on a pool of 10 connections, the postgres.js default, all of them open. */
  async function withServer(
    ms: number,
    use: (
      send: (count: number) => Promise<number[]>,
      connection: ReturnType<typeof pg.connect>,
    ) => Promise<void>,
  ): Promise<void> {
    const connection = pg.connect({ max: 10 });
    await Promise.all(Array.from({ length: 10 }, () => connection.sql`SELECT pg_sleep(0.05)`));
    const capabilities = new CapabilityRegistry();
    capabilities.register(writeNote(ms));
    const entities = new EntityRegistry();
    entities.register(note);
    const server = await createServer({
      config: loadConfig({ env: {} }),
      db: connection.db,
      capabilities,
      entities,
      events: new EventRegistry(),
      flows: new FlowRegistry(),
      consumers: new ConsumerRegistry(),
      prompts: new PromptRegistry(),
      logger,
      authAdapter: { authenticate: async () => auth },
    });
    server.app.log.level = 'silent';
    let finished = false;
    try {
      await use(async (count) => {
        const requests = Array.from({ length: count }, async () => {
          const response = await server.app.inject({
            method: 'POST',
            url: '/api/notes/write-note',
            headers: { authorization: 'Bearer test' },
            payload: {},
          });
          return response.statusCode;
        });
        const late = wait(12_000).then(() => {
          throw new Error('The requests did not finish');
        });
        return Promise.race([Promise.all(requests), late]);
      }, connection);
      finished = true;
    } finally {
      // Ends a deadlocked pool, so a regression fails instead of hanging the suite.
      if (!finished) await connection.sql.end({ timeout: 0 });
      await server.stop();
      await connection.sql.end();
    }
  }

  async function countNotes(): Promise<number | undefined> {
    const [row] = await pg.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM note`;
    return row?.n;
  }

  it.each([
    ['fast', 0],
    ['slow', 200],
  ])(
    'answers a burst of requests to a %s transactional action',
    async (_label, ms) => {
      await withServer(ms, async (send) => {
        expect(await send(30)).toEqual(Array.from({ length: 30 }, () => 200));
      });
      expect(await countNotes()).toBe(30);
      const [audits] = await pg.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM audit_records WHERE outcome = 'success' AND action = 'capability.notes.writeNote'`;
      expect(audits?.n).toBe(30);
    },
    30_000,
  );

  it('leaves only one connection free, so loads that worked before are not slowed down', async () => {
    await withServer(200, async (send) => {
      await send(9);
    });
    expect(peak).toBe(9);
  }, 30_000);

  it('shares the pool with a worker in the same process', async () => {
    await pg.sql`
      INSERT INTO event_outbox (event_type, payload, actor, tenant_id, correlation_id)
      SELECT 'note.requested', '{}'::jsonb, 'u1', 't1', 'c' || g FROM generate_series(1, 30) g`;
    await withServer(200, async (send, { db, sql }) => {
      const capabilities = new CapabilityRegistry();
      capabilities.register(onNoteRequested);
      const entities = new EntityRegistry();
      entities.register(note);
      const config = loadConfig({ env: {} });
      const pool = await startWorkerPool({
        config,
        db,
        queues: await resolveRuntimeQueues(config, { preferInMemory: true }),
        capabilities,
        entities,
        events: new EventRegistry(),
        flows: new FlowRegistry(),
        consumers: new ConsumerRegistry(),
        promptRegistry: new PromptRegistry(),
        logger,
      });
      let finished = false;
      try {
        // Handlers take their half of the pool before the requests arrive.
        await vi.waitFor(() => expect(active).toBe(5), { timeout: 5_000, interval: 10 });
        expect(await send(30)).toEqual(Array.from({ length: 30 }, () => 200));
        await vi.waitFor(async () => expect(await countNotes()).toBe(60), {
          timeout: 12_000,
          interval: 50,
        });
        finished = true;
      } finally {
        if (!finished) await sql.end({ timeout: 0 });
        await pool.stop();
      }
    });
    expect(peak).toBe(9);
  }, 40_000);
});
