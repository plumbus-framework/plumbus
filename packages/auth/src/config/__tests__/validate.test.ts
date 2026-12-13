import { describe, expect, it } from 'vitest';
import { validateAuthRuntimeConfig } from '../validate.js';
import {
  createMemoryLoginTransactionStore,
  createMemorySessionStore,
} from '../../stores/memory.js';
import type { AuthRuntimeConfig } from '../types.js';

const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function baseConfig(overrides: Partial<AuthRuntimeConfig> = {}): AuthRuntimeConfig {
  return {
    applicationId: 'app1',
    externalBaseUrl: 'http://127.0.0.1:3000',
    applicationBaseUrl: 'http://127.0.0.1:3000',
    defaultReturnPath: '/',
    errorPath: '/login/error',
    environment: 'development',
    session: { ttl: '8h' },
    providers: {
      test: {
        type: 'oidc',
        issuer: 'http://127.0.0.1:9999',
        clientId: 'client',
        clientSecret: 'secret',
        scopes: ['openid', 'email'],
        discoverable: true,
        display: { label: 'Test' },
      },
    },
    sessionStore: createMemorySessionStore(),
    transactionStore: createMemoryLoginTransactionStore(),
    storageProtection: { activeKey: { id: 'k1', value: TEST_KEY } },
    resolveIdentity: async () => ({ status: 'admitted', userId: 'user-1' }),
    resolveAuthorization: async () => ({ status: 'authorized', roles: [], scopes: [] }),
    ...overrides,
  };
}

