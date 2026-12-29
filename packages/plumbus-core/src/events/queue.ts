import { z } from 'zod';
import { DataInternalError, DataValidationError } from '../errors/index.js';
import type { LoggerService } from '../types/context.js';
import type { EventEnvelope } from '../types/event.js';

/** Options for `EventQueue.publishMany`. */
export interface PublishManyOptions {
  /**
   * Checked before each chunk is sent. When it returns `false`, the queue sends
   * nothing more and throws `QueueBatchPublishError` with
   * `attemptedCount === publishedCount`, so the caller can finalize the confirmed
   * prefix and release the rest untouched. Dispatchers use it to stop on shutdown
   * or when their claim lease is about to expire.
   */
  shouldContinue?: () => boolean;
}

/**
 * Abstract queue interface for publishing and consuming event envelopes.
 * Implementations can back this with in-memory arrays (dev/test),
 * Redis/BullMQ, SQS, etc.
 */
export interface EventQueue {
  /** Whether the queue persists messages and redelivers unacknowledged work (e.g. Redis). */
  readonly durable?: boolean;
  /** Enqueue an event for delivery to consumers */
  publish(envelope: EventEnvelope): Promise<void>;
  /** Optional batched enqueue for multiple events in a single round-trip, preserving FIFO order */
  publishMany?(envelopes: EventEnvelope[], options?: PublishManyOptions): Promise<void>;
  /** Subscribe to incoming events. Returns an unsubscribe function. */
  subscribe(handler: (envelope: EventEnvelope) => Promise<void>): () => void;
  /** Drain / shutdown the queue gracefully */
  close(): Promise<void>;
}

/**
 * Thrown by batched queue publish implementations (such as `RedisQueue.publishMany`)
 * when a multi-chunk publish fails partway through, carrying the exact count of
 * leading envelopes already confirmed by the broker so callers never republish them,
 * plus the attempted chunk boundary (`attemptedCount`) so unattempted tail chunks
 * are never penalized or dead-lettered.
 */
export class QueueBatchPublishError extends DataInternalError {
  readonly publishedCount: number;
  readonly attemptedCount?: number;
  override readonly cause: unknown;

  constructor(message: string, publishedCount: number, cause: unknown, attemptedCount?: number) {
    super(message, {
      publishedCount,
      ...(attemptedCount !== undefined ? { attemptedCount } : {}),
    });
    this.name = 'QueueBatchPublishError';
    this.publishedCount = publishedCount;
    this.attemptedCount = attemptedCount;
    this.cause = cause;
  }
}

export function safeErrorMessage(cause: unknown, fallback = 'Batch publish failed'): string {
  if (cause instanceof Error) {
    try {
      return typeof cause.message === 'string' ? cause.message : fallback;
    } catch {
      return fallback;
    }
  }
  try {
    return String(cause);
  } catch {
    return fallback;
  }
}

function batchPublishFailure(
  cause: unknown,
  publishedCount: number,
  attemptedCount: number,
): QueueBatchPublishError {
  return new QueueBatchPublishError(safeErrorMessage(cause), publishedCount, cause, attemptedCount);
}

/** Stop a batch between chunks: everything sent is confirmed, nothing else was attempted. */
function assertBatchMayContinue(
  options: PublishManyOptions | undefined,
  publishedCount: number,
): void {
  if (!options?.shouldContinue || options.shouldContinue()) return;
  throw new QueueBatchPublishError(
    'Batch publish stopped before the remaining envelopes were attempted',
    publishedCount,
    undefined,
    publishedCount,
  );
}

/**
 * Extract the number of leading envelopes confirmed as published before a
 * `publishMany` error occurred (0 when unknown or nothing was confirmed).
 */
export function getConfirmedPublishedCount(err: unknown, total: number): number {
  if (err && typeof err === 'object') {
    const count = safeReadProp(err as Record<string, unknown>, 'publishedCount');
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) {
      return Math.min(total, Math.floor(count));
    }
  }
  return 0;
}

/**
 * Extract the total number of leading envelopes attempted by `publishMany`
 * before an error occurred (always clamped to `[confirmedCount, total]`).
 * Defaults to `total` when the error does not report a chunk boundary.
 */
export function getAttemptedPublishCount(
  err: unknown,
  total: number,
  confirmedCount: number,
): number {
  const minCount = Math.max(0, Math.min(total, Math.floor(confirmedCount)));
  if (err && typeof err === 'object') {
    const raw = safeReadProp(err as Record<string, unknown>, 'attemptedCount');
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return Math.max(minCount, Math.min(total, Math.floor(raw)));
    }
  }
  return total;
}

const AMBIGUOUS_PUBLISH_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ENETRESET',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const AMBIGUOUS_PUBLISH_NAMES = new Set([
  'AbortError',
  'TimeoutError',
  'SocketClosedUnexpectedlyError',
  'ConnectionTimeoutError',
  'DisconnectsClientError',
  'ClientClosedError',
  'MaxRetriesPerRequestError',
]);

