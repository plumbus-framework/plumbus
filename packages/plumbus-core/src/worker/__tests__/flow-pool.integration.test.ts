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
import { createJobDispatchService } from '../../jobs/index.js';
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

  /** Runs a worker with in-memory queues and the default 10-connection pool until `done` passes. */
  async function runWorker(options: {
    capabilities: Parameters<CapabilityRegistry['register']>[0][];
    flows?: FlowRegistry;
    flowConcurrency?: number;
    onStarted?: (queues: Awaited<ReturnType<typeof resolveRuntimeQueues>>) => Promise<void>;
    done: () => Promise<void>;
  }): Promise<void> {
    const capabilities = new CapabilityRegistry();
    for (const capability of options.capabilities) capabilities.register(capability);
    const entities = new EntityRegistry();
    entities.register(note);
    const config = loadConfig({
      env: {},
      ...(options.flowConcurrency !== undefined
        ? { workers: { flowConcurrency: options.flowConcurrency } }
        : {}),
    });
    const queues = await resolveRuntimeQueues(config, { preferInMemory: true });
    const workerConnection = pg.connect({ max: 10 });
    const pool = await startWorkerPool({
      config,
      db: workerConnection.db,
      queues,
      capabilities,
      entities,
      events: new EventRegistry(),
      flows: options.flows ?? new FlowRegistry(),
      consumers: new ConsumerRegistry(),
      promptRegistry: new PromptRegistry(),
      logger: { info() {}, debug() {}, warn() {}, error() {} },
    });
    try {
      await options.onStarted?.(queues);
      await vi.waitFor(options.done, { timeout: 12_000, interval: 50 });
    } finally {
      // Ends a deadlocked pool too, so a regression fails instead of hanging the suite.
      await workerConnection.sql.end({ timeout: 0 });
      await pool.stop();
    }
  }

  async function seedEvents(total: number): Promise<void> {
    await pg.sql`
      INSERT INTO event_outbox (event_type, payload, actor, tenant_id, correlation_id)
      SELECT 'note.created', '{}'::jsonb, 'u1', 't1', 'c' || g FROM generate_series(1, ${total}) g`;
  }

  async function expectNotes(total: number): Promise<void> {
    const [row] = await pg.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM note`;
    expect(row?.n).toBe(total);
  }

  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** Holds its transaction for `ms`, then writes: the write's audit row needs a second connection. */
  const onNoteCreated = (ms: number) =>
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
        await ctx.data.Note?.findMany({});
        if (ms > 0) await wait(ms);
        await ctx.data.Note?.create({ title: 'from event' });
        return {};
      },
    });

  const writeSlowNote = defineCapability({
    name: 'writeSlowNote',
    domain: 'notes',
    kind: 'action',
    description: 'Holds the capability transaction, then writes a note',
    access: { roles: ['user'] },
    input: z.object({}).passthrough(),
    output: z.object({}),
    effects: { data: ['Note'], events: [], external: [], ai: false },
    handler: async (ctx) => {
      await ctx.data.Note?.findMany({});
      await wait(200);
      await ctx.data.Note?.create({ title: 'slow' });
      return {};
    },
  });

  // The in-memory queue starts a handler as soon as its event is published. With more
  // transactions open than the pool has connections, none of them could finish.
  it.each([
    ['fast', 0],
    ['slow', 200],
  ])(
    'handles a burst of events with %s handlers on the in-memory queue',
    async (_label, ms) => {
      await seedEvents(60);
      await runWorker({ capabilities: [onNoteCreated(ms)], done: () => expectNotes(60) });
    },
    30_000,
  );

  it('handles a burst of jobs that invoke slow transactional actions', async () => {
    const importNotes = defineCapability({
      name: 'importNotes',
      domain: 'notes',
      kind: 'job',
      description: 'Invokes a transactional action',
      access: { roles: ['user'] },
      input: z.object({}).passthrough(),
      output: z.object({}),
      effects: {
        data: [],
        events: [],
        external: [],
        ai: false,
        capabilities: ['notes.writeSlowNote'],
      },
      handler: async (ctx) => {
        await ctx.capabilities.invoke('notes.writeSlowNote', {});
        return {};
      },
    });
    await runWorker({
      capabilities: [importNotes, writeSlowNote],
      onStarted: async (queues) => {
        const jobs = createJobDispatchService({
          db: pg.db,
          jobQueue: queues.jobs,
          resolveCapability: () => importNotes,
          auth,
        });
        await Promise.all(Array.from({ length: 30 }, () => jobs.enqueue('notes.importNotes', {})));
      },
      done: () => expectNotes(30),
    });
  }, 30_000);

  it('shares the pool between slow event handlers and slow flow steps', async () => {
    const flows = new FlowRegistry();
    flows.register(
      defineFlow({
        name: 'slowNotes',
        domain: 'notes',
        input: z.object({}).passthrough(),
        steps: [{ name: 'write', type: 'capability', capability: 'notes.writeSlowNote' }],
      }),
    );
    const seed = createFlowEngine({ db: pg.db, registry: flows, stepDeps: {} as never });
    for (let i = 0; i < 30; i++) await seed.start('slowNotes', {}, auth);
    await seedEvents(30);
    await runWorker({
      capabilities: [onNoteCreated(200), writeSlowNote],
      flows,
      flowConcurrency: 5,
      done: () => expectNotes(60),
    });
  }, 30_000);

  // Only transactions are limited: long AI or external calls hold no connection.
  it('still runs handlers without a transaction at the same time', async () => {
    const total = 25;
    await seedEvents(total);
    let active = 0;
    let peak = 0;
    let release = () => {};
    const everyone = new Promise<void>((resolve) => {
      release = resolve;
    });
    const summarize = defineCapability({
      name: 'summarize',
      domain: 'notes',
      kind: 'eventHandler',
      description: 'Waits like a long AI call',
      trigger: { event: 'note.created' },
      access: { public: true },
      input: z.object({}).passthrough(),
      output: z.object({}),
      effects: { data: [], events: [], external: [], ai: true },
      handler: async () => {
        active += 1;
        peak = Math.max(peak, active);
        if (active === total) release();
        await everyone;
        return {};
      },
    });
    try {
      await runWorker({
        capabilities: [summarize],
        done: async () => expect(peak).toBe(total),
      });
    } finally {
      release();
    }
  }, 30_000);
});
