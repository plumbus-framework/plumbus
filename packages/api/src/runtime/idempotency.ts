// Idempotency moved to @plumbus/core (src/idempotency) so HTTP, MCP and in-process callers
// share one store contract. These re-exports keep existing @plumbus/api imports working.
import { hashIdempotencyPayload } from '@plumbus/core';

export {
  buildIdempotencyStoreKey,
  createInMemoryIdempotencyStore,
  DEFAULT_IN_MEMORY_IDEMPOTENCY_MAX_ENTRIES,
  DEFAULT_IN_MEMORY_IDEMPOTENCY_TTL_MS,
  hashIdempotencyPayload,
  IdempotencyAbortedError,
  isAnonymousIdempotencyPrincipal,
  isInMemoryIdempotencyStore,
  parseIdempotencyTtl,
  principalsMatch,
  type IdempotencyAbortOptions,
  type IdempotencyClaimResult,
  type IdempotencyCompleteOptions,
  type IdempotencyPrincipal,
  type IdempotencyRecord,
  type IdempotencyStore,
  type IdempotencyStoreOptions,
  type InMemoryIdempotencyStoreOptions,
} from '@plumbus/core';

/** @deprecated Use `hashIdempotencyPayload` from `@plumbus/core` (SHA-256 of canonical JSON). */
export const hashPayload: (payload: unknown) => string = hashIdempotencyPayload;