const AMBIGUOUS_PUBLISH_MESSAGE =
  /\b(timed?\s*out|timeout|econnreset|etimedout|esockettimedout|econnaborted|epipe|socket\s+closed|connection\s+(lost|closed|reset|dropped|terminated|broken)|broken\s+pipe|network\s+error)\b/i;

function safeReadProp(record: Record<string, unknown>, key: string): unknown {
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

/**
 * True when a batch publish failure is an ambiguous transport/timeout error where
 * the broker may already have received the failing chunk (or the connection died
 * mid-flight). Callers should back off and retry unresolved items rather than
 * blindly replaying per-row publishes across the whole batch.
 */
export function isAmbiguousPublishError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current != null; depth++) {
    if (typeof current === 'object') {
      const record = current as Record<string, unknown>;
      const code = safeReadProp(record, 'code');
      if (typeof code === 'string' && AMBIGUOUS_PUBLISH_CODES.has(code)) {
        return true;
      }
      const errno = safeReadProp(record, 'errno');
      if (typeof errno === 'string' && AMBIGUOUS_PUBLISH_CODES.has(errno)) {
        return true;
      }
      const name = safeReadProp(record, 'name');
      if (typeof name === 'string' && AMBIGUOUS_PUBLISH_NAMES.has(name)) {
        return true;
      }
      const message = safeReadProp(record, 'message');
      if (typeof message === 'string' && AMBIGUOUS_PUBLISH_MESSAGE.test(message)) {
        return true;
      }
      current = safeReadProp(record, 'cause');
    } else if (typeof current === 'string') {
      return AMBIGUOUS_PUBLISH_MESSAGE.test(current);
    } else {
      break;
    }
  }
  return false;
}

/**
 * Simple in-memory queue for development and testing.
 * Events are delivered asynchronously to all subscribers.
 */
export function createInMemoryQueue(): EventQueue {
  const subscribers: Array<(envelope: EventEnvelope) => Promise<void>> = [];
  let closed = false;
  const pending = new Set<Promise<void>>();

  /** Throws only when a subscriber throws synchronously; rejections are left to the worker. */
  function deliver(envelope: EventEnvelope): void {
    for (const handler of subscribers) {
      const p = Promise.resolve(handler(envelope))
        .catch(() => {
          /* delivery errors handled by worker */
        })
        .finally(() => {
          pending.delete(p);
        });
      pending.add(p);
    }
  }

  return {
    durable: false,

    async publish(envelope: EventEnvelope): Promise<void> {
      if (closed) throw new Error('Queue is closed');
      deliver(envelope);
    },

    async publishMany(envelopes: EventEnvelope[], options?: PublishManyOptions): Promise<void> {
      if (closed) throw new Error('Queue is closed');
      for (const [index, envelope] of envelopes.entries()) {
        assertBatchMayContinue(options, index);
        try {
          deliver(envelope);
        } catch (err) {
          // Without the counts, callers would redeliver the envelopes before this
          // one and penalize the ones after it.
          throw batchPublishFailure(err, index, index + 1);
        }
      }
    },

    subscribe(handler: (envelope: EventEnvelope) => Promise<void>): () => void {
      if (closed) throw new Error('Queue is closed');
      subscribers.push(handler);
      return () => {
        const idx = subscribers.indexOf(handler);
        if (idx !== -1) subscribers.splice(idx, 1);
      };
    },

    async close(): Promise<void> {
      closed = true;
      await Promise.allSettled(pending);
      pending.clear();
      subscribers.length = 0;
    },
  };
}

// ── Redis Queue Adapter ──
// Uses Redis lists for durable, at-least-once event delivery.
// Compatible with BullMQ-style patterns but uses raw Redis commands
// for zero additional dependencies.

export interface RedisQueueConfig {
  /** Redis connection URL (e.g., redis://localhost:6379) */
  url?: string;
  /** Redis host (default: "localhost") */
  host?: string;
  /** Redis port (default: 6379) */
  port?: number;
  /** Redis password */
  password?: string;
  /** Queue key prefix (default: "plumbus:events") */
  prefix?: string;
  /** Poll interval in ms for subscriber polling (default: 1000) */
  pollIntervalMs?: number;
  /** Visibility timeout in seconds — how long a message is hidden after dequeue (default: 30) */
  visibilityTimeoutSec?: number;
  reclaimIntervalMs?: number;
  shutdownTimeoutMs?: number;
}

/** Minimal Redis client interface — compatible with ioredis and node-redis */
export interface RedisClient {
  lpush(key: string, ...values: string[]): Promise<number>;
  brpoplpush?(source: string, destination: string, timeout: number): Promise<string | null>;
  rpoplpush?(source: string, destination: string): Promise<string | null>;
  lrem(key: string, count: number, value: string): Promise<number>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
  llen?(key: string): Promise<number>;
  zadd?(key: string, score: number, member: string, options?: { nx?: boolean }): Promise<number>;
  zrangebyscore?(
    key: string,
    min: number,
    max: number,
    options?: { limit?: number },
  ): Promise<string[]>;
  zrem?(key: string, member: string): Promise<number>;
  zcard?(key: string): Promise<number>;
  zscore?(key: string, member: string): Promise<number | string | null>;
  ping?(): Promise<string>;
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  quit(): Promise<unknown>;
}

