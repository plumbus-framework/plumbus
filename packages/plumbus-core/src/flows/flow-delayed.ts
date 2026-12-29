import { getRedisQueueTarget, type EventQueue, type RedisClient } from '../events/index.js';
import { enqueueFlowStep, FLOW_STEP_EVENT_PREFIX } from './flow-queue.js';

/** Redis sorted-set key suffix for delayed flow wake promotions. */
export const FLOW_DELAYED_KEY_SUFFIX = ':delayed';

/** Safety cap on consecutive full batches drained in a single promotion tick. */
const MAX_BATCHES_PER_TICK = 100;

/**
 * Atomic Lua script: pop up to ARGV[2] due execution IDs from the delayed ZSET
 * (KEYS[1]) and LPUSH their wake envelopes onto the pending queue LIST (KEYS[2])
 * in a single Redis round-trip. Validates key types before writing so a wrong
 * key type never drops delayed entries.
 */
export const FLOW_DELAYED_PROMOTE_SCRIPT = `
local delayedKey = KEYS[1]
local pendingKey = KEYS[2]
local delayedType = redis.call('TYPE', delayedKey).ok
if delayedType ~= 'none' and delayedType ~= 'zset' then
  return redis.error_reply('Delayed key must be a zset')
end
local pendingType = redis.call('TYPE', pendingKey).ok
if pendingType ~= 'none' and pendingType ~= 'list' then
  return redis.error_reply('Pending queue key must be a list')
end
local maxScore = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local occurredAt = ARGV[3]
local idPrefix = ARGV[4]
local due = redis.call('ZRANGEBYSCORE', delayedKey, 0, maxScore, 'LIMIT', 0, limit)
if #due == 0 then
  return 0
end
local envelopes = {}
for i, executionId in ipairs(due) do
  envelopes[i] = cjson.encode({
    id = idPrefix .. '-' .. i,
    eventType = '${FLOW_STEP_EVENT_PREFIX}' .. executionId,
    version = '1',
    occurredAt = occurredAt,
    actor = 'system-flow-runner',
    correlationId = executionId,
    payload = { executionId = executionId },
  })
end
for i = 1, #due, 500 do
  local last = math.min(i + 499, #due)
  redis.call('ZREM', delayedKey, unpack(due, i, last))
  redis.call('LPUSH', pendingKey, unpack(envelopes, i, last))
end
return #due
`;

/**
 * Atomic Lua script: remove ARGV[1] from the delayed ZSET (KEYS[1]) only if its
 * current score is still <= ARGV[2]. Prevents fallback promotion from deleting an
 * entry concurrently rescheduled to a newer future deadline.
 */
export const FLOW_DELAYED_REMOVE_IF_DUE_SCRIPT = `
local delayedKey = KEYS[1]
local delayedType = redis.call('TYPE', delayedKey).ok
if delayedType ~= 'none' and delayedType ~= 'zset' then
  return redis.error_reply('Delayed key must be a zset')
end
local score = redis.call('ZSCORE', delayedKey, ARGV[1])
if not score or tonumber(score) > tonumber(ARGV[2]) then
  return 0
end
return redis.call('ZREM', delayedKey, ARGV[1])
`;

/**
 * Atomic Lua script: add ARGV[1] to the delayed ZSET (KEYS[1]) with score ARGV[2]
 * only if it is not already there. Restores an entry after a failed publish without
 * overwriting a newer deadline, and without relying on the client's `nx` option.
 */
export const FLOW_DELAYED_RESTORE_IF_ABSENT_SCRIPT = `
return redis.call('ZADD', KEYS[1], 'NX', ARGV[2], ARGV[1])
`;

function isUnsupportedZaddOptionError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return (
    /\b(?:wrong|invalid|unexpected|too many)\s+(?:number of\s+)?arguments?\b/i.test(message) ||
    /\bsyntax error\b/i.test(message) ||
    /\b(?:unsupported|unknown|invalid|unexpected)\s+(?:zadd\s+)?(?:option|flag|argument)/i.test(
      message,
    ) ||
    /\bnx\b.*not supported/i.test(message)
  );
}

