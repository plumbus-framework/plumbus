import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { EventQueue } from '../../events/queue.js';
import type { StepExecutorDeps } from '../../flows/step-executor.js';
import type { AuditService } from '../../types/audit.js';
import type { PlumbusConfig } from '../../types/config.js';
import type { LoggerService } from '../../types/context.js';

// ── Mocks ──

const mockDispatcher = {
  start: vi.fn(),
  stop: vi.fn(),
  poll: vi.fn(),
  isRunning: false,
  inFlight: vi.fn((): Promise<void>[] => []),
};
const mockEventWorker = {
  start: vi.fn(),
  stop: vi.fn(),
  deliver: vi.fn(),
  isRunning: false,
  inFlight: vi.fn((): Promise<void>[] => []),
  abandonActive: vi.fn((): string[] => []),
};
const mockFlowEngine = {
  workerId: 'test-worker-id',
  start: vi.fn(async () => ({})),
  runNext: vi.fn(async () => ({ status: 'completed' })),
  claimNext: vi.fn(async () => []),
  claimExecution: vi.fn(async () => undefined),
  releaseClaim: vi.fn(),
  abandonActiveSteps: vi.fn((): string[] => []),
  pauseClaims: vi.fn(),
  releaseUnstartedClaim: vi.fn(async () => false),
  releaseUnstartedClaims: vi.fn(async (): Promise<string[]> => []),
  resumeClaims: vi.fn(),
  markFailedFromRunner: vi.fn(async () => {}),
  listRunnable: vi.fn(async () => []),
  resumeWaitingByEvent: vi.fn(async () => []),
  resume: vi.fn(async () => {}),
  cancel: vi.fn(async () => {}),
};
const mockScheduler = {
  syncSchedules: vi.fn(async () => 2),
  poll: vi.fn(async () => 0),
  start: vi.fn(),
  stop: vi.fn(),
  isRunning: false,
};

vi.mock('../../events/dispatcher.js', () => ({
  createOutboxDispatcher: vi.fn(() => mockDispatcher),
}));

vi.mock('../../events/worker.js', () => ({
  createEventWorker: vi.fn(() => mockEventWorker),
}));

vi.mock('../../flows/engine.js', () => ({
  createFlowEngine: vi.fn(() => mockFlowEngine),
  generateWorkerId: vi.fn(() => 'test-worker-id'),
}));

vi.mock('../../flows/scheduler.js', () => ({
  createFlowScheduler: vi.fn(() => mockScheduler),
}));

vi.mock('../../runtime/register-consumers.js', () => ({
  registerCapabilityConsumers: vi.fn(),
}));

vi.mock('../../events/idempotency.js', () => ({
  createIdempotencyService: vi.fn(() => ({
    check: vi.fn(async () => false),
    record: vi.fn(async () => {}),
  })),
}));

import { EntityRegistry } from '../../data/registry.js';
import { ConsumerRegistry } from '../../events/consumer-registry.js';
import { createOutboxDispatcher } from '../../events/dispatcher.js';
import { EventRegistry } from '../../events/registry.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import { createFlowEngine } from '../../flows/engine.js';
import { FlowRegistry } from '../../flows/registry.js';
import { createInMemoryIdempotencyStore } from '../../idempotency/index.js';
import { buildStepDeps } from '../../runtime/bootstrap.js';
import { registerCapabilityConsumers } from '../../runtime/register-consumers.js';
import { createTestContext } from '../../testing/context.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { WorkerPoolConfig } from '../bootstrap.js';
import { assertFlowLeaseColumns, createWorkerPool as createPool } from '../bootstrap.js';

// ── Helpers ──

/** Pools a test left running would keep polling the shared engine mock in later tests. */
const createdPools: ReturnType<typeof createPool>[] = [];
function createWorkerPool(config: WorkerPoolConfig): ReturnType<typeof createPool> {
  const pool = createPool(config);
  createdPools.push(pool);
  return pool;
}

function makeConfig(): PlumbusConfig {
  return {
    environment: 'development',
    database: {
      host: 'localhost',
      port: 5432,
      database: 'plumbus_dev',
      user: 'postgres',
      password: 'postgres',
    },
    queue: { host: 'localhost', port: 6379, prefix: 'plumbus:dev' },
    auth: { provider: 'jwt', secret: 'test-secret-placeholder-32chars-min' },
  };
}

function makeQueue(): EventQueue {
  return {
    publish: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    close: vi.fn(async () => {}),
  };
}

function makeStepDeps(): StepExecutorDeps {
  return {
    executeCapability: vi.fn(async () => ({ success: true, data: {} })),
    evaluateCondition: vi.fn(() => true),
  };
}

/**
 * A drizzle-style query chain that resolves to no rows: every builder method returns the
 * chain, and awaiting it yields `[]`. Lets the flow claim loop poll an empty table instead
 * of logging "Flow claim cycle failed" for a missing `select`.
 */
function emptyQuery(): any {
  const chain: any = new Proxy(() => chain, {
    get: (_target, prop) =>
      prop === 'then' ? (resolve: (rows: unknown[]) => void) => resolve([]) : () => chain,
    apply: () => chain,
  });
  return chain;
}

function makeDb(): any {
  // The lease-column preflight does a single `SELECT ... FROM flow_executions
  // LIMIT 0`; resolve it unconditionally so tests that don't care about
  // schema state still start cleanly. Claim polling sees an empty table.
  return { execute: vi.fn(async () => undefined), select: vi.fn(() => emptyQuery()) };
}

function makePoolConfig(overrides?: Partial<WorkerPoolConfig>): WorkerPoolConfig {
  return {
    config: makeConfig(),
    db: makeDb(),
    queue: makeQueue(),
    consumers: new ConsumerRegistry(),
    flows: new FlowRegistry(),
    stepDeps: makeStepDeps(),
    ...overrides,
  };
}

// ── Tests ──

