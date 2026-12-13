// ── Events Module ──
// Async event system: registry, emitter, consumer registry, outbox pattern,
// idempotency, queues (in-memory + Redis), dispatcher, and worker.
// Implements at-least-once delivery via the outbox pattern.
//
// Key exports: createEventEmitter, EventRegistry, ConsumerRegistry, createOutboxDispatcher

// ── Event Registry ──
export { EventRegistry } from './registry.js';

// ── Event Emitter ──
export { createEventEmitter } from './emitter.js';
export type { EventEmitterConfig } from './emitter.js';

// ── Consumer Registry ──
export { ConsumerRegistry } from './consumer-registry.js';
export type {
  EventConsumer,
  EventConsumerHandler,
  EventDeliveryControl,
} from './consumer-registry.js';

// ── Outbox Tables ──
export { deadLetterTable, idempotencyTable, outboxTable } from './outbox.js';

// ── Dead-letter resolution ──
export {
  EventDeadLetterResolution,
  resolveEventDeadLetter,
  resolveEventDeadLetters,
} from './dead-letter-resolution.js';
export type { EventDeadLetterFilter } from './dead-letter-resolution.js';
export type { ResolveEventDeadLetterOptions } from './dead-letter-resolution.js';

// ── Idempotency ──
export { createIdempotencyService } from './idempotency.js';
export type { IdempotencyService } from './idempotency.js';

// ── Queue ──
export { createInMemoryQueue, createRedisQueue } from './queue.js';
export type { EventQueue, RedisClient, RedisQueueConfig } from './queue.js';

// ── Dispatcher ──
export { createOutboxDispatcher } from './dispatcher.js';
export type { DispatcherConfig } from './dispatcher.js';

// ── Worker ──
export { createEventWorker } from './worker.js';
export type { EventDeadLetterInfo, EventDeliveryOptions, WorkerConfig } from './worker.js';

export { evaluateEventSubscriptionDelivery } from './subscription.js';
export type {
  EventSubscriptionBinding,
  EventSubscriptionDecision,
  EventSubscriptionSkipReason,
} from './subscription.js';
