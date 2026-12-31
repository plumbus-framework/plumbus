import type { EventDeadLetterInfo, EventDeliveryOptions } from '../events/index.js';
import { sweepFailedFlows } from '../flows/index.js';
import { createJobDispatchService, publishPendingJobs } from '../jobs/index.js';
// ── Worker Process Bootstrap ──
// Separate process that starts background workers:
// outbox dispatcher, event delivery worker, flow step executor,
// flow scheduler. Handles graceful shutdown.

import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { createAuditService } from '../audit/service.js';
import { resolveEncryptionKey } from '../data/field-encryption.js';
import type { EntityRegistry } from '../data/registry.js';
import type { ConsumerRegistry } from '../events/consumer-registry.js';
import type { DispatcherConfig } from '../events/dispatcher.js';
import { createOutboxDispatcher } from '../events/dispatcher.js';
import { createEventEmitter } from '../events/emitter.js';
import { createIdempotencyService } from '../events/idempotency.js';
import type { EventQueue, RedisClient } from '../events/queue.js';
import type { EventRegistry } from '../events/registry.js';
import type { WorkerConfig } from '../events/worker.js';
import { createEventWorker } from '../events/worker.js';
import {
  type CapabilityErrorInfo,
  fireCapabilityErrorHook,
} from '../execution/capability-error-hook.js';
import { buildCapabilityRuntimeDeps } from '../execution/capability-invocation.js';
import type { CapabilityRegistry } from '../execution/capability-registry.js';
import { wireContextDependencies } from '../execution/context-deps.js';
import { createExecutionContext } from '../execution/context-factory.js';
import { createTransactionLimit } from '../execution/transaction-limit.js';
import type { FlowEngineConfig } from '../flows/engine.js';
import { createFlowEngine, generateWorkerId } from '../flows/engine.js';
import { createFlowDelayedPromoter, scheduleDelayedFlowWake } from '../flows/flow-delayed.js';
import { createFlowService } from '../flows/flow-service.js';
import type { FlowRegistry } from '../flows/registry.js';
import type { SchedulerConfig } from '../flows/scheduler.js';
import { createFlowScheduler } from '../flows/scheduler.js';
import { FlowStatus } from '../flows/state-machine.js';
import { createFlowStepConsumer } from '../flows/step-consumer.js';
import type { StepExecutorDeps } from '../flows/step-executor.js';
import { createFlowTriggerHandler } from '../flows/triggers.js';
import type { PlumbusMetrics } from '../observability/metrics.js';
import { registerCapabilityConsumers } from '../runtime/register-consumers.js';
import type { AuditService } from '../types/audit.js';
import type { PlumbusConfig } from '../types/config.js';
import type { AIService, DataService, LoggerService } from '../types/context.js';
import type { PlumbusErrorLike } from '../types/errors.js';
import type { AuthContext } from '../types/security.js';

// ── Error description helper ──
// Drizzle wraps the underlying driver error in `cause`, and its own `message`
// is just the literal SQL with a "Failed query:" prefix. Without the cause
// the worker logs hide the actual Postgres failure (missing column, broken
// constraint, etc.), which makes operational issues — especially schema drift
// after an `@plumbus/core` upgrade — extremely hard to diagnose.
//
// We pull out fields that postgres-js exposes on its error objects (code,
// detail, hint, position, where, schema, table, column, constraint, routine)
// in addition to the cause's own message, and surface them as a structured
// log payload alongside the original error message.
function describeError(err: unknown): Record<string, unknown> {
  if (!(err instanceof Error)) {
    return { error: String(err) };
  }

  const out: Record<string, unknown> = { error: err.message };

  const cause = (err as { cause?: unknown }).cause;
  if (cause instanceof Error) {
    out.causeMessage = cause.message;
    const pgFields = [
      'code',
      'detail',
      'hint',
      'position',
      'where',
      'schema',
      'table',
      'column',
      'constraint',
      'routine',
      'severity',
    ] as const;
    const pg: Record<string, unknown> = {};
    for (const k of pgFields) {
      const v = (cause as unknown as Record<string, unknown>)[k];
      if (v !== undefined && v !== null && v !== '') pg[k] = v;
    }
    if (Object.keys(pg).length > 0) out.pg = pg;
  } else if (cause !== undefined) {
    out.cause = String(cause);
  }

  return out;
}

// ── Flow step capability errors ──
// buildStepDeps names the capability on a failure that came from executeCapability;
// unknown names and rejected job targets carry no name and are not reported.
// An aborted step (flow cancelled or lease lost) is discarded by the engine, so
// its failure is not reported either.
function withCapabilityErrorHook(
  stepDeps: StepExecutorDeps,
  hook: WorkerPoolConfig['onCapabilityError'],
  db: PostgresJsDatabase,
): StepExecutorDeps {
  if (!hook) return stepDeps;
  return {
    ...stepDeps,
    executeCapability: async (capabilityName, ctx, input) => {
      const result = await stepDeps.executeCapability(capabilityName, ctx, input);
      if (!result.success && result.capability && !ctx.signal?.aborted) {
        const error = result.error as PlumbusErrorLike;
        fireCapabilityErrorHook(hook, {
          capabilityName: result.capability.name,
          domain: result.capability.domain,
          errorCode: error.code,
          errorMessage: error.message,
          metadata: error.metadata,
          userId: ctx.auth.userId,
          tenantId: ctx.auth.tenantId,
          db,
          source: 'flow',
        });
      }
      return result;
    },
  };
}

