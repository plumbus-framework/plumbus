import { AsyncLocalStorage } from 'node:async_hooks';

/** Runs `work` once a transaction slot is free. */
export type TransactionLimit = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * Limit how many transactions background work keeps open at once; the others wait in order.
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
