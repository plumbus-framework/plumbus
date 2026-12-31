// ── Transaction limit ──
// Keeps one pool connection free when transactions need a second one to finish.

import { AsyncLocalStorage } from 'node:async_hooks';

/** Runs `work` once a transaction slot is free. */
export type TransactionLimit = <T>(work: () => Promise<T>) => Promise<T>;

/** Limit how many transactions are open at once; the others wait in order. */
export function createTransactionLimit(max: number): TransactionLimit {
  const waiting: Array<() => void> = [];
  let open = 0;

  return async (work) => {
    if (open < max) open += 1;
    // A finishing transaction hands its slot over, so `open` stays the same.
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else open -= 1;
    }
  };
}

type DatabaseClient = { options?: { max?: unknown } };

const databaseLimits = new WeakMap<DatabaseClient, TransactionLimit>();

/**
 * The limit shared by all capability transactions on one connection pool whose audit rows are
 * written outside the transaction, on a second connection. It leaves one connection free, which
 * they take turns using, so every one of them can finish.
 *
 * `undefined` when the pool size is not known (it is read from a postgres.js or node-postgres
 * client).
 */
export function databaseTransactionLimit(db: unknown): TransactionLimit | undefined {
  const client = (db as { $client?: DatabaseClient | null } | undefined)?.$client;
  const max = client?.options?.max;
  if (!client || typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return undefined;
  let limit = databaseLimits.get(client);
  if (!limit) {
    limit = createTransactionLimit(Math.max(1, Math.floor(max) - 1));
    databaseLimits.set(client, limit);
  }
  return limit;
}

/** One piece of work, whether its transaction is open, and the work it was started in. */
interface TransactionHolder {
  readonly limit: TransactionLimit;
  readonly parent: TransactionHolder | undefined;
  open: boolean;
}

const enclosing = new AsyncLocalStorage<TransactionHolder>();

function holdsSlot(holder: TransactionHolder | undefined, limit: TransactionLimit): boolean {
  for (let current = holder; current; current = current.parent) {
    if (current.open && current.limit === limit) return true;
  }
  return false;
}

/**
 * `limit` for the transaction of one piece of work, which may open it at any time.
 *
 * Work started inside another one whose transaction is open does not wait for a slot: the outer
 * work cannot finish, and so free its own, before the inner one does.
 */
export function limitTransactionOf(limit: TransactionLimit): {
  /** Holds a slot while the transaction it is given runs. */
  transaction: TransactionLimit;
  /** Runs the work itself. */
  run: <T>(work: () => Promise<T>) => Promise<T>;
} {
  const holder: TransactionHolder = { limit, parent: enclosing.getStore(), open: false };
  return {
    transaction: (work) => {
      const hold = async () => {
        holder.open = true;
        try {
          return await work();
        } finally {
          holder.open = false;
        }
      };
      return holdsSlot(holder.parent, limit) ? hold() : limit(hold);
    },
    run: (work) => enclosing.run(holder, work),
  };
}
