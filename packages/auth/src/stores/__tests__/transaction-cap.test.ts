import { drizzle } from 'drizzle-orm/pg-proxy';
import { describe, expect, it } from 'vitest';
import { createPostgresLoginTransactionStore } from '../postgres/index.js';

describe('PostgreSQL login transaction capacity', () => {
  it.each([
    { initial: 5, lost: 0, remaining: 3, attempts: 3 },
    { initial: 5, lost: 1, remaining: 3, attempts: 4 },
    { initial: 100, lost: 0, remaining: 37, attempts: 64 },
    { initial: 5, lost: 64, remaining: 6, attempts: 64 },
  ])('bounds eviction attempts with $initial rows and $lost lost races', async (scenario) => {
    let size = scenario.initial;
    let attempts = 0;
    let counts = 0;
    // Exercise the store's actual SQL limits without requiring a PostgreSQL server.
    const db = drizzle(async (sql, params) => {
      if (sql.includes('pg_catalog.pg_attribute')) return { rows: [{ present: true }] };
      if (sql.includes('as capped')) {
        counts++;
        return { rows: [{ count: Math.min(size, params[0]) }] };
      }
      if (sql.includes('with buckets')) {
        // Another request deleted this victim and inserted its replacement.
        expect(++attempts).toBeLessThanOrEqual(64);
        if (attempts <= scenario.lost) return { rows: [] };
        size--;
        return { rows: [{ id: attempts }] };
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
    expect(attempts).toBe(scenario.attempts);
    if (scenario.lost > 0) expect(counts).toBeGreaterThan(2);
  });
});
