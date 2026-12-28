// ── Idempotency Module ──
// Safe retries for capability calls on every transport. A caller-supplied idempotency key,
// scoped to the canonical capability name, tenant and user, makes a retried call return the
// stored result of the first one instead of running it again. HTTP (`@plumbus/api`), MCP
// (`@plumbus/mcp`) and `ctx.capabilities.invoke` share the store contract defined here;
// `executeIdempotent` (execution module) runs a capability through it.
//
// Key exports: IdempotencyStore, createInMemoryIdempotencyStore, createPostgresIdempotencyStore,
// idempotencyEntity, sweepExpiredIdempotencyKeys, hashIdempotencyPayload, buildIdempotencyStoreKey

export {
  buildIdempotencyStoreKey,
  canonicalIdempotencyJson,
  decodeIdempotencyResult,
  encodeIdempotencyResult,
  hashIdempotencyPayload,
  IDEMPOTENCY_PAYLOAD_HASH_VERSION,
  idempotencyStoreKeyCapability,
  isAnonymousIdempotencyPrincipal,
  legacyIdempotencyPayloadHash,
  parseIdempotencyTtl,
  principalsMatch,
  type IdempotencyClaimResult,
  type IdempotencyAbortOptions,
  type IdempotencyClaimOptions,
  type IdempotencyCompleteOptions,
  type IdempotencyPrincipal,
  type IdempotencyRecord,
  type IdempotencyStore,
  type IdempotencyStoreOptions,
} from './store.js';
export {
  createInMemoryIdempotencyStore,
  DEFAULT_IN_MEMORY_IDEMPOTENCY_MAX_ENTRIES,
  DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS,
  isInMemoryIdempotencyStore,
  type InMemoryIdempotencyStoreOptions,
} from './in-memory-store.js';
export {
  assertTransactionalIdempotency,
  requiresTransactionalIdempotency,
  transactionalStoreProblem,
} from './transactional.js';
export { idempotencyEntity, idempotencyKeysTable } from './entity.js';
export {
  createPostgresIdempotencyStore,
  DEFAULT_IDEMPOTENCY_ACQUIRE_TIMEOUT_MS,
  DEFAULT_IDEMPOTENCY_LEASE_MS,
  DEFAULT_IDEMPOTENCY_MAX_RESULT_BYTES,
  DEFAULT_IDEMPOTENCY_WAIT_TIMEOUT_MS,
  DEFAULT_POSTGRES_IDEMPOTENCY_TTL_MS,
  sweepExpiredIdempotencyKeys,
  type PostgresIdempotencyStoreOptions,
} from './postgres-store.js';
export {
  IdempotencyAbortedError,
  IdempotencyClaimLostError,
  IdempotencyConfigError,
  IdempotencyConflictError,
  IdempotencyInProgressError,
  IdempotencyPayloadError,
} from '../errors/index.js';
