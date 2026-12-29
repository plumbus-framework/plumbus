import { describe, expect, it, vi } from 'vitest';
import { validateAuthRuntimeConfig } from '../../config/validate.js';
import { createStorageProtection, type StorageProtection } from '../../crypto/protection.js';
import { randomToken } from '../../crypto/random.js';
import { executeResolveAuthorization, withTimeout } from '../../resolvers/execute.js';
import type { ResolveAuthorization, SessionPrincipal } from '../../resolvers/types.js';
import {
  createMemoryLoginTransactionStore,
  createMemorySessionStore,
} from '../../stores/memory.js';
import type { SessionStore } from '../../stores/types.js';
import { createSessionManager } from '../manager.js';

const KEY_1 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const KEY_2 = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

async function makeFixture(opts?: {
  applicationBaseUrl?: string;
  environment?: 'development' | 'production';
  resolveAuthorization?: ResolveAuthorization;
  store?: SessionStore;
  protection?: StorageProtection;
  activeKey?: { id: string; value: string };
  decryptOnlyKeys?: Array<{ id: string; value: string }>;
  resolverTimeout?: string;
}) {
  const store = opts?.store ?? createMemorySessionStore({ maxEntries: 10_000 });
  const env = opts?.environment ?? 'production';
  const baseUrl =
    opts?.applicationBaseUrl ??
    (env === 'production' ? 'https://app.example.com' : 'http://app.example.com');
  const storageProtection = {
    activeKey: opts?.activeKey ?? { id: 'k1', value: KEY_1 },
    ...(opts?.decryptOnlyKeys ? { decryptOnlyKeys: opts.decryptOnlyKeys } : {}),
  };
  const protection =
    opts?.protection ??
    (await createStorageProtection(storageProtection, {
      applicationId: 'test-app',
      environment: env,
    }));
  const config = validateAuthRuntimeConfig({
    applicationId: 'test-app',
    environment: env,
    applicationBaseUrl: baseUrl,
    externalBaseUrl: baseUrl,
    defaultReturnPath: '/',
    errorPath: '/auth/error',
    session: { ttl: '1h' },
    storageProtection,
    sessionStore: store,
    transactionStore: createMemoryLoginTransactionStore(),
    providers: {
      oidc: {
        type: 'oidc',
        issuer: 'https://idp.example.com',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        scopes: ['openid'],
      },
    },
    resolveIdentity: async () => ({ status: 'admitted', userId: 'u1' }),
    resolveAuthorization:
      opts?.resolveAuthorization ??
      (async () => ({
        status: 'authorized',
        roles: ['member'],
        scopes: ['orders:read'],
        tenantId: 'tenant-1',
      })),
    ...(opts?.resolverTimeout ? { timeouts: { resolver: opts.resolverTimeout } } : {}),
  });
  const manager = createSessionManager({ config, store, protection });
  return { config, store, protection, manager };
}

