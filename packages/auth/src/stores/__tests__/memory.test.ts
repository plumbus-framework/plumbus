import { describe, expect, it } from 'vitest';
import {
  createMemoryLoginTransactionStore,
  createMemorySessionStore,
  isMemoryLoginTransactionStore,
  isMemorySessionStore,
} from '../memory.js';
import { describeLoginTransactionStoreContract, describeSessionStoreContract } from './contract.js';

describeSessionStoreContract('memory', createMemorySessionStore);
describeLoginTransactionStoreContract('memory', createMemoryLoginTransactionStore);

describe('memory auth store bounds & eviction', () => {
  it('identifies memory stores via internal brand predicates', () => {
    expect(isMemorySessionStore(createMemorySessionStore())).toBe(true);
    expect(isMemoryLoginTransactionStore(createMemoryLoginTransactionStore())).toBe(true);
    expect(isMemorySessionStore({})).toBe(false);
    expect(isMemoryLoginTransactionStore({})).toBe(false);
  });

  it('enforces global maxEntries under cookieless login flood with unique bindings', async () => {
    const store = createMemoryLoginTransactionStore({ maxEntries: 50 });
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60_000);

    for (let i = 0; i < 200; i++) {
      await store.create({
        applicationId: 'app',
        stateHash: `state-${i}`,
        providerId: 'oidc',
        browserBindingHash: `unique-binding-${i}`,
        encryptedEnvelope: { keyId: 'k1', iv: 'iv', ciphertext: 'ct', tag: 'tag' },
        createdAt: new Date(now.getTime() + i),
        expiresAt,
      });
    }

    // Oldest 150 entries must have been evicted; newest 50 remain consumable.
    expect(
      await store.countForBinding({ applicationId: 'app', browserBindingHash: 'unique-binding-0' }),
    ).toBe(0);
    expect(
      await store.countForBinding({
        applicationId: 'app',
        browserBindingHash: 'unique-binding-199',
      }),
    ).toBe(1);
    const deleted = await store.deleteExpired(new Date(expiresAt.getTime() + 1));
    expect(deleted).toBe(50);
  });

  it('enforces global maxEntries on session store while keeping user index accurate', async () => {
    const store = createMemorySessionStore({ maxEntries: 25 });
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60_000);

    for (let i = 0; i < 100; i++) {
      await store.create({
        applicationId: 'app',
        sessionIdHash: `sid-${i}`,
        userLookup: `user-${i % 10}`,
        csrfHash: `csrf-${i}`,
        encryptedEnvelope: { keyId: 'k1', iv: 'iv', ciphertext: 'ct', tag: 'tag' },
        createdAt: new Date(now.getTime() + i),
        expiresAt,
      });
    }

    expect(await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-0' })).toBeNull();
    expect(
      await store.getByIdHash({ applicationId: 'app', sessionIdHash: 'sid-99' }),
    ).not.toBeNull();
    const deleted = await store.deleteExpired(new Date(expiresAt.getTime() + 1));
    expect(deleted).toBe(25);
    expect(await store.countForUser({ applicationId: 'app', userLookup: 'user-9' })).toBe(0);
  });
});
