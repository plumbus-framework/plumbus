// ── Worker Process Bootstrap ──
// Separate process that starts background workers:
// outbox dispatcher, event delivery worker, flow step executor,
// flow scheduler. Handles graceful shutdown.

import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { GovernedArtifactStore } from '../ai/governed-artifacts.js';
import { resolveGovernedArtifactStore } from '../ai/governed-artifacts.js';
import { hostApprovalRuntimeExtras } from '../approvals/host-runtime.js';
import type { ApprovalService, AuthorizationProvider } from '../approvals/types.js';
import { type AuditWriteFailure, createAuditService } from '../audit/service.js';
import { MAX_FLOW_CONCURRENCY } from '../config/overrides.js';
import { resolveEncryptionKey } from '../data/field-encryption.js';
import { readCeilingPolicyFromConfig } from '../data/read-ceiling.js';
import type { EntityRegistry } from '../data/registry.js';
import { FRAMEWORK_SCHEMA, resolveFrameworkSchema } from '../data/schema-generator.js';
import { FlowDefinitionUnavailableError, FlowStepAbandonedError } from '../errors/index.js';
import { PlumbusError } from '../errors/plumbus-error.js';
import type { ConsumerRegistry } from '../events/consumer-registry.js';
import type { DispatcherConfig } from '../events/dispatcher.js';
import { createOutboxDispatcher } from '../events/dispatcher.js';
import { createEventEmitter } from '../events/emitter.js';
import { createIdempotencyService } from '../events/idempotency.js';
import type { EventDeadLetterInfo, EventDeliveryOptions } from '../events/index.js';
import type { EventQueue, RedisClient } from '../events/queue.js';
import type { EventRegistry } from '../events/registry.js';
import type { WorkerConfig } from '../events/worker.js';
import { createEventWorker } from '../events/worker.js';
import {
  type CapabilityErrorInfo,
  capabilityExecutionDetails,
  fireCapabilityErrorHook,
} from '../execution/capability-error-hook.js';
import { buildCapabilityRuntimeDeps } from '../execution/capability-invocation.js';
import type { CapabilityRegistry } from '../execution/capability-registry.js';
import { wireContextDependencies } from '../execution/context-deps.js';
import { createExecutionContext } from '../execution/context-factory.js';
import {
  type CompiledFlowRegistry,
  resolveCompiledFlowRegistry,
} from '../flows/compiled-registry.js';
import { sweepFailedFlowsSince } from '../flows/dead-letter.js';
import type { FlowDefinitionUnavailableInfo, FlowEngineConfig } from '../flows/engine.js';
import { createFlowEngine, generateWorkerId } from '../flows/engine.js';
import { createFlowDelayedPromoter, scheduleDelayedFlowWake } from '../flows/flow-delayed.js';
import { createFlowService } from '../flows/flow-service.js';
import {
  type FrameworkRetentionOptions,
  type FrameworkRetentionResult,
  pruneFrameworkTables,
  pruneSpineDispatchHints,
  recoverFlowStartIntents,
  resolveFrameworkRetentionOptions,
} from '../flows/index.js';
import type { FlowRegistry } from '../flows/registry.js';
import type { SchedulerConfig } from '../flows/scheduler.js';
import { createFlowScheduler } from '../flows/scheduler.js';
import { FlowStatus } from '../flows/state-machine.js';
import { createFlowStepConsumer } from '../flows/step-consumer.js';
import type { StepExecutorDeps } from '../flows/step-executor.js';
import { createFlowTriggerHandler } from '../flows/triggers.js';
import { createJobDispatchService, publishPendingJobs } from '../jobs/index.js';
import type { PlumbusMetrics } from '../observability/metrics.js';
import { registerCapabilityConsumers } from '../runtime/register-consumers.js';
import {
  acquireDataPlane,
  DataPlaneCapacityError,
  withDataPlane,
} from '../tenancy/data-plane-resolver.js';
import type { DataPlaneLease, DataPlaneResolver } from '../tenancy/types.js';
import type { AuditService } from '../types/audit.js';
import type { FlowLanesConfig, PlumbusConfig } from '../types/config.js';
import type { AIService, DataService, LoggerService } from '../types/context.js';
import { ErrorCode } from '../types/enums.js';
import type { PlumbusErrorLike } from '../types/errors.js';
import type { AuthContext } from '../types/security.js';
import {
  createFlowLaneTracker,
  type FlowLaneEntry,
  type FlowLaneFull,
  type FlowLaneSnapshot,
  type FlowLaneTracker,
  resolveFlowLanes,
} from './flow-lanes.js';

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

/**
 * The tenant a claimed flow execution belongs to.
 *
 * Claimed rows come back from a raw `RETURNING *`, so they carry the database's
 * own column names rather than the camel-cased ones the typed `select()` path
 * produces. Both spellings are read so the tenant is found either way.
 */
function claimedTenantRef(row: { tenantId?: string | null }): string | undefined {
  const columns = row as unknown as Record<string, unknown>;
  const value = columns.tenantId ?? columns.tenant_id;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The flow a claimed execution runs, under either spelling (see `claimedTenantRef`). */
function claimedFlowName(row: { flowName?: string }): string {
  const columns = row as unknown as Record<string, unknown>;
  const value = columns.flowName ?? columns.flow_name;
  return typeof value === 'string' ? value : '';
}

// ── Flow step capability errors ──
// buildStepDeps names the capability on a failure that came from executeCapability;
// unknown names and rejected job targets carry no name and are not reported.
// An aborted step (flow cancelled or lease lost) is discarded by the engine, so
// its failure is not reported either.
function withCapabilityErrorHook(
  stepDeps: StepExecutorDeps,
  hook: WorkerPoolConfig['onCapabilityError'],
  resolveDb: (auth: AuthContext) => PostgresJsDatabase,
): StepExecutorDeps {
  if (!hook) return stepDeps;
  return {
    ...stepDeps,
    executeCapability: async (capabilityName, ctx, input) => {
      const result = await stepDeps.executeCapability(capabilityName, ctx, input);
      if (!result.success && result.capability && !ctx.signal?.aborted) {
        const error = result.error as PlumbusErrorLike;
        fireCapabilityErrorHook(
          hook,
          {
            capabilityName: result.capability.name,
            domain: result.capability.domain,
            errorCode: error.code,
            errorMessage: error.message,
            metadata: error.metadata,
            userId: ctx.auth.userId,
            tenantId: ctx.auth.tenantId,
            db: resolveDb(ctx.auth),
            source: 'flow',
          },
          error,
          capabilityExecutionDetails(result.capability, ctx),
        );
      }
      return result;
    },
  };
}

// ── Flow-execution column preflight ──
//
// The engine selects every column the framework added to flow_executions:
// the claim lease (`lease_owner`, `lease_expires_at`, 0.3.0), the claim token
// and wait kind (`lease_token`, `wait_kind`), replay and schedule provenance
// (`replay_of`, `schedule_id`, `schedule_tick_id`) and the compiled-definition
// pin (`definition_version`, `definition_digest`). If a consumer upgrades
// `@plumbus/core` but forgets to run `plumbus migrate generate` +
// `plumbus migrate apply`, the first claim-cycle query fails with PG error
// 42703 (undefined_column) deep inside drizzle, producing logs that don't
// point at the real fix. This probe runs one cheap `LIMIT 0` SELECT against
// those columns and rethrows a clear, actionable error when they're missing.
//
// Exported for direct testing.
export async function assertFlowLeaseColumns(db: PostgresJsDatabase): Promise<void> {
  try {
    await db.execute(
      sql`SELECT lease_owner, lease_expires_at, lease_token, wait_kind, replay_of, schedule_id, schedule_tick_id, definition_version, definition_digest FROM flow_executions LIMIT 0`,
    );
  } catch (err) {
    const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
    const pgCode =
      cause && typeof cause === 'object' && 'code' in cause
        ? (cause as { code?: unknown }).code
        : undefined;
    if (pgCode === '42703') {
      throw new Error(
        'Plumbus requires migrated flow_executions (lease_owner, lease_expires_at, lease_token, wait_kind, replay_of, schedule_id, schedule_tick_id, definition_version, definition_digest).\n' +
          'Run `plumbus migrate generate` then `plumbus migrate apply` before starting workers.',
      );
    }
    throw err;
  }
}

// ── Failed-flow sweep ──

/**
 * How far back a failed-flow sweep looks before the start of the last complete one: covers
 * clock differences between workers and a failure committed a while after its `updated_at`.
 */
const FAILED_SWEEP_MARGIN_MS = 5 * 60_000;

// ── Flow runner concurrency ──

/** Flow executions a pool runs at once when neither the pool option nor config sets it. */
export const DEFAULT_FLOW_CONCURRENCY = 1;

/** The pool's flow concurrency; a value that is not a whole number from 1 to 256 fails the pool. */
function resolveFlowConcurrency(value: number | undefined): number {
  if (value === undefined) return DEFAULT_FLOW_CONCURRENCY;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_FLOW_CONCURRENCY) {
    throw new Error(
      `flowConcurrency must be a whole number from 1 to ${MAX_FLOW_CONCURRENCY} (received ${String(value)})`,
    );
  }
  return value;
}

// ── Worker Pool Config ──