describe('Worker Bootstrap', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(async () => {
    await Promise.all(createdPools.splice(0).map((pool) => pool.stop()));
  });

  describe('createWorkerPool', () => {
    it('returns a WorkerPool with start, stop, and isRunning', () => {
      const pool = createWorkerPool(makePoolConfig());
      expect(pool).toHaveProperty('start');
      expect(pool).toHaveProperty('stop');
      expect(pool).toHaveProperty('isRunning');
      expect(typeof pool.start).toBe('function');
      expect(typeof pool.stop).toBe('function');
    });

    it('isRunning is false initially', () => {
      const pool = createWorkerPool(makePoolConfig());
      expect(pool.isRunning).toBe(false);
    });
  });

  describe('start()', () => {
    it('sets isRunning to true', async () => {
      const pool = createWorkerPool(makePoolConfig());
      await pool.start();
      expect(pool.isRunning).toBe(true);
    });

    it('syncs schedules before starting scheduler', async () => {
      const pool = createWorkerPool(makePoolConfig());
      await pool.start();
      expect(mockScheduler.syncSchedules).toHaveBeenCalled();
      expect(mockScheduler.start).toHaveBeenCalled();
    });

    it('starts dispatcher', async () => {
      const pool = createWorkerPool(makePoolConfig());
      await pool.start();
      expect(mockDispatcher.start).toHaveBeenCalled();
    });

    it('starts event worker', async () => {
      const pool = createWorkerPool(makePoolConfig());
      await pool.start();
      expect(mockEventWorker.start).toHaveBeenCalled();
    });

    it('is idempotent — calling start twice does not double-start', async () => {
      const pool = createWorkerPool(makePoolConfig());
      await pool.start();
      await pool.start();
      expect(mockDispatcher.start).toHaveBeenCalledTimes(1);
      expect(mockScheduler.start).toHaveBeenCalledTimes(1);
    });
  });

  describe('stop()', () => {
    it('sets isRunning to false', async () => {
      const pool = createWorkerPool(makePoolConfig());
      await pool.start();
      await pool.stop();
      expect(pool.isRunning).toBe(false);
    });

    it('stops all workers', async () => {
      const pool = createWorkerPool(makePoolConfig());
      await pool.start();
      await pool.stop();
      expect(mockScheduler.stop).toHaveBeenCalled();
      expect(mockDispatcher.stop).toHaveBeenCalled();
      expect(mockEventWorker.stop).toHaveBeenCalled();
    });

    it('closes the queue on stop', async () => {
      const queue = makeQueue();
      const pool = createWorkerPool(makePoolConfig({ queue }));
      await pool.start();
      await pool.stop();
      expect(queue.close).toHaveBeenCalled();
    });

    it('is idempotent — calling stop when not running does nothing', async () => {
      const queue = makeQueue();
      const pool = createWorkerPool(makePoolConfig({ queue }));
      await pool.stop();
      expect(queue.close).not.toHaveBeenCalled();
    });
  });

  describe('enable flags', () => {
    it('does not start dispatcher when enableDispatcher is false', async () => {
      const pool = createWorkerPool(makePoolConfig({ enableDispatcher: false }));
      await pool.start();
      expect(mockDispatcher.start).not.toHaveBeenCalled();
    });

    it('does not start event worker when enableEventWorker is false', async () => {
      const pool = createWorkerPool(makePoolConfig({ enableEventWorker: false }));
      await pool.start();
      expect(mockEventWorker.start).not.toHaveBeenCalled();
    });

    it('does not start scheduler when enableScheduler is false', async () => {
      const pool = createWorkerPool(makePoolConfig({ enableScheduler: false }));
      await pool.start();
      expect(mockScheduler.syncSchedules).not.toHaveBeenCalled();
      expect(mockScheduler.start).not.toHaveBeenCalled();
    });

    it('does not stop disabled workers on stop', async () => {
      const pool = createWorkerPool(
        makePoolConfig({
          enableDispatcher: false,
          enableEventWorker: false,
          enableScheduler: false,
        }),
      );
      await pool.start();
      await pool.stop();
      expect(mockDispatcher.stop).not.toHaveBeenCalled();
      expect(mockEventWorker.stop).not.toHaveBeenCalled();
      expect(mockScheduler.stop).not.toHaveBeenCalled();
    });
  });

  describe('custom logger', () => {
    it('uses provided logger', async () => {
      const logger: LoggerService = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      const pool = createWorkerPool(makePoolConfig({ logger }));
      await pool.start();
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Worker pool started'));
    });
  });

  describe('custom audit service', () => {
    it('accepts an audit service without error', () => {
      const audit: AuditService = {
        record: vi.fn(async () => {}),
      };
      const pool = createWorkerPool(makePoolConfig({ audit }));
      expect(pool).toBeDefined();
    });
  });

  describe('onCapabilityError', () => {
    function flowStepDeps(onCapabilityError: WorkerPoolConfig['onCapabilityError']) {
      const registry = new CapabilityRegistry();
      registry.register({
        name: 'startReport',
        kind: 'action',
        domain: 'reports',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['admin'] },
        handler: async (ctx) => {
          throw ctx.errors.conflict('Already running');
        },
      } as CapabilityContract);
      const db = makeDb();
      createWorkerPool(
        makePoolConfig({ db, stepDeps: buildStepDeps(registry), onCapabilityError }),
      );
      const stepDeps = vi.mocked(createFlowEngine).mock.calls[0]?.[0].stepDeps;
      const ctx = createTestContext({
        auth: { userId: 'u1', tenantId: 'tenant-1', roles: ['admin'] },
      });
      return { stepDeps, ctx, db };
    }

    it('reports a failed flow step capability once, with source flow', async () => {
      const onCapabilityError = vi.fn();
      const { stepDeps, ctx, db } = flowStepDeps(onCapabilityError);

      const result = await stepDeps?.executeCapability('reports.startReport', ctx, {});
      await stepDeps?.executeCapability('reports.missing', ctx, {});
      // Cancelled flow / lost lease: the engine discards the attempt.
      await stepDeps?.executeCapability(
        'reports.startReport',
        { ...ctx, signal: AbortSignal.abort() },
        {},
      );

      expect(result?.success).toBe(false);
      expect(onCapabilityError).toHaveBeenCalledTimes(1);
      expect(onCapabilityError).toHaveBeenCalledWith({
        capabilityName: 'startReport',
        domain: 'reports',
        errorCode: 'conflict',
        errorMessage: 'Already running',
        metadata: undefined,
        userId: 'u1',
        tenantId: 'tenant-1',
        db,
        source: 'flow',
      });
    });

    it('passes the hook to capability consumers (jobs and event handlers)', () => {
      const onCapabilityError = vi.fn();
      createWorkerPool(
        makePoolConfig({
          capabilities: new CapabilityRegistry(),
          entities: new EntityRegistry(),
          eventRegistry: new EventRegistry(),
          onCapabilityError,
        }),
      );

      expect(registerCapabilityConsumers).toHaveBeenCalledWith(
        expect.objectContaining({ onCapabilityError }),
      );
    });
  });

  it.each([
    true,
    false,
  ])('wires the store into flow contexts (full wiring %s) and consumers', (full) => {
    const idempotencyStore = createInMemoryIdempotencyStore();
    createWorkerPool(
      makePoolConfig({
        capabilities: new CapabilityRegistry(),
        ...(full ? { entities: new EntityRegistry(), eventRegistry: new EventRegistry() } : {}),
        idempotencyStore,
      }),
    );
    const context = vi
      .mocked(createFlowEngine)
      .mock.calls[0]?.[0].createContext?.(
        { userId: 'u1', roles: [], scopes: [], provider: 'test' },
        { correlationId: 'c1', flowId: 'f1' },
      );
    expect(context?.__runtime?.idempotencyStore).toBe(idempotencyStore);
    if (full) {
      expect(vi.mocked(registerCapabilityConsumers).mock.calls[0]?.[0].idempotencyStore).toBe(
        idempotencyStore,
      );
    }
  });

  describe('lease-column preflight', () => {
    it('rethrows a friendly error when flow_executions is missing lease columns', async () => {
      const undefinedColumnError = Object.assign(
        new Error(
          'Failed query: SELECT lease_owner, lease_expires_at FROM flow_executions LIMIT 0',
        ),
        { cause: Object.assign(new Error('column does not exist'), { code: '42703' }) },
      );
      const db = { execute: vi.fn(async () => Promise.reject(undefinedColumnError)) };

      await expect(assertFlowLeaseColumns(db as any)).rejects.toThrow(
        /plumbus migrate generate.*plumbus migrate apply/s,
      );
    });

    it('passes when both lease columns exist', async () => {
      const db = { execute: vi.fn(async () => undefined) };
      await expect(assertFlowLeaseColumns(db as any)).resolves.toBeUndefined();
    });

    it('rethrows the original error for non-42703 failures', async () => {
      const otherError = Object.assign(new Error('connection refused'), {
        cause: Object.assign(new Error('econnrefused'), { code: 'ECONNREFUSED' }),
      });
      const db = { execute: vi.fn(async () => Promise.reject(otherError)) };
      await expect(assertFlowLeaseColumns(db as any)).rejects.toBe(otherError);
    });

    it('blocks pool start when columns are missing', async () => {
      const undefinedColumnError = Object.assign(new Error('Failed query'), {
        cause: Object.assign(new Error('column does not exist'), { code: '42703' }),
      });
      const db = { execute: vi.fn(async () => Promise.reject(undefinedColumnError)) };
      const pool = createWorkerPool(makePoolConfig({ db: db as any }));
      await expect(pool.start()).rejects.toThrow(/plumbus migrate/);
      expect(pool.isRunning).toBe(false);
    });
  });

  describe('flow trigger auto-registration', () => {
    it('registers a flow trigger consumer when flows have event triggers', async () => {
      const consumers = new ConsumerRegistry();
      const flows = new FlowRegistry();
      flows.register({
        name: 'testFlow',
        domain: 'test',
        input: { safeParse: () => ({ success: true, data: {} }) } as any,
        steps: [{ name: 'step1', type: 'capability', capability: 'test.testCap' }],
        trigger: { event: 'test.event_occurred' },
      } as any);

      createWorkerPool(makePoolConfig({ consumers, flows }));

      const matched = consumers.getConsumers('test.event_occurred');
      expect(matched.length).toBe(1);
      expect(matched[0]?.id).toBe('plumbus:flow-trigger');
    });

    it('routes a wait-only event once to tenant-scoped resume without starting a flow', async () => {
      const consumers = new ConsumerRegistry();
      const flows = new FlowRegistry();
      flows.register({
        name: 'approval',
        domain: 'test',
        input: z.object({}),
        steps: [
          { name: 'first', type: 'wait', event: 'test.approved' },
          { name: 'second', type: 'wait', event: 'test.approved' },
          { name: 'notify', type: 'eventEmit', event: 'test.done' },
        ],
      });
      createWorkerPool(makePoolConfig({ consumers, flows }));
      expect(consumers.getConsumers('test.done')).toHaveLength(0);
      const matched = consumers.getConsumers('test.approved');
      expect(matched).toHaveLength(1);
      await matched[0]?.handler({
        id: 'e1',
        eventType: 'test.approved',
        version: '1',
        actor: 'u1',
        tenantId: 't1',
        correlationId: 'c1',
        occurredAt: new Date(),
        payload: { approved: true },
      });
      expect(mockFlowEngine.resumeWaitingByEvent).toHaveBeenCalledExactlyOnceWith(
        'test.approved',
        { approved: true },
        { tenantId: 't1' },
      );
      expect(mockFlowEngine.start).not.toHaveBeenCalled();
    });

    it('skips the flow consumer when there are no triggers or waits', () => {
      const consumers = new ConsumerRegistry();
      const flows = new FlowRegistry();

      createWorkerPool(makePoolConfig({ consumers, flows }));

      expect(consumers.getAll().length).toBe(0);
    });
  });

  describe('flow poll runner concurrency and shutdown', () => {
    it('allows subsequent poll ticks to claim and run other flows while a slow step is in flight', async () => {
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      let slowStartedResolve!: () => void;
      const slowStarted = new Promise<void>((resolve) => {
        slowStartedResolve = resolve;
      });
      let fastDoneResolve!: () => void;
      const fastDone = new Promise<void>((resolve) => {
        fastDoneResolve = resolve;
      });

      const claimQueue = [
        [{ id: 'slow-1', leaseToken: 'tok-1' }],
        [{ id: 'fast-2', leaseToken: 'tok-2' }],
      ];
      mockFlowEngine.claimNext.mockImplementation(async () => claimQueue.shift() ?? []);
      mockFlowEngine.runNext.mockImplementation(async (id: string) => {
        if (id === 'slow-1') {
          slowStartedResolve();
          await slowGate;
          return { status: 'completed' };
        }
        if (id === 'fast-2') {
          fastDoneResolve();
          return { status: 'completed' };
        }
        return { status: 'completed' };
      });

      const db = {
        execute: vi.fn(async () => undefined),
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => ({
              limit: vi.fn(async () => []),
            })),
          })),
        })),
      };

      const pool = createWorkerPool(
        makePoolConfig({
          db: db as any,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          flowStopTimeoutMs: 500,
        }),
      );

      await pool.start();
      await slowStarted;
      // Fast flow must be claimed and completed on a subsequent tick while slow-1 is still running
      await fastDone;

      let stopped = false;
      const stopPromise = pool.stop().then(() => {
        stopped = true;
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(stopped).toBe(false);

      releaseSlow();
      await stopPromise;
      expect(stopped).toBe(true);
    });

    function flowDb() {
      return {
        execute: vi.fn(async () => undefined),
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => ({
              limit: vi.fn(async () => []),
            })),
          })),
        })),
      };
    }

    function makeLogger(): LoggerService & { warn: ReturnType<typeof vi.fn> } {
      return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as any;
    }

    it('returns within the bound when a non-cooperative step never finishes, abandoning it', async () => {
      let stepStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        stepStarted = resolve;
      });
      let claimed = false;
      mockFlowEngine.claimNext.mockImplementation(async () => {
        if (claimed) return [];
        claimed = true;
        return [{ id: 'stuck-1', leaseToken: 'tok-stuck' }];
      });
      // Never settles and ignores every abort signal.
      mockFlowEngine.runNext.mockImplementation(async () => {
        stepStarted();
        return new Promise<never>(() => {});
      });
      mockFlowEngine.abandonActiveSteps.mockReturnValue(['stuck-1']);
      const logger = makeLogger();
      const queue = makeQueue();
      const pool = createWorkerPool(
        makePoolConfig({
          db: flowDb() as any,
          queue,
          logger,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          flowStopTimeoutMs: 50,
        }),
      );
      await pool.start();
      expect(mockFlowEngine.resumeClaims).toHaveBeenCalled();
      await started;

      const startedAt = Date.now();
      await pool.stop();
      const elapsed = Date.now() - startedAt;

      // stopTimeout (50) + abandon grace (min(1000, 50)) plus scheduling slack.
      expect(elapsed).toBeLessThan(1_000);
      expect(mockFlowEngine.abandonActiveSteps).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('abandoned'),
        expect.objectContaining({ abandonedExecutionIds: ['stuck-1'], stopTimeoutMs: 50 }),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        'Abandoned flow steps are still running; shutting down without them',
        expect.anything(),
      );
      // Abandoned work is never finalized as failed nor released as completed by the runner.
      expect(mockFlowEngine.markFailedFromRunner).not.toHaveBeenCalled();
      expect(mockFlowEngine.releaseClaim).not.toHaveBeenCalled();
      expect(queue.close).toHaveBeenCalled();
      expect(pool.isRunning).toBe(false);
    });

    it('a step that honours the abandonment abort unwinds within the grace period', async () => {
      let stepStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        stepStarted = resolve;
      });
      let abort!: (err: Error) => void;
      let claimed = false;
      mockFlowEngine.claimNext.mockImplementation(async () => {
        if (claimed) return [];
        claimed = true;
        return [{ id: 'coop-1', leaseToken: 'tok-coop' }];
      });
      mockFlowEngine.runNext.mockImplementation(async () => {
        stepStarted();
        return new Promise<never>((_resolve, reject) => {
          abort = reject;
        });
      });
      mockFlowEngine.abandonActiveSteps.mockImplementation(() => {
        const err = new Error('abandoned');
        abort(err);
        return ['coop-1'];
      });
      const logger = makeLogger();
      const pool = createWorkerPool(
        makePoolConfig({
          db: flowDb() as any,
          logger,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          flowStopTimeoutMs: 50,
        }),
      );
      await pool.start();
      await started;
      await pool.stop();

      expect(mockFlowEngine.abandonActiveSteps).toHaveBeenCalledTimes(1);
      expect(logger.warn).not.toHaveBeenCalledWith(
        'Abandoned flow steps are still running; shutting down without them',
        expect.anything(),
      );
      // The runner's own error path ran (the mock engine decides whether it writes).
      expect(mockFlowEngine.releaseClaim).toHaveBeenCalledWith('coop-1', 'tok-coop');
    });

    it('a cooperative step that finishes before the timeout is not abandoned', async () => {
      let claimed = false;
      mockFlowEngine.claimNext.mockImplementation(async () => {
        if (claimed) return [];
        claimed = true;
        return [{ id: 'quick-1', leaseToken: 'tok-q' }];
      });
      let stepStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        stepStarted = resolve;
      });
      mockFlowEngine.runNext.mockImplementation(async () => {
        stepStarted();
        await new Promise((r) => setTimeout(r, 20));
        return { status: 'completed' };
      });
      const logger = makeLogger();
      const pool = createWorkerPool(
        makePoolConfig({
          db: flowDb() as any,
          logger,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          flowStopTimeoutMs: 2_000,
        }),
      );
      await pool.start();
      await started;
      await pool.stop();
      expect(mockFlowEngine.abandonActiveSteps).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith('Flow execution runner stopped');
    });

    it('abandons a non-cooperative event/job delivery and returns within the bound', async () => {
      const stuck = new Promise<void>(() => {}); // a delivery whose handler never returns
      mockEventWorker.inFlight.mockImplementation(() => [stuck]);
      mockEventWorker.abandonActive.mockImplementation(() => ['evt-stuck']);
      mockFlowEngine.abandonActiveSteps.mockImplementation(() => []);
      try {
        const logger = makeLogger();
        const queue = makeQueue();
        const pool = createWorkerPool(
          makePoolConfig({
            queue,
            logger,
            enableFlowRunner: false,
            flowStopTimeoutMs: 40,
            queuesDurable: true,
          }),
        );
        await pool.start();
        const startedAt = Date.now();
        await pool.stop();
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        // Intake stops before waiting; abandonment only after the timeout.
        expect(mockEventWorker.stop).toHaveBeenCalled();
        expect(mockEventWorker.abandonActive).toHaveBeenCalledTimes(1);
        expect(mockFlowEngine.abandonActiveSteps).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('deliveries did not finish'),
          expect.objectContaining({ abandonedEventIds: ['evt-stuck'], stopTimeoutMs: 40 }),
        );
        expect(logger.warn).toHaveBeenCalledWith(
          'Abandoned deliveries are still running; shutting down without them',
          expect.anything(),
        );
        expect(logger.warn).not.toHaveBeenCalledWith(
          expect.stringContaining('Flow steps did not finish'),
          expect.anything(),
        );
        expect(queue.close).toHaveBeenCalled();
        expect(pool.isRunning).toBe(false);
      } finally {
        mockEventWorker.inFlight.mockImplementation(() => []);
        mockEventWorker.abandonActive.mockImplementation(() => []);
      }
    });

    it('never abandons a delivery on a non-durable (in-memory) queue: waits for it past the timeout', async () => {
      // The in-memory queue never redelivers, so abandoning would lose the event or job.
      let done!: () => void;
      const delivery = new Promise<void>((resolve) => {
        done = resolve;
      });
      mockEventWorker.inFlight.mockImplementation(() => [delivery]);
      try {
        const logger = makeLogger();
        const queue = makeQueue();
        const pool = createWorkerPool(
          makePoolConfig({ queue, logger, enableFlowRunner: false, flowStopTimeoutMs: 30 }),
        );
        await pool.start();
        let stopped = false;
        const stopping = pool.stop().then(() => {
          stopped = true;
        });
        await new Promise((r) => setTimeout(r, 120));
        // Well past flowStopTimeoutMs: still waiting, nothing abandoned, queue not closed yet.
        expect(stopped).toBe(false);
        expect(mockEventWorker.abandonActive).not.toHaveBeenCalled();
        expect(queue.close).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('cannot redeliver'),
          expect.objectContaining({ stopTimeoutMs: 30 }),
        );
        done();
        await stopping;
        expect(mockEventWorker.stop).toHaveBeenCalled();
        expect(queue.close).toHaveBeenCalled();
        expect(pool.isRunning).toBe(false);
      } finally {
        mockEventWorker.inFlight.mockImplementation(() => []);
      }
    });

    it('a non-durable queue keeps delivering while flow steps finish (intake stops after)', async () => {
      let stepStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        stepStarted = resolve;
      });
      let finishStep!: () => void;
      let claimed = false;
      mockFlowEngine.claimNext.mockImplementation(async () => {
        if (claimed) return [];
        claimed = true;
        return [{ id: 'step-1', leaseToken: 'tok-1' }];
      });
      mockFlowEngine.runNext.mockImplementation(async () => {
        stepStarted();
        await new Promise<void>((resolve) => {
          finishStep = resolve;
        });
        return { status: 'completed' };
      });
      const pool = createWorkerPool(
        makePoolConfig({
          db: flowDb() as any,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          flowStopTimeoutMs: 2_000,
        }),
      );
      await pool.start();
      await started;
      const stopping = pool.stop();
      await vi.waitFor(() => expect(mockFlowEngine.pauseClaims).toHaveBeenCalled());
      // A job a running step enqueues is still delivered: the worker is still subscribed.
      expect(mockEventWorker.stop).not.toHaveBeenCalled();
      finishStep();
      await stopping;
      expect(mockEventWorker.stop).toHaveBeenCalled();
    });

    it.each([
      true,
      false,
    ])('closes the queue only after the running outbox poll settles (durable: %s)', async (queuesDurable) => {
      let finishPoll!: () => void;
      const poll = new Promise<void>((resolve) => {
        finishPoll = resolve;
      });
      mockDispatcher.inFlight.mockImplementation(() => [poll]);
      try {
        const queue = makeQueue();
        const pool = createWorkerPool(
          makePoolConfig({
            queue,
            queuesDurable,
            enableFlowRunner: false,
            flowStopTimeoutMs: 2_000,
          }),
        );
        await pool.start();
        const stopping = pool.stop();
        await vi.waitFor(() => expect(mockDispatcher.stop).toHaveBeenCalled());
        await new Promise((r) => setTimeout(r, 20));
        expect(queue.close).not.toHaveBeenCalled();
        finishPoll();
        await stopping;
        expect(queue.close).toHaveBeenCalled();
      } finally {
        mockDispatcher.inFlight.mockImplementation(() => []);
      }
    });

    it('does not abandon deliveries that finish before the timeout', async () => {
      let done!: () => void;
      const delivery = new Promise<void>((resolve) => {
        done = resolve;
      });
      mockEventWorker.inFlight.mockImplementation(() => [delivery]);
      try {
        const pool = createWorkerPool(
          makePoolConfig({ enableFlowRunner: false, flowStopTimeoutMs: 2_000 }),
        );
        await pool.start();
        setTimeout(done, 20);
        await pool.stop();
        expect(mockEventWorker.abandonActive).not.toHaveBeenCalled();
      } finally {
        mockEventWorker.inFlight.mockImplementation(() => []);
      }
    });

    it('pauses claims and hands back claimed-but-unstarted executions at shutdown', async () => {
      let stepStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        stepStarted = resolve;
      });
      let finishStep!: () => void;
      let claimed = false;
      mockFlowEngine.claimNext.mockImplementation(async () => {
        if (claimed) return [];
        claimed = true;
        return [
          { id: 'running-1', leaseToken: 'tok-1' },
          { id: 'queued-2', leaseToken: 'tok-2' },
        ];
      });
      mockFlowEngine.runNext.mockImplementation(async () => {
        stepStarted();
        await new Promise<void>((resolve) => {
          finishStep = resolve;
        });
        return { status: 'completed' };
      });
      const pool = createWorkerPool(
        makePoolConfig({
          db: flowDb() as any,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          flowStopTimeoutMs: 2_000,
          flowConcurrency: 1,
        }),
      );
      await pool.start();
      await started;
      const stopping = pool.stop();
      await vi.waitFor(() => expect(mockFlowEngine.pauseClaims).toHaveBeenCalled());
      expect(mockFlowEngine.releaseUnstartedClaims).toHaveBeenCalled();
      finishStep();
      await stopping;
      // The batch's second row never started: handed back in the database, not just in memory.
      expect(mockFlowEngine.releaseUnstartedClaim).toHaveBeenCalledWith('queued-2', 'tok-2');
      expect(mockFlowEngine.runNext).toHaveBeenCalledTimes(1);
      expect(mockFlowEngine.abandonActiveSteps).not.toHaveBeenCalled();
    });

    it('executes claimed flows with bounded concurrency and honors flowConcurrency limit', async () => {
      let claimed = false;
      mockFlowEngine.claimNext.mockImplementation(async () => {
        if (claimed) return [];
        claimed = true;
        return Array.from({ length: 6 }, (_, i) => ({
          id: `flow-${i}`,
          leaseToken: `tok-${i}`,
        }));
      });

      let inFlight = 0;
      let peakConcurrency = 0;
      const completed: string[] = [];
      let allDoneResolve!: () => void;
      const allDone = new Promise<void>((resolve) => {
        allDoneResolve = resolve;
      });

      mockFlowEngine.runNext.mockImplementation(async (id: string) => {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight -= 1;
        completed.push(id);
        if (completed.length === 6) allDoneResolve();
        return { status: 'completed' };
      });

      const pool = createWorkerPool(
        makePoolConfig({
          db: flowDb() as any,
          enableFlowRunner: true,
          flowPollIntervalMs: 60_000,
          flowConcurrency: 3,
        }),
      );
      await pool.start();
      await allDone;
      await pool.stop();

      expect(completed).toHaveLength(6);
      expect(peakConcurrency).toBe(3);
      expect(mockFlowEngine.releaseClaim).toHaveBeenCalledTimes(6);
    });

    describe('without flowConcurrency', () => {
      it('drains each cycle one at a time, claims a full batch, and lets cycles overlap', async () => {
        const batches = [
          ['a1', 'a2'],
          ['b1', 'b2'],
        ];
        const claimSizes: Array<number | undefined> = [];
        mockFlowEngine.claimNext.mockImplementation(async (size?: number) => {
          claimSizes.push(size);
          return (batches.shift() ?? []).map((id) => ({ id, leaseToken: `tok-${id}` }));
        });
        const running = new Map<string, () => void>();
        const order: string[] = [];
        mockFlowEngine.runNext.mockImplementation(async (id: string) => {
          order.push(id);
          await new Promise<void>((resolve) => running.set(id, resolve));
          running.delete(id);
          return { status: 'completed' };
        });
        const pool = createWorkerPool(
          makePoolConfig({ db: flowDb() as any, enableFlowRunner: true, flowPollIntervalMs: 10 }),
        );
        await pool.start();
        await vi.waitFor(() => expect([...running.keys()]).toEqual(['a1', 'b1']));
        await new Promise((r) => setTimeout(r, 30));
        // One per cycle, and a busy cycle does not hold back the next one.
        expect(order).toEqual(['a1', 'b1']);
        expect(claimSizes.every((size) => size === 50)).toBe(true);
        running.get('a1')?.();
        await vi.waitFor(() => expect(order).toEqual(['a1', 'b1', 'a2']));
        running.get('a2')?.();
        running.get('b1')?.();
        await vi.waitFor(() => expect(order).toHaveLength(4));
        running.get('b2')?.();
        await pool.stop();
      });
    });

    it('lowers flowConcurrency to half the PostgreSQL pool and warns', async () => {
      let claimed = false;
      mockFlowEngine.claimNext.mockImplementation(async (size?: number) => {
        if (claimed) return [];
        claimed = true;
        expect(size).toBe(5);
        return Array.from({ length: 5 }, (_, i) => ({ id: `p-${i}`, leaseToken: `tok-${i}` }));
      });
      mockFlowEngine.runNext.mockResolvedValue({ status: 'completed' });
      const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      const db = Object.assign(flowDb() as object, { $client: { options: { max: 10 } } });
      const pool = createWorkerPool(
        makePoolConfig({
          db: db as any,
          enableFlowRunner: true,
          flowPollIntervalMs: 60_000,
          flowConcurrency: 16,
          logger,
        }),
      );
      await pool.start();
      await vi.waitFor(() => expect(mockFlowEngine.runNext).toHaveBeenCalledTimes(5));
      await pool.stop();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('flowConcurrency'), {
        requested: 16,
        using: 5,
        poolMax: 10,
      });
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('refills freed slots without waiting for the next poll', async () => {
      const backlog = Array.from({ length: 6 }, (_, i) => ({ id: `r-${i}`, leaseToken: `t-${i}` }));
      mockFlowEngine.claimNext.mockImplementation(async (size?: number) =>
        backlog.splice(0, size ?? 50),
      );
      mockFlowEngine.runNext.mockResolvedValue({ status: 'completed' });
      const pool = createWorkerPool(
        makePoolConfig({
          db: flowDb() as any,
          enableFlowRunner: true,
          flowPollIntervalMs: 60_000,
          flowConcurrency: 2,
        }),
      );
      await pool.start();
      await vi.waitFor(() => expect(mockFlowEngine.runNext).toHaveBeenCalledTimes(6));
      await pool.stop();
    });

    it('reads flowConcurrency from config.workers when not set directly on poolConfig', async () => {
      let claimed = false;
      mockFlowEngine.claimNext.mockImplementation(async () => {
        if (claimed) return [];
        claimed = true;
        return Array.from({ length: 4 }, (_, i) => ({
          id: `cfg-flow-${i}`,
          leaseToken: `tok-${i}`,
        }));
      });

      let inFlight = 0;
      let peakConcurrency = 0;
      let completed = 0;
      let allDoneResolve!: () => void;
      const allDone = new Promise<void>((resolve) => {
        allDoneResolve = resolve;
      });

      mockFlowEngine.runNext.mockImplementation(async () => {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        await new Promise((r) => setTimeout(r, 20));
        inFlight -= 1;
        completed += 1;
        if (completed === 4) allDoneResolve();
        return { status: 'completed' };
      });

      const config = makeConfig();
      config.workers = { flowConcurrency: 2 };
      const pool = createWorkerPool(
        makePoolConfig({
          config,
          db: flowDb() as any,
          enableFlowRunner: true,
          flowPollIntervalMs: 60_000,
        }),
      );
      await pool.start();
      await allDone;
      await pool.stop();

      expect(completed).toBe(4);
      expect(peakConcurrency).toBe(2);
    });

    it('enforces flowConcurrency across overlapping poll cycles and caps claim batch sizes to free slots', async () => {
      const backlog = Array.from({ length: 5 }, (_, i) => ({
        id: `cross-cycle-${i}`,
        leaseToken: `tok-${i}`,
      }));
      const observedBatchLimits: number[] = [];
      mockFlowEngine.claimNext.mockImplementation(async (batchSize?: number) => {
        if (batchSize !== undefined) observedBatchLimits.push(batchSize);
        const take = batchSize ?? backlog.length;
        return backlog.splice(0, take);
      });

      let inFlight = 0;
      let peakConcurrency = 0;
      const completed: string[] = [];
      const releases: Array<() => void> = [];
      let allDoneResolve!: () => void;
      const allDone = new Promise<void>((resolve) => {
        allDoneResolve = resolve;
      });

      mockFlowEngine.runNext.mockImplementation(async (id: string) => {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        inFlight -= 1;
        completed.push(id);
        if (completed.length === 5) allDoneResolve();
        return { status: 'completed' };
      });

      const pool = createWorkerPool(
        makePoolConfig({
          db: flowDb() as any,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          flowClaimBatchSize: 50,
          flowConcurrency: 2,
        }),
      );
      await pool.start();

      // Wait for first 2 flows to start, then let multiple poll intervals elapse while saturated
      await vi.waitFor(() => expect(releases).toHaveLength(2));
      await new Promise((r) => setTimeout(r, 40));
      // Saturated: no second claim should have happened yet
      expect(observedBatchLimits).toEqual([2]);
      expect(peakConcurrency).toBe(2);

      // Release 1 flow: next poll must claim at most 1 (the 1 freed slot)
      releases.shift()?.();
      await vi.waitFor(() => expect(observedBatchLimits).toEqual([2, 1]));
      expect(peakConcurrency).toBe(2);

      // Release remaining flows as they arrive until all 5 complete
      while (completed.length < 5) {
        const next = releases.shift();
        if (next) next();
        else await new Promise((r) => setTimeout(r, 5));
      }
      await allDone;
      await pool.stop();

      expect(completed).toHaveLength(5);
      expect(peakConcurrency).toBe(2);
      expect(Math.max(...observedBatchLimits)).toBeLessThanOrEqual(2);
    });

    it('shares flowConcurrency across polled flows and queue wakes, and uses slots freed during sweepFailedFlows', async () => {
      // Part 1: queue wake waits when polled flow occupies the only slot (flowConcurrency: 1)
      let pollClaimed = false;
      mockFlowEngine.claimNext.mockImplementation(async () => {
        if (pollClaimed) return [];
        pollClaimed = true;
        return [{ id: 'polled-1', leaseToken: 'tok-p1' }];
      });
      const claimExecMock = vi.fn(async (id: string) => ({
        id,
        leaseToken: `tok-${id}`,
      }));
      (mockFlowEngine as Record<string, unknown>).claimExecution = claimExecMock;

      let inFlight = 0;
      let peakConcurrency = 0;
      let finishPolled!: () => void;
      let polledStarted!: () => void;
      const polledStartedPromise = new Promise<void>((resolve) => {
        polledStarted = resolve;
      });
      let wakeFinished!: () => void;
      const wakeFinishedPromise = new Promise<void>((resolve) => {
        wakeFinished = resolve;
      });

      mockFlowEngine.runNext.mockImplementation(async (id: string) => {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        if (id === 'polled-1') {
          polledStarted();
          await new Promise<void>((resolve) => {
            finishPolled = resolve;
          });
        } else {
          await new Promise((r) => setTimeout(r, 10));
          wakeFinished();
        }
        inFlight -= 1;
        return { status: 'completed' };
      });

      let flowQueueHandler: ((env: { eventType: string }) => Promise<void>) | undefined;
      const flowsQueue: EventQueue = {
        publish: vi.fn(async () => {}),
        subscribe: vi.fn((fn) => {
          flowQueueHandler = fn as (env: { eventType: string }) => Promise<void>;
          return () => {
            flowQueueHandler = undefined;
          };
        }),
        close: vi.fn(async () => {}),
      };

      const pool = createWorkerPool(
        makePoolConfig({
          db: flowDb() as any,
          flowsQueue,
          enableFlowRunner: true,
          flowPollIntervalMs: 60_000,
          flowConcurrency: 1,
        }),
      );
      await pool.start();
      await polledStartedPromise;

      // Deliver a queue wake while polled-1 is still occupying the single slot
      const wakePromise = flowQueueHandler?.({ eventType: 'flow.step.woken-1' });
      await new Promise((r) => setTimeout(r, 25));
      expect(claimExecMock).not.toHaveBeenCalled();
      expect(peakConcurrency).toBe(1);

      // Releasing polled-1 immediately grants the slot to the waiting queue wake
      finishPolled();
      await wakeFinishedPromise;
      await wakePromise;
      await pool.stop();

      expect(claimExecMock).toHaveBeenCalledWith('woken-1');
      expect(peakConcurrency).toBe(1);

      // Part 2: slots freed during sweepFailedFlows start all newly claimed rows immediately
      mockFlowEngine.claimNext.mockReset();
      mockFlowEngine.runNext.mockReset();
      const firstBatchFinishers: Array<() => void> = [];
      let secondBatchStarted = 0;
      let secondBatchDone!: () => void;
      const secondBatchDonePromise = new Promise<void>((resolve) => {
        secondBatchDone = resolve;
      });
      let sweepCount = 0;
      const sweepDb = {
        ...flowDb(),
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => ({
              limit: vi.fn(async () => {
                sweepCount += 1;
                if (sweepCount === 2) {
                  // Free the remaining 2 first-batch flows while sweepFailedFlows is awaiting
                  while (firstBatchFinishers.length > 0) {
                    firstBatchFinishers.shift()?.();
                  }
                  await new Promise((r) => setTimeout(r, 5));
                }
                return [];
              }),
            })),
          })),
        })),
      };
      let cycleNum = 0;
      mockFlowEngine.claimNext.mockImplementation(async (batchSize?: number) => {
        cycleNum += 1;
        if (cycleNum === 1) {
          return [
            { id: 's1-0', leaseToken: 't0' },
            { id: 's1-1', leaseToken: 't1' },
            { id: 's1-2', leaseToken: 't2' },
          ];
        }
        if (cycleNum === 2) {
          return Array.from({ length: batchSize ?? 0 }, (_, i) => ({
            id: `s2-${i}`,
            leaseToken: `t2-${i}`,
          }));
        }
        return [];
      });
      mockFlowEngine.runNext.mockImplementation(async (id: string) => {
        if (id.startsWith('s1-')) {
          await new Promise<void>((resolve) => {
            firstBatchFinishers.push(resolve);
          });
          return { status: 'completed' };
        }
        secondBatchStarted += 1;
        if (secondBatchStarted === 3) secondBatchDone();
        await new Promise((r) => setTimeout(r, 10));
        return { status: 'completed' };
      });

      const pool2 = createWorkerPool(
        makePoolConfig({
          db: sweepDb as any,
          enableFlowRunner: true,
          flowPollIntervalMs: 15,
          deadLetterSweepIntervalMs: 0,
          flowConcurrency: 3,
        }),
      );
      await pool2.start();
      await vi.waitFor(() => expect(firstBatchFinishers).toHaveLength(3));
      // Finish 1 of the 3 so the next poll enters sweepFailedFlows (which frees the other 2)
      firstBatchFinishers.shift()?.();
      await secondBatchDonePromise;
      await pool2.stop();
      expect(secondBatchStarted).toBe(3);
    });

    it('hands back queued flows past flowConcurrency on graceful stop while active ones finish', async () => {
      let activeStartedCount = 0;
      let twoStartedResolve!: () => void;
      const twoStarted = new Promise<void>((resolve) => {
        twoStartedResolve = resolve;
      });
      const finishers: Array<() => void> = [];
      let claimed = false;
      mockFlowEngine.claimNext.mockImplementation(async () => {
        if (claimed) return [];
        claimed = true;
        return [
          { id: 'active-1', leaseToken: 'tok-1' },
          { id: 'active-2', leaseToken: 'tok-2' },
          { id: 'queued-3', leaseToken: 'tok-3' },
          { id: 'queued-4', leaseToken: 'tok-4' },
        ];
      });
      mockFlowEngine.runNext.mockImplementation(async () => {
        activeStartedCount += 1;
        if (activeStartedCount === 2) twoStartedResolve();
        await new Promise<void>((resolve) => {
          finishers.push(resolve);
        });
        return { status: 'completed' };
      });

      const pool = createWorkerPool(
        makePoolConfig({
          db: flowDb() as any,
          enableFlowRunner: true,
          flowPollIntervalMs: 60_000,
          flowStopTimeoutMs: 2_000,
          flowConcurrency: 2,
        }),
      );
      await pool.start();
      await twoStarted;
      const stopping = pool.stop();
      await vi.waitFor(() => expect(mockFlowEngine.pauseClaims).toHaveBeenCalled());
      for (const finish of finishers) finish();
      await stopping;

      expect(mockFlowEngine.runNext).toHaveBeenCalledTimes(2);
      expect(mockFlowEngine.releaseUnstartedClaim).toHaveBeenCalledWith('queued-3', 'tok-3');
      expect(mockFlowEngine.releaseUnstartedClaim).toHaveBeenCalledWith('queued-4', 'tok-4');
      expect(mockFlowEngine.abandonActiveSteps).not.toHaveBeenCalled();
    });

    it('isolates errors in concurrent flows without failing siblings or leaking claims', async () => {
      let claimed = false;
      mockFlowEngine.claimNext.mockImplementation(async () => {
        if (claimed) return [];
        claimed = true;
        return [
          { id: 'ok-1', leaseToken: 'tok-1' },
          { id: 'boom-2', leaseToken: 'tok-2' },
          { id: 'ok-3', leaseToken: 'tok-3' },
        ];
      });
      const completed: string[] = [];
      let doneCount = 0;
      let allSettledResolve!: () => void;
      const allSettled = new Promise<void>((resolve) => {
        allSettledResolve = resolve;
      });
      mockFlowEngine.runNext.mockImplementation(async (id: string) => {
        await new Promise((r) => setTimeout(r, 10));
        if (id === 'boom-2') {
          doneCount += 1;
          if (doneCount === 3) allSettledResolve();
          throw new Error('DB connection dropped');
        }
        completed.push(id);
        doneCount += 1;
        if (doneCount === 3) allSettledResolve();
        return { status: 'completed' };
      });

      const logger = makeLogger();
      const pool = createWorkerPool(
        makePoolConfig({
          db: flowDb() as any,
          logger,
          enableFlowRunner: true,
          flowPollIntervalMs: 60_000,
          flowConcurrency: 3,
        }),
      );
      await pool.start();
      await allSettled;
      await pool.stop();

      expect(completed.sort()).toEqual(['ok-1', 'ok-3']);
      expect(mockFlowEngine.markFailedFromRunner).toHaveBeenCalledWith(
        'boom-2',
        expect.any(Error),
        'tok-2',
      );
      expect(mockFlowEngine.releaseClaim).toHaveBeenCalledWith('ok-1', 'tok-1');
      expect(mockFlowEngine.releaseClaim).toHaveBeenCalledWith('boom-2', 'tok-2');
      expect(mockFlowEngine.releaseClaim).toHaveBeenCalledWith('ok-3', 'tok-3');
    });

    it('does not hang when closing the queue never settles', async () => {
      const queue = makeQueue();
      vi.mocked(queue.close).mockImplementation(() => new Promise<void>(() => {}));
      const logger = makeLogger();
      const pool = createWorkerPool(
        makePoolConfig({ queue, logger, enableFlowRunner: false, flowStopTimeoutMs: 30 }),
      );
      await pool.start();
      const startedAt = Date.now();
      await pool.stop();
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(logger.warn).toHaveBeenCalledWith(
        'Queue did not close before the shutdown timeout',
        expect.objectContaining({ stopTimeoutMs: 30 }),
      );
    });

    it('bounds pending job recovery wait during shutdown when broker publish hangs', async () => {
      const capabilities = new CapabilityRegistry();
      capabilities.register({
        name: 'slowJob',
        kind: 'job',
        domain: 'jobs',
        description: 'Slow job',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { public: true },
        handler: async () => ({ ok: true }),
      } as CapabilityContract);

      let publishStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        publishStarted = resolve;
      });
      const jobsQueue: EventQueue = {
        publish: vi.fn(() => {
          publishStarted();
          return new Promise<void>(() => {});
        }),
        subscribe: vi.fn(() => () => {}),
        close: vi.fn(async () => {}),
      };
      const db = {
        execute: vi.fn().mockResolvedValue([
          {
            id: 'hung-job-1',
            capability_domain: 'jobs',
            capability_name: 'slowJob',
            input_json: {},
            auth_snapshot_json: { userId: 'u1' },
            tenant_id: null,
            correlation_id: 'corr-1',
            source: 'http',
            created_at: new Date(),
            dispatch_attempts: 0,
          },
        ]),
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue({ rowCount: 1 }) }),
        }),
        select: vi.fn(() => emptyQuery()),
      };
      const logger = makeLogger();
      const pool = createWorkerPool(
        makePoolConfig({
          db: db as any,
          jobsQueue,
          capabilities,
          logger,
          enableFlowRunner: false,
          flowStopTimeoutMs: 40,
        }),
      );

      await pool.start();
      await started;
      const stopStart = Date.now();
      await pool.stop();
      expect(Date.now() - stopStart).toBeLessThan(1_000);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Pending job publication recovery did not finish'),
        expect.objectContaining({ stopTimeoutMs: 40 }),
      );
      expect(pool.isRunning).toBe(false);
    });

    it('gates immediate drain loops on queuesDurable for both outbox dispatcher and pending job recovery', async () => {
      createWorkerPool(makePoolConfig({ queuesDurable: false }));
      expect(vi.mocked(createOutboxDispatcher)).toHaveBeenLastCalledWith(
        expect.objectContaining({ drainWhileFull: false }),
      );

      createWorkerPool(makePoolConfig({ queuesDurable: true }));
      expect(vi.mocked(createOutboxDispatcher)).toHaveBeenLastCalledWith(
        expect.objectContaining({ drainWhileFull: true }),
      );

      // Verify non-durable job recovery does NOT immediately drain full batches back-to-back.
      const capabilities = new CapabilityRegistry();
      capabilities.register({
        name: 'batchJob',
        kind: 'job',
        domain: 'jobs',
        description: 'Batch job',
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { public: true },
        handler: async () => ({ ok: true }),
      } as CapabilityContract);

      const fullBatch = Array.from({ length: 50 }, (_, i) => ({
        id: `batch-job-${i}`,
        capability_domain: 'jobs',
        capability_name: 'batchJob',
        input_json: {},
        auth_snapshot_json: { userId: 'u1' },
        tenant_id: null,
        correlation_id: `corr-${i}`,
        source: 'http',
        created_at: new Date(),
        dispatch_attempts: 0,
      }));
      const execute = vi.fn().mockResolvedValue(fullBatch);
      const db = {
        execute,
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue({ rowCount: 50 }),
          }),
        }),
        select: vi.fn(() => emptyQuery()),
      };
      const jobsQueue: EventQueue = {
        publish: vi.fn(async () => {}),
        publishMany: vi.fn(async () => {}),
        subscribe: vi.fn(() => () => {}),
        close: vi.fn(async () => {}),
      };

      const pool = createWorkerPool(
        makePoolConfig({
          db: db as any,
          jobsQueue,
          capabilities,
          enableFlowRunner: false,
          queuesDurable: false,
        }),
      );
      await pool.start();
      await new Promise((r) => setTimeout(r, 40));
      await pool.stop();

      // Only 1 recovery call ran on startup (no back-to-back immediate drain on non-durable queue).
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it('reserves flowConcurrency slots before awaiting claimNext so concurrent queue wakes cannot oversubscribe', async () => {
      let resolveClaim!: (rows: Array<{ id: string; leaseToken: string }>) => void;
      const claimStarted = new Promise<void>((resolve) => {
        mockFlowEngine.claimNext.mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolveClaim = res;
              resolve();
            }),
        );
      });
      mockFlowEngine.claimNext.mockResolvedValue([]);

      let active = 0;
      let peakActive = 0;
      let releaseFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        mockFlowEngine.runNext.mockImplementation(async (id: string) => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          try {
            if (id === 'poll-1') {
              resolve();
              await new Promise<void>((r) => {
                releaseFirst = r;
              });
            } else {
              await new Promise((r) => setTimeout(r, 15));
            }
            return { status: 'completed' };
          } finally {
            active -= 1;
          }
        });
      });

      mockFlowEngine.claimExecution.mockImplementation(async (id: string) => ({
        id,
        leaseToken: `tok-${id}`,
      }));

      let wakeHandler: ((envelope: { eventType: string }) => Promise<void>) | undefined;
      const flowsQueue: EventQueue = {
        publish: vi.fn(async () => {}),
        subscribe: vi.fn((h: any) => {
          wakeHandler = h;
          return () => {};
        }),
        close: vi.fn(async () => {}),
      };
      const db = {
        execute: vi.fn(async () => undefined),
        select: vi.fn(() => emptyQuery()),
      };

      const pool = createWorkerPool(
        makePoolConfig({
          db: db as any,
          flowsQueue,
          enableFlowRunner: true,
          flowConcurrency: 1,
          flowPollIntervalMs: 5_000,
          flowStopTimeoutMs: 500,
        }),
      );

      await pool.start();
      await claimStarted;

      // Deliver a queue wake WHILE claimNext() is still awaiting the database.
      // Because poll reserved the single slot before awaiting claimNext(), the
      // queue wake must NOT claim or run until poll-1 completes and releases it.
      const wakePromise = wakeHandler?.({ eventType: 'flow.step.wake-2' });
      await new Promise((r) => setTimeout(r, 15));
      expect(mockFlowEngine.claimExecution).not.toHaveBeenCalled();

      resolveClaim([{ id: 'poll-1', leaseToken: 'tok-poll-1' }]);
      await firstStarted;
      await new Promise((r) => setTimeout(r, 15));
      expect(mockFlowEngine.claimExecution).not.toHaveBeenCalled();
      expect(peakActive).toBe(1);

      releaseFirst();
      await wakePromise;
      expect(mockFlowEngine.claimExecution).toHaveBeenCalledWith('wake-2');
      expect(peakActive).toBe(1);

      await pool.stop();
    });
  });

  describe('dead-letter sweep throttling', () => {
    it.each([
      [undefined, 5],
      [60_000, 1],
    ])('sweeps every poll cycle unless throttled (interval: %s)', async (deadLetterSweepIntervalMs, sweeps) => {
      const db = makeDb();
      const pool = createWorkerPool(
        makePoolConfig({
          db,
          enableDispatcher: false,
          enableEventWorker: false,
          enableScheduler: false,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          ...(deadLetterSweepIntervalMs !== undefined ? { deadLetterSweepIntervalMs } : {}),
        }),
      );

      await pool.start();
      await vi.waitFor(() =>
        expect(mockFlowEngine.claimNext.mock.calls.length).toBeGreaterThanOrEqual(5),
      );
      await pool.stop();

      if (sweeps === 1) expect(db.select).toHaveBeenCalledTimes(1);
      else expect(db.select.mock.calls.length).toBeGreaterThanOrEqual(sweeps);
    });

    it('sweeps again after deadLetterSweepIntervalMs elapses and supports 0 for every-tick sweeping', async () => {
      const db = makeDb();
      const pool = createWorkerPool(
        makePoolConfig({
          db,
          enableDispatcher: false,
          enableEventWorker: false,
          enableScheduler: false,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          deadLetterSweepIntervalMs: 35,
        }),
      );

      await pool.start();
      await vi.waitFor(() => expect(db.select.mock.calls.length).toBeGreaterThanOrEqual(2));
      await pool.stop();

      const claims = mockFlowEngine.claimNext.mock.calls.length;
      const sweeps = db.select.mock.calls.length;
      expect(sweeps).toBeGreaterThanOrEqual(2);
      expect(sweeps).toBeLessThan(claims);

      // Restarting resets the throttle so tick #1 of the new run sweeps immediately
      db.select.mockClear();
      await pool.start();
      await vi.waitFor(() => expect(db.select).toHaveBeenCalledTimes(1));
      await pool.stop();

      // deadLetterSweepIntervalMs: 0 sweeps on every cycle
      mockFlowEngine.claimNext.mockClear();
      const everyTickDb = makeDb();
      const everyTickPool = createWorkerPool(
        makePoolConfig({
          db: everyTickDb,
          enableDispatcher: false,
          enableEventWorker: false,
          enableScheduler: false,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          deadLetterSweepIntervalMs: 0,
        }),
      );
      await everyTickPool.start();
      await vi.waitFor(() =>
        expect(everyTickDb.select.mock.calls.length).toBeGreaterThanOrEqual(3),
      );
      await everyTickPool.stop();
      expect(everyTickDb.select.mock.calls.length).toBeGreaterThanOrEqual(3);
    });

    it('retries sweep on the next tick when a transient sweep error occurs', async () => {
      let attempt = 0;
      const db = {
        execute: vi.fn(async () => undefined),
        select: vi.fn(() => {
          attempt++;
          if (attempt === 1) {
            throw new Error('transient db glitch');
          }
          return emptyQuery();
        }),
      };
      const logger: LoggerService = {
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };
      const pool = createWorkerPool(
        makePoolConfig({
          db: db as any,
          logger,
          enableDispatcher: false,
          enableEventWorker: false,
          enableScheduler: false,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          deadLetterSweepIntervalMs: 60_000,
        }),
      );

      await pool.start();
      await vi.waitFor(() => expect(db.select.mock.calls.length).toBeGreaterThanOrEqual(2));
      await vi.waitFor(() =>
        expect(mockFlowEngine.claimNext.mock.calls.length).toBeGreaterThanOrEqual(3),
      );
      await pool.stop();

      // Attempt 1 failed, attempt 2 succeeded and then throttled subsequent ticks
      expect(db.select).toHaveBeenCalledTimes(2);
    });

    it('continues draining on consecutive cycles when a sweep returns a full 100-row batch, then throttles once drained', async () => {
      let sweepNum = 0;
      const makeRow = (i: number) => ({
        id: `exec-${i}`,
        flowName: 'f',
        input: {},
        state: {},
        stepHistory: [],
        lastError: 'err',
        retryCount: 3,
        actor: 'u',
        tenantId: 't',
        correlationId: 'c',
        triggerEventId: null,
        createdAt: new Date(),
        completedAt: new Date(),
      });
      const db = {
        execute: vi.fn(async () => undefined),
        select: vi.fn(() => ({
          from: () => ({
            where: () => ({
              limit: async () => {
                sweepNum += 1;
                // Cycle 1 returns a full batch of 100 -> must NOT throttle cycle 2.
                // Cycle 2 returns 2 (< 100) -> backlog drained, must throttle cycle 3+.
                if (sweepNum === 1) return Array.from({ length: 100 }, (_, i) => makeRow(i));
                if (sweepNum === 2) return [makeRow(100), makeRow(101)];
                return [];
              },
            }),
          }),
        })),
        insert: vi.fn(() => ({
          values: () => ({
            onConflictDoNothing: async () => undefined,
          }),
        })),
      };
      const pool = createWorkerPool(
        makePoolConfig({
          db: db as any,
          enableDispatcher: false,
          enableEventWorker: false,
          enableScheduler: false,
          enableFlowRunner: true,
          flowPollIntervalMs: 10,
          deadLetterSweepIntervalMs: 60_000,
        }),
      );

      await pool.start();
      await vi.waitFor(() =>
        expect(mockFlowEngine.claimNext.mock.calls.length).toBeGreaterThanOrEqual(5),
      );
      await pool.stop();

      // Full batch on cycle 1 immediately swept cycle 2; partial batch on cycle 2 engaged the 60s throttle
      expect(db.select).toHaveBeenCalledTimes(2);
    });
  });
});
