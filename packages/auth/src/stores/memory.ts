import type {
  ConsumedLoginTransaction,
  LoginTransactionStore,
  ProtectedLoginTransaction,
  ProtectedSessionRecord,
  SessionStore,
} from './types.js';

const MEMORY_SESSION_STORE_BRAND = Symbol('plumbus.auth.memorySessionStore');
const MEMORY_TRANSACTION_STORE_BRAND = Symbol('plumbus.auth.memoryTransactionStore');

const DEFAULT_MAX_MEMORY_ENTRIES = 10_000;

export interface MemoryStoreOptions {
  /** Maximum entries retained in memory before evicting expired/oldest records (default: 10_000). */
  maxEntries?: number;
}

/** @internal Detect whether a SessionStore was created by `createMemorySessionStore`. */
export function isMemorySessionStore(store: unknown): boolean {
  return (
    typeof store === 'object' &&
    store !== null &&
    (store as Record<symbol, unknown>)[MEMORY_SESSION_STORE_BRAND] === true
  );
}

/** @internal Detect whether a LoginTransactionStore was created by `createMemoryLoginTransactionStore`. */
export function isMemoryLoginTransactionStore(store: unknown): boolean {
  return (
    typeof store === 'object' &&
    store !== null &&
    (store as Record<symbol, unknown>)[MEMORY_TRANSACTION_STORE_BRAND] === true
  );
}

function indexAdd(index: Map<string, Set<string>>, bucketKey: string, mapKey: string): void {
  let set = index.get(bucketKey);
  if (!set) {
    set = new Set();
    index.set(bucketKey, set);
  }
  set.add(mapKey);
}

function indexRemove(index: Map<string, Set<string>>, bucketKey: string, mapKey: string): void {
  const set = index.get(bucketKey);
  if (!set) return;
  set.delete(mapKey);
  if (set.size === 0) index.delete(bucketKey);
}

export function createMemorySessionStore(options?: MemoryStoreOptions): SessionStore {
  const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_MAX_MEMORY_ENTRIES));
  const sessions = new Map<string, ProtectedSessionRecord>();
  const byUser = new Map<string, Set<string>>();

  function key(applicationId: string, sessionIdHash: string): string {
    return `${applicationId}:${sessionIdHash}`;
  }

  function userKey(applicationId: string, userLookup: string): string {
    return `${applicationId}:${userLookup}`;
  }

  function removeEntry(mapKey: string): boolean {
    const existing = sessions.get(mapKey);
    if (!existing) return false;
    sessions.delete(mapKey);
    indexRemove(byUser, userKey(existing.applicationId, existing.userLookup), mapKey);
    return true;
  }

  function evictIfFull(now: Date): void {
    if (sessions.size < maxEntries) return;
    // Pass 1: sweep expired sessions first.
    for (const [mapKey, record] of sessions.entries()) {
      if (now >= record.expiresAt) {
        removeEntry(mapKey);
      }
    }
    // Pass 2: FIFO eviction (Map preserves insertion order) until under cap.
    while (sessions.size >= maxEntries) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey === undefined) break;
      removeEntry(oldestKey);
    }
  }

  const store: SessionStore & { [MEMORY_SESSION_STORE_BRAND]: true } = {
    [MEMORY_SESSION_STORE_BRAND]: true,
    async create(record) {
      const mapKey = key(record.applicationId, record.sessionIdHash);
      if (sessions.has(mapKey)) {
        removeEntry(mapKey);
      } else {
        evictIfFull(record.createdAt);
      }
      const copy = { ...record };
      sessions.set(mapKey, copy);
      indexAdd(byUser, userKey(copy.applicationId, copy.userLookup), mapKey);
    },
    async getByIdHash(q) {
      return sessions.get(key(q.applicationId, q.sessionIdHash)) ?? null;
    },
    async deleteByIdHash(q) {
      return removeEntry(key(q.applicationId, q.sessionIdHash));
    },
    async deleteForUser(q) {
      const uKey = userKey(q.applicationId, q.userLookup);
      const keys = byUser.get(uKey);
      if (!keys) return 0;
      let deleted = 0;
      for (const mapKey of [...keys]) {
        if (removeEntry(mapKey)) deleted += 1;
      }
      return deleted;
    },
    async countForUser(q) {
      return byUser.get(userKey(q.applicationId, q.userLookup))?.size ?? 0;
    },
    async evictOldestForUser(q) {
      const uKey = userKey(q.applicationId, q.userLookup);
      const keys = byUser.get(uKey);
      if (!keys || keys.size <= q.keep) return 0;
      const rows: ProtectedSessionRecord[] = [];
      for (const mapKey of keys) {
        const record = sessions.get(mapKey);
        if (record) rows.push(record);
      }
      rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      const toDelete = rows.slice(0, Math.max(0, rows.length - q.keep));
      for (const record of toDelete) {
        removeEntry(key(record.applicationId, record.sessionIdHash));
      }
      return toDelete.length;
    },
    async deleteExpired(now) {
      let deleted = 0;
      for (const [mapKey, record] of [...sessions.entries()]) {
        if (now >= record.expiresAt) {
          removeEntry(mapKey);
          deleted += 1;
        }
      }
      return deleted;
    },
  };
  return store;
}

