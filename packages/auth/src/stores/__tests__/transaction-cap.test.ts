import { drizzle } from 'drizzle-orm/pg-proxy';
import { describe, expect, it } from 'vitest';
import { createPostgresLoginTransactionStore } from '../postgres/index.js';

describe('PostgreSQL login transaction capacity', () => {
  it.each([
    { initial: 5, lost: 0, remaining: 3, budgets: [1000] },
    { initial: 5, lost: 1, remaining: 3, budgets: [1000, 998] },
    { initial: 5, lost: 3, remaining: 3, budgets: [1000, 1000] },
    { initial: 1100, lost: 0, remaining: 101, budgets: [1000] },
    { initial: 1100, lost: 1, remaining: 101, budgets: [1000, 1] },
    { initial: 5, lost: 64, remaining: 6, budgets: [1000, 1000] },
  ])('bounds batched eviction with $initial rows and $lost lost races', async (scenario) => {
    let size = scenario.initial;
    let lost = scenario.lost;
    const budgets: number[] = [];
    // Exercise the store's actual SQL limits without requiring a PostgreSQL server.
    const db = drizzle(async (sql, params) => {
      if (sql.includes('pg_catalog.pg_attribute')) return { rows: [{ present: true }] };
      if (sql.includes('with overflow_budget as')) {
        const [budget, cap, countLimit] = params;
        budgets.push(budget);
        expect(budgets.length).toBeLessThanOrEqual(2);
        expect(countLimit).toBe(cap + budget - 1);
        const count = Math.min(size, countLimit);
        const selected = Math.min(budget, Math.max(0, count - cap + 1));
        // A competing request removes these victims and inserts replacements.
        const replaced = Math.min(lost, selected);
        lost -= replaced;
        const evicted = selected - replaced;
        size -= evicted;
        return { rows: [{ count_before: count, evicted }] };
      }
      if (sql.includes('as capped')) {
        return { rows: [{ count: Math.min(size, params[0]) }] };
      }
      if (sql.startsWith('insert')) size++;
      else expect(sql).toContain('expires_at');
      return { rows: [] };
    });
    const store = createPostgresLoginTransactionStore(db as never, {
      maxOutstandingTransactions: 3,
    });
    await store.create({
      applicationId: 'app',
      stateHash: 'state',
      browserBindingHash: 'binding',
      providerId: 'test',
      payloadEnvelope: 'env',
      schemaVersion: 1,
      createdAt: new Date(0),
      expiresAt: new Date(60_000),
    });
    expect(size).toBe(scenario.remaining);
    expect(budgets).toEqual(scenario.budgets);
  });
});
