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

const PRUNE_SCAN_LIMIT = 64;

/**
 * Bounded O(1) amortized expiry sweep: completed entries sit in completion order
 * (oldest first), so inspecting a small prefix clears expired records without
 * scanning all 10k entries on every `complete()`.
 */
function pruneExpiredEntries(
  store: Map<string, InFlightEntry | IdempotencyRecord>,
  maxScan = PRUNE_SCAN_LIMIT,
): void {
  const now = Date.now();
  let scanned = 0;
  for (const [key, entry] of store) {
    if (scanned >= maxScan) break;
    scanned += 1;
    if ('result' in entry && entry.expiresAt !== undefined && now > entry.expiresAt) {
      store.delete(key);
    }
  }
}

/** Evict the oldest completed records until the store holds at most `maxEntries`. */
function evictOldestRecords(
  store: Map<string, InFlightEntry | IdempotencyRecord>,
  maxEntries: number,
): void {
  if (store.size <= maxEntries) {
    return;
  }
  for (const [key, entry] of store) {
    if (store.size <= maxEntries) {
      return;
    }
    // In-flight claims are never evicted: waiters depend on them resolving.
    if ('result' in entry) {
      store.delete(key);
    }
  }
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
  return inMemoryStores.has(store) || store.kind === 'memory';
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
  const store = new Map<string, InFlightEntry | IdempotencyRecord>();
  const defaultTtlMs = storeOptions?.defaultTtlMs ?? DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS;
  const maxEntries = storeOptions?.maxEntries ?? DEFAULT_IN_MEMORY_IDEMPOTENCY_MAX_ENTRIES;

  const idempotencyStore: IdempotencyStore = {
    kind: 'memory',
    async claim(key, payloadHash, principal) {
      const existing = store.get(key);
      if (existing === undefined) {
        const entry = createInFlightEntry(payloadHash, principal);
        store.set(key, entry);
        evictOldestRecords(store, maxEntries);
        return { status: 'new', leaseToken: entry.leaseToken };
      }

      if ('result' in existing) {
        if (isExpired(existing)) {
          store.delete(key);
          const entry = createInFlightEntry(payloadHash, principal);
          store.set(key, entry);
          return { status: 'new', leaseToken: entry.leaseToken };
        }
        return replayOrConflict(existing, payloadHash, principal);
      }

      if (!principalsMatch(existing.principal, principal)) {
        return { status: 'conflict', reason: 'principal' };
      }
      if (existing.payloadHash !== payloadHash) {
        return { status: 'conflict', reason: 'payload' };
      }
      return { status: 'in-flight', wait: existing.promise };
    },

    async complete(key, result, options) {
      const existing = store.get(key);
      if (existing === undefined || 'result' in existing) {
        return;
      }
      if (options?.leaseToken !== undefined && options.leaseToken !== existing.leaseToken) {
        return;
      }
      const ttlMs = options?.ttlMs ?? defaultTtlMs;
      const record: IdempotencyRecord = {
        payloadHash: existing.payloadHash,
        result,
        principal: existing.principal,
        expiresAt: Number.isFinite(ttlMs) ? Date.now() + ttlMs : undefined,
        ...(options?.correlationId !== undefined ? { correlationId: options.correlationId } : {}),
      };
      // Re-insert so Map order tracks completion time (oldest completed evicted first).
      store.delete(key);
      store.set(key, record);
      existing.resolve(record);
      pruneExpiredEntries(store);
      evictOldestRecords(store, maxEntries);
    },

    async abort(key, options) {
      const existing = store.get(key);
      if (
        existing !== undefined &&
        !('result' in existing) &&
        (options?.leaseToken === undefined || options.leaseToken === existing.leaseToken)
      ) {
        existing.reject(new IdempotencyAbortedError());
        store.delete(key);
      }
    },
  };
  inMemoryStores.add(idempotencyStore);
  return idempotencyStore;
}
