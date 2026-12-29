import { randomUUID } from 'node:crypto';
import { IdempotencyAbortedError } from '../errors/index.js';
import {
  type IdempotencyClaimResult,
  type IdempotencyPrincipal,
  type IdempotencyRecord,
  type IdempotencyStore,
  principalsMatch,
} from './store.js';

type InFlightEntry = {
  leaseToken: string;
  payloadHash: string;
  principal: IdempotencyPrincipal;
  promise: Promise<IdempotencyRecord>;
  resolve: (record: IdempotencyRecord) => void;
  reject: (error: Error) => void;
};

function isExpired(record: IdempotencyRecord): boolean {
  return record.expiresAt !== undefined && Date.now() > record.expiresAt;
}

function replayOrConflict(
  record: IdempotencyRecord,
  payloadHash: string,
  principal: IdempotencyPrincipal,
): IdempotencyClaimResult {
  if (!principalsMatch(record.principal, principal)) {
    return { status: 'conflict', reason: 'principal' };
  }
  if (record.payloadHash !== payloadHash) {
    return { status: 'conflict', reason: 'payload' };
  }
  return { status: 'replay', record };
}

function createInFlightEntry(payloadHash: string, principal: IdempotencyPrincipal): InFlightEntry {
  let resolve: (record: IdempotencyRecord) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<IdempotencyRecord>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  void promise.catch(() => {
    /* absorb early abort before a waiter attaches its own catch */
  });
  return { leaseToken: randomUUID(), payloadHash, principal, promise, resolve, reject };
}

/** Default lifetime of a completed in-memory idempotency record (24 hours). */
export const DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS = 86_400_000;

/** Default maximum number of entries held by the in-memory idempotency store. */
export const DEFAULT_IN_MEMORY_IDEMPOTENCY_MAX_ENTRIES = 10_000;

export interface InMemoryIdempotencyStoreOptions {
  /**
   * TTL applied to completed records when the caller gives none (a capability or route
   * `ttl` wins when set). Default 24h. Pass `Number.POSITIVE_INFINITY` to keep records forever.
   */
  defaultTtlMs?: number;
  /**
   * Maximum entries kept; the oldest completed records are evicted first. In-flight claims
   * are never evicted. Default 10 000. Pass `Number.POSITIVE_INFINITY` for no bound.
   */
  maxEntries?: number;
}

const inMemoryStores = new WeakSet<IdempotencyStore>();

/** True for stores created by {@link createInMemoryIdempotencyStore} (used for production warnings). */
export function isInMemoryIdempotencyStore(store: IdempotencyStore): boolean {
  return inMemoryStores.has(store);
}

/**
 * Process-local idempotency store for development, tests and single-instance deployments.
 * Completed records expire after the caller's TTL (or `defaultTtlMs`, 24h by default) and the
 * store is bounded by `maxEntries` (10 000 by default, oldest completed records evicted first).
 * Records do not survive a restart and are not shared between instances; use
 * `createPostgresIdempotencyStore` for that.
 */
