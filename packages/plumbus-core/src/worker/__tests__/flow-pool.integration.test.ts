import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PromptRegistry } from '../../ai/prompt-registry.js';
import { loadConfig } from '../../config/index.js';
import { EntityRegistry } from '../../data/registry.js';
import { defineCapability } from '../../define/defineCapability.js';
import { defineEntity } from '../../define/defineEntity.js';
import { defineFlow } from '../../define/defineFlow.js';
import { ConsumerRegistry } from '../../events/consumer-registry.js';
import { EventRegistry } from '../../events/registry.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { field } from '../../fields/index.js';
import { startPostgres } from '../../flows/__tests__/postgres-fixture.js';
import { createFlowEngine } from '../../flows/engine.js';
import { FlowRegistry } from '../../flows/registry.js';
import { resolveRuntimeQueues } from '../../runtime/queue-factory.js';
import { startWorkerPool } from '../../runtime/start-worker-pool.js';
import { z } from '../../zod/index.js';

const note = defineEntity({
  name: 'Note',
  description: 'A note',
  tenantScoped: true,
  fields: { id: field.id(), title: field.string({ classification: 'internal' }) },
});

const writeNote = defineCapability({
  name: 'writeNote',
  domain: 'notes',
  kind: 'action',
  description: 'Writes a note inside the capability transaction',
  access: { roles: ['user'] },
  input: z.object({}).passthrough(),
  output: z.object({ ok: z.boolean() }),
  effects: { data: ['Note'], events: [], external: [], ai: false },
  handler: async (ctx) => {
    await ctx.data.Note?.create({ title: 'x' });
    return { ok: true };
  },
});

const flow = defineFlow({
  name: 'notes',
  domain: 'notes',
  input: z.object({}).passthrough(),
  steps: [{ name: 'write', type: 'capability', capability: 'notes.writeNote' }],
});

const auth = { userId: 'u1', tenantId: 't1', roles: ['user'], scopes: [], provider: 'test' };

describe('flow runner and the PostgreSQL pool', () => {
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
  });

  // Transactional steps hold one connection and audit on another: with as many of them as
  // connections, none can finish. 10 is the postgres.js default pool.
  it.each([
    ['by default', undefined],
    ['with a flowConcurrency larger than the pool', 16],
  ])(
    'completes a backlog of transactional steps %s',
    async (_label, flowConcurrency) => {
      const total = 30;
      const flows = new FlowRegistry();
      flows.register(flow);
      const seed = createFlowEngine({ db: pg.db, registry: flows, stepDeps: {} as never });
      for (let i = 0; i < total; i++) await seed.start('notes', {}, auth);

      const capabilities = new CapabilityRegistry();
      capabilities.register(writeNote);
      const entities = new EntityRegistry();
      entities.register(note);
      const config = loadConfig({
        env: {},
        ...(flowConcurrency !== undefined ? { workers: { flowConcurrency } } : {}),
      });
      const workerConnection = pg.connect({ max: 10 });
      const pool = await startWorkerPool({
        config,
        db: workerConnection.db,
        queues: await resolveRuntimeQueues(config, { preferInMemory: true }),
        capabilities,
        entities,
        events: new EventRegistry(),
        flows,
        consumers: new ConsumerRegistry(),
        promptRegistry: new PromptRegistry(),
        logger: { info() {}, debug() {}, warn() {}, error() {} },
      });
      try {
        await vi.waitFor(
          async () => {
            const [row] = await pg.sql<{ done: number }[]>`
            SELECT count(*)::int AS done FROM flow_executions WHERE status = 'completed'`;
            expect(row?.done).toBe(total);
          },
          { timeout: 12_000, interval: 50 },
        );
        const [notes] = await pg.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM note`;
        expect(notes?.n).toBe(total);
      } finally {
        // Ends a deadlocked pool too, so a regression fails instead of hanging the suite.
        await workerConnection.sql.end({ timeout: 0 });
        await pool.stop();
      }
    },
    30_000,
  );

  // The in-memory queue starts a handler as soon as its event is published. Publishing a whole
  // batch at once started more transactions than the pool has connections, and none could finish.
  it('handles a burst of events on the in-memory queue', async () => {
    const total = 60;
    await pg.sql`
      INSERT INTO event_outbox (event_type, payload, actor, tenant_id, correlation_id)
      SELECT 'note.created', '{}'::jsonb, 'u1', 't1', 'c' || g FROM generate_series(1, ${total}) g`;
    const capabilities = new CapabilityRegistry();
    capabilities.register(
      defineCapability({
        name: 'onNoteCreated',
        domain: 'notes',
        kind: 'eventHandler',
        description: 'Writes a note for each event',
        trigger: { event: 'note.created' },
        access: { public: true },
        input: z.object({}).passthrough(),
        output: z.object({}),
        effects: { data: ['Note'], events: [], external: [], ai: false },
        handler: async (ctx) => {
          await ctx.data.Note?.create({ title: 'from event' });
          return {};
        },
      }),
    );
    const entities = new EntityRegistry();
    entities.register(note);
    const config = loadConfig({ env: {} });
    const workerConnection = pg.connect({ max: 10 });
    const pool = await startWorkerPool({
      config,
      db: workerConnection.db,
      queues: await resolveRuntimeQueues(config, { preferInMemory: true }),
      capabilities,
      entities,
      events: new EventRegistry(),
      flows: new FlowRegistry(),
      consumers: new ConsumerRegistry(),
      promptRegistry: new PromptRegistry(),
      logger: { info() {}, debug() {}, warn() {}, error() {} },
    });
    try {
      await vi.waitFor(
        async () => {
          const [row] = await pg.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM note`;
          expect(row?.n).toBe(total);
        },
        { timeout: 12_000, interval: 50 },
      );
    } finally {
      await workerConnection.sql.end({ timeout: 0 });
      await pool.stop();
    }
  }, 30_000);
});
