import { z } from 'zod';
import { DataInternalError, DataValidationError } from '../errors/index.js';
import type { LoggerService } from '../types/context.js';
import type { EventEnvelope } from '../types/event.js';

/**
 * Abstract queue interface for publishing and consuming event envelopes.
 * Implementations can back this with in-memory arrays (dev/test),
 * Redis/BullMQ, SQS, etc.
 */
export interface EventQueue {
  /** Enqueue an event for delivery to consumers */
  publish(envelope: EventEnvelope): Promise<void>;
  /** Subscribe to incoming events. Returns an unsubscribe function. */
  subscribe(handler: (envelope: EventEnvelope) => Promise<void>): () => void;
  /** Drain / shutdown the queue gracefully */
  close(): Promise<void>;
}

/**
 * Simple in-memory queue for development and testing.
 * Events are delivered asynchronously to all subscribers.
 */
export function createInMemoryQueue(): EventQueue {
  const subscribers: Array<(envelope: EventEnvelope) => Promise<void>> = [];
  let closed = false;
  const pending = new Set<Promise<void>>();

  return {
    async publish(envelope: EventEnvelope): Promise<void> {
      if (closed) throw new Error('Queue is closed');
      for (const handler of subscribers) {
        const p = handler(envelope)
          .catch(() => {
            /* delivery errors handled by worker */
          })
          .finally(() => {
            pending.delete(p);
          });
        pending.add(p);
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
  zadd?(key: string, score: number, member: string): Promise<number>;
  zrangebyscore?(
    key: string,
    min: number,
    max: number,
    options?: { limit?: number },
  ): Promise<string[]>;
  zrem?(key: string, member: string): Promise<number>;
  zcard?(key: string): Promise<number>;
  ping?(): Promise<string>;
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  quit(): Promise<unknown>;
}

export interface RedisQueueOptions extends Partial<RedisQueueConfig> {
  /** When false, close() does not quit the shared Redis client (default: true). */
  ownsClient?: boolean;
  /** Maximum messages drained per poll tick while queue is non-empty (default: 50). */
  maxBatchPerTick?: number;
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
  let activePoll: Promise<void> | undefined;
  let activeRenewal: ReturnType<typeof setInterval> | undefined;
  let nextReclaim = 0;
  let lastErrorLog = -Infinity;
  let nextPoll = 0;
  let failures = 0;
  let closePromise: Promise<void> | undefined;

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

  async function pollOnce(): Promise<void> {
    try {
      await recoverStaleProcessing();
      for (let processed = 0; processed < maxBatchPerTick; processed += 1) {
        if (closed || subscribers.length === 0) return;
        const deliveryId = crypto.randomUUID();
        const claimed = await evaluate(RedisQueueScripts.claim, {
          keys: [queueKey, processingDataKey, processingExpKey],
          arguments: [String(Date.now()), deliveryId],
        });
        if (typeof claimed !== 'string') {
          failures = 0;
          return;
        }
        let legacyEntry = claimed;
        const rawEnvelope = unwrapEnvelope(claimed);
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
          continue;
        }
        const envelope = { ...parsed.data, payload: parsed.data.payload } as EventEnvelope;
        let lost = false;
        let renewing: Promise<void> | undefined;
        const renewalTimer = setInterval(() => {
          if (renewing || closed || lost) return;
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
        activeRenewal = renewalTimer;
        let results: PromiseSettledResult<void>[];
        try {
          results = await Promise.allSettled([...subscribers].map((handler) => handler(envelope)));
        } finally {
          clearInterval(renewalTimer);
          activeRenewal = undefined;
          await renewing;
        }
        if (
          !lost &&
          results.length > 0 &&
          results.every((result) => result.status === 'fulfilled')
        ) {
          await evaluate(RedisQueueScripts.ack, {
            keys: [processingDataKey, processingExpKey, processingKey],
            arguments: [deliveryId, legacyEntry],
          });
          failures = 0;
        } else {
          report('delivery');
          return;
        }
      }
    } catch {
      report('poll');
    }
  }

  return {
    async publish(envelope) {
      if (closed) throw new DataInternalError('Queue is closed');
      await client.lpush(queueKey, JSON.stringify(envelope));
    },
    subscribe(handler) {
      if (closed) throw new DataInternalError('Queue is closed');
      subscribers.push(handler);
      pollTimer ??= setInterval(() => {
        if (!activePoll && !closed && subscribers.length > 0 && Date.now() >= nextPoll) {
          activePoll = pollOnce().finally(() => {
            activePoll = undefined;
          });
        }
      }, pollIntervalMs);
      return () => {
        const index = subscribers.indexOf(handler);
        if (index >= 0) subscribers.splice(index, 1);
      };
    },
    close() {
      closePromise ??= (async () => {
        closed = true;
        clearInterval(pollTimer);
        clearInterval(activeRenewal);
        activeRenewal = undefined;
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            activePoll,
            new Promise<void>((resolve) => {
              timeout = setTimeout(resolve, shutdownTimeoutMs);
            }),
          ]);
        } finally {
          clearTimeout(timeout);
        }
        subscribers.length = 0;
        if (ownsClient) await client.quit();
      })();
      return closePromise;
    },
  };
}