// ── Lease-column preflight ──
//
// 0.3.0 added `lease_owner` and `lease_expires_at` columns to flow_executions
// to support lease-based claiming across workers. If a consumer upgrades
// `@plumbus/core` but forgets to run `plumbus migrate generate` +
// `plumbus migrate apply`, the first claim-cycle UPDATE fails with PG error
// 42703 (undefined_column) deep inside drizzle, producing logs that don't
// point at the real fix. This probe runs one cheap `LIMIT 0` SELECT against
// those columns and rethrows a clear, actionable error when they're missing.
//
// Exported for direct testing.
export async function assertFlowLeaseColumns(db: PostgresJsDatabase): Promise<void> {
  try {
    await db.execute(
      sql`SELECT lease_owner, lease_expires_at, lease_token, wait_kind FROM flow_executions LIMIT 0`,
    );
  } catch (err) {
    const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
    const pgCode =
      cause && typeof cause === 'object' && 'code' in cause
        ? (cause as { code?: unknown }).code
        : undefined;
    if (pgCode === '42703') {
      throw new Error(
        'Plumbus stabilization requires migrated flow_executions (lease_owner, lease_expires_at, lease_token, wait_kind).\n' +
          'Run `plumbus migrate generate` then `plumbus migrate apply` before starting workers.',
      );
    }
    throw err;
  }
}

// ── Worker Pool Config ──

export interface WorkerPoolConfig {
  eventDelivery?: EventDeliveryOptions;
  onEventDeadLetter?: (info: EventDeadLetterInfo) => void | Promise<void>;
  /** Plumbus framework config */
  config: PlumbusConfig;
  /** Database connection */
  db: PostgresJsDatabase;
  /** Events queue (outbox dispatcher + domain event delivery) */
  queue: EventQueue;
  /** Jobs queue (async kind: 'job' capabilities). Defaults to queue when omitted. */
  jobsQueue?: EventQueue;
  /** Flows queue (step wake notifications). Defaults to queue when omitted. */
  flowsQueue?: EventQueue;
  /** When true, flow poll loop runs at reconciliation interval (queue handles immediate wake). */
  queuesDurable?: boolean;
  /** Close all queue backends (e.g. shared Redis connection). */
  onQueuesClose?: () => Promise<void>;
  /** Redis client for delayed flow promotion (durable deployments). */
  redisClient?: RedisClient;
  /** Flows queue Redis prefix for delayed sorted set. */
  flowsPrefix?: string;
  /** Refresh queue depth gauges (durable deployments). */
  refreshQueueDepths?: () => Promise<void>;
  /** Enqueue a flow step wake after flow start/trigger (optional). */
  onFlowStepEnqueue?: (executionId: string, correlationId?: string) => Promise<void>;
  /** Capability registry for auto consumer registration. */
  capabilities?: CapabilityRegistry;
  /** Entity registry for auto consumer registration. */
  entities?: EntityRegistry;
  /** Sync MCP task status when MCP-sourced jobs complete (optional @plumbus/mcp). */
  onMcpJobComplete?: (
    jobId: string,
    result: 'completed' | 'failed',
    payload?: unknown,
    error?: unknown,
  ) => Promise<void>;
  /** Consumer registry */
  consumers: ConsumerRegistry;
  /** Flow registry */
  flows: FlowRegistry;
  /** Step executor dependencies (capability invoker + condition evaluator) */
  stepDeps: StepExecutorDeps;
  /** Optional audit service for flow execution audit trail */
  audit?: AuditService;
  /** Optional logger */
  logger?: LoggerService;
  /** Runtime metrics (optional — wired to worker /metrics endpoint). */
  metrics?: PlumbusMetrics;
  /** Outbox poll interval ms (default: 1000) */
  outboxPollIntervalMs?: number;
  /** Scheduler poll interval ms (default: 60000) */
  schedulerPollIntervalMs?: number;
  /** Most runs a `catch-up` schedule starts per poll (default: `config.workers.scheduleMaxCatchUp`, else 3) */
  scheduleMaxCatchUp?: number;
  /** Flow execution poll interval ms (default: 1000) */
  flowPollIntervalMs?: number;
  /**
   * Minimum interval in milliseconds between crash-recovery dead-letter sweeps
   * in the flow runner loop (`sweepFailedFlows`). `failFlow()` already writes
   * dead-letter rows inline; sweeping is a periodic crash-recovery safety net.
   * Runs on the first poll cycle and at most once per interval thereafter.
   * Default: 0 (every poll cycle).
   */
  deadLetterSweepIntervalMs?: number;
  /** Whether to start the outbox dispatcher (default: true) */
  enableDispatcher?: boolean;
  /** Whether to start the event worker (default: true) */
  enableEventWorker?: boolean;
  /** Whether to start the flow scheduler (default: true) */
  enableScheduler?: boolean;
  /** Whether to run flow execution worker loop (default: true) */
  enableFlowRunner?: boolean;
  /** Optional AI service for capability steps that use AI */
  aiService?: AIService;
  /** Optional data service factory for capability steps that access data */
  createDataService?: (auth?: AuthContext) => DataService;
  /** Optional event registry for capability steps that emit events */
  eventRegistry?: EventRegistry;
  /** Called when a flow fails permanently (after retries exhausted). */
  onFlowError?: FlowEngineConfig['onFlowError'];
  /**
   * Called when a flow step, job, or event handler capability returns a non-success
   * result. Fire-and-forget: hook errors are logged and never change retries or
   * failure handling. Flow steps are reported when `stepDeps` comes from `buildStepDeps`;
   * jobs and event handlers when the pool registers their consumers (`capabilities`,
   * `entities` and `eventRegistry` set).
   */
  onCapabilityError?: (info: CapabilityErrorInfo) => void | Promise<void>;
  /** Lease duration in milliseconds for flow execution claims. Default: 300,000 (5 min). */
  flowLeaseDurationMs?: number;
  /** Heartbeat interval in milliseconds for extending flow leases. Default: leaseDurationMs / 3. */
  flowHeartbeatIntervalMs?: number;
  /** Max executions to claim per poll cycle. Default: 50. */
  flowClaimBatchSize?: number;
  /**
   * Opt-in cap on flow executions this worker processes at once, across poll cycles and queue
   * wakes. Unset (default): each poll cycle drains its claimed executions one at a time, and
   * cycles may overlap. A transactional step holds one connection while its audit row is
   * written on another, so the value is lowered to half the PostgreSQL pool when it is larger.
   */
  flowConcurrency?: number;
  /** Max time in ms to wait for an in-flight flow poll cycle during `stop()`. Default: queue.shutdownTimeoutMs or 10_000. */
  flowStopTimeoutMs?: number;
}