export function createMemoryLoginTransactionStore(
  options?: MemoryStoreOptions,
): LoginTransactionStore {
  const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_MAX_MEMORY_ENTRIES));
  const transactions = new Map<string, ProtectedLoginTransaction>();
  const byBinding = new Map<string, Set<string>>();

  function key(applicationId: string, stateHash: string): string {
    return `${applicationId}:${stateHash}`;
  }

  function bindingKey(applicationId: string, browserBindingHash: string): string {
    return `${applicationId}:${browserBindingHash}`;
  }

  function removeEntry(mapKey: string): boolean {
    const existing = transactions.get(mapKey);
    if (!existing) return false;
    transactions.delete(mapKey);
    indexRemove(byBinding, bindingKey(existing.applicationId, existing.browserBindingHash), mapKey);
    return true;
  }

  function evictIfFull(now: Date): void {
    if (transactions.size < maxEntries) return;
    for (const [mapKey, record] of transactions.entries()) {
      if (now >= record.expiresAt) {
        removeEntry(mapKey);
      }
    }
    while (transactions.size >= maxEntries) {
      const oldestKey = transactions.keys().next().value;
      if (oldestKey === undefined) break;
      removeEntry(oldestKey);
    }
  }

  const store: LoginTransactionStore & { [MEMORY_TRANSACTION_STORE_BRAND]: true } = {
    [MEMORY_TRANSACTION_STORE_BRAND]: true,
    async create(record) {
      const mapKey = key(record.applicationId, record.stateHash);
      if (transactions.has(mapKey)) {
        removeEntry(mapKey);
      } else {
        evictIfFull(record.createdAt);
      }
      const copy = { ...record };
      transactions.set(mapKey, copy);
      indexAdd(byBinding, bindingKey(copy.applicationId, copy.browserBindingHash), mapKey);
    },
    async consume(q) {
      const mapKey = key(q.applicationId, q.stateHash);
      const record = transactions.get(mapKey);
      if (!record) return null;
      if (record.providerId !== q.providerId) return null;
      if (record.browserBindingHash !== q.browserBindingHash) return null;
      if (q.now >= record.expiresAt) {
        removeEntry(mapKey);
        return null;
      }
      removeEntry(mapKey);
      return record as ConsumedLoginTransaction;
    },
    async countForBinding(q) {
      return byBinding.get(bindingKey(q.applicationId, q.browserBindingHash))?.size ?? 0;
    },
    async evictOldestForBinding(q) {
      const bKey = bindingKey(q.applicationId, q.browserBindingHash);
      const keys = byBinding.get(bKey);
      if (!keys || keys.size <= q.keep) return 0;
      const rows: ProtectedLoginTransaction[] = [];
      for (const mapKey of keys) {
        const record = transactions.get(mapKey);
        if (record) rows.push(record);
      }
      rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
      const toDelete = rows.slice(0, Math.max(0, rows.length - q.keep));
      for (const record of toDelete) {
        removeEntry(key(record.applicationId, record.stateHash));
      }
      return toDelete.length;
    },
    async deleteExpired(now) {
      let deleted = 0;
      for (const [mapKey, record] of [...transactions.entries()]) {
        if (now >= record.expiresAt) {
          removeEntry(mapKey);
          deleted += 1;
        }
      }
      return deleted;
    },
  };
  return store;
}