/** Metadata identifying the Redis client and pending list key backing a `createRedisQueue` instance. */
export interface RedisQueueTarget {
  readonly client: RedisClient;
  readonly prefix: string;
  readonly pendingKey: string;
}

const REDIS_QUEUE_TARGET = Symbol.for('plumbus.redisQueueTarget');

/** Return the underlying Redis target when `queue` was created by `createRedisQueue()`. */
export function getRedisQueueTarget(queue: EventQueue): RedisQueueTarget | undefined {
  return (queue as EventQueue & { [REDIS_QUEUE_TARGET]?: RedisQueueTarget })[REDIS_QUEUE_TARGET];
}

export interface RedisQueueOptions extends Partial<RedisQueueConfig> {
  /** When false, close() does not quit the shared Redis client (default: true). */
  ownsClient?: boolean;
  /** Maximum messages drained per poll tick while queue is non-empty (default: 50). */
  maxBatchPerTick?: number;
  /** Maximum messages claimed and delivered concurrently within a poll batch (default: 1). */
  concurrency?: number;
  logger?: Pick<LoggerService, 'error' | 'warn'>;
}

// Node timers silently clamp delays above 2^31 - 1 ms to 1 ms
// (TimeoutOverflowWarning), so the lease-renewal interval must never
// exceed the timer cap no matter how large the visibility timeout is.
const MAX_TIMER_INTERVAL_MS = 2 ** 31 - 1;

/**
 * Lease-renewal tick interval: one third of the visibility timeout, bounded
 * to Node's maximum timer delay. Huge "never reclaim" visibility timeouts
 * (multi-poller setups) renew at most once per ~24.8 days instead of
 * overflowing the timer and firing every 1 ms.
 */
export function leaseRenewalIntervalMs(visibilityTimeoutMs: number): number {
  return Math.min(Math.max(1, Math.floor(visibilityTimeoutMs / 3)), MAX_TIMER_INTERVAL_MS);
}

function unwrapEnvelope(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { envelope?: string };
    if (typeof parsed.envelope === 'string') {
      return parsed.envelope;
    }
  } catch {
    /* legacy */
  }
  return raw;
}

