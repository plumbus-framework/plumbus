import { z } from 'zod';
import { type RetryPolicy, resolveRetryPolicy } from '../config/index.js';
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
  /** Structured capability identity for job consumers (`job:<domain>:<name>`), used to fence dead-letter updates. */
  jobCapability?: { domain: string; name: string };
}

const ConstraintOp = {
  Any: 0,
  Exact: 1,
  Ge: 2,
  Le: 3,
  Gt: 4,
  Lt: 5,
} as const;

type ConstraintOp = (typeof ConstraintOp)[keyof typeof ConstraintOp];

interface CompiledVersionConstraint {
  readonly op: ConstraintOp;
  readonly target: number;
}

interface CompiledConsumerEntry {
  readonly consumer: EventConsumer;
  constraint: string | undefined;
  op: ConstraintOp;
  target: number;
}

const GE_PATTERN = /^>=(\d+)$/;
const LE_PATTERN = /^<=(\d+)$/;
const GT_PATTERN = /^>(\d+)$/;
const LT_PATTERN = /^<(\d+)$/;

/**
 * Pre-compile a version constraint into a numeric comparator or exact string matcher.
 * Supports: exact match ("1"), >=N (">=2"), <=N, >N, <N; any unrecognized syntax
 * falls back to exact string equality, preserving historical matching semantics.
 */
function compileVersionConstraint(constraint: string | undefined): CompiledVersionConstraint {
  if (!constraint) {
    return { op: ConstraintOp.Any, target: 0 };
  }

  const geMatch = GE_PATTERN.exec(constraint);
  if (geMatch?.[1]) return { op: ConstraintOp.Ge, target: parseInt(geMatch[1], 10) };

  const leMatch = LE_PATTERN.exec(constraint);
  if (leMatch?.[1]) return { op: ConstraintOp.Le, target: parseInt(leMatch[1], 10) };

  const gtMatch = GT_PATTERN.exec(constraint);
  if (gtMatch?.[1]) return { op: ConstraintOp.Gt, target: parseInt(gtMatch[1], 10) };

  const ltMatch = LT_PATTERN.exec(constraint);
  if (ltMatch?.[1]) return { op: ConstraintOp.Lt, target: parseInt(ltMatch[1], 10) };

  return { op: ConstraintOp.Exact, target: 0 };
}

/**
 * Registry that holds all registered event consumers,
 * indexed by event type for efficient routing during delivery.
 */
export class ConsumerRegistry {
  private consumers = new Map<string, CompiledConsumerEntry[]>();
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

    const compiled = compileVersionConstraint(consumer.versionConstraint);
    const entry: CompiledConsumerEntry = {
      consumer,
      constraint: consumer.versionConstraint,
      op: compiled.op,
      target: compiled.target,
    };

    for (const eventType of consumer.eventTypes) {
      let existing = this.consumers.get(eventType);
      if (!existing) {
        existing = [];
        this.consumers.set(eventType, existing);
      }
      existing.push(entry);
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
    const entries = this.consumers.get(eventType);
    if (!entries || entries.length === 0) return [];

    if (!version) {
      const all = new Array<EventConsumer>(entries.length);
      for (let i = 0; i < entries.length; i += 1) {
        all[i] = (entries[i] as CompiledConsumerEntry).consumer;
      }
      return all;
    }

    const parsedVersion = parseInt(version, 10);
    const isNumeric = !Number.isNaN(parsedVersion);
    const matched: EventConsumer[] = [];

    if (isNumeric) {
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i] as CompiledConsumerEntry;
        // Guard against callers mutating `consumer.versionConstraint` after registration.
        if (entry.constraint !== entry.consumer.versionConstraint) {
          const recompiled = compileVersionConstraint(entry.consumer.versionConstraint);
          entry.constraint = entry.consumer.versionConstraint;
          entry.op = recompiled.op;
          entry.target = recompiled.target;
        }
        let ok: boolean;
        switch (entry.op) {
          case ConstraintOp.Any:
            ok = true;
            break;
          case ConstraintOp.Exact:
            ok = version === entry.constraint;
            break;
          case ConstraintOp.Ge:
            ok = parsedVersion >= entry.target;
            break;
          case ConstraintOp.Le:
            ok = parsedVersion <= entry.target;
            break;
          case ConstraintOp.Gt:
            ok = parsedVersion > entry.target;
            break;
          case ConstraintOp.Lt:
            ok = parsedVersion < entry.target;
            break;
        }
        if (ok) {
          matched.push(entry.consumer);
        }
      }
    } else {
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i] as CompiledConsumerEntry;
        if (entry.constraint !== entry.consumer.versionConstraint) {
          const recompiled = compileVersionConstraint(entry.consumer.versionConstraint);
          entry.constraint = entry.consumer.versionConstraint;
          entry.op = recompiled.op;
          entry.target = recompiled.target;
        }
        if (entry.op === ConstraintOp.Any || version === entry.constraint) {
          matched.push(entry.consumer);
        }
      }
    }

    return matched;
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
