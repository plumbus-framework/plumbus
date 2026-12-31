import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { and, eq, inArray, is, isNull, lte, or, type SQL, sql } from 'drizzle-orm';
import { PgDatabase } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { parseDurationToMs, resolveRetryPolicy, retryDelay } from '../config/index.js';
import {
  DataInternalError,
  FlowCancelledError,
  FlowStepAbandonedError,
  LeaseLostError,
} from '../errors/index.js';
import type { EventQueue } from '../events/queue.js';
import { createStructuredLogger } from '../observability/metrics.js';
import type { AuditService } from '../types/audit.js';
import type {
  AIService,
  DataService,
  EventService,
  ExecutionContext,
  FlowExecution,
  LoggerService,
} from '../types/context.js';
import { BackoffStrategy } from '../types/enums.js';
import type { FlowDefinition, FlowStep, ParallelStep } from '../types/flow.js';
import type { AuthContext } from '../types/security.js';
import { databaseTime } from './database-clock.js';
import { deadLetterFlow } from './dead-letter.js';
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
/** Default claim batch size */
const DEFAULT_CLAIM_BATCH_SIZE = 50;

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
  /** Create a data service scoped to a specific auth context (for tenant isolation in flows). */
  createContext?: (
    auth: AuthContext,
    metadata: { correlationId: string; flowId: string },
  ) => ExecutionContext;
  createDataService?: (auth: AuthContext) => DataService;
  /** Create an event service scoped to a specific auth context. */
  createEventService?: (auth: AuthContext) => EventService;
  /** Called when a flow fails permanently (after retries exhausted). */
  onFlowError?: (info: {
    executionId: string;
    flowName: string;
    step: string | null;
    error: string;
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
  /** Max executions to claim per poll cycle. Default: 50. */
  flowClaimBatchSize?: number;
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
   * Opt-in (default `false`): when enabled, caller-facing `ctx.flows.resume`,
   * `ctx.flows.cancel` and `ctx.flows.status` only act on executions started
   * by the same actor in the same tenant. Callers holding the `system` role
   * (worker and other internal paths) are exempt. Other callers get the same
   * "not found" error as for an unknown execution id.
   *
   * When omitted, the `PLUMBUS_FLOW_ENFORCE_OWNERSHIP=true` environment
   * variable enables it. Cross-tenant access is always rejected, regardless
   * of this option.
   */
  enforceExecutionOwnership?: boolean;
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
  triggerEventId: string | null;
  scheduleTickId?: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
  leaseOwner: string | null;
  leaseToken: string | null;
  waitKind: string | null;
  leaseExpiresAt: Date | null;
}

/** Type-safe partial update payload for flow executions. */
/** Legacy/corrupt snapshots never inherit the worker's privileges. */
function resolveFlowStepAuth(row: FlowExecutionRow): AuthContext | null {
  const result = flowAuthSchema.safeParse(row.authSnapshotJson);
  if (!result.success) return null;
  if ((result.data.tenantId ?? null) !== row.tenantId) return null;
  if (result.data.userId != null && result.data.userId !== row.actor) return null;
  return result.data;
}

/** Never a real claim token. */
const NO_CLAIM_TOKEN = '00000000-0000-0000-0000-000000000000';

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
  token: string;
  row: FlowExecutionRow;
  scheduledFor?: Date;
  hasScheduledFor?: boolean;
}

/**
 * Generate a deterministic-ish worker id for the current process.
 */
