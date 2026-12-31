import {
  DataForbiddenError,
  DataInternalError,
  DataValidationError,
  isWorkerAbandonment,
  PlumbusError,
} from '../errors/index.js';
import { validatedTraceparent } from '../observability/index.js';
import { safeParseBounded } from '../validation/bounded-parse.js';
// ── Capability Consumer Registration ──
// Auto-wires eventHandler and job capabilities into the ConsumerRegistry.

import { eq } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { hostApprovalRuntimeExtras } from '../approvals/host-runtime.js';
import type { ApprovalService, AuthorizationProvider } from '../approvals/types.js';
import { resolveEncryptionKey } from '../data/field-encryption.js';
import type { EntityRegistry } from '../data/registry.js';
import type { ConsumerRegistry } from '../events/consumer-registry.js';
import { outboxTable } from '../events/outbox.js';
import type { EventRegistry } from '../events/registry.js';
import { evaluateAccess } from '../execution/authorization.js';
import {
  type CapabilityErrorInfo,
  capabilityExecutionDetails,
  fireCapabilityErrorHook,
} from '../execution/capability-error-hook.js';
import { executeCapability } from '../execution/capability-executor.js';
import { buildCapabilityRuntimeDeps } from '../execution/capability-invocation.js';
import type { CapabilityRegistry } from '../execution/capability-registry.js';
import { wireContextDependencies } from '../execution/context-deps.js';
import { createExecutionContext } from '../execution/context-factory.js';
import type { createFlowEngine } from '../flows/engine.js';
import { createFlowService } from '../flows/flow-service.js';
import type { FlowRegistry } from '../flows/registry.js';
import { createJobService, JobClaimResult } from '../jobs/service.js';
import { type JobQueuePayload, jobEventType } from '../jobs/types.js';
import type { PlumbusMetrics } from '../observability/metrics.js';
import type { PlumbusConfig } from '../types/config.js';
import type { AIService, ExecutionContext, LoggerService } from '../types/context.js';
import { CapabilityKind } from '../types/enums.js';
import type { PlumbusErrorLike } from '../types/errors.js';
import { type EventEnvelope, TrustedReplayActor } from '../types/event.js';
import type { AuthContext } from '../types/security.js';

export interface RegisterCapabilityConsumersOptions {
  capabilities: CapabilityRegistry;
  consumers: ConsumerRegistry;
  events: EventRegistry;
  entities: EntityRegistry;
  db: PostgresJsDatabase;
  config: PlumbusConfig;
  flowEngine?: ReturnType<typeof createFlowEngine>;
  /** Flow registry — enables `ctx.flows.describe()` for flow-tool binding on chat surfaces. */
  flowRegistry?: FlowRegistry;
  aiService?: AIService;
  logger?: LoggerService;
  metrics?: PlumbusMetrics;
  approvals?: ApprovalService;
  authorizationProvider?: AuthorizationProvider;
  /** Called when MCP task rows need status sync (optional @plumbus/mcp integration). */
  onMcpJobComplete?: (
    jobId: string,
    result: 'completed' | 'failed',
    payload?: unknown,
    error?: unknown,
    tenantId?: string | null,
  ) => Promise<void>;
  /** Called when an event handler or job capability returns a non-success result (fire-and-forget). */
  onTelemetrySpan?: import('../observability/index.js').TelemetrySpanHook;
  onCapabilityError?: (info: CapabilityErrorInfo) => void | Promise<void>;
  /** Reporter of the audit services built for event handler runs (see `createServer`). */
  onAuditWriteFailure?: (failure: import('../audit/service.js').AuditWriteFailure) => void;
}

function reportCapabilityError(
  opts: RegisterCapabilityConsumersOptions,
  cap: { name: string; domain: string },
  ctx: ExecutionContext,
  error: PlumbusErrorLike,
  source: 'event' | 'job',
  details?: import('../observability/index.js').ErrorExecutionDetails,
): void {
  fireCapabilityErrorHook(
    opts.onCapabilityError,
    {
      capabilityName: cap.name,
      domain: cap.domain,
      errorCode: error.code,
      errorMessage: error.message,
      metadata: error.metadata,
      userId: ctx.auth.userId,
      tenantId: ctx.auth.tenantId,
      db: opts.db,
      source,
    },
    error,
    { ...capabilityExecutionDetails(cap, ctx), ...details },
  );
}