// ── Worker Pool Instance ──

export interface WorkerPool {
  /** Start all enabled workers */
  start(): Promise<void>;
  /** Graceful shutdown — stops all workers */
  stop(): Promise<void>;
  /** Whether any worker is running */
  readonly isRunning: boolean;
  /** Flow engine instance (for tests and consumer registration). */
  readonly flowEngine: ReturnType<typeof createFlowEngine>;
}

/** Create and configure a worker pool with all background processes */
export function createWorkerPool(poolConfig: WorkerPoolConfig): WorkerPool {
  const {
    db,
    queue,
    consumers,
    flows,
    stepDeps,
    audit,
    outboxPollIntervalMs = 1000,
    schedulerPollIntervalMs = 60_000,
    flowPollIntervalMs: flowPollIntervalMsConfig = 1000,
    deadLetterSweepIntervalMs: deadLetterSweepIntervalMsConfig = 0,
    enableDispatcher = true,
    enableEventWorker = true,
    enableScheduler = poolConfig.config.workers?.enableScheduler ?? true,
    enableFlowRunner = true,
    scheduleMaxCatchUp = poolConfig.config.workers?.scheduleMaxCatchUp,
  } = poolConfig;

  const jobsQueue = poolConfig.jobsQueue ?? queue;
  const flowsQueue = poolConfig.flowsQueue ?? queue;
  const flowPollIntervalMs = poolConfig.queuesDurable
    ? Math.max(flowPollIntervalMsConfig, 30_000)
    : flowPollIntervalMsConfig;
  const deadLetterSweepIntervalMs = Number.isFinite(deadLetterSweepIntervalMsConfig)
    ? Math.max(0, deadLetterSweepIntervalMsConfig)
    : 0;
  const logger = poolConfig.logger ?? createWorkerLogger();
  const metrics = poolConfig.metrics;
  const eventRegistry = poolConfig.eventRegistry;
  const configuredFlowConcurrency = resolveFlowConcurrency(
    poolConfig.flowConcurrency ?? poolConfig.config.workers?.flowConcurrency,
    db,
    logger,
  );
  // Unset: no cap across cycles and queue wakes, and one execution at a time within a cycle.
  const flowConcurrency = configuredFlowConcurrency ?? Number.POSITIVE_INFINITY;

  // An in-memory queue starts every handler at once, however many there are. Event handlers, jobs
  // and flow steps share this limit; work that opens no transaction does not wait for it.
  const poolMax = databasePoolMax(db);
  const transactionLimit =
    poolConfig.queuesDurable || poolMax === undefined
      ? undefined
      : createTransactionLimit(halfPool(poolMax));

  // Idempotency service for event worker
  const idempotency = createIdempotencyService(db);

  const systemWorkerAuth: AuthContext = {
    userId: 'system-worker',
    roles: ['system'],
    scopes: [],
    provider: 'worker',
  };
  const workerAudit =
    audit ?? createAuditService({ db, auth: systemWorkerAuth, component: 'event-worker' });

  // Outbox dispatcher
  const dispatcherConfig: DispatcherConfig = {
    db,
    queue,
    audit: workerAudit,
    logger,
    pollIntervalMs: outboxPollIntervalMs,
    metrics,
    drainWhileFull: poolConfig.queuesDurable === true,
  };
  const dispatcher = enableDispatcher ? createOutboxDispatcher(dispatcherConfig) : null;

  // Event delivery worker
  const eventWorkerConfig: WorkerConfig = {
    ...(poolConfig.eventDelivery ?? poolConfig.config.workers?.eventDelivery),
    onEventDeadLetter: poolConfig.onEventDeadLetter,
    db,
    queue,
    consumers,
    idempotency,
    audit: workerAudit,
    logger,
    metrics,
  };
  const eventWorker = enableEventWorker ? createEventWorker(eventWorkerConfig) : null;

  const jobEventWorker =
    enableEventWorker && jobsQueue !== queue
      ? createEventWorker({
          ...(poolConfig.eventDelivery ?? poolConfig.config.workers?.eventDelivery),
          onEventDeadLetter: poolConfig.onEventDeadLetter,
          db,
          queue: jobsQueue,
          consumers,
          idempotency,
          audit: workerAudit,
          logger,
          metrics,
        })
      : null;

  // Flow engine + scheduler
  const { createDataService } = poolConfig;
  const flowEngineConfig: FlowEngineConfig = {
    db,
    registry: flows,
    stepDeps: withCapabilityErrorHook(stepDeps, poolConfig.onCapabilityError, db),
    audit,
    queue,
    onFlowError: poolConfig.onFlowError,
    workerId: generateWorkerId(),
    flowLeaseDurationMs: poolConfig.flowLeaseDurationMs,
    flowHeartbeatIntervalMs: poolConfig.flowHeartbeatIntervalMs,
    flowClaimBatchSize: poolConfig.flowClaimBatchSize,
    logger,
    onFlowStepEnqueue: poolConfig.queuesDurable ? poolConfig.onFlowStepEnqueue : undefined,
    onFlowDelayedSchedule:
      poolConfig.queuesDurable && poolConfig.redisClient && poolConfig.flowsPrefix
        ? async (executionId, wakeAt) => {
            await scheduleDelayedFlowWake({
              client: poolConfig.redisClient as RedisClient,
              flowsPrefix: poolConfig.flowsPrefix as string,
              executionId,
              wakeAt,
            });
          }
        : undefined,
    createContext: buildFlowRunnerContext,
    createDataService: createDataService ? (auth) => createDataService(auth) : undefined,
    createEventService: eventRegistry
      ? (auth) =>
          createEventEmitter({
            db,
            auth,
            registry: eventRegistry,
            audit: audit ?? createAuditService({ db, auth }),
          })
      : undefined,
  };
  const flowEngine = createFlowEngine(flowEngineConfig);

  if (poolConfig.capabilities && poolConfig.entities && eventRegistry) {
    registerCapabilityConsumers({
      capabilities: poolConfig.capabilities,
      consumers,
      events: eventRegistry,
      entities: poolConfig.entities,
      db,
      config: poolConfig.config,
      flowEngine,
      aiService: poolConfig.aiService,
      logger,
      metrics,
      onMcpJobComplete: poolConfig.onMcpJobComplete,
      onCapabilityError: poolConfig.onCapabilityError,
      transactionLimit,
    });
  }

  // Auto-register flow trigger consumer for all event-triggered flows
  const triggerEventTypes = new Set<string>();
  for (const flow of flows.getAll()) {
    if (flow.trigger?.event) {
      triggerEventTypes.add(flow.trigger.event);
    }
  }
  if (triggerEventTypes.size > 0) {
    const triggerHandler = createFlowTriggerHandler({ registry: flows, engine: flowEngine });
    consumers.register({
      id: 'plumbus:flow-trigger',
      eventTypes: [...triggerEventTypes],
      handler: async (envelope) => {
        await triggerHandler.handleEvent(envelope);
      },
    });
    logger.info(`Registered flow trigger consumer for ${triggerEventTypes.size} event types`);
  }

  const schedulerConfig: SchedulerConfig = {
    db,
    registry: flows,
    engine: flowEngine,
    pollIntervalMs: schedulerPollIntervalMs,
    ...(scheduleMaxCatchUp !== undefined ? { maxCatchUp: scheduleMaxCatchUp } : {}),
    logger,
  };
  const scheduler = enableScheduler ? createFlowScheduler(schedulerConfig) : null;
  const flowClaimBatchSize = poolConfig.flowClaimBatchSize ?? 50;
  let flowRunnerTimer: ReturnType<typeof setInterval> | null = null;
  let flowClaimInProgress = false;
  let lastDeadLetterSweepAt = -Infinity;
  let activeFlowExecutions = 0;
  const flowSlotWaiters: Array<(granted: boolean) => void> = [];
  const inFlightFlowCycles = new Set<Promise<void>>();
  let stopping = false;

  function releaseFlowSlot(): void {
    activeFlowExecutions = Math.max(0, activeFlowExecutions - 1);
    while (!stopping && activeFlowExecutions < flowConcurrency && flowSlotWaiters.length > 0) {
      const wake = flowSlotWaiters.shift();
      if (wake) {
        activeFlowExecutions += 1;
        wake(true);
      }
    }
  }

  function cancelFlowSlotWaiters(): void {
    while (flowSlotWaiters.length > 0) {
      const wake = flowSlotWaiters.shift();
      wake?.(false);
    }
  }

  function acquireFlowSlot(): Promise<(() => void) | null> {
    if (stopping) return Promise.resolve(null);
    if (activeFlowExecutions < flowConcurrency) {
      activeFlowExecutions += 1;
      let released = false;
      return Promise.resolve(() => {
        if (released) return;
        released = true;
        releaseFlowSlot();
      });
    }
    return new Promise<(() => void) | null>((resolve) => {
      flowSlotWaiters.push((granted) => {
        if (!granted) {
          resolve(null);
          return;
        }
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          releaseFlowSlot();
        });
      });
    });
  }

  async function runFlowCycle(): Promise<void> {
    if (!enableFlowRunner || stopping || flowClaimInProgress) return;
    if (flowConcurrency - activeFlowExecutions <= 0) return;
    flowClaimInProgress = true;
    const cycle = (async () => {
      let pendingInCycle = 0;
      try {
        let claimed: Awaited<ReturnType<typeof flowEngine.claimNext>>;
        let slotsAfterSweep = 0;
        let claimLimit = 0;
        try {
          if (Date.now() - lastDeadLetterSweepAt >= deadLetterSweepIntervalMs) {
            const swept = await sweepFailedFlows(db);
            // Only throttle once a sweep returns fewer than a full batch (100 rows),
            // so existing failed-flow backlogs drain at full poll speed instead of
            // 100 rows per deadLetterSweepIntervalMs.
            if (swept < 100) {
              lastDeadLetterSweepAt = Date.now();
            }
          }
          if (stopping) return;
          slotsAfterSweep = Math.max(0, flowConcurrency - activeFlowExecutions);
          claimLimit = Math.min(flowClaimBatchSize, slotsAfterSweep);
          if (claimLimit <= 0) return;
          // Reserve slots before awaiting claimNext so queue wakes arriving
          // while the claim query is in flight cannot oversubscribe flowConcurrency.
          activeFlowExecutions += claimLimit;
          pendingInCycle = claimLimit;
          claimed = await flowEngine.claimNext(claimLimit);
          while (pendingInCycle > claimed.length) {
            pendingInCycle -= 1;
            releaseFlowSlot();
          }
          if (claimed.length > pendingInCycle) {
            const extra = claimed.length - pendingInCycle;
            activeFlowExecutions += extra;
            pendingInCycle = claimed.length;
          }
        } finally {
          flowClaimInProgress = false;
        }
        if (claimed.length === 0) return;

        const systemAuth = {
          userId: 'system-flow-runner',
          roles: ['system'],
          scopes: [],
          provider: 'worker',
        };

        const baseCtx = buildFlowRunnerContext(systemAuth);

        async function drainClaimedRow(row: (typeof claimed)[number]): Promise<void> {
          if (stopping) {
            // Claimed in this batch but never started: hand it back for another worker.
            await flowEngine.releaseUnstartedClaim(row.id, row.leaseToken ?? undefined);
            return;
          }
          let lastStatus: string = FlowStatus.Running;
          try {
            // Drain consecutive in-flow steps in a single tick.
            //
            // Why: claimNext() acquires a lease (status='running',
            // lease_expires_at = now()+leaseDurationMs) for the whole flow
            // execution row. runNext() runs ONE step and, on normal
            // advancement (next sequential step, parallel completion, or
            // conditional branch), updates currentStep but intentionally
            // leaves status='running' and the lease intact. If we returned
            // here after a single step, the row would sit idle until the
            // lease expired (default 5 min) before claimNext() picked it up
            // again — producing multi-minute "no errors, no progress" gaps
            // between successive steps of the same flow execution.
            //
            // Looping while status === Running means the worker that holds
            // the lease keeps running steps until the flow either Waits
            // (event/delay), Completes, Fails, or is Cancelled. Heartbeats
            // inside runNext extend the lease while a step is executing;
            // between steps the lease is still valid because we never
            // released it. A hard cap (`maxStepsPerCycle`) bounds the loop
            // so a runaway conditional/loop in a flow can't monopolise the
            // worker forever — when the cap is hit we break, the lease will
            // expire normally and another claim cycle (or the same worker)
            // will pick the row up.
            const maxStepsPerCycle = 1000;
            let stepsRun = 0;
            while (stepsRun < maxStepsPerCycle && !stopping) {
              const result = await flowEngine.runNext(row.id, baseCtx, row.leaseToken ?? undefined);
              stepsRun += 1;
              lastStatus = result.status;
              if (result.status !== FlowStatus.Running) {
                break;
              }
            }
            if (stepsRun >= maxStepsPerCycle) {
              logger.warn('Flow drain hit maxStepsPerCycle; releasing for next cycle', {
                executionId: row.id,
                workerId: flowEngine.workerId,
                stepsRun,
                maxStepsPerCycle,
              });
            } else if (stopping && lastStatus === FlowStatus.Running) {
              // Graceful shutdown interrupted the drain between steps: hand back the
              // unstarted next step's lease so another worker can resume immediately.
              await flowEngine.releaseUnstartedClaim(row.id, row.leaseToken ?? undefined);
            }
          } catch (err) {
            logger.error('Flow execution run failed', {
              executionId: row.id,
              workerId: flowEngine.workerId,
              ...describeError(err),
            });
            // Finalize the row as failed so the next poll cycle doesn't re-claim
            // it via the `status='running' AND lease_expires_at < now()`
            // crash-recovery branch in claimNext and spin forever. The engine
            // method is idempotent and guards on status, so this is safe even
            // if the row was concurrently finalized by cancel() or a peer worker.
            try {
              await flowEngine.markFailedFromRunner(row.id, err, row.leaseToken ?? undefined);
            } catch (finalizeErr) {
              logger.error('Failed to finalize flow execution after run error', {
                executionId: row.id,
                workerId: flowEngine.workerId,
                ...describeError(finalizeErr),
              });
            }
          } finally {
            flowEngine.releaseClaim(row.id, row.leaseToken ?? undefined);
          }
        }

        // With `flowConcurrency` set, claimed flows run concurrently so DB/AI/HTTP I/O overlaps
        // across independent executions, within the per-worker cap shared by overlapping poll
        // cycles and queue wakes. Without it, this cycle drains them one at a time.
        const workerCount =
          configuredFlowConcurrency === undefined ? 1 : Math.min(slotsAfterSweep, claimed.length);
        // A full claim means more executions may be waiting: refill freed slots right away
        // instead of leaving them idle until the next poll.
        const refillFreedSlots =
          configuredFlowConcurrency !== undefined && claimed.length >= claimLimit;
        let nextIndex = 0;
        const workers = Array.from({ length: workerCount }, async () => {
          while (nextIndex < claimed.length) {
            const row = claimed[nextIndex++];
            if (!row) break;
            try {
              await drainClaimedRow(row);
            } finally {
              pendingInCycle -= 1;
              releaseFlowSlot();
              if (refillFreedSlots) void runFlowCycle();
            }
          }
        });
        await Promise.all(workers);
      } catch (err) {
        logger.error('Flow claim cycle failed', describeError(err));
      } finally {
        while (pendingInCycle > 0) {
          pendingInCycle -= 1;
          releaseFlowSlot();
        }
      }
    })();
    inFlightFlowCycles.add(cycle);
    try {
      await cycle;
    } finally {
      inFlightFlowCycles.delete(cycle);
    }
  }

  function buildFlowRunnerContext(
    systemAuth: AuthContext = {
      userId: 'system-flow-runner',
      roles: ['system'],
      scopes: [],
      provider: 'worker',
    },
    metadata?: { correlationId: string; flowId: string },
  ): import('../types/context.js').ExecutionContext {
    const jobs = poolConfig.capabilities
      ? createJobDispatchService({
          db,
          jobQueue: jobsQueue,
          resolveCapability: (name) => poolConfig.capabilities?.get(name),
          auth: systemAuth,
          source: 'flow',
          correlationId: metadata?.correlationId,
          logger,
        })
      : undefined;
    if (poolConfig.entities && eventRegistry) {
      return createExecutionContext(
        wireContextDependencies(
          {
            db,
            auth: systemAuth,
            correlationId: metadata?.correlationId,
            getCausationId: () => metadata?.flowId,
            audit,
            entities: poolConfig.entities,
            events: eventRegistry,
            encryptionKey: resolveEncryptionKey(),
            transactionLimit,
          },
          {
            jobs,
            flows: createFlowService(flowEngine, systemAuth, flows),
            ai: poolConfig.aiService,
            logger,
            config: poolConfig.config as unknown as Record<string, unknown>,
            ...(poolConfig.capabilities ? buildCapabilityRuntimeDeps(poolConfig.capabilities) : {}),
          },
        ),
      );
    }

    const systemAudit = audit ?? createAuditService({ db, auth: systemAuth });
    const dataService = poolConfig.createDataService
      ? poolConfig.createDataService(systemAuth)
      : ({} as DataService);
    const eventService = eventRegistry
      ? createEventEmitter({
          db,
          auth: systemAuth,
          correlationId: metadata?.correlationId,
          causationId: metadata?.flowId,
          registry: eventRegistry,
          audit: systemAudit,
        })
      : undefined;
    return createExecutionContext({
      auth: systemAuth,
      data: dataService,
      events: eventService,
      jobs,
      flows: createFlowService(flowEngine, systemAuth, flows),
      ai: poolConfig.aiService,
      audit: systemAudit,
      logger,
      config: poolConfig.config as unknown as Record<string, unknown>,
      ...(poolConfig.capabilities ? buildCapabilityRuntimeDeps(poolConfig.capabilities) : {}),
    });
  }

  const flowStepConsumer =
    enableFlowRunner && flowsQueue
      ? createFlowStepConsumer({
          flowsQueue,
          engine: flowEngine,
          buildContext: buildFlowRunnerContext,
          logger,
          metrics,
          acquireSlot: acquireFlowSlot,
          onReenqueue: poolConfig.onFlowStepEnqueue
            ? async (executionId) => {
                await poolConfig.onFlowStepEnqueue?.(executionId);
              }
            : undefined,
        })
      : null;

  const flowDelayedPromoter =
    enableFlowRunner && poolConfig.queuesDurable && poolConfig.redisClient && poolConfig.flowsPrefix
      ? createFlowDelayedPromoter({
          client: poolConfig.redisClient,
          flowsPrefix: poolConfig.flowsPrefix,
          flowsQueue,
          logger,
        })
      : null;

  let depthRefreshTimer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let jobPublishTimer: ReturnType<typeof setInterval> | undefined;
  let jobDrainImmediate: ReturnType<typeof setImmediate> | undefined;
  let jobDrainTimer: ReturnType<typeof setTimeout> | undefined;
  let jobRecoveryAbort: AbortController | undefined;
  let publishingJobs: Promise<unknown> | undefined;
  const JOB_RECOVERY_BATCH_LIMIT = 50;
  const MAX_CONSECUTIVE_JOB_DRAINS = 10;
  function clearJobDrainHandles(): void {
    if (jobDrainImmediate !== undefined) {
      clearImmediate(jobDrainImmediate);
      jobDrainImmediate = undefined;
    }
    if (jobDrainTimer !== undefined) {
      clearTimeout(jobDrainTimer);
      jobDrainTimer = undefined;
    }
  }
  function recoverJobs(consecutiveDrains = 0) {
    if (publishingJobs || stopping) return;
    publishingJobs = publishPendingJobs(
      db,
      jobsQueue,
      undefined,
      JOB_RECOVERY_BATCH_LIMIT,
      logger,
      {
        signal: jobRecoveryAbort?.signal,
      },
    )
      .then((published) => {
        if (poolConfig.queuesDurable !== true || published < JOB_RECOVERY_BATCH_LIMIT || stopping) {
          return;
        }
        if (jobDrainImmediate !== undefined || jobDrainTimer !== undefined) return;
        if (consecutiveDrains + 1 >= MAX_CONSECUTIVE_JOB_DRAINS) {
          jobDrainTimer = setTimeout(() => {
            jobDrainTimer = undefined;
            recoverJobs(0);
          }, 0);
        } else {
          jobDrainImmediate = setImmediate(() => {
            jobDrainImmediate = undefined;
            recoverJobs(consecutiveDrains + 1);
          });
        }
      })
      .catch(() => logger.error('Pending job publication recovery failed'))
      .finally(() => {
        publishingJobs = undefined;
      });
  }

  /** Hand back flow claims whose step never started (bounded; failures only logged). */
  async function releaseUnstartedFlowClaims(boundMs: number): Promise<void> {
    let released: string[] = [];
    const settled = await settlesWithin(
      [
        flowEngine.releaseUnstartedClaims().then(
          (ids) => {
            released = ids;
          },
          () => undefined,
        ),
      ],
      boundMs,
    );
    if (released.length > 0) {
      logger.info('Released unstarted flow claims for other workers', {
        executionIds: released,
      });
    }
    if (!settled) {
      logger.warn('Releasing unstarted flow claims timed out; their leases will expire', {
        boundMs,
      });
    }
  }

  return {
    get flowEngine() {
      return flowEngine;
    },

    async start() {
      if (running) return;

      // Schema preflight: 0.3.0 added `lease_owner` and `lease_expires_at`
      // to flow_executions. Consumers who upgrade `@plumbus/core` but skip
      // `plumbus migrate apply` would otherwise hit a cryptic UPDATE error
      // on the first claim cycle. Probe the columns once at startup and
      // emit an actionable error instead.
      if (enableFlowRunner) {
        await assertFlowLeaseColumns(db);
      }

      // Sync flow schedules to DB
      if (scheduler) {
        const synced = await scheduler.syncSchedules();
        logger.info(`Synced ${synced} flow schedules`);
        scheduler.start();
        logger.info('Flow scheduler started');
      }

      running = true;
      stopping = false;
      lastDeadLetterSweepAt = -Infinity;
      jobRecoveryAbort = new AbortController();
      flowEngine.resumeClaims();
      if (poolConfig.capabilities?.getAll().some((capability) => capability.kind === 'job')) {
        jobPublishTimer = setInterval(() => recoverJobs(0), 1000);
        recoverJobs(0);
      }

      if (enableFlowRunner) {
        flowRunnerTimer = setInterval(() => {
          void runFlowCycle();
        }, flowPollIntervalMs);
        void runFlowCycle();
        logger.info('Flow execution runner started');
      }

      if (dispatcher) {
        dispatcher.start();
        logger.info('Outbox dispatcher started');
      }

      if (eventWorker) {
        eventWorker.start();
        logger.info('Event delivery worker started');
      }

      if (jobEventWorker) {
        jobEventWorker.start();
        logger.info('Job delivery worker started');
      }

      if (flowStepConsumer) {
        flowStepConsumer.start();
        logger.info('Flow step queue consumer started');
      }

      if (flowDelayedPromoter) {
        flowDelayedPromoter.start();
        logger.info('Flow delayed wake promoter started');
      }

      if (poolConfig.refreshQueueDepths && metrics) {
        let depthRefreshInFlight = false;
        const refresh = async () => {
          if (depthRefreshInFlight || stopping) return;
          depthRefreshInFlight = true;
          try {
            await poolConfig.refreshQueueDepths?.();
          } catch (err) {
            logger.warn('Queue depth refresh failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            depthRefreshInFlight = false;
          }
        };
        await refresh();
        depthRefreshTimer = setInterval(() => {
          void refresh();
        }, 15_000);
      }

      logger.info('Worker pool started');
    },

    async stop() {
      if (!running) return;
      stopping = true;
      logger.info('Shutting down worker pool...');
      const stopTimeoutMs =
        poolConfig.flowStopTimeoutMs ?? poolConfig.config.queue?.shutdownTimeoutMs ?? 10_000;
      clearInterval(jobPublishTimer);
      clearJobDrainHandles();
      jobRecoveryAbort?.abort();
      if (publishingJobs) {
        const settled = await settlesWithin([publishingJobs], stopTimeoutMs);
        if (!settled) {
          logger.warn(
            'Pending job publication recovery did not finish before the shutdown timeout; leases will expire for other workers',
            { stopTimeoutMs },
          );
        }
      }

      // Stop in reverse order: new work first, then in-flight
      if (scheduler) {
        await scheduler.stop();
        logger.info('Flow scheduler stopped');
      }

      if (flowRunnerTimer) {
        clearInterval(flowRunnerTimer);
        flowRunnerTimer = null;
      }
      // Take no more queue wake messages before waiting, so no new step starts.
      cancelFlowSlotWaiters();
      if (flowStepConsumer) {
        flowStepConsumer.stop();
        logger.info('Flow step queue consumer stopped');
      }

      // Claim nothing more and start no new flow step. Executions claimed but not started
      // (the rest of a claimed batch, the next step of a drain) are handed back now, so
      // another worker takes them at once instead of after a full lease period.
      flowEngine.pauseClaims();
      await releaseUnstartedFlowClaims(stopTimeoutMs);

      // Event and job deliveries are abandoned at the timeout only when the queue redelivers
      // what is not acknowledged (Redis). The in-memory queue (and a custom queue not marked
      // `queuesDurable`) never redelivers: an abandoned delivery would be lost, so its
      // deliveries are left running and awaited before the queue closes, as before.
      const durableDeliveries = poolConfig.queuesDurable === true;
      const deliveryWorkers = [jobEventWorker, eventWorker].filter(
        (worker, index, all): worker is NonNullable<typeof worker> =>
          worker !== null && all.indexOf(worker) === index,
      );
      // The poll running at shutdown still marks or releases the rows it claimed. Closing the
      // queue or database under it would leave the whole batch claimed until `claimTimeoutMs`.
      let outboxPollSettled: Promise<boolean> = Promise.resolve(true);
      const stopDeliveryIntake = (): void => {
        // Events written from now on stay in the outbox for the next dispatcher.
        if (dispatcher) {
          dispatcher.stop();
          outboxPollSettled = settlesWithin(dispatcher.inFlight(), stopTimeoutMs);
          logger.info('Outbox dispatcher stopped');
        }
        for (const worker of deliveryWorkers) worker.stop();
        if (jobEventWorker && jobEventWorker !== eventWorker) {
          logger.info('Job delivery worker stopped');
        }
        if (eventWorker) {
          logger.info('Event delivery worker stopped');
        }
      };
      // A durable queue stops taking new deliveries before waiting, so none starts that would
      // then be abandoned. A non-durable one keeps delivering while flow steps finish (a job
      // a step enqueues is still run), as before.
      if (durableDeliveries) stopDeliveryIntake();

      const pendingFlowWork = (): Promise<unknown>[] => [
        ...inFlightFlowCycles,
        ...(flowStepConsumer?.inFlight() ?? []),
      ];
      const pendingDeliveries = (): Promise<unknown>[] =>
        deliveryWorkers.flatMap((worker) => worker.inFlight());
      const pendingWork = (): Promise<unknown>[] => [
        ...pendingFlowWork(),
        ...(durableDeliveries ? pendingDeliveries() : []),
      ];
      if (pendingWork().length > 0) {
        if (await settlesWithin(pendingWork(), stopTimeoutMs)) {
          logger.info('Flow execution runner stopped');
        } else {
          // Work still running now is abandoned. Flow steps: ctx.signal is aborted and the
          // lease token fenced, so whatever they return later is never committed, no lease
          // is extended or released as completed, and no flow audit row is written; the
          // lease expires and another worker re-runs the step. Event and job deliveries
          // (durable queues only): ctx.signal is aborted, the delivery settles
          // unacknowledged at once (the queue redelivers it after its visibility timeout),
          // and the handler's late outcome is discarded — no processed mark, dead letter,
          // retry, job result or completion hook. A transactional capability that returns
          // after abandonment rolls back. Effects already made outside such a transaction
          // (HTTP calls, payments, non-transactional writes) are NOT undone: exactly-once
          // external effects need idempotency keys.
          const abandoned = flowEngine.abandonActiveSteps();
          const abandonedEventIds = durableDeliveries
            ? deliveryWorkers.flatMap((worker) => worker.abandonActive())
            : [];
          if (abandoned.length > 0 || pendingFlowWork().length > 0) {
            logger.warn(
              'Flow steps did not finish before the shutdown timeout; abandoned them (results will be discarded, leases left to expire for redelivery)',
              { stopTimeoutMs, abandonedExecutionIds: abandoned },
            );
          }
          if (abandonedEventIds.length > 0) {
            logger.warn(
              'Event/job deliveries did not finish before the shutdown timeout; abandoned them (left unacknowledged for redelivery)',
              { stopTimeoutMs, abandonedEventIds },
            );
          }
          await releaseUnstartedFlowClaims(stopTimeoutMs);
          // Bounded grace for work that honours ctx.signal to unwind; never wait forever.
          const graceMs = Math.min(ABANDON_GRACE_MS, stopTimeoutMs);
          if (!(await settlesWithin(pendingWork(), graceMs))) {
            if (pendingFlowWork().length > 0) {
              logger.warn('Abandoned flow steps are still running; shutting down without them', {
                graceMs,
                abandonedExecutionIds: abandoned,
              });
            }
            if (durableDeliveries && pendingDeliveries().length > 0) {
              logger.warn('Abandoned deliveries are still running; shutting down without them', {
                graceMs,
                abandonedEventIds,
              });
            }
          }
        }
      }

      if (!durableDeliveries) {
        stopDeliveryIntake();
        // Never abandoned: the queue cannot redeliver them. Wait for every one, however long.
        if (pendingDeliveries().length > 0) {
          if (!(await settlesWithin(pendingDeliveries(), stopTimeoutMs))) {
            logger.warn(
              'Event/job deliveries are still running after the shutdown timeout; waiting for them because the queue is not durable and cannot redeliver them',
              { stopTimeoutMs },
            );
            await Promise.allSettled(pendingDeliveries());
          }
        }
      }
      if (!(await outboxPollSettled)) {
        logger.warn(
          'Outbox poll did not finish before the shutdown timeout; its claimed events are retried after the claim timeout',
          { stopTimeoutMs },
        );
      }

      if (flowDelayedPromoter) {
        flowDelayedPromoter.stop();
        logger.info('Flow delayed wake promoter stopped');
      }

      if (depthRefreshTimer) {
        clearInterval(depthRefreshTimer);
        depthRefreshTimer = null;
      }

      // Bounded: deliveries were awaited above (or abandoned, on a durable queue), so what an
      // in-memory queue may still wait for here is an abandoned flow step, which is fenced and
      // re-run after its lease expires.
      const queuesClosed = await settlesWithin(
        [poolConfig.onQueuesClose ? poolConfig.onQueuesClose() : queue.close()],
        stopTimeoutMs,
      );
      if (queuesClosed) {
        logger.info('Queue closed');
      } else {
        logger.warn('Queue did not close before the shutdown timeout', { stopTimeoutMs });
      }

      running = false;
      logger.info('Worker pool stopped');
    },

    get isRunning() {
      return running;
    },
  };
}