describe('validateAuthRuntimeConfig', () => {
  it('accepts valid development config with default maxSessionsPerUser', () => {
    const normalized = validateAuthRuntimeConfig(baseConfig());
    expect(normalized.session.maxSessionsPerUser).toBe(5);
    expect(normalized.providers.test?.scopes).toContain('openid');
  });

  it('rejects diagnostics key via strict schema', () => {
    expect(() =>
      validateAuthRuntimeConfig({
        ...baseConfig(),
        diagnostics: { strictCors: true },
      } as AuthRuntimeConfig),
    ).toThrow();
  });

  it('keeps errorReturnToParam off by default and accepts a plain parameter name', () => {
    expect(validateAuthRuntimeConfig(baseConfig()).errorReturnToParam).toBeUndefined();
    expect(
      validateAuthRuntimeConfig(baseConfig({ errorReturnToParam: 'next' })).errorReturnToParam,
    ).toBe('next');
  });

  it('rejects an errorReturnToParam that is not a plain name or collides with code/requestId', () => {
    expect(() => validateAuthRuntimeConfig(baseConfig({ errorReturnToParam: 'a b' }))).toThrow(
      /errorReturnToParam/,
    );
    expect(() => validateAuthRuntimeConfig(baseConfig({ errorReturnToParam: 'code' }))).toThrow(
      /errorReturnToParam/,
    );
    expect(() =>
      validateAuthRuntimeConfig(baseConfig({ errorReturnToParam: 'requestId' })),
    ).toThrow(/errorReturnToParam/);
  });

  it('rejects session ttl over 365 days', () => {
    expect(() => validateAuthRuntimeConfig(baseConfig({ session: { ttl: '366d' } }))).toThrow(
      /365 days/,
    );
  });

  it('rejects maxSessionsPerUser out of range', () => {
    expect(() =>
      validateAuthRuntimeConfig(baseConfig({ session: { ttl: '1h', maxSessionsPerUser: 0 } })),
    ).toThrow(/between 1 and 100/);
    expect(() =>
      validateAuthRuntimeConfig(baseConfig({ session: { ttl: '1h', maxSessionsPerUser: 101 } })),
    ).toThrow(/between 1 and 100/);
    expect(
      validateAuthRuntimeConfig(baseConfig({ session: { ttl: '1h', maxSessionsPerUser: 1 } })),
    ).toBeTruthy();
    expect(
      validateAuthRuntimeConfig(baseConfig({ session: { ttl: '1h', maxSessionsPerUser: 100 } })),
    ).toBeTruthy();
  });

  it('rejects offline_access scope', () => {
    expect(() =>
      validateAuthRuntimeConfig(
        baseConfig({
          providers: {
            test: {
              type: 'oidc',
              issuer: 'http://127.0.0.1:9999',
              clientId: 'client',
              clientSecret: 'secret',
              scopes: ['openid', 'offline_access'],
            },
          },
        }),
      ),
    ).toThrow(/offline_access/);
  });

  it('requires __Host- cookie prefix in production', () => {
    expect(() =>
      validateAuthRuntimeConfig(
        baseConfig({
          environment: 'production',
          externalBaseUrl: 'https://api.example.com',
          applicationBaseUrl: 'https://app.example.com',
          session: { ttl: '1h', cookieName: 'session' },
        }),
      ),
    ).toThrow(/__Host-/);
  });

  it('accepts clientSecret env and literal sources', () => {
    const withEnv = validateAuthRuntimeConfig(
      baseConfig({
        providers: {
          test: {
            type: 'oidc',
            issuer: 'http://127.0.0.1:9999',
            clientId: 'client',
            clientSecret: { env: 'OKTA_CLIENT_SECRET' },
            scopes: ['openid', 'email'],
            discoverable: true,
            display: { label: 'Test' },
          },
        },
      }),
    );
    expect(withEnv.providers.test?.clientSecret).toEqual({ env: 'OKTA_CLIENT_SECRET' });

    const withLiteral = validateAuthRuntimeConfig(
      baseConfig({
        providers: {
          test: {
            type: 'oidc',
            issuer: 'http://127.0.0.1:9999',
            clientId: 'client',
            clientSecret: { literal: 'dev-only-secret' },
            scopes: ['openid', 'email'],
            discoverable: true,
            display: { label: 'Test' },
          },
        },
      }),
    );
    expect(withLiteral.providers.test?.clientSecret).toEqual({ literal: 'dev-only-secret' });
  });

  describe('loginContext', () => {
    const resolve = () => ({ type: 'invitation' });

    it('is undefined when not configured', () => {
      expect(validateAuthRuntimeConfig(baseConfig()).loginContext).toBeUndefined();
    });

    it('defaults params to empty and maxBytes to 1024', () => {
      const normalized = validateAuthRuntimeConfig(baseConfig({ loginContext: { resolve } }));
      expect(normalized.loginContext?.params).toEqual([]);
      expect(normalized.loginContext?.maxBytes).toBe(1024);
    });

    it('rejects reserved parameter names', () => {
      expect(() =>
        validateAuthRuntimeConfig(baseConfig({ loginContext: { resolve, params: ['returnTo'] } })),
      ).toThrow(/reserved parameter "returnTo"/);
      expect(() =>
        validateAuthRuntimeConfig(baseConfig({ loginContext: { resolve, params: ['state'] } })),
      ).toThrow(/reserved parameter "state"/);
    });

    it('rejects malformed and duplicate parameter names', () => {
      expect(() =>
        validateAuthRuntimeConfig(baseConfig({ loginContext: { resolve, params: ['9bad'] } })),
      ).toThrow(/required grammar/);
      expect(() =>
        validateAuthRuntimeConfig(
          baseConfig({ loginContext: { resolve, params: ['invite', 'invite'] } }),
        ),
      ).toThrow(/duplicate entry "invite"/);
    });

    it('rejects more than eight parameters', () => {
      const params = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
      expect(() =>
        validateAuthRuntimeConfig(baseConfig({ loginContext: { resolve, params } })),
      ).toThrow(/at most 8 entries/);
    });

    it('rejects maxBytes out of range', () => {
      expect(() =>
        validateAuthRuntimeConfig(baseConfig({ loginContext: { resolve, maxBytes: 0 } })),
      ).toThrow(/between 1 and 4096/);
      expect(() =>
        validateAuthRuntimeConfig(baseConfig({ loginContext: { resolve, maxBytes: 4097 } })),
      ).toThrow(/between 1 and 4096/);
    });

    it('rejects unknown keys via strict schema', () => {
      expect(() =>
        validateAuthRuntimeConfig(
          baseConfig({
            loginContext: { resolve, ttl: '5m' } as AuthRuntimeConfig['loginContext'],
          }),
        ),
      ).toThrow();
    });
  });

  it('defaults session.sameSite to Lax and accepts Strict', () => {
    expect(validateAuthRuntimeConfig(baseConfig()).session.sameSite).toBe('Lax');
    expect(
      validateAuthRuntimeConfig(baseConfig({ session: { ttl: '1h', sameSite: 'Strict' } })).session
        .sameSite,
    ).toBe('Strict');
  });

  describe('transactions.loginStartLimit', () => {
    it('defaults to 60 starts per minute per client with 10000 tracked clients', () => {
      expect(validateAuthRuntimeConfig(baseConfig()).transactions.loginStartLimit).toEqual({
        max: 60,
        windowMs: 60_000,
        maxTrackedClients: 10_000,
        overflowMax: 600,
        limitPrivateClients: false,
      });
    });

    it('derives overflowMax as 10 x max, capped at 100000, unless set', () => {
      expect(
        validateAuthRuntimeConfig(
          baseConfig({ transactions: { loginStartLimit: { max: 10_000 } } }),
        ).transactions.loginStartLimit?.overflowMax,
      ).toBe(100_000);
      expect(
        validateAuthRuntimeConfig(
          baseConfig({ transactions: { loginStartLimit: { max: 5, overflowMax: 7 } } }),
        ).transactions.loginStartLimit?.overflowMax,
      ).toBe(7);
    });

    it('accepts overrides and false (disabled)', () => {
      expect(
        validateAuthRuntimeConfig(
          baseConfig({
            transactions: {
              loginStartLimit: {
                max: 5,
                window: '30s',
                maxTrackedClients: 500,
                limitPrivateClients: true,
              },
            },
          }),
        ).transactions.loginStartLimit,
      ).toEqual({
        max: 5,
        windowMs: 30_000,
        maxTrackedClients: 500,
        overflowMax: 50,
        limitPrivateClients: true,
      });
      expect(
        validateAuthRuntimeConfig(baseConfig({ transactions: { loginStartLimit: false } }))
          .transactions.loginStartLimit,
      ).toBeNull();
    });

    it.each([
      [{ max: 0 }, /max must be between/],
      [{ max: 10_001 }, /max must be between/],
      [{ window: '500ms' }, /window must be between/],
      [{ window: '2h' }, /window must be between/],
      [{ maxTrackedClients: 10 }, /maxTrackedClients must be between/],
      [{ maxTrackedClients: 2_000_000 }, /maxTrackedClients must be between/],
      [{ overflowMax: 0 }, /overflowMax must be between/],
      [{ overflowMax: 100_001 }, /overflowMax must be between/],
    ])('rejects out-of-range %j', (loginStartLimit, message) => {
      expect(() =>
        validateAuthRuntimeConfig(baseConfig({ transactions: { loginStartLimit } })),
      ).toThrow(message);
    });

    it('rejects unknown keys and true', () => {
      expect(() =>
        validateAuthRuntimeConfig(
          baseConfig({
            transactions: { loginStartLimit: { perIp: 3 } as never },
          }),
        ),
      ).toThrow();
      expect(() =>
        validateAuthRuntimeConfig(baseConfig({ transactions: { loginStartLimit: true as never } })),
      ).toThrow();
    });
  });

  describe('storageProtection key ids', () => {
    it('rejects an active key id "__proto__" (0.3.2 broke every login with it); accepts a decrypt-only one', () => {
      expect(() =>
        validateAuthRuntimeConfig(
          baseConfig({ storageProtection: { activeKey: { id: '__proto__', value: TEST_KEY } } }),
        ),
      ).toThrow(/key id/);
      // Skipped with a warning when the keyring is resolved (0.3.2 started with it).
      expect(() =>
        validateAuthRuntimeConfig(
          baseConfig({
            storageProtection: {
              activeKey: { id: 'k1', value: TEST_KEY },
              decryptOnlyKeys: [{ id: '__proto__', value: TEST_KEY }],
            },
          }),
        ),
      ).not.toThrow();
    });

    it.each([
      'constructor',
      'prototype',
      '',
      'k.1',
      '.',
      `k${'x'.repeat(256)}`,
    ])('still accepts key id %j that 0.3.2 accepted (questionable ids warn when loaded)', (id) => {
      expect(() =>
        validateAuthRuntimeConfig(
          baseConfig({ storageProtection: { activeKey: { id, value: TEST_KEY } } }),
        ),
      ).not.toThrow();
    });

    it('accepts ordinary key ids', () => {
      for (const id of [
        'k1',
        'dev-ephemeral',
        '2026-01:primary',
        'K_2',
        '-k',
        'projects/acme/keys/2024@v1',
        'key with spaces',
        'x'.repeat(256),
      ]) {
        expect(() =>
          validateAuthRuntimeConfig(
            baseConfig({ storageProtection: { activeKey: { id, value: TEST_KEY } } }),
          ),
        ).not.toThrow();
      }
    });
  });
});