export function createInMemoryIdempotencyStore(
  storeOptions?: InMemoryIdempotencyStoreOptions,
): IdempotencyStore {
  // Keep in-flight claims and completed records in disjoint maps so eviction pops the
  // oldest completed entry in O(1) without scanning past un-evictable in-flight claims.
  const inFlight = new Map<string, InFlightEntry>();
  const completed = new Map<string, IdempotencyRecord>();
  // Conservative lower bound on `expiresAt` across `completed`; skips expiry scans in O(1)
  // whenever no completed record can be expired yet.
  let earliestExpiry = Number.POSITIVE_INFINITY;
  const defaultTtlMs = storeOptions?.defaultTtlMs ?? DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS;
  const maxEntries = storeOptions?.maxEntries ?? DEFAULT_IN_MEMORY_IDEMPOTENCY_MAX_ENTRIES;

  function pruneExpiredEntries(now: number): void {
    let nextEarliest = Number.POSITIVE_INFINITY;
    for (const [key, record] of completed) {
      if (record.expiresAt !== undefined) {
        if (now > record.expiresAt) {
          completed.delete(key);
        } else if (record.expiresAt < nextEarliest) {
          nextEarliest = record.expiresAt;
        }
      }
    }
    earliestExpiry = nextEarliest;
  }

  /** Evict the oldest completed records until the store holds at most `maxEntries`. */
  function evictOldestRecords(now?: number): void {
    // In-flight claims are never evicted: waiters depend on them resolving.
    if (completed.size === 0 || inFlight.size + completed.size <= maxEntries) {
      return;
    }
    // Reclaim any expired completed records before evicting still-live entries.
    if (earliestExpiry < Number.POSITIVE_INFINITY) {
      const currentTime = now ?? Date.now();
      if (earliestExpiry < currentTime) {
        pruneExpiredEntries(currentTime);
      }
    }
    while (completed.size > 0 && inFlight.size + completed.size > maxEntries) {
      const oldestKey = completed.keys().next().value;
      if (oldestKey === undefined) break;
      completed.delete(oldestKey);
    }
    if (completed.size === 0) {
      earliestExpiry = Number.POSITIVE_INFINITY;
    }
  }

  const idempotencyStore: IdempotencyStore = {
    async claim(key, payloadHash, principal) {
      const existingInFlight = inFlight.get(key);
      if (existingInFlight !== undefined) {
        if (!principalsMatch(existingInFlight.principal, principal)) {
          return { status: 'conflict', reason: 'principal' };
        }
        if (existingInFlight.payloadHash !== payloadHash) {
          return { status: 'conflict', reason: 'payload' };
        }
        return { status: 'in-flight', wait: existingInFlight.promise };
      }

      const existingCompleted = completed.get(key);
      if (existingCompleted !== undefined) {
        if (isExpired(existingCompleted)) {
          completed.delete(key);
          if (completed.size === 0) {
            earliestExpiry = Number.POSITIVE_INFINITY;
          }
          const entry = createInFlightEntry(payloadHash, principal);
          inFlight.set(key, entry);
          return { status: 'new', leaseToken: entry.leaseToken };
        }
        return replayOrConflict(existingCompleted, payloadHash, principal);
      }

      const entry = createInFlightEntry(payloadHash, principal);
      inFlight.set(key, entry);
      evictOldestRecords();
      return { status: 'new', leaseToken: entry.leaseToken };
    },

    async complete(key, result, options) {
      const existing = inFlight.get(key);
      if (existing === undefined) {
        return;
      }
      if (options?.leaseToken !== undefined && options.leaseToken !== existing.leaseToken) {
        return;
      }
      const now = Date.now();
      const ttlMs = options?.ttlMs ?? defaultTtlMs;
      const expiresAt = Number.isFinite(ttlMs) ? now + ttlMs : undefined;
      const record: IdempotencyRecord = {
        payloadHash: existing.payloadHash,
        result,
        principal: existing.principal,
        expiresAt,
        ...(options?.correlationId !== undefined ? { correlationId: options.correlationId } : {}),
      };
      // Move from in-flight to completed so `completed` insertion order tracks completion time.
      inFlight.delete(key);
      completed.set(key, record);
      if (expiresAt !== undefined && expiresAt < earliestExpiry) {
        earliestExpiry = expiresAt;
      }
      existing.resolve(record);
      if (earliestExpiry < now) {
        pruneExpiredEntries(now);
      }
      evictOldestRecords(now);
    },

    async abort(key, options) {
      const existing = inFlight.get(key);
      if (
        existing !== undefined &&
        (options?.leaseToken === undefined || options.leaseToken === existing.leaseToken)
      ) {
        inFlight.delete(key);
        existing.reject(new IdempotencyAbortedError());
      }
    },
  };
  inMemoryStores.add(idempotencyStore);
  return idempotencyStore;
}
