import {
  assertBoundedHeapGrowth,
  assertGarbageCollected,
  describe,
  expect,
  it,
} from '@plumbus/core/testing';
import { createMemoryLoginTransactionStore, createMemorySessionStore } from '../stores/memory.js';

describe('@plumbus/auth Tier 2 memory & GC regressions', () => {
  it('evicts old sessions under login flood and lets evicted records be garbage-collected', async () => {
    const store = createMemorySessionStore({ maxEntries: 50 });

    await assertGarbageCollected(
      async (sentinel) => {
        const now = new Date();
        const expiresAt = new Date(now.getTime() + 60_000);
        // Attach sentinel on a custom envelope wrapper via extra field on the record object
        const firstRecord = Object.assign(
          {
            applicationId: 'app-gc',
            sessionRef: 'ref-0',
            sessionIdHash: 'hash-0',
            userLookup: 'user-0',
            principalEnvelope: 'env-0',
            csrfHash: 'csrf-0',
            schemaVersion: 1,
            createdAt: now,
            expiresAt,
          },
          { _sentinel: sentinel },
        );
        await store.create(firstRecord);
        for (let i = 1; i <= 80; i += 1) {
          await store.create({
            applicationId: 'app-gc',
            sessionRef: `ref-${i}`,
            sessionIdHash: `hash-${i}`,
            // Same user: at capacity the store replaces this user's oldest session
            // (it never evicts another user's session).
            userLookup: 'user-0',
            principalEnvelope: `env-${i}`,
            csrfHash: `csrf-${i}`,
            schemaVersion: 1,
            createdAt: now,
            expiresAt,
          });
        }
      },
      { label: 'evicted memory session record' },
    );
  });

  it('bounds heap growth under a 5,000-login transaction & session flood', async () => {
    const txStore = createMemoryLoginTransactionStore({ maxEntries: 200 });
    const sessionStore = createMemorySessionStore({ maxEntries: 200 });

    const baseMs = Date.now();
    await assertBoundedHeapGrowth({
      label: 'auth memory store flood soak',
      warmup: 250,
      iterations: 5_000,
      maxBytesPerIteration: 512,
      fn: async (i) => {
        const now = new Date(baseMs + i * 1_000);
        const expiresAt = new Date(baseMs + i * 1_000 + 60_000);
        await txStore.create({
          applicationId: 'app-soak',
          stateHash: `st-${i}`,
          browserBindingHash: `bind-${i}`,
          providerId: 'oidc',
          payloadEnvelope: `payload-${i}`,
          schemaVersion: 1,
          createdAt: now,
          expiresAt,
        });
        await sessionStore.create({
          applicationId: 'app-soak',
          sessionRef: `ref-${i}`,
          sessionIdHash: `hash-${i}`,
          userLookup: `user-${i % 1000}`,
          principalEnvelope: `env-${i}`,
          csrfHash: `csrf-${i}`,
          schemaVersion: 1,
          createdAt: now,
          expiresAt,
        });
      },
    });

    // Ensure old records were evicted cleanly
    const oldest = await sessionStore.getByIdHash({
      applicationId: 'app-soak',
      sessionIdHash: 'hash-0',
    });
    expect(oldest).toBeNull();
  });
});
