import type {
  ConsumedLoginTransaction,
  LoginTransactionStore,
  ProtectedLoginTransaction,
  ProtectedSessionRecord,
  SessionStore,
} from './types.js';
import { AuthStoreCapacityError, AuthStoreErrorCode } from './errors.js';
import { GroupIndex } from './group-index.js';

const MEMORY_SESSION_STORE_BRAND = Symbol('plumbus.auth.memorySessionStore');
const MEMORY_TRANSACTION_STORE_BRAND = Symbol('plumbus.auth.memoryTransactionStore');

const DEFAULT_MAX_MEMORY_ENTRIES = 10_000;

export interface MemoryStoreOptions {
  /**
   * Maximum entries retained in memory (default: 10_000).
   *
   * Session store: when full, expired sessions are swept, then the oldest session of the
   * same application and user is replaced. A user with no session yet takes the least
   * recently used session of the user holding the most sessions in the same application,
   * if that user holds more than one (fair share); otherwise the least recently used
   * session of the same application is evicted (as in 0.3.2, but scoped to the
   * application). Only when the application holds no session at all (the store is full of
   * other applications' sessions) is the store-wide oldest session evicted, as in 0.3.2,
   * so that application's first login is admitted.
   *
   * Login transaction store: when full, expired transactions are swept, then the oldest
   * transaction of the client bucket (`clientBucket`: IPv4 address / IPv6 /48) holding
   * the most outstanding transactions is evicted, so a flooding client evicts its own.
   * When every bucket holds one transaction, the oldest overall is evicted.
   */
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

export function createMemorySessionStore(options?: MemoryStoreOptions): SessionStore {
  const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_MAX_MEMORY_ENTRIES));
  const sessions = new Map<string, ProtectedSessionRecord>();
  /** Per application: user lookup → session map keys, least recently used first. */
  const usersByApp = new Map<string, GroupIndex>();
  /** Application id → session map keys, least recently used first. */
  const byApp = new GroupIndex();
  /**
   * Lower bound on `expiresAt.getTime()` across all live entries in `sessions`.
   * Updated on insert and refreshed to the exact minimum during `sweepExpired`.
   * Lets `makeRoomFor` and `deleteExpired` skip O(N) scans in O(1) when `now < minExpiresAt`.
   */
  let minExpiresAt = Number.POSITIVE_INFINITY;

  function key(applicationId: string, sessionIdHash: string): string {
    return `${applicationId}:${sessionIdHash}`;
  }

  function users(applicationId: string): GroupIndex {
    let index = usersByApp.get(applicationId);
    if (!index) {
      index = new GroupIndex();
      usersByApp.set(applicationId, index);
    }
    return index;
  }

  function removeEntry(mapKey: string): boolean {
    const existing = sessions.get(mapKey);
    if (!existing) return false;
    sessions.delete(mapKey);
    usersByApp.get(existing.applicationId)?.remove(existing.userLookup, mapKey);
    byApp.remove(existing.applicationId, mapKey);
    if (sessions.size === 0) {
      minExpiresAt = Number.POSITIVE_INFINITY;
    }
    return true;
  }

  function sweepExpired(now: Date): number {
    const nowMs = now.getTime();
    if (nowMs < minExpiresAt) return 0;
    let deleted = 0;
    let nextMin = Number.POSITIVE_INFINITY;
    // Deleting the current entry while iterating a Map is safe and avoids copying it.
    for (const [mapKey, record] of sessions) {
      const expMs = record.expiresAt.getTime();
      if (nowMs >= expMs) {
        if (removeEntry(mapKey)) {
          deleted += 1;
        }
      } else if (expMs < nextMin) {
        nextMin = expMs;
      }
    }
    minExpiresAt = nextMin;
    return deleted;
  }

  /** Evict the oldest sessions of one (application, user) until at most `keep` remain. */
  function evictUserOverflow(applicationId: string, userLookup: string, keep: number): number {
    const keys = usersByApp.get(applicationId)?.members(userLookup);
    if (!keys || keys.size <= keep) return 0;
    const rows: Array<{ mapKey: string; createdAt: number }> = [];
    for (const mapKey of keys) {
      const record = sessions.get(mapKey);
      if (record) rows.push({ mapKey, createdAt: record.createdAt.getTime() });
    }
    rows.sort((a, b) => a.createdAt - b.createdAt);
    let deleted = 0;
    for (const row of rows.slice(0, Math.max(0, rows.length - keep))) {
      if (removeEntry(row.mapKey)) deleted += 1;
    }
    return deleted;
  }

  /**
   * Make room for one new session of `record`'s user when the store is full.
   *
   * Order:
   * 1. sweep expired sessions;
   * 2. evict the oldest session of the *same* application and user;
   * 3. fair share: a user with no session yet takes the least recently used session of
   *    the user holding the most sessions in the *same* application, if that user holds
   *    strictly more than one;
   * 4. otherwise evict the least recently used session of the *same* application (the
   *    0.3.2 eviction, scoped to the application);
   * 5. only when the application holds no session at all (the store is full of other
   *    applications' sessions) evict the store-wide oldest session (0.3.2 behaviour);
   * 6. `AuthStoreCapacityError` only if nothing at all can be evicted.
   */
  function makeRoomFor(record: ProtectedSessionRecord): number {
    if (sessions.size < maxEntries) return 0;
    sweepExpired(record.createdAt);
    if (sessions.size < maxEntries) return 0;
    const appUsers = users(record.applicationId);
    const own = appUsers.size(record.userLookup);
    if (own > 0) {
      return evictUserOverflow(record.applicationId, record.userLookup, own - 1);
    }
    const heaviest = appUsers.largest();
    if (heaviest && heaviest.size > 1) {
      return removeEntry(heaviest.oldest) ? 1 : 0;
    }
    const leastRecent = byApp.members(record.applicationId)?.values().next().value;
    if (leastRecent !== undefined && removeEntry(leastRecent)) return 1;
    // This application holds no session in a store full of other applications' sessions
    // (one store shared across applications). Evict the store-wide oldest session, as 0.3.2
    // did, rather than refusing the application's first login.
    const oldest = sessions.keys().next().value;
    if (oldest !== undefined && removeEntry(oldest)) return 1;
    throw new AuthStoreCapacityError(AuthStoreErrorCode.SessionCapacity, maxEntries);
  }

  function cloneSessionRecord(record: ProtectedSessionRecord): ProtectedSessionRecord {
    return {
      ...record,
      createdAt: new Date(record.createdAt.getTime()),
      expiresAt: new Date(record.expiresAt.getTime()),
    };
  }

  function insert(record: ProtectedSessionRecord): void {
    const copy = cloneSessionRecord(record);
    const mapKey = key(copy.applicationId, copy.sessionIdHash);
    sessions.set(mapKey, copy);
    users(copy.applicationId).add(copy.userLookup, mapKey);
    byApp.add(copy.applicationId, mapKey);
    const expMs = copy.expiresAt.getTime();
    if (expMs < minExpiresAt) {
      minExpiresAt = expMs;
    }
  }

  const store: SessionStore & { [MEMORY_SESSION_STORE_BRAND]: true } = {
    [MEMORY_SESSION_STORE_BRAND]: true,
    async create(record) {
      const mapKey = key(record.applicationId, record.sessionIdHash);
      if (sessions.has(mapKey)) {
        removeEntry(mapKey);
      } else {
        makeRoomFor(record);
      }
      insert(record);
    },
    async createWithSessionCap(record, keep) {
      const mapKey = key(record.applicationId, record.sessionIdHash);
      removeEntry(mapKey);
      // Per-user cap first: the user's own oldest sessions make room before the global cap is considered.
      let evicted = evictUserOverflow(
        record.applicationId,
        record.userLookup,
        Math.max(0, Math.floor(keep) - 1),
      );
      evicted += makeRoomFor(record);
      insert(record);
      return evicted;
    },
    async getByIdHash(q) {
      const mapKey = key(q.applicationId, q.sessionIdHash);
      const record = sessions.get(mapKey);
      if (!record) return null;
      // Track use so fair-share eviction takes the least recently used session.
      usersByApp.get(record.applicationId)?.touch(record.userLookup, mapKey);
      byApp.touch(record.applicationId, mapKey);
      return cloneSessionRecord(record);
    },
    async deleteByIdHash(q) {
      return removeEntry(key(q.applicationId, q.sessionIdHash));
    },
    async deleteForUser(q) {
      const keys = usersByApp.get(q.applicationId)?.members(q.userLookup);
      if (!keys) return 0;
      let deleted = 0;
      for (const mapKey of [...keys]) {
        if (removeEntry(mapKey)) deleted += 1;
      }
      return deleted;
    },
    async countForUser(q) {
      return usersByApp.get(q.applicationId)?.size(q.userLookup) ?? 0;
    },
    async evictOldestForUser(q) {
      return evictUserOverflow(q.applicationId, q.userLookup, q.keep);
    },
    async deleteExpired(now) {
      return sweepExpired(now);
    },
  };
  return store;
}

