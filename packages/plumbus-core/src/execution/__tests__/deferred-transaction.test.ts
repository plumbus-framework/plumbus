import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { describe, expect, it } from 'vitest';
import { DataPoolAcquireTimeoutError } from '../../errors/index.js';
import { createDeferredTransaction } from '../deferred-transaction.js';
import { createTransactionLimit } from '../transaction-limit.js';

/** A database that counts the transactions it was asked for. */
function database() {
  const counts = { begun: 0, open: 0 };
  const db = {
    async transaction(work: (tx: unknown) => Promise<void>) {
      counts.begun += 1;
      counts.open += 1;
      try {
        await work({});
      } finally {
        counts.open -= 1;
      }
    },
  } as unknown as PostgresJsDatabase;
  return { db, counts };
}

describe('createDeferredTransaction with a limit', () => {
  it('holds its slot until the transaction ends', async () => {
    const { db, counts } = database();
    const limit = createTransactionLimit(1);
    const first = createDeferredTransaction(db, undefined, limit);
    const second = createDeferredTransaction(db, undefined, limit);
    await first.open();
    const opening = second.open();
    await new Promise((resolve) => setImmediate(resolve));
    expect(counts).toEqual({ begun: 1, open: 1 });
    await first.commit();
    await opening;
    expect(counts).toEqual({ begun: 2, open: 1 });
    await second.rollback();
    expect(counts.open).toBe(0);
  });

  it('counts the wait for a slot towards the acquire timeout, and then takes no connection', async () => {
    const { db, counts } = database();
    const limit = createTransactionLimit(1);
    const first = createDeferredTransaction(db, undefined, limit);
    await first.open();
    const late = createDeferredTransaction(db, 10, limit);
    await expect(late.open()).rejects.toBeInstanceOf(DataPoolAcquireTimeoutError);
    await first.commit();
    const next = createDeferredTransaction(db, 1_000, limit);
    await next.open();
    await next.commit();
    expect(counts).toEqual({ begun: 2, open: 0 });
  });

  it('rejects an open whose work was rolled back while it waited for a slot', async () => {
    const { db, counts } = database();
    const limit = createTransactionLimit(1);
    const first = createDeferredTransaction(db, undefined, limit);
    await first.open();
    const waiting = createDeferredTransaction(db, undefined, limit);
    const opening = waiting.open();
    await waiting.rollback();
    await first.commit();
    await expect(opening).rejects.toThrow('given up');
    expect(counts).toEqual({ begun: 1, open: 0 });
  });
});