function eventWorkerAuth(
  cap: { access?: { serviceAccounts?: string[] } },
  envelope: EventEnvelope,
  tenantId?: string | null,
): AuthContext {
  const serviceAccount = cap.access?.serviceAccounts?.[0] ?? 'event-worker';
  return {
    userId: serviceAccount,
    roles: ['system'],
    scopes: [],
    provider: 'event-worker',
    tenantId: tenantId ?? envelope.tenantId,
  };
}

const TRUSTED_REPLAY_ACTORS = new Set<string>([
  TrustedReplayActor.OpsRetry,
  TrustedReplayActor.OutboxReplay,
]);

function isTrustedReplay(envelope: EventEnvelope): boolean {
  return TRUSTED_REPLAY_ACTORS.has(envelope.actor);
}

function tenantFromTrustedReplay(envelope: EventEnvelope): string | null | undefined {
  if (envelope.tenantId != null) {
    return envelope.tenantId;
  }
  const metaTenant = envelope.metadata?.tenantId;
  if (typeof metaTenant === 'string') {
    return metaTenant;
  }
  return undefined;
}

async function resolveEventHandlerOrigin(
  db: PostgresJsDatabase,
  envelope: EventEnvelope,
  logger?: LoggerService,
): Promise<{
  tenantId?: string | null;
  initiatingActor?: string;
  correlationId?: string;
  traceparent?: string;
}> {
  const rows = await db
    .select({
      tenantId: outboxTable.tenantId,
      eventType: outboxTable.eventType,
      actor: outboxTable.actor,
      correlationId: outboxTable.correlationId,
      traceparent: outboxTable.traceparent,
    })
    .from(outboxTable)
    .where(eq(outboxTable.id, envelope.id))
    .limit(1);
  const row = rows[0];
  if (!row) {
    if (isTrustedReplay(envelope)) {
      const tenantId = tenantFromTrustedReplay(envelope);
      logger?.info?.('Trusted replay delivery without outbox row', {
        eventId: envelope.id,
        eventType: envelope.eventType,
        actor: envelope.actor,
        tenantId,
      });
      return { tenantId };
    }
    throw new Error(
      `Event handler rejected: no outbox row for event "${envelope.id}" — possible forged queue message. ` +
        'Redis is a trust boundary; replay via plumbus events replay/dead-letter retry only.',
    );
  }
  if (row.eventType !== envelope.eventType) {
    throw new Error(
      `Event envelope type mismatch for "${envelope.id}": queue=${envelope.eventType} outbox=${row.eventType}`,
    );
  }
  if (row.tenantId != null && envelope.tenantId != null && row.tenantId !== envelope.tenantId) {
    throw new Error(
      `Event envelope tenant mismatch for "${envelope.id}": queue=${envelope.tenantId} outbox=${row.tenantId}`,
    );
  }
  return {
    tenantId: row.tenantId ?? envelope.tenantId,
    initiatingActor: row.actor ?? undefined,
    correlationId: row.correlationId ?? undefined,
    traceparent: validatedTraceparent(row.traceparent),
  };
}

