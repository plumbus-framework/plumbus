import { z } from 'zod';
import { resolveRetryPolicy, type RetryPolicy } from '../config/index.js';
import { DataValidationError } from '../errors/index.js';
import type { EventEnvelope } from '../types/event.js';

/** Per-delivery controls the event worker hands to a consumer. */
export interface EventDeliveryControl {
  /**
   * Aborted with a `DeliveryAbandonedError` when the worker shuts down before this
   * delivery finishes. Pass it to cancelable work; whatever the handler does after it
   * fires is discarded (the delivery is not acknowledged and will be redelivered).
   */
  signal: AbortSignal;
}

/**
 * A consumer function that handles a delivered event.
 */
export type EventConsumerHandler = (
  envelope: EventEnvelope,
  delivery?: EventDeliveryControl,
) => Promise<void>;

export interface EventConsumer {
  /** Unique identifier for this consumer (used for idempotency tracking) */
  id: string;
  /** Event type(s) this consumer subscribes to */
  eventTypes: string[];
  /** Optional version constraint (e.g. "1", ">=2") */
  versionConstraint?: string;
  /** Capability version this consumer is bound to (subscription pin). */
  capabilityVersion?: string;
  /** Inactive subscriptions skip delivery. Default true. */
  active?: boolean;
  /** Policy check on delivery; false skips without dead-letter. */
  checkDeliveryPolicy?: (envelope: EventEnvelope) => boolean | Promise<boolean>;
  /** The handler function */
  handler: EventConsumerHandler;
  /** Max retry attempts before dead-lettering (default: 3) */
  maxRetries?: number;
  retry?: RetryPolicy;
}

/**
 * Registry that holds all registered event consumers,
 * indexed by event type for efficient routing during delivery.
 */
export class ConsumerRegistry {
  private consumers = new Map<string, EventConsumer[]>();
  private consumersById = new Map<string, EventConsumer>();

  /**
   * Register an event consumer. Throws on duplicate consumer ID.
   */
  register(consumer: EventConsumer): void {
    if (
      consumer.maxRetries !== undefined &&
      !z.number().int().positive().safeParse(consumer.maxRetries).success
    )
      throw new DataValidationError('maxRetries must be a positive total attempt count');
    if (consumer.maxRetries !== undefined && consumer.retry?.maxAttempts !== undefined)
      throw new DataValidationError('Use maxRetries or retry.maxAttempts, not both');
    resolveRetryPolicy(consumer.retry, {
      maxAttempts: consumer.maxRetries ?? 3,
      backoff: 'exponential',
      baseDelayMs: 100,
      maxDelayMs: 5000,
    });
    if (this.consumersById.has(consumer.id)) {
      throw new Error(`Event consumer "${consumer.id}" is already registered`);
    }
    this.consumersById.set(consumer.id, consumer);

    for (const eventType of consumer.eventTypes) {
      const existing = this.consumers.get(eventType) ?? [];
      existing.push(consumer);
      this.consumers.set(eventType, existing);
    }
  }

  /**
   * Register multiple consumers at once.
   */
  registerAll(consumers: EventConsumer[]): void {
    for (const consumer of consumers) {
      this.register(consumer);
    }
  }

  /**
   * Get all consumers subscribed to an event type.
   * Optionally filters by version constraint match.
   */
  getConsumers(eventType: string, version?: string): EventConsumer[] {
    const consumers = this.consumers.get(eventType) ?? [];
    if (!version) return consumers;

    return consumers.filter((c) => {
      if (!c.versionConstraint) return true;
      return matchesVersion(version, c.versionConstraint);
    });
  }

  /**
   * Get a specific consumer by ID.
   */
  getById(id: string): EventConsumer | undefined {
    return this.consumersById.get(id);
  }

  /**
   * Get all registered consumers.
   */
  getAll(): EventConsumer[] {
    return Array.from(this.consumersById.values());
  }
}

/**
 * Simple version constraint matcher.
 * Supports: exact match ("1"), >=N (">=2"), <=N, >N, <N.
 */
function matchesVersion(version: string, constraint: string): boolean {
  const v = parseInt(version, 10);
  if (Number.isNaN(v)) return version === constraint;

  const geMatch = constraint.match(/^>=(\d+)$/);
  if (geMatch?.[1]) return v >= parseInt(geMatch[1], 10);

  const leMatch = constraint.match(/^<=(\d+)$/);
  if (leMatch?.[1]) return v <= parseInt(leMatch[1], 10);

  const gtMatch = constraint.match(/^>(\d+)$/);
  if (gtMatch?.[1]) return v > parseInt(gtMatch[1], 10);

  const ltMatch = constraint.match(/^<(\d+)$/);
  if (ltMatch?.[1]) return v < parseInt(ltMatch[1], 10);

  return version === constraint;
}
