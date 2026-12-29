import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStorageProtection } from '../../crypto/protection.js';
import {
  createMemoryLoginTransactionStore,
  createMemorySessionStore,
} from '../../stores/memory.js';
import { startFakeOidcProvider } from '../../testing/fake-oidc-provider.js';
import { createAuthRuntime, sweepExpired } from '../create-runtime.js';

const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('sweepExpired', () => {
  it('logs a failed sweep instead of rejecting', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(
      sweepExpired('sessions', () => Promise.reject(new Error('CONNECT_TIMEOUT'))),
    ).resolves.toBeUndefined();

    expect(consoleWarn).toHaveBeenCalledWith(
      '[@plumbus/auth] expired sessions sweep failed; retrying next sweep',
      { error: 'CONNECT_TIMEOUT' },
    );
  });

  it('stays quiet when the sweep succeeds', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await sweepExpired('login transactions', () => Promise.resolve(3));

    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it('background expiry sweep evicts expired principals from the in-memory principal cache', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const fake = await startFakeOidcProvider();
    let currentNow = new Date('2026-01-01T00:00:00.000Z');
    const sessionStore = createMemorySessionStore();
    const transactionStore = createMemoryLoginTransactionStore();
    const protection = await createStorageProtection(
      { activeKey: { id: 'k1', value: TEST_KEY } },
      { applicationId: 'sweep-app', environment: 'development' },
    );

    const runtime = createAuthRuntime(
      {
        applicationId: 'sweep-app',
        externalBaseUrl: 'http://127.0.0.1:3000',
        applicationBaseUrl: 'http://127.0.0.1:5173',
        defaultReturnPath: '/',
        errorPath: '/login/error',
        environment: 'development',
        session: { ttl: '1h' },
        providers: {
          oidc: {
            type: 'oidc',
            issuer: fake.issuer,
            clientId: 'client-1',
            clientSecret: 'secret-1',
            scopes: ['openid'],
          },
        },
        sessionStore,
        transactionStore,
        storageProtection: { activeKey: { id: 'k1', value: TEST_KEY } },
        resolveIdentity: async () => ({ status: 'admitted', userId: 'u-sweep' }),
        resolveAuthorization: async () => ({
          status: 'authorized',
          roles: ['member'],
          scopes: ['read'],
        }),
        deployment: { assumeSameSite: true },
      },
      { clock: () => currentNow },
    );

    await runtime.initialize();
    const parseSpy = vi.spyOn(JSON, 'parse');
    const principalDecryptCount = () =>
      parseSpy.mock.calls.filter(
        ([text]) => typeof text === 'string' && text.includes('"csrfToken"'),
      ).length;

    try {
      const cookieValue = 'sweep-session-cookie-value';
      const sessionRef = 'sweep-session-ref';
      const csrfToken = 'sweep-csrf-token';
      const sessionRecord = {
        applicationId: 'sweep-app',
        sessionRef,
        sessionIdHash: protection.hmac('session-id-hmac', cookieValue),
        userLookup: protection.hmac('user-lookup-hmac', 'u-sweep'),
        principalEnvelope: protection.sealJson('session-principal', 1, sessionRef, {
          userId: 'u-sweep',
          providerId: 'oidc',
          issuer: fake.issuer,
          subject: 'sub-sweep',
          csrfToken,
        }),
        csrfHash: protection.hmac('csrf-hmac', csrfToken),
        schemaVersion: 1,
        createdAt: currentNow,
        expiresAt: new Date(currentNow.getTime() + 60 * 60 * 1000),
      };
      await sessionStore.create(sessionRecord);

      const req = {
        cookies: { plumbus_session: cookieValue },
        method: 'GET',
      };

      // Warm principal cache (1 decrypt) and confirm cache hit (0 additional decrypts).
      const first = await runtime.authenticator.authenticate(req);
      expect(first.status).toBe('authenticated');
      const second = await runtime.authenticator.authenticate(req);
      expect(second.status).toBe('authenticated');
      expect(principalDecryptCount()).toBe(1);

      // Advance clock past session expiry and run the 60-second background sweep.
      currentNow = new Date(sessionRecord.expiresAt.getTime() + 1_000);
      await vi.advanceTimersByTimeAsync(60_000);

      // Confirm the store record was swept.
      expect(
        await sessionStore.getByIdHash({
          applicationId: 'sweep-app',
          sessionIdHash: sessionRecord.sessionIdHash,
        }),
      ).toBeNull();

      // Rewind clock and restore the swept record: because the background sweep evicted
      // the expired principal from the cache, authenticating requires a fresh decrypt (1, not 0).
      currentNow = new Date('2026-01-01T00:10:00.000Z');
      await sessionStore.create(sessionRecord);
      const afterSweep = await runtime.authenticator.authenticate(req);
      expect(afterSweep.status).toBe('authenticated');
      expect(principalDecryptCount()).toBe(2);
    } finally {
      await runtime.close();
      await fake.close();
    }
  });
});