export function flowDelayedKey(queuePrefix: string): string {
  return `${queuePrefix}${FLOW_DELAYED_KEY_SUFFIX}`;
}

export interface ScheduleDelayedFlowWakeOptions {
  client: RedisClient;
  /** Flows queue prefix, e.g. plumbus:production:flows */
  flowsPrefix: string;
  executionId: string;
  wakeAt: Date;
}

/** Add a flow execution to the delayed sorted set (score = wakeAt epoch ms). */
export async function scheduleDelayedFlowWake(
  options: ScheduleDelayedFlowWakeOptions,
): Promise<void> {
  const { client, flowsPrefix, executionId, wakeAt } = options;
  if (!client.zadd) {
    throw new Error('Redis client does not support sorted sets (zadd)');
  }
  await client.zadd(flowDelayedKey(flowsPrefix), wakeAt.getTime(), executionId);
}

export interface FlowDelayedPromoterConfig {
  client: RedisClient;
  flowsPrefix: string;
  flowsQueue: EventQueue;
  pollIntervalMs?: number;
  batchSize?: number;
  maxBatchesPerTick?: number;
  logger?: {
    info?(msg: string, meta?: Record<string, unknown>): void;
    warn?(msg: string, meta?: Record<string, unknown>): void;
  };
}

/**
 * Poll the delayed sorted set and promote due executions to the flows queue.
 * Complements the DB poll loop — Redis provides timely wake for durable deployments.
 *
 * **Clients with `eval`** (including the built-in one): every conditional write is a
 * single Lua script, so a deadline rescheduled concurrently is never removed or
 * overwritten.
 *
 * **Legacy clients without `eval`** get a weaker, best-effort guarantee:
 * - Removal is `ZSCORE` then `ZREM`. A reschedule landing between the two commands is
 *   removed too. Without `zscore` the score is not checked at all.
 * - Restoring after a failed publish uses `ZADD NX`, which is atomic. If the client
 *   rejects `nx`, it is `ZSCORE` then a plain `ZADD`, so a reschedule landing between
 *   the two is overwritten. Without `zscore` the plain `ZADD` is unconditional.
 *   A client that ignores `nx` instead of rejecting it always overwrites.
 *
 * `WATCH`/`MULTI` is not used: `RedisClient` does not expose it, and `WATCH` state
 * belongs to the connection, which the promoter shares with the queues. A deadline
 * lost this way is still stored in `flow_executions.wake_at`, so the DB poll loop wakes
 * the execution when it is due. Provide `eval` to avoid the race.
 */