function buildConsumerContext(
  opts: RegisterCapabilityConsumersOptions,
  auth: AuthContext,
  eventMeta?: { correlationId?: string; causationId?: string; traceparent?: string },
  signal?: AbortSignal,
): ReturnType<typeof createExecutionContext> {
  const flows = opts.flowEngine
    ? createFlowService(opts.flowEngine, auth, opts.flowRegistry)
    : undefined;
  const capRuntime = buildCapabilityRuntimeDeps(opts.capabilities);
  const encryptionKey = resolveEncryptionKey();

  const deps = wireContextDependencies(
    {
      db: opts.db,
      auth,
      entities: opts.entities,
      events: opts.events,
      correlationId: eventMeta?.correlationId,
      traceparent: eventMeta?.traceparent,
      onTelemetrySpan: opts.onTelemetrySpan,
      getCausationId: () => eventMeta?.causationId,
      encryptionKey,
      onAuditWriteFailure: opts.onAuditWriteFailure,
    },
    {
      flows,
      ai: opts.aiService,
      logger: opts.logger,
      config: opts.config as unknown as Record<string, unknown>,
      correlationId: eventMeta?.correlationId,
      traceparent: eventMeta?.traceparent,
      onTelemetrySpan: opts.onTelemetrySpan,
      ...capRuntime,
      ...hostApprovalRuntimeExtras(opts),
    },
  );

  const ctx = createExecutionContext(deps);
  // The delivery's abandonment signal (worker shutdown): handlers pass it to cancelable work,
  // and a transactional capability whose delivery is abandoned rolls back instead of committing.
  return signal ? { ...ctx, signal } : ctx;
}

/** Throw the abandonment reason once the delivery's signal has fired. */
function throwIfAbandoned(signal: AbortSignal | undefined): void {
  if (signal?.aborted && isWorkerAbandonment(signal.reason)) throw signal.reason;
}

/**
 * Register eventHandler (with trigger.event) and job capabilities as queue consumers.
 * Skips handlers whose consumer id is already registered manually.
 */