/**
 * What a claimed unit of work carrying no tenant reference resolves to, once a
 * `dataPlaneResolver` is configured. `'refuse'` is the default and the
 * fail-closed choice: the unit fails rather than run against whichever database
 * happens to be at hand. `'control-plane'` runs it against the pool's own `db`.
 */
export type UntenantedDataPlanePolicy = 'refuse' | 'control-plane';

export interface WorkerPoolConfig {
  /** Event delivery policy (retry, unrouted, ignored event types). Default: `config.workers.eventDelivery`. */
  eventDelivery?: EventDeliveryOptions;
  /** Called after an event delivery is dead-lettered (best-effort; failures are logged). */
  onEventDeadLetter?: (info: EventDeadLetterInfo) => void | Promise<void>;
  /** Plumbus framework config */
  config: PlumbusConfig;
  /**
   * Database connection.
   *
   * This is the pool's own database: the outbox it dispatches, the events it
   * delivers, the idempotency keys it records, the schedules it syncs and the
   * `flow_executions` rows it claims all live here. With no
   * `dataPlaneResolver` it is also the database every claimed unit of work
   * runs against.
   */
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
  /** Outbox poll interval ms. Default: `config.workers.outboxPollIntervalMs`, else 1000. */
  outboxPollIntervalMs?: number;
  /**
   * Longest idle back-off of a tenant plane's outbox, ms (see `DispatcherConfig`). Default:
   * `config.workers.outboxIdleBackoffMaxMs`, else 0 (every plane every poll).
   */
  outboxIdleBackoffMaxMs?: number;
  /** Scheduler poll interval ms. Default: `config.workers.schedulerPollIntervalMs`, else 60000. */
  schedulerPollIntervalMs?: number;
  /** Most runs a `catch-up` schedule starts per poll. Default: `config.workers.scheduleMaxCatchUp`, else 3. */
  scheduleMaxCatchUp?: number;
  /** Flow execution poll interval ms. Default: `config.workers.flowPollIntervalMs`, else 1000. */
  flowPollIntervalMs?: number;
  /**
   * How often the runner sweeps the pool's failed executions into the dead-letter table, in
   * milliseconds; `0` on every flow poll. A sweep that moves a full batch (100) is followed by
   * another on the next poll, whatever the interval. Default: ten flow polls, at most a minute.
   */
  deadLetterSweepIntervalMs?: number;
  /** Whether to start the outbox dispatcher (default: true) */
  enableDispatcher?: boolean;
  /**
   * Whether the outbox dispatcher publishes `event_outbox` rows, for every plane (`true` /
   * `false`) or per plane (a function of the tenant reference, `undefined` for the pool's own
   * database). Default: `config.workers.eventOutboxPump` (`'none'` → `false`), else `true`.
   * `dispatch_outbox` (flow dispatch hints) is pumped either way.
   */
  pumpEventOutbox?: boolean | ((tenantRef: string | undefined) => boolean);
  /** Whether to start the event worker (default: true) */
  enableEventWorker?: boolean;
  /** Whether to start the flow scheduler (default: true) */
  enableScheduler?: boolean;
  /** Whether to run flow execution worker loop (default: true) */
  enableFlowRunner?: boolean;
  /** The schema the tenant durable tables (execution_state, dispatch_outbox) live in. Read by the flow engine when it writes them and by the outbox dispatcher when it reads them. Default: PLUMBUS_FRAMEWORK_SCHEMA, else the framework default (core_plumbus). */
  frameworkSchema?: string;
  /** Optional AI service for capability steps that use AI */
  aiService?: AIService;
  /** Optional data service factory for capability steps that access data */
  createDataService?: (auth?: AuthContext) => DataService;
  /** Optional event registry for capability steps that emit events */
  eventRegistry?: EventRegistry;
  /** Called when a flow fails permanently (after retries exhausted). */
  onFlowError?: FlowEngineConfig['onFlowError'];
  /** The app's flow access check for `ctx.flows` in this pool (see `AuthorizeFlowAccess`). */
  authorizeFlowAccess?: FlowEngineConfig['authorizeFlowAccess'];
  /**
   * Called when this worker released a claimed flow execution because it lacks the execution's
   * definition (a flow not registered, a pinned compiled version missing, a digest mismatch, or
   * a step not found). The execution stays runnable for a worker that has it; this tells the host
   * so an operator can see that work waits for a release. Fire-and-forget: a hook that throws or
   * rejects is logged and never changes the release.
   */
  onFlowDefinitionUnavailable?: (info: FlowDefinitionUnavailableInfo) => void | Promise<void>;
  /**
   * Called when a flow step, job, or event handler capability returns a non-success
   * result. Fire-and-forget: hook errors are logged and never change retries or
   * failure handling. Flow steps are reported when `stepDeps` comes from `buildStepDeps`;
   * jobs and event handlers when the pool registers their consumers (`capabilities`,
   * `entities` and `eventRegistry` set).
   */
  onTelemetrySpan?: import('../observability/index.js').TelemetrySpanHook;
  onCapabilityError?: (info: CapabilityErrorInfo) => void | Promise<void>;
  /** Lease duration in milliseconds for flow execution claims. Default: 300,000 (5 min). */
  flowLeaseDurationMs?: number;
  /** Heartbeat interval in milliseconds for extending flow leases. Default: leaseDurationMs / 3. */
  flowHeartbeatIntervalMs?: number;
  /**
   * How often a running flow step looks whether its execution was cancelled (or taken over) by
   * another process, in milliseconds. Default: 5000; `0` leaves it to the heartbeat alone.
   */
  flowCancelCheckIntervalMs?: number;
  /** Max executions each runner slot claims, one after another, before it waits for the next poll. Default: 50. */
  flowClaimBatchSize?: number;
  /**
   * Flow executions this pool runs at the same time. Each runner slot claims one execution
   * (`claimNext(1)`), drains it, and claims the next straight away, independently of the other
   * slots, so one long flow holds one slot while the others keep working. Default:
   * `config.workers.flowConcurrency` (`PLUMBUS_FLOW_CONCURRENCY`), else `1`. A whole number
   * from 1 to 256. The queue-driven flow step consumer is separate and not counted here.
   */
  flowConcurrency?: number;
  /**
   * Limits on what the runner slots run at once: slots held for untenanted flows, executions
   * per tenant, per flow and per named lane, and the claim order between tenants (see
   * `FlowLanesConfig`). Default: `config.workers.flowLanes`; omitted there too, no limits and
   * the oldest runnable execution first, as before. Counts are this pool's own.
   */
  flowLanes?: FlowLanesConfig;
  /**
   * Most `step_history` entries an execution this pool runs keeps (see
   * `WorkersConfig.flowStepHistoryLimit`). Default: `config.workers.flowStepHistoryLimit`, else
   * `0` (every entry).
   */
  flowStepHistoryLimit?: number;
  /**
   * Delay steps at most this many milliseconds long are due at once in executions this pool
   * runs (see `WorkersConfig.flowSkipDelaysUpToMs`). Default:
   * `config.workers.flowSkipDelaysUpToMs`, else unset (every delay waits its own duration).
   */
  flowSkipDelaysUpToMs?: number;
  /**
   * How often the runner starts flows whose post-commit start never happened (a process died
   * between a capability's commit and its deferred `ctx.flows.start`): due rows of
   * `flow_start_intents` on the pool and on every listed tenant plane. Default 10 000 ms.
   */
  flowStartRecoveryIntervalMs?: number;
  /**
   * Opt-in retention of finished framework rows (`pruneFrameworkTables`): completed and
   * cancelled flow executions, their finished tenant durable state and acknowledged spine
   * hints, acknowledged `dispatch_outbox` rows, `side_effect_log` and old schedule ticks, kept
   * `keepDays` (default 30) and deleted in bounded batches every `intervalMs` (default one
   * hour) on the pool's database, the spine and every listed tenant plane. Failed executions,
   * flow dead letters and audit records are never touched; the event and job tables only with
   * their class on (`eventOutbox`, `eventIdempotency`, `eventDeadLetter`, `jobExecutions`, core
   * 0.9.0-beta.15), and then only terminal rows past the class's period. `true` runs it with
   * the defaults; omitted or `false` it does not run. Runs with the flow runner. Hosts run by
   * the CLI export it from `app/server.ts` (`export const frameworkRetention`).
   */
  frameworkRetention?: FrameworkRetentionOptions | boolean;
  /**
   * Told when an audit record of work already done could not be written by an audit service
   * this pool builds: `final: false` while retried, `final:
   * true` when lost. Hosts run by the CLI export it from `app/server.ts`
   * (`export const onAuditWriteFailure`). Default: an error-level log line.
   */
  onAuditWriteFailure?: (failure: AuditWriteFailure) => void;
  /**
   * Resolve the database a claimed unit of work runs against, per unit rather
   * than per boot.
   *
   * Omitted (the default) the pool behaves exactly as it always has: every
   * claimed flow execution runs against `db`. Supplied, each claimed execution
   * is mapped to a tenant reference (`resolveTenantRef` over the row's stored
   * tenant, `tenantId` by default), that reference is resolved to a data plane,
   * and the execution's repositories, events, audit and transactions are wired
   * against the resolved handle's database. A reference the resolver does not
   * recognise fails that execution — no path substitutes another tenant's
   * database.
   *
   * When a resolver is set the engine is also given `spineDispatch` (pool `db`
   * is the spine). Claim moves to `opaque_dispatch` SKIP LOCKED; tenant-local
   * `flow_executions` / `execution_state` are loaded through the resolver.
   * The outbox dispatcher, event worker (idempotency + dead-letter), and
   * scheduler use `listTenantRefs` + this resolver so each tenant's tables
   * are read on that tenant's data plane. Pool `db` is the spine.
   *
   * Two consequences worth naming: the queue-driven flow step consumer is not
   * started in this mode (it builds its context synchronously and so cannot
   * resolve a data plane; the polling runner covers the same work), and
   * `createDataService` may not be combined with a resolver — the framework
   * wires repositories from the entity registry against the resolved plane
   * instead.
   */
  dataPlaneResolver?: DataPlaneResolver;
  /**
   * Tenant references the outbox dispatcher pumps when `dataPlaneResolver`
   * is set. Combined with tenants already resolved for claimed work.
   */
  listTenantRefs?: () => Iterable<string> | Promise<Iterable<string>>;
  /** Policy for claimed work carrying no tenant reference. Default: `'refuse'`. */
  untenantedDataPlane?: UntenantedDataPlanePolicy;
  /**
   * Where a claimed unit's repositories, events and audit are wired when `dataPlaneResolver`
   * is set. `'resolved'` (default): against the unit's tenant plane. `'control-plane'`: against
   * the pool's own database, for a host that routes tenant data itself and reaches the plane
   * from its handlers — the flows are still placed on the tenant plane and claimed from the
   * spine either way.
   */
  unitDataPlane?: 'resolved' | 'control-plane';
  /**
   * Tenant planes for the flow scheduler alone: one schedule row per tenant for flows
   * scheduled on `tenants`, started with that tenant on auth. Flows, events and the outbox keep
   * the pool's data plane (the schedule's durable ticks and executions are written to the pool
   * too) — for a host that routes tenant data itself and has no `dataPlaneResolver`. Ignored when
   * `dataPlaneResolver` is set (it already covers the scheduler).
   */
  schedulePlanes?: {
    resolver: DataPlaneResolver;
    listTenantRefs: () => Iterable<string> | Promise<Iterable<string>>;
  };
  /**
   * Map an auth context to the reference `dataPlaneResolver` is keyed by.
   * Defaults to `auth.tenantId`.
   */
  resolveTenantRef?: (auth: AuthContext) => string | undefined;
  /**
   * Optional approval service for the capability-pipeline gate.
   * Omitted: existing hosts boot unchanged.
   */
  approvals?: ApprovalService;
  /**
   * Optional governed prompt/policy store. Omitted: existing hosts boot unchanged.
   * Same resolution rules as createServer.
   */
  artifacts?: GovernedArtifactStore;
  /**
   * Directory for the filesystem governed artifact store when `artifacts` is omitted.
   */
  artifactsDirectory?: string;
  /**
   * Host authorization revalidation after an approval wait.
   * Harness stub only unless the host supplies one.
   */
  authorizationProvider?: AuthorizationProvider;
  /**
   * Compiled flow definitions. When set, the engine
   * consumes signed JSON instead of live TypeScript steps.
   */
  compiledRegistry?: CompiledFlowRegistry;
  /**
   * Directory of `plumbus compile-flows` JSON. Used when `compiledRegistry`
   * is omitted. An explicit path that is missing, empty, or tampered fails
   * closed. Omitted: `{cwd}/.plumbus/compiled-flows` is loaded when it has JSON.
   */
  compiledFlowsDirectory?: string;
  /** Max time in ms to wait for an in-flight flow poll cycle during `stop()`. Default: queue.shutdownTimeoutMs or 10_000. */
  flowStopTimeoutMs?: number;
}

