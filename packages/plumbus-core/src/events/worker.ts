import { randomUUID } from 'node:crypto';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import {
  isDeferredDelivery,
  isPermanentFailure,
  type RetryPolicy,
  resolveRetryPolicy,
  retryDelay,
} from '../config/index.js';
import { DataValidationError, DeliveryAbandonedError } from '../errors/index.js';
import { createJobService } from '../jobs/service.js';
import type { JobQueuePayload } from '../jobs/types.js';
import type { PlumbusMetrics } from '../observability/metrics.js';
import { acquireDataPlane } from '../tenancy/data-plane-resolver.js';
import type { DataPlaneLease, DataPlaneResolver } from '../tenancy/types.js';
import type { AuditService } from '../types/audit.js';
import type { LoggerService } from '../types/context.js';
import type { EventEnvelope } from '../types/event.js';
import type { ConsumerRegistry } from './consumer-registry.js';
import { createIdempotencyService, type IdempotencyService } from './idempotency.js';
import { deadLetterTable } from './outbox.js';
import { recordPipelineAudit } from './pipeline-audit.js';
import type { EventQueue } from './queue.js';
import {
  evaluateEventSubscriptionDelivery,
  resolveConsumerDeliveryPolicy,
} from './subscription.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface EventDeadLetterInfo {
  deadLetterId: string;
  eventId: string;
  eventType: string;
  consumerId?: string;
  attempts: number;
  reason: 'exhausted' | 'permanent' | 'unrouted';
  tenantId?: string;
}
export interface EventDeliveryOptions {
  retry?: RetryPolicy;
  unrouted?: 'deadLetter' | 'acknowledge';
  ignoredEventTypes?: string[];
}
export interface WorkerConfig extends EventDeliveryOptions {
  onEventDeadLetter?: (info: EventDeadLetterInfo) => void | Promise<void>;
  db: PostgresJsDatabase;
  queue: EventQueue;
  consumers: ConsumerRegistry;
  idempotency: IdempotencyService;
  /**
   * When set, delivery (idempotency + dead-letter + job rows) runs against
   * the tenant data plane resolved from `envelope.tenantId`. The pool `db`
   * and boot-time `idempotency` stay the fallback for untenanted envelopes.
   */
  resolver?: DataPlaneResolver;
  audit?: AuditService;
  metrics?: PlumbusMetrics;
  /** Receives audit write failures (default: console) */
  logger?: LoggerService;
  /** Default max retries per consumer (default: 3) */
  defaultMaxRetries?: number;
  /** Base delay in ms for exponential backoff between retries (default: 100) */
  retryBackoffBaseMs?: number;
  /** Max backoff delay in ms (default: 5000) */
  retryBackoffMaxMs?: number;
  /**
   * Max consumers matched to the same event that may run concurrently (default: 1).
   * Keep at 1 unless the DB pool is sized for `queue.concurrency × consumerConcurrency × 2`.
   */
  consumerConcurrency?: number;
}

/**
 * Creates an event delivery worker that subscribes to the queue,
 * routes events to registered consumers with idempotency checks,
 * and dead-letters events that exhaust retries.
 *
 * Returns start/stop controls.
 */
