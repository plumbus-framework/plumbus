import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { DataValidationError } from '../errors/index.js';
import type { ExecutionContext } from '../types/context.js';

/**
 * In a transactional capability that runs as a flow step: commit its transaction only if this
 * worker still owns the step then; otherwise it rolls back with `LeaseLostError`. Call it
 * anywhere in the handler, or in a nested capability that shares the transaction. It only marks
 * the transaction: the check runs once, right before the commit, so nothing is locked meanwhile.
 *
 * `defineFlow({ fenceWrites: true })` does this for every such step without a call. A step that
 * runs outside a transaction (AI or external effects) uses {@link withFlowLease}. Outside a
 * flow step this does nothing, so a capability can be shared with other callers.
 */
export function requireFlowLease(ctx: ExecutionContext): void {
  if (ctx.__runtime?.flowLease === undefined) return;
  const scope = ctx.__runtime.transactionScope;
  // A lazily opened transaction that never opens writes nothing, so there is nothing to check.
  if (scope === undefined || (scope.db === undefined && scope.acquire === undefined)) {
    throw new DataValidationError(
      'requireFlowLease needs a database transaction, the one of an action capability without AI or external effects. Use withFlowLease to open one.',
      { flowId: ctx.flowId, step: ctx.step },
    );
  }
  scope.requireLease = true;
}

/**
 * Run `work` in a transaction that commits only if this worker still owns the flow step then,
 * for steps that run outside one, for example to save the result of an AI call. `db` is the
 * app's database, which also holds the flow tables. Outside a flow step it is a plain
 * transaction.
 */
export function withFlowLease<T>(
  ctx: ExecutionContext,
  db: PostgresJsDatabase,
  work: (tx: PostgresJsDatabase) => Promise<T>,
): Promise<T> {
  return db.transaction(async (opened) => {
    const tx = opened as unknown as PostgresJsDatabase;
    const result = await work(tx);
    await ctx.__runtime?.flowLease?.assert(tx);
    return result;
  });
}
