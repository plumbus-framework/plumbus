export interface ProtectedSessionRecord {
  applicationId: string;
  sessionRef: string;
  sessionIdHash: string;
  userLookup: string;
  principalEnvelope: string;
  csrfHash: string;
  schemaVersion: number;
  createdAt: Date;
  expiresAt: Date;
}

export interface SessionStore {
  create(record: ProtectedSessionRecord): Promise<void>;
  /** Postgres implementation runs insert + cap eviction in one transaction. */
  createWithSessionCap?(record: ProtectedSessionRecord, keep: number): Promise<number>;
  getByIdHash(q: {
    applicationId: string;
    sessionIdHash: string;
  }): Promise<ProtectedSessionRecord | null>;
  deleteByIdHash(q: { applicationId: string; sessionIdHash: string }): Promise<boolean>;
  deleteForUser(q: { applicationId: string; userLookup: string }): Promise<number>;
  countForUser(q: { applicationId: string; userLookup: string }): Promise<number>;
  evictOldestForUser(q: {
    applicationId: string;
    userLookup: string;
    keep: number;
  }): Promise<number>;
  deleteExpired(now: Date): Promise<number>;
}

export interface ProtectedLoginTransaction {
  applicationId: string;
  stateHash: string;
  browserBindingHash: string;
  providerId: string;
  payloadEnvelope: string;
  /**
   * HMAC of the client's network group (IPv4 address / IPv6 /48). When a store is full
   * it evicts the oldest transaction of the bucket holding the most, so a flooding
   * client evicts its own. `null`/absent: the transaction is its own bucket. Only set
   * for stores that declare `supportsClientBucket: true`.
   */
  clientBucket?: string | null;
  schemaVersion: number;
  createdAt: Date;
  expiresAt: Date;
}

export interface ConsumedLoginTransaction extends ProtectedLoginTransaction {}

export interface LoginTransactionStore {
  /**
   * `true` when `create()` accepts the optional `clientBucket` field (the built-in memory
   * and Postgres stores). Stores that do not declare it receive records without a
   * `clientBucket` key, exactly as in @plumbus/auth 0.3.2, so strict custom persisters
   * keep working; they lose only per-client eviction fairness.
   */
  readonly supportsClientBucket?: boolean;
  create(record: ProtectedLoginTransaction): Promise<void>;
  consume(q: {
    applicationId: string;
    stateHash: string;
    browserBindingHash: string;
    providerId: string;
    now: Date;
  }): Promise<ConsumedLoginTransaction | null>;
  countForBinding(q: { applicationId: string; browserBindingHash: string }): Promise<number>;
  evictOldestForBinding(q: {
    applicationId: string;
    browserBindingHash: string;
    keep: number;
  }): Promise<number>;
  deleteExpired(now: Date): Promise<number>;
}