describe('SessionManager security, principal cache & CSRF parity', () => {
  it('rejects a tampered principalEnvelope even after a prior valid cached authentication', async () => {
    const { config, store, protection, manager } = await makeFixture();
    const now = new Date('2026-01-01T00:00:00.000Z');
    const created = await manager.createSession({
      userId: 'user-1',
      providerId: 'oidc',
      issuer: 'https://idp.example.com',
      subject: 'sub-1',
      amr: ['pwd', 'mfa'],
      now,
    });
    const cookies = { [config.session.cookieName]: created.cookieValue };

    // First call populates principal cache.
    const first = await manager.authenticateSession({ cookies, method: 'GET', now });
    expect(first.status).toBe('authenticated');

    // Second call hits principal cache.
    const second = await manager.authenticateSession({ cookies, method: 'GET', now });
    expect(second.status).toBe('authenticated');

    // Tamper with stored principalEnvelope in the session store.
    const sessionIdHash = protection.hmac('session-id-hmac', created.cookieValue);
    const record = await store.getByIdHash({ applicationId: 'test-app', sessionIdHash });
    expect(record).not.toBeNull();
    if (record) {
      await store.create({
        ...record,
        principalEnvelope: `${record.principalEnvelope}A`,
      });
    }

    const tampered = await manager.authenticateSession({ cookies, method: 'GET', now });
    expect(tampered).toEqual({ status: 'unavailable', code: 'authentication_unavailable' });
  });

  it('rejects an envelope swapped across different sessionRefs even when cached under the original sessionRef', async () => {
    const { config, store, protection, manager } = await makeFixture();
    const now = new Date('2026-01-01T00:00:00.000Z');
    const sessA = await manager.createSession({
      userId: 'alice',
      providerId: 'oidc',
      issuer: 'https://idp.example.com',
      subject: 'sub-alice',
      now,
    });
    const sessB = await manager.createSession({
      userId: 'bob',
      providerId: 'oidc',
      issuer: 'https://idp.example.com',
      subject: 'sub-bob',
      now,
    });

    // Warm cache for session A.
    const authA = await manager.authenticateSession({
      cookies: { [config.session.cookieName]: sessA.cookieValue },
      method: 'GET',
      now,
    });
    expect(authA.status).toBe('authenticated');

    // Copy A's valid envelope onto B's record (which has B's sessionRef).
    const hashA = protection.hmac('session-id-hmac', sessA.cookieValue);
    const hashB = protection.hmac('session-id-hmac', sessB.cookieValue);
    const recA = await store.getByIdHash({ applicationId: 'test-app', sessionIdHash: hashA });
    const recB = await store.getByIdHash({ applicationId: 'test-app', sessionIdHash: hashB });
    expect(recA).not.toBeNull();
    expect(recB).not.toBeNull();
    if (recA && recB) {
      await store.create({
        ...recB,
        principalEnvelope: recA.principalEnvelope,
      });
    }

    const swapped = await manager.authenticateSession({
      cookies: { [config.session.cookieName]: sessB.cookieValue },
      method: 'GET',
      now,
    });
    expect(swapped).toEqual({ status: 'unavailable', code: 'authentication_unavailable' });
  });

  it('always executes resolveAuthorization fresh so role updates and revocations take effect immediately', async () => {
    let state: 'member' | 'admin' | 'revoked' = 'member';
    let calls = 0;
    const { config, store, protection, manager } = await makeFixture({
      resolveAuthorization: async () => {
        calls += 1;
        if (state === 'revoked') return { status: 'revoked' };
        return {
          status: 'authorized',
          roles: [state],
          scopes: state === 'admin' ? ['*'] : ['read'],
        };
      },
    });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const created = await manager.createSession({
      userId: 'user-1',
      providerId: 'oidc',
      issuer: 'https://idp.example.com',
      subject: 'sub-1',
      now,
    });
    const cookies = { [config.session.cookieName]: created.cookieValue };

    const r1 = await manager.authenticateSession({ cookies, method: 'GET', now });
    expect(r1.status).toBe('authenticated');
    if (r1.status === 'authenticated') expect(r1.auth.roles).toEqual(['member']);

    state = 'admin';
    const r2 = await manager.authenticateSession({ cookies, method: 'GET', now });
    expect(r2.status).toBe('authenticated');
    if (r2.status === 'authenticated') expect(r2.auth.roles).toEqual(['admin']);

    state = 'revoked';
    const r3 = await manager.authenticateSession({ cookies, method: 'GET', now });
    expect(r3.status).toBe('anonymous');
    if (r3.status === 'anonymous') {
      expect(r3.clearSessionCookie).toBe(true);
      expect(r3.clearCookieHeader).toContain('Max-Age=0');
    }
    expect(calls).toBe(3);

    // Session was deleted on revocation.
    const hash = protection.hmac('session-id-hmac', created.cookieValue);
    expect(await store.getByIdHash({ applicationId: 'test-app', sessionIdHash: hash })).toBeNull();
  });

  it('prevents cache poisoning when callers mutate returned AuthContext or attempt to mutate SessionPrincipal', async () => {
    const observedPrincipals: SessionPrincipal[] = [];
    const { config, manager } = await makeFixture({
      resolveAuthorization: async (principal) => {
        observedPrincipals.push(principal);
        // Attempt mutating both principal and nested amr array inside resolver.
        expect(Object.isFrozen(principal)).toBe(true);
        expect(Object.isFrozen(principal.amr)).toBe(true);
        expect(() => {
          (principal as { userId: string }).userId = 'evil-admin';
        }).toThrow(TypeError);
        expect(() => {
          (principal.amr as string[]).push('forged');
        }).toThrow(TypeError);
        return { status: 'authorized', roles: ['member'], scopes: ['read'] };
      },
    });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const created = await manager.createSession({
      userId: 'user-1',
      providerId: 'oidc',
      issuer: 'https://idp.example.com',
      subject: 'sub-1',
      amr: ['pwd'],
      now,
    });
    const cookies = { [config.session.cookieName]: created.cookieValue };

    const r1 = await manager.authenticateSession({ cookies, method: 'GET', now });
    expect(r1.status).toBe('authenticated');
    if (r1.status === 'authenticated') {
      // Mutate returned AuthContext and its arrays.
      r1.auth.userId = 'mutated-user';
      r1.auth.roles.push('superadmin');
      r1.auth.scopes.push('write');
    }

    const r2 = await manager.authenticateSession({ cookies, method: 'GET', now });
    expect(r2.status).toBe('authenticated');
    if (r2.status === 'authenticated') {
      expect(r2.auth.userId).toBe('user-1');
      expect(r2.auth.roles).toEqual(['member']);
      expect(r2.auth.scopes).toEqual(['read']);
    }
    expect(observedPrincipals).toHaveLength(2);
    expect(observedPrincipals[1]?.userId).toBe('user-1');
    expect(observedPrincipals[1]?.amr).toEqual(['pwd']);
  });

  it('enforces CSRF Origin checks identically across exact, default-port, uppercase, mismatched, malformed, missing, and GET vs mutating methods', async () => {
    const { config, manager } = await makeFixture({
      applicationBaseUrl: 'https://app.example.com',
      environment: 'production',
    });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const created = await manager.createSession({
      userId: 'user-1',
      providerId: 'oidc',
      issuer: 'https://idp.example.com',
      subject: 'sub-1',
      now,
    });
    const csrf = (await manager.getCsrfForCookie(created.cookieValue, now)) ?? '';
    const cookies = { [config.session.cookieName]: created.cookieValue };

    // Exact match (fast path)
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post']) {
      const res = await manager.authenticateSession({
        cookies,
        method,
        origin: 'https://app.example.com',
        csrfToken: csrf,
        now,
      });
      expect(res.status, `method=${method} exact origin`).toBe('authenticated');
    }

    // Default-port origin & uppercase scheme/host (fallback URL parse path)
    for (const origin of ['https://app.example.com:443', 'HTTPS://APP.EXAMPLE.COM']) {
      const res = await manager.authenticateSession({
        cookies,
        method: 'POST',
        origin,
        csrfToken: csrf,
        now,
      });
      expect(res.status, `origin=${origin}`).toBe('authenticated');
    }

    // Mismatched, malformed, null, empty, and missing origins must all fail with csrf_failed
    for (const origin of [
      undefined,
      '',
      'null',
      'not-a-valid-url',
      'http://app.example.com',
      'https://app.example.com:8443',
      'https://evil.example.com',
      'https://app.example.com.evil.com',
    ]) {
      const res = await manager.authenticateSession({
        cookies,
        method: 'POST',
        origin,
        csrfToken: csrf,
        now,
      });
      expect(res, `rejected origin=${String(origin)}`).toEqual({
        status: 'invalid',
        code: 'csrf_failed',
      });
    }

    // Safe methods (GET, HEAD, OPTIONS) do not require Origin or CSRF token
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'get']) {
      const res = await manager.authenticateSession({
        cookies,
        method,
        origin: 'https://evil.example.com',
        now,
      });
      expect(res.status, `safe method=${method}`).toBe('authenticated');
    }
  });

  it('bounds the principal cache at 4,096 distinct sessions via LRU eviction without breaking older sessions', async () => {
    const store = createMemorySessionStore({ maxEntries: 5_000 });
    const { config, manager } = await makeFixture({ store });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const total = 4_200;
    const cookiesList: string[] = [];

    for (let i = 0; i < total; i++) {
      const created = await manager.createSession({
        userId: `user-${i}`,
        providerId: 'oidc',
        issuer: 'https://idp.example.com',
        subject: `sub-${i}`,
        now,
      });
      cookiesList.push(created.cookieValue);
      const res = await manager.authenticateSession({
        cookies: { [config.session.cookieName]: created.cookieValue },
        method: 'GET',
        now,
      });
      expect(res.status).toBe('authenticated');
      if (res.status === 'authenticated') {
        expect(res.auth.userId).toBe(`user-${i}`);
      }
    }

    // Oldest session was evicted from the 4,096-entry LRU cache, but still decrypts cleanly on re-auth.
    const firstReauth = await manager.authenticateSession({
      cookies: { [config.session.cookieName]: cookiesList[0] ?? '' },
      method: 'GET',
      now,
    });
    expect(firstReauth.status).toBe('authenticated');
    if (firstReauth.status === 'authenticated') {
      expect(firstReauth.auth.userId).toBe('user-0');
    }
  });

  it('preserves key rotation rejection parity when a retired key is removed from a new runtime', async () => {
    const sharedStore = createMemorySessionStore();
    const now = new Date('2026-01-01T00:00:00.000Z');

    // Runtime 1: activeKey = k1
    const r1 = await makeFixture({
      store: sharedStore,
      activeKey: { id: 'k1', value: KEY_1 },
    });
    const created = await r1.manager.createSession({
      userId: 'user-rot',
      providerId: 'oidc',
      issuer: 'https://idp.example.com',
      subject: 'sub-rot',
      now,
    });
    const cookies = { [r1.config.session.cookieName]: created.cookieValue };
    expect((await r1.manager.authenticateSession({ cookies, method: 'GET', now })).status).toBe(
      'authenticated',
    );

    // Runtime 2: activeKey = k2, decryptOnlyKeys = [k1] -> still decrypts k1 envelope.
    // Note: sessionIdHash uses the active key's HMAC subkey, so to test envelope decryption
    // directly across rotation we re-index the existing k1-sealed envelope under k2's lookup hash.
    const oldHash = r1.protection.hmac('session-id-hmac', created.cookieValue);
    const oldRecord = await sharedStore.getByIdHash({
      applicationId: 'test-app',
      sessionIdHash: oldHash,
    });
    expect(oldRecord).not.toBeNull();

    const r2 = await makeFixture({
      store: sharedStore,
      activeKey: { id: 'k2', value: KEY_2 },
      decryptOnlyKeys: [{ id: 'k1', value: KEY_1 }],
    });
    const newHash = r2.protection.hmac('session-id-hmac', created.cookieValue);
    if (oldRecord) {
      await sharedStore.create({ ...oldRecord, sessionIdHash: newHash });
    }
    const authRotated = await r2.manager.authenticateSession({ cookies, method: 'GET', now });
    expect(authRotated.status).toBe('authenticated');

    // Runtime 3: activeKey = k2 ONLY (k1 removed) -> MUST reject the k1-sealed envelope.
    const r3 = await makeFixture({
      store: sharedStore,
      activeKey: { id: 'k2', value: KEY_2 },
    });
    const authRetiredRemoved = await r3.manager.authenticateSession({
      cookies,
      method: 'GET',
      now,
    });
    expect(authRetiredRemoved).toEqual({
      status: 'unavailable',
      code: 'authentication_unavailable',
    });
  });

  it('bypasses principal cache when given a custom non-static StorageProtection', async () => {
    const baseProtection = await createStorageProtection(
      { activeKey: { id: 'k1', value: KEY_1 } },
      { applicationId: 'test-app', environment: 'production' },
    );
    const openJsonSpy = vi.fn(baseProtection.openJson.bind(baseProtection));
    const customProtection: StorageProtection = {
      applicationId: baseProtection.applicationId,
      keyring: baseProtection.keyring,
      sealJson: baseProtection.sealJson.bind(baseProtection),
      openJson: openJsonSpy,
      hmac: baseProtection.hmac.bind(baseProtection),
    };

    const { config, manager } = await makeFixture({ protection: customProtection });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const created = await manager.createSession({
      userId: 'user-custom',
      providerId: 'oidc',
      issuer: 'https://idp.example.com',
      subject: 'sub-custom',
      now,
    });
    const cookies = { [config.session.cookieName]: created.cookieValue };

    await manager.authenticateSession({ cookies, method: 'GET', now });
    await manager.authenticateSession({ cookies, method: 'GET', now });
    expect(openJsonSpy).toHaveBeenCalledTimes(2);
  });
});