// All transitions validate key types before writing. Redis scripts are atomic,
// but do not roll back earlier writes if a later command fails.
const typeCheckHelper = `
local function assertKeyType(key, expected)
  local kind = redis.call('TYPE', key).ok
  if kind ~= 'none' and kind ~= expected then
    return redis.error_reply('Queue key must be a ' .. expected)
  end
  return nil
end
`;
export const RedisQueueScripts = {
  claim: `${typeCheckHelper}
if #KEYS == 2 then
  local err = assertKeyType(KEYS[1], 'list') or assertKeyType(KEYS[2], 'list')
  if err then return err end
  local raw = redis.call('LINDEX', KEYS[1], -1)
  if not raw then return nil end
  local clock = redis.call('TIME')
  local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
  local wrapped = cjson.encode({ envelope = raw, dequeuedAt = now, deliveryId = ARGV[2] })
  redis.call('LPUSH', KEYS[2], wrapped)
  redis.call('RPOP', KEYS[1])
  return wrapped
end
local err = assertKeyType(KEYS[1], 'list')
  or assertKeyType(KEYS[2], 'hash')
  or assertKeyType(KEYS[3], 'zset')
if err then return err end
local raw = redis.call('LINDEX', KEYS[1], -1)
if not raw then return nil end
local deliveryId = ARGV[2]
if not deliveryId or deliveryId == '' then
  return redis.error_reply('deliveryId is required')
end
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
redis.call('HSET', KEYS[2], deliveryId, raw)
redis.call('ZADD', KEYS[3], now, deliveryId)
redis.call('RPOP', KEYS[1])
return raw
`,
  claimBatch: `${typeCheckHelper}
if #KEYS == 2 then
  local err = assertKeyType(KEYS[1], 'list') or assertKeyType(KEYS[2], 'list')
  if err then return err end
  local count = tonumber(ARGV[1])
  if not count or count <= 0 then return {} end
  local clock = redis.call('TIME')
  local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
  local claimed = {}
  for i = 1, count do
    local raw = redis.call('LINDEX', KEYS[1], -1)
    if not raw then break end
    local wrapped = cjson.encode({ envelope = raw, dequeuedAt = now, deliveryId = ARGV[2] .. ':' .. i })
    redis.call('LPUSH', KEYS[2], wrapped)
    redis.call('RPOP', KEYS[1])
    claimed[#claimed + 1] = wrapped
  end
  return claimed
end
local err = assertKeyType(KEYS[1], 'list')
  or assertKeyType(KEYS[2], 'hash')
  or assertKeyType(KEYS[3], 'zset')
if err then return err end
local count = tonumber(ARGV[1])
if not count or count <= 0 then return {} end
local deliveryPrefix = ARGV[2]
if not deliveryPrefix or deliveryPrefix == '' then
  return redis.error_reply('deliveryId prefix is required')
end
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local claimed = {}
for i = 1, count do
  local raw = redis.call('LINDEX', KEYS[1], -1)
  if not raw then break end
  local deliveryId = deliveryPrefix .. ':' .. i
  redis.call('HSET', KEYS[2], deliveryId, raw)
  redis.call('ZADD', KEYS[3], now, deliveryId)
  redis.call('RPOP', KEYS[1])
  claimed[#claimed + 1] = raw
end
return claimed
`,
  ack: `${typeCheckHelper}
local err = assertKeyType(KEYS[1], 'hash') or assertKeyType(KEYS[2], 'zset')
if not err and KEYS[3] then err = assertKeyType(KEYS[3], 'list') end
if err then return err end
local deliveryId = ARGV[1]
if deliveryId and deliveryId ~= '' then
  local removedData = redis.call('HDEL', KEYS[1], deliveryId)
  local removedExp = redis.call('ZREM', KEYS[2], deliveryId)
  if removedData > 0 or removedExp > 0 then
    return 1
  end
end
if KEYS[3] and redis.call('LLEN', KEYS[3]) > 0 then
  local legacyTarget = ARGV[2]
  if legacyTarget and legacyTarget ~= '' then
    if redis.call('LREM', KEYS[3], 1, legacyTarget) > 0 then
      return 1
    end
  end
  if deliveryId and deliveryId ~= '' then
    local entries = redis.call('LRANGE', KEYS[3], 0, -1)
    for _, entry in ipairs(entries) do
      local ok, decoded = pcall(cjson.decode, entry)
      if ok and type(decoded) == 'table' and decoded.deliveryId == deliveryId then
        redis.call('LREM', KEYS[3], 1, entry)
        return 1
      end
    end
  end
end
return 0
`,
  nack: `${typeCheckHelper}
local err = assertKeyType(KEYS[1], 'hash')
  or assertKeyType(KEYS[2], 'zset')
  or assertKeyType(KEYS[3], 'list')
if not err and KEYS[4] then err = assertKeyType(KEYS[4], 'list') end
if err then return err end
local deliveryId = ARGV[1]
if deliveryId and deliveryId ~= '' then
  local raw = redis.call('HGET', KEYS[1], deliveryId)
  if raw then
    redis.call('LPUSH', KEYS[3], raw)
    redis.call('HDEL', KEYS[1], deliveryId)
    redis.call('ZREM', KEYS[2], deliveryId)
    return 1
  end
end
if KEYS[4] and redis.call('LLEN', KEYS[4]) > 0 then
  local legacyTarget = ARGV[2]
  local entries = redis.call('LRANGE', KEYS[4], 0, -1)
  for _, entry in ipairs(entries) do
    local matched = legacyTarget and legacyTarget ~= '' and entry == legacyTarget
    local ok = false
    local decoded = nil
    if not matched and deliveryId and deliveryId ~= '' then
      ok, decoded = pcall(cjson.decode, entry)
      if ok and type(decoded) == 'table' and decoded.deliveryId == deliveryId then
        matched = true
      end
    end
    if matched then
      if not ok then
        ok, decoded = pcall(cjson.decode, entry)
      end
      local payload = entry
      if ok and type(decoded) == 'table' and type(decoded.envelope) == 'string' then
        payload = decoded.envelope
      end
      redis.call('LPUSH', KEYS[3], payload)
      redis.call('LREM', KEYS[4], 1, entry)
      return 1
    end
  end
end
return 0
`,
  transfer: `${typeCheckHelper}
if #KEYS == 2 then
  local err = assertKeyType(KEYS[1], 'list') or assertKeyType(KEYS[2], 'list')
  if err then return err end
  for _, entry in ipairs(redis.call('LRANGE', KEYS[1], 0, -1)) do
    if entry == ARGV[1] then
      redis.call('LPUSH', KEYS[2], ARGV[2])
      redis.call('LREM', KEYS[1], 1, ARGV[1])
      return 1
    end
  end
  return 0
end
local err = assertKeyType(KEYS[1], 'hash')
  or assertKeyType(KEYS[2], 'zset')
  or assertKeyType(KEYS[3], 'list')
if not err and KEYS[4] then err = assertKeyType(KEYS[4], 'list') end
if err then return err end
local deliveryId = ARGV[1]
if deliveryId and deliveryId ~= '' and redis.call('HEXISTS', KEYS[1], deliveryId) == 1 then
  redis.call('LPUSH', KEYS[3], ARGV[2])
  redis.call('HDEL', KEYS[1], deliveryId)
  redis.call('ZREM', KEYS[2], deliveryId)
  return 1
end
if KEYS[4] and redis.call('LLEN', KEYS[4]) > 0 then
  local legacyTarget = ARGV[3]
  local entries = redis.call('LRANGE', KEYS[4], 0, -1)
  for _, entry in ipairs(entries) do
    local matched = legacyTarget and legacyTarget ~= '' and entry == legacyTarget
    if not matched and deliveryId and deliveryId ~= '' then
      local ok, decoded = pcall(cjson.decode, entry)
      if ok and type(decoded) == 'table' and decoded.deliveryId == deliveryId then
        matched = true
      end
    end
    if matched then
      redis.call('LPUSH', KEYS[3], ARGV[2])
      redis.call('LREM', KEYS[4], 1, entry)
      return 1
    end
  end
end
return 0
`,
  reclaim: `${typeCheckHelper}
local function reclaimLegacyList(legacyKey, pendingKey, now, timeout)
  if redis.call('LLEN', legacyKey) == 0 then
    return 0
  end
  local entries = redis.call('LRANGE', legacyKey, 0, -1)
  local kept = {}
  local moved = 0
  for _, entry in ipairs(entries) do
    local ok, decoded = pcall(cjson.decode, entry)
    local wrapped = ok and type(decoded) == 'table' and type(decoded.envelope) == 'string'
    local dequeuedAt = wrapped and tonumber(decoded.dequeuedAt) or 0
    if not dequeuedAt or dequeuedAt == 0 or now - dequeuedAt >= timeout then
      redis.call('LPUSH', pendingKey, wrapped and decoded.envelope or entry)
      moved = moved + 1
    else
      kept[#kept + 1] = entry
    end
  end
  if moved > 0 then
    redis.call('DEL', legacyKey)
    for i = 1, #kept, 100 do
      local last = math.min(i + 99, #kept)
      redis.call('RPUSH', legacyKey, unpack(kept, i, last))
    end
  end
  return moved
end
if #KEYS == 2 then
  local err = assertKeyType(KEYS[1], 'list') or assertKeyType(KEYS[2], 'list')
  if err then return err end
  local timeout = tonumber(ARGV[1])
  if not timeout then return redis.error_reply('timeout must be a number') end
  local clock = redis.call('TIME')
  local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
  return reclaimLegacyList(KEYS[1], KEYS[2], now, timeout)
end
local err = assertKeyType(KEYS[1], 'hash')
  or assertKeyType(KEYS[2], 'zset')
  or assertKeyType(KEYS[3], 'list')
if not err and KEYS[4] then err = assertKeyType(KEYS[4], 'list') end
if err then return err end
local timeout = tonumber(ARGV[1])
if not timeout then return redis.error_reply('timeout must be a number') end
local batchLimit = tonumber(ARGV[2])
if not batchLimit or batchLimit < 1 then
  batchLimit = 500
end
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local cutoff = now - timeout
local moved = 0
local expiredIds = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', cutoff, 'LIMIT', 0, batchLimit)
if #expiredIds > 0 then
  for i = 1, #expiredIds, 100 do
    local last = math.min(i + 99, #expiredIds)
    local chunkLen = last - i + 1
    local batchPayloads = redis.call('HMGET', KEYS[1], unpack(expiredIds, i, last))
    local toPush = {}
    for j = 1, chunkLen do
      local payload = batchPayloads[j]
      if payload ~= false and payload ~= nil then
        toPush[#toPush + 1] = payload
      end
    end
    if #toPush > 0 then
      redis.call('LPUSH', KEYS[3], unpack(toPush))
      moved = moved + #toPush
    end
    redis.call('HDEL', KEYS[1], unpack(expiredIds, i, last))
    redis.call('ZREM', KEYS[2], unpack(expiredIds, i, last))
  end
end
if KEYS[4] then
  moved = moved + reclaimLegacyList(KEYS[4], KEYS[3], now, timeout)
end
return moved
`,
  renew: `${typeCheckHelper}
if #KEYS == 1 then
  local err = assertKeyType(KEYS[1], 'list')
  if err then return err end
  for index, entry in ipairs(redis.call('LRANGE', KEYS[1], 0, -1)) do
    if entry == ARGV[1] then
      local ok, decoded = pcall(cjson.decode, entry)
      if not ok or type(decoded) ~= 'table' then return 0 end
      local clock = redis.call('TIME')
      decoded.dequeuedAt = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
      local renewed = cjson.encode(decoded)
      redis.call('LSET', KEYS[1], index - 1, renewed)
      return renewed
    end
  end
  return 0
end
local err = assertKeyType(KEYS[1], 'hash') or assertKeyType(KEYS[2], 'zset')
if not err and KEYS[3] then err = assertKeyType(KEYS[3], 'list') end
if err then return err end
local deliveryId = ARGV[1]
if deliveryId and deliveryId ~= ''
  and redis.call('HEXISTS', KEYS[1], deliveryId) == 1
  and redis.call('ZSCORE', KEYS[2], deliveryId) then
  local clock = redis.call('TIME')
  local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
  redis.call('ZADD', KEYS[2], now, deliveryId)
  return tostring(now)
end
if KEYS[3] and redis.call('LLEN', KEYS[3]) > 0 then
  local legacyTarget = ARGV[2]
  local entries = redis.call('LRANGE', KEYS[3], 0, -1)
  for index, entry in ipairs(entries) do
    local matched = legacyTarget and legacyTarget ~= '' and entry == legacyTarget
    local ok = false
    local decoded = nil
    if not matched and deliveryId and deliveryId ~= '' then
      ok, decoded = pcall(cjson.decode, entry)
      if ok and type(decoded) == 'table' and decoded.deliveryId == deliveryId then
        matched = true
      end
    end
    if matched then
      if not ok then
        ok, decoded = pcall(cjson.decode, entry)
      end
      if ok and type(decoded) == 'table' then
        local clock = redis.call('TIME')
        decoded.dequeuedAt = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
        local renewed = cjson.encode(decoded)
        redis.call('LSET', KEYS[3], index - 1, renewed)
        return renewed
      end
      return 0
    end
  end
end
return 0
`,
} as const;