export function createFlowDelayedPromoter(config: FlowDelayedPromoterConfig): {
  start(): void;
  stop(): void;
  promoteOnce(): Promise<number>;
} {
  const {
    client,
    flowsPrefix,
    flowsQueue,
    pollIntervalMs = 1000,
    batchSize = 50,
    maxBatchesPerTick = MAX_BATCHES_PER_TICK,
    logger,
  } = config;
  const delayedKey = flowDelayedKey(flowsPrefix);
  const pendingKey = `${flowsPrefix}:pending`;
  const redisQueueTarget = getRedisQueueTarget(flowsQueue);
  const canUseAtomicLua =
    typeof client.eval === 'function' &&
    redisQueueTarget !== undefined &&
    redisQueueTarget.client === client &&
    redisQueueTarget.pendingKey === pendingKey;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;
  let stopped = false;

  /** Best-effort: never throws, so the caller can rethrow the publish error. */
  async function restoreDelayedEntry(now: number, executionId: string): Promise<void> {
    if (typeof client.eval === 'function') {
      // Never fall back to a non-atomic write here: if the script fails, the DB poll
      // loop recovers the execution, whereas a plain ZADD could overwrite a newer deadline.
      try {
        await client.eval(FLOW_DELAYED_RESTORE_IF_ABSENT_SCRIPT, {
          keys: [delayedKey],
          arguments: [executionId, String(now)],
        });
      } catch {
        /* recovered by the DB poll loop */
      }
      return;
    }
    if (!client.zadd) return;
    try {
      await client.zadd(delayedKey, now, executionId, { nx: true });
    } catch (err) {
      // Only fall back to 3-arg zadd for unsupported-option / syntax / arity errors;
      // never on network, timeout, connection, or WRONGTYPE errors that could
      // overwrite a newer deadline on retry.
      if (!isUnsupportedZaddOptionError(err)) return;
      try {
        // Legacy client with neither eval nor NX: not atomic (see createFlowDelayedPromoter).
        if (client.zscore && (await client.zscore(delayedKey, executionId)) != null) return;
        await client.zadd(delayedKey, now, executionId);
      } catch {
        /* recovered by the DB poll loop */
      }
    }
  }

  async function removeIfStillDue(now: number, executionId: string): Promise<number> {
    if (typeof client.eval === 'function') {
      const removed = await client.eval(FLOW_DELAYED_REMOVE_IF_DUE_SCRIPT, {
        keys: [delayedKey],
        arguments: [executionId, String(now)],
      });
      return typeof removed === 'number' ? removed : Number(removed ?? 0);
    }
    // Legacy client without eval: not atomic (see createFlowDelayedPromoter).
    if (client.zscore) {
      const rawScore = await client.zscore(delayedKey, executionId);
      if (rawScore === null) return 0;
      const score = typeof rawScore === 'number' ? rawScore : Number(rawScore);
      if (!Number.isFinite(score) || score > now) return 0;
    }
    return client.zrem ? client.zrem(delayedKey, executionId) : 0;
  }

  async function promoteBatchFallback(now: number): Promise<number> {
    if (!client.zrangebyscore || (!client.zrem && typeof client.eval !== 'function')) {
      return 0;
    }
    const due = await client.zrangebyscore(delayedKey, 0, now, { limit: batchSize });
    let promoted = 0;
    for (const executionId of due) {
      if (stopped) break;
      const removed = await removeIfStillDue(now, executionId);
      if (removed > 0) {
        try {
          await enqueueFlowStep(flowsQueue, executionId);
        } catch (err) {
          await restoreDelayedEntry(now, executionId);
          throw err;
        }
        promoted += 1;
      }
    }
    return promoted;
  }

  async function promoteBatchAtomic(now: number): Promise<number> {
    if (!client.eval) return 0;
    const count = await client.eval(FLOW_DELAYED_PROMOTE_SCRIPT, {
      keys: [delayedKey, pendingKey],
      arguments: [String(now), String(batchSize), new Date(now).toISOString(), crypto.randomUUID()],
    });
    return typeof count === 'number' ? count : Number(count ?? 0);
  }

  async function promoteOnce(): Promise<number> {
    if (
      !canUseAtomicLua &&
      (!client.zrangebyscore || (!client.zrem && typeof client.eval !== 'function'))
    ) {
      return 0;
    }

    let totalPromoted = 0;
    for (let batch = 0; batch < maxBatchesPerTick; batch++) {
      if (stopped) break;
      const now = Date.now();
      const batchPromoted = canUseAtomicLua
        ? await promoteBatchAtomic(now)
        : await promoteBatchFallback(now);
      totalPromoted += batchPromoted;
      if (batchPromoted < batchSize) break;
    }

    if (totalPromoted > 0) {
      logger?.info?.('Promoted delayed flow wakes', { promoted: totalPromoted, delayedKey });
    }
    return totalPromoted;
  }

  async function tick(): Promise<void> {
    if (inFlight || stopped) return;
    inFlight = true;
    try {
      await promoteOnce();
    } catch (err: unknown) {
      const details = { error: err instanceof Error ? err.message : String(err), delayedKey };
      if (logger?.warn)
        logger.warn('Delayed flow wake promotion failed; retrying next tick', details);
      else
        console.warn('[plumbus] delayed flow wake promotion failed; retrying next tick', details);
    } finally {
      inFlight = false;
    }
  }

  return {
    promoteOnce,
    start() {
      if (timer) return;
      stopped = false;
      timer = setInterval(() => {
        void tick();
      }, pollIntervalMs);
      void tick();
    },
    stop() {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },
  };
}