/** Connection limit of the driver behind `db` (postgres.js and node-postgres), when known. */
function databasePoolMax(db: unknown): number | undefined {
  const max = (db as { $client?: { options?: { max?: unknown } } } | undefined)?.$client?.options
    ?.max;
  return typeof max === 'number' && Number.isFinite(max) && max > 0 ? max : undefined;
}

/** Half the pool: a transactional handler or step can need a second connection to finish. */
function halfPool(poolMax: number): number {
  return Math.max(1, Math.floor(poolMax / 2));
}

/**
 * The opt-in flow concurrency, or `undefined` when it is not configured.
 *
 * A transactional step keeps one connection open while its audit row is written on another
 * one. When every connection is held by such a step, none of them can ever finish, so the
 * value is limited to half the pool.
 */
function resolveFlowConcurrency(
  configured: number | undefined,
  db: unknown,
  logger: LoggerService,
): number | undefined {
  if (configured === undefined || !Number.isFinite(configured)) return undefined;
  const requested = Math.max(1, Math.floor(configured));
  const poolMax = databasePoolMax(db);
  if (poolMax === undefined) return requested;
  const safe = halfPool(poolMax);
  if (requested <= safe) return requested;
  logger.warn(
    'flowConcurrency is more than half the PostgreSQL pool; using the lower value so ' +
      'transactional flow steps cannot exhaust the pool. Set database.poolEnforce and raise ' +
      'database.poolSize to at least twice flowConcurrency.',
    { requested, using: safe, poolMax },
  );
  return safe;
}

/** Longest wait, after abandoning flow steps at shutdown, for them to unwind. */
const ABANDON_GRACE_MS = 1_000;

/**
 * True when every promise settles within `ms`; false on timeout. Rejections count as settled.
 * The timer is cleared and unref'd, so it never holds the process open.
 */
async function settlesWithin(promises: Promise<unknown>[], ms: number): Promise<boolean> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.allSettled(promises).then(() => true),
      new Promise<boolean>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(false), ms);
        timeoutHandle.unref?.();
      }),
    ]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

// ── Worker Logger ──

function createWorkerLogger(): LoggerService {
  const prefix = '[plumbus:worker]';
  return {
    debug(message, metadata) {
      console.debug(`${prefix} ${message}`, metadata ? JSON.stringify(metadata) : '');
    },
    info(message, metadata) {
      console.info(`${prefix} ${message}`, metadata ? JSON.stringify(metadata) : '');
    },
    warn(message, metadata) {
      console.warn(`${prefix} ${message}`, metadata ? JSON.stringify(metadata) : '');
    },
    error(message, metadata) {
      console.error(`${prefix} ${message}`, metadata ? JSON.stringify(metadata) : '');
    },
  };
}
