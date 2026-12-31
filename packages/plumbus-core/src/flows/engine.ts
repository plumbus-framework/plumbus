import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, inArray, is, isNull, lte, or, type SQL, sql } from 'drizzle-orm';
import { PgDatabase } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import type { ApprovalService } from '../approvals/types.js';
import { parseDurationToMs, resolveRetryPolicy, retryDelay } from '../config/index.js';
import { FRAMEWORK_SCHEMA } from '../data/schema-generator.js';
import {
  ackSpineDispatch,
  advanceExecutionWakeOnDb,
  advanceSpineDispatchNotBefore,
  casAdvanceExecutionWithState,
  claimSpineDispatch,
  deadLetterSpineDispatch,
  extendSpineDispatchLease,
  findSpineDispatchTenantRoute,
  insertDispatchOutbox,
  loadExecutionState,
  markExecutionStateTerminal,
  markOutboxAckedBySpineRow,
  persistAcceptanceOnDb,
  persistRetryScheduleOnDb,
  publishOutboxToSpine,
  releaseSpineDispatch,
  retakeSpineDispatchLease,
} from '../durable/index.js';
import {
  type DispatchOutboxRow,
  type OpaqueDispatchRecord,
  SpineDeliveryState,
} from '../durable/types.js';
import {
  DataInternalError,
  DataValidationError,
  FlowCancelledError,
  FlowDefinitionUnavailableError,
  FlowDefinitionUnavailableReason,
  FlowStepAbandonedError,
  LeaseLostError,
  PlumbusError,
} from '../errors/index.js';
import type { EventQueue } from '../events/queue.js';
import {
  type ErrorExecutionDetails,
  exposeOriginalError,
  getErrorExecutionDetails,
  getOriginalError,
  validatedTraceparent,
} from '../observability/index.js';
import { createStructuredLogger } from '../observability/metrics.js';
import { acquireDataPlane } from '../tenancy/data-plane-resolver.js';
import type { DataPlaneLease, DataPlaneResolver } from '../tenancy/types.js';
import type { AuditService } from '../types/audit.js';
import type {
  AIService,
  DataService,
  EventService,
  ExecutionContext,
  FlowExecution,
  FlowWakeResult,
  LoggerService,
} from '../types/context.js';
import { BackoffStrategy, ErrorCode, FlowStepType, FlowWakeSkipReason } from '../types/enums.js';
import type { CapabilityStep, FlowDefinition, FlowStep, ParallelStep } from '../types/flow.js';
import type { AuthContext } from '../types/security.js';
import {
  BUDGET_EXHAUSTED,
  consumeExecutionBudget,
  createExecutionBudgetLedger,
  writeExecutionBudget,
} from './budget.js';
import { flowDefinitionId, hydrateCompiledFlow } from './compile-flow.js';
import type { CompiledFlowRegistry } from './compiled-registry.js';
import { databaseTime } from './database-clock.js';
import { deadLetterFlow } from './dead-letter.js';
import {
  assertSupportedDefinitionStrategy,
  DefinitionInFlightStrategy,
  type DefinitionInFlightStrategy as DefinitionInFlightStrategyName,
} from './definition-strategy.js';
import {
  createFlowExecutionRecord,
  type FlowStartOptions,
  flowAuthSchema,
} from './execution-record.js';
import type { FlowRegistry } from './registry.js';
import { flowExecutionsTable, flowScheduleTicksTable } from './schema.js';
import {
  assertTransition,
  FlowStatus,
  isTerminal,
  type StepHistoryEntry,
  StepStatus,
} from './state-machine.js';
import { buildHistoryEntry, executeStep, type StepExecutorDeps } from './step-executor.js';

/** Default lease duration: 5 minutes */
const DEFAULT_LEASE_DURATION_MS = 300_000;
/** How long a cancel from another process may go unnoticed by the running step. */
const DEFAULT_CANCEL_CHECK_INTERVAL_MS = 5_000;
/** Default claim batch size */
const DEFAULT_CLAIM_BATCH_SIZE = 50;
/** Never matches a real claim token; fences a lease extension made outside a claim scope. */
const NO_CLAIM_TOKEN = '00000000-0000-0000-0000-000000000000';
/** `flow_executions.wait_kind` of a retry backoff, which `ctx.flows.wake` leaves alone. */
const RETRY_WAIT_KIND = 'retry';
/** Stands in for a malformed execution id in a refused wake's audit record and log line. */
const MALFORMED_EXECUTION_ID = '(malformed)';

/**
 * Which rows a claim may take, with the states as SQL literals: `flow_exec_runnable_idx` is
 * partial on `status IN ('created', 'running', 'waiting')`, and Postgres uses a partial index
 * only when it can prove the query implies the index predicate — which it cannot do from bind
 * parameters under a generic prepared plan.
 */
const RUNNABLE_CLAIM_PREDICATE = sql.raw(`(
             status = '${FlowStatus.Created}'
          OR (status = '${FlowStatus.Running}' AND lease_expires_at < now())
          OR (status = '${FlowStatus.Waiting}' AND waiting_for_event IS NULL AND wake_at <= now())
        )`);

/**
 * Read the affected-row count from a Drizzle UPDATE/INSERT/DELETE result in a
 * driver-agnostic way. postgres-js exposes this as `.count` (the array-like
 * `Result` has `length === 0` when no RETURNING clause is used), while
 * node-postgres exposes it as `.rowCount`. Returning `length` is only a
 * correct fallback for queries that include `.returning(...)`.
 *
 * Historical bug: reading only `rowCount ?? length` silently returned 0 for
 * every postgres-js UPDATE without RETURNING, which caused `extendLease` to
 * always report "lease lost" even when the row was successfully updated.
 */