describe('resolver execution & withTimeout parity', () => {
  it('resolves already-settled and async promises and still enforces timeout on slow resolvers', async () => {
    await expect(withTimeout(Promise.resolve('fast'), 100)).resolves.toBe('fast');
    await expect(
      withTimeout(new Promise<string>((resolve) => setTimeout(() => resolve('async-ok'), 5)), 200),
    ).resolves.toBe('async-ok');
    await expect(withTimeout(Promise.reject(new Error('boom')), 100)).rejects.toThrow('boom');
    await expect(
      withTimeout(new Promise<string>((resolve) => setTimeout(() => resolve('too-slow'), 200)), 15),
    ).rejects.toThrow('resolver_timeout');
  });

  it('executeResolveAuthorization handles timeouts, single/empty/deduped lists, and UTF-8 byte limits', async () => {
    const principal: SessionPrincipal = {
      userId: 'u1',
      providerId: 'oidc',
      issuer: 'https://idp.example.com',
      subject: 's1',
      sessionRef: randomToken(),
      authenticatedAt: new Date(),
    };

    // Slow resolver hits timeout -> temporary
    const timedOut = await executeResolveAuthorization(
      () =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ status: 'authorized', roles: [], scopes: [] }), 200),
        ),
      principal,
      15,
      { maxRoles: 10, maxScopes: 10 },
    );
    expect(timedOut).toEqual({ status: 'temporary' });

    // Empty and single-element fast paths + deduplication
    const normalized = await executeResolveAuthorization(
      async () => ({
        status: 'authorized',
        roles: [' admin '],
        scopes: ['a', 'b', ' a '],
        tenantId: ' t1 ',
      }),
      principal,
      500,
      { maxRoles: 10, maxScopes: 10 },
    );
    expect(normalized).toEqual({
      status: 'authorized',
      roles: ['admin'],
      scopes: ['a', 'b'],
      tenantId: 't1',
    });

    // Multi-byte UTF-8 string that is < 256 UTF-16 code units but > 256 UTF-8 bytes must be rejected
    const oversizedUtf8 = '\u2603'.repeat(90); // 90 chars * 3 bytes = 270 bytes > 256
    const rejected = await executeResolveAuthorization(
      async () => ({
        status: 'authorized',
        roles: [oversizedUtf8],
        scopes: [],
      }),
      principal,
      500,
      { maxRoles: 10, maxScopes: 10 },
    );
    expect(rejected).toEqual({ status: 'temporary' });
  });
});
