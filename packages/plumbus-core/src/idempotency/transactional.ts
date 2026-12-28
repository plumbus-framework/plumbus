import { IdempotencyConfigError } from '../errors/index.js';
import { getCanonicalCapabilityName } from '../execution/canonical-name.js';
import type { CapabilityContract } from '../types/capability.js';
import { isInMemoryIdempotencyStore } from './in-memory-store.js';
import type { IdempotencyStore } from './store.js';

/** True when the capability demands `idempotency: { commit: 'transactional' }`. */
export function requiresTransactionalIdempotency(
  capability: Pick<CapabilityContract, 'idempotency'>,
): boolean {
  return capability.idempotency?.commit === 'transactional';
}

/** Why `store` cannot commit a result with the business transaction, or `undefined` when it can. */
export function transactionalStoreProblem(store: IdempotencyStore | undefined): string | undefined {
  if (store === undefined || isInMemoryIdempotencyStore(store)) {
    return 'an in-memory idempotency store loses its keys on restart';
  }
  return typeof store.completeInTransaction === 'function'
    ? undefined
    : 'its idempotency store has no completeInTransaction';
}

/**
 * Startup check: refuse a store or configuration that cannot keep the promise of a capability declared
 * `idempotency: { commit: 'transactional' }`. Throws `IdempotencyConfigError` naming them.
 */
export function assertTransactionalIdempotency(
  capabilities: readonly CapabilityContract[],
  store: IdempotencyStore | undefined,
  options: {
    /** `execution.transactionalOutbox` of the app's configuration. */
    transactionalOutbox?: boolean;
  } = {},
): void {
  const strict = capabilities.filter(requiresTransactionalIdempotency);
  if (strict.length === 0) return;
  const problem =
    options.transactionalOutbox === false
      ? 'execution.transactionalOutbox is off, so no capability runs in a transaction'
      : transactionalStoreProblem(store);
  if (problem === undefined) return;
  const names = strict.map((cap) => getCanonicalCapabilityName(cap));
  throw new IdempotencyConfigError(
    `${names.join(', ')} declare(s) idempotency.commit 'transactional', but ${problem}. Use createPostgresIdempotencyStore(db) on the app's database.`,
    { capabilities: names },
  );
}