export function generateWorkerId(): string {
  return `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

/**
 * Creates the flow execution engine that manages flow lifecycle:
 * start, run steps, handle wait/resume, and persist state.
 *
 * Supports lease-based claiming to prevent duplicate step execution
 * across multiple workers sharing the same database.
 */
export function createFlowEngine(config: FlowEngineConfig) {
  const { db, registry, stepDeps, audit, onFlowError, createEventService } = config;
  const workerId = config.workerId ?? generateWorkerId();
  const leaseDurationMs = config.flowLeaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
  const heartbeatIntervalMs = config.flowHeartbeatIntervalMs ?? Math.floor(leaseDurationMs / 3);
  const claimBatchSize = config.flowClaimBatchSize ?? DEFAULT_CLAIM_BATCH_SIZE;
  const logger = config.logger;
  const onFlowStepEnqueue = config.onFlowStepEnqueue;
  const onFlowDelayedSchedule = config.onFlowDelayedSchedule;
  const enforceExecutionOwnership =
    config.enforceExecutionOwnership ?? process.env.PLUMBUS_FLOW_ENFORCE_OWNERSHIP === 'true';
  const useSqlJsonb = supportsSqlJsonbOps(db);
  const warnedKeys = new Set<string>();

  /** Log a warning once per engine instance (security-relevant legacy paths). */
  function warnOnce(key: string, message: string, metadata?: Record<string, unknown>): void {
    if (warnedKeys.has(key)) return;
    warnedKeys.add(key);
    (logger ?? createStructuredLogger({ component: 'flows' })).warn(message, metadata);
  }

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
   * the worker. Cross-process cancels still converge via the next heartbeat
   * (which now also fails when status != 'running').
   */
  const activeStepAborts = new Map<string, AbortController>();
  /** Lease token of the step running in THIS engine instance, keyed by executionId. */
  const activeStepTokens = new Map<string, string>();
  const claims = new Map<string, string>();
  /** Leases acquired in DB whose claim audit writes are still in flight (visible to shutdown, invisible to tokenless runNext). */
  const pendingClaims = new Map<string, string>();
  const claimedRows = new Map<string, CachedClaimedRow>();
  const claimScope = new AsyncLocalStorage<{ id: string; token: string }>();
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
    releaseClaim(executionId, leaseToken);
    let released = false;
    try {
      const result = await db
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

  /** Monotonic generation incremented on pauseClaims/abandonActiveSteps to fence in-flight claims. */
  let claimGeneration = 0;

  /** Worker shutdown begins: claim nothing more and start no new step (running ones go on). */
  function pauseClaims(): void {
    claimsPaused = true;
    claimGeneration += 1;
  }

  function releaseClaim(executionId: string, leaseToken?: string): void {
    if (!leaseToken || claims.get(executionId) === leaseToken) {
      claims.delete(executionId);
    }
    if (!leaseToken || pendingClaims.get(executionId) === leaseToken) {
      pendingClaims.delete(executionId);
    }
    const cached = claimedRows.get(executionId);
    if (cached && (!leaseToken || cached.token === leaseToken)) {
      claimedRows.delete(executionId);
    }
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
   * Start a new flow execution.
   */
  async function start(
    flowName: string,
    input: unknown,
    auth: AuthContext,
    opts?: FlowStartOptions,
  ): Promise<FlowExecution> {
    const flow = registry.get(flowName);
    if (!flow) {
      throw new Error(`Flow "${flowName}" is not registered`);
    }

    const execution = await createFlowExecutionRecord(db, flow, input, auth, opts);
    const executionId = execution.id;

    if (audit) {
      await audit.record(`flow.started.${flowName}`, {
        executionId,
        flowName,
        actor: auth.userId,
        tenantId: auth.tenantId,
        outcome: 'success',
      });
    }

    await maybeEnqueueFlowStep(executionId, opts?.correlationId);

    return {
      id: executionId,
      flowName,
      status: FlowStatus.Created,
    };
  }

  /**
   * Atomically claim up to `batchSize` runnable flow executions.
   * Uses FOR UPDATE SKIP LOCKED so concurrent workers each get different rows.
   * Also reclaims rows whose lease has expired (crash recovery).
   */
  async function claimNext(batchSize?: number): Promise<FlowExecutionRow[]> {
    if (claimsSuspended || claimsPaused) return [];
    const gen = claimGeneration;
    const limit = batchSize ?? claimBatchSize;
    const leaseDurationInterval = `${leaseDurationMs} milliseconds`;

    const result = await db.execute<Record<string, unknown>>(sql`
      UPDATE flow_executions
      SET status = ${FlowStatus.Running},
          lease_owner = ${workerId},
          lease_token = gen_random_uuid(),
          lease_expires_at = now() + ${leaseDurationInterval}::interval,
          updated_at = now()
      WHERE id IN (
        SELECT id
        FROM flow_executions
        WHERE
             status = ${FlowStatus.Created}
          OR (status = ${FlowStatus.Running} AND lease_expires_at < now())
          OR (status = ${FlowStatus.Waiting} AND waiting_for_event IS NULL AND wake_at <= now())
        ORDER BY created_at
        FOR UPDATE SKIP LOCKED
        LIMIT ${limit}
      )
      RETURNING *, lease_token AS "leaseToken", flow_name AS "flowName", current_step AS "currentStep", lease_owner AS "leaseOwner"
    `);

    const rows = result as unknown as FlowExecutionRow[];
    if (claimsSuspended || claimsPaused || gen !== claimGeneration) {
      // Shutdown began while the claim was in flight: do not run these rows. Nothing ran
      // under their leases, so hand them back for another worker to claim at once.
      await Promise.all(
        rows.map((row) => releaseUnstartedClaim(row.id, row.leaseToken ?? undefined)),
      );
      return [];
    }
    // Track acquired leases in `pendingClaims` while audit writes are in flight:
    // visible to shutdown/releaseUnstartedClaims(), invisible to tokenless runNext().
    for (const row of rows) {
      if (row.leaseToken) {
        pendingClaims.set(row.id, row.leaseToken);
      }
    }
    try {
      for (const row of rows) {
        if (audit) {
          const wasExpired = row.status === FlowStatus.Running;
          if (wasExpired) {
            await audit.record('flow.lease.expired', {
              executionId: row.id,
              flowName: row.flowName,
              workerId,
              previousOwner: row.leaseOwner,
              step: row.currentStep,
            });
          }
          await audit.record('flow.lease.claimed', {
            executionId: row.id,
            flowName: row.flowName,
            workerId,
            step: row.currentStep,
          });
        }
      }
    } catch (err) {
      for (const row of rows) {
        if (row.leaseToken && pendingClaims.get(row.id) === row.leaseToken) {
          pendingClaims.delete(row.id);
        }
      }
      throw err;
    }
    if (claimsSuspended || claimsPaused || gen !== claimGeneration) {
      await Promise.all(
        rows.map((row) =>
          row.leaseToken && pendingClaims.get(row.id) === row.leaseToken
            ? releaseUnstartedClaim(row.id, row.leaseToken)
            : Promise.resolve(false),
        ),
      );
      for (const row of rows) {
        releaseClaim(row.id, row.leaseToken ?? undefined);
      }
      return [];
    }
    const promoted: FlowExecutionRow[] = [];
    for (const row of rows) {
      if (row.leaseToken) {
        if (pendingClaims.get(row.id) === row.leaseToken) {
          pendingClaims.delete(row.id);
          claims.set(row.id, row.leaseToken);
          const cacheable = toCacheableFlowExecutionRow(row);
          if (cacheable) {
            claimedRows.set(row.id, { token: row.leaseToken, row: cacheable });
          }
          promoted.push(row);
        }
      } else {
        promoted.push(row);
      }
    }

    return promoted;
  }

  /**
   * Claim a specific execution by ID (used by flow step queue consumer).
   * Returns the row when claimed, undefined when not runnable or already leased.
   */
  async function claimExecution(executionId: string): Promise<FlowExecutionRow | undefined> {
    if (claimsSuspended || claimsPaused) return undefined;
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
    if (row?.leaseToken) {
      pendingClaims.set(row.id, row.leaseToken);
    }
    try {
      if (row && audit) {
        await audit.record('flow.lease.claimed', {
          executionId: row.id,
          flowName: row.flowName,
          workerId,
          step: row.currentStep,
          source: 'claimExecution',
        });
      }
    } catch (err) {
      if (row?.leaseToken && pendingClaims.get(row.id) === row.leaseToken) {
        pendingClaims.delete(row.id);
      }
      throw err;
    }
    if (claimsSuspended || claimsPaused || gen !== claimGeneration) {
      if (row) {
        if (row.leaseToken && pendingClaims.get(row.id) === row.leaseToken) {
          await releaseUnstartedClaim(row.id, row.leaseToken);
        }
        releaseClaim(row.id, row.leaseToken ?? undefined);
      }
      return undefined;
    }
    if (row?.leaseToken) {
      if (pendingClaims.get(row.id) !== row.leaseToken) {
        return undefined;
      }
      pendingClaims.delete(row.id);
      claims.set(row.id, row.leaseToken);
      const cacheable = toCacheableFlowExecutionRow(row);
      if (cacheable) {
        claimedRows.set(row.id, { token: row.leaseToken, row: cacheable });
      }
    }
    return row;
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
    const leaseDurationInterval = `${leaseDurationMs} milliseconds`;
    const result = await db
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
        const rows = await db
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
    return rowsAffected > 0;
  }

  /**
   * Run the next step(s) for a flow execution.
   * This is designed to be called by a worker process.
   * The execution must have been claimed by this worker (via claimNext) first.
   */
  async function runNext(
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
    try {
      return await claimScope.run({ id: executionId, token }, () =>
        runClaimedStep(executionId, ctx),
      );
    } catch (err) {
      if (err instanceof LeaseLostError || err instanceof FlowCancelledError) {
        releaseClaim(executionId, token);
      }
      throw err;
    }
  }

  /** When a schedule tick was due; undefined when its row is gone. */
  async function tickTime(tickId: string): Promise<Date | undefined> {
    const rows = await db
      .select({ scheduledFor: flowScheduleTicksTable.scheduledFor })
      .from(flowScheduleTicksTable)
      .where(eq(flowScheduleTicksTable.id, tickId))
      .limit(1);
    return rows[0]?.scheduledFor;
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
      releaseClaim(executionId, token);
      throw new FlowStepAbandonedError(executionId, { workerId });
    }
    const cached = token !== undefined ? claimedRows.get(executionId) : undefined;
    let row: FlowExecutionRow | undefined;
    let cachedScheduledFor: Date | undefined;
    let hasCachedScheduledFor = false;
    let usedCachedRow = false;

    if (cached && cached.token === token) {
      // Consume on read; re-populated only after a successful commit that stays Running.
      claimedRows.delete(executionId);
      row = cached.row;
      cachedScheduledFor = cached.scheduledFor;
      hasCachedScheduledFor = cached.hasScheduledFor === true;
      usedCachedRow = true;
    } else {
      const rows = await db
        .select()
        .from(flowExecutionsTable)
        .where(eq(flowExecutionsTable.id, executionId))
        .limit(1);

      row = rows[0] as FlowExecutionRow | undefined;
    }

    if (!row) {
      releaseClaim(executionId, token);
      throw new Error(`Flow execution "${executionId}" not found`);
    }

    if (isTerminal(row.status as FlowStatus)) {
      releaseClaim(executionId, token);
      return { id: row.id, flowName: row.flowName, status: row.status };
    }

    if (usedCachedRow) {
      // Always verify status='running', lease owner, lease token, and lease_expires_at > now()
      // before running step code so cross-engine cancellation or lease expiry never runs side
      // effects, while still avoiding the full SELECT * JSONB read on the hot path.
      const fenced = await tryGuardedUpdate(executionId, {});
      if (!fenced) {
        const currentRows = await db
          .select({ status: flowExecutionsTable.status })
          .from(flowExecutionsTable)
          .where(eq(flowExecutionsTable.id, executionId))
          .limit(1);
        const current = currentRows[0];
        releaseClaim(executionId, token);
        if (!current) {
          throw new Error(`Flow execution "${executionId}" not found`);
        }
        if (isTerminal(current.status as FlowStatus)) {
          return { id: row.id, flowName: row.flowName, status: current.status };
        }
        throw new LeaseLostError('Flow ownership lost before step execution', {
          executionId,
          workerId,
        });
      }
    } else {
      await guardedUpdate(executionId, {});
    }

    const flow = registry.get(row.flowName);
    if (!flow) {
      releaseClaim(executionId, token);
      throw new Error(`Flow "${row.flowName}" is not registered`);
    }

    // Do not auto-run event waits, and do not run delayed waits until due.
    if (row.status === FlowStatus.Waiting && row.waitingForEvent) {
      releaseClaim(executionId, token);
      return { id: row.id, flowName: row.flowName, status: FlowStatus.Waiting };
    }
    if (row.status === FlowStatus.Waiting && row.wakeAt && row.wakeAt.getTime() > Date.now()) {
      releaseClaim(executionId, token);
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

    const stepIndex = getFlowStepIndex(flow);
    const step = stepIndex.stepByName.get(currentStepName);
    if (!step) {
      await failFlow(
        executionId,
        row.flowName,
        `Step "${currentStepName}" not found in flow definition`,
        row,
      );
      return { id: executionId, flowName: row.flowName, status: FlowStatus.Failed };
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
    ctx =
      config.createContext?.(flowAuth, {
        correlationId: row.correlationId ?? executionId,
        flowId: executionId,
      }) ?? ctx;
    const flowData = config.createDataService ? config.createDataService(flowAuth) : ctx.data;
    const flowEvents = createEventService ? createEventService(flowAuth) : ctx.events;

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

    // Per-step AbortController: aborted when the lease is lost (either
    // because another worker claimed the execution OR because cancel() flipped
    // the status out of 'running'). Capability handlers can subscribe via
    // `ctx.signal` and pass it to AI/HTTP calls to stop cooperatively rather
    // than continuing to burn budget as a zombie.
    // Last check before step code runs (synchronous from here to activeStepTokens.set, so
    // a release at shutdown either sees this step as active or it never starts).
    if (claimsPaused || isAbandoned(token)) {
      await releaseUnstartedClaim(executionId, token);
      releaseClaim(executionId, token);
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

    const scheduledFor = hasCachedScheduledFor
      ? cachedScheduledFor
      : row.scheduleTickId
        ? await tickTime(row.scheduleTickId)
        : undefined;

    const flowCtx: ExecutionContext = {
      ...ctx,
      __runtime: {
        ...ctx.__runtime,
        flowLease: {
          assert: assertLeaseIn,
          enforce: flow.fenceWrites === true,
        },
      },
      ...(scheduledFor !== undefined
        ? {
            schedule: {
              scheduledFor:
                scheduledFor instanceof Date ? new Date(scheduledFor.getTime()) : scheduledFor,
            },
          }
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
        start: (flowName: string, input: unknown) =>
          start(flowName, input, flowAuth, {
            correlationId: row.correlationId ?? undefined,
            triggerEventId: executionId,
          }),
        heartbeat: heartbeatFn,
      },
    };

    // Start automatic heartbeat timer
    let leaseLost = false;
    let heartbeatStopped = false;
    let heartbeatInFlight = false;
    let heartbeatTickCount = 0;
    const heartbeatStartedAtMs = Date.now();
    const heartbeatTimer = setInterval(async () => {
      // An abandoned step's lease is left to expire so another worker can take it over.
      if (heartbeatStopped || heartbeatInFlight || isAbandoned(token)) return;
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
        if (heartbeatStopped || isAbandoned(token)) return;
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
            leaseLost = true;
            if (!stepAc.signal.aborted) {
              stepAc.abort(
                new LeaseLostError(
                  `Lease lost for flow execution "${executionId}" (worker: ${workerId})`,
                  { executionId, workerId, step: currentStepName },
                ),
              );
            }
            if (audit) {
              await audit.record('flow.lease.lost', {
                executionId,
                flowName: row.flowName,
                workerId,
                step: currentStepName,
              });
            }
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

    try {
      // Heartbeat remains active through parallel branches and commits.
      const stateBeforeJson = useSqlJsonb ? safeJsonSnapshot(row.state) : undefined;
      const startedAt = new Date();
      const result = await executeStep(
        step,
        flowCtx,
        cloneStepInput(row.input),
        row.state,
        stepDeps,
      );
      const completedAt = new Date();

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
      const newHistoryEntries: StepHistoryEntry[] = [historyEntry];
      history.push(historyEntry);
      const stepHistoryUpdate = buildStepHistoryUpdate(history, newHistoryEntries, useSqlJsonb);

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
          stepHistoryUpdate,
          result.error,
          result.permanent,
        );
      }

      const stateMutated = useSqlJsonb ? safeJsonSnapshot(row.state) !== stateBeforeJson : false;
      const nextState = mergeExecutionState(row.state, result.data);
      const { update: stateUpdate, fullRewrite: stateFullRewrite } = buildStateUpdate(
        row.state,
        result.data,
        nextState,
        useSqlJsonb,
        stateMutated,
      );
      const nextCachedState = useSqlJsonb
        ? stateFullRewrite
          ? normalizeJsonbValue(nextState)
          : result.data === undefined
            ? restorePersistedState(stateBeforeJson, row.state)
            : mergeExecutionState(
                restorePersistedState(stateBeforeJson, row.state),
                normalizeJsonbValue(result.data),
              )
        : nextState;

      const cacheNextRunningRow = (
        nextCurrentStep: string,
        nextRowState: unknown,
        nextRowHistory: StepHistoryEntry[],
      ) => {
        if (token !== undefined) {
          claimedRows.set(executionId, {
            token,
            scheduledFor,
            hasScheduledFor: true,
            row: {
              ...row,
              status: FlowStatus.Running,
              state: nextRowState,
              stepHistory: nextRowHistory,
              currentStep: nextCurrentStep,
              retryCount: 0,
              waitingForEvent: null,
              wakeAt: null,
            },
          });
        }
      };

      // Wait step — pause the flow
      if (result.waitEvent) {
        const ok = await guardedUpdate(executionId, {
          status: FlowStatus.Waiting,
          ...stateUpdate,
          stepHistory: stepHistoryUpdate,
          currentStep: currentStepName, // stay on current step until resumed
          waitingForEvent: result.waitEvent,
          waitKind: 'event',
          retryCount: 0,
          wakeAt: null,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
        });
        if (!ok) {
          throw new LeaseLostError(
            `Lease lost committing wait for flow execution "${executionId}"`,
            {
              executionId,
              workerId,
              step: currentStepName,
            },
          );
        }
        return { id: executionId, flowName: row.flowName, status: FlowStatus.Waiting };
      }

      // Delay step — schedule next step after duration
      if (result.delayDuration) {
        const nextStep = stepIndex.nextStepByName.get(currentStepName);
        let delayMs: number;
        try {
          delayMs = parseDurationToMs(result.delayDuration, { label: 'delay' });
        } catch (err) {
          return handleStepFailure(
            executionId,
            row,
            flow,
            stepHistoryUpdate,
            err instanceof Error ? err.message : String(err),
          );
        }
        const wakeAt = new Date((await databaseTime(db)).getTime() + delayMs);
        await guardedUpdate(executionId, {
          status: FlowStatus.Waiting,
          ...stateUpdate,
          stepHistory: stepHistoryUpdate,
          currentStep: nextStep ?? null, // `undefined` would leave it on the delay step
          retryCount: 0,
          waitingForEvent: null,
          waitKind: 'delay',
          wakeAt,
          leaseOwner: null,
          leaseToken: null,
          leaseExpiresAt: null,
        });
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
        const statePatches: unknown[] = [result.data];
        const branchSteps = result.parallelBranches
          .map((branchName) => stepIndex.stepByName.get(branchName))
          .filter((s): s is FlowStep => s != null);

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
        if (isAbandoned(token)) {
          throw new FlowStepAbandonedError(executionId, { workerId, step: currentStepName });
        }

        // Merge branch history entries after all branches complete (avoids concurrent mutation)
        for (const settled of branchResults) {
          if (settled.status === 'fulfilled') {
            const { branchStep, branchResult, branchStart, branchEnd } = settled.value;
            const branchEntry = buildHistoryEntry(
              branchStep.name,
              branchResult,
              branchStart,
              branchEnd,
            );
            history.push(branchEntry);
            newHistoryEntries.push(branchEntry);
            parallelState = mergeExecutionState(parallelState, branchResult.data);
            statePatches.push(branchResult.data);
          }
        }

        const parallelHistoryUpdate = buildStepHistoryUpdate(
          history,
          newHistoryEntries,
          useSqlJsonb,
        );
        const anyFailed = branchResults.some(
          (r) =>
            r.status === 'rejected' ||
            (r.status === 'fulfilled' && r.value.branchResult.status === StepStatus.Failed),
        );

        if (anyFailed) {
          return handleStepFailure(
            executionId,
            row,
            flow,
            parallelHistoryUpdate,
            'One or more parallel branches failed',
          );
        }

        const parallelStateMutated = useSqlJsonb
          ? safeJsonSnapshot(row.state) !== stateBeforeJson
          : false;
        const { update: parallelStateUpdate, fullRewrite: parallelFullRewrite } =
          buildCombinedStateUpdate(
            row.state,
            statePatches,
            parallelState,
            useSqlJsonb,
            parallelStateMutated,
          );
        const nextParallelCachedState = useSqlJsonb
          ? parallelFullRewrite
            ? normalizeJsonbValue(parallelState)
            : statePatches.reduce(
                (acc, patch) =>
                  patch === undefined ? acc : mergeExecutionState(acc, normalizeJsonbValue(patch)),
                restorePersistedState(stateBeforeJson, row.state),
              )
          : parallelState;

        const nextStep = stepIndex.nextStepByName.get(currentStepName);
        if (!nextStep) {
          await completeFlow(executionId, row.flowName, {
            ...parallelStateUpdate,
            stepHistory: parallelHistoryUpdate,
            retryCount: 0,
          });
          return { id: executionId, flowName: row.flowName, status: FlowStatus.Completed };
        }
        await guardedUpdate(executionId, {
          ...parallelStateUpdate,
          stepHistory: parallelHistoryUpdate,
          currentStep: nextStep,
          retryCount: 0,
        });
        cacheNextRunningRow(nextStep, nextParallelCachedState, history);
        return { id: executionId, flowName: row.flowName, status: FlowStatus.Running };
      }

      // Conditional step — jump to the chosen branch
      if (result.nextStep) {
        await guardedUpdate(executionId, {
          ...stateUpdate,
          stepHistory: stepHistoryUpdate,
          currentStep: result.nextStep,
          retryCount: 0,
        });
        cacheNextRunningRow(result.nextStep, nextCachedState, history);
        return { id: executionId, flowName: row.flowName, status: FlowStatus.Running };
      }

      // Normal completion — advance to next step
      const nextStep = stepIndex.nextStepByName.get(currentStepName);
      if (!nextStep) {
        await completeFlow(executionId, row.flowName, {
          ...stateUpdate,
          stepHistory: stepHistoryUpdate,
        });
        return { id: executionId, flowName: row.flowName, status: FlowStatus.Completed };
      }

      await guardedUpdate(executionId, {
        ...stateUpdate,
        stepHistory: stepHistoryUpdate,
        currentStep: nextStep,
        retryCount: 0,
      });
      cacheNextRunningRow(nextStep, nextCachedState, history);
      return { id: executionId, flowName: row.flowName, status: FlowStatus.Running };
    } finally {
      heartbeatStopped = true;
      clearInterval(heartbeatTimer);
      if (!stepAc.signal.aborted) stepAc.abort();
      if (activeStepAborts.get(executionId) === stepAc) {
        activeStepAborts.delete(executionId);
        activeStepTokens.delete(executionId);
      }
    }
  }

  /**
   * Resume a waiting flow (e.g., after an event arrives or approval granted).
   */
  async function resume(
    executionId: string,
    signal?: unknown,
    expectedWaitToken?: string | null,
  ): Promise<void> {
    return resumeExecution(executionId, signal, expectedWaitToken);
  }

  async function resumeExecution(
    executionId: string,
    signal: unknown,
    expectedWaitToken: string | null | undefined,
    expectedTenant?: FlowEventResumeScope,
  ): Promise<void> {
    const rows = await db
      .select()
      .from(flowExecutionsTable)
      .where(eq(flowExecutionsTable.id, executionId))
      .limit(1);

    const row = rows[0] as FlowExecutionRow | undefined;
    if (!row) throw new Error(`Flow execution "${executionId}" not found`);

    if (expectedWaitToken !== undefined && row.leaseToken !== expectedWaitToken)
      throw new LeaseLostError('Flow wait changed before signal delivery', { executionId });
    if (expectedTenant && (row.tenantId ?? null) !== expectedTenant.tenantId)
      throw new LeaseLostError('Flow tenant does not match the resuming event', { executionId });
    if (row.status !== FlowStatus.Waiting) {
      throw new Error(`Cannot resume flow "${executionId}" — current status is "${row.status}"`);
    }

    const flow = registry.get(row.flowName);
    if (!flow) throw new Error(`Flow "${row.flowName}" not registered`);

    if (!row.waitingForEvent && row.wakeAt && row.wakeAt.getTime() > Date.now()) {
      throw new LeaseLostError('Timed flow wait is not due', { executionId });
    }

    // Advance past the wait/delay step — set to created so claimNext picks it up
    const nextStep = row.waitingForEvent
      ? (getFlowStepIndex(flow).nextStepByName.get(row.currentStep ?? '') ?? null) // none left: it completes
      : row.currentStep;

    const resumed = await db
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
    claimedRows.delete(executionId);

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
    let firstUnregisteredFlow: string | undefined;
    for (const row of waiting) {
      const flow = registry.get(row.flowName);
      if (!flow) {
        firstUnregisteredFlow ??= row.flowName;
        continue;
      }
      const nextStep = getFlowStepIndex(flow).nextStepByName.get(row.currentStep ?? '');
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

    if (firstUnregisteredFlow !== undefined) {
      throw new Error(`Flow "${firstUnregisteredFlow}" not registered`);
    }

    return resumedIds;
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
   * Cancel a running or waiting flow.
   */
  async function cancel(executionId: string): Promise<void> {
    const rows = await db
      .select()
      .from(flowExecutionsTable)
      .where(eq(flowExecutionsTable.id, executionId))
      .limit(1);

    const row = rows[0] as FlowExecutionRow | undefined;
    if (!row) throw new Error(`Flow execution "${executionId}" not found`);

    if (isTerminal(row.status as FlowStatus)) {
      throw new Error(
        `Cannot cancel flow "${executionId}" — already in terminal state "${row.status}"`,
      );
    }

    assertTransition(row.status as FlowStatus, FlowStatus.Cancelled);
    const cancelled = await db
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
    releaseClaim(executionId);

    // Synchronously abort the step's AbortController if it is running in THIS
    // engine instance. Cross-process cancellations still converge via the next
    // heartbeat (which fails because status is no longer 'running').
    const activeAc = activeStepAborts.get(executionId);
    if (activeAc && !activeAc.signal.aborted) {
      activeAc.abort(new FlowCancelledError(executionId));
    }

    if (audit) {
      await audit.record(`flow.cancelled.${row.flowName}`, {
        executionId,
        flowName: row.flowName,
      });
    }
  }

  /**
   * Get the current status of a flow execution.
   */
  async function status(executionId: string): Promise<FlowExecution> {
    const rows = await db
      .select()
      .from(flowExecutionsTable)
      .where(eq(flowExecutionsTable.id, executionId))
      .limit(1);

    const row = rows[0] as FlowExecutionRow | undefined;
    if (!row) throw new Error(`Flow execution "${executionId}" not found`);

    return { id: row.id, flowName: row.flowName, status: row.status };
  }

  /**
   * Read the stored actor and tenant of an execution (undefined when the id
   * is unknown). Used by the caller-facing flow service for access checks.
   */
  async function getExecutionOwner(executionId: string): Promise<FlowExecutionOwner | undefined> {
    const rows = await db
      .select({ actor: flowExecutionsTable.actor, tenantId: flowExecutionsTable.tenantId })
      .from(flowExecutionsTable)
      .where(eq(flowExecutionsTable.id, executionId))
      .limit(1);
    const row = rows[0] as FlowExecutionOwner | undefined;
    return row ? { actor: row.actor, tenantId: row.tenantId ?? null } : undefined;
  }

  // ── Internal helpers ──

  async function handleStepFailure(
    executionId: string,
    row: FlowExecutionRow,
    flow: FlowDefinition,
    stepHistory: StepHistoryEntry[] | SQL,
    error?: string,
    permanent = false,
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
        (await databaseTime(db)).getTime() + retryDelay(resolved, retryCount),
      );
      await guardedUpdate(executionId, {
        stepHistory,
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
    await failFlow(executionId, row.flowName, error, row, {
      stepHistory,
      retryCount,
    });
    return { id: executionId, flowName: row.flowName, status: FlowStatus.Failed };
  }

  async function completeFlow(
    executionId: string,
    flowName: string,
    extraUpdates?: Partial<FlowExecutionUpdate>,
  ): Promise<void> {
    const ok = await guardedUpdate(executionId, {
      ...extraUpdates,
      status: FlowStatus.Completed,
      currentStep: null,
      completedAt: new Date(),
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    if (!ok) return; // Lease lost — another worker owns this execution
    if (audit) {
      await audit.record(`flow.completed.${flowName}`, { executionId, flowName });
    }
  }

  async function failFlow(
    executionId: string,
    flowName: string,
    error?: string,
    row?: FlowExecutionRow,
    extraUpdates?: Partial<FlowExecutionUpdate>,
  ): Promise<void> {
    const ok = await guardedUpdate(executionId, {
      ...extraUpdates,
      status: FlowStatus.Failed,
      lastError: error ?? 'Unknown error',
      completedAt: new Date(),
      leaseOwner: null,
      leaseToken: null,
      leaseExpiresAt: null,
    });
    if (!ok) return; // Lease lost — another worker owns this execution
    if (audit) {
      await audit.record(`flow.failed.${flowName}`, {
        executionId,
        flowName,
        error,
      });
    }
    try {
      await deadLetterFlow(db, executionId);
    } catch {
      logger?.error('Flow dead-letter persistence pending recovery', { executionId });
    }
    if (onFlowError) {
      try {
        await onFlowError({
          executionId,
          flowName,
          step: row?.currentStep ?? null,
          error: error ?? 'Unknown error',
          tenantId: row?.tenantId,
          actor: row?.actor,
          db,
        });
      } catch {
        // Swallow — error logging must never break flow processing
      }
    }
  }

  async function markFailedFromRunner(
    executionId: string,
    error: unknown,
    leaseToken?: string,
  ): Promise<boolean> {
    if (
      error instanceof LeaseLostError ||
      error instanceof FlowCancelledError ||
      !leaseToken ||
      isAbandoned(leaseToken)
    ) {
      releaseClaim(executionId, leaseToken);
      return false;
    }
    return claimScope.run({ id: executionId, token: leaseToken }, async () => {
      try {
        const rows = await db
          .select()
          .from(flowExecutionsTable)
          .where(eq(flowExecutionsTable.id, executionId))
          .limit(1);
        const row = rows[0] as FlowExecutionRow | undefined;
        if (!row) {
          releaseClaim(executionId, leaseToken);
          return false;
        }
        await failFlow(
          executionId,
          row.flowName,
          error instanceof Error ? error.message : 'Runner failed',
          row,
        );
        return true;
      } catch (failure) {
        if (failure instanceof LeaseLostError) {
          releaseClaim(executionId, leaseToken);
          return false;
        }
        throw failure;
      }
    });
  }

  async function tryGuardedUpdate(id: string, updates: FlowExecutionUpdate): Promise<boolean> {
    const claim = claimScope.getStore();
    if (!claim || claim.id !== id)
      throw new LeaseLostError('Missing flow claim', { executionId: id });
    if (isAbandoned(claim.token)) {
      // Fenced at shutdown: never commit, and keep the lease for expiry-based redelivery.
      releaseClaim(id, claim.token);
      throw new FlowStepAbandonedError(id, { workerId });
    }
    const result = await db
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
      return false;
    }
    if (updates.leaseToken === null) releaseClaim(id, claim.token);
    return true;
  }

  async function guardedUpdate(id: string, updates: FlowExecutionUpdate): Promise<boolean> {
    const ok = await tryGuardedUpdate(id, updates);
    if (!ok) {
      const claim = claimScope.getStore();
      releaseClaim(id, claim?.token);
      throw new LeaseLostError('Flow ownership lost while committing', {
        executionId: id,
        workerId,
      });
    }
    return true;
  }

  return {
    start,
    wake: maybeEnqueueFlowStep,
    runNext,
    resume,
    resumeWaitingByEvent,
    listRunnable,
    claimNext,
    claimExecution,
    releaseClaim,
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
    status,
    markFailedFromRunner,
    getExecutionOwner,
    warnOnce,
    get enforceExecutionOwnership() {
      return enforceExecutionOwnership;
    },
    get workerId() {
      return workerId;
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

function mergeExecutionState(currentState: unknown, stepData: unknown): unknown {
  if (stepData === undefined) {
    return currentState;
  }

  if (
    currentState &&
    typeof currentState === 'object' &&
    !Array.isArray(currentState) &&
    stepData &&
    typeof stepData === 'object' &&
    !Array.isArray(stepData)
  ) {
    return {
      ...(currentState as Record<string, unknown>),
      ...(stepData as Record<string, unknown>),
    };
  }

  return stepData;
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

/**
 * Append only the newly produced step history entries in PostgreSQL using JSONB `||`
 * so multi-step flows stay O(N) instead of rewriting the full array on every step (O(N^2)).
 * Falls back to the full JS array for minimal mock DBs.
 */
function buildStepHistoryUpdate(
  fullHistory: StepHistoryEntry[],
  newEntries: StepHistoryEntry[],
  useSqlJsonb: boolean,
): StepHistoryEntry[] | SQL {
  if (useSqlJsonb) {
    return sql`COALESCE(${flowExecutionsTable.stepHistory}, '[]'::jsonb) || ${JSON.stringify(newEntries)}::jsonb`;
  }
  return fullHistory;
}

function hasNoUndefinedValues(obj: Record<string, unknown>): boolean {
  for (const value of Object.values(obj)) {
    if (value === undefined) return false;
  }
  return true;
}

function normalizeJsonbValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  const serialized = JSON.stringify(value);
  return serialized === undefined ? undefined : JSON.parse(serialized);
}

const UNSERIALIZABLE_STATE = Symbol('unserializable-state');

function safeJsonSnapshot(value: unknown): string | typeof UNSERIALIZABLE_STATE {
  try {
    return value === undefined ? 'undefined' : (JSON.stringify(value) ?? 'undefined');
  } catch {
    return UNSERIALIZABLE_STATE;
  }
}

/**
 * Reconstruct the JSONB-persisted pre-step state from its pre-step JSON snapshot
 * so mutations that preserve JSON stringification (e.g. replacing an ISO string
 * with an equivalent `Date` or adding `undefined` properties) never leak into
 * the cached state seen by subsequent steps when the DB row was not rewritten.
 */
function restorePersistedState(
  snapshot: string | typeof UNSERIALIZABLE_STATE | undefined,
  fallback: unknown,
): unknown {
  if (snapshot === 'undefined') return undefined;
  if (typeof snapshot === 'string') return JSON.parse(snapshot);
  return normalizeJsonbValue(fallback);
}

/**
 * Give each step its own copy of trigger input so nested mutations to `input`
 * inside one step never leak into later cached steps (matching per-step DB reads).
 */
function cloneStepInput(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  try {
    return structuredClone(value);
  } catch {
    return normalizeJsonbValue(value);
  }
}

/**
 * Merge a single step's output into `state` using O(delta) JSONB `||` in PostgreSQL when
 * both existing state and step data are plain JSON objects with defined values and the
 * step did not mutate `ctx.state` in place. Omits `state` from the UPDATE when the step
 * produced no state changes.
 */
function buildStateUpdate(
  currentState: unknown,
  stepData: unknown,
  nextState: unknown,
  useSqlJsonb: boolean,
  stateMutated = false,
): { update: { state?: unknown }; fullRewrite: boolean } {
  if (!useSqlJsonb || stateMutated) {
    return { update: { state: nextState }, fullRewrite: true };
  }
  if (stepData === undefined) {
    return { update: {}, fullRewrite: false };
  }
  if (isPlainObject(currentState) && isPlainObject(stepData)) {
    if (Object.keys(stepData).length === 0) {
      return { update: {}, fullRewrite: false };
    }
    if (hasNoUndefinedValues(stepData)) {
      const patchJson = JSON.stringify(stepData);
      return {
        update: {
          state: sql`(CASE WHEN jsonb_typeof(${flowExecutionsTable.state}) = 'object' THEN ${flowExecutionsTable.state} ELSE '{}'::jsonb END) || ${patchJson}::jsonb`,
        },
        fullRewrite: false,
      };
    }
  }
  return { update: { state: nextState }, fullRewrite: true };
}

function buildCombinedStateUpdate(
  currentState: unknown,
  patches: unknown[],
  nextState: unknown,
  useSqlJsonb: boolean,
  stateMutated = false,
): { update: { state?: unknown }; fullRewrite: boolean } {
  if (!useSqlJsonb || stateMutated) {
    return { update: { state: nextState }, fullRewrite: true };
  }
  if (!isPlainObject(currentState)) {
    return patches.every((p) => p === undefined)
      ? { update: {}, fullRewrite: false }
      : { update: { state: nextState }, fullRewrite: true };
  }
  const combined: Record<string, unknown> = {};
  let hasAnyKey = false;
  for (const patch of patches) {
    if (patch === undefined) continue;
    if (!isPlainObject(patch) || !hasNoUndefinedValues(patch)) {
      return { update: { state: nextState }, fullRewrite: true };
    }
    for (const [k, v] of Object.entries(patch)) {
      combined[k] = v;
      hasAnyKey = true;
    }
  }
  if (!hasAnyKey) {
    return { update: {}, fullRewrite: false };
  }
  const patchJson = JSON.stringify(combined);
  return {
    update: {
      state: sql`(CASE WHEN jsonb_typeof(${flowExecutionsTable.state}) = 'object' THEN ${flowExecutionsTable.state} ELSE '{}'::jsonb END) || ${patchJson}::jsonb`,
    },
    fullRewrite: false,
  };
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
 * Normalize a row returned from raw `claimNext` / `claimExecution` SQL (which may use
 * PostgreSQL snake_case column names alongside camelCase aliases) into a `FlowExecutionRow`
 * safe to cache across steps. Returns `null` for partial stub rows (e.g. minimal mocks)
 * so the engine falls back to `db.select()`. Its JSON values are copies: the claimed row goes to the
 * caller, who may change it.
 */
function toCacheableFlowExecutionRow(raw: unknown): FlowExecutionRow | null {
  if (!isPlainObject(raw)) return null;
  const id = raw.id;
  const flowName = raw.flowName ?? raw.flow_name;
  const status = raw.status;
  const actor = raw.actor;
  const hasAuthSnapshot = 'authSnapshotJson' in raw || 'auth_snapshot_json' in raw;
  const hasStepHistory = 'stepHistory' in raw || 'step_history' in raw;
  if (
    typeof id !== 'string' ||
    typeof flowName !== 'string' ||
    typeof status !== 'string' ||
    typeof actor !== 'string' ||
    !('input' in raw) ||
    !hasAuthSnapshot ||
    !hasStepHistory
  ) {
    return null;
  }
  const rawHistory = 'stepHistory' in raw ? raw.stepHistory : raw.step_history;
  const rawRetryCount = 'retryCount' in raw ? raw.retryCount : raw.retry_count;
  const rawCurrentStep = 'currentStep' in raw ? raw.currentStep : raw.current_step;
  const rawLastError = 'lastError' in raw ? raw.lastError : raw.last_error;
  const rawWaitingForEvent = 'waitingForEvent' in raw ? raw.waitingForEvent : raw.waiting_for_event;
  const rawWakeAt = 'wakeAt' in raw ? raw.wakeAt : raw.wake_at;
  const rawTenantId = 'tenantId' in raw ? raw.tenantId : raw.tenant_id;
  const rawAuthSnapshot = 'authSnapshotJson' in raw ? raw.authSnapshotJson : raw.auth_snapshot_json;
  const rawCorrelationId = 'correlationId' in raw ? raw.correlationId : raw.correlation_id;
  const rawTriggerEventId = 'triggerEventId' in raw ? raw.triggerEventId : raw.trigger_event_id;
  const rawScheduleTickId = 'scheduleTickId' in raw ? raw.scheduleTickId : raw.schedule_tick_id;
  const rawCreatedAt = 'createdAt' in raw ? raw.createdAt : raw.created_at;
  const rawUpdatedAt = 'updatedAt' in raw ? raw.updatedAt : raw.updated_at;
  const rawCompletedAt = 'completedAt' in raw ? raw.completedAt : raw.completed_at;
  const rawLeaseOwner = 'leaseOwner' in raw ? raw.leaseOwner : raw.lease_owner;
  const rawLeaseToken = 'leaseToken' in raw ? raw.leaseToken : raw.lease_token;
  const rawWaitKind = 'waitKind' in raw ? raw.waitKind : raw.wait_kind;
  const rawLeaseExpiresAt = 'leaseExpiresAt' in raw ? raw.leaseExpiresAt : raw.lease_expires_at;

  return {
    id,
    flowName,
    domain: typeof raw.domain === 'string' ? raw.domain : '',
    status,
    input: cloneStepInput(raw.input),
    state: cloneStepInput(raw.state),
    currentStep: typeof rawCurrentStep === 'string' ? rawCurrentStep : null,
    stepHistory: Array.isArray(rawHistory) ? (cloneStepInput(rawHistory) as typeof rawHistory) : [],
    retryCount: typeof rawRetryCount === 'number' ? rawRetryCount : 0,
    lastError: typeof rawLastError === 'string' ? rawLastError : null,
    waitingForEvent: typeof rawWaitingForEvent === 'string' ? rawWaitingForEvent : null,
    wakeAt: toNullableDate(rawWakeAt),
    actor,
    tenantId: typeof rawTenantId === 'string' ? rawTenantId : null,
    authSnapshotJson: cloneStepInput(rawAuthSnapshot),
    correlationId: typeof rawCorrelationId === 'string' ? rawCorrelationId : null,
    triggerEventId: typeof rawTriggerEventId === 'string' ? rawTriggerEventId : null,
    scheduleTickId: typeof rawScheduleTickId === 'string' ? rawScheduleTickId : null,
    createdAt: toNullableDate(rawCreatedAt) ?? new Date(),
    updatedAt: toNullableDate(rawUpdatedAt) ?? new Date(),
    completedAt: toNullableDate(rawCompletedAt),
    leaseOwner: typeof rawLeaseOwner === 'string' ? rawLeaseOwner : null,
    leaseToken: typeof rawLeaseToken === 'string' ? rawLeaseToken : null,
    waitKind: typeof rawWaitKind === 'string' ? rawWaitKind : null,
    leaseExpiresAt: toNullableDate(rawLeaseExpiresAt),
  };
}

interface FlowStepIndex {
  stepByName: Map<string, FlowStep>;
  nextStepByName: Map<string, string | undefined>;
}

const flowStepIndexCache = new WeakMap<FlowDefinition, FlowStepIndex>();

function buildFlowStepIndex(steps: FlowStep[]): FlowStepIndex {
  const branchNames = collectBranchNames(steps);
  const stepByName = new Map<string, FlowStep>();
  const nextStepByName = new Map<string, string | undefined>();
  const nextAfter = new Array<string | undefined>(steps.length);

  let nextNonBranch: string | undefined;
  for (let i = steps.length - 1; i >= 0; i--) {
    nextAfter[i] = nextNonBranch;
    const name = steps[i]?.name;
    if (name !== undefined && !branchNames.has(name)) {
      nextNonBranch = name;
    }
  }

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step && !stepByName.has(step.name)) {
      stepByName.set(step.name, step);
      nextStepByName.set(step.name, nextAfter[i]);
    }
  }

  return { stepByName, nextStepByName };
}

function getFlowStepIndex(flow: FlowDefinition): FlowStepIndex {
  if (Object.isFrozen(flow) && Object.isFrozen(flow.steps)) {
    let cached = flowStepIndexCache.get(flow);
    if (!cached) {
      cached = buildFlowStepIndex(flow.steps);
      flowStepIndexCache.set(flow, cached);
    }
    return cached;
  }
  return buildFlowStepIndex(flow.steps);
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

/**
 * Compute a retry delay in milliseconds given the retry policy.
 */
export function computeRetryDelay(retryCount: number, backoff: string, baseDelayMs = 1000): number {
  if (backoff === BackoffStrategy.Exponential) {
    return baseDelayMs * 2 ** (retryCount - 1);
  }
  return baseDelayMs; // fixed
}