const envelopeSchema = z.object({
  id: z.string().min(1),
  eventType: z.string().min(1),
  version: z.string().min(1),
  occurredAt: z.coerce.date(),
  actor: z.string().min(1),
  tenantId: z.string().optional(),
  correlationId: z.string(),
  causationId: z.string().optional(),
  payload: z.unknown(),
  metadata: z.record(z.unknown()).optional(),
});

/**
 * Create a Redis-backed event queue.
 *
 * Uses O(log M) in-flight tracking with zero-downtime rolling-upgrade support:
 * - Publish: LPUSH events to `${prefix}:pending`
 * - Claim: atomic Lua RPOP from `:pending` into `${prefix}:processing:data` (HASH)
 *   and `${prefix}:processing:exp` (ZSET scored by server claim/renewal time)
 * - Renew / Ack / Reclaim: O(log M) ZSET+HASH transitions with O(1) LLEN-gated
 *   drain of any legacy `${prefix}:processing` LIST entries left by older workers
 *
 * This provides at-least-once delivery with crash recovery:
 * if the consumer crashes, unacknowledged events remain in processing
 * and are reclaimed after the visibility timeout.
 */
export function createRedisQueue(client: RedisClient, config?: RedisQueueOptions): EventQueue {
  if (!client.eval) throw new DataValidationError('Redis queues require atomic script support');
  const evaluate = client.eval.bind(client);
  const prefix = config?.prefix ?? 'plumbus:events';
  const pollIntervalMs = config?.pollIntervalMs ?? 1000;
  const visibilityTimeoutMs = (config?.visibilityTimeoutSec ?? 30) * 1000;
  const reclaimIntervalMs = config?.reclaimIntervalMs ?? Math.min(visibilityTimeoutMs, 5000);
  const shutdownTimeoutMs = config?.shutdownTimeoutMs ?? 5000;
  const maxBatchPerTick = Math.max(1, Math.floor(config?.maxBatchPerTick ?? 50));
  if (
    config?.concurrency !== undefined &&
    (!Number.isFinite(config.concurrency) || config.concurrency < 1)
  ) {
    throw new DataValidationError('Queue concurrency must be a positive finite number');
  }
  const concurrency = Math.max(1, Math.floor(config?.concurrency ?? 1));
  for (const value of [pollIntervalMs, visibilityTimeoutMs, reclaimIntervalMs, shutdownTimeoutMs]) {
    if (!z.number().finite().positive().safeParse(value).success) {
      throw new DataValidationError('Queue timing values must be positive finite numbers');
    }
  }
  const ownsClient = config?.ownsClient ?? true;
  const logger = config?.logger ?? console;
  const queueKey = `${prefix}:pending`;
  const processingKey = `${prefix}:processing`;
  const processingDataKey = `${prefix}:processing:data`;
  const processingExpKey = `${prefix}:processing:exp`;
  const subscribers: Array<(envelope: EventEnvelope) => Promise<void>> = [];
  let closed = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let drainImmediate: ReturnType<typeof setImmediate> | undefined;
  let drainTimeout: ReturnType<typeof setTimeout> | undefined;
  let consecutiveDrains = 0;
  let activePoll: Promise<void> | undefined;
  const activeRenewals = new Set<ReturnType<typeof setInterval>>();
  let nextReclaim = 0;
  let lastErrorLog = -Infinity;
  let nextPoll = 0;
  let failures = 0;
  let closePromise: Promise<void> | undefined;

  function clearDrainTimers(): void {
    if (drainImmediate !== undefined) {
      clearImmediate(drainImmediate);
      drainImmediate = undefined;
    }
    if (drainTimeout !== undefined) {
      clearTimeout(drainTimeout);
      drainTimeout = undefined;
    }
  }

  function clearAllRenewals(): void {
    for (const timer of activeRenewals) {
      clearInterval(timer);
    }
    activeRenewals.clear();
  }

  function report(operation: string): void {
    failures++;
    nextPoll =
      Date.now() + Math.min(30000, Math.max(pollIntervalMs, 100) * 2 ** Math.min(failures - 1, 8));
    // Errors may contain application payloads or Redis credentials. Log identifiers only.
    if (Date.now() - lastErrorLog < 5000) return;
    lastErrorLog = Date.now();
    logger.error('Redis queue operation failed; delivery remains recoverable', {
      prefix,
      operation,
    });
  }

  async function recoverStaleProcessing(): Promise<void> {
    if (Date.now() < nextReclaim) return;
    nextReclaim = Date.now() + reclaimIntervalMs;
    await evaluate(RedisQueueScripts.reclaim, {
      keys: [processingDataKey, processingExpKey, queueKey, processingKey],
      arguments: [String(visibilityTimeoutMs)],
    });
  }

  interface ClaimedMessage {
    raw: string;
    deliveryId: string;
  }

  async function claimMessages(limit: number): Promise<ClaimedMessage[]> {
    if (limit <= 1) {
      const deliveryId = crypto.randomUUID();
      const claimed = await evaluate(RedisQueueScripts.claim, {
        keys: [queueKey, processingDataKey, processingExpKey],
        arguments: [String(Date.now()), deliveryId],
      });
      return typeof claimed === 'string' ? [{ raw: claimed, deliveryId }] : [];
    }
    const deliveryPrefix = crypto.randomUUID();
    const claimed = await evaluate(RedisQueueScripts.claimBatch, {
      keys: [queueKey, processingDataKey, processingExpKey],
      arguments: [String(limit), deliveryPrefix],
    });
    if (Array.isArray(claimed)) {
      const items: ClaimedMessage[] = [];
      for (let i = 0; i < claimed.length; i++) {
        const raw = claimed[i];
        if (typeof raw === 'string') {
          items.push({ raw, deliveryId: `${deliveryPrefix}:${i + 1}` });
        }
      }
      return items;
    }
    // Compatibility fallback for mock Redis clients that only implement RedisQueueScripts.claim.
    const deliveryId = crypto.randomUUID();
    const single = await evaluate(RedisQueueScripts.claim, {
      keys: [queueKey, processingDataKey, processingExpKey],
      arguments: [String(Date.now()), deliveryId],
    });
    return typeof single === 'string' ? [{ raw: single, deliveryId }] : [];
  }

  async function deliverOne({ raw, deliveryId }: ClaimedMessage): Promise<boolean> {
    let legacyEntry = raw;
    const rawEnvelope = unwrapEnvelope(raw);
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawEnvelope);
    } catch {
      decoded = undefined;
    }
    const parsed = envelopeSchema.safeParse(decoded);
    if (!parsed.success) {
      await evaluate(RedisQueueScripts.transfer, {
        keys: [processingDataKey, processingExpKey, `${prefix}:invalid`, processingKey],
        arguments: [deliveryId, rawEnvelope, legacyEntry],
      });
      logger.warn('Invalid queue envelope quarantined', { prefix });
      return true;
    }
    const envelope = { ...parsed.data, payload: parsed.data.payload } as EventEnvelope;
    let lost = false;
    let renewing: Promise<void> | undefined;
    const renewalTimer = setInterval(() => {
      if (renewing || lost) return;
      renewing = (async () => {
        const updated = await evaluate(RedisQueueScripts.renew, {
          keys: [processingDataKey, processingExpKey, processingKey],
          arguments: [deliveryId, legacyEntry],
        });
        if (typeof updated === 'string') {
          if (updated.startsWith('{')) legacyEntry = updated;
        } else if (updated !== 1) {
          lost = true;
        }
      })()
        .catch(() => {
          lost = true;
          report('renew');
        })
        .finally(() => {
          renewing = undefined;
        });
    }, leaseRenewalIntervalMs(visibilityTimeoutMs));
    activeRenewals.add(renewalTimer);
    let results: PromiseSettledResult<void>[];
    try {
      results = await Promise.allSettled([...subscribers].map((handler) => handler(envelope)));
    } finally {
      clearInterval(renewalTimer);
      activeRenewals.delete(renewalTimer);
      await renewing;
    }
    if (!lost && results.length > 0 && results.every((result) => result.status === 'fulfilled')) {
      await evaluate(RedisQueueScripts.ack, {
        keys: [processingDataKey, processingExpKey, processingKey],
        arguments: [deliveryId, legacyEntry],
      });
      return true;
    }
    return false;
  }

  async function pollOnce(): Promise<boolean> {
    try {
      await recoverStaleProcessing();
      let processed = 0;
      while (processed < maxBatchPerTick) {
        if (closed || subscribers.length === 0) return false;
        const chunkSize = Math.min(maxBatchPerTick - processed, concurrency);
        const claimed = await claimMessages(chunkSize);
        if (claimed.length === 0) {
          failures = 0;
          return false;
        }
        if (closed || subscribers.length === 0) {
          return false;
        }
        processed += claimed.length;
        const outcomes = await Promise.allSettled(claimed.map((item) => deliverOne(item)));
        if (outcomes.some((outcome) => outcome.status === 'fulfilled' && outcome.value === true)) {
          failures = 0;
        }
        if (outcomes.some((outcome) => outcome.status === 'rejected')) {
          report('poll');
          return false;
        }
        if (outcomes.some((outcome) => outcome.status === 'fulfilled' && outcome.value === false)) {
          report('delivery');
          return false;
        }
        failures = 0;
        if (claimed.length < chunkSize) {
          return false;
        }
      }
      return !closed && subscribers.length > 0 && processed >= maxBatchPerTick;
    } catch {
      report('poll');
      return false;
    }
  }

  function scheduleDrain(): void {
    if (
      closed ||
      subscribers.length === 0 ||
      drainImmediate !== undefined ||
      drainTimeout !== undefined
    ) {
      return;
    }
    consecutiveDrains += 1;
    if (consecutiveDrains % 10 === 0) {
      drainTimeout = setTimeout(() => {
        drainTimeout = undefined;
        triggerPoll();
      }, 0);
    } else {
      drainImmediate = setImmediate(() => {
        drainImmediate = undefined;
        triggerPoll();
      });
    }
  }

  function triggerPoll(): void {
    if (activePoll || closed || subscribers.length === 0 || Date.now() < nextPoll) return;
    activePoll = pollOnce()
      .then((shouldDrain) => {
        activePoll = undefined;
        if (shouldDrain && !closed && subscribers.length > 0 && Date.now() >= nextPoll) {
          scheduleDrain();
        } else {
          consecutiveDrains = 0;
        }
      })
      .catch(() => {
        activePoll = undefined;
        consecutiveDrains = 0;
      });
  }

  const MAX_LPUSH_BATCH = 500;

  const queue: EventQueue = {
    durable: true,
    async publish(envelope) {
      if (closed) throw new DataInternalError('Queue is closed');
      await client.lpush(queueKey, JSON.stringify(envelope));
    },
    async publishMany(envelopes, options) {
      if (closed) throw new DataInternalError('Queue is closed');
      if (envelopes.length === 0) return;
      // Serialize the entire batch first so a non-serializable payload rejects
      // cleanly before writing partial entries to Redis.
      const payloads = envelopes.map((envelope) => JSON.stringify(envelope));
      // Redis LPUSH inserts arguments left-to-right at the head of the list
      // (`LPUSH key e1 e2 e3` -> `[e3, e2, e1]`), so `RPOP` claims `e1, e2, e3`
      // in the exact same FIFO order as sequential `publish()` calls.
      let publishedCount = 0;
      for (let i = 0; i < payloads.length; i += MAX_LPUSH_BATCH) {
        assertBatchMayContinue(options, publishedCount);
        const chunk = payloads.slice(i, i + MAX_LPUSH_BATCH);
        const attemptedCount = publishedCount + chunk.length;
        try {
          await client.lpush(queueKey, ...chunk);
          publishedCount = attemptedCount;
        } catch (err) {
          throw batchPublishFailure(err, publishedCount, attemptedCount);
        }
      }
    },
    subscribe(handler) {
      if (closed) throw new DataInternalError('Queue is closed');
      subscribers.push(handler);
      pollTimer ??= setInterval(() => {
        triggerPoll();
      }, pollIntervalMs);
      return () => {
        const index = subscribers.indexOf(handler);
        if (index >= 0) subscribers.splice(index, 1);
        if (subscribers.length === 0) {
          clearInterval(pollTimer);
          pollTimer = undefined;
          clearDrainTimers();
          consecutiveDrains = 0;
        }
      };
    },
    close() {
      closePromise ??= (async () => {
        closed = true;
        clearInterval(pollTimer);
        pollTimer = undefined;
        clearDrainTimers();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          if (activePoll) {
            await Promise.race([
              activePoll,
              new Promise<void>((resolve) => {
                timeout = setTimeout(resolve, shutdownTimeoutMs);
              }),
            ]);
          }
        } finally {
          clearTimeout(timeout);
          clearDrainTimers();
          clearAllRenewals();
        }
        subscribers.length = 0;
        if (ownsClient) await client.quit();
      })();
      return closePromise;
    },
  };
  Object.defineProperty(queue, REDIS_QUEUE_TARGET, {
    value: Object.freeze<RedisQueueTarget>({ client, prefix, pendingKey: queueKey }),
    enumerable: false,
  });
  return queue;
}
