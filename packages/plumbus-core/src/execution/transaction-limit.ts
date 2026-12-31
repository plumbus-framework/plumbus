import { AsyncLocalStorage } from 'node:async_hooks';

/** Runs `work` once a transaction slot is free. */
export type TransactionLimit = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * Limit how many transactions are open at once; the others wait in order.
 *
 * A transactional handler keeps one connection open while its audit rows are written on another
 * one. When every connection is held by such a handler, none of them can ever finish.
 *
 * Work started inside a transaction that still holds its slot runs without waiting for one:
 * its parent cannot finish, and so free the slot, before it does.
 */
export function createTransactionLimit(max: number): TransactionLimit {
  const waiting: Array<() => void> = [];
  const holder = new AsyncLocalStorage<{ open: boolean }>();
  let open = 0;

  return async (work) => {
    if (holder.getStore()?.open) return work();
    if (open < max) open += 1;
    // A finishing transaction hands its slot over, so `open` stays the same.
    else await new Promise<void>((resolve) => waiting.push(resolve));
    const slot = { open: true };
    try {
      return await holder.run(slot, work);
    } finally {
      // Work it left running outlives the slot, and waits for its own from here on.
      slot.open = false;
      const next = waiting.shift();
      if (next) next();
      else open -= 1;
    }
  };
}

/** Connection limit of the driver behind `db` (postgres.js and node-postgres), when known. */
export function databasePoolMax(db: unknown): number | undefined {
  const max = databaseClient(db)?.options?.max;
  return typeof max === 'number' && Number.isFinite(max) && max > 0 ? max : undefined;
}

type DatabaseClient = { options?: { max?: unknown } };

function databaseClient(db: unknown): DatabaseClient | undefined {
  const client = (db as { $client?: unknown } | undefined)?.$client;
  return client !== null && (typeof client === 'object' || typeof client === 'function')
    ? (client as DatabaseClient)
    : undefined;
}

const databaseLimits = new WeakMap<DatabaseClient, TransactionLimit>();

/**
 * The limit all capability transactions on one connection pool share, whoever opens them: HTTP
 * and MCP requests, chat, and a worker in the same process. It leaves one connection free, which
 * the others take turns using to write their audit rows, so every one of them can finish.
 *
 * `undefined` when the size of the pool is not known.
 */
export function databaseTransactionLimit(db: unknown): TransactionLimit | undefined {
  const client = databaseClient(db);
  const poolMax = databasePoolMax(db);
  if (!client || poolMax === undefined) return undefined;
  let limit = databaseLimits.get(client);
  if (!limit) {
    limit = createTransactionLimit(Math.max(1, Math.floor(poolMax) - 1));
    databaseLimits.set(client, limit);
  }
  return limit;
}