/** SQLSTATE 23505 on the error or the driver error it wraps. */
function isUniqueViolation(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 3; depth += 1) {
    if ((current as { code?: unknown }).code === '23505') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function getRowsAffected(result: unknown): number {
  const r = result as { rowCount?: unknown; count?: unknown; length?: unknown } | null | undefined;
  if (typeof r?.rowCount === 'number') return r.rowCount;
  if (typeof r?.count === 'number') return r.count;
  if (typeof r?.length === 'number') return r.length;
  return 0;
}

export interface FlowEngineConfig {
  db: PostgresJsDatabase;
  registry: FlowRegistry;
  stepDeps: StepExecutorDeps;
  audit?: AuditService;
  queue?: EventQueue;
  /**
   * Build the execution context a flow step runs with, from the execution's verified
   * caller identity (jobs, correlation and causation bound to the flow). Omitted, the
   * context passed to `runNext` is used.
   */
  createContext?: (
    auth: AuthContext,
    metadata: { correlationId: string; flowId: string; traceparent?: string },
  ) => ExecutionContext;
  /** Create a data service scoped to a specific auth context (for tenant isolation in flows). */
  createDataService?: (auth: AuthContext) => DataService;
  /** Create an event service scoped to a specific auth context. */
  createEventService?: (auth: AuthContext) => EventService;
  /** Called when a flow fails permanently (after retries exhausted). */
  onFlowError?: (info: {
    executionId: string;
    flowName: string;
    step: string | null;
    error: string;
    /** Last live attempt's thrown value. Non-enumerable and never persisted. */
    originalError?: unknown;
    diagnostics?: ErrorExecutionDetails;
    tenantId?: string | null;
    actor?: string;
    db?: PostgresJsDatabase;
  }) => Promise<void> | void;
  /** Unique worker identity. Auto-generated if not provided. */
  workerId?: string;
  /** Lease duration in milliseconds. Default: 300,000 (5 min). */
  flowLeaseDurationMs?: number;
  /** Heartbeat interval in milliseconds. Default: leaseDurationMs / 3. */
  flowHeartbeatIntervalMs?: number;
  /**
   * How often a running step looks whether another process cancelled its execution or took it
   * over, in milliseconds: one primary-key read, no write. The step's `ctx.signal` aborts at the
   * first look that finds so. Default: 5000. `0` turns it off, and the next heartbeat notices.
   */
  flowCancelCheckIntervalMs?: number;
  /** Max executions to claim per poll cycle. Default: 50. */
  flowClaimBatchSize?: number;
  /**
   * Most `step_history` entries a running execution keeps (core 0.9.0-beta.15): the newest
   * `stepHistoryLimit`, plus the newest completed entry of every step older than those, which
   * is what cancellation reads to choose compensations. `0` or omitted keeps every entry, as
   * before. The worker pool sets it from `workers.flowStepHistoryLimit`.
   */
  stepHistoryLimit?: number;
  /**
   * A delay step whose duration is at most this many whole milliseconds is due at once: it
   * still parks the execution and schedules its wake, at database time. Longer delays, and every
   * delay when omitted, wait their full duration. The worker pool sets it from
   * `workers.flowSkipDelaysUpToMs`, which config validation refuses in production.
   */
  skipDelaysUpToMs?: number;
  /** When set, enqueue flow step wake messages (durable queue deployments). */
  onFlowStepEnqueue?: (executionId: string, correlationId?: string) => Promise<void>;
  /** When set, schedule delayed flow wake via Redis sorted set (durable deployments). */
  onFlowDelayedSchedule?: (
    executionId: string,
    wakeAt: Date,
    correlationId?: string,
  ) => Promise<void>;
  /**
   * Optional logger used for diagnostic events (heartbeat ticks, unexpected
   * lease-extension failures, etc). If omitted, the engine is silent. The
   * worker bootstrap passes its pino-backed logger here so engine diagnostics
   * land in the same `[plumbus:worker]` stream as everything else.
   */
  logger?: LoggerService;
  /**
   * Protocol A: claim wake-ups from a spine database, then load tenant-local
   * flow_executions / execution_state via the resolver. Omitted, the engine
   * keeps today's single-database claim loop on `flow_executions`.
   */
  spineDispatch?: FlowSpineDispatchConfig;
  /**
   * Optional compiled-definition registry. When set,
   * the engine consumes compiled JSON (not live TypeScript steps):
   * `start` requires a published version and pins it on `flow_executions`.
   * Omitted: existing live-TS `FlowRegistry` path is unchanged.
   */
  compiledRegistry?: CompiledFlowRegistry;
  /** Stage 4 approval service — required for `approval-outcome` steps. */
  approvals?: ApprovalService;
  /**
   * Called when a claimed execution is released because this engine lacks its definition
   * (flow not registered, pinned compiled version missing or with another digest, or — live
   * definitions only — its current step not in the definition). The execution stays runnable
   * for a worker that has the definition; the worker pool logs and counts it here.
   */
  onDefinitionUnavailable?: (info: FlowDefinitionUnavailableInfo) => void;
  /**
   * How long this engine leaves an execution it released for a missing definition to other
   * workers before claiming it again. Default 60 000 ms.
   */
  definitionUnavailableRetryMs?: number;
  /**
   * Caller-facing `ctx.flows.resume`, `cancel`, `status` and `terminate` only act on
   * executions started by the same actor in the same tenant (default `true` since core
   * 0.9.0-beta.9). Callers holding the `system` role with no tenant (worker and other
   * internal paths) are exempt. Other callers get the same "not found" error as for an
   * unknown execution id. Set `false` (or `PLUMBUS_FLOW_ENFORCE_OWNERSHIP=false`) to let any
   * actor of the same tenant act on the execution. Cross-tenant access is always rejected.
   */
  enforceExecutionOwnership?: boolean;
  /**
   * The app's say on a caller acting on an execution somebody else started in the same tenant
   * (core 0.9.0-beta.10). Consulted only where `enforceExecutionOwnership` would refuse: the
   * caller is not the actor who started the execution, is not an untenanted `system` caller,
   * and is either in the execution's tenant or has no tenant (a platform operator). A caller of
   * another tenant is rejected before it is asked. Without it, the ownership rule refuses as
   * before. See {@link AuthorizeFlowAccess}.
   */
  authorizeFlowAccess?: AuthorizeFlowAccess;
}

/**
 * What one `claimNext` call may take (worker flow lanes, core 0.9.0-beta.15). Omitted, a claim
 * takes the oldest runnable execution as before: tenant hints first, then the engine's own
 * untenanted rows.
 */
export interface FlowClaimFilter {
  /** Leave executions of these flows unclaimed (spine hints: by definition id). */
  excludeFlows?: readonly string[];
  /** Leave executions of these tenants unclaimed; an execution with no tenant is never held by it. */
  excludeTenants?: readonly string[];
  /** Only executions with no tenant (`'untenanted'`), or only executions with one (`'tenanted'`). */
  tenancy?: 'untenanted' | 'tenanted';
  /** Try executions with no tenant before tenant ones (default: tenant hints first). */
  untenantedFirst?: boolean;
  /** Leave these executions unclaimed (one the caller just handed back). */
  excludeExecutions?: readonly string[];
  /**
   * Running execution counts per tenant for fair scheduling. Tenants with fewer running
   * executions are claimed first (tenants absent from this map count as 0), breaking ties by
   * `untenantedFirst` and then `created_at` — in a single SQL query.
   */
  tenantRunningCounts?: Readonly<Record<string, number>>;
  /**
   * Running execution count for untenanted flows (paired with `tenantRunningCounts`).
   * Defaults to `0` when omitted.
   */
  untenantedRunning?: number;
}

/** What a caller is doing to a flow execution through `ctx.flows`. */
export type FlowAccessOperation = 'resume' | 'cancel' | 'status' | 'terminate';

/** One question to the app: may this caller act on an execution another actor started? */
export interface FlowAccessRequest {
  /** The caller, as bound to `ctx.flows`: in the execution's tenant, or without a tenant. */
  auth: AuthContext;
  operation: FlowAccessOperation;
  executionId: string;
  flowName: string;
  /** Who started the execution, and in which tenant. */
  owner: FlowExecutionOwner;
}

/**
 * Lets an app allow a caller to act on a flow execution another actor of the same tenant
 * started, using the app's own authorization (a lecturer reading the status of the evaluation
 * a student's submission started, an operator cancelling a stuck run). Return `true` or
 * `{ allowed: true }` to allow; anything else, or a throw, refuses with the same "not found"
 * error as an unknown id. Export it from `app/server.ts` as `authorizeFlowAccess`, or pass it
 * as `ServerConfig.authorizeFlowAccess` / `WorkerPoolConfig.authorizeFlowAccess`.
 */
export type AuthorizeFlowAccess = (
  request: FlowAccessRequest,
) =>
  | Promise<boolean | { allowed: boolean; reason?: string }>
  | boolean
  | { allowed: boolean; reason?: string };

export interface FlowDefinitionUnavailableInfo {
  executionId: string;
  flowName: string;
  reason: FlowDefinitionUnavailableReason;
  /** The pinned compiled version, when the execution has one. */
  definitionVersion?: string;
  workerId: string;
}

export interface FlowSpineDispatchConfig {
  db: PostgresJsDatabase;
  resolver: DataPlaneResolver;
  /** Schema holding tenant durable tables. Default `core_plumbus`. */
  coreSchema?: string;
  /**
   * What a flow started with no tenant reference does. `'refuse'` (the default) is the
   * fail-closed choice a single-tenant-per-plane deployment wants. `'control-plane'` places
   * such a flow on `db` — the spine — exactly as an engine without spine dispatch would, and
   * claims it from there beside the tenant hints: control-plane work (a fleet sweep, a
   * platform procedure an operator started) has no tenant plane to live on and no private
   * state to keep off the spine.
   */
  untenanted?: 'refuse' | 'control-plane';
  /**
   * How many claims a hint survives without its tenant plane resolving before it is parked
   * as dead-lettered instead of being re-leased on every poll — a tenant whose plane is gone
   * (closed, dropped) leaves hints behind. Default 10.
   */
  maxClaimAttempts?: number;
}

/**
 * A flow execution persisted by `createExecution` and not yet announced. The creating
 * transaction must commit before `announceExecution` and `wake` run.
 */
export interface PendingFlowExecution extends FlowExecution {
  status: typeof FlowStatus.Created;
  /** The start's correlation id, or the execution id when none was given. */
  correlationId: string;
  /** Set only when spine dispatch placed the execution on its tenant's plane. */
  tenantRef?: string;
  /** The acceptance outbox row whose spine hint is published after commit (tenant-placed only). */
  acceptance?: DispatchOutboxRow;
  /** The compiled definition the execution is pinned to. */
  pin?: { flowDefinitionId: string; definitionVersion: string; definitionDigest?: string };
}

/**
 * Tenant scope for {@link createFlowEngine} `resumeWaitingByEvent`. Only
 * executions whose stored tenant equals `tenantId` are resumed; `null` means
 * "tenantless executions only".
 */
export interface FlowEventResumeScope {
  tenantId: string | null;
}

/** Stored owner of a flow execution, used by the caller-facing flow service. */
export interface FlowExecutionOwner {
  actor: string;
  tenantId: string | null;
  /** The execution's flow (core 0.9.0-beta.10+). */
  flowName: string;
}

interface FlowExecutionRow {
  id: string;
  flowName: string;
  domain: string;
  status: string;
  input: unknown;
  state: unknown;
  currentStep: string | null;
  stepHistory: unknown;
  retryCount: number;
  lastError: string | null;
  waitingForEvent: string | null;
  wakeAt: Date | null;
  actor: string;
  tenantId: string | null;
  authSnapshotJson: unknown;
  correlationId: string | null;
  traceparent?: string | null;
  triggerEventId: string | null;
  scheduleTickId?: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
  leaseOwner: string | null;
  leaseToken: string | null;
  waitKind: string | null;
  leaseExpiresAt: Date | null;
  definitionVersion: string | null;
  definitionDigest: string | null;
}

/** Legacy/corrupt snapshots never inherit the worker's privileges. */
function resolveFlowStepAuth(row: FlowExecutionRow): AuthContext | null {
  const result = flowAuthSchema.safeParse(row.authSnapshotJson);
  if (!result.success) return null;
  if ((result.data.tenantId ?? null) !== row.tenantId) return null;
  if (result.data.userId != null && result.data.userId !== row.actor) return null;
  return result.data;
}

/** Type-safe partial update payload for flow executions. */
interface FlowExecutionUpdate {
  status?: string;
  input?: unknown;
  state?: unknown;
  currentStep?: string | null;
  stepHistory?: StepHistoryEntry[] | SQL;
  retryCount?: number;
  lastError?: string | null;
  waitingForEvent?: string | null;
  wakeAt?: Date | null;
  completedAt?: Date | null;
  leaseOwner?: string | null;
  leaseToken?: string | null;
  waitKind?: string | null;
  leaseExpiresAt?: Date | null;
}

interface CachedClaimedRow {
  /** The claim the row was read or written under; another claim never uses it. */
  token: string;
  row: FlowExecutionRow;
  /** When its schedule tick was due, once a step looked it up. */
  tick?: { scheduledFor?: Date };
}

/**
 * Generate a deterministic-ish worker id for the current process.
 */
export function generateWorkerId(): string {
  return `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

type DefinitionPin = NonNullable<PendingFlowExecution['pin']>;

/** Where a claim's dispatch hint and its execution's plane are. */
interface HeldPlace {
  hint?: OpaqueDispatchRecord;
  tenantDb?: PostgresJsDatabase;
}

/**
 * Creates the flow execution engine that manages flow lifecycle:
 * start, run steps, handle wait/resume, and persist state.
 *
 * Supports lease-based claiming to prevent duplicate step execution
 * across multiple workers sharing the same database. Every claim carries a
 * token; every state write is fenced by owner, token, `status = 'running'`
 * and an unexpired lease, on whichever plane the execution's row lives.
 */
export function createFlowEngine(config: FlowEngineConfig) {
  const { db, registry, audit, onFlowError, createEventService } = config;
  const compiledRegistry = config.compiledRegistry;
  const approvals = config.approvals;
  const stepDeps: StepExecutorDeps = {
    ...config.stepDeps,
    findApprovalForExecution:
      config.stepDeps.findApprovalForExecution ??
      (approvals ? (binding) => approvals.findByExecutionId(binding) : undefined),
  };
  const workerId = config.workerId ?? generateWorkerId();
  const leaseDurationMs = config.flowLeaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  const heartbeatIntervalMs = config.flowHeartbeatIntervalMs ?? Math.floor(leaseDurationMs / 3);
  const cancelCheckIntervalMs =
    config.flowCancelCheckIntervalMs ?? DEFAULT_CANCEL_CHECK_INTERVAL_MS;
  if (!Number.isSafeInteger(cancelCheckIntervalMs) || cancelCheckIntervalMs < 0) {
    throw new PlumbusError(
      ErrorCode.Validation,
      `flowCancelCheckIntervalMs must be a whole number of milliseconds, 0 or more (received ${String(cancelCheckIntervalMs)})`,
    );
  }
  const claimBatchSize = config.flowClaimBatchSize ?? DEFAULT_CLAIM_BATCH_SIZE;
  const stepHistoryLimit = config.stepHistoryLimit ?? 0;
  if (!Number.isSafeInteger(stepHistoryLimit) || stepHistoryLimit < 0) {
    throw new PlumbusError(
      ErrorCode.Validation,
      `stepHistoryLimit must be a whole number, 0 or more (received ${String(stepHistoryLimit)})`,
    );
  }
  const skipDelaysUpToMs = config.skipDelaysUpToMs;
  if (
    skipDelaysUpToMs !== undefined &&
    (!Number.isSafeInteger(skipDelaysUpToMs) || skipDelaysUpToMs < 0)
  ) {
    throw new PlumbusError(
      ErrorCode.Validation,
      `skipDelaysUpToMs must be a whole number of milliseconds, 0 or more (received ${String(skipDelaysUpToMs)})`,
    );
  }
  const logger = config.logger;

  /**
   * The update that stores `history`, of which the first `stored` entries are on the row
   * already: nothing when the step added none, the new entries alone (jsonb `||`) when all are
   * kept, else the history capped at `stepHistoryLimit`. (PostgreSQL writes a new value for a
   * changed jsonb column either way; the cap is what bounds it.)
   */
  function historyWrite(
    history: StepHistoryEntry[],
    stored: number | undefined,
    useSqlJsonb: boolean,
  ): Pick<FlowExecutionUpdate, 'stepHistory'> {
    if (stored !== undefined && history.length === stored) return {};
    const keepsAll = stepHistoryLimit === 0 || history.length <= stepHistoryLimit;
    if (useSqlJsonb && stored !== undefined && keepsAll) {
      const added = JSON.stringify(history.slice(stored));
      return {
        stepHistory: sql`COALESCE(${flowExecutionsTable.stepHistory}, '[]'::jsonb) || ${added}::jsonb`,
      };
    }
    return { stepHistory: capStepHistory(history, stepHistoryLimit) };
  }

  /** How many history entries a loaded row stores (undefined when the value is not an array). */
  function storedHistoryLength(row: FlowExecutionRow): number | undefined {
    return Array.isArray(row.stepHistory) ? row.stepHistory.length : undefined;
  }
  const onFlowStepEnqueue = config.onFlowStepEnqueue;
  const onFlowDelayedSchedule = config.onFlowDelayedSchedule;
  const spineDispatch = config.spineDispatch;
  const durableSchema = spineDispatch?.coreSchema ?? FRAMEWORK_SCHEMA;
  const maxClaimAttempts = spineDispatch?.maxClaimAttempts ?? 10;
  const untenantedOnControlPlane = spineDispatch?.untenanted === 'control-plane';
  const executionStores = new Map<string, PostgresJsDatabase>();
  /**
   * The tenant route each execution's plane was resolved by. An operation on the execution
   * resolves (and leases) the plane again by it rather than trusting a `db` cached in
   * `executionStores`, which the resolver may have closed since.
   */
  const executionRoutes = new Map<string, string>();
  const claimedHints = new Map<string, OpaqueDispatchRecord>();
  /**
   * What a run leaves for its own `syncSpineAfterRun`, with the claim it ran under: a failed
   * run's error hook can still be going when an operator's retry of the same execution is
   * claimed, and finishes, here. Neither may take the other's.
   */
  const scheduledRetries = new Map<
    string,
    { stepId: string; notBefore: string; token: string | undefined }
  >();
  const executionPins = new Map<string, DefinitionPin>();
  /** Last `currentStep` written by `guardedUpdate` for an execution (avoids a SELECT in `syncSpineAfterRun`). */
  const lastWrittenStep = new Map<string, { step: string | null; token: string }>();
  const MAX_EXECUTION_CACHE_ENTRIES = 10_000;

  function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
    if (map.size >= MAX_EXECUTION_CACHE_ENTRIES && !map.has(key)) {
      for (const oldest of map.keys()) {
        // Never what an execution in use is found by: its heartbeat, cancel check and commits
        // would look for it on the engine's own database and read a healthy step as lost.
        if (claims.has(oldest) || inUse.has(oldest)) continue;
        map.delete(oldest);
        break;
      }
    }
    map.set(key, value);
  }

  /**
   * Executions an operation of this engine is working on, with how many. A claim is dropped at
   * the last commit; the audit, the error hook and the durable state that follow still need the
   * plane.
   */
  const inUse = new Map<string, number>();
  async function whileInUse<T>(executionId: string, work: () => Promise<T>): Promise<T> {
    inUse.set(executionId, (inUse.get(executionId) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = (inUse.get(executionId) ?? 1) - 1;
      if (left > 0) inUse.set(executionId, left);
      else inUse.delete(executionId);
    }
  }

  function evictExecutionMetadata(executionId: string): void {
    // Another run of it (an operator's retry) goes on here and still needs these.
    if (claims.has(executionId) || (inUse.get(executionId) ?? 0) > 1) return;
    executionStores.delete(executionId);
    executionRoutes.delete(executionId);
    executionPins.delete(executionId);
    lastWrittenStep.delete(executionId);
  }
  /** Claim tokens this engine holds, by execution id. */
  const claims = new Map<string, string>();
  const definitionUnavailableRetryMs = config.definitionUnavailableRetryMs ?? 60_000;
  /**
   * Executions this engine released for a missing definition, with the time until which its
   * claims skip them: other workers (one that has the definition) get them meanwhile, and a
   * worker that lacks it takes each such execution at most once per window — no hot loop.
   */
  const unavailableUntil = new Map<string, number>();
  const enforceExecutionOwnership =
    config.enforceExecutionOwnership ?? process.env.PLUMBUS_FLOW_ENFORCE_OWNERSHIP !== 'false';
  const warnedKeys = new Set<string>();

  /** Log a warning once per engine instance (security-relevant legacy paths). */
  function warnOnce(key: string, message: string, metadata?: Record<string, unknown>): void {
    if (warnedKeys.has(key)) return;
    warnedKeys.add(key);
    (logger ?? createStructuredLogger({ component: 'flows' })).warn(message, metadata);
  }

  function skippedExecutionIds(): string[] {
    const now = Date.now();
    for (const [id, until] of unavailableUntil) {
      if (until <= now) unavailableUntil.delete(id);
    }
    return [...unavailableUntil.keys()];
  }

  function rememberUnavailable(executionId: string): void {
    // Bounded: past the cap the oldest entry goes (it is claimed, and released, once more).
    if (unavailableUntil.size >= 10_000) {
      const oldest = unavailableUntil.keys().next().value;
      if (oldest !== undefined) unavailableUntil.delete(oldest);
    }
    unavailableUntil.set(executionId, Date.now() + definitionUnavailableRetryMs);
  }

  function reportUnavailable(info: Omit<FlowDefinitionUnavailableInfo, 'workerId'>): void {
    logger?.warn('definition-unavailable: released a claimed flow execution for another worker', {
      ...info,
      workerId,
    });
    try {
      config.onDefinitionUnavailable?.({ ...info, workerId });
    } catch {
      // Observability must never break claiming.
    }
  }

  /**
   * The definition this engine would run an execution with, or `FlowDefinitionUnavailableError`
   * when it lacks it: the flow, the pinned compiled version, or that version's digest. A
   * compiled-registry engine still fails an execution that has no pin at all, as before.
   */
  function resolveRunnableFlow(executionId: string, flowName: string): FlowDefinition {
    const authoring = registry.get(flowName);
    if (!authoring) {
      throw new FlowDefinitionUnavailableError(
        executionId,
        flowName,
        FlowDefinitionUnavailableReason.FlowNotRegistered,
      );
    }
    if (!compiledRegistry) return authoring;
    const pin = executionPins.get(executionId);
    if (!pin) {
      throw new PlumbusError(
        ErrorCode.NotFound,
        `Flow "${flowName}" has no pinned compiled definition`,
        { reason: 'compiled-definition-missing', executionId },
      );
    }
    const compiled = compiledRegistry.get(pin.flowDefinitionId, pin.definitionVersion);
    if (!compiled) {
      throw new FlowDefinitionUnavailableError(
        executionId,
        flowName,
        FlowDefinitionUnavailableReason.CompiledVersionMissing,
        { definitionVersion: pin.definitionVersion },
      );
    }
    if (pin.definitionDigest && compiled.definitionDigest !== pin.definitionDigest) {
      throw new FlowDefinitionUnavailableError(
        executionId,
        flowName,
        FlowDefinitionUnavailableReason.CompiledDigestMismatch,
        { definitionVersion: pin.definitionVersion },
      );
    }
    return hydrateCompiledFlow(compiled, authoring);
  }

  /** The claim a step (and its heartbeat) runs under; every guarded write is fenced by it. */
  const claimScope = new AsyncLocalStorage<{ id: string; token: string }>();

  /** The compiled definition an execution's row pins it to. */
  function pinFromRow(
    row: Pick<FlowExecutionRow, 'domain' | 'flowName' | 'definitionVersion' | 'definitionDigest'>,
  ): DefinitionPin | undefined {
    if (!row.definitionVersion) return undefined;
    return {
      flowDefinitionId: flowDefinitionId({ domain: row.domain, name: row.flowName }),
      definitionVersion: row.definitionVersion,
      definitionDigest: row.definitionDigest ?? undefined,
    };
  }

  function restorePinFromRow(row: FlowExecutionRow): void {
    if (executionPins.has(row.id)) return;
    const pin = pinFromRow(row);
    if (pin) setBounded(executionPins, row.id, pin);
  }

  function resolveCompiledForStart(flow: FlowDefinition) {
    if (!compiledRegistry) return undefined;
    const id = flowDefinitionId(flow);
    const compiled = compiledRegistry.getCurrent(id);
    if (!compiled) {
      throw new PlumbusError(ErrorCode.NotFound, `compiled definition required for "${id}"`, {
        reason: 'compiled-definition-required',
      });
    }
    return compiled;
  }

  function resolveExecutionFlow(
    executionId: string,
    flowName: string,
    pin: DefinitionPin | undefined = executionPins.get(executionId),
  ): FlowDefinition {
    const authoring = registry.get(flowName);
    if (!authoring) {
      throw new Error(`Flow "${flowName}" is not registered`);
    }
    if (!compiledRegistry) return authoring;
    if (!pin) {
      throw new PlumbusError(
        ErrorCode.NotFound,
        `Flow "${flowName}" has no pinned compiled definition`,
        { reason: 'compiled-definition-missing', executionId },
      );
    }
    const compiled = compiledRegistry.get(pin.flowDefinitionId, pin.definitionVersion);
    if (!compiled) {
      throw new PlumbusError(
        ErrorCode.NotFound,
        `compiled definition "${pin.flowDefinitionId}@${pin.definitionVersion}" is not in the registry`,
        { reason: 'compiled-definition-missing' },
      );
    }
    if (pin.definitionDigest && compiled.definitionDigest !== pin.definitionDigest) {
      throw new PlumbusError(
        ErrorCode.Conflict,
        `compiled definition digest mismatch for "${pin.flowDefinitionId}@${pin.definitionVersion}"`,
        { reason: 'compiled-definition-digest-mismatch' },
      );
    }
    return hydrateCompiledFlow(compiled, authoring);
  }

  function storeFor(executionId: string): PostgresJsDatabase {
    return executionStores.get(executionId) ?? db;
  }

  /**
   * Finds the plane an execution's row lives on when this engine did not start or claim it —
   * a request-side engine reading, cancelling or resuming a flow another process placed on a
   * tenant plane. The spine's dispatch hint names the tenant route; the resolver names the
   * plane. Without a hint the execution is the engine's own (control-plane) row, or unknown,
   * and `db` answers as before.
   */
  async function withLocatedStore<T>(
    executionId: string,
    work: (store: PostgresJsDatabase) => Promise<T>,
  ): Promise<T> {
    return whileInUse(executionId, () => withLocatedStoreInUse(executionId, work));
  }

  async function withLocatedStoreInUse<T>(
    executionId: string,
    work: (store: PostgresJsDatabase) => Promise<T>,
  ): Promise<T> {
    if (!spineDispatch) return work(executionStores.get(executionId) ?? db);
    let lease: DataPlaneLease | undefined;
    try {
      let tenantRouteId = executionRoutes.get(executionId);
      if (!tenantRouteId && !executionStores.has(executionId)) {
        tenantRouteId = await findSpineDispatchTenantRoute(spineDispatch.db, executionId);
        if (tenantRouteId) setBounded(executionRoutes, executionId, tenantRouteId);
      }
      if (tenantRouteId) {
        lease = await acquireDataPlane(spineDispatch.resolver, tenantRouteId, {
          purpose: 'request',
        });
      }
    } catch (error) {
      logger?.warn(
        'could not locate the plane of a dispatched execution; using the engine database',
        {
          executionId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
      return work(db);
    }
    if (!lease) return work(executionStores.get(executionId) ?? db);
    // Held for the whole operation, so the plane cannot be closed under it.
    try {
      setBounded(executionStores, executionId, lease.handle.db);
      return await work(lease.handle.db);
    } finally {
      lease.release();
    }
  }

  /**
   * Hold the plane a claimed execution lives on for as long as the caller drains it, and
   * point the engine's per-execution store at the held handle. The worker calls it right
   * after a claim and releases the lease when it stops draining; `undefined` when the
   * execution is not on a resolved tenant plane.
   */
  async function acquireExecutionPlane(executionId: string): Promise<DataPlaneLease | undefined> {
    const tenantRouteId = executionRoutes.get(executionId);
    if (!spineDispatch || !tenantRouteId) return undefined;
    const lease = await acquireDataPlane(spineDispatch.resolver, tenantRouteId, {
      purpose: 'background',
    });
    setBounded(executionStores, executionId, lease.handle.db);
    return lease;
  }

  async function loadRow(
    store: PostgresJsDatabase,
    executionId: string,
  ): Promise<FlowExecutionRow | undefined> {
    const rows = await store
      .select()
      .from(flowExecutionsTable)
      .where(eq(flowExecutionsTable.id, executionId))
      .limit(1);
    return rows[0] as FlowExecutionRow | undefined;
  }

  /** The columns a wake decides by: no input, state or history, which can be large. */
  const waitColumns = {
    id: flowExecutionsTable.id,
    flowName: flowExecutionsTable.flowName,
    status: flowExecutionsTable.status,
    currentStep: flowExecutionsTable.currentStep,
    waitingForEvent: flowExecutionsTable.waitingForEvent,
    wakeAt: flowExecutionsTable.wakeAt,
    waitKind: flowExecutionsTable.waitKind,
    leaseToken: flowExecutionsTable.leaseToken,
    tenantId: flowExecutionsTable.tenantId,
    correlationId: flowExecutionsTable.correlationId,
  };
  type FlowWaitRow = Pick<FlowExecutionRow, keyof typeof waitColumns>;

  async function loadWaitRow(
    store: PostgresJsDatabase,
    executionId: string,
  ): Promise<FlowWaitRow | undefined> {
    const rows = await store
      .select(waitColumns)
      .from(flowExecutionsTable)
      .where(eq(flowExecutionsTable.id, executionId))
      .limit(1);
    return rows[0];
  }

  /** Publishes a wake for the execution; a failed publication is recovered by database polling. */
  async function maybeEnqueueFlowStep(
    executionId: string,
    correlationId?: string | null,
  ): Promise<void> {
    if (onFlowStepEnqueue) {
      try {
        await onFlowStepEnqueue(executionId, correlationId ?? executionId);
      } catch {
        logger?.error('Flow wake publication failed; database reconciliation will recover', {
          executionId,
        });
      }
    }
  }

  /**
   * AbortControllers for currently-executing steps in THIS engine instance,
   * keyed by executionId. `cancel()` uses this to abort the running step
   * synchronously when the cancel request arrives in the same process as
   * the worker. A cancel from another process is noticed by the running step's own
   * check (`flowCancelCheckIntervalMs`), at the latest by the next heartbeat (which
   * also fails when status != 'running').
   */
  const activeStepAborts = new Map<string, AbortController>();
  /** Lease token of the step running in THIS engine instance, keyed by executionId. */
  const activeStepTokens = new Map<string, string>();
  /**
   * Leases taken in the database whose claim audit is still being written: shutdown releases
   * them like any claim, and a `runNext` without a token does not find them yet.
   */
  const pendingClaims = new Map<string, string>();
  /** The row of an execution this engine claimed, as its claim or last committed step left it. */
  const claimedRows = new Map<string, CachedClaimedRow>();
  /**
   * Shutdown fencing (see {@link abandonActiveSteps}). While `claimsSuspended` is set the
   * engine claims nothing and commits nothing. `abandonedTokens` keeps the lease tokens of
   * steps abandoned at shutdown, so a step that finishes late can never commit, even after
   * the engine resumes claims.
   */
  let claimsSuspended = false;
  const abandonedTokens = new Set<string>();
  /**
   * Set when the worker begins to shut down ({@link pauseClaims}) and by
   * {@link abandonActiveSteps}: no new claims and no new steps start. Steps already running
   * keep going and may commit until they are abandoned.
   */
  let claimsPaused = false;

  function isAbandoned(token: string | undefined): boolean {
    return claimsSuspended || (token !== undefined && abandonedTokens.has(token));
  }

  /** Forgets a claim still being audited and the row cached for it (every claim without a token). */
  function dropCachedClaim(executionId: string, leaseToken?: string): void {
    if (!leaseToken || pendingClaims.get(executionId) === leaseToken) {
      pendingClaims.delete(executionId);
    }
    if (!leaseToken || claimedRows.get(executionId)?.token === leaseToken) {
      claimedRows.delete(executionId);
    }
  }

  /** Removes only the local claim token entry (keeps spine hints/retries for syncSpineAfterRun). */
  function dropLocalClaim(executionId: string, leaseToken?: string): void {
    dropCachedClaim(executionId, leaseToken);
    if (!leaseToken || claims.get(executionId) === leaseToken) {
      claims.delete(executionId);
    }
  }

  /**
   * Hand back the lease of an execution this engine claimed but whose step never started:
   * clear its owner and token and expire it now, so another worker's next claim (poll or
   * wake) takes it at once instead of after a full lease period. Safe because no step code
   * ran under that token, and the token is fenced first so nothing commits under it later.
   * A step running under the token keeps its lease (it is abandoned and left to expire).
   * Returns true when the database row was released.
   */
  async function releaseUnstartedClaim(
    executionId: string,
    leaseToken: string | undefined,
  ): Promise<boolean> {
    if (!leaseToken) return false;
    if (activeStepTokens.get(executionId) === leaseToken) return false;
    abandonedTokens.add(leaseToken);
    const hint = claims.get(executionId) === leaseToken ? claimedHints.get(executionId) : undefined;
    forgetClaim(executionId, leaseToken);
    let released = false;
    try {
      const result = await storeFor(executionId)
        .update(flowExecutionsTable)
        .set({
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: sql`now()`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(flowExecutionsTable.id, executionId),
            eq(flowExecutionsTable.leaseOwner, workerId),
            eq(flowExecutionsTable.leaseToken, leaseToken),
            eq(flowExecutionsTable.status, FlowStatus.Running),
          ),
        );
      released = getRowsAffected(result) > 0;
      if (spineDispatch && hint) {
        await releaseSpineDispatch(spineDispatch.db, { dispatchId: hint.dispatchId, workerId });
      }
    } catch {
      logger?.warn('Could not release an unstarted flow claim at shutdown; its lease will expire', {
        executionId,
      });
      return false;
    }
    if (released) {
      logger?.info('Released unstarted flow claim at shutdown', { executionId, workerId });
      await maybeEnqueueFlowStep(executionId);
    }
    return released;
  }

  /**
   * Release every execution this engine has claimed whose step is not running (see
   * {@link releaseUnstartedClaim}). Returns the released execution IDs.
   */
  async function releaseUnstartedClaims(): Promise<string[]> {
    const entries = new Map<string, string>();
    for (const [id, token] of claims) {
      if (activeStepTokens.get(id) !== token) entries.set(id, token);
    }
    for (const [id, token] of pendingClaims) {
      if (activeStepTokens.get(id) !== token) entries.set(id, token);
    }
    const results = await Promise.all(
      [...entries].map(async ([id, token]) =>
        (await releaseUnstartedClaim(id, token)) ? id : null,
      ),
    );
    return results.filter((id): id is string => id !== null);
  }

  /**
   * Counts the shutdowns ({@link pauseClaims}, {@link abandonActiveSteps}) this engine saw, so a
   * claim in flight across one is handed back even when claims were resumed meanwhile.
   */
  let claimGeneration = 0;

  /** Worker shutdown begins: claim nothing more and start no new step (running ones go on). */
  function pauseClaims(): void {
    claimsPaused = true;
    claimGeneration += 1;
  }

  /**
   * Worker shutdown: stop claiming, abort every step running in this engine instance with
   * a {@link FlowStepAbandonedError}, and fence their lease tokens so a step that keeps
   * running (it ignores `ctx.signal`) cannot commit its result, extend its lease, finalize
   * the flow or write audit rows when it eventually returns. Nothing is written to the
   * database: each abandoned lease is left to expire, and the crash-recovery branch of
   * `claimNext` hands the execution to another worker, which re-runs the step. Returns
   * the abandoned execution IDs.
   */
  function abandonActiveSteps(): string[] {
    claimsSuspended = true;
    claimsPaused = true;
    claimGeneration += 1;
    claimedRows.clear();
    const abandoned = new Set<string>();
    for (const [executionId, token] of claims) {
      abandonedTokens.add(token);
      abandoned.add(executionId);
    }
    for (const [executionId, token] of pendingClaims) {
      abandonedTokens.add(token);
      abandoned.add(executionId);
    }
    pendingClaims.clear();
    for (const [executionId, token] of activeStepTokens) {
      abandonedTokens.add(token);
      abandoned.add(executionId);
    }
    for (const [executionId, controller] of activeStepAborts) {
      abandoned.add(executionId);
      if (!controller.signal.aborted) {
        controller.abort(new FlowStepAbandonedError(executionId, { workerId }));
      }
    }
    return [...abandoned];
  }

  /** Allow claims again after {@link abandonActiveSteps} (a restarted worker pool). */
  function resumeClaims(): void {
    claimsSuspended = false;
    claimsPaused = false;
  }

  /**
   * Persist a new execution — the row, its compiled-definition pin and budget ledger, and,
   * when spine dispatch places it on a tenant plane, its acceptance (durable state + outbox
   * row) — and nothing else: no audit, no wake, no spine publication. `store` may be a
   * transaction; the caller commits it, then calls `announceExecution` and `wake`.
   */
  async function createExecution(
    store: PostgresJsDatabase,
    flowName: string,
    input: unknown,
    auth: AuthContext,
    opts: FlowStartOptions = {},
  ): Promise<PendingFlowExecution> {
    const flow = registry.get(flowName);
    if (!flow) {
      throw new Error(`Flow "${flowName}" is not registered`);
    }
    if (spineDispatch && !auth.tenantId && !untenantedOnControlPlane) {
      throw new PlumbusError(
        ErrorCode.Forbidden,
        'spine dispatch requires a tenant reference on flow start',
        { reason: 'untenanted-flow-start' },
      );
    }
    const tenantRef = spineDispatch ? auth.tenantId : undefined;

    const executionId = opts.executionId ?? randomUUID();
    const compiled = resolveCompiledForStart(flow);
    const executionFlow = compiled ? hydrateCompiledFlow(compiled, flow) : flow;
    const firstStep = executionFlow.steps[0]?.name ?? null;

    let budgetState: Record<string, unknown> | undefined;
    if (flow.budget) {
      const defaultState: unknown = flow.state
        ? (() => {
            const parsed = flow.state.safeParse({});
            return parsed.success ? parsed.data : {};
          })()
        : null;
      budgetState = writeExecutionBudget(
        defaultState,
        createExecutionBudgetLedger({
          executionId,
          profileId: flow.budget.profileId,
          allocated: flow.budget.allocated,
          unitId: flow.budget.unitId,
          dimensionId: flow.budget.dimensionId,
        }),
      );
    }

    await createFlowExecutionRecord(
      store,
      flow,
      input,
      auth,
      { ...opts, executionId },
      {
        ...(budgetState ? { state: budgetState } : {}),
        currentStep: firstStep,
        definitionVersion: compiled?.definitionVersion ?? null,
        definitionDigest: compiled?.definitionDigest ?? null,
      },
    );

    const correlationId = opts.correlationId ?? executionId;
    let acceptance: DispatchOutboxRow | undefined;
    if (tenantRef) {
      const accepted = await persistAcceptanceOnDb(
        store,
        {
          executionId,
          tenantRef,
          definitionId: flowName,
          definitionVersion: compiled?.definitionVersion ?? '0.0.0',
          firstStepId: firstStep ?? 'terminal',
          correlationId,
          nowIso: new Date().toISOString(),
        },
        durableSchema,
      );
      acceptance = accepted.outbox;
    }

    return {
      id: executionId,
      flowName,
      status: FlowStatus.Created,
      correlationId,
      ...(tenantRef ? { tenantRef, acceptance } : {}),
      ...(compiled
        ? {
            pin: {
              flowDefinitionId: compiled.flowDefinitionId,
              definitionVersion: compiled.definitionVersion,
              definitionDigest: compiled.definitionDigest,
            },
          }
        : {}),
    };
  }

  /**
   * After the transaction that created `pending` committed: remember where the row lives and
   * which definition it is pinned to, audit the start, and hand the spine the acceptance's
   * hint. `placement.store` is the plane's own handle (never a transaction). A failed hint
   * publication does not fail the start — the dispatcher's outbox pump publishes the row.
   */
  async function announceExecution(
    pending: PendingFlowExecution,
    placement: { store: PostgresJsDatabase; auth: AuthContext },
  ): Promise<void> {
    if (spineDispatch) {
      setBounded(executionStores, pending.id, placement.store);
      // A tenant's execution lives on the plane its tenant resolves to (as `start` places it).
      if (placement.auth.tenantId && placement.store !== spineDispatch.db) {
        setBounded(executionRoutes, pending.id, placement.auth.tenantId);
      }
    }
    if (pending.pin) setBounded(executionPins, pending.id, pending.pin);

    if (audit) {
      await audit.record(`flow.started.${pending.flowName}`, {
        executionId: pending.id,
        flowName: pending.flowName,
        actor: placement.auth.userId,
        tenantId: placement.auth.tenantId,
        outcome: 'success',
      });
    }

    if (spineDispatch && pending.acceptance) {
      try {
        await publishOutboxToSpine(
          placement.store,
          spineDispatch.db,
          pending.acceptance,
          `disp:${pending.id}:1`,
          new Date().toISOString(),
          durableSchema,
        );
      } catch (error) {
        logger?.warn('spine hint publication failed; the outbox pump publishes it', {
          executionId: pending.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Start a new flow execution.
   */
  async function start(
    flowName: string,
    input: unknown,
    auth: AuthContext,
    opts?: FlowStartOptions,
  ): Promise<FlowExecution> {
    if (!registry.get(flowName)) {
      throw new Error(`Flow "${flowName}" is not registered`);
    }

    // Placement: a tenant's flow lives on its plane; an untenanted one (when allowed) on the
    // spine's own table; without spine dispatch everything lives on `db`. The tenant's plane
    // is held until the execution is created and announced.
    if (spineDispatch && auth.tenantId) {
      const lease = await acquireDataPlane(spineDispatch.resolver, auth.tenantId, {
        purpose: 'request',
      });
      try {
        return await startOn(lease.handle.db, true, flowName, input, auth, opts);
      } finally {
        lease.release();
      }
    }
    return startOn(spineDispatch ? spineDispatch.db : db, false, flowName, input, auth, opts);
  }

  async function startOn(
    store: PostgresJsDatabase,
    tenantPlaced: boolean,
    flowName: string,
    input: unknown,
    auth: AuthContext,
    opts?: FlowStartOptions,
  ): Promise<FlowExecution> {
    // The row and its acceptance commit together on the tenant's plane.
    let pending: PendingFlowExecution;
    try {
      pending = tenantPlaced
        ? await store.transaction((tx) =>
            createExecution(tx as unknown as PostgresJsDatabase, flowName, input, auth, opts),
          )
        : await createExecution(store, flowName, input, auth, opts);
    } catch (error) {
      // Starting by execution id is idempotent: a deferred start and its recovery (or any
      // retried start) that find the execution already created get it back, not a second one.
      if (opts?.executionId && isUniqueViolation(error)) {
        const existing = await loadRow(store, opts.executionId);
        if (existing && existing.flowName === flowName) {
          if (spineDispatch) setBounded(executionStores, existing.id, store);
          return { id: existing.id, flowName, status: existing.status };
        }
      }
      throw error;
    }

    await announceExecution(pending, { store, auth });
    await maybeEnqueueFlowStep(pending.id, opts?.correlationId);

    return {
      id: pending.id,
      flowName,
      status: FlowStatus.Created,
    };
  }

  /**
   * Claim tenant-placed executions through their spine hints. The hint lease decides who may
   * run the step; the tenant row is then claimed with a fresh token (in database time), which
   * fences out any earlier runner of the same row.
   */
  async function claimNextFromSpine(
    batchSize?: number,
    filter?: FlowClaimFilter,
  ): Promise<FlowExecutionRow[]> {
    if (!spineDispatch || claimsSuspended || claimsPaused) return [];
    const gen = claimGeneration;
    const hints = await claimSpineDispatch(spineDispatch.db, {
      workerId,
      leaseDurationMs,
      limit: batchSize ?? claimBatchSize,
      excludeExecutionIds: [...skippedExecutionIds(), ...(filter?.excludeExecutions ?? [])],
      ...(filter?.excludeTenants ? { excludeTenantRouteIds: filter.excludeTenants } : {}),
      ...(filter?.excludeFlows ? { excludeDefinitionIds: filter.excludeFlows } : {}),
      ...(filter?.tenantRunningCounts
        ? { tenantRouteRunningCounts: filter.tenantRunningCounts }
        : {}),
    });
    const leaseDurationInterval = `${leaseDurationMs} milliseconds`;
    const rows: FlowExecutionRow[] = [];
    // A hint's definition id and version are whatever its acceptance wrote (a host's
    // `persistAcceptance` may use its own ids), so the definition check waits for the tenant
    // row's flow name and pin, in runNext; a release there hands back both row and hint.
    for (const hint of hints) {
      // The hint's plane is held only while this hint is claimed; the runner holds it again
      // for the drain (`acquireExecutionPlane`).
      let lease: DataPlaneLease | undefined;
      try {
        lease = await acquireDataPlane(spineDispatch.resolver, hint.tenantRouteId, {
          purpose: 'background',
        });
        const handle = lease.handle;
        const tenantState = await loadExecutionState(handle.db, hint.executionId, durableSchema);
        if (
          !tenantState ||
          tenantState.terminal ||
          tenantState.revision !== hint.expectedRevision ||
          tenantState.tenantEpoch !== hint.tenantEpoch
        ) {
          await dropSpineHint(handle.db, hint.dispatchId);
          continue;
        }
        const row = await loadRow(handle.db, hint.executionId);
        // A row cancelled or otherwise closed outside the run loop keeps no claim on the
        // hint that was published for it: drop the hint rather than revive the row.
        if (!row || isTerminal(row.status as FlowStatus)) {
          await dropSpineHint(handle.db, hint.dispatchId);
          continue;
        }
        // A row waiting for an event, or for a wake time that has not come, is not runnable
        // whatever the hint says; leave the hint to lapse rather than run the wait step again.
        if (
          row.status === FlowStatus.Waiting &&
          (row.waitingForEvent !== null || (row.wakeAt !== null && row.wakeAt > new Date()))
        ) {
          continue;
        }
        const token = randomUUID();
        const claimed = await handle.db
          .update(flowExecutionsTable)
          .set({
            status: FlowStatus.Running,
            leaseOwner: workerId,
            leaseToken: token,
            leaseExpiresAt: sql`now() + ${leaseDurationInterval}::interval`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(flowExecutionsTable.id, hint.executionId),
              inArray(flowExecutionsTable.status, [
                FlowStatus.Created,
                FlowStatus.Running,
                FlowStatus.Waiting,
              ]),
              // A running row whose lease is live belongs to the worker running it, whatever
              // state its hint is in: never mint a second claim over it.
              sql`(${flowExecutionsTable.status} <> ${FlowStatus.Running}
                OR ${flowExecutionsTable.leaseExpiresAt} IS NULL
                OR ${flowExecutionsTable.leaseExpiresAt} < now())`,
            ),
          );
        if (getRowsAffected(claimed) === 0) {
          const current = await loadRow(handle.db, hint.executionId);
          if (!current || isTerminal(current.status as FlowStatus)) {
            // The row became terminal between the read and the claim.
            await dropSpineHint(handle.db, hint.dispatchId);
          } else {
            // Leased elsewhere: hand the hint back for when that lease would lapse.
            await releaseSpineDispatch(spineDispatch.db, {
              dispatchId: hint.dispatchId,
              workerId,
              ...(current.leaseExpiresAt
                ? { notBefore: new Date(current.leaseExpiresAt).toISOString() }
                : {}),
            });
            logger?.warn('spine hint claimed while its execution is leased elsewhere; released', {
              executionId: hint.executionId,
              dispatchId: hint.dispatchId,
              leaseOwner: current.leaseOwner,
            });
          }
          continue;
        }
        setBounded(executionStores, hint.executionId, handle.db);
        setBounded(executionRoutes, hint.executionId, hint.tenantRouteId);
        claimedHints.set(hint.executionId, hint);
        claims.set(hint.executionId, token);
        rows.push({
          ...row,
          status: FlowStatus.Running,
          leaseOwner: workerId,
          leaseToken: token,
        });
      } catch (error) {
        logger?.error('spine claim failed closed for one dispatch', {
          dispatchId: hint.dispatchId,
          executionId: hint.executionId,
          attempt: hint.attempt,
          error: error instanceof Error ? error.message : String(error),
        });
        if (hint.attempt >= maxClaimAttempts) {
          await deadLetterSpineDispatch(spineDispatch.db, hint.dispatchId, 'plane-unresolved');
          logger?.warn('spine hint dead-lettered after repeated claim failures', {
            dispatchId: hint.dispatchId,
            executionId: hint.executionId,
            tenantRouteId: hint.tenantRouteId,
            attempt: hint.attempt,
          });
        }
      } finally {
        lease?.release();
      }
    }
    if (claimsSuspended || claimsPaused || gen !== claimGeneration) {
      await Promise.all(
        rows.map((row) => releaseUnstartedClaim(row.id, row.leaseToken ?? undefined)),
      );
      return [];
    }
    return rows;
  }

  /**
   * Atomically claim up to `batchSize` runnable flow executions. Rows the engine claimed
   * carry their claim token (`leaseToken`).
   */
  async function claimNext(
    batchSize?: number,
    filter?: FlowClaimFilter,
  ): Promise<FlowExecutionRow[]> {
    if (claimsSuspended || claimsPaused) return [];
    const limit = batchSize ?? claimBatchSize;
    if (spineDispatch) {
      // Tenant executions are claimed through their spine hints; untenanted ones (control-plane
      // flows) live on the spine's own `flow_executions`, beside any tenant row placed there
      // before spine dispatch.
      const takeHints = filter?.tenancy !== 'untenanted';
      const takeOwn = untenantedOnControlPlane;
      const fromOwn = async (
        budget: number,
        ownFilter: FlowClaimFilter | undefined = filter,
      ): Promise<FlowExecutionRow[]> => {
        if (!takeOwn || budget <= 0) return [];
        const rows = await claimNextFromOwnDb(budget, ownFilter);
        for (const row of rows) setBounded(executionStores, row.id, spineDispatch.db);
        return rows;
      };
      const untenantedRunning = filter?.untenantedRunning ?? 0;
      if (untenantedRunning > 0 && takeHints && takeOwn && filter?.tenancy !== 'tenanted') {
        // Tenants with fewer running executions than `untenantedRunning` go before untenanted
        // control-plane flows; untenanted flows then go before tenants at or above that level.
        const atOrAboveUntenanted: string[] = [];
        if (filter?.tenantRunningCounts) {
          for (const [tenant, count] of Object.entries(filter.tenantRunningCounts)) {
            if (count >= untenantedRunning) atOrAboveUntenanted.push(tenant);
          }
        }
        const underTenants = await claimNextFromSpine(limit, {
          ...filter,
          excludeTenants: [...(filter?.excludeTenants ?? []), ...atOrAboveUntenanted],
        });
        if (underTenants.length >= limit) return underTenants;
        const ownRows = await fromOwn(limit - underTenants.length, filter);
        const soFar = [...underTenants, ...ownRows];
        if (soFar.length >= limit || atOrAboveUntenanted.length === 0) return soFar;
        const rest = await claimNextFromSpine(limit - soFar.length, filter);
        return [...soFar, ...rest];
      }
      if (filter?.untenantedFirst) {
        const first = await fromOwn(limit);
        const rest = takeHints ? await claimNextFromSpine(limit - first.length, filter) : [];
        return [...first, ...rest];
      }
      const fromSpine = takeHints ? await claimNextFromSpine(limit, filter) : [];
      // Then what budget is left on the spine's own table.
      return [...fromSpine, ...(await fromOwn(limit - fromSpine.length))];
    }
    return claimNextFromOwnDb(limit, filter);
  }

  /** The claim filter's ORDER BY clause on the engine's own `flow_executions`. */
  function ownClaimOrderBy(filter: FlowClaimFilter | undefined) {
    const fairEntries = filter?.tenantRunningCounts
      ? Object.entries(filter.tenantRunningCounts).filter(([, count]) => count > 0)
      : [];
    const untenantedRunning = filter?.untenantedRunning ?? 0;
    const tieBreaker =
      filter?.untenantedFirst && filter.tenancy === undefined
        ? sql`(tenant_id IS NOT NULL) ASC, `
        : sql``;
    if (fairEntries.length > 0) {
      const tenants = fairEntries.map(([tenant]) => tenant);
      const counts = fairEntries.map(([, count]) => count);
      return sql`ORDER BY CASE WHEN tenant_id IS NULL THEN ${untenantedRunning} ELSE COALESCE((${sql.param(counts)}::int[])[array_position(${sql.param(tenants)}::text[], tenant_id)], 0) END ASC, ${tieBreaker}created_at ASC`;
    }
    if (untenantedRunning > 0) {
      return sql`ORDER BY CASE WHEN tenant_id IS NULL THEN ${untenantedRunning} ELSE 0 END ASC, ${tieBreaker}created_at ASC`;
    }
    if (filter?.untenantedFirst && filter.tenancy === undefined) {
      return sql`ORDER BY (tenant_id IS NOT NULL) ASC, created_at ASC`;
    }
    return sql`ORDER BY created_at`;
  }

  /** The claim filter's conditions on the engine's own `flow_executions`. */
  function ownClaimConditions(filter: FlowClaimFilter | undefined) {
    const conditions = [];
    if (filter?.excludeFlows && filter.excludeFlows.length > 0) {
      conditions.push(
        sql`AND NOT (flow_name = ANY(${sql.param([...filter.excludeFlows])}::text[]))`,
      );
    }
    if (filter?.excludeTenants && filter.excludeTenants.length > 0) {
      conditions.push(
        sql`AND (tenant_id IS NULL OR NOT (tenant_id = ANY(${sql.param([...filter.excludeTenants])}::text[])))`,
      );
    }
    if (filter?.tenancy === 'untenanted') conditions.push(sql`AND tenant_id IS NULL`);
    if (filter?.tenancy === 'tenanted') conditions.push(sql`AND tenant_id IS NOT NULL`);
    return conditions.length > 0 ? sql.join(conditions, sql` `) : sql``;
  }

  /**
   * Atomically claim up to `batchSize` runnable flow executions from the engine's own table.
   * Uses FOR UPDATE SKIP LOCKED so concurrent workers each get different rows.
   * Also reclaims rows whose lease has expired (crash recovery).
   */
  async function claimNextFromOwnDb(
    batchSize?: number,
    filter?: FlowClaimFilter,
  ): Promise<FlowExecutionRow[]> {
    if (claimsSuspended || claimsPaused) return [];
    const gen = claimGeneration;
    const limit = batchSize ?? claimBatchSize;
    if (limit <= 0) return [];
    const leaseDurationInterval = `${leaseDurationMs} milliseconds`;
    const skipped = [...skippedExecutionIds(), ...(filter?.excludeExecutions ?? [])];

    const result = await db.execute<Record<string, unknown>>(sql`
      WITH picked AS (
        SELECT id, status AS prev_status, lease_owner AS prev_owner
        FROM flow_executions
        WHERE ${RUNNABLE_CLAIM_PREDICATE}
        ${skipped.length > 0 ? sql`AND NOT (id::text = ANY(${sql.param(skipped)}::text[]))` : sql``}
        ${ownClaimConditions(filter)}
        ${ownClaimOrderBy(filter)}
        FOR UPDATE SKIP LOCKED
        LIMIT ${limit}
      )
      UPDATE flow_executions f
      SET status = ${FlowStatus.Running},
          lease_owner = ${workerId},
          lease_token = gen_random_uuid(),
          lease_expires_at = now() + ${leaseDurationInterval}::interval,
          updated_at = now()
      FROM picked
      WHERE f.id = picked.id
      RETURNING f.*, f.lease_token AS "leaseToken", f.flow_name AS "flowName",
                f.current_step AS "currentStep", f.lease_owner AS "leaseOwner",
                picked.prev_status AS "__prevStatus", picked.prev_owner AS "__prevOwner"
    `);

    const rawRows = result as unknown as Array<
      FlowExecutionRow & { __prevStatus?: unknown; __prevOwner?: unknown }
    >;
    const rows = rawRows as FlowExecutionRow[];
    if (claimsSuspended || claimsPaused || gen !== claimGeneration) {
      // Shutdown began while the claim was in flight: do not run these rows. Nothing ran
      // under their leases, so hand them back for another worker to claim at once.
      await Promise.all(
        rows.map((row) => releaseUnstartedClaim(row.id, row.leaseToken ?? undefined)),
      );
      return [];
    }
    const auditEntries: Array<{ eventType: string; metadata: Record<string, unknown> }> = [];
    for (const row of rawRows) {
      const hasPrev = '__prevStatus' in row;
      const prevStatus = hasPrev ? row.__prevStatus : row.status;
      const prevOwner = hasPrev ? row.__prevOwner : row.leaseOwner;
      if (hasPrev) {
        delete row.__prevStatus;
        delete row.__prevOwner;
      }
      if (prevStatus === FlowStatus.Running) {
        auditEntries.push({
          eventType: 'flow.lease.expired',
          metadata: {
            executionId: row.id,
            flowName: row.flowName,
            workerId,
            previousOwner: prevOwner,
            step: row.currentStep,
          },
        });
      }
      auditEntries.push({
        eventType: 'flow.lease.claimed',
        metadata: {
          executionId: row.id,
          flowName: row.flowName,
          workerId,
          step: row.currentStep,
        },
      });
    }
    return admitClaims(rows, gen, async () => {
      if (!audit || auditEntries.length === 0) return;
      if (audit.recordMany) {
        await audit.recordMany(auditEntries);
        return;
      }
      for (const entry of auditEntries) {
        await audit.record(entry.eventType, entry.metadata);
      }
    });
  }

  /**
   * Take over rows just claimed on the engine's own database, once their claim is audited.
   * Until then they are `pendingClaims`; those a shutdown or a cancel released meanwhile are
   * left out, and a failed audit leaves the leases to expire. `gen` is the shutdown count from
   * before the claim.
   */
  async function admitClaims(
    rows: FlowExecutionRow[],
    gen: number,
    writeAudit: () => Promise<void>,
  ): Promise<FlowExecutionRow[]> {
    for (const row of rows) {
      if (row.leaseToken) pendingClaims.set(row.id, row.leaseToken);
    }
    const isPending = (row: FlowExecutionRow) =>
      row.leaseToken !== null && pendingClaims.get(row.id) === row.leaseToken;
    try {
      await writeAudit();
    } catch (error) {
      for (const row of rows) dropCachedClaim(row.id, row.leaseToken ?? undefined);
      throw error;
    }
    if (claimsSuspended || claimsPaused || gen !== claimGeneration) {
      await Promise.all(
        rows
          .filter(isPending)
          .map((row) => releaseUnstartedClaim(row.id, row.leaseToken ?? undefined)),
      );
      return [];
    }
    return rows.filter((row) => {
      const token = row.leaseToken;
      if (!token) return true;
      if (!isPending(row)) return false;
      pendingClaims.delete(row.id);
      claims.set(row.id, token);
      const cacheable = toCacheableFlowExecutionRow(row);
      if (cacheable) setBounded(claimedRows, row.id, { token, row: cacheable });
      return true;
    });
  }

  /**
   * Claim a specific execution by ID (used by flow step queue consumer).
   * Returns the row when claimed, undefined when not runnable or already leased.
   * Claims on the engine's own database only: a tenant-placed execution is claimed through
   * its spine hint, which keeps its durable state in step.
   */
  async function claimExecution(executionId: string): Promise<FlowExecutionRow | undefined> {
    if (claimsSuspended || claimsPaused) return undefined;
    if (skippedExecutionIds().includes(executionId)) return undefined;
    const gen = claimGeneration;
    const leaseDurationInterval = `${leaseDurationMs} milliseconds`;

    const result = await db.execute<Record<string, unknown>>(sql`
      UPDATE flow_executions
      SET status = ${FlowStatus.Running},
          lease_owner = ${workerId},
          lease_token = gen_random_uuid(),
          lease_expires_at = now() + ${leaseDurationInterval}::interval,
          updated_at = now()
      WHERE id = ${executionId}
        AND (
             status = ${FlowStatus.Created}
          OR (status = ${FlowStatus.Running} AND lease_expires_at < now())
          OR (status = ${FlowStatus.Waiting} AND waiting_for_event IS NULL AND wake_at <= now())
        )
      RETURNING *, lease_token AS "leaseToken", flow_name AS "flowName", current_step AS "currentStep", lease_owner AS "leaseOwner"
    `);

    const rows = result as unknown as FlowExecutionRow[];
    const row = rows[0];
    if (claimsSuspended || claimsPaused || gen !== claimGeneration) {
      if (row) await releaseUnstartedClaim(row.id, row.leaseToken ?? undefined);
      return undefined;
    }
    if (!row) return undefined;
    const [admitted] = await admitClaims([row], gen, async () => {
      await audit?.record('flow.lease.claimed', {
        executionId: row.id,
        flowName: row.flowName,
        workerId,
        step: row.currentStep,
        source: 'claimExecution',
      });
    });
    return admitted;
  }

  /**
   * Extend the lease for a flow execution.
   * Returns true if the lease was extended, false if the lease was lost.
   *
   * The WHERE clause also requires `status = 'running'`. If another actor
   * (e.g. `cancel()`) has flipped the status to `cancelled`/`failed`, the
   * UPDATE matches 0 rows and we take the same "lease lost" path — which
   * the heartbeat uses to abort the per-step AbortController so the running
   * capability can cooperatively stop its in-flight AI / HTTP work.
   */
  async function extendLease(executionId: string): Promise<boolean> {
    const hint = claimedHints.get(executionId);
    const hintExtended =
      !spineDispatch ||
      !hint ||
      (await extendSpineDispatchLease(spineDispatch.db, {
        dispatchId: hint.dispatchId,
        workerId,
        leaseDurationMs,
      }));
    const leaseDurationInterval = `${leaseDurationMs} milliseconds`;
    const result = await storeFor(executionId)
      .update(flowExecutionsTable)
      .set({
        // This update can wait for a transaction that renews the claim itself: `now()` would then
        // be long past, and must not shorten what that transaction wrote.
        leaseExpiresAt: sql`greatest(${flowExecutionsTable.leaseExpiresAt}, clock_timestamp() + ${leaseDurationInterval}::interval)`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(flowExecutionsTable.id, executionId),
          eq(flowExecutionsTable.leaseOwner, workerId),
          eq(flowExecutionsTable.leaseToken, claimScope.getStore()?.token ?? NO_CLAIM_TOKEN),
          sql`${flowExecutionsTable.leaseExpiresAt} > now()`,
          eq(flowExecutionsTable.status, FlowStatus.Running),
        ),
      );
    const rowsAffected = getRowsAffected(result);
    if (rowsAffected === 0 && logger) {
      // D1 diagnostic: the heartbeat's status+owner guard didn't match, which
      // means something mutated the row out from under us (status flipped by
      // cancel/complete/failure, or a different worker stole the lease). Read
      // the row back and log its actual shape plus our own identity so we can
      // tell at a glance which dimension diverged. Best-effort: a failure
      // here must not break the heartbeat.
      try {
        const rows = await storeFor(executionId)
          .select({
            status: flowExecutionsTable.status,
            leaseOwner: flowExecutionsTable.leaseOwner,
            leaseExpiresAt: flowExecutionsTable.leaseExpiresAt,
            updatedAt: flowExecutionsTable.updatedAt,
            currentStep: flowExecutionsTable.currentStep,
          })
          .from(flowExecutionsTable)
          .where(eq(flowExecutionsTable.id, executionId))
          .limit(1);
        const row = rows[0];
        logger.warn('extendLease matched 0 rows', {
          executionId,
          expectedWorkerId: workerId,
          expectedStatus: FlowStatus.Running,
          actual: row
            ? {
                status: row.status,
                leaseOwner: row.leaseOwner,
                leaseExpiresAt: row.leaseExpiresAt?.toISOString() ?? null,
                updatedAt: row.updatedAt?.toISOString() ?? null,
                currentStep: row.currentStep,
              }
            : null,
          nowMs: Date.now(),
        });
      } catch (diagErr) {
        logger.warn('extendLease diagnostic SELECT failed', {
          executionId,
          error: diagErr instanceof Error ? diagErr.message : String(diagErr),
        });
      }
    }
    if (rowsAffected > 0 && spineDispatch && hint && !hintExtended) {
      // The row says who runs the execution, and it is still this claim: a claim elsewhere (or
      // by another slot here) only took the hint for a moment and hands it back. Take it again,
      // rather than give up a healthy step. A hint a tenant-epoch bump replaced stays lost.
      const retaken = await retakeSpineDispatchLease(spineDispatch.db, {
        dispatchId: hint.dispatchId,
        workerId,
        leaseDurationMs,
        tenantEpoch: hint.tenantEpoch,
      });
      logger?.[retaken ? 'info' : 'warn'](
        retaken
          ? 'took back the spine hint of a running execution'
          : 'extendSpineDispatchLease matched 0 rows',
        { executionId, dispatchId: hint.dispatchId, expectedWorkerId: workerId },
      );
      return retaken;
    }
    return rowsAffected > 0;
  }

  /**
   * Run the next step(s) for a flow execution.
   * This is designed to be called by a worker process.
   * The execution must have been claimed by this worker (via claimNext) first; pass the
   * claim's token, or the engine uses the claim it holds (or claims the row itself).
   */
  async function runNext(
    executionId: string,
    ctx: ExecutionContext,
    leaseToken?: string,
  ): Promise<FlowExecution> {
    return whileInUse(executionId, () => runNextInUse(executionId, ctx, leaseToken));
  }

  async function runNextInUse(
    executionId: string,
    ctx: ExecutionContext,
    leaseToken?: string,
  ): Promise<FlowExecution> {
    let token = leaseToken ?? claims.get(executionId);
    if (!token) {
      const claimed = await claimExecution(executionId);
      token = claimed?.leaseToken ?? undefined;
      if (!token) {
        const current = await status(executionId);
        if (isTerminal(current.status as FlowStatus)) return current;
        throw new LeaseLostError('Flow must be claimed before execution', { executionId });
      }
    }
    const claim = { id: executionId, token };
    const held = heldPlace(executionId, token);
    let result: FlowExecution;
    try {
      result = await claimScope.run(claim, () => runClaimedStep(executionId, ctx));
    } catch (error) {
      if (error instanceof FlowDefinitionUnavailableError) {
        // Not this worker's to run: hand the execution back runnable (lease expired now, the
        // spine hint ready) and skip it for a while, instead of failing it for good.
        await releaseClaim(executionId, token);
        rememberUnavailable(executionId);
        const pin = executionPins.get(executionId);
        reportUnavailable({
          executionId,
          flowName: String(error.metadata?.flowName ?? ''),
          reason: error.reason,
          ...(pin ? { definitionVersion: pin.definitionVersion } : {}),
        });
      } else if (error instanceof LeaseLostError || error instanceof FlowCancelledError) {
        forgetClaim(executionId, token);
      }
      throw error;
    }
    await syncSpineAfterRun(executionId, result, token, held);
    if (isTerminal(result.status as FlowStatus)) {
      evictExecutionMetadata(executionId);
    }
    return result;
  }

  /** When a schedule tick was due; undefined when its row is gone (retention removed it). */
  async function tickTime(executionId: string, tickId: string): Promise<Date | undefined> {
    const rows = await storeFor(executionId)
      .select({ scheduledFor: flowScheduleTicksTable.scheduledFor })
      .from(flowScheduleTicksTable)
      .where(eq(flowScheduleTicksTable.id, tickId))
      .limit(1);
    return rows[0]?.scheduledFor;
  }

  /** The row cached for this claim, used once: only the step's own commit caches it again. */
  function takeCachedRow(
    executionId: string,
    token: string | undefined,
  ): CachedClaimedRow | undefined {
    const cached = claimedRows.get(executionId);
    if (!cached || cached.token !== token) return undefined;
    claimedRows.delete(executionId);
    return cached;
  }

  /**
   * A cached row with who holds the execution now, read from its plane without the input, state
   * and history (which only the holder of the claim writes). The ownership check before a step
   * thus always sees the database: a cancel, a takeover or an expired lease stops the step.
   * `undefined` when the row is gone or at another step: load it whole.
   */
  async function refreshClaimColumns(
    store: PostgresJsDatabase,
    row: FlowExecutionRow,
  ): Promise<FlowExecutionRow | undefined> {
    const [current] = await store
      .select({
        status: flowExecutionsTable.status,
        currentStep: flowExecutionsTable.currentStep,
        leaseOwner: flowExecutionsTable.leaseOwner,
        leaseToken: flowExecutionsTable.leaseToken,
        leaseExpiresAt: flowExecutionsTable.leaseExpiresAt,
      })
      .from(flowExecutionsTable)
      .where(eq(flowExecutionsTable.id, row.id))
      .limit(1);
    if (!current || (current.currentStep ?? null) !== row.currentStep) return undefined;
    return {
      ...row,
      status: current.status,
      leaseOwner: current.leaseOwner,
      leaseToken: current.leaseToken,
      leaseExpiresAt: current.leaseExpiresAt,
    };
  }

  async function runClaimedStep(
    executionId: string,
    ctx: ExecutionContext,
  ): Promise<FlowExecution> {
    const token = claimScope.getStore()?.token;
    if (claimsPaused || isAbandoned(token)) {
      // Shutting down: start no new step (e.g. the next step of a drain). Nothing has run
      // under this lease since the last commit, so hand it back.
      await releaseUnstartedClaim(executionId, token);
      forgetClaim(executionId, token);
      throw new FlowStepAbandonedError(executionId, { workerId });
    }
    const store = storeFor(executionId);
    const cached = takeCachedRow(executionId, token);
    const row =
      (cached && (await refreshClaimColumns(store, cached.row))) ??
      (await loadRow(store, executionId));
    if (!row) {
      forgetClaim(executionId, token);
      throw new Error(`Flow execution "${executionId}" not found`);
    }
    const storedHistory = storedHistoryLength(row);

    if (isTerminal(row.status as FlowStatus)) {
      dropLocalClaim(executionId, token);
      return { id: row.id, flowName: row.flowName, status: row.status };
    }

    // Ownership check: the row was just loaded above. When it already proves unexpired
    // ownership by this worker + lease token (with a >1s safety margin), skip the redundant
    // no-op `UPDATE flow_executions SET updated_at = ...` WAL write; the step's final
    // `guardedUpdate` still fences every write in SQL. Fall back to the DB probe when the
    // lease is near expiry or the row lacks lease metadata (e.g. unit-test mocks).
    const ownsUnexpiredRow =
      row.status === FlowStatus.Running &&
      row.leaseOwner === workerId &&
      token !== undefined &&
      row.leaseToken === token &&
      row.leaseExpiresAt instanceof Date &&
      row.leaseExpiresAt.getTime() > Date.now() + 1_000;
    if (!ownsUnexpiredRow) {
      if (
        row.status === FlowStatus.Running &&
        row.leaseToken != null &&
        (row.leaseToken !== token || (row.leaseOwner != null && row.leaseOwner !== workerId))
      ) {
        forgetClaim(executionId, token);
        throw new LeaseLostError('Flow ownership lost before step execution', {
          executionId,
          workerId,
        });
      }
      await guardedUpdate(executionId, {});
    }

    restorePinFromRow(row);
    const flow = resolveRunnableFlow(executionId, row.flowName);

    // Do not auto-run event waits, and do not run delayed waits until due.
    if (row.status === FlowStatus.Waiting && row.waitingForEvent) {
      dropLocalClaim(executionId, token);
      return { id: row.id, flowName: row.flowName, status: FlowStatus.Waiting };
    }
    if (row.status === FlowStatus.Waiting && row.wakeAt && row.wakeAt.getTime() > Date.now()) {
      dropLocalClaim(executionId, token);
      return { id: row.id, flowName: row.flowName, status: FlowStatus.Waiting };
    }

    // Transition to running (only if not already claimed via claimNext)
    if (row.status === FlowStatus.Created || row.status === FlowStatus.Waiting) {
      assertTransition(row.status as FlowStatus, FlowStatus.Running);
      await guardedUpdate(executionId, {
        status: FlowStatus.Running,
        waitingForEvent: null,
        wakeAt: null,
        leaseOwner: workerId,
        leaseExpiresAt: new Date(Date.now() + leaseDurationMs),
      });
    }

    // Find current step
    const currentStepName = row.currentStep;
    if (!currentStepName) {
      // No more steps — complete the flow
      await completeFlow(executionId, row.flowName);
      return { id: executionId, flowName: row.flowName, status: FlowStatus.Completed };
    }

    const step = getStepByName(flow.steps, currentStepName);
    if (!step && !compiledRegistry) {
      // A live definition without this step is another release's: a step a newer release
      // added, or one an older release still has. A pinned compiled definition cannot drift,
      // so there a missing step stays a failure.
      throw new FlowDefinitionUnavailableError(
        executionId,
        row.flowName,
        FlowDefinitionUnavailableReason.StepNotFound,
        { step: currentStepName },
      );
    }
    if (!step) {
      await failFlow(
        executionId,
        row.flowName,
        `Step "${currentStepName}" not found in flow definition`,
        row,
      );
      return { id: executionId, flowName: row.flowName, status: FlowStatus.Failed };
    }

    if (step.type === FlowStepType.Capability) {
      const charged = consumeExecutionBudget(row.state, 1);
      if (charged) {
        row.state = charged.state;
        if (charged.exhausted) {
          // The ledger cannot recover within this execution: no retries. No step ran, so there
          // is no history to add.
          return handleStepFailure(executionId, row, flow, {}, BUDGET_EXHAUSTED, true);
        }
        await guardedUpdate(executionId, { state: charged.state });
      }
    }

    // Build flow-scoped context from stored auth snapshot (not worker systemAuth roles)
    const flowAuth = resolveFlowStepAuth(row);
    if (!flowAuth) {
      await failFlow(
        executionId,
        row.flowName,
        'Missing or invalid flow auth snapshot; restart from a verified caller context',
        row,
      );
      return { id: executionId, flowName: row.flowName, status: FlowStatus.Failed };
    }
    const stepTraceparent = validatedTraceparent(row.traceparent);
    ctx =
      config.createContext?.(flowAuth, {
        correlationId: row.correlationId ?? executionId,
        flowId: executionId,
        traceparent: stepTraceparent,
      }) ?? ctx;
    if (ctx.__runtime?.traceparent !== stepTraceparent) {
      ctx = {
        ...ctx,
        __runtime: { ...ctx.__runtime, traceparent: stepTraceparent },
      };
    }
    const flowData = config.createDataService ? config.createDataService(flowAuth) : ctx.data;
    const flowEvents =
      config.createContext && ctx.events
        ? ctx.events
        : createEventService
          ? createEventService(flowAuth)
          : ctx.events;

    // Create a heartbeat function for manual use by step handlers
    const heartbeatFn = async (): Promise<void> => {
      if (isAbandoned(token)) {
        throw new FlowStepAbandonedError(executionId, { workerId, step: currentStepName });
      }
      const extended = await extendLease(executionId);
      if (!extended) {
        throw new LeaseLostError(
          `Lease lost for flow execution "${executionId}" (worker: ${workerId})`,
          { executionId, workerId, step: currentStepName },
        );
      }
    };

    const tick = cached?.tick ?? {
      scheduledFor: row.scheduleTickId
        ? await tickTime(executionId, row.scheduleTickId)
        : undefined,
    };

    // Per-step AbortController: aborted when the lease is lost (either
    // because another worker claimed the execution OR because cancel() flipped
    // the status out of 'running'). Capability handlers can subscribe via
    // `ctx.signal` and pass it to AI/HTTP calls to stop cooperatively rather
    // than continuing to burn budget as a zombie.
    // Last check before step code runs (synchronous from here to activeStepTokens.set, so
    // a release at shutdown either sees this step as active or it never starts).
    if (claimsPaused || isAbandoned(token)) {
      await releaseUnstartedClaim(executionId, token);
      forgetClaim(executionId, token);
      throw new FlowStepAbandonedError(executionId, { workerId, step: currentStepName });
    }
    const stepAc = new AbortController();
    activeStepAborts.set(executionId, stepAc);
    if (token !== undefined) activeStepTokens.set(executionId, token);

    // Auto-thread `signal` into AI calls so capability authors don't have to
    // pass it explicitly. An explicit `signal` in the call overrides the
    // step default. See AIService type for the per-method signal parameter.
    const scopedAi =
      ctx.ai.withContext?.({
        tenantId: flowAuth.tenantId,
        actor: flowAuth.userId,
        runId: executionId,
        correlationId: row.correlationId ?? undefined,
        traceparent: validatedTraceparent(row.traceparent),
      }) ?? ctx.ai;
    const flowAi = wrapAiWithDefaultSignal(scopedAi, stepAc.signal);

    /** See `FlowLeaseGuard.assert`. */
    const assertLeaseIn = async (tx: PostgresJsDatabase): Promise<void> => {
      if (isAbandoned(token)) {
        throw new FlowStepAbandonedError(executionId, { workerId, step: currentStepName });
      }
      // `now()` is when the transaction began, which can be long ago.
      const owned = await tx
        .update(flowExecutionsTable)
        .set({
          leaseExpiresAt: sql`clock_timestamp() + ${`${leaseDurationMs} milliseconds`}::interval`,
        })
        .where(
          and(
            eq(flowExecutionsTable.id, executionId),
            eq(flowExecutionsTable.leaseOwner, workerId),
            token === undefined
              ? isNull(flowExecutionsTable.leaseToken)
              : eq(flowExecutionsTable.leaseToken, token),
            sql`${flowExecutionsTable.leaseExpiresAt} > clock_timestamp()`,
            eq(flowExecutionsTable.status, FlowStatus.Running),
          ),
        )
        .returning({ id: flowExecutionsTable.id });
      if (owned.length === 0) {
        const [here] = await tx
          .select({ id: flowExecutionsTable.id })
          .from(flowExecutionsTable)
          .where(eq(flowExecutionsTable.id, executionId))
          .limit(1);
        if (!here && (await loadRow(storeFor(executionId), executionId))) {
          throw new DataValidationError(
            'The flow step cannot check its lease in this transaction: the flow runs from another database than the one it writes to',
            { executionId, flowName: row.flowName, step: currentStepName },
          );
        }
        throw new LeaseLostError(
          `Lease lost for flow execution "${executionId}" (worker: ${workerId}); its transaction rolls back`,
          { executionId, workerId, step: currentStepName },
        );
      }
      // The worker may have shut down while this waited for the row.
      if (isAbandoned(token)) {
        throw new FlowStepAbandonedError(executionId, { workerId, step: currentStepName });
      }
    };

    const flowCtx: ExecutionContext = {
      ...ctx,
      __runtime: {
        ...ctx.__runtime,
        flowLease: {
          assert: assertLeaseIn,
          enforce: flow.fenceWrites === true,
        },
      },
      // A copy: the step may change the date, and later steps read the cached one.
      ...(tick.scheduledFor !== undefined
        ? { schedule: { scheduledFor: new Date(tick.scheduledFor) } }
        : {}),
      auth: flowAuth,
      data: flowData,
      events: flowEvents,
      ai: flowAi,
      state: row.state,
      step: currentStepName,
      flowId: executionId,
      workerId,
      signal: stepAc.signal,
      flows: {
        ...ctx.flows,
        // `ctx.flows` on the worker baseCtx is bound to systemAuth (no
        // tenantId). If a capability inside this step calls
        // `ctx.flows.start(innerFlow, ...)`, the inner flow's stored
        // `actor`/`tenantId` would inherit systemAuth — and any tenantScoped
        // capability inside the inner flow would then reject with "Tenant
        // context required". Rebind `start` to use the current flowAuth so
        // nested flows inherit the calling flow's identity and tenant.
        start: (
          flowName: string,
          input: unknown,
          startOpts?: { executionId?: string; traceparent?: string },
        ) =>
          start(flowName, input, flowAuth, {
            ...startOpts,
            correlationId: row.correlationId ?? undefined,
            traceparent: validatedTraceparent(startOpts?.traceparent ?? row.traceparent),
            triggerEventId: executionId,
          }),
        // Same reason: a wake from a step is scoped to the flow's own tenant, not the worker's.
        wake: (otherExecutionId: string) => wakeTimedWait(otherExecutionId, flowAuth),
        heartbeat: heartbeatFn,
      },
    };

    // Start automatic heartbeat timer
    let leaseLost = false;
    let heartbeatStopped = false;
    let heartbeatInFlight = false;
    // Set once no step code runs any more: the commits that follow move the row out of
    // `running` themselves, which is not a lost claim, and are fenced by the claim anyway.
    let stepCodeDone = false;
    let heartbeatTickCount = 0;
    const heartbeatStartedAtMs = Date.now();
    /** This step no longer owns its execution: abort it, then record the loss (once). */
    const loseClaim = async (reason: LeaseLostError | FlowCancelledError): Promise<void> => {
      leaseLost = true;
      if (!stepAc.signal.aborted) stepAc.abort(reason);
      if (audit) {
        await audit.record('flow.lease.lost', {
          executionId,
          flowName: row.flowName,
          workerId,
          step: currentStepName,
        });
      }
    };
    const heartbeatTimer = setInterval(async () => {
      // An abandoned step's lease is left to expire so another worker can take it over.
      if (heartbeatStopped || heartbeatInFlight || leaseLost || isAbandoned(token)) return;
      heartbeatInFlight = true;
      try {
        heartbeatTickCount += 1;
        const tick = heartbeatTickCount;
        const firedAtMs = Date.now();
        const expectedFireAtMs = heartbeatStartedAtMs + tick * heartbeatIntervalMs;
        const driftMs = firedAtMs - expectedFireAtMs;
        // D2 diagnostic: emit one log line per heartbeat tick so we can see
        // whether ticks are firing on schedule (event-loop starvation shows up
        // here as large positive `driftMs`). First tick is logged at `info`
        // because that's typically enough for a post-mortem; subsequent ticks
        // at `debug` to avoid log spam for long-running flows.
        if (logger) {
          const payload = {
            executionId,
            workerId,
            step: currentStepName,
            tick,
            firedAtMs,
            expectedFireAtMs,
            driftMs,
            heartbeatIntervalMs,
          };
          if (tick === 1) {
            logger.info('flow.heartbeat.tick', payload);
          } else {
            logger.debug('flow.heartbeat.tick', payload);
          }
        }
        let extended: boolean;
        try {
          extended = await extendLease(executionId);
        } catch (err) {
          // Transient infrastructure failure (DB connection blip, pool
          // contention under load): the row was not touched, so the lease is
          // most likely still valid and the next tick simply retries. This
          // must NOT take the lease-lost path (the step is still healthy) and
          // must NOT escape the interval callback — an async setInterval
          // callback has no awaiter, so a throw here surfaces as a
          // process-level unhandled rejection.
          if (logger) {
            logger.warn('flow.heartbeat.extend_failed', {
              executionId,
              workerId,
              step: currentStepName,
              tick,
              error: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
        // Step may have completed/finalized (or been abandoned at shutdown) while
        // extendLease was in flight; do not emit spurious audits or aborts after teardown.
        // The cancel check may have found the claim gone meanwhile, and reported it.
        if (heartbeatStopped || leaseLost || isAbandoned(token)) return;
        // The step's own last commit takes the row out of `running`: not a lost lease.
        if (!extended && stepCodeDone) return;
        try {
          if (extended) {
            if (audit) {
              await audit.record('flow.lease.extended', {
                executionId,
                flowName: row.flowName,
                workerId,
                step: currentStepName,
              });
            }
          } else {
            await loseClaim(
              new LeaseLostError(
                `Lease lost for flow execution "${executionId}" (worker: ${workerId})`,
                { executionId, workerId, step: currentStepName },
              ),
            );
          }
        } catch (err) {
          // Audit sinks are best-effort; never let their failures escape the
          // interval callback. The abort above has already happened when the
          // lease was genuinely lost.
          if (logger) {
            logger.warn('flow.heartbeat.audit_failed', {
              executionId,
              workerId,
              step: currentStepName,
              tick,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      } finally {
        heartbeatInFlight = false;
      }
    }, heartbeatIntervalMs);

    // Between heartbeats (a third of the lease apart), look whether another process cancelled
    // this execution or took it over, so the step stops paying for work nobody will commit.
    let cancelCheckInFlight = false;
    const cancelCheckTimer =
      cancelCheckIntervalMs > 0 && cancelCheckIntervalMs < heartbeatIntervalMs
        ? setInterval(async () => {
            if (stepCodeDone || cancelCheckInFlight || leaseLost || isAbandoned(token)) return;
            cancelCheckInFlight = true;
            try {
              const [current] = await storeFor(executionId)
                .select({
                  status: flowExecutionsTable.status,
                  leaseToken: flowExecutionsTable.leaseToken,
                })
                .from(flowExecutionsTable)
                .where(eq(flowExecutionsTable.id, executionId))
                .limit(1);
              if (stepCodeDone || leaseLost || isAbandoned(token)) return;
              if (current?.status === FlowStatus.Running && current.leaseToken === token) return;
              await loseClaim(
                current?.status === FlowStatus.Cancelled
                  ? new FlowCancelledError(executionId, { workerId, step: currentStepName })
                  : new LeaseLostError(
                      `Lease lost for flow execution "${executionId}" (worker: ${workerId})`,
                      { executionId, workerId, step: currentStepName },
                    ),
              );
            } catch (err) {
              if (stepCodeDone) return;
              // A failed read says nothing about the claim (the next look or heartbeat decides),
              // and an interval callback has no awaiter to reject to.
              logger?.warn('flow.cancel_check.failed', {
                executionId,
                workerId,
                step: currentStepName,
                error: err instanceof Error ? err.message : String(err),
              });
            } finally {
              cancelCheckInFlight = false;
            }
          }, cancelCheckIntervalMs)
        : undefined;

    try {
      // Heartbeat remains active through parallel branches and commits.
      const useSqlJsonb = supportsSqlJsonbOps(store);
      const stateBefore = jsonSnapshot(row.state);
      const startedAt = new Date();
      const result = await executeStep(
        step,
        flowCtx,
        cloneStepInput(row.input),
        row.state,
        stepDeps,
      );
      const completedAt = new Date();
      stepCodeDone = !result.parallelBranches;

      // The worker shut down while the step ran: commit nothing, write no audit rows, and
      // leave the lease to expire so another worker re-runs the step.
      if (isAbandoned(token)) {
        throw new FlowStepAbandonedError(executionId, { workerId, step: currentStepName });
      }

      // Check if lease was lost during step execution
      if (leaseLost) {
        throw new LeaseLostError(
          `Lease lost during step "${currentStepName}" of flow execution "${executionId}"`,
          { executionId, workerId, step: currentStepName },
        );
      }

      const historyEntry = buildHistoryEntry(currentStepName, result, startedAt, completedAt);
      const history = Array.isArray(row.stepHistory) ? (row.stepHistory as StepHistoryEntry[]) : [];
      history.push(historyEntry);
      if (audit) {
        await audit.record(`flow.step.${result.status}.${currentStepName}`, {
          executionId,
          flowName: row.flowName,
          step: currentStepName,
          status: result.status,
          error: result.error,
        });
      }

      // Handle failure BEFORE serializing/updating state so a failing step that
      // left unserializable values (e.g. BigInt) in ctx.state still enters retry
      // handling cleanly instead of throwing during state serialization.
      if (result.status === StepStatus.Failed) {
        return handleStepFailure(
          executionId,
          row,
          flow,
          historyWrite(history, storedHistory, useSqlJsonb),
          result.error,
          result.permanent,
          getOriginalError(result),
          getErrorExecutionDetails(result),
        );
      }

      const stateKeys = allowedStateKeys(flow.state);
      const nextState = mergeExecutionState(row.state, result.data, stateKeys);
      const stateWrite = buildStateWrite(row.state, nextState, stateBefore, useSqlJsonb);

      /** After a commit that keeps the claim: what the next step would read from the row. */
      const cacheNextRow = (nextCurrentStep: string, written: StateWrite): void => {
        if (token === undefined || claims.get(executionId) !== token) return;
        setBounded(claimedRows, executionId, {
          token,
          tick,
          row: {
            ...row,
            status: FlowStatus.Running,
            state: written.stored(),
            stepHistory: capStepHistory(history, stepHistoryLimit),
            currentStep: nextCurrentStep,
            retryCount: 0,
            waitingForEvent: null,
            wakeAt: null,
          },
        });
      };

      // Wait step — pause the flow
      if (result.waitEvent) {
        await guardedUpdate(executionId, {
          status: FlowStatus.Waiting,
          ...stateWrite.update,
          ...historyWrite(history, storedHistory, useSqlJsonb),
          currentStep: currentStepName, // stay on current step until resumed
          waitingForEvent: result.waitEvent,
          waitKind: 'event',
          retryCount: 0,
          wakeAt: null,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
        });
        return { id: executionId, flowName: row.flowName, status: FlowStatus.Waiting };
      }

      // Delay step — schedule next step after duration
      if (result.delayDuration) {
        const nextStep = getNextStepName(flow.steps, currentStepName);
        let delayMs: number;
        try {
          delayMs = parseDurationToMs(result.delayDuration, { label: 'delay' });
        } catch (err) {
          return handleStepFailure(
            executionId,
            row,
            flow,
            historyWrite(history, storedHistory, useSqlJsonb),
            err instanceof Error ? err.message : String(err),
            false,
            err,
          );
        }
        if (skipDelaysUpToMs !== undefined && delayMs <= skipDelaysUpToMs) delayMs = 0;
        const wakeAt = new Date((await databaseTime(storeFor(executionId))).getTime() + delayMs);
        await guardedUpdate(executionId, {
          status: FlowStatus.Waiting,
          ...stateWrite.update,
          ...historyWrite(history, storedHistory, useSqlJsonb),
          // `null` (not undefined) when the delay is the last step: the update must clear
          // the current step, or the delay would run again on every wake.
          currentStep: nextStep ?? null,
          retryCount: 0,
          waitingForEvent: null,
          waitKind: 'delay',
          wakeAt,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
        });
        if (spineDispatch) {
          scheduledRetries.set(executionId, {
            token: claimScope.getStore()?.token,
            stepId: nextStep ?? currentStepName,
            notBefore: wakeAt.toISOString(),
          });
        }
        try {
          await onFlowDelayedSchedule?.(executionId, wakeAt, row.correlationId ?? executionId);
        } catch {
          logger?.error('Delay wake publication failed; database reconciliation will recover', {
            executionId,
          });
        }
        return { id: executionId, flowName: row.flowName, status: FlowStatus.Waiting };
      }

      // Parallel step — execute all branches concurrently, then advance
      if (result.parallelBranches) {
        let parallelState = nextState;
        const branchSteps = result.parallelBranches
          .map((branchName) => getStepByName(flow.steps, branchName))
          .filter((s): s is FlowStep => s != null);

        // The cancel may have been noticed while the audit above was written: start no branch.
        if (leaseLost || stepAc.signal.aborted) {
          throw new LeaseLostError(
            `Lease lost before the branches of step "${currentStepName}" of flow execution "${executionId}"`,
            { executionId, workerId, step: currentStepName },
          );
        }
        const branchResults = await Promise.allSettled(
          branchSteps.map(async (branchStep) => {
            const branchStart = new Date();
            const branchResult = await executeStep(
              branchStep,
              flowCtx,
              cloneStepInput(row.input),
              row.state,
              stepDeps,
            );
            const branchEnd = new Date();
            return { branchStep, branchResult, branchStart, branchEnd };
          }),
        );
        stepCodeDone = true;
        if (isAbandoned(token)) {
          throw new FlowStepAbandonedError(executionId, { workerId, step: currentStepName });
        }
        if (leaseLost) {
          throw new LeaseLostError(
            `Lease lost during the branches of step "${currentStepName}" of flow execution "${executionId}"`,
            { executionId, workerId, step: currentStepName },
          );
        }

        // Merge branch history entries after all branches complete (avoids concurrent mutation)
        for (const settled of branchResults) {
          if (settled.status === 'fulfilled') {
            const { branchStep, branchResult, branchStart, branchEnd } = settled.value;
            history.push(buildHistoryEntry(branchStep.name, branchResult, branchStart, branchEnd));
            parallelState = mergeExecutionState(parallelState, branchResult.data, stateKeys);
          }
        }

        const anyFailed = branchResults.some(
          (r) =>
            r.status === 'rejected' ||
            (r.status === 'fulfilled' && r.value.branchResult.status === StepStatus.Failed),
        );

        if (anyFailed) {
          const firstFailure = branchResults.find(
            (branch) =>
              branch.status === 'rejected' ||
              branch.value.branchResult.status === StepStatus.Failed,
          );
          const originalError =
            firstFailure?.status === 'rejected'
              ? firstFailure.reason
              : firstFailure?.status === 'fulfilled'
                ? getOriginalError(firstFailure.value.branchResult)
                : undefined;
          return handleStepFailure(
            executionId,
            row,
            flow,
            historyWrite(history, storedHistory, useSqlJsonb),
            'One or more parallel branches failed',
            false,
            originalError,
            firstFailure?.status === 'fulfilled'
              ? getErrorExecutionDetails(firstFailure.value.branchResult)
              : undefined,
          );
        }

        const parallelWrite = buildStateWrite(row.state, parallelState, stateBefore, useSqlJsonb);
        const nextStep = getNextStepName(flow.steps, currentStepName);
        if (!nextStep) {
          await completeFlow(executionId, row.flowName, {
            ...parallelWrite.update,
            ...historyWrite(history, storedHistory, useSqlJsonb),
            retryCount: 0,
          });
          return { id: executionId, flowName: row.flowName, status: FlowStatus.Completed };
        }
        await guardedUpdate(executionId, {
          ...parallelWrite.update,
          ...historyWrite(history, storedHistory, useSqlJsonb),
          currentStep: nextStep,
          retryCount: 0,
        });
        cacheNextRow(nextStep, parallelWrite);
        return { id: executionId, flowName: row.flowName, status: FlowStatus.Running };
      }

      // Conditional step — jump to the chosen branch
      if (result.nextStep) {
        await guardedUpdate(executionId, {
          ...stateWrite.update,
          ...historyWrite(history, storedHistory, useSqlJsonb),
          currentStep: result.nextStep,
          retryCount: 0,
        });
        cacheNextRow(result.nextStep, stateWrite);
        return { id: executionId, flowName: row.flowName, status: FlowStatus.Running };
      }

      // Normal completion — advance to next step
      const nextStep = getNextStepName(flow.steps, currentStepName);
      if (!nextStep) {
        await completeFlow(executionId, row.flowName, {
          ...stateWrite.update,
          ...historyWrite(history, storedHistory, useSqlJsonb),
        });
        return { id: executionId, flowName: row.flowName, status: FlowStatus.Completed };
      }

      await guardedUpdate(executionId, {
        ...stateWrite.update,
        ...historyWrite(history, storedHistory, useSqlJsonb),
        currentStep: nextStep,
        retryCount: 0,
      });
      cacheNextRow(nextStep, stateWrite);
      return { id: executionId, flowName: row.flowName, status: FlowStatus.Running };
    } finally {
      heartbeatStopped = true;
      stepCodeDone = true;
      clearInterval(heartbeatTimer);
      clearInterval(cancelCheckTimer);
      // Abort any stray detached tasks once the step settles so they observe
      // the abort promptly. If already aborted (lease loss), this is a no-op.
      if (!stepAc.signal.aborted) stepAc.abort();
      if (activeStepAborts.get(executionId) === stepAc) {
        activeStepAborts.delete(executionId);
        activeStepTokens.delete(executionId);
      }
    }
  }

  /**
   * Resume a waiting flow (e.g., after an event arrives or approval granted).
   * `expectedWaitToken` fences the resume to one activation of the wait.
   */
  async function resume(
    executionId: string,
    signal?: unknown,
    expectedWaitToken?: string | null,
  ): Promise<void> {
    return withLocatedStore(executionId, (store) =>
      resumeOn(store, executionId, signal, expectedWaitToken),
    );
  }

  async function resumeOn(
    store: PostgresJsDatabase,
    executionId: string,
    signal?: unknown,
    expectedWaitToken?: string | null,
    expectedTenant?: FlowEventResumeScope,
  ): Promise<void> {
    const row = await loadRow(store, executionId);
    if (!row) throw new Error(`Flow execution "${executionId}" not found`);

    if (expectedWaitToken !== undefined && row.leaseToken !== expectedWaitToken)
      throw new LeaseLostError('Flow wait changed before signal delivery', { executionId });
    if (expectedTenant && (row.tenantId ?? null) !== expectedTenant.tenantId)
      throw new LeaseLostError('Flow tenant does not match the resuming event', { executionId });
    if (row.status !== FlowStatus.Waiting) {
      throw new Error(`Cannot resume flow "${executionId}" — current status is "${row.status}"`);
    }

    restorePinFromRow(row);
    const flow = resolveExecutionFlow(executionId, row.flowName);

    if (!row.waitingForEvent && row.wakeAt && row.wakeAt.getTime() > Date.now()) {
      throw new LeaseLostError('Timed flow wait is not due', { executionId });
    }

    // Advance past an event wait; a delay or retry wait already points at the step to run.
    // Set to created so claimNext picks it up.
    const nextStep = row.waitingForEvent
      ? (getNextStepName(flow.steps, row.currentStep ?? '') ?? null) // none left: it completes
      : row.currentStep;

    const resumed = await store
      .update(flowExecutionsTable)
      .set({
        status: FlowStatus.Created,
        currentStep: nextStep,
        retryCount: row.waitKind === 'retry' ? row.retryCount : 0,
        state: signal !== undefined ? signal : row.state,
        waitingForEvent: null,
        wakeAt: null,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
        waitKind: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(flowExecutionsTable.id, executionId),
          eq(flowExecutionsTable.status, FlowStatus.Waiting),
          row.leaseToken
            ? eq(flowExecutionsTable.leaseToken, row.leaseToken)
            : isNull(flowExecutionsTable.leaseToken),
          expectedTenant ? tenantPredicate(expectedTenant.tenantId) : undefined,
        ),
      );
    if (getRowsAffected(resumed) === 0)
      throw new LeaseLostError('Flow changed while resuming', { executionId });

    await maybeEnqueueFlowStep(executionId, row.correlationId);
  }

  function tenantPredicate(tenantId: string | null) {
    return tenantId === null
      ? isNull(flowExecutionsTable.tenantId)
      : eq(flowExecutionsTable.tenantId, tenantId);
  }

  /**
   * Resume flows waiting on a specific event type.
   *
   * With a `scope`, only executions in that tenant are selected and the
   * guarded update re-checks the tenant; `{ tenantId: null }` resumes only
   * tenantless executions. The event trigger always passes the event's
   * tenant, so an event never resumes another tenant's execution.
   *
   * Without a `scope` (legacy direct engine callers) every tenant's waiting
   * executions are resumed, and a one-time warning is logged.
   *
   * Returns execution IDs resumed.
   */
  async function resumeWaitingByEvent(
    eventType: string,
    signal?: unknown,
    scope?: FlowEventResumeScope,
    options?: { limit?: number },
  ): Promise<string[]> {
    if (!scope) {
      warnOnce(
        'flow.resumeWaitingByEvent.unscoped',
        'resumeWaitingByEvent() called without a tenant scope: waiting executions of every tenant are resumed. Pass { tenantId } to limit it to one tenant.',
        { eventType },
      );
    }
    const baseQuery = db
      .select({
        id: flowExecutionsTable.id,
        flowName: flowExecutionsTable.flowName,
        currentStep: flowExecutionsTable.currentStep,
        leaseToken: flowExecutionsTable.leaseToken,
        waitKind: flowExecutionsTable.waitKind,
        retryCount: flowExecutionsTable.retryCount,
        correlationId: flowExecutionsTable.correlationId,
        domain: flowExecutionsTable.domain,
        definitionVersion: flowExecutionsTable.definitionVersion,
        definitionDigest: flowExecutionsTable.definitionDigest,
      })
      .from(flowExecutionsTable)
      .where(
        and(
          eq(flowExecutionsTable.status, FlowStatus.Waiting),
          eq(flowExecutionsTable.waitingForEvent, eventType),
          scope ? tenantPredicate(scope.tenantId) : undefined,
        ),
      );
    const waiting =
      options?.limit !== undefined
        ? await baseQuery.limit(Math.max(1, Math.floor(options.limit)))
        : await baseQuery;
    if (waiting.length === 0) return [];

    interface WaitingBatchItem {
      id: string;
      leaseToken: string | null;
      correlationId: string | null;
    }
    interface WaitingGroup {
      nextStep: string | undefined;
      retryCount: number;
      isNullToken: boolean;
      rows: WaitingBatchItem[];
    }

    const groups = new Map<string, WaitingGroup>();
    /** The first execution whose definition this engine lacks: reported once the others resumed. */
    let unresolved: { error: unknown } | undefined;
    for (const row of waiting) {
      let flow: FlowDefinition;
      try {
        flow = resolveExecutionFlow(row.id, row.flowName, pinFromRow(row));
      } catch (error) {
        unresolved ??= { error };
        continue;
      }
      const nextStep = getNextStepName(flow.steps, row.currentStep ?? '');
      const nextRetryCount = row.waitKind === 'retry' ? row.retryCount : 0;
      const isNullToken = row.leaseToken == null;
      const key = `${nextStep ?? '\0NONE'}\0${nextRetryCount}\0${isNullToken ? 'null' : 'tok'}`;
      let group = groups.get(key);
      if (!group) {
        group = { nextStep, retryCount: nextRetryCount, isNullToken, rows: [] };
        groups.set(key, group);
      }
      group.rows.push({
        id: row.id,
        leaseToken: row.leaseToken,
        correlationId: row.correlationId,
      });
    }

    const RESUME_BATCH_SIZE = 500;
    const WAKE_CONCURRENCY = 64;
    const resumedIds: string[] = [];
    let batchWhereSupportsReturning = true;

    async function wakeChunk(
      chunkResumed: Array<{ id: string; correlationId: string | null }>,
    ): Promise<void> {
      for (const item of chunkResumed) {
        resumedIds.push(item.id);
      }
      if (!onFlowStepEnqueue || chunkResumed.length === 0) return;
      for (let j = 0; j < chunkResumed.length; j += WAKE_CONCURRENCY) {
        const wakeBatch = chunkResumed.slice(j, j + WAKE_CONCURRENCY);
        await Promise.all(
          wakeBatch.map((item) => maybeEnqueueFlowStep(item.id, item.correlationId)),
        );
      }
    }

    for (const group of groups.values()) {
      for (let i = 0; i < group.rows.length; i += RESUME_BATCH_SIZE) {
        const chunk = group.rows.slice(i, i + RESUME_BATCH_SIZE);
        const chunkResumed: Array<{ id: string; correlationId: string | null }> = [];
        const now = new Date();
        const setPayload: FlowExecutionUpdate & { updatedAt: Date } = {
          status: FlowStatus.Created,
          currentStep: group.nextStep ?? null, // `undefined` would leave it on the wait step
          retryCount: group.retryCount,
          ...(signal !== undefined ? { state: signal } : {}),
          waitingForEvent: null,
          wakeAt: null,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
          waitKind: null,
          updatedAt: now,
        };

        const runSingleUpdate = async (
          item: WaitingBatchItem,
          builder = db.update(flowExecutionsTable).set(setPayload),
        ) => {
          const singleQuery = builder.where(
            and(
              eq(flowExecutionsTable.id, item.id),
              item.leaseToken
                ? eq(flowExecutionsTable.leaseToken, item.leaseToken)
                : isNull(flowExecutionsTable.leaseToken),
              eq(flowExecutionsTable.status, FlowStatus.Waiting),
              eq(flowExecutionsTable.waitingForEvent, eventType),
              scope ? tenantPredicate(scope.tenantId) : undefined,
            ),
          );
          if (typeof (singleQuery as { returning?: unknown }).returning === 'function') {
            const updated = await singleQuery.returning({
              id: flowExecutionsTable.id,
              correlationId: flowExecutionsTable.correlationId,
            });
            for (const row of updated) {
              chunkResumed.push({ id: row.id, correlationId: row.correlationId });
            }
          } else {
            const result = await singleQuery;
            if (getRowsAffected(result) > 0) {
              chunkResumed.push({ id: item.id, correlationId: item.correlationId });
            }
          }
        };

        const setBuilder = db.update(flowExecutionsTable).set(setPayload);
        const setSupportsReturning =
          batchWhereSupportsReturning &&
          typeof (setBuilder as { returning?: unknown }).returning === 'function';

        try {
          if (chunk.length === 1 && chunk[0]) {
            await runSingleUpdate(chunk[0], setBuilder);
          } else if (setSupportsReturning) {
            const identityPredicate = group.isNullToken
              ? and(
                  inArray(
                    flowExecutionsTable.id,
                    chunk.map((item) => item.id),
                  ),
                  isNull(flowExecutionsTable.leaseToken),
                )
              : sql`(${flowExecutionsTable.id}, ${flowExecutionsTable.leaseToken}) IN (${sql.join(
                  chunk.map((item) => sql`(${item.id}, ${item.leaseToken})`),
                  sql`, `,
                )})`;

            const whereResult = setBuilder.where(
              and(
                identityPredicate,
                eq(flowExecutionsTable.status, FlowStatus.Waiting),
                eq(flowExecutionsTable.waitingForEvent, eventType),
                scope ? tenantPredicate(scope.tenantId) : undefined,
              ),
            );

            if (typeof (whereResult as { returning?: unknown })?.returning === 'function') {
              const updated = await whereResult.returning({
                id: flowExecutionsTable.id,
                correlationId: flowExecutionsTable.correlationId,
              });
              for (const row of updated) {
                chunkResumed.push({ id: row.id, correlationId: row.correlationId });
              }
            } else {
              batchWhereSupportsReturning = false;
              const isLazyQuery =
                typeof (whereResult as { then?: unknown })?.then === 'function' &&
                !(whereResult instanceof Promise);
              if (isLazyQuery) {
                // Lazy builder did not execute yet: run per-row guarded updates so
                // partial updates are tracked accurately without dropping any row.
                for (const item of chunk) {
                  await runSingleUpdate(item);
                }
              } else {
                // Eager builder already executed the batch update: if every candidate was
                // updated we know the exact set; for a partial update without `.returning()`
                // no subsequent SELECT can distinguish our rows from concurrent same-ms
                // resumes or claims, so fail closed and let the DB poll loop recover them.
                const result = await whereResult;
                const affected = getRowsAffected(result);
                if (affected >= chunk.length) {
                  for (const item of chunk) {
                    chunkResumed.push({ id: item.id, correlationId: item.correlationId });
                  }
                } else if (affected > 0) {
                  throw new DataInternalError(
                    'Could not determine which waiting flows were resumed',
                    { eventType, candidates: chunk.length, affected },
                  );
                }
              }
            }
          } else {
            // Adapter lacks .returning(): fall back to individual guarded updates so concurrently
            // cancelled/superseded executions are never falsely reported or awakened.
            for (let j = 0; j < chunk.length; j++) {
              const item = chunk[j];
              if (!item) continue;
              await runSingleUpdate(item, j === 0 ? setBuilder : undefined);
            }
          }
        } finally {
          // Per-row updates commit one by one: wake the rows already committed even
          // when a later row in the chunk fails, then let the error propagate.
          await wakeChunk(chunkResumed);
        }
      }
    }

    if (unresolved) throw unresolved.error;

    return resumedIds;
  }

  /**
   * The database a caller's executions live on: where `start` places them for the same
   * identity. Under spine dispatch that is the caller's tenant plane (the spine's own table for
   * an untenanted caller, when untenanted flows are allowed); otherwise `db`. Wake looks nowhere
   * else, so a caller never reaches another tenant's plane. `undefined` when spine dispatch
   * refuses untenanted flows and the caller has no tenant: there is nothing it may wake.
   */
  async function withCallerStore<T>(
    auth: AuthContext,
    work: (store: PostgresJsDatabase | undefined) => Promise<T>,
  ): Promise<T> {
    if (!spineDispatch) return work(db);
    if (!auth.tenantId) return work(untenantedOnControlPlane ? spineDispatch.db : undefined);
    const lease = await acquireDataPlane(spineDispatch.resolver, auth.tenantId, {
      purpose: 'request',
    });
    try {
      return await work(lease.handle.db);
    } finally {
      lease.release();
    }
  }

  /**
   * Records and logs a refused wake. `recordedId` is the id as the caller sent it only when it
   * is a well-formed execution id; a malformed one is never copied into the record.
   */
  async function denyWake(
    recordedId: string,
    auth: AuthContext,
    reason: 'flow-execution-not-found' | 'untenanted-flow-wake',
  ): Promise<void> {
    logger?.warn('flow wake refused', {
      executionId: recordedId,
      tenantId: auth.tenantId,
      actor: auth.userId,
      reason,
    });
    if (audit) {
      await audit.record('flow.wake.denied', {
        executionId: recordedId,
        actor: auth.userId,
        tenantId: auth.tenantId,
        outcome: 'denied',
        reason,
      });
    }
  }

  /**
   * Make an execution that sleeps in a delay step's wait due now (`ctx.flows.wake`), so the
   * next claim runs its next step instead of waiting for the scheduled time. Only the wake time
   * moves: status, current step, input, state, the stored identity and the wait's generation
   * token stay as they are, and the step is claimed and run the ordinary way (so it runs once,
   * under the identity that started the flow). A retry backoff is the engine's own pause before
   * a failed step runs again and is left alone (`retry-backoff`): waking it would spend the
   * step's remaining attempts at once. A timed wait without a recorded kind (written before
   * wait kinds were stored) counts as a delay, as `resume` treats it.
   *
   * Scoped to the caller's tenant: an execution of another tenant, one that does not exist and
   * a malformed id are refused with `notFound` (one answer for all), and an untenanted caller
   * under spine dispatch that refuses untenanted flows with `forbidden`; each refusal is
   * recorded (`flow.wake.denied`). Every other case is a result, never an error: not waiting,
   * waiting without a timer, a retry backoff, finished, already due, or a wait that ended or
   * changed between the read and the write (`woken: false`, `reason`). The write is fenced to
   * the wait that was read and to a wake time still ahead on the database clock, so of a wake
   * racing another wake, or the scheduled wake-up, exactly one changes the row.
   */
  async function wakeTimedWait(executionId: string, auth: AuthContext): Promise<FlowWakeResult> {
    return withCallerStore(auth, (store) => wakeTimedWaitOn(store, executionId, auth));
  }

  async function wakeTimedWaitOn(
    store: PostgresJsDatabase | undefined,
    executionId: string,
    auth: AuthContext,
  ): Promise<FlowWakeResult> {
    const wellFormed = EXECUTION_ID_GUID_SCHEMA.safeParse(executionId).success;
    const recordedId = wellFormed ? executionId : MALFORMED_EXECUTION_ID;
    if (!store) {
      await denyWake(recordedId, auth, 'untenanted-flow-wake');
      throw new PlumbusError(
        ErrorCode.Forbidden,
        'spine dispatch requires a tenant reference on flow wake',
        { reason: 'untenanted-flow-wake' },
      );
    }
    const row = wellFormed ? await loadWaitRow(store, executionId) : undefined;
    if (!row || (row.tenantId ?? null) !== (auth.tenantId ?? null)) {
      // A missing execution and another tenant's get the same answer: the caller learns
      // nothing about executions it may not reach.
      await denyWake(recordedId, auth, 'flow-execution-not-found');
      throw new PlumbusError(ErrorCode.NotFound, `Flow execution "${recordedId}" not found`, {
        executionId: recordedId,
        reason: 'flow-execution-not-found',
      });
    }

    const skip = (reason: FlowWakeSkipReason, status: string): FlowWakeResult => {
      logger?.info('flow wake left the execution as it was', {
        executionId,
        flowName: row.flowName,
        reason,
        status,
      });
      return { executionId, woken: false, reason, status };
    };
    if (isTerminal(row.status as FlowStatus)) return skip(FlowWakeSkipReason.Finished, row.status);
    if (row.status !== FlowStatus.Waiting) return skip(FlowWakeSkipReason.NotWaiting, row.status);
    if (row.waitingForEvent !== null || row.wakeAt === null) {
      return skip(FlowWakeSkipReason.NotTimedWait, row.status);
    }
    if (row.waitKind === RETRY_WAIT_KIND) return skip(FlowWakeSkipReason.RetryBackoff, row.status);
    const scheduledFor = row.wakeAt;

    if (spineDispatch) {
      setBounded(executionStores, executionId, store);
      if (auth.tenantId) setBounded(executionRoutes, executionId, auth.tenantId);
    }
    // Placed as `start` places it: under spine dispatch a tenant's execution has a durable
    // acceptance and is claimed only through its spine hint, whichever handle the resolver
    // returned for the plane (it may be the spine's own). The row's tenant is the caller's.
    const tenantPlaced = spineDispatch !== undefined && Boolean(auth.tenantId);
    // The wait read above and nothing else: same generation token (as `resume` fences), still
    // timed, and not yet due. `clock_timestamp()`, not the statement's `now()`, so a wake that
    // queued behind another wake's row lock sees the due time that wake wrote.
    const moveWakeTime = async (target: PostgresJsDatabase): Promise<boolean> =>
      getRowsAffected(
        await target
          .update(flowExecutionsTable)
          .set({ wakeAt: sql`now()`, updatedAt: new Date() })
          .where(
            and(
              eq(flowExecutionsTable.id, executionId),
              eq(flowExecutionsTable.status, FlowStatus.Waiting),
              isNull(flowExecutionsTable.waitingForEvent),
              sql`${flowExecutionsTable.waitKind} IS DISTINCT FROM ${RETRY_WAIT_KIND}`,
              row.leaseToken
                ? eq(flowExecutionsTable.leaseToken, row.leaseToken)
                : isNull(flowExecutionsTable.leaseToken),
              sql`${flowExecutionsTable.wakeAt} > clock_timestamp()`,
            ),
          ),
      ) > 0;

    let moved: boolean;
    let durable: { revision: number; tenantRef: string } | undefined;
    if (tenantPlaced) {
      // The plane's durable wait (execution_state, wait_state, an unpublished outbox row)
      // moves with the row, in one transaction.
      const outcome = await store.transaction(async (transaction) => {
        const tx = transaction as unknown as PostgresJsDatabase;
        if (!(await moveWakeTime(tx))) return { moved: false as const };
        return {
          moved: true as const,
          durable: await advanceExecutionWakeOnDb(tx, executionId, durableSchema),
        };
      });
      moved = outcome.moved;
      durable = outcome.moved ? outcome.durable : undefined;
    } else {
      moved = await moveWakeTime(store);
    }

    if (!moved) {
      const current = await loadWaitRow(store, executionId);
      const sameWait =
        current !== undefined &&
        current.status === FlowStatus.Waiting &&
        current.waitingForEvent === null &&
        current.wakeAt !== null &&
        current.leaseToken === row.leaseToken;
      if (!sameWait) return skip(FlowWakeSkipReason.WaitChanged, current?.status ?? row.status);
      // Due already. Nothing to move on the row, but its wake-ups are made due again: a wake
      // whose spine hint update failed is completed by calling it once more.
      await publishWake(executionId, current, store, tenantPlaced);
      return skip(FlowWakeSkipReason.AlreadyDue, current.status);
    }

    logger?.info('flow wake made a timed wait due now', {
      executionId,
      flowName: row.flowName,
      step: row.currentStep,
      waitKind: row.waitKind,
      scheduledFor: scheduledFor.toISOString(),
      tenantId: auth.tenantId,
      actor: auth.userId,
    });
    try {
      await publishWake(executionId, row, store, tenantPlaced, durable);
    } finally {
      if (audit) {
        await audit.record(`flow.woken.${row.flowName}`, {
          executionId,
          flowName: row.flowName,
          actor: auth.userId,
          tenantId: auth.tenantId,
          step: row.currentStep,
          waitKind: row.waitKind,
          scheduledFor: scheduledFor.toISOString(),
          outcome: 'success',
        });
      }
    }
    return { executionId, woken: true, status: FlowStatus.Waiting };
  }

  /**
   * After a wake moved (or found) an execution's wake time at now: make every wake-up for it
   * due. A tenant-placed execution is claimed only through its spine hint, so the hint of the
   * plane's current revision moves to now (a failure here is thrown: the row is due, the hint
   * is not, and calling wake again completes it). The Redis delayed entry is rescheduled at now
   * and a flow-step wake is published; both are hints, recovered by database polling.
   */
  async function publishWake(
    executionId: string,
    row: FlowWaitRow,
    store: PostgresJsDatabase,
    tenantPlaced: boolean,
    durable?: { revision: number; tenantRef: string },
  ): Promise<void> {
    if (tenantPlaced && spineDispatch) {
      const target = durable ?? (await advanceExecutionWakeOnDb(store, executionId, durableSchema));
      if (target) {
        await advanceSpineDispatchNotBefore(spineDispatch.db, {
          executionId,
          tenantRouteId: target.tenantRef,
          expectedRevision: target.revision,
        });
      }
    }
    const correlationId = row.correlationId ?? executionId;
    if (onFlowDelayedSchedule) {
      try {
        await onFlowDelayedSchedule(executionId, new Date(), correlationId);
      } catch {
        logger?.error('Wake publication failed; database reconciliation will recover', {
          executionId,
        });
      }
    }
    await maybeEnqueueFlowStep(executionId, correlationId);
  }

  /**
   * Returns execution IDs that should be processed now.
   */
  async function listRunnable(limit = 50): Promise<string[]> {
    const now = new Date();
    const rows = await db
      .select({ id: flowExecutionsTable.id })
      .from(flowExecutionsTable)
      .where(
        or(
          inArray(flowExecutionsTable.status, [FlowStatus.Created, FlowStatus.Running]),
          and(
            eq(flowExecutionsTable.status, FlowStatus.Waiting),
            isNull(flowExecutionsTable.waitingForEvent),
            lte(flowExecutionsTable.wakeAt, now),
          ),
        ),
      )
      .limit(limit);

    return rows.map((row) => row.id);
  }

  /**
   * Cancel a running or waiting flow. The cancellation is committed first (fenced on a
   * non-terminal status, so it never overwrites a run that just finished), then the
   * in-flight step is aborted and completed steps with `compensate` run their compensation
   * capability (recovery CompensationState v1).
   */
  async function cancel(
    executionId: string,
    opts?: { actor?: string; skipCompensation?: boolean },
  ): Promise<void> {
    return withLocatedStore(executionId, (store) => cancelOn(store, executionId, opts));
  }

  async function cancelOn(
    store: PostgresJsDatabase,
    executionId: string,
    opts?: { actor?: string; skipCompensation?: boolean },
  ): Promise<void> {
    const row = await loadRow(store, executionId);
    if (!row) throw new Error(`Flow execution "${executionId}" not found`);

    if (isTerminal(row.status as FlowStatus)) {
      throw new Error(
        `Cannot cancel flow "${executionId}" — already in terminal state "${row.status}"`,
      );
    }

    // Resolve the definition before any write, so a missing pin fails the cancel cleanly.
    let flow: FlowDefinition | undefined;
    if (!opts?.skipCompensation) {
      restorePinFromRow(row);
      flow = resolveExecutionFlow(executionId, row.flowName);
    }

    assertTransition(row.status as FlowStatus, FlowStatus.Cancelled);
    const cancelled = await store
      .update(flowExecutionsTable)
      .set({
        status: FlowStatus.Cancelled,
        completedAt: new Date(),
        updatedAt: new Date(),
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
      })
      .where(
        and(
          eq(flowExecutionsTable.id, executionId),
          inArray(flowExecutionsTable.status, [
            FlowStatus.Created,
            FlowStatus.Running,
            FlowStatus.Waiting,
          ]),
        ),
      );
    if (getRowsAffected(cancelled) === 0)
      throw new FlowCancelledError(executionId, { reason: 'already_terminal' });
    dropLocalClaim(executionId);

    // Synchronously abort the step's AbortController if it is running in THIS
    // engine instance. In another process the step's own check notices within
    // `flowCancelCheckIntervalMs`; either way the step can no longer commit.
    const activeAc = activeStepAborts.get(executionId);
    if (activeAc && !activeAc.signal.aborted) {
      activeAc.abort(new FlowCancelledError(executionId));
    }

    let compensated = false;
    if (flow) {
      // Compensate what had committed when the cancellation took effect.
      const current = (await loadRow(store, executionId)) ?? row;
      const history = Array.isArray(current.stepHistory)
        ? ([...current.stepHistory] as StepHistoryEntry[])
        : [];
      const recorded = history.length;
      await runCompensations(executionId, current, flow, history);
      if (history.length > recorded) {
        await store
          .update(flowExecutionsTable)
          .set({ stepHistory: capStepHistory(history, stepHistoryLimit), updatedAt: new Date() })
          .where(
            and(
              eq(flowExecutionsTable.id, executionId),
              eq(flowExecutionsTable.status, FlowStatus.Cancelled),
            ),
          );
      }
      compensated = history.some((entry) => entry.step.startsWith('compensate:'));
    }
    await closeSpineState(executionId, 'cancelled');

    if (audit) {
      await audit.record(`flow.cancelled.${row.flowName}`, {
        executionId,
        flowName: row.flowName,
        actor: opts?.actor ?? row.actor,
        compensated,
      });
    }
  }

  async function terminate(executionId: string, opts?: { actor?: string }): Promise<void> {
    return cancel(executionId, { actor: opts?.actor, skipCompensation: true });
  }

  async function runCompensations(
    executionId: string,
    row: FlowExecutionRow,
    flow: FlowDefinition,
    history: StepHistoryEntry[],
  ): Promise<void> {
    const completed = new Set(
      history.filter((entry) => entry.status === StepStatus.Completed).map((entry) => entry.step),
    );
    const compensable = [...flow.steps]
      .reverse()
      .filter((step): step is CapabilityStep & { compensate: string } => {
        return (
          step.type === FlowStepType.Capability &&
          typeof step.compensate === 'string' &&
          step.compensate.length > 0 &&
          completed.has(step.name)
        );
      });
    if (compensable.length === 0) return;

    // Compensations run as the verified initiating identity, never as the
    // worker. A missing or invalid snapshot is recorded and left for operator
    // review, matching the step path above.
    const flowAuth = resolveFlowStepAuth(row);
    if (!flowAuth) {
      const at = new Date();
      history.push(
        buildHistoryEntry(
          'compensate',
          {
            status: StepStatus.Failed,
            error:
              'Missing or invalid flow auth snapshot; compensations require a verified caller context',
          },
          at,
          at,
        ),
      );
      if (audit) {
        await audit.record('flow.compensation_skipped', {
          executionId,
          flowName: row.flowName,
          reason: 'invalid-auth-snapshot',
          steps: compensable.map((step) => step.name),
        });
      }
      return;
    }
    const ctx = {
      auth: flowAuth,
      data: config.createDataService ? config.createDataService(flowAuth) : {},
      events: createEventService
        ? createEventService(flowAuth)
        : { emit: async () => undefined, emitMany: async () => undefined },
      flows: {
        start: async () => ({
          id: executionId,
          flowName: row.flowName,
          status: FlowStatus.Cancelled,
        }),
        resume: async () => undefined,
        cancel: async () => undefined,
        status: async () => ({ id: executionId, flowName: row.flowName, status: row.status }),
        // Bound to the flow's identity, as in a step: wakes only executions of its tenant.
        wake: (otherExecutionId: string) => wakeTimedWait(otherExecutionId, flowAuth),
      },
      ai: {},
      audit: audit ?? { record: async () => undefined },
      errors: {},
      logger: logger ?? { debug() {}, info() {}, warn() {}, error() {} },
      time: { now: () => new Date() },
      config: {},
      security: {},
      translations: { locale: 'en', t: (key: string) => key },
      state: row.state,
      flowId: executionId,
    } as unknown as ExecutionContext;

    for (const step of compensable) {
      const startedAt = new Date();
      const result = await stepDeps.executeCapability(step.compensate, ctx, row.input);
      const completedAt = new Date();
      history.push(
        buildHistoryEntry(
          `compensate:${step.name}`,
          {
            status: result.success ? StepStatus.Completed : StepStatus.Failed,
            error: result.success
              ? undefined
              : typeof result.error === 'object' && result.error !== null
                ? JSON.stringify(result.error)
                : String(result.error),
          },
          startedAt,
          completedAt,
        ),
      );
      if (audit) {
        await audit.record(`flow.compensated.${step.name}`, {
          executionId,
          flowName: row.flowName,
          sourceStep: step.name,
          compensation: step.compensate,
          outcome: result.success ? 'succeeded' : 'failed',
        });
      }
    }
  }

  /**
   * Get the current status of a flow execution.
   */
  async function status(executionId: string): Promise<FlowExecution> {
    const row = await withLocatedStore(executionId, (store) => loadRow(store, executionId));
    if (!row) throw new Error(`Flow execution "${executionId}" not found`);

    return { id: row.id, flowName: row.flowName, status: row.status };
  }

  /**
   * Read the stored actor and tenant of an execution (undefined when the id
   * is unknown). Used by the caller-facing flow service for access checks.
   */
  async function getExecutionOwner(executionId: string): Promise<FlowExecutionOwner | undefined> {
    // The same plane resume/cancel/status act on, so a tenant-plane execution is checked too.
    const rows = await withLocatedStore(executionId, (store) =>
      store
        .select({
          actor: flowExecutionsTable.actor,
          tenantId: flowExecutionsTable.tenantId,
          flowName: flowExecutionsTable.flowName,
        })
        .from(flowExecutionsTable)
        .where(eq(flowExecutionsTable.id, executionId))
        .limit(1),
    );
    const row = rows[0] as FlowExecutionOwner | undefined;
    return row
      ? { actor: row.actor, tenantId: row.tenantId ?? null, flowName: row.flowName }
      : undefined;
  }

  // ── Internal helpers ──

  async function handleStepFailure(
    executionId: string,
    row: FlowExecutionRow,
    flow: FlowDefinition,
    history: Pick<FlowExecutionUpdate, 'stepHistory'>,
    error?: string,
    permanent = false,
    originalError?: unknown,
    details?: ErrorExecutionDetails,
  ): Promise<FlowExecution> {
    const retryCount = (row.retryCount ?? 0) + 1;
    const { attempts, ...policy } = flow.retry ?? {};
    const resolved = resolveRetryPolicy(policy, {
      maxAttempts: (attempts ?? 0) + 1,
      backoff: 'exponential',
      baseDelayMs: 1000,
      maxDelayMs: 60000,
    });

    if (!permanent && retryCount < resolved.maxAttempts) {
      const wakeAt = new Date(
        (await databaseTime(storeFor(executionId))).getTime() + retryDelay(resolved, retryCount),
      );
      await guardedUpdate(executionId, {
        ...history,
        retryCount,
        lastError: error ?? null,
        status: FlowStatus.Waiting,
        waitKind: 'retry',
        waitingForEvent: null,
        wakeAt,
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: null,
      });
      if (spineDispatch && row.currentStep) {
        scheduledRetries.set(executionId, {
          token: claimScope.getStore()?.token,
          stepId: row.currentStep,
          notBefore: wakeAt.toISOString(),
        });
      }
      try {
        await onFlowDelayedSchedule?.(executionId, wakeAt, row.correlationId ?? executionId);
      } catch {
        logger?.error('Retry wake publication failed; database reconciliation will recover', {
          executionId,
        });
      }
      return { id: executionId, flowName: row.flowName, status: FlowStatus.Waiting };
    }

    // Persist the final failed attempt and terminal disposition in one atomic UPDATE.
    await failFlow(executionId, row.flowName, error, row, originalError, details, {
      ...history,
      retryCount,
    });
    return { id: executionId, flowName: row.flowName, status: FlowStatus.Failed };
  }

  async function completeFlow(
    executionId: string,
    flowName: string,
    extraUpdates?: FlowExecutionUpdate,
  ): Promise<void> {
    await guardedUpdate(executionId, {
      ...extraUpdates,
      status: FlowStatus.Completed,
      currentStep: null,
      completedAt: new Date(),
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    if (audit) {
      await audit.record(`flow.completed.${flowName}`, { executionId, flowName });
    }
  }

  async function failFlow(
    executionId: string,
    flowName: string,
    error?: string,
    row?: FlowExecutionRow,
    originalError?: unknown,
    details?: ErrorExecutionDetails,
    extraUpdates?: FlowExecutionUpdate,
  ): Promise<void> {
    await guardedUpdate(executionId, {
      ...extraUpdates,
      status: FlowStatus.Failed,
      lastError: error ?? 'Unknown error',
      completedAt: new Date(),
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    if (audit) {
      await audit.record(`flow.failed.${flowName}`, {
        executionId,
        flowName,
        error,
      });
    }
    try {
      // The dead-letter snapshot lives beside the execution, on its plane.
      await deadLetterFlow(storeFor(executionId), executionId);
    } catch {
      logger?.error('Flow dead-letter persistence pending recovery', { executionId });
    }
    if (onFlowError) {
      try {
        await onFlowError(
          exposeOriginalError(
            {
              executionId,
              flowName,
              step: row?.currentStep ?? null,
              error: error ?? 'Unknown error',
              tenantId: row?.tenantId,
              actor: row?.actor,
              db: storeFor(executionId),
            },
            originalError,
            {
              ...details,
              correlationId: row?.correlationId ?? details?.correlationId,
              flowId: executionId,
              step: row?.currentStep ?? details?.step,
              flowDefinitionVersion: row?.definitionVersion ?? undefined,
              flowDefinitionDigest: row?.definitionDigest ?? undefined,
            },
          ),
        );
      } catch {
        // Swallow — error logging must never break flow processing
      }
    }
  }

  /** Unguarded write; only the definition-strategy recovery path uses it. */
  async function updateExecution(id: string, updates: FlowExecutionUpdate): Promise<void> {
    await storeFor(id)
      .update(flowExecutionsTable)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(flowExecutionsTable.id, id));
  }

  /**
   * Finalize an execution as `failed` when the runner's `runNext` rejected with an
   * unhandled error, so a broken row is not re-claimed and retried on every poll.
   *
   * Only the claim that ran the step may finalize it: the write is fenced by the runner's
   * token (`leaseToken`). After lease loss or cancellation — or without a token — another
   * worker (or the operator) owns the row, so the runner only forgets its local claim and
   * hint and never acknowledges a hint another worker may hold. Returns whether the row was
   * finalized.
   */
  async function markFailedFromRunner(
    executionId: string,
    error: unknown,
    leaseToken?: string,
  ): Promise<boolean> {
    return whileInUse(executionId, () => markFailedFromRunnerInUse(executionId, error, leaseToken));
  }

  async function markFailedFromRunnerInUse(
    executionId: string,
    error: unknown,
    leaseToken?: string,
  ): Promise<boolean> {
    if (
      error instanceof LeaseLostError ||
      error instanceof FlowCancelledError ||
      // runNext already released the execution for a worker that has its definition.
      error instanceof FlowDefinitionUnavailableError ||
      !leaseToken ||
      isAbandoned(leaseToken)
    ) {
      forgetClaim(executionId, leaseToken);
      return false;
    }
    const { hint, tenantDb } = heldPlace(executionId, leaseToken);
    const finalized = await claimScope.run({ id: executionId, token: leaseToken }, async () => {
      try {
        const row = await loadRow(storeFor(executionId), executionId);
        if (!row) {
          forgetClaim(executionId, leaseToken);
          return false;
        }
        await failFlow(
          executionId,
          row.flowName,
          error instanceof Error ? error.message : 'Runner failed',
          row,
          error,
        );
        return true;
      } catch (failure) {
        if (failure instanceof LeaseLostError) {
          forgetClaim(executionId, leaseToken);
          return false;
        }
        throw failure;
      }
    });
    if (!finalized) return false;
    if (scheduledRetries.get(executionId)?.token === leaseToken) {
      scheduledRetries.delete(executionId);
    }
    await closeSpineState(executionId, 'failed');
    // The run never reached its sync: the hint this worker holds is dropped here.
    if (hint && tenantDb) {
      await dropSpineHint(tenantDb, hint.dispatchId);
      forgetHint(executionId, hint);
    }
    if (audit) {
      await audit.record('flow.runner.finalized', {
        executionId,
        workerId,
        error: error instanceof Error ? error.message : 'Runner failed',
      });
    }
    evictExecutionMetadata(executionId);
    return true;
  }

  /**
   * Give up a claim this engine holds without finishing or failing the execution: the row
   * stays `running` with its lease expired now (claimable by any worker's next poll) and the
   * spine hint this engine holds for it, if any, is ready again. A worker that stops between
   * steps uses this so the execution continues elsewhere at once instead of after the lease
   * runs out. Fenced by the claim token; a claim already lost is only forgotten. Returns
   * whether the row was released.
   */
  async function releaseClaim(executionId: string, leaseToken?: string): Promise<boolean> {
    const token = leaseToken ?? claims.get(executionId);
    if (!token) {
      forgetClaim(executionId);
      return false;
    }
    const result = await storeFor(executionId)
      .update(flowExecutionsTable)
      .set({
        leaseOwner: null,
        leaseToken: null,
        leaseExpiresAt: sql`now()`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(flowExecutionsTable.id, executionId),
          eq(flowExecutionsTable.leaseOwner, workerId),
          eq(flowExecutionsTable.leaseToken, token),
          eq(flowExecutionsTable.status, FlowStatus.Running),
        ),
      );
    const hint = claims.get(executionId) === token ? claimedHints.get(executionId) : undefined;
    if (spineDispatch && hint) {
      await releaseSpineDispatch(spineDispatch.db, { dispatchId: hint.dispatchId, workerId });
    }
    forgetClaim(executionId, token);
    return getRowsAffected(result) > 0;
  }

  /** The hint and plane a claim of this engine holds, read while it still holds them. */
  function heldPlace(executionId: string, token: string): HeldPlace {
    return claims.get(executionId) === token
      ? { hint: claimedHints.get(executionId), tenantDb: executionStores.get(executionId) }
      : {};
  }

  /** Forgets a hint once it is dealt with, unless a later claim has put its own there. */
  function forgetHint(executionId: string, hint: OpaqueDispatchRecord): void {
    if (claimedHints.get(executionId) === hint) claimedHints.delete(executionId);
  }

  /** Drops this engine's local claim state for an execution it no longer owns. */
  function forgetClaim(executionId: string, leaseToken?: string): void {
    dropCachedClaim(executionId, leaseToken);
    if (leaseToken && claims.get(executionId) !== leaseToken) return;
    claims.delete(executionId);
    claimedHints.delete(executionId);
    scheduledRetries.delete(executionId);
  }

  /**
   * Update execution under the current claim. The write is fenced by owner, claim token,
   * `status = 'running'` and an unexpired lease; when it matches nothing the claim is lost
   * and `LeaseLostError` is thrown. A transition into a wait keeps the claim token on the row
   * as the wait's generation (resumes are fenced by it).
   */
  async function guardedUpdate(id: string, updates: FlowExecutionUpdate): Promise<boolean> {
    const claim = claimScope.getStore();
    if (!claim || claim.id !== id)
      throw new LeaseLostError('Missing flow claim', { executionId: id });
    if (isAbandoned(claim.token)) {
      // Fenced at shutdown: never commit, and keep the lease for expiry-based redelivery.
      forgetClaim(id, claim.token);
      throw new FlowStepAbandonedError(id, { workerId });
    }
    const result = await storeFor(id)
      .update(flowExecutionsTable)
      .set({
        ...updates,
        ...(updates.status === FlowStatus.Waiting ? { leaseToken: claim.token } : {}),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(flowExecutionsTable.id, id),
          eq(flowExecutionsTable.leaseOwner, workerId),
          eq(flowExecutionsTable.leaseToken, claim.token),
          eq(flowExecutionsTable.status, FlowStatus.Running),
          sql`${flowExecutionsTable.leaseExpiresAt} > now()`,
        ),
      );
    if (getRowsAffected(result) === 0) {
      forgetClaim(id, claim.token);
      throw new LeaseLostError('Flow ownership lost while committing', {
        executionId: id,
        workerId,
      });
    }
    if (spineDispatch && updates.currentStep !== undefined) {
      setBounded(lastWrittenStep, id, { step: updates.currentStep, token: claim.token });
    }
    if (updates.leaseToken === null) dropLocalClaim(id, claim.token);
    return true;
  }

  /** Acknowledges a hint on the spine and closes the outbox row behind it on the plane. */
  async function dropSpineHint(tenantDb: PostgresJsDatabase, dispatchId: string): Promise<boolean> {
    if (!spineDispatch) return false;
    const acknowledged = await ackSpineDispatch(spineDispatch.db, dispatchId, workerId);
    if (!acknowledged) return false;
    try {
      await markOutboxAckedBySpineRow(
        tenantDb,
        dispatchId,
        new Date().toISOString(),
        durableSchema,
      );
    } catch (error) {
      logger?.warn('acknowledged spine hint left its outbox row open', {
        dispatchId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  /**
   * A terminal transition taken outside the run loop — an operator cancel, the runner
   * finalising a run that threw — leaves the tenant's durable state open and, possibly, a
   * hint on the spine. Close the state so the next claim drops the hint. Rows on the engine's
   * own database (classic placement, control-plane flows) carry no durable state.
   */
  async function closeSpineState(
    executionId: string,
    status: 'cancelled' | 'failed',
  ): Promise<void> {
    if (!spineDispatch) return;
    const spineDb = spineDispatch.db;
    await withLocatedStore(executionId, async (store) => {
      if (store === spineDb) return;
      try {
        await store.transaction(async (tx) => {
          // The flow row first, as an operator's retry takes them: once that retry has reset
          // the row, the durable state is the retry's, and stays open.
          const [row] = await tx
            .select({ status: flowExecutionsTable.status })
            .from(flowExecutionsTable)
            .where(eq(flowExecutionsTable.id, executionId))
            .for('update');
          if (row && row.status !== status) return;
          await markExecutionStateTerminal(
            tx as unknown as PostgresJsDatabase,
            { executionId, status, nowIso: new Date().toISOString() },
            durableSchema,
          );
        });
      } catch (error) {
        logger?.warn('could not close the durable state of a finished execution', {
          executionId,
          status,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  /**
   * A wake (`ctx.flows.wake`) that lands between a run's wait and the retry schedule this run
   * then persists and publishes moves the row's wake time but finds no durable wait or hint of
   * the new revision to move yet, and the hint is then published with the original time. Read
   * the row after publishing: when it is still the wait this run wrote (its claim token is the
   * wait's generation) and its wake time is earlier than the one scheduled, make the durable
   * wait and hint of the revision this run scheduled due as the wake did. A later wait — the
   * execution woke, ran again and entered another one meanwhile — has another token and
   * revision, and is that run's to carry.
   */
  async function carryEarlierWake(
    tenantDb: PostgresJsDatabase,
    executionId: string,
    wait: { token: string; revision: number; scheduledFor: string },
  ): Promise<void> {
    if (!spineDispatch) return;
    const current = await loadWaitRow(tenantDb, executionId);
    if (
      !current ||
      current.status !== FlowStatus.Waiting ||
      current.waitingForEvent !== null ||
      current.leaseToken !== wait.token ||
      !current.wakeAt ||
      current.wakeAt.getTime() >= Date.parse(wait.scheduledFor)
    ) {
      return;
    }
    const target = await advanceExecutionWakeOnDb(tenantDb, executionId, durableSchema, {
      expectedRevision: wait.revision,
    });
    if (!target) return;
    await advanceSpineDispatchNotBefore(spineDispatch.db, {
      executionId,
      tenantRouteId: target.tenantRef,
      expectedRevision: target.revision,
    });
  }

  /** `claimToken`: the claim this run held, which a wait it entered carries as its generation. */
  async function syncSpineAfterRun(
    executionId: string,
    result: FlowExecution,
    claimToken: string,
    { hint, tenantDb }: HeldPlace,
  ): Promise<void> {
    if (!spineDispatch) return;
    if (!hint || !tenantDb) return;
    const nowIso = new Date().toISOString();
    const retry = scheduledRetries.get(executionId);
    if (retry?.token === claimToken) {
      try {
        const scheduled = await persistRetryScheduleOnDb(
          tenantDb,
          {
            executionId,
            expectedRevision: hint.expectedRevision,
            tenantEpoch: hint.tenantEpoch,
            stepId: retry.stepId,
            notBefore: retry.notBefore,
          },
          nowIso,
          durableSchema,
        );
        await dropSpineHint(tenantDb, hint.dispatchId);
        forgetHint(executionId, hint);
        if (scheduled.kind !== 'committed' || !scheduled.outbox) return;
        await publishOutboxToSpine(
          tenantDb,
          spineDispatch.db,
          scheduled.outbox,
          `disp:${executionId}:${scheduled.execution.revision}`,
          nowIso,
          durableSchema,
          { deliveryState: SpineDeliveryState.RetryScheduled },
        );
        try {
          await carryEarlierWake(tenantDb, executionId, {
            token: claimToken,
            revision: scheduled.execution.revision,
            scheduledFor: retry.notBefore,
          });
        } catch (error) {
          logger?.warn('could not carry a wake over to the hint just published', {
            executionId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      } finally {
        if (scheduledRetries.get(executionId) === retry) scheduledRetries.delete(executionId);
      }
    }
    let nextStepValue: string | null | undefined;
    const written = lastWrittenStep.get(executionId);
    if (written?.token === claimToken) {
      nextStepValue = written.step;
      lastWrittenStep.delete(executionId);
    } else {
      const flowRow = (
        await tenantDb
          .select({ currentStep: flowExecutionsTable.currentStep })
          .from(flowExecutionsTable)
          .where(eq(flowExecutionsTable.id, executionId))
          .limit(1)
      )[0];
      nextStepValue = flowRow?.currentStep;
    }
    const nextStepId = nextStepValue ?? hint.stepId;
    const terminal =
      result.status === FlowStatus.Completed ||
      result.status === FlowStatus.Failed ||
      result.status === FlowStatus.Cancelled;
    const advance = (store: PostgresJsDatabase) =>
      casAdvanceExecutionWithState(
        store,
        {
          executionId,
          expectedRevision: hint.expectedRevision,
          nextStatus: terminal
            ? result.status === FlowStatus.Completed
              ? 'succeeded'
              : result.status === FlowStatus.Cancelled
                ? 'cancelled'
                : 'failed'
            : 'running',
          nextStepId,
          terminal,
          nowIso,
          sideEffectKey: `${executionId}:${hint.stepId}:${hint.expectedRevision}`,
          sideEffectLabel: `${executionId}:${hint.stepId}`,
        },
        durableSchema,
      );
    let outbox: DispatchOutboxRow | undefined;
    if (terminal || !nextStepValue) {
      await advance(tenantDb);
    } else {
      // Together: a worker that died between them would leave a revision no hint names, and
      // the outbox pump nothing to publish, so no worker would claim the execution again.
      outbox = await tenantDb.transaction(async (txn) => {
        const tx = txn as unknown as PostgresJsDatabase;
        const cas = await advance(tx);
        if (cas.status !== 'ok') return undefined;
        return insertDispatchOutbox(tx, cas.execution, nextStepValue, nowIso, durableSchema);
      });
    }
    await dropSpineHint(tenantDb, hint.dispatchId);
    forgetHint(executionId, hint);
    if (!outbox) return;
    // The worker that ran this step drains the next one without claiming again, so the hint
    // for it is born under this worker's lease; a worker that dies mid-drain lets it lapse
    // and another claims it. Keeping the hint lets the next sync advance the durable state.
    const next = await publishOutboxToSpine(
      tenantDb,
      spineDispatch.db,
      outbox,
      `disp:${executionId}:${outbox.expectedRevision}`,
      nowIso,
      durableSchema,
      { workerId, leaseExpiresAt: new Date(Date.now() + leaseDurationMs).toISOString() },
    );
    claimedHints.set(executionId, next);
  }

  async function applyDefinitionStrategy(
    executionId: string,
    strategy: string,
  ): Promise<{ strategy: DefinitionInFlightStrategyName; applied: true }> {
    assertSupportedDefinitionStrategy(strategy);

    return withLocatedStore(executionId, async (store) => {
      const row = await loadRow(store, executionId);
      if (!row) throw new Error(`Flow execution "${executionId}" not found`);

      if (strategy === DefinitionInFlightStrategy.CompleteOnOriginal) {
        restorePinFromRow(row);
        return { strategy, applied: true as const };
      }

      if (!isTerminal(row.status as FlowStatus)) {
        await cancel(executionId);
      }
      await updateExecution(executionId, { lastError: DefinitionInFlightStrategy.StopAndRecover });
      return { strategy: DefinitionInFlightStrategy.StopAndRecover, applied: true as const };
    });
  }

  return {
    start,
    createExecution,
    announceExecution,
    wake: maybeEnqueueFlowStep,
    runNext,
    resume,
    resumeWaitingByEvent,
    wakeTimedWait,
    listRunnable,
    claimNext,
    claimExecution,
    acquireExecutionPlane,
    abandonActiveSteps,
    pauseClaims,
    releaseUnstartedClaim,
    releaseUnstartedClaims,
    resumeClaims,
    get activeClaimCount() {
      return claims.size;
    },
    /** True while shutting down ({@link pauseClaims} / {@link abandonActiveSteps}). */
    get claimsPaused() {
      return claimsPaused;
    },
    cancel,
    terminate,
    status,
    markFailedFromRunner,
    releaseClaim,
    applyDefinitionStrategy,
    getExecutionOwner,
    warnOnce,
    get enforceExecutionOwnership() {
      return enforceExecutionOwnership;
    },
    authorizeFlowAccess: config.authorizeFlowAccess,
    get workerId() {
      return workerId;
    },
    /**
     * True when tenant-authenticated executions are placed on the tenant's plane (spine
     * dispatch): their acceptance and hint let this engine claim them there. Without spine
     * dispatch every execution lives on, and is claimed from, `db`.
     */
    get placesTenantExecutions() {
      return Boolean(spineDispatch);
    },
  };
}

/**
 * Wrap an AIService so that every method defaults `signal` to the flow step's
 * AbortSignal when the caller doesn't pass one explicitly. `streamGenerate`
 * is a sync function returning an AsyncIterable and is wrapped accordingly.
 */
function wrapAiWithDefaultSignal(ai: AIService, defaultSignal: AbortSignal): AIService {
  const withSignal = <T extends { signal?: AbortSignal }>(params: T): T => ({
    ...params,
    signal: params.signal ?? defaultSignal,
  });

  return {
    features: ai.features,
    decide: (params) => ai.decide(withSignal(params)),
    recordProviderCost: (entry, costContext) => ai.recordProviderCost(entry, costContext),
    checkProviderCostBudget: (config) => ai.checkProviderCostBudget(config),
    generate: (params) => ai.generate(withSignal(params)),
    generateWithUsage: ((config: Parameters<AIService['generateWithUsage']>[0]) =>
      ai.generateWithUsage(withSignal(config))) as AIService['generateWithUsage'],
    streamGenerate: (params) => ai.streamGenerate(withSignal(params)),
    extract: (params) => ai.extract(withSignal(params)),
    classify: (params) => ai.classify(withSignal(params)),
    retrieve: (params) => ai.retrieve(withSignal(params)),
  };
}

const EXECUTION_ID_GUID_SCHEMA = z.string().guid();

const stateKeyCache = new WeakMap<object, ReadonlySet<string> | null>();

/**
 * Returns the declared property names when `stateSchema` is a closed/strip `z.object(...)`
 * schema (not `.passthrough()` or `.catchall(...)`), so step outputs do not persist
 * undeclared payload keys into `flow_executions.state`.
 */
function allowedStateKeys(stateSchema: unknown): ReadonlySet<string> | undefined {
  if (!stateSchema || typeof stateSchema !== 'object') return undefined;
  const cached = stateKeyCache.get(stateSchema);
  if (cached !== undefined) return cached ?? undefined;

  let keys: ReadonlySet<string> | null = null;
  const candidate = stateSchema as {
    shape?: Record<string, unknown>;
    _zod?: { def?: { type?: string; catchall?: { _zod?: { def?: { type?: string } } } } };
    _def?: { typeName?: string; unknownKeys?: string };
  };

  if (candidate._zod?.def?.type === 'object' && candidate.shape) {
    const catchallType = candidate._zod.def.catchall?._zod?.def?.type;
    if (catchallType === undefined || catchallType === 'never') {
      keys = new Set(Object.keys(candidate.shape));
    }
  } else if (
    candidate._def?.typeName === 'ZodObject' &&
    candidate.shape &&
    candidate._def.unknownKeys !== 'passthrough'
  ) {
    keys = new Set(Object.keys(candidate.shape));
  }

  stateKeyCache.set(stateSchema, keys);
  return keys ?? undefined;
}

/**
 * `currentState` with `stepData` merged onto it, or `currentState` itself when that changes
 * nothing. Compares only the keys present in `stepData` instead of deep-comparing all unchanged
 * keys in `currentState` (avoids O(K^2) diffing across K-step flows). When `allowedKeys` is
 * provided from the flow's `state` schema, undeclared keys from `stepData` are omitted.
 */
function mergeExecutionState(
  currentState: unknown,
  stepData: unknown,
  allowedKeys?: ReadonlySet<string>,
): unknown {
  if (stepData === undefined) return currentState;

  if (stepData && typeof stepData === 'object' && !Array.isArray(stepData)) {
    const patch = stepData as Record<string, unknown>;
    if (currentState && typeof currentState === 'object' && !Array.isArray(currentState)) {
      const cur = currentState as Record<string, unknown>;
      let next: Record<string, unknown> | undefined;
      for (const key in patch) {
        if (!Object.hasOwn(patch, key)) continue;
        if (allowedKeys && !allowedKeys.has(key)) continue;
        if (!Object.hasOwn(cur, key) || !isDeepStrictEqual(cur[key], patch[key])) {
          next ??= { ...cur };
          next[key] = patch[key];
        }
      }
      return next ?? currentState;
    }

    if (allowedKeys) {
      const filtered: Record<string, unknown> = {};
      let hasAny = false;
      for (const key in patch) {
        if (!Object.hasOwn(patch, key)) continue;
        if (!allowedKeys.has(key)) continue;
        filtered[key] = patch[key];
        hasAny = true;
      }
      return hasAny ? filtered : currentState;
    }
  }

  return isDeepStrictEqual(stepData, currentState) ? currentState : stepData;
}

/**
 * The newest `limit` history entries, plus — from the entries before them — the newest
 * `completed` entry of every step not completed among them, in their original order. The set
 * of completed steps (what cancellation compensates) is the full history's.
 */
export function capStepHistory(history: StepHistoryEntry[], limit: number): StepHistoryEntry[] {
  if (limit <= 0 || history.length <= limit) return history;
  const tailStart = history.length - limit;
  const completedInTail = new Set(
    history
      .slice(tailStart)
      .filter((entry) => entry.status === StepStatus.Completed)
      .map((entry) => entry.step),
  );
  const kept = new Set<number>();
  for (let index = tailStart - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (!entry || entry.status !== StepStatus.Completed || completedInTail.has(entry.step)) {
      continue;
    }
    completedInTail.add(entry.step);
    kept.add(index);
  }
  return history.filter((_entry, index) => index >= tailStart || kept.has(index));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Detect a Drizzle PostgreSQL database instance (as opposed to lightweight unit-test
 * mock DBs that inspect plain JS arrays/objects passed into `.set(...)`).
 */
function supportsSqlJsonbOps(db: unknown): boolean {
  if (!db || typeof db !== 'object') return false;
  if (is(db, PgDatabase)) return true;
  const candidate = db as { dialect?: unknown; session?: unknown };
  return candidate.dialect !== undefined && candidate.session !== undefined;
}

/** `value` as JSON text; `null` when it has none (`undefined`) or cannot be written (a BigInt). */
function jsonSnapshot(value: unknown): string | null {
  try {
    return JSON.stringify(value) ?? null;
  } catch {
    return null;
  }
}

function fromJson(snapshot: string | null): unknown {
  return snapshot === null ? null : JSON.parse(snapshot);
}

interface StateWrite {
  /** The `state` part of the step's update; empty when the step changed nothing. */
  update: Pick<FlowExecutionUpdate, 'state'>;
  /** The state as the row then stores it, which is what the next step reads. */
  stored: () => unknown;
}

/**
 * How a step's state is stored: not at all when it is unchanged, the changed keys alone (jsonb
 * `||`) when both states are objects, else in full. `before` is the JSON of `current` from before
 * the step ran: a step that changed `ctx.state` in place gets the full write, since neither its
 * output nor the changed keys show what it did.
 */
function buildStateWrite(
  current: unknown,
  next: unknown,
  before: string | null,
  useSqlJsonb: boolean,
): StateWrite {
  const mutated = jsonSnapshot(current) !== before;
  if (!mutated && next === current) return { update: {}, stored: () => fromJson(before) };
  if (!mutated && useSqlJsonb && isPlainObject(current) && isPlainObject(next)) {
    const changed = Object.entries(next).filter(
      ([key, value]) => !Object.hasOwn(current, key) || current[key] !== value,
    );
    const patchJson = JSON.stringify(Object.fromEntries(changed));
    const patch = JSON.parse(patchJson) as Record<string, unknown>;
    // A key without a JSON value (`undefined`) is removed by a full write, which `||` cannot do.
    if (Object.keys(patch).length === changed.length) {
      return {
        update: {
          state: sql`(CASE WHEN jsonb_typeof(${flowExecutionsTable.state}) = 'object' THEN ${flowExecutionsTable.state} ELSE '{}'::jsonb END) || ${patchJson}::jsonb`,
        },
        stored: () => ({ ...(fromJson(before) as Record<string, unknown>), ...patch }),
      };
    }
  }
  return { update: { state: next }, stored: () => fromJson(jsonSnapshot(next)) };
}

/**
 * Give each step its own copy of trigger input so nested mutations to `input`
 * inside one step never leak into later cached steps (matching per-step DB reads).
 */
function cloneStepInput(value: unknown): unknown {
  return value === null || typeof value !== 'object' ? value : structuredClone(value);
}

function toNullableDate(value: unknown): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

/**
 * The row a raw `claimNext` / `claimExecution` statement returned (snake_case columns beside a few
 * camelCase aliases) as a `FlowExecutionRow` to run the first step from. `null` when a column is
 * missing or not as the driver decodes it, so the engine loads the row instead.
 * Its JSON values are copies: the claimed row goes to the caller, who may change it.
 */
function toCacheableFlowExecutionRow(raw: unknown): FlowExecutionRow | null {
  if (!isPlainObject(raw)) return null;
  const read = (camel: string, snake: string): unknown => (camel in raw ? raw[camel] : raw[snake]);
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  const { id, status, actor, input, state } = raw;
  const flowName = read('flowName', 'flow_name');
  const stepHistory = read('stepHistory', 'step_history');
  const authSnapshotJson = read('authSnapshotJson', 'auth_snapshot_json');
  const retryCount = read('retryCount', 'retry_count');
  if (
    typeof id !== 'string' ||
    typeof flowName !== 'string' ||
    typeof status !== 'string' ||
    typeof actor !== 'string' ||
    input === undefined ||
    authSnapshotJson === undefined ||
    !Array.isArray(stepHistory)
  ) {
    return null;
  }
  return {
    id,
    flowName,
    domain: text(raw.domain) ?? '',
    status,
    input: cloneStepInput(input),
    state: cloneStepInput(state ?? null),
    currentStep: text(read('currentStep', 'current_step')),
    stepHistory: structuredClone(stepHistory),
    retryCount: typeof retryCount === 'number' ? retryCount : 0,
    lastError: text(read('lastError', 'last_error')),
    waitingForEvent: text(read('waitingForEvent', 'waiting_for_event')),
    wakeAt: toNullableDate(read('wakeAt', 'wake_at')),
    actor,
    tenantId: text(read('tenantId', 'tenant_id')),
    authSnapshotJson: cloneStepInput(authSnapshotJson),
    correlationId: text(read('correlationId', 'correlation_id')),
    traceparent: text(raw.traceparent),
    triggerEventId: text(read('triggerEventId', 'trigger_event_id')),
    scheduleTickId: text(read('scheduleTickId', 'schedule_tick_id')),
    createdAt: toNullableDate(read('createdAt', 'created_at')) ?? new Date(),
    updatedAt: toNullableDate(read('updatedAt', 'updated_at')) ?? new Date(),
    completedAt: toNullableDate(read('completedAt', 'completed_at')),
    leaseOwner: text(read('leaseOwner', 'lease_owner')),
    leaseToken: text(read('leaseToken', 'lease_token')),
    waitKind: text(read('waitKind', 'wait_kind')),
    leaseExpiresAt: toNullableDate(read('leaseExpiresAt', 'lease_expires_at')),
    definitionVersion: text(read('definitionVersion', 'definition_version')),
    definitionDigest: text(read('definitionDigest', 'definition_digest')),
  };
}

/**
 * Collect all step names that are branches of parallel steps.
 * These should be skipped during linear step advancement.
 */
function collectBranchNames(steps: FlowStep[]): Set<string> {
  const branches = new Set<string>();
  for (const step of steps) {
    if (step.type === 'parallel' && 'branches' in step) {
      for (const b of (step as ParallelStep).branches) branches.add(b);
    }
  }
  return branches;
}

interface StepIndex {
  byName: Map<string, FlowStep>;
  nextStep: Map<string, string | undefined>;
}

const stepIndexCache = new WeakMap<FlowStep[], StepIndex>();

function getStepIndex(steps: FlowStep[]): StepIndex {
  const cached = stepIndexCache.get(steps);
  if (cached) return cached;
  const branches = collectBranchNames(steps);
  const byName = new Map<string, FlowStep>();
  const nextStep = new Map<string, string | undefined>();
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!step) continue;
    byName.set(step.name, step);
    let nextIdx = i + 1;
    while (nextIdx < steps.length && branches.has(steps[nextIdx]?.name ?? '')) {
      nextIdx += 1;
    }
    nextStep.set(step.name, nextIdx < steps.length ? steps[nextIdx]?.name : undefined);
  }
  const index: StepIndex = { byName, nextStep };
  stepIndexCache.set(steps, index);
  return index;
}

function getStepByName(steps: FlowStep[], name: string): FlowStep | undefined {
  return getStepIndex(steps).byName.get(name);
}

/**
 * Get the next step name in a linear flow sequence.
 * Returns undefined if we're at the last step.
 * Skips branch steps that belong to parallel steps.
 */
function getNextStepName(steps: FlowStep[], currentStepName: string): string | undefined {
  return getStepIndex(steps).nextStep.get(currentStepName);
}

/**
 * Compute a retry delay in milliseconds given the retry policy.
 */
export function computeRetryDelay(retryCount: number, backoff: string, baseDelayMs = 1000): number {
  if (backoff === BackoffStrategy.Exponential) {
    return baseDelayMs * 2 ** (retryCount - 1);
  }
  return baseDelayMs; // fixed
}