export function registerCapabilityConsumers(opts: RegisterCapabilityConsumersOptions): void {
  const jobs = createJobService(opts.db);

  for (const cap of opts.capabilities.getAll()) {
    if (cap.kind === CapabilityKind.EventHandler && cap.trigger?.event) {
      if (opts.consumers.getById(cap.name)) {
        opts.logger?.debug?.(
          `Skipping auto-registration for "${cap.name}" — manual consumer exists`,
        );
        continue;
      }

      opts.consumers.register({
        id: cap.name,
        eventTypes: [cap.trigger.event],
        versionConstraint: cap.trigger.versionConstraint,
        capabilityVersion: cap.version ?? '1',
        active: cap.trigger.active !== false,
        retry: cap.trigger.retry,
        handler: async (envelope, delivery) => {
          const signal = delivery?.signal;
          const origin = await resolveEventHandlerOrigin(opts.db, envelope, opts.logger);
          const tenantId = origin.tenantId;
          const auth = eventWorkerAuth(cap, envelope, tenantId);
          const authz = evaluateAccess(cap.access, auth);
          if (!authz.allowed) {
            throw new DataForbiddenError(authz.reason ?? 'Event handler access denied');
          }
          const parsed = safeParseBounded(cap.input, envelope.payload);
          if (!parsed.success) {
            throw new DataValidationError(
              `Event payload validation failed for handler "${cap.name}"`,
            );
          }
          const ctx = buildConsumerContext(
            opts,
            auth,
            {
              correlationId: origin.correlationId ?? envelope.correlationId,
              traceparent: origin.traceparent,
              causationId: envelope.id,
            },
            signal,
          );
          throwIfAbandoned(signal);
          const started = Date.now();
          const result = await executeCapability(cap, ctx, parsed.data);
          // Abandoned at shutdown while it ran: report nothing; the delivery is redelivered.
          throwIfAbandoned(signal);
          opts.metrics?.capabilityDuration.observe(Date.now() - started, {
            capability: cap.name,
            kind: 'eventHandler',
          });
          if (!result.success) {
            opts.metrics?.eventFailed.inc({ consumer: cap.name });
            reportCapabilityError(opts, cap, ctx, result.error, 'event', {
              eventId: envelope.id,
              initiatingActor: origin.initiatingActor,
            });
            throw new PlumbusError(result.error.code, result.error.message, result.error.metadata);
          }
          opts.metrics?.eventDelivered.inc({ consumer: cap.name });
        },
      });
    }

    if (cap.kind === CapabilityKind.Job) {
      const eventType = jobEventType(cap.domain, cap.name);
      const consumerId = `job:${cap.domain}:${cap.name}`;
      if (opts.consumers.getById(consumerId)) {
        continue;
      }

      const jobPayloadSchema = z.object({
        // The ids `persistJobIntent` accepts.
        jobExecutionId: z.string().guid(),
        capability: z.object({
          domain: z.string().min(1),
          name: z.string().min(1),
        }),
        input: z.unknown().optional(),
      });

      opts.consumers.register({
        id: consumerId,
        eventTypes: [eventType],
        jobCapability: { domain: cap.domain, name: cap.name },
        handler: async (envelope, delivery) => {
          const signal = delivery?.signal;
          const parsedPayload = jobPayloadSchema.safeParse(envelope.payload);
          if (!parsedPayload.success) {
            throw new DataValidationError('Invalid job queue payload at dequeue', {
              skipJobDeadLetter: true,
            });
          }
          const payload = parsedPayload.data as JobQueuePayload;
          if (payload.capability.domain !== cap.domain || payload.capability.name !== cap.name) {
            throw new DataValidationError('Job capability mismatch at dequeue', {
              skipJobDeadLetter: true,
            });
          }
          const started = Date.now();
          // The message names the tenant it was published for; the job record names the tenant
          // that dispatched it. A message that points at another tenant's job (forged or
          // misrouted) never runs it under that job's stored identity. The claim leaves the
          // record as it is — it is not this message's to fail — and the delivery fails
          // permanently (`forbidden`). The log line carries no tenant ids, actor or input.
          const refuseOtherTenantsJob = (): never => {
            opts.logger?.warn('Job delivery refused: message tenant does not match the job', {
              jobExecutionId: payload.jobExecutionId,
              capability: cap.name,
              eventId: envelope.id,
            });
            throw new DataForbiddenError('Job tenant mismatch at dequeue', {
              reason: 'job-tenant-mismatch',
              skipJobDeadLetter: true,
            });
          };

          const staleAfterMs = (opts.config.queue?.visibilityTimeoutSec ?? 30) * 1000;
          throwIfAbandoned(signal);
          const {
            result: claimResult,
            claimedAt,
            record: claimedRecord,
            mismatch,
            tenantMismatch,
          } = await jobs.claimForExecution(payload.jobExecutionId, staleAfterMs, {
            domain: cap.domain,
            name: cap.name,
            tenantId: envelope.tenantId ?? null,
          });
          const fence = { claimedAt };
          if (mismatch) {
            throw new DataValidationError('Job capability mismatch at dequeue', {
              skipJobDeadLetter: true,
            });
          }
          if (tenantMismatch) refuseOtherTenantsJob();
          if (claimResult === JobClaimResult.Claimed && signal?.aborted && claimedAt) {
            // Shutdown between claim and execution: nothing ran, so hand the job back for
            // the next delivery instead of leaving it "running" until it goes stale.
            await jobs.releaseClaim(payload.jobExecutionId, claimedAt);
            throwIfAbandoned(signal);
          }
          if (claimResult === JobClaimResult.Terminal) {
            opts.logger?.debug?.('Job already terminal — acknowledging duplicate delivery', {
              jobExecutionId: payload.jobExecutionId,
            });
            return;
          }
          if (claimResult === JobClaimResult.Retry) {
            throw new DataInternalError(
              `Job "${payload.jobExecutionId}" claim failed — will retry`,
              { deliveryDeferred: true },
            );
          }

          const record = claimedRecord ?? (await jobs.getById(payload.jobExecutionId));
          if (!record) {
            throw new Error(`Job execution "${payload.jobExecutionId}" not found`);
          }
          if (
            record.capabilityDomain !== cap.domain ||
            record.capabilityName !== cap.name ||
            payload.capability.domain !== cap.domain ||
            payload.capability.name !== cap.name
          ) {
            if (claimedAt) {
              await jobs.releaseClaim(payload.jobExecutionId, claimedAt);
            }
            throw new DataValidationError('Job capability mismatch at dequeue', {
              skipJobDeadLetter: true,
            });
          }
          if ((record.tenantId ?? null) !== (envelope.tenantId ?? null)) {
            // The claim is fenced on the tenant; this covers a store that ignored the fence.
            if (claimedAt) await jobs.releaseClaim(payload.jobExecutionId, claimedAt);
            refuseOtherTenantsJob();
          }

          const auth = record.authSnapshotJson;
          if (!auth) {
            await jobs.markFailed(
              payload.jobExecutionId,
              {
                code: 'missing_auth_snapshot',
                message: 'Job auth snapshot missing at dequeue',
              },
              fence,
            );
            throw new DataForbiddenError('Job auth snapshot missing at dequeue');
          }

          const authz = evaluateAccess(cap.access, auth);
          if (!authz.allowed) {
            await jobs.markFailed(
              payload.jobExecutionId,
              {
                code: 'forbidden',
                message: authz.reason ?? 'Job access denied at dequeue',
              },
              fence,
            );
            throw new DataForbiddenError(authz.reason ?? 'Job access denied');
          }

          const ctx = buildConsumerContext(
            opts,
            auth,
            {
              correlationId: envelope.correlationId,
              traceparent: validatedTraceparent(record.traceparent),
              causationId: envelope.id,
            },
            signal,
          );
          const jobInput = record.inputJson ?? payload.input;
          const parsed = safeParseBounded(cap.input, jobInput);
          if (!parsed.success) {
            await jobs.markFailed(
              payload.jobExecutionId,
              { code: 'validation', message: 'Invalid job input at dequeue' },
              fence,
            );
            throw new DataValidationError('Invalid job input');
          }

          const result = await executeCapability(cap, ctx, parsed.data);
          // Abandoned at shutdown while it ran: write no result and call no completion hook.
          // The job stays "running" under this claim until it goes stale; the unacknowledged
          // delivery comes back and the next worker reclaims and re-runs it.
          throwIfAbandoned(signal);
          opts.metrics?.capabilityDuration.observe(Date.now() - started, {
            capability: cap.name,
            kind: 'job',
          });
          // `false` only when the fence kept the write out: another delivery reclaimed the job
          // (this claim went stale) and owns its outcome. Then this run's result is not the
          // job's, so no completion hook or delivery metric fires and the delivery is
          // acknowledged. A custom job service resolving `void` counts as recorded.
          const notRecorded = (): void => {
            opts.logger?.warn('Job result not recorded: another worker reclaimed the job', {
              jobExecutionId: payload.jobExecutionId,
              capability: cap.name,
            });
          };
          if (result.success) {
            const recorded =
              (await jobs.recordCompleted(payload.jobExecutionId, result.data, fence)) !== false;
            if (!recorded) {
              notRecorded();
              return;
            }
            await opts.onMcpJobComplete?.(
              payload.jobExecutionId,
              'completed',
              result.data,
              undefined,
              record.tenantId,
            );
            opts.metrics?.eventDelivered.inc({ consumer: consumerId });
          } else {
            let recorded = true;
            try {
              recorded =
                (await jobs.recordFailed(
                  payload.jobExecutionId,
                  { code: result.error.code, message: result.error.message },
                  fence,
                )) !== false;
              if (recorded) {
                await opts.onMcpJobComplete?.(
                  payload.jobExecutionId,
                  'failed',
                  undefined,
                  result.error,
                  record.tenantId,
                );
                opts.metrics?.eventFailed.inc({ consumer: consumerId });
              }
            } finally {
              // Report even if the bookkeeping above throws: the capability still failed.
              reportCapabilityError(opts, cap, ctx, result.error, 'job', {
                jobId: payload.jobExecutionId,
                eventId: envelope.id,
              });
            }
            if (!recorded) {
              // Not retried: the job belongs to the delivery that reclaimed it.
              notRecorded();
              return;
            }
            throw new PlumbusError(result.error.code, result.error.message, result.error.metadata);
          }
        },
      });
    }
  }
}
