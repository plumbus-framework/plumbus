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

  it('sweeps expired login transactions before enforcing maxEntries and refuses to evict live logins', async () => {
    const store = createMemoryLoginTransactionStore({ maxEntries: 10 });
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60_000);

    for (let i = 0; i < 10; i++) {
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

    // Flood beyond capacity must reject rather than evict legitimate in-flight logins.
    await expect(
      store.create({
        applicationId: 'app',
        stateHash: 'state-overflow',
        providerId: 'oidc',
        browserBindingHash: 'unique-binding-overflow',
        encryptedEnvelope: { keyId: 'k1', iv: 'iv', ciphertext: 'ct', tag: 'tag' },
        createdAt: new Date(now.getTime() + 100),
        expiresAt,
      }),
    ).rejects.toThrow(/capacity reached/i);

    // Original in-flight login must remain intact.
    expect(
      await store.countForBinding({ applicationId: 'app', browserBindingHash: 'unique-binding-0' }),
    ).toBe(1);

    // Once expired, new creates sweep expired rows and succeed.
    await store.create({
      applicationId: 'app',
      stateHash: 'state-after-expiry',
      providerId: 'oidc',
      browserBindingHash: 'unique-binding-after',
      encryptedEnvelope: { keyId: 'k1', iv: 'iv', ciphertext: 'ct', tag: 'tag' },
      createdAt: new Date(expiresAt.getTime() + 1),
      expiresAt: new Date(expiresAt.getTime() + 60_000),
    });
    expect(
      await store.countForBinding({ applicationId: 'app', browserBindingHash: 'unique-binding-0' }),
    ).toBe(0);
    expect(
      await store.countForBinding({
        applicationId: 'app',
        browserBindingHash: 'unique-binding-after',
      }),
    ).toBe(1);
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
