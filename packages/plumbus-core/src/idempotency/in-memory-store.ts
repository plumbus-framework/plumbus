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

type CompletedEntry = {
  key: string;
  record: IdempotencyRecord;
  /** Expiry timestamp in epoch ms, or `Number.POSITIVE_INFINITY` for permanent entries. */
  expiresAt: number;
  /** Intrusive doubly-linked FIFO list pointers (head = oldest completed, tail = newest). */
  prev: CompletedEntry | null;
  next: CompletedEntry | null;
  /** Position in the expiry min-heap, or `-1` when permanent / not in the heap. */
  heapIndex: number;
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
  // Keep in-flight claims and completed records in disjoint maps so eviction never scans
  // past un-evictable in-flight claims.
  const inFlight = new Map<string, InFlightEntry>();
  const completed = new Map<string, CompletedEntry>();
  // Intrusive doubly-linked FIFO list in completion order (head = oldest, tail = newest)
  // for O(1) eviction and O(1) arbitrary unlink without Map.keys() tombstone scans.
  let head: CompletedEntry | null = null;
  let tail: CompletedEntry | null = null;
  // Indexed binary min-heap over finite-TTL completed entries (ordered by `expiresAt`)
  // so expiry pruning is O(k log N) for k actually-expired entries, O(1) when nothing is
  // expired, and never visits permanent records.
  const expiryHeap: CompletedEntry[] = [];
  const defaultTtlMs = storeOptions?.defaultTtlMs ?? DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS;
  const maxEntries = storeOptions?.maxEntries ?? DEFAULT_IN_MEMORY_IDEMPOTENCY_MAX_ENTRIES;

  function appendToFifo(entry: CompletedEntry): void {
    entry.prev = tail;
    entry.next = null;
    if (tail !== null) {
      tail.next = entry;
    } else {
      head = entry;
    }
    tail = entry;
  }

  function unlinkFromFifo(entry: CompletedEntry): void {
    const { prev, next } = entry;
    if (prev !== null) {
      prev.next = next;
    } else {
      head = next;
    }
    if (next !== null) {
      next.prev = prev;
    } else {
      tail = prev;
    }
    entry.prev = null;
    entry.next = null;
  }

  function siftUp(index: number): void {
    const node = expiryHeap[index];
    if (node === undefined) return;
    const targetExpiry = node.expiresAt;
    let i = index;
    while (i > 0) {
      const parentIdx = (i - 1) >> 1;
      const parent = expiryHeap[parentIdx];
      if (parent === undefined || parent.expiresAt <= targetExpiry) {
        break;
      }
      expiryHeap[i] = parent;
      parent.heapIndex = i;
      i = parentIdx;
    }
    expiryHeap[i] = node;
    node.heapIndex = i;
  }

  function siftDown(index: number): void {
    const len = expiryHeap.length;
    const node = expiryHeap[index];
    if (node === undefined) return;
    const targetExpiry = node.expiresAt;
    let i = index;
    while (true) {
      const leftIdx = (i << 1) + 1;
      const left = expiryHeap[leftIdx];
      if (left === undefined) break;
      let smallestIdx = leftIdx;
      let smallest = left;
      const rightIdx = leftIdx + 1;
      if (rightIdx < len) {
        const right = expiryHeap[rightIdx];
        if (right !== undefined && right.expiresAt < smallest.expiresAt) {
          smallestIdx = rightIdx;
          smallest = right;
        }
      }
      if (targetExpiry <= smallest.expiresAt) {
        break;
      }
      expiryHeap[i] = smallest;
      smallest.heapIndex = i;
      i = smallestIdx;
    }
    expiryHeap[i] = node;
    node.heapIndex = i;
  }

  function heapPush(entry: CompletedEntry): void {
    const idx = expiryHeap.length;
    expiryHeap.push(entry);
    entry.heapIndex = idx;
    siftUp(idx);
  }

  function heapRemove(entry: CompletedEntry): void {
    const idx = entry.heapIndex;
    if (idx < 0) return;
    entry.heapIndex = -1;
    const last = expiryHeap.pop();
    if (last === undefined || idx === expiryHeap.length) {
      return;
    }
    expiryHeap[idx] = last;
    last.heapIndex = idx;
    if (idx > 0) {
      const parent = expiryHeap[(idx - 1) >> 1];
      if (parent !== undefined && last.expiresAt < parent.expiresAt) {
        siftUp(idx);
        return;
      }
    }
    siftDown(idx);
  }

  function removeCompleted(entry: CompletedEntry): void {
    completed.delete(entry.key);
    unlinkFromFifo(entry);
    heapRemove(entry);
  }

  function addCompleted(key: string, record: IdempotencyRecord): void {
    const existing = completed.get(key);
    if (existing !== undefined) {
      removeCompleted(existing);
    }
    const entry: CompletedEntry = {
      key,
      record,
      expiresAt: record.expiresAt ?? Number.POSITIVE_INFINITY,
      prev: null,
      next: null,
      heapIndex: -1,
    };
    completed.set(key, entry);
    appendToFifo(entry);
    if (record.expiresAt !== undefined) {
      heapPush(entry);
    }
  }

  function pruneExpiredEntries(now: number): void {
    while (expiryHeap.length > 0) {
      const earliest = expiryHeap[0];
      if (earliest === undefined || now <= earliest.expiresAt) {
        break;
      }
      removeCompleted(earliest);
    }
  }

  /** Evict the oldest completed records until the store holds at most `maxEntries`. */
  function evictOldestRecords(now?: number): void {
    // In-flight claims are never evicted: waiters depend on them resolving.
    if (completed.size === 0 || inFlight.size + completed.size <= maxEntries) {
      return;
    }
    // Reclaim any expired completed records before evicting still-live entries.
    const earliest = expiryHeap[0];
    if (earliest !== undefined) {
      const currentTime = now ?? Date.now();
      if (currentTime > earliest.expiresAt) {
        pruneExpiredEntries(currentTime);
      }
    }
    while (head !== null && inFlight.size + completed.size > maxEntries) {
      removeCompleted(head);
    }
  }

  const idempotencyStore: IdempotencyStore = {
    kind: 'memory',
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
        if (isExpired(existingCompleted.record)) {
          removeCompleted(existingCompleted);
          const entry = createInFlightEntry(payloadHash, principal);
          inFlight.set(key, entry);
          return { status: 'new', leaseToken: entry.leaseToken };
        }
        return replayOrConflict(existingCompleted.record, payloadHash, principal);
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
      // Move from in-flight to completed so the FIFO list tracks completion order.
      inFlight.delete(key);
      addCompleted(key, record);
      existing.resolve(record);
      const earliest = expiryHeap[0];
      if (earliest !== undefined && now > earliest.expiresAt) {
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