export function createEventWorker(config: WorkerConfig) {
  const {
    db,
    queue,
    consumers,
    idempotency,
    defaultMaxRetries = 3,
    metrics,
    audit,
    logger,
    retryBackoffBaseMs = 100,
    retryBackoffMaxMs = 5000,
    resolver,
  } = config;

  let unsubscribe: (() => void) | null = null;

  if (config.retry?.maxAttempts !== undefined && config.defaultMaxRetries !== undefined)
    throw new DataValidationError('Use retry.maxAttempts or defaultMaxRetries, not both');
  if (
    config.consumerConcurrency !== undefined &&
    (!Number.isInteger(config.consumerConcurrency) || config.consumerConcurrency < 1)
  ) {
    throw new DataValidationError('EventWorker consumerConcurrency must be a positive integer');
  }
  const consumerConcurrency = config.consumerConcurrency ?? 1;
  const defaults = resolveRetryPolicy(config.retry, {
    maxAttempts: defaultMaxRetries,
    backoff: 'exponential',
    baseDelayMs: retryBackoffBaseMs,
    maxDelayMs: retryBackoffMaxMs,
  });

  interface DeliveryPlane {
    db: PostgresJsDatabase;
    idempotency: IdempotencyService;
  }

  /**
   * The envelope's data plane for one delivery, taken on first use and held (leased, when
   * the resolver supports it) until `release()` at the end of the delivery, so the consumers
   * and the idempotency and dead-letter writes after them run on a plane that stays open.
   */
  function deliveryPlane(envelope: EventEnvelope): {
    get(): Promise<DeliveryPlane>;
    release(): void;
  } {
    let lease: DataPlaneLease | undefined;
    let plane: Promise<DeliveryPlane> | undefined;
    return {
      get() {
        if (!resolver || !envelope.tenantId) return Promise.resolve({ db, idempotency });
        const tenantId = envelope.tenantId;
        plane ??= acquireDataPlane(resolver, tenantId, { purpose: 'background' }).then(
          (acquired) => {
            lease = acquired;
            return {
              db: acquired.handle.db,
              idempotency: createIdempotencyService(acquired.handle.db),
            };
          },
        );
        return plane;
      },
      release() {
        lease?.release();
      },
    };
  }

  /** Persist a dead letter on `planeDb` (the envelope's data plane), then announce it. */
  async function deadLetter(
    planeDb: PostgresJsDatabase,
    envelope: EventEnvelope,
    consumerId: string | undefined,
    attempts: number,
    reason: EventDeadLetterInfo['reason'],
    lastError: string,
  ): Promise<void> {
    const deadLetterId = randomUUID();
    await planeDb.insert(deadLetterTable).values({
      id: deadLetterId,
      eventId: envelope.id,
      eventType: envelope.eventType,
      payload: (envelope.payload ?? {}) as any,
      consumerId,
      lastError,
      retryCount: String(attempts),
      metadata: {
        correlationId: envelope.correlationId,
        causationId: envelope.causationId,
        actor: envelope.actor,
        tenantId: envelope.tenantId,
        reason,
      },
    });
    const info: EventDeadLetterInfo = {
      deadLetterId,
      eventId: envelope.id,
      eventType: envelope.eventType,
      consumerId,
      attempts,
      reason,
      tenantId: envelope.tenantId,
    };
    metrics?.eventFailed.inc({ consumer: consumerId ?? 'unrouted' });
    await recordPipelineAudit(audit, logger, 'event.consumer.dead_lettered', {
      ...info,
      outcome: 'failure',
    });
    (logger ?? console).error('Event delivery dead-lettered', { ...info });
    try {
      await config.onEventDeadLetter?.(info);
    } catch {
      (logger ?? console).error('Event dead-letter notification failed', {
        deadLetterId,
        eventId: envelope.id,
      });
    }
  }

  let stopController = new AbortController();

  function sleep(ms: number): Promise<void> {
    if (stopController.signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        stopController.signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      stopController.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Deliveries being handled now, each with the controller that abandons it. */
  const activeDeliveries = new Set<{ controller: AbortController; eventId: string }>();
  /** Per-(eventId, consumerId) tail promises serializing concurrent duplicate deliveries. */
  const inFlightByKey = new Map<string, Promise<void>>();
  /** Settles when each delivery's own work (including an abandoned handler) returns. */
  const handling = new Set<Promise<void>>();

  /**
   * Settle with `work`, or reject with the abort reason as soon as `signal` fires — so an
   * abandoned delivery settles (and the queue stops waiting on it) even when its handler
   * never returns.
   */
  function settleOrAbandon(work: Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (err: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  /**
   * Deliver one envelope. The work runs under a per-delivery AbortSignal (passed to each
   * consumer as `delivery.signal`). When the worker abandons it at shutdown
   * ({@link abandonActive}), this rejects at once with `DeliveryAbandonedError`, so a durable
   * queue does not acknowledge the message, and the background work is fenced: it never marks
   * the event processed, dead-letters it, retries it or writes delivery audit rows.
   */
  async function deliver(envelope: EventEnvelope): Promise<void> {
    const controller = new AbortController();
    const entry = { controller, eventId: envelope.id };
    activeDeliveries.add(entry);
    const work = deliverUnderSignal(envelope, controller.signal);
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    handling.add(settled);
    void settled.finally(() => handling.delete(settled));
    try {
      await settleOrAbandon(work, controller.signal);
    } finally {
      activeDeliveries.delete(entry);
    }
  }

  async function deliverUnderSignal(envelope: EventEnvelope, signal: AbortSignal): Promise<void> {
    const planes = deliveryPlane(envelope);
    try {
      await deliverOn(envelope, planes.get, signal);
    } finally {
      planes.release();
    }
  }

  async function deliverOn(
    envelope: EventEnvelope,
    planeFor: () => Promise<DeliveryPlane>,
    signal: AbortSignal,
  ): Promise<void> {
    /** Throws the abandonment reason once the delivery is abandoned; nothing is written after. */
    const assertLive = (): void => {
      if (signal.aborted) throw signal.reason;
    };
    const matched = consumers.getConsumers(envelope.eventType, envelope.version);
    const deliveryStarted = Date.now();

    if (matched.length === 0) {
      metrics?.eventUnrouted?.inc();
      const ignored = config.ignoredEventTypes?.includes(envelope.eventType) === true;
      await recordPipelineAudit(audit, logger, 'event.consumer.unrouted', {
        eventId: envelope.id,
        eventType: envelope.eventType,
        ignored,
        outcome: 'failure',
      });
      (logger ?? console).warn('Event has no matching local consumer', {
        eventId: envelope.id,
        eventType: envelope.eventType,
        ignored,
      });
      if (!ignored && config.unrouted !== 'acknowledge') {
        const plane = await planeFor();
        await deadLetter(
          plane.db,
          envelope,
          undefined,
          0,
          'unrouted',
          'No matching local consumer',
        );
      }
      return;
    }

    const plane = await planeFor();
    async function deliverToConsumer(consumer: (typeof matched)[number]): Promise<void> {
      const dedupeKey = `${envelope.id}\0${consumer.id}`;
      const previous = inFlightByKey.get(dedupeKey);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous
        ? previous.then(
            () => gate,
            () => gate,
          )
        : gate;
      inFlightByKey.set(dedupeKey, tail);

      try {
        if (previous) {
          await previous.catch(() => undefined);
          assertLive();
        }

        // A consumer skipped by subscription policy is not unrouted: no dead letter.
        const policyAllowed = await resolveConsumerDeliveryPolicy(consumer, envelope);
        const subscription = evaluateEventSubscriptionDelivery({
          active: consumer.active,
          policyAllowed,
        });
        if (!subscription.deliver) {
          await recordPipelineAudit(audit, logger, 'event.consumer.skipped', {
            eventId: envelope.id,
            eventType: envelope.eventType,
            consumerId: consumer.id,
            capabilityVersion: consumer.capabilityVersion,
            tenantId: envelope.tenantId,
            reason: subscription.reason,
          });
          return;
        }

        const policy = resolveRetryPolicy(consumer.retry, {
          ...defaults,
          maxAttempts: consumer.maxRetries ?? defaults.maxAttempts,
        });
        const maxRetries = policy.maxAttempts;

        // Idempotency guard
        const alreadyProcessed = await plane.idempotency.isProcessed(envelope.id, consumer.id);
        assertLive();
        if (alreadyProcessed) return;

        let lastError: string | undefined;
        let attempt = 0;
        let succeeded = false;
        let permanent = false;
        let skipJobDeadLetter = false;

        while (attempt < maxRetries && !succeeded) {
          attempt++;
          // No outcome yet: audit outcomes are `success | failure | denied`
          await recordPipelineAudit(audit, logger, 'event.consumer.attempt', {
            eventId: envelope.id,
            eventType: envelope.eventType,
            consumerId: consumer.id,
            attempt,
            tenantId: envelope.tenantId,
          });
          assertLive();
          try {
            await consumer.handler(envelope, { signal });
            assertLive();
            succeeded = true;
          } catch (err) {
            // Abandoned at shutdown: not a failure — no retry, no dead letter, no ack.
            if (signal.aborted) throw signal.reason;
            if (isDeferredDelivery(err)) throw err;
            lastError = err instanceof Error ? err.message : String(err);
            skipJobDeadLetter = Boolean(
              (err as { metadata?: { skipJobDeadLetter?: boolean } })?.metadata?.skipJobDeadLetter,
            );
            permanent = isPermanentFailure(err);
            if (permanent) break;
            if (attempt < maxRetries) {
              await sleep(retryDelay(policy, attempt));
              if (stopController.signal.aborted) {
                // Worker shutting down during backoff: throw so queue retains delivery for redelivery.
                throw err;
              }
            }
          }
        }

        assertLive();
        if (succeeded) {
          await plane.idempotency.markProcessed(envelope.id, consumer.id);
          metrics?.eventDelivered.inc({ consumer: consumer.id });
          metrics?.eventDeliveryDuration.observe(Date.now() - deliveryStarted, {
            consumer: consumer.id,
            outcome: 'delivered',
          });
          await recordPipelineAudit(audit, logger, 'event.consumer.delivered', {
            eventId: envelope.id,
            eventType: envelope.eventType,
            consumerId: consumer.id,
            tenantId: envelope.tenantId,
            outcome: 'success',
          });
        } else {
          await deadLetter(
            plane.db,
            envelope,
            consumer.id,
            attempt,
            permanent ? 'permanent' : 'exhausted',
            lastError ?? 'Unknown error',
          );
          metrics?.eventDeliveryDuration.observe(Date.now() - deliveryStarted, {
            consumer: consumer.id,
            outcome: 'failed',
          });

          if (consumer.id.startsWith('job:') && !skipJobDeadLetter) {
            const payload = envelope.payload as Partial<JobQueuePayload> | null | undefined;
            if (
              typeof payload?.jobExecutionId === 'string' &&
              UUID_PATTERN.test(payload.jobExecutionId)
            ) {
              const jobIdParts = consumer.id.split(':');
              const expectedCapability =
                consumer.jobCapability ??
                (jobIdParts.length === 3 && jobIdParts[1] && jobIdParts[2]
                  ? { domain: jobIdParts[1], name: jobIdParts[2] }
                  : undefined);
              // Never issue an unfenced markDeadLettered update if the owning capability cannot
              // be determined (e.g., ambiguous colon-containing consumer ID without jobCapability).
              if (expectedCapability) {
                const error = {
                  code: 'delivery_exhausted',
                  message: lastError ?? 'Job delivery exhausted retries',
                };
                // The envelope's plane first; a tenant job written on the pool (the job consumer
                // reads the pool) is marked there instead.
                const marked = await createJobService(plane.db).markDeadLettered(
                  payload.jobExecutionId,
                  error,
                  expectedCapability,
                );
                if (!marked && plane.db !== db) {
                  await createJobService(db).markDeadLettered(
                    payload.jobExecutionId,
                    error,
                    expectedCapability,
                  );
                }
              }
            }
          }
        }
      } finally {
        release();
        if (inFlightByKey.get(dedupeKey) === tail) {
          inFlightByKey.delete(dedupeKey);
        }
      }
    }

    // Deliver matched consumers sequentially by default so concurrency=1 never
    // fans out multiple transactional handlers onto the same DB connection pool
    // simultaneously (each transactional handler holds one pool connection while
    // outer audit/emit writes borrow a second). Callers may opt into bounded
    // fan-out via `consumerConcurrency > 1`.
    const rejections: unknown[] = [];
    if (consumerConcurrency === 1 || matched.length === 1) {
      for (const consumer of matched) await deliverToConsumer(consumer);
    } else {
      let nextIdx = 0;
      const workerCount = Math.min(consumerConcurrency, matched.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextIdx < matched.length) {
            const consumer = matched[nextIdx++];
            if (!consumer) break;
            try {
              await deliverToConsumer(consumer);
            } catch (err) {
              rejections.push(err);
            }
          }
        }),
      );
      const abandoned = rejections.find((reason) => signal.aborted && reason === signal.reason);
      if (abandoned !== undefined) throw abandoned;
    }
    if (rejections.length === 1) {
      throw rejections[0];
    }
    if (rejections.length > 1) {
      const deferred = rejections.find((reason) => isDeferredDelivery(reason));
      if (deferred !== undefined) throw deferred;
      throw new AggregateError(
        rejections,
        `Event delivery failed for ${rejections.length} consumers`,
      );
    }
  }

  return {
    /** Process a single envelope (useful for testing) */
    deliver,

    /** Start subscribing to the queue */
    start(): void {
      if (unsubscribe) return;
      if (stopController.signal.aborted) {
        stopController = new AbortController();
      }
      unsubscribe = queue.subscribe(deliver);
    },

    /**
     * Worker shutdown: abort every delivery still being handled with a
     * `DeliveryAbandonedError` (its `delivery.signal`). Each settles at once without being
     * acknowledged, so a durable queue redelivers it after the visibility timeout; whatever
     * its handler does later is fenced (no processed mark, dead letter, retry or audit).
     * Returns the abandoned event IDs.
     */
    abandonActive(): string[] {
      const abandoned: string[] = [];
      for (const { controller, eventId } of activeDeliveries) {
        abandoned.push(eventId);
        if (!controller.signal.aborted) {
          controller.abort(new DeliveryAbandonedError(eventId));
        }
      }
      return abandoned;
    },

    /** Deliveries still running (settles when each one's work returns, even if abandoned). */
    inFlight(): Promise<void>[] {
      return [...handling];
    },

    /** Stop the worker */
    stop(): void {
      stopController.abort();
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    },

    get isRunning(): boolean {
      return unsubscribe !== null;
    },
  };
}