// ── Worker Pool Instance ──

export interface WorkerPoolStopOptions {
  /**
   * Epoch milliseconds until which `stop()` waits for the flow steps running now, in every
   * runner slot. The runner claims nothing new once stop begins and, after each running step,
   * releases that execution for another worker instead of draining its next step. Omitted,
   * `stop()` does not wait for running steps (they are abandoned when the host closes the
   * database, and their leases expire).
   */
  deadlineAt?: number;
}

export interface WorkerPool {
  /** Start all enabled workers */
  start(): Promise<void>;
  /** Graceful shutdown — stops all workers */
  stop(options?: WorkerPoolStopOptions): Promise<void>;
  /**
   * Ask the outbox dispatcher to visit `tenantRef`'s plane (every plane when omitted) on its
   * next poll even while it backs off as idle (`outboxIdleBackoffMaxMs`): for a host that just
   * wrote to that outbox. Nothing happens without a dispatcher.
   */
  wakeOutbox?(tenantRef?: string): void;
  /**
   * True while the flow runner is inside a cycle or any runner slot is still draining an
   * execution — after `stop()`, a step that was still running at the deadline and was abandoned.
   */
  readonly flowCycleInFlight?: boolean;
  /** Ids of the flow executions the runner slots are draining now. */
  readonly flowExecutionsInFlight?: readonly string[];
  /**
   * What the flow lanes count now and which limits are reached (`undefined` without
   * `flowLanes`). Executions a reached limit covers wait, runnable, in the database.
   */
  readonly flowLanes?: FlowLaneSnapshot;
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
    outboxPollIntervalMs = poolConfig.config.workers?.outboxPollIntervalMs ?? 1000,
    outboxIdleBackoffMaxMs = poolConfig.config.workers?.outboxIdleBackoffMaxMs ?? 0,
    schedulerPollIntervalMs = poolConfig.config.workers?.schedulerPollIntervalMs ?? 60_000,
    flowPollIntervalMs: flowPollIntervalMsConfig = poolConfig.config.workers?.flowPollIntervalMs ??
      1000,
    frameworkSchema,
    enableDispatcher = true,
    enableEventWorker = true,
    enableScheduler = poolConfig.config.workers?.enableScheduler ?? true,
    enableFlowRunner = true,
    scheduleMaxCatchUp = poolConfig.config.workers?.scheduleMaxCatchUp,
  } = poolConfig;

  const jobsQueue = poolConfig.jobsQueue ?? queue;
  // Validated up front: a bad option fails the pool's construction, not a sweep an hour later.
  const retention = resolveFrameworkRetentionOptions(poolConfig.frameworkRetention);
  const flowConcurrency = resolveFlowConcurrency(
    poolConfig.flowConcurrency ?? poolConfig.config.workers?.flowConcurrency,
  );
  const flowsQueue = poolConfig.flowsQueue ?? queue;
  const flowPollIntervalMs = poolConfig.queuesDurable
    ? Math.max(flowPollIntervalMsConfig, 30_000)
    : flowPollIntervalMsConfig;

  const logger = poolConfig.logger ?? createWorkerLogger();
  /** The host's audit failure reporter, for the audit services this pool builds. */
  const auditFailureOption = poolConfig.onAuditWriteFailure
    ? { onWriteFailure: poolConfig.onAuditWriteFailure }
    : {};

  // ── Flow lanes (opt-in) ──
  // Validated up front, like `flowConcurrency`: a bad lane fails the pool's construction.
  const resolvedLanes = resolveFlowLanes(
    poolConfig.flowLanes ?? poolConfig.config.workers?.flowLanes,
    flowConcurrency,
    {
      has: (flowName) => flows.get(flowName) !== undefined,
      namesInDomain: (domain) => flows.getByDomain(domain).map((flow) => flow.name),
    },
    (message, metadata) => logger.warn(message, metadata),
  );
  /** When each reached limit was last logged, so a limit that keeps filling logs once a minute. */
  const laneFullLoggedAt = new Map<string, number>();
  function laneFull(full: FlowLaneFull): void {
    const id = `${full.kind}:${full.key}`;
    if (Date.now() - (laneFullLoggedAt.get(id) ?? -Infinity) < 60_000) return;
    if (laneFullLoggedAt.size >= 10_000) laneFullLoggedAt.clear();
    laneFullLoggedAt.set(id, Date.now());
    logger.info(
      'Flow lane full: the executions it covers wait, runnable, until one of its running executions ends',
      { lane: full.kind, key: full.key, running: full.running, max: full.max },
    );
  }
  const laneTracker: FlowLaneTracker | undefined = resolvedLanes
    ? createFlowLaneTracker(resolvedLanes, laneFull)
    : undefined;
  if (resolvedLanes) {
    logger.info('Flow lanes on', {
      flowConcurrency,
      reservedUntenanted: resolvedLanes.reservedUntenanted,
      maxPerTenant: resolvedLanes.maxPerTenant ?? null,
      maxPerFlow: resolvedLanes.maxPerFlow ?? null,
      lanes: resolvedLanes.lanes.map((lane) => ({ name: lane.name, max: lane.max })),
      tenantOrder: resolvedLanes.tenantOrder,
    });
  }
  // Bound every repository read by the host's `data` configuration (the read ceiling).
  poolConfig.entities?.configureReadCeiling(
    readCeilingPolicyFromConfig(poolConfig.config.data, (message, metadata) =>
      logger.warn(message, metadata),
    ),
  );
  const metrics = poolConfig.metrics;
  const eventRegistry = poolConfig.eventRegistry;
  const artifacts = resolveGovernedArtifactStore({
    artifacts: poolConfig.artifacts,
    artifactsDirectory: poolConfig.artifactsDirectory,
  });

  // ── Per-unit data-plane resolution (opt-in) ──

  const dataPlaneResolver = poolConfig.dataPlaneResolver;
  const untenantedDataPlane = poolConfig.untenantedDataPlane ?? 'refuse';
  const unitsOnControlPlane = poolConfig.unitDataPlane === 'control-plane';
  const resolveTenantRef = poolConfig.resolveTenantRef ?? ((auth: AuthContext) => auth.tenantId);

  if (dataPlaneResolver && poolConfig.createDataService) {
    throw new Error(
      'dataPlaneResolver and createDataService cannot both be configured: a caller-built data ' +
        'service is bound to a database the resolver does not control, so tenant work would run ' +
        'against it instead of the resolved data plane. Supply `entities` and let the framework ' +
        'wire repositories against the resolved plane.',
    );
  }

  if (dataPlaneResolver) {
    logger.info(
      `Per-unit data-plane resolution enabled (untenanted work: ${untenantedDataPlane}; unit repositories: ${unitsOnControlPlane ? 'control-plane' : 'resolved'})`,
    );
  }

  /**
   * Data planes resolved so far, keyed by tenant reference. Written by the
   * async resolution that precedes a unit of work and read by the engine's
   * per-auth service factories, which are synchronous and so cannot resolve.
   * A miss throws rather than falling back to the pool's own database.
   */
  const resolvedDataPlanes = new Map<string, PostgresJsDatabase>();
  /**
   * The schema every plane's durable tables live in: the engine writes them under it, so
   * everything else that touches them must use it too. Not a plane handle's `coreSchema`, which
   * names the tenant's own entity tables and may be `public`.
   */
  const durableSchema = frameworkSchema ?? resolveFrameworkSchema() ?? FRAMEWORK_SCHEMA;
  /** Ref-count of active unit-of-work leases per tenant so closed DB handles are evicted when idle. */
  const activeUnitPlaneCounts = new Map<string, number>();
  /** Bounded set of tenant refs observed when the host did not provide `listTenantRefs`. */
  const observedTenantRefs = new Set<string>();
  const MAX_OBSERVED_TENANTS = 10_000;

  function retainResolvedPlane(tenantRef: string, planeDb: PostgresJsDatabase): () => void {
    activeUnitPlaneCounts.set(tenantRef, (activeUnitPlaneCounts.get(tenantRef) ?? 0) + 1);
    resolvedDataPlanes.set(tenantRef, planeDb);
    if (!poolConfig.listTenantRefs) {
      if (observedTenantRefs.size >= MAX_OBSERVED_TENANTS && !observedTenantRefs.has(tenantRef)) {
        const oldest = observedTenantRefs.values().next().value;
        if (oldest !== undefined) observedTenantRefs.delete(oldest);
      }
      observedTenantRefs.add(tenantRef);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (activeUnitPlaneCounts.get(tenantRef) ?? 1) - 1;
      if (next <= 0) {
        activeUnitPlaneCounts.delete(tenantRef);
        resolvedDataPlanes.delete(tenantRef);
      } else {
        activeUnitPlaneCounts.set(tenantRef, next);
      }
    };
  }

  function untenantedWorkError(): PlumbusError {
    return new PlumbusError(
      ErrorCode.Forbidden,
      'This worker resolves a database per unit of work and the claimed work carries no tenant reference',
      { reason: 'untenanted-unit-of-work' },
    );
  }

  /**
   * Resolve (and remember) the data plane a unit of work runs against. The plane is leased
   * for the unit: the lease goes into `leases`, which the caller releases when the unit ends.
   */
  async function resolveUnitDataPlane(
    tenantRef: string | undefined,
    leases: DataPlaneLease[],
    existingLease?: DataPlaneLease,
  ): Promise<PostgresJsDatabase> {
    if (!dataPlaneResolver || unitsOnControlPlane) return db;
    if (!tenantRef) {
      if (untenantedDataPlane === 'control-plane') return db;
      throw untenantedWorkError();
    }
    if (existingLease && existingLease.handle.tenantRef === tenantRef) {
      const releaseRef = retainResolvedPlane(tenantRef, existingLease.handle.db);
      leases.push({ handle: existingLease.handle, release: releaseRef });
      return existingLease.handle.db;
    }
    const lease = await acquireDataPlane(dataPlaneResolver, tenantRef, { purpose: 'background' });
    const releaseRef = retainResolvedPlane(tenantRef, lease.handle.db);
    leases.push({
      handle: lease.handle,
      release() {
        releaseRef();
        lease.release();
      },
    });
    return lease.handle.db;
  }

  /**
   * The data plane already resolved for an auth context. Used by the engine's
   * synchronous per-auth factories, which run inside a unit of work whose plane
   * was resolved just before it started.
   */
  function dataPlaneForAuth(auth: AuthContext): PostgresJsDatabase {
    if (!dataPlaneResolver || unitsOnControlPlane) return db;
    const tenantRef = resolveTenantRef(auth);
    if (!tenantRef) {
      if (untenantedDataPlane === 'control-plane') return db;
      throw untenantedWorkError();
    }
    const resolved = resolvedDataPlanes.get(tenantRef);
    if (!resolved) {
      throw new PlumbusError(
        ErrorCode.Internal,
        `No data plane has been resolved for tenant reference "${tenantRef}" in this worker`,
        { tenantRef },
      );
    }
    return resolved;
  }

  async function listedTenantRefs(): Promise<string[]> {
    if (poolConfig.listTenantRefs) {
      const listed = [...(await poolConfig.listTenantRefs())];
      return [...new Set([...listed, ...resolvedDataPlanes.keys()])];
    }
    return [...new Set([...observedTenantRefs, ...resolvedDataPlanes.keys()])];
  }

  // Boot-invariant dependencies hoisted once instead of recomputing per flow step.
  const hoistedEncryptionKey = resolveEncryptionKey();
  const hoistedCapRuntime = poolConfig.capabilities
    ? buildCapabilityRuntimeDeps(poolConfig.capabilities)
    : undefined;
  const hoistedApprovalExtras = hostApprovalRuntimeExtras(poolConfig);

  // Idempotency service for event worker (pool fallback; tenanted delivery
  // builds a per-plane service inside createEventWorker when resolver is set).
  const idempotency = createIdempotencyService(db);

  const systemWorkerAuth: AuthContext = {
    userId: 'system-worker',
    roles: ['system'],
    scopes: [],
    provider: 'worker',
  };
  const workerAudit =
    audit ??
    createAuditService({
      db,
      auth: systemWorkerAuth,
      component: 'event-worker',
      ...auditFailureOption,
    });

  // Outbox dispatcher
  const dispatcherConfig: DispatcherConfig = {
    db,
    queue,
    audit: workerAudit,
    logger,
    pollIntervalMs: outboxPollIntervalMs,
    idlePlaneBackoffMaxMs: outboxIdleBackoffMaxMs,
    // Back to back only when the queue holds what consumers have not taken yet.
    drainWhileFull: poolConfig.queuesDurable === true,
    pumpEventOutbox:
      poolConfig.pumpEventOutbox ?? poolConfig.config.workers?.eventOutboxPump !== 'none',
    metrics,
    ...(dataPlaneResolver
      ? {
          resolver: dataPlaneResolver,
          spineDb: db,
          listTenantRefs: listedTenantRefs,
          // The pump reads `dispatch_outbox` where the engine below writes it.
          ...(frameworkSchema ? { frameworkSchema } : {}),
        }
      : {}),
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
    resolver: dataPlaneResolver,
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
          resolver: dataPlaneResolver,
        })
      : null;

  // Flow engine + scheduler
  const { createDataService } = poolConfig;
  /**
   * The data plane each execution a runner slot is draining runs against, keyed by execution id.
   * Each claim stores its own entry object and removes only that entry, so a slot that finishes
   * late never removes the entry of another slot that claimed the same execution after a lost
   * lease.
   */
  const unitPlanes = new Map<string, { db: PostgresJsDatabase }>();
  const flowEngineConfig: FlowEngineConfig = {
    db,
    registry: flows,
    authorizeFlowAccess: poolConfig.authorizeFlowAccess,
    stepDeps: withCapabilityErrorHook(stepDeps, poolConfig.onCapabilityError, dataPlaneForAuth),
    audit,
    queue,
    onFlowError: poolConfig.onFlowError,
    workerId: generateWorkerId(),
    flowLeaseDurationMs: poolConfig.flowLeaseDurationMs,
    flowHeartbeatIntervalMs: poolConfig.flowHeartbeatIntervalMs,
    flowCancelCheckIntervalMs: poolConfig.flowCancelCheckIntervalMs,
    flowClaimBatchSize: poolConfig.flowClaimBatchSize,
    stepHistoryLimit:
      poolConfig.flowStepHistoryLimit ?? poolConfig.config.workers?.flowStepHistoryLimit,
    skipDelaysUpToMs:
      poolConfig.flowSkipDelaysUpToMs ?? poolConfig.config.workers?.flowSkipDelaysUpToMs,
    logger,
    // The engine logs `definition-unavailable` and releases the execution; count it here, then
    // tell the host (`export const onFlowDefinitionUnavailable`), never letting the hook fail it.
    onDefinitionUnavailable: (info) => {
      metrics?.flowDefinitionUnavailable?.inc({ flow: info.flowName, reason: info.reason });
      const hook = poolConfig.onFlowDefinitionUnavailable;
      if (!hook) return;
      try {
        void Promise.resolve(hook(info)).catch((error: unknown) =>
          logger?.error('onFlowDefinitionUnavailable hook failed', {
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      } catch (error) {
        logger?.error('onFlowDefinitionUnavailable hook failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    },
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
    // The engine claims tenant hints from the spine and, under `'control-plane'`, the spine's
    // own rows for untenanted flows beside them — the same policy the pool applies to a
    // claimed unit with no tenant.
    spineDispatch: dataPlaneResolver
      ? {
          db,
          resolver: dataPlaneResolver,
          untenanted: untenantedDataPlane,
          // The host's framework schema (PLUMBUS_FRAMEWORK_SCHEMA): the engine qualifies the
          // tenant's durable tables with it when it writes dispatch acceptance and outbox
          // rows. Without it the engine falls back to the compiled-in default, which drifts
          // from a host that provisioned its planes under another schema name.
          coreSchema: durableSchema,
        }
      : undefined,
    compiledRegistry: resolveCompiledFlowRegistry({
      compiledRegistry: poolConfig.compiledRegistry,
      compiledFlowsDirectory: poolConfig.compiledFlowsDirectory,
    }),
    // Each step runs with the flow's caller identity and correlation, wired against the data
    // plane the runner resolved for this execution (the pool's own `db` without a resolver).
    createContext: (auth, metadata) =>
      buildFlowRunnerContext(
        auth,
        unitPlanes.get(metadata.flowId)?.db ?? dataPlaneForAuth(auth),
        metadata,
      ),
    createDataService: createDataService ? (auth) => createDataService(auth) : undefined,
    createEventService: eventRegistry
      ? (auth) => {
          // Without a resolver this is the pool's own `db`, unchanged.
          const authDb = dataPlaneForAuth(auth);
          return createEventEmitter({
            db: authDb,
            auth,
            registry: eventRegistry,
            audit: audit ?? createAuditService({ db: authDb, auth, ...auditFailureOption }),
          });
        }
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
      approvals: poolConfig.approvals,
      authorizationProvider: poolConfig.authorizationProvider,
      onCapabilityError: poolConfig.onCapabilityError,
      onTelemetrySpan: poolConfig.onTelemetrySpan,
      onAuditWriteFailure: poolConfig.onAuditWriteFailure,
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

  const schedulePlanes = poolConfig.schedulePlanes;
  const schedulerConfig: SchedulerConfig = {
    db,
    registry: flows,
    engine: flowEngine,
    pollIntervalMs: schedulerPollIntervalMs,
    ...(scheduleMaxCatchUp !== undefined ? { maxCatchUp: scheduleMaxCatchUp } : {}),
    logger,
    // Under a resolver tenant-plane schedules start their flows on that plane; with schedule
    // planes alone the flows keep the pool plane, so their ticks and executions live there.
    ...(dataPlaneResolver
      ? {
          resolver: dataPlaneResolver,
          listTenantRefs: listedTenantRefs,
          tenantExecutions: 'schedule-plane' as const,
        }
      : schedulePlanes
        ? {
            resolver: schedulePlanes.resolver,
            listTenantRefs: schedulePlanes.listTenantRefs,
            tenantExecutions: 'pool' as const,
          }
        : {}),
  };
  if (!dataPlaneResolver && schedulePlanes) {
    logger.info('Flow scheduler runs on the pool plane and every tenant plane the host lists');
  }
  const scheduler = enableScheduler ? createFlowScheduler(schedulerConfig) : null;
  let flowRunnerTimer: ReturnType<typeof setInterval> | null = null;
  let stopping = false;

  /**
   * The poll tick running now: the pool dead-letter sweep, then a free runner slot. One at a
   * time, so the sweep never runs beside itself.
   */
  let flowTickInFlight: Promise<void> | null = null;
  /** Runner slots alive now; each claims and drains executions one after another. */
  const flowSlots = new Set<Promise<void>>();
  /** Executions the slots are draining, one entry per claim, in claim order, for the shutdown log. */
  const drainingExecutions = new Set<{ executionId: string }>();
  function drainingExecutionIds(): string[] {
    return [...drainingExecutions].map((entry) => entry.executionId);
  }
  function triggerFlowCycle(): void {
    // Every slot busy: nothing to claim for, so no sweep either (as when one cycle ran at a time).
    if (
      !enableFlowRunner ||
      !running ||
      stopping ||
      flowTickInFlight ||
      flowSlots.size >= flowConcurrency
    ) {
      return;
    }
    const tick = runFlowTick().finally(() => {
      if (flowTickInFlight === tick) flowTickInFlight = null;
    });
    flowTickInFlight = tick;
  }
  /**
   * Sweep and claim queries in flight (one per slot at most, plus the tick's sweep). stop()
   * waits for them so the host can close the database right after; a step already running is
   * left to finish on its own unless stop() was given a deadline or shutdown timeout.
   */
  const pollsInFlight = new Set<Promise<unknown>>();
  function polling<T>(work: Promise<T>): Promise<T> {
    pollsInFlight.add(work);
    return work.finally(() => {
      pollsInFlight.delete(work);
    });
  }
  let lastTenantSweepAt = -Infinity;
  /**
   * The tenant-plane dead-letter sweep in flight. It runs beside the claim cycle, never inside
   * it, so an unreachable plane cannot hold up claiming; stop() waits for it like a poll.
   */
  let tenantSweepInFlight: Promise<void> | null = null;
  /** When each sweep source last warned: the pool, the tenant list, and every tenant plane apart. */
  const lastSweepWarningAt = new Map<string, number>();

  function warnSweepFailed(
    err: unknown,
    source: 'pool' | 'tenant-list' | { tenantRef: string },
  ): void {
    // A missing dead-letter table fails every cycle; say so once a minute, not once a second.
    // Counted per source, so one failing source never hides another.
    const key = typeof source === 'string' ? source : `tenant-plane:${source.tenantRef}`;
    if (Date.now() - (lastSweepWarningAt.get(key) ?? -Infinity) < 60_000) return;
    lastSweepWarningAt.set(key, Date.now());
    logger.warn('Flow dead-letter sweep failed', {
      ...(typeof source === 'string'
        ? { source }
        : { source: 'tenant-plane', tenantRef: source.tenantRef }),
      ...describeError(err),
    });
  }

  /**
   * Where each database's failed-flow sweep starts next time: the start of its last pass that
   * found everything moved, less `FAILED_SWEEP_MARGIN_MS`. Absent until a first complete pass,
   * which reads every failed execution once; later passes read only those updated since.
   */
  const failedSweepSince = new Map<string, Date>();
  const configuredSweepIntervalMs = poolConfig.deadLetterSweepIntervalMs;
  const poolDeadLetterSweepIntervalMs =
    configuredSweepIntervalMs !== undefined && Number.isFinite(configuredSweepIntervalMs)
      ? Math.max(0, configuredSweepIntervalMs)
      : Math.min(60_000, Math.max(flowPollIntervalMs * 10, 100));
  let lastPoolSweepAt = -Infinity;

  /**
   * One database's failed-flow sweep, through its watermark. Resolves true when it moved a full
   * batch, so more may be waiting. Throws what the sweep throws.
   */
  async function sweepFailedOn(planeDb: PostgresJsDatabase, source: string): Promise<boolean> {
    const startedAt = Date.now();
    const limit = 100;
    const { found, moved } = await sweepFailedFlowsSince(planeDb, {
      limit,
      updatedSince: failedSweepSince.get(source),
    });
    // Advance only past a pass that left nothing behind; otherwise the same window again.
    if (found < limit && moved === found) {
      if (failedSweepSince.size >= 10_000 && !failedSweepSince.has(source)) {
        const oldest = failedSweepSince.keys().next().value;
        if (oldest !== undefined) failedSweepSince.delete(oldest);
      }
      failedSweepSince.set(source, new Date(startedAt - FAILED_SWEEP_MARGIN_MS));
    }
    return moved >= limit;
  }

  /**
   * Snapshot failed pool executions that have no dead letter yet. Runs immediately on the first
   * cycle and at most once per `poolDeadLetterSweepIntervalMs` thereafter (10× poll interval,
   * capped at 60s, unless `deadLetterSweepIntervalMs` is set) so healthy poll ticks avoid
   * blocking on an anti-join before claiming work. A backlog drains one batch per tick.
   * Never throws.
   */
  async function sweepPoolDeadLetters(): Promise<void> {
    const now = Date.now();
    if (now - lastPoolSweepAt < poolDeadLetterSweepIntervalMs) return;
    lastPoolSweepAt = now;
    try {
      if (await sweepFailedOn(db, 'pool')) lastPoolSweepAt = -Infinity;
    } catch (err) {
      // Nothing was swept: try again on the next tick rather than an interval later.
      lastPoolSweepAt = -Infinity;
      warnSweepFailed(err, 'pool');
    }
  }

  /**
   * The same snapshot on each listed tenant plane (where tenant flows live), one plane after
   * another, and the plane's due deferred flow starts. A backstop only: `failFlow` already
   * writes the dead letter on the execution's plane. Never throws, and stops at the next plane
   * once the pool is stopping.
   */
  async function sweepTenantDeadLetters(resolver: DataPlaneResolver): Promise<void> {
    let tenantRefs: string[];
    try {
      tenantRefs = await listedTenantRefs();
    } catch (err) {
      warnSweepFailed(err, 'tenant-list');
      return;
    }
    for (const tenantRef of tenantRefs) {
      if (!running) return;
      // One plane held at a time, and only for its sweep and intent recovery.
      let lease: DataPlaneLease;
      try {
        lease = await acquireDataPlane(resolver, tenantRef, { purpose: 'background' });
      } catch (err) {
        warnSweepFailed(err, { tenantRef });
        continue;
      }
      try {
        try {
          await sweepFailedOn(lease.handle.db, `tenant-plane:${tenantRef}`);
        } catch (err) {
          warnSweepFailed(err, { tenantRef });
          continue;
        }
        // Deferred flow starts a request or a step on this plane committed and never started.
        if (enableFlowRunner && running) {
          await recoverIntentsOn(lease.handle.db, `tenant-plane:${tenantRef}`);
        }
      } finally {
        lease.release();
      }
    }
  }

  /**
   * With a resolver, start the tenant-plane sweep once a minute (counted from the end of the
   * previous one) without awaiting it: an unreachable plane can take a connect timeout per
   * sweep, and the cycle keeps claiming on every plane meanwhile. One sweep at a time, and none
   * once stop() has begun: stop() reads `tenantSweepInFlight` only once, after the cycle's poll.
   */
  function startTenantSweepWhenDue(): void {
    if (!dataPlaneResolver || !running || tenantSweepInFlight) return;
    if (Date.now() - lastTenantSweepAt < 60_000) return;
    lastTenantSweepAt = Date.now();
    const sweep = sweepTenantDeadLetters(dataPlaneResolver)
      .catch((err) => warnSweepFailed(err, 'tenant-list'))
      .finally(() => {
        lastTenantSweepAt = Date.now();
        if (tenantSweepInFlight === sweep) tenantSweepInFlight = null;
      });
    tenantSweepInFlight = sweep;
  }

  let intentRecoveryTimer: ReturnType<typeof setInterval> | null = null;
  /** The deferred-start recovery sweep in flight; stop() waits for it like a poll. */
  let intentRecoveryInFlight: Promise<void> | null = null;
  const lastIntentWarningAt = new Map<string, number>();

  async function recoverIntentsOn(planeDb: PostgresJsDatabase, source: string): Promise<void> {
    try {
      await recoverFlowStartIntents({
        db: planeDb,
        start: (intent) =>
          flowEngine.start(intent.flowName, intent.input, intent.auth, {
            executionId: intent.executionId,
            traceparent: intent.traceparent,
          }),
        logger,
      });
    } catch (err) {
      // A database not yet migrated fails every sweep; say so once a minute per source.
      if (Date.now() - (lastIntentWarningAt.get(source) ?? -Infinity) < 60_000) return;
      lastIntentWarningAt.set(source, Date.now());
      logger.warn('Deferred flow start recovery failed', { source, ...describeError(err) });
    }
  }

  /**
   * Start leftover deferred flow starts on the pool. Tenant planes are recovered by the
   * once-a-minute tenant sweep, which already visits every listed plane.
   */
  function triggerIntentRecovery(): void {
    if (!running || intentRecoveryInFlight) return;
    const sweep = recoverIntentsOn(db, 'pool').finally(() => {
      if (intentRecoveryInFlight === sweep) intentRecoveryInFlight = null;
    });
    intentRecoveryInFlight = sweep;
  }

  let retentionTimer: ReturnType<typeof setInterval> | null = null;
  let retentionFirstRun: ReturnType<typeof setTimeout> | null = null;
  /** The retention sweep in flight; stop() waits for it like a poll. */
  let retentionInFlight: Promise<void> | null = null;
  const lastRetentionWarningAt = new Map<string, number>();

  function warnRetentionFailed(err: unknown, source: string): void {
    if (Date.now() - (lastRetentionWarningAt.get(source) ?? -Infinity) < 60_000) return;
    lastRetentionWarningAt.set(source, Date.now());
    logger.warn('Framework retention sweep failed', { source, ...describeError(err) });
  }

  function reportRetention(source: string, result: Partial<FrameworkRetentionResult>): void {
    const { missingIndexes, ...counts } = result;
    const deleted = Object.values(counts).reduce<number>(
      (sum, value) => sum + (typeof value === 'number' ? value : 0),
      0,
    );
    if (deleted > 0) logger.info('Framework retention pruned finished rows', { source, ...counts });
    if (missingIndexes && missingIndexes.length > 0) {
      // Once per pass (hourly by default): the classes stay skipped on this database until
      // the indexes exist, rather than scanning whole tables.
      logger.warn(
        'Framework retention skipped tables whose index is missing; run `plumbus migrate generate` and apply it',
        { source, missingIndexes },
      );
    }
  }

  /**
   * One retention pass: the pool's database, then (under a resolver) the spine's superseded
   * hints and every listed tenant plane in turn. Never throws; stops at the next plane once
   * the pool is stopping.
   */
  async function runRetention(
    options: NonNullable<ReturnType<typeof resolveFrameworkRetentionOptions>>,
  ): Promise<void> {
    const spine = dataPlaneResolver ? { spineDb: db } : {};
    try {
      const result = await pruneFrameworkTables(db, {
        ...options,
        coreSchema: durableSchema,
        ...spine,
      });
      reportRetention('pool', result);
    } catch (err) {
      warnRetentionFailed(err, 'pool');
    }
    if (!dataPlaneResolver) return;
    if (!running) return;
    try {
      reportRetention('spine', await pruneSpineDispatchHints(db, options));
    } catch (err) {
      warnRetentionFailed(err, 'spine');
    }
    let tenantRefs: string[];
    try {
      tenantRefs = await listedTenantRefs();
    } catch (err) {
      warnRetentionFailed(err, 'tenant-list');
      return;
    }
    for (const tenantRef of tenantRefs) {
      if (!running) return;
      try {
        const result = await withDataPlane(
          dataPlaneResolver,
          tenantRef,
          (handle) =>
            pruneFrameworkTables(handle.db, {
              ...options,
              coreSchema: durableSchema,
              // Approvals are wherever the host put its approval store: look in both.
              approvalsSchema: [durableSchema, handle.coreSchema],
              spineDb: db,
            }),
          { purpose: 'background' },
        );
        reportRetention(`tenant-plane:${tenantRef}`, result);
      } catch (err) {
        warnRetentionFailed(err, `tenant-plane:${tenantRef}`);
      }
    }
  }

  function triggerRetention(): void {
    if (!retention || !running || retentionInFlight) return;
    const sweep = runRetention(retention).finally(() => {
      if (retentionInFlight === sweep) retentionInFlight = null;
    });
    retentionInFlight = sweep;
  }

  /** Hand a running execution back between steps; a failure leaves it to lease expiry. */
  async function releaseForShutdown(executionId: string, leaseToken?: string): Promise<void> {
    try {
      const released = await flowEngine.releaseClaim(executionId, leaseToken);
      logger.info('Worker stopping: released the flow execution for another worker', {
        executionId,
        workerId: flowEngine.workerId,
        released,
      });
    } catch (err) {
      logger.warn('Worker stopping: could not release the flow execution; its lease expires', {
        executionId,
        workerId: flowEngine.workerId,
        ...describeError(err),
      });
    }
  }

  function flowRunnerAuth(): AuthContext {
    return { userId: 'system-flow-runner', roles: ['system'], scopes: [], provider: 'worker' };
  }

  async function runFlowTick(): Promise<void> {
    try {
      await polling(sweepPoolDeadLetters());
      startTenantSweepWhenDue();
      startFlowSlot();
    } catch (err) {
      logger.error('Flow claim cycle failed', describeError(err));
    }
  }

  /**
   * Start one runner slot when the pool is running and a slot is free. Called by the poll tick
   * and by a slot that just claimed work (more may be waiting), so busy periods fill every slot
   * within a few claims while an idle pool still sends one claim query per poll.
   */
  function startFlowSlot(): void {
    if (!enableFlowRunner || !running || flowSlots.size >= flowConcurrency) return;
    const slot = runFlowSlot()
      .catch((err) => logger.error('Flow claim cycle failed', describeError(err)))
      .finally(() => {
        flowSlots.delete(slot);
      });
    flowSlots.add(slot);
  }

  /**
   * One runner slot: claim an execution, drain it, claim the next, up to `flowClaimBatchSize`
   * claims, without waiting for the other slots or the poll interval. Ends when nothing is
   * claimable, at the claim limit, or once stop() has begun.
   */
  async function runFlowSlot(): Promise<void> {
    // Lease only work that can start now. Prefetched rows otherwise wait behind
    // long steps without a heartbeat, and another poll can reclaim them.
    const cycleLimit = poolConfig.flowClaimBatchSize ?? 50;
    for (let count = 0; count < cycleLimit && running; count += 1) {
      const claimed = await polling(claimForSlot());
      if (claimed.length === 0) break;
      startFlowSlot();
      // Without a resolver the claim's rows share one context on the pool's plane; the
      // resolver path builds each row's context from its claimed tenant.
      const baseCtx = dataPlaneResolver ? undefined : buildFlowRunnerContext(flowRunnerAuth());
      for (const { row, lane } of claimed) {
        if (!running || stopping) {
          // Claimed in this batch but never started: hand it back for another worker.
          await flowEngine.releaseUnstartedClaim?.(row.id, row.leaseToken ?? undefined);
          releaseLane(lane);
          continue;
        }
        await runClaimedExecution(row, baseCtx, lane);
      }
    }
  }

  type ClaimedRow = Awaited<ReturnType<typeof flowEngine.claimNext>>[number];

  /** Claims under flow lanes run one at a time, each on the counts the previous one left. */
  let laneClaimChain: Promise<unknown> = Promise.resolve();
  /**
   * Executions handed back because they broke a lane (see `FlowLaneEntry.exceeded`): left out
   * of claims until a running execution ends (or a minute passes), so they cannot loop.
   */
  const laneDeferred = new Map<string, number>();

  function laneDeferredIds(): string[] {
    const now = Date.now();
    for (const [id, until] of laneDeferred) if (until <= now) laneDeferred.delete(id);
    return [...laneDeferred.keys()];
  }

  function reportLanes(): void {
    if (!laneTracker || !resolvedLanes || !metrics) return;
    const snapshot = laneTracker.snapshot();
    metrics.flowLaneRunning?.set(snapshot.running.untenanted, { lane: 'untenanted' });
    metrics.flowLaneRunning?.set(snapshot.running.tenanted, { lane: 'tenanted' });
    for (const lane of resolvedLanes.lanes) {
      metrics.flowLaneRunning?.set(snapshot.running.byLane[lane.name] ?? 0, {
        lane: `lane:${lane.name}`,
      });
    }
    for (const kind of ['untenanted-reserve', 'tenant', 'flow', 'lane'] as const) {
      metrics.flowLanesFull?.set(snapshot.full.filter((full) => full.kind === kind).length, {
        kind,
      });
    }
  }

  /**
   * Claim one execution for a runner slot. Without flow lanes this is `claimNext(1)`, exactly
   * as before. With them, the claims the lanes allow are tried in order (fairest first) and
   * the claimed execution is counted before the next slot may claim.
   */
  async function claimForSlot(): Promise<Array<{ row: ClaimedRow; lane?: FlowLaneEntry }>> {
    const tracker = laneTracker;
    if (!tracker) return (await flowEngine.claimNext(1)).map((row) => ({ row }));
    const claim = laneClaimChain.then(async () => {
      const deferred = laneDeferredIds();
      for (const filter of tracker.claimPlan()) {
        const rows = await flowEngine.claimNext(
          1,
          deferred.length > 0 ? { ...filter, excludeExecutions: deferred } : filter,
        );
        if (rows.length === 0) continue;
        const claimed = rows.map((row) => ({
          row,
          lane: tracker.admit({
            executionId: row.id,
            tenant: claimedTenantRef(row),
            flow: claimedFlowName(row),
          }),
        }));
        reportLanes();
        return claimed;
      }
      return [];
    });
    laneClaimChain = claim.catch(() => undefined);
    return claim;
  }

  /** Stop counting a drained execution; executions handed back for a lane may be claimed again. */
  function releaseLane(lane: FlowLaneEntry | undefined): void {
    if (!lane || !laneTracker) return;
    laneTracker.release(lane);
    laneDeferred.clear();
    reportLanes();
  }

  /** Drain one claimed execution; never throws (a failure finalizes the row as failed). */
  async function runClaimedExecution(
    row: ClaimedRow,
    baseCtx: import('../types/context.js').ExecutionContext | undefined,
    lane?: FlowLaneEntry,
  ): Promise<void> {
    const systemAuth = flowRunnerAuth();
    // The claim's fencing token: every write the engine makes for this run carries it,
    // and a runner that lost it can no longer finalize the execution.
    const leaseToken = row.leaseToken ?? undefined;
    // This claim's own entries: removed in `finally` only while they are still this claim's.
    let unitPlane: { db: PostgresJsDatabase } | undefined;
    const draining = { executionId: row.id };
    // The planes this drain holds (the execution's own, and its repositories' when resolved
    // separately): leased until the drain ends, so no other tenant's work closes them.
    const leases: DataPlaneLease[] = [];
    drainingExecutions.add(draining);
    try {
      const executionPlane = await flowEngine.acquireExecutionPlane(row.id);
      if (executionPlane) leases.push(executionPlane);
      if (lane?.exceeded) {
        // The claim filter missed it (its spine hint names another tenant route or definition
        // than its row): hand it back for a worker with room, and leave it out of this one's
        // claims until a running execution ends.
        logger.warn('Claimed a flow execution a flow lane holds back; released it', {
          executionId: row.id,
          flowName: lane.flow,
          tenantId: lane.tenant ?? null,
          lane: lane.exceeded.kind,
          key: lane.exceeded.key,
        });
        if (laneDeferred.size >= 10_000) laneDeferred.clear();
        laneDeferred.set(row.id, Date.now() + 60_000);
        try {
          await flowEngine.releaseClaim(row.id, leaseToken);
        } catch (releaseErr) {
          logger.warn('Could not release the flow execution; its lease expires', {
            executionId: row.id,
            ...describeError(releaseErr),
          });
        }
        return;
      }
      // Resolving inside the per-row try means an unknown or absent tenant
      // fails this execution the same way a failing step does, instead of
      // aborting the cycle for every other tenant in the batch.
      // The unit's auth carries the row's tenant, so the repositories, audit and durable
      // schema the context is wired with are the resolved plane's — not the pool's.
      const unitTenantRef = resolveTenantRef({
        ...systemAuth,
        tenantId: claimedTenantRef(row),
      });
      const unitAuth = unitTenantRef ? { ...systemAuth, tenantId: unitTenantRef } : systemAuth;
      const unitDb = baseCtx
        ? db
        : await resolveUnitDataPlane(unitTenantRef, leases, executionPlane);
      unitPlane = { db: unitDb };
      unitPlanes.set(row.id, unitPlane);
      const ctx = baseCtx ?? buildFlowRunnerContext(unitAuth, unitDb);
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
      //
      // Once stop() has begun, the step running now finishes and the execution is
      // released (lease expired now, spine hint ready) rather than drained further, so
      // another worker continues it at once.
      const maxStepsPerCycle = 1000;
      let stepsRun = 0;
      while (stepsRun < maxStepsPerCycle) {
        const result = await flowEngine.runNext(row.id, ctx, leaseToken);
        stepsRun += 1;
        if (result.status !== FlowStatus.Running) {
          break;
        }
        if (!running) {
          await releaseForShutdown(row.id, leaseToken);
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
      }
    } catch (err) {
      // No free data-plane slot right now is not the flow's failure: hand the claim back so a
      // later cycle runs it once a plane is released.
      if (err instanceof DataPlaneCapacityError) {
        logger.warn('No data-plane slot for a claimed flow execution; released for a later cycle', {
          executionId: row.id,
          workerId: flowEngine.workerId,
          ...describeError(err),
        });
        try {
          await flowEngine.releaseClaim(row.id, leaseToken);
        } catch (releaseErr) {
          logger.warn('Could not release the flow execution; its lease expires', {
            executionId: row.id,
            ...describeError(releaseErr),
          });
        }
        return;
      }
      if (err instanceof FlowStepAbandonedError) {
        logger.warn('Flow step abandoned at worker shutdown; lease left to expire', {
          executionId: row.id,
          workerId: flowEngine.workerId,
        });
        return;
      }
      // A missing definition is not a failure: the engine released the execution for a
      // worker that has it, and already logged `definition-unavailable`.
      if (!(err instanceof FlowDefinitionUnavailableError)) {
        logger.error('Flow execution run failed', {
          executionId: row.id,
          workerId: flowEngine.workerId,
          ...describeError(err),
        });
      }
      // Finalize the row as failed so the next poll cycle doesn't re-claim
      // it via the `status='running' AND lease_expires_at < now()`
      // crash-recovery branch in claimNext and spin forever. The engine
      // fences the write with this claim's token, so a runner whose lease
      // was lost (or whose flow was cancelled) never fails another
      // worker's execution.
      try {
        await flowEngine.markFailedFromRunner(row.id, err, leaseToken);
      } catch (finalizeErr) {
        logger.error('Failed to finalize flow execution after run error', {
          executionId: row.id,
          workerId: flowEngine.workerId,
          ...describeError(finalizeErr),
        });
      }
    } finally {
      drainingExecutions.delete(draining);
      if (unitPlane && unitPlanes.get(row.id) === unitPlane) unitPlanes.delete(row.id);
      for (const lease of leases) lease.release();
      if (lane) {
        // A handed-back execution keeps its place in `laneDeferred` until another one ends.
        if (lane.exceeded) laneTracker?.release(lane);
        else releaseLane(lane);
      }
    }
  }

  /**
   * Build the base context a claimed unit of work runs with.
   *
   * `contextDb` defaults to the pool's own database, which is what every caller
   * passes unless a `dataPlaneResolver` resolved a different plane for this
   * particular unit of work.
   */
  function buildFlowRunnerContext(
    systemAuth: AuthContext = {
      userId: 'system-flow-runner',
      roles: ['system'],
      scopes: [],
      provider: 'worker',
    },
    contextDb: PostgresJsDatabase = db,
    metadata?: { correlationId: string; flowId: string; traceparent?: string },
  ): import('../types/context.js').ExecutionContext {
    // A unit on a resolved tenant plane gets no job queue: its transaction would write the job
    // intent on the plane while publication, recovery and the job consumer all read the pool, so
    // the job would never run (or would run against the pool with the tenant's auth). Its
    // `ctx.jobs.enqueue` throws until the job pipeline is plane-aware.
    const jobs =
      poolConfig.capabilities && contextDb === db
        ? createJobDispatchService({
            db,
            jobQueue: jobsQueue,
            resolveCapability: (name) => poolConfig.capabilities?.get(name),
            auth: systemAuth,
            source: 'flow',
            correlationId: metadata?.correlationId,
            traceparent: metadata?.traceparent,
            logger,
          })
        : undefined;
    if (poolConfig.entities && eventRegistry) {
      return createExecutionContext(
        wireContextDependencies(
          {
            db: contextDb,
            auth: systemAuth,
            correlationId: metadata?.correlationId,
            traceparent: metadata?.traceparent,
            getCausationId: () => metadata?.flowId,
            // The host audit records on the pool; a tenant unit keeps its plane-local audit.
            ...(contextDb === db && audit ? { audit } : {}),
            entities: poolConfig.entities,
            events: eventRegistry,
            encryptionKey: hoistedEncryptionKey,
            onAuditWriteFailure: poolConfig.onAuditWriteFailure,
            durableDispatch:
              dataPlaneResolver && !unitsOnControlPlane ? { schemaName: durableSchema } : undefined,
          },
          {
            jobs,
            traceparent: metadata?.traceparent,
            onTelemetrySpan: poolConfig.onTelemetrySpan,
            flows: createFlowService(flowEngine, systemAuth, flows),
            ai: poolConfig.aiService,
            logger,
            config: poolConfig.config as unknown as Record<string, unknown>,
            ...hoistedCapRuntime,
            ...hoistedApprovalExtras,
            ...(artifacts ? { artifacts } : {}),
          },
        ),
      );
    }

    const systemAudit =
      audit ?? createAuditService({ db: contextDb, auth: systemAuth, ...auditFailureOption });
    const dataService = poolConfig.createDataService
      ? poolConfig.createDataService(systemAuth)
      : ({} as DataService);
    const eventService = eventRegistry
      ? createEventEmitter({
          db: contextDb,
          auth: systemAuth,
          correlationId: metadata?.correlationId,
          traceparent: metadata?.traceparent,
          causationId: metadata?.flowId,
          registry: eventRegistry,
          audit: systemAudit,
        })
      : undefined;
    return createExecutionContext({
      auth: systemAuth,
      traceparent: metadata?.traceparent,
      onTelemetrySpan: poolConfig.onTelemetrySpan,
      data: dataService,
      events: eventService,
      jobs,
      flows: createFlowService(flowEngine, systemAuth, flows),
      ai: poolConfig.aiService,
      audit: systemAudit,
      logger,
      config: poolConfig.config as unknown as Record<string, unknown>,
      ...(poolConfig.capabilities ? buildCapabilityRuntimeDeps(poolConfig.capabilities) : {}),
      ...hostApprovalRuntimeExtras(poolConfig),
      ...(artifacts ? { artifacts } : {}),
    });
  }

  if (dataPlaneResolver && enableFlowRunner && flowsQueue) {
    logger.warn(
      'Flow step queue consumer not started: it builds its context synchronously and cannot ' +
        'resolve a data plane per unit of work. The polling flow runner covers the same work; ' +
        'lower flowPollIntervalMs if the added latency matters.',
    );
  }

  const flowStepConsumer =
    enableFlowRunner && flowsQueue && !dataPlaneResolver
      ? createFlowStepConsumer({
          flowsQueue,
          engine: flowEngine,
          buildContext: buildFlowRunnerContext,
          logger,
          metrics,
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
    if (!flowEngine.releaseUnstartedClaims) return;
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

      // Schema preflight: the engine reads the claim, wait, provenance and
      // definition-pin columns the framework added to flow_executions.
      // Consumers who upgrade `@plumbus/core` but skip `plumbus migrate apply`
      // would otherwise hit a cryptic query error on the first claim cycle.
      // Probe the columns once at startup and emit an actionable error instead.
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
      lastPoolSweepAt = -Infinity;
      jobRecoveryAbort = new AbortController();
      flowEngine.resumeClaims?.();
      if (poolConfig.capabilities?.getAll().some((capability) => capability.kind === 'job')) {
        jobPublishTimer = setInterval(() => recoverJobs(0), 1000);
        recoverJobs(0);
      }

      if (enableFlowRunner) {
        flowRunnerTimer = setInterval(triggerFlowCycle, flowPollIntervalMs);
        triggerFlowCycle();
        intentRecoveryTimer = setInterval(
          triggerIntentRecovery,
          poolConfig.flowStartRecoveryIntervalMs ?? 10_000,
        );
        triggerIntentRecovery();
        if (retention) {
          retentionTimer = setInterval(triggerRetention, retention.intervalMs);
          // The first pass a minute after start (sooner with a shorter interval), not at boot.
          retentionFirstRun = setTimeout(triggerRetention, Math.min(retention.intervalMs, 60_000));
          logger.info('Framework retention sweep scheduled', {
            keepDays: retention.keepDays,
            intervalMs: retention.intervalMs,
          });
        }
        logger.info('Flow execution runner started');
      }

      if (dispatcher) {
        dispatcher.start();
        const pump = dispatcherConfig.pumpEventOutbox;
        logger.info('Outbox dispatcher started', {
          eventOutbox: typeof pump === 'function' ? 'per plane' : pump === false ? 'off' : 'on',
        });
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

    async stop(options?: WorkerPoolStopOptions) {
      if (!running || stopping) return;
      running = false;
      stopping = true;
      logger.info('Shutting down worker pool...');
      /** What is left of the shutdown budget: until the deadline, else the configured timeout. */
      const remainingStopMs = (): number =>
        options?.deadlineAt !== undefined
          ? Math.max(0, options.deadlineAt - Date.now())
          : (poolConfig.flowStopTimeoutMs ?? poolConfig.config.queue?.shutdownTimeoutMs ?? 10_000);
      clearInterval(jobPublishTimer);
      clearJobDrainHandles();
      jobRecoveryAbort?.abort();
      if (publishingJobs) {
        const stopTimeoutMs = remainingStopMs();
        if (!(await settlesWithin([publishingJobs], stopTimeoutMs))) {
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
        if (intentRecoveryTimer) clearInterval(intentRecoveryTimer);
        intentRecoveryTimer = null;
        await Promise.all([...pollsInFlight].map((poll) => poll.catch(() => undefined)));
        // The tenant sweeps end at their next plane now that `running` is false.
        await tenantSweepInFlight?.catch(() => undefined);
        await intentRecoveryInFlight?.catch(() => undefined);
        if (retentionTimer) clearInterval(retentionTimer);
        if (retentionFirstRun) clearTimeout(retentionFirstRun);
        retentionTimer = null;
        retentionFirstRun = null;
        await retentionInFlight?.catch(() => undefined);
      }
      // Take no more queue wake messages before waiting, so no new step starts.
      if (flowStepConsumer) {
        flowStepConsumer.stop();
        logger.info('Flow step queue consumer stopped');
      }

      const waitForFlowSteps =
        options?.deadlineAt !== undefined ||
        poolConfig.flowStopTimeoutMs !== undefined ||
        poolConfig.config.queue?.shutdownTimeoutMs !== undefined;
      const stopTimeoutMs = remainingStopMs();

      // Claim nothing more and start no new flow step. Executions claimed but not started
      // (the rest of a claimed batch, the next step of a drain) are handed back now, so
      // another worker takes them at once instead of after a full lease period.
      flowEngine.pauseClaims?.();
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

      const pendingFlowWork = (): Promise<unknown>[] =>
        waitForFlowSteps
          ? [
              ...flowSlots,
              ...(flowTickInFlight ? [flowTickInFlight] : []),
              ...(flowStepConsumer?.inFlight?.() ?? []),
            ]
          : [];
      const pendingDeliveries = (): Promise<unknown>[] =>
        deliveryWorkers.flatMap((worker) => worker.inFlight?.() ?? []);
      const pendingWork = (): Promise<unknown>[] => [
        ...pendingFlowWork(),
        ...(durableDeliveries ? pendingDeliveries() : []),
      ];
      if (pendingWork().length > 0) {
        const executionIds = drainingExecutionIds();
        if (executionIds.length > 0) {
          logger.info('Worker stopping: waiting for the running flow steps', {
            executionIds,
            workerId: flowEngine.workerId,
          });
        }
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
          const abandoned = flowEngine.abandonActiveSteps?.() ?? [];
          const abandonedEventIds = durableDeliveries
            ? deliveryWorkers.flatMap((worker) => worker.abandonActive?.() ?? [])
            : [];
          if (abandoned.length > 0 || pendingFlowWork().length > 0) {
            logger.warn(
              options?.deadlineAt !== undefined
                ? 'Flow steps still running at the shutdown deadline; abandoned, their leases expire'
                : 'Flow steps did not finish before the shutdown timeout; abandoned them (results will be discarded, leases left to expire for redelivery)',
              {
                executionIds: drainingExecutionIds(),
                stopTimeoutMs,
                abandonedExecutionIds: abandoned,
                workerId: flowEngine.workerId,
              },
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
      } else if (enableFlowRunner) {
        logger.info('Flow execution runner stopped');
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

    get flowCycleInFlight() {
      return flowTickInFlight !== null || flowSlots.size > 0;
    },

    get flowExecutionsInFlight() {
      return drainingExecutionIds();
    },

    get flowLanes() {
      return laneTracker?.snapshot();
    },

    wakeOutbox(tenantRef?: string) {
      dispatcher?.wake(tenantRef);
    },
  };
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