export function createMemoryLoginTransactionStore(
  options?: MemoryStoreOptions,
): LoginTransactionStore {
  const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_MAX_MEMORY_ENTRIES));
  const transactions = new Map<string, ProtectedLoginTransaction>();
  const byBinding = new GroupIndex();
  /** Client bucket → transaction map keys, oldest first. */
  const byClient = new GroupIndex();

  function key(applicationId: string, stateHash: string): string {
    return `${applicationId}:${stateHash}`;
  }

  function bindingKey(applicationId: string, browserBindingHash: string): string {
    return `${applicationId}:${browserBindingHash}`;
  }

  /** Transactions without a client bucket are each their own bucket. */
  function clientKey(record: ProtectedLoginTransaction, mapKey: string): string {
    return record.clientBucket ? `client:${record.clientBucket}` : `tx:${mapKey}`;
  }

  function removeEntry(mapKey: string): boolean {
    const existing = transactions.get(mapKey);
    if (!existing) return false;
    transactions.delete(mapKey);
    byBinding.remove(bindingKey(existing.applicationId, existing.browserBindingHash), mapKey);
    byClient.remove(clientKey(existing, mapKey), mapKey);
    return true;
  }

  /**
   * Make room for one new login transaction when the store is full.
   *
   * Login transactions are short-lived and cheap to lose: an evicted transaction only
   * makes its callback fail safely (`login_failed`) and the user can start again. So a
   * full store never refuses a new login. It sweeps expired transactions, then evicts
   * the oldest transaction of the client bucket holding the most outstanding
   * transactions — a client flooding login starts evicts its own pending logins, not a
   * legitimate user's that is waiting on the identity provider. When every bucket holds
   * exactly one transaction, the oldest overall is evicted.
   */
  function makeRoom(now: Date): void {
    if (transactions.size < maxEntries) return;
    // Insertion order is creation order, so the oldest (first to expire) rows are at the
    // front. Sweeping only the front keeps a flood at capacity O(1) per create; expired
    // rows elsewhere (e.g. another application with a longer TTL) are removed by the
    // runtime's periodic `deleteExpired` sweep.
    for (const [mapKey, record] of transactions) {
      if (now < record.expiresAt) break;
      removeEntry(mapKey);
    }
    while (transactions.size >= maxEntries) {
      const heaviest = byClient.largest();
      const victim =
        heaviest && heaviest.size > 1 ? heaviest.oldest : transactions.keys().next().value;
      if (victim === undefined) break;
      removeEntry(victim);
    }
  }

  function cloneLoginTransaction(record: ProtectedLoginTransaction): ProtectedLoginTransaction {
    return {
      ...record,
      createdAt: new Date(record.createdAt.getTime()),
      expiresAt: new Date(record.expiresAt.getTime()),
    };
  }

  const store: LoginTransactionStore & { [MEMORY_TRANSACTION_STORE_BRAND]: true } = {
    [MEMORY_TRANSACTION_STORE_BRAND]: true,
    supportsClientBucket: true,
    async create(record) {
      const mapKey = key(record.applicationId, record.stateHash);
      if (transactions.has(mapKey)) {
        removeEntry(mapKey);
      } else {
        makeRoom(record.createdAt);
      }
      const copy = cloneLoginTransaction(record);
      transactions.set(mapKey, copy);
      byBinding.add(bindingKey(copy.applicationId, copy.browserBindingHash), mapKey);
      byClient.add(clientKey(copy, mapKey), mapKey);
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
      return cloneLoginTransaction(record) as ConsumedLoginTransaction;
    },
    async countForBinding(q) {
      return byBinding.size(bindingKey(q.applicationId, q.browserBindingHash));
    },
    async evictOldestForBinding(q) {
      const keys = byBinding.members(bindingKey(q.applicationId, q.browserBindingHash));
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
