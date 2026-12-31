// ── Events Module ──
// Async event system: registry, emitter, consumer registry, outbox pattern,
// idempotency, queues (in-memory + Redis), dispatcher, and worker.
// Implements at-least-once delivery via the outbox pattern.
//
// Key exports: createEventEmitter, EventRegistry, ConsumerRegistry, createOutboxDispatcher

export type {
  EventConsumer,
  EventConsumerHandler,
  EventDeliveryControl,
} from './consumer-registry.js';
// ── Consumer Registry ──
export { ConsumerRegistry } from './consumer-registry.js';
export type {
  EventDeadLetterFilter,
  ResolveEventDeadLetterOptions,
} from './dead-letter-resolution.js';
// ── Dead-letter resolution ──
export {
  EventDeadLetterResolution,
  resolveEventDeadLetter,
  resolveEventDeadLetters,
} from './dead-letter-resolution.js';
export type { DispatcherConfig } from './dispatcher.js';
// ── Dispatcher ──
export { createOutboxDispatcher } from './dispatcher.js';
export type { EventEmitterConfig } from './emitter.js';
// ── Event Emitter ──
export { createEventEmitter } from './emitter.js';
export type { IdempotencyService } from './idempotency.js';
// ── Idempotency ──
export { createIdempotencyService } from './idempotency.js';
// ── Outbox Tables ──
export { deadLetterTable, idempotencyTable, outboxTable } from './outbox.js';
export type {
  EventQueue,
  PublishManyOptions,
  RedisClient,
  RedisQueueConfig,
  RedisQueueOptions,
  RedisQueueTarget,
} from './queue.js';
// ── Queue ──
export {
  createInMemoryQueue,
  createRedisQueue,
  getAttemptedPublishCount,
  getConfirmedPublishedCount,
  getRedisQueueTarget,
  isAmbiguousPublishError,
  QueueBatchPublishError,
} from './queue.js';
// ── Event Registry ──
export { EventRegistry } from './registry.js';
export type {
  EventSubscriptionBinding,
  EventSubscriptionDecision,
  EventSubscriptionSkipReason,
} from './subscription.js';
// ── Subscription policy ──
export { evaluateEventSubscriptionDelivery } from './subscription.js';
export type { EventDeadLetterInfo, EventDeliveryOptions, WorkerConfig } from './worker.js';
// ── Worker ──
export { createEventWorker } from './worker.js';
