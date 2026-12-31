import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { EntityRegistry } from '../data/registry.js';
import { createEventEmitter } from '../events/emitter.js';
import type { EventRegistry } from '../events/registry.js';
import type { AuditService } from '../types/audit.js';
import type { CapabilityContract } from '../types/capability.js';
import type { ExecutionContext, TransactionScope, WithTransactionFn } from '../types/context.js';
import { CapabilityKind } from '../types/enums.js';
import { databaseTransactionLimit, type TransactionLimit } from './transaction-limit.js';

export interface TransactionRunnerConfig {
  db: PostgresJsDatabase;
  entities: EntityRegistry;
  events: EventRegistry;
  getAuth: () => import('../types/security.js').AuthContext;
  getAudit: () => AuditService;
  getCausationId?: () => string | undefined;
  correlationId?: string;
  bypassTenantScope?: boolean;
  encryptionKey?: Buffer;
  /** A tighter limit than the one all transactions on this connection pool share. */
  transactionLimit?: TransactionLimit;
}

/**
 * Build a `withTransaction` hook that runs work inside `db.transaction`,
 * providing tx-scoped data + events while audit stays on the outer db.
 */
export function createTransactionRunner(config: TransactionRunnerConfig): WithTransactionFn {
  const {
    db,
    entities,
    events: eventRegistry,
    getAuth,
    getAudit,
    getCausationId,
    correlationId,
    bypassTenantScope,
    encryptionKey,
    transactionLimit,
  } = config;

  const poolLimit = databaseTransactionLimit(db);

  function createScope(tx: PostgresJsDatabase): TransactionScope {
    const auth = getAuth();
    const audit = getAudit();
    const data = entities.createDataService({
      db: tx,
      auth,
      audit,
      bypassTenantScope,
      encryptionKey,
    });
    const events = createEventEmitter({
      db: tx,
      auth,
      registry: eventRegistry,
      audit,
      correlationId,
      getCausationId,
    });
    return { data, events, db: tx };
  }

  return async <T>(fn: (scope: TransactionScope) => Promise<T>): Promise<T> => {
    const deferred: Array<() => Promise<void>> = [];
    const rollback: Array<() => Promise<void>> = [];
    // Idempotent calls whose results are stored on commit; repeats in this transaction read it.
    const pendingIdempotency: NonNullable<TransactionScope['pendingIdempotency']> = new Map();
    let result: T;
    try {
      const transaction = () =>
        db.transaction(async (tx) => {
          const scope = createScope(tx);
          scope.deferred = deferred;
          scope.rollback = rollback;
          scope.pendingIdempotency = pendingIdempotency;
          return fn(scope);
        });
      const open = poolLimit ? () => poolLimit(transaction) : transaction;
      result = await (transactionLimit ? transactionLimit(open) : open());
    } catch (err) {
      // Release work that only made sense if the transaction committed (idempotency claims).
      for (const callback of rollback) {
        try {
          await callback();
        } catch (rollbackErr) {
          console.error('[plumbus] rollback callback failed', rollbackErr);
        }
      }
      pendingIdempotency.clear();
      throw err;
    }
    // Post-commit callbacks must not fail the already-committed capability or
    // skip remaining work (flows/jobs/audits). Isolate each callback.
    for (const callback of deferred) {
      try {
        await callback();
      } catch (err) {
        console.error('[plumbus] deferred post-commit callback failed', err);
      }
    }
    pendingIdempotency.clear();
    return result;
  };
}

function readTransactionalOutboxKillSwitch(ctx: ExecutionContext): boolean {
  const execution = (ctx.config as { execution?: { transactionalOutbox?: boolean } }).execution;
  return execution?.transactionalOutbox === false;
}

/**
 * Whether executeCapability should wrap handler + output validation in a transaction.
 * Default ON for action/eventHandler; auto-excludes AI effects and job kind.
 */
export function shouldUseTransactionalOutbox(
  capability: CapabilityContract,
  ctx: ExecutionContext,
): boolean {
  return isTransactional(capability) && !readTransactionalOutboxKillSwitch(ctx);
}

/** Whether the capability's own definition makes it run in a transaction. */
export function isTransactional(capability: CapabilityContract): boolean {
  return (
    capability.transactional !== false &&
    capability.effects.ai !== true &&
    (capability.effects.external ?? []).length === 0 &&
    (capability.kind === CapabilityKind.Action || capability.kind === CapabilityKind.EventHandler)
  );
}

/** Thrown inside a transaction to roll back on invalid handler output. */
export class CapabilityOutputValidationError extends Error {
  readonly issues: unknown;

  constructor(issues: unknown) {
    super('Invalid output from capability');
    this.name = 'CapabilityOutputValidationError';
    this.issues = issues;
  }
}
