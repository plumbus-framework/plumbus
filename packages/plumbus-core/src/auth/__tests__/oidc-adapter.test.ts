import { generateKeyPairSync, sign, verify, webcrypto } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createOidcAdapter } from '../oidc-adapter.js';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return {
    ...actual,
    verify: vi.fn(actual.verify),
  };
});

const verifyMock = vi.mocked(verify);

const ISSUER = 'https://auth.example.com';
const AUDIENCE = 'my-app';

// Generate a test RSA key pair
const { publicKey: rsaPublicKey, privateKey: rsaPrivateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

const rsaJwk = rsaPublicKey.export({ format: 'jwk' }) as Record<string, unknown>;
rsaJwk.kid = 'test-rsa-key';
rsaJwk.use = 'sig';
rsaJwk.alg = 'RS256';

// Generate a test EC key pair
const { publicKey: ecPublicKey, privateKey: ecPrivateKey } = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
});

const ecJwk = ecPublicKey.export({ format: 'jwk' }) as Record<string, unknown>;
ecJwk.kid = 'test-ec-key';
ecJwk.use = 'sig';
ecJwk.alg = 'ES256';

/** Sign a JWT with the RSA private key. */
function signRsaJwt(payload: Record<string, unknown>, kid = 'test-rsa-key'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString(
    'base64url',
  );
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${body}`), rsaPrivateKey);
  return `${header}.${body}.${signature.toString('base64url')}`;
}

function ecSigningInput(payload: Record<string, unknown>, kid = 'test-ec-key'): string {
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid })).toString(
    'base64url',
  );
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}`;
}

function signEcJwt(
  payload: Record<string, unknown>,
  kid = 'test-ec-key',
  dsaEncoding: 'ieee-p1363' | 'der' = 'ieee-p1363',
): string {
  const input = ecSigningInput(payload, kid);
  const signature = sign('SHA256', Buffer.from(input), {
    key: ecPrivateKey,
    dsaEncoding,
  });
  return `${input}.${signature.toString('base64url')}`;
}

/** Build a mock fetch that serves discovery + JWKS. */
function mockFetch(jwksKeys: Record<string, unknown>[] = [rsaJwk, ecJwk]): typeof fetch {
  return vi.fn(async (input: string | URL | Request) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

    if (url.includes('.well-known/openid-configuration')) {
      return new Response(
        JSON.stringify({
          issuer: ISSUER,
          jwks_uri: `${ISSUER}/.well-known/jwks.json`,
        }),
        { status: 200 },
      );
    }

    if (url.includes('jwks.json')) {
      return new Response(JSON.stringify({ keys: jwksKeys }), { status: 200 });
    }

    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;
}

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sub: 'user-42',
    iss: ISSUER,
    aud: AUDIENCE,
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
    roles: ['admin'],
    scope: 'read write',
    tenant_id: 'tenant-1',
    ...overrides,
  };
}

describe('createOidcAdapter', () => {
  it('returns null for missing authorization header', async () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });
    expect(await adapter.authenticate(undefined)).toBeNull();
  });

  it('returns null for non-Bearer token', async () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });
    expect(await adapter.authenticate('Basic abc123')).toBeNull();
  });

  it('returns null for malformed JWT', async () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });
    expect(await adapter.authenticate('Bearer not-a-jwt')).toBeNull();
  });

  it('validates RS256-signed tokens', async () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });

    const token = signRsaJwt(validPayload());
    const result = await adapter.authenticate(`Bearer ${token}`);

    expect(result).not.toBeNull();
    expect(result?.userId).toBe('user-42');
    expect(result?.roles).toEqual(['admin']);
    expect(result?.scopes).toEqual(['read', 'write']);
    expect(result?.tenantId).toBe('tenant-1');
    expect(result?.provider).toBe('oidc');
  });

  it('still accepts ES256 signatures in DER, and rejects a tampered raw one', async () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });
    const der = signEcJwt(validPayload(), 'test-ec-key', 'der');
    expect((await adapter.authenticate(`Bearer ${der}`))?.userId).toBe('user-42');

    const [header, , signature] = signEcJwt(validPayload()).split('.');
    expect(Buffer.from(signature ?? '', 'base64url')).toHaveLength(64);
    const forged = Buffer.from(JSON.stringify({ ...validPayload(), sub: 'admin' }));
    const tampered = `${header}.${forged.toString('base64url')}.${signature}`;
    expect(await adapter.authenticate(`Bearer ${tampered}`)).toBeNull();
  });

  it('validates ES256-signed tokens', async () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });

    // Web Crypto emits the fixed-width JWS signature independently of Node's verify options.
    const key = await webcrypto.subtle.importKey(
      'jwk',
      ecPrivateKey.export({ format: 'jwk' }),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    );
    const input = ecSigningInput(validPayload());
    const signature = await webcrypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      Buffer.from(input),
    );
    expect(signature.byteLength).toBe(64);
    const token = `${input}.${Buffer.from(signature).toString('base64url')}`;
    const result = await adapter.authenticate(`Bearer ${token}`);

    expect(result).not.toBeNull();
    expect(result?.userId).toBe('user-42');
    expect(result?.provider).toBe('oidc');
  });

  it('rejects expired tokens', async () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });

    const token = signRsaJwt(validPayload({ exp: Math.floor(Date.now() / 1000) - 60 }));
    expect(await adapter.authenticate(`Bearer ${token}`)).toBeNull();
  });

  it('rejects tokens with wrong issuer', async () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });

    const token = signRsaJwt(validPayload({ iss: 'https://evil.example.com' }));
    expect(await adapter.authenticate(`Bearer ${token}`)).toBeNull();
  });

  it('declares the configured audience as verifiesAudience', () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });
    expect(adapter.verifiesAudience).toBe(AUDIENCE);
  });

  it('rejects tokens with wrong audience', async () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });

    const token = signRsaJwt(validPayload({ aud: 'wrong-audience' }));
    expect(await adapter.authenticate(`Bearer ${token}`)).toBeNull();
  });

  it('rejects tokens signed with unknown key', async () => {
    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      fetchFn: mockFetch([]),
    });

    const token = signRsaJwt(validPayload());
    expect(await adapter.authenticate(`Bearer ${token}`)).toBeNull();
  });

  it('rejects unsupported algorithms', async () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });
    // Forge a token with HS256 alg (not supported by OIDC adapter)
    const header = Buffer.from(
      JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'test-rsa-key' }),
    ).toString('base64url');
    const body = Buffer.from(JSON.stringify(validPayload())).toString('base64url');
    const sig = 'fake-signature';
    expect(await adapter.authenticate(`Bearer ${header}.${body}.${sig}`)).toBeNull();
  });

  it('uses explicit jwksUri when provided', async () => {
    const fetchFn = mockFetch();
    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: `${ISSUER}/custom/jwks`,
      fetchFn,
    });

    const token = signRsaJwt(validPayload());
    await adapter.authenticate(`Bearer ${token}`);

    // Should NOT call discovery endpoint
    expect(fetchFn).not.toHaveBeenCalledWith(
      expect.stringContaining('.well-known/openid-configuration'),
    );
  });

  it('caches JWKS keys', async () => {
    const fetchFn = mockFetch();
    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: `${ISSUER}/.well-known/jwks.json`,
      fetchFn,
    });

    const token1 = signRsaJwt(validPayload());
    const token2 = signRsaJwt(validPayload({ sub: 'user-99' }));

    await adapter.authenticate(`Bearer ${token1}`);
    await adapter.authenticate(`Bearer ${token2}`);

    // JWKS should be fetched only once (cached)
    const jwksCalls = (fetchFn as ReturnType<typeof vi.fn>).mock.calls.filter((call: unknown[]) =>
      String(call[0]).includes('jwks.json'),
    );
    expect(jwksCalls).toHaveLength(1);
  });

  it('refreshes cache on key rotation (unknown kid)', async () => {
    // Start with empty JWKS (simulates key not yet published)
    let callCount = 0;
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('jwks.json')) {
        callCount++;
        // Second call returns the actual key
        const keys = callCount > 1 ? [rsaJwk] : [];
        return new Response(JSON.stringify({ keys }), { status: 200 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;

    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: `${ISSUER}/.well-known/jwks.json`,
      fetchFn,
    });

    const token = signRsaJwt(validPayload());
    expect(await adapter.authenticate(`Bearer ${token}`)).toBeNull();
    expect(callCount).toBe(1);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 30_001);
    const result = await adapter.authenticate(`Bearer ${token}`);

    expect(result?.userId).toBe('user-42');
    expect(callCount).toBe(2); // Refresh allowed after cooldown
    clock.mockRestore();
  });

  it.each([
    { groups: ['editors'], roles: ['editors'] },
    { groups: 'editors, reviewers', roles: ['editors', 'reviewers'] },
  ])('supports custom claim mapping for $groups', async ({ groups, roles }) => {
    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      fetchFn: mockFetch(),
      claimMapping: {
        userId: 'email',
        roles: 'groups',
        scopes: 'permissions',
        tenantId: 'org_id',
      },
    });

    const token = signRsaJwt({
      ...validPayload(),
      email: 'user@example.com',
      groups,
      permissions: ['draft', 'publish'],
      sid: 's-1',
      org_id: 'org-123',
    });

    const result = await adapter.authenticate(`Bearer ${token}`);
    expect(result?.userId).toBe('user@example.com');
    expect(result?.roles).toEqual(roles);
    expect(result?.scopes).toEqual(['draft', 'publish']);
    expect(result?.sessionId).toBe('s-1');
    expect(result?.tenantId).toBe('org-123');
  });

  it('returns null when JWKS fetch fails', async () => {
    const fetchFn = vi.fn(
      async () => new Response('Server Error', { status: 500 }),
    ) as typeof fetch;

    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: `${ISSUER}/.well-known/jwks.json`,
      fetchFn,
    });

    const token = signRsaJwt(validPayload());
    expect(await adapter.authenticate(`Bearer ${token}`)).toBeNull();
  });

  it('returns null when discovery fails', async () => {
    const fetchFn = vi.fn(async () => new Response('Not Found', { status: 404 })) as typeof fetch;

    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      fetchFn,
    });

    const token = signRsaJwt(validPayload());
    expect(await adapter.authenticate(`Bearer ${token}`)).toBeNull();
  });

  it('handles multi-value audience', async () => {
    const adapter = createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch() });

    const token = signRsaJwt(validPayload({ aud: ['other-app', AUDIENCE] }));
    const result = await adapter.authenticate(`Bearer ${token}`);
    expect(result?.userId).toBe('user-42');
  });
});

it('bounds concurrent random-kid misses to one JWKS fetch', async () => {
  const fetchFn = mockFetch();
  const adapter = createOidcAdapter({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUri: `${ISSUER}/jwks.json`,
    fetchFn,
  });
  const results = await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      adapter.authenticate(`Bearer ${signRsaJwt(validPayload(), `unknown-${i}`)}`),
    ),
  );
  expect(results.every((result) => result === null)).toBe(true);
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

describe('createOidcAdapter temporal claims', () => {
  const nowSec = () => Math.floor(Date.now() / 1000);
  const adapterWith = (extra: Record<string, unknown> = {}) =>
    createOidcAdapter({ issuer: ISSUER, audience: AUDIENCE, fetchFn: mockFetch(), ...extra });

  it('rejects a token whose nbf is in the future beyond the default 60 s skew', async () => {
    const token = signRsaJwt(validPayload({ nbf: nowSec() + 120 }));
    expect(await adapterWith().authenticate(`Bearer ${token}`)).toBeNull();
  });

  it('accepts a token whose nbf is within the clock-skew tolerance', async () => {
    const token = signRsaJwt(validPayload({ nbf: nowSec() + 30 }));
    expect(await adapterWith().authenticate(`Bearer ${token}`)).not.toBeNull();
  });

  it('rejects a token issued in the future (iat) beyond the skew', async () => {
    const token = signRsaJwt(validPayload({ iat: nowSec() + 120 }));
    expect(await adapterWith().authenticate(`Bearer ${token}`)).toBeNull();
  });

  it('honours a custom clockSkewSeconds', async () => {
    const token = signRsaJwt(validPayload({ nbf: nowSec() + 120 }));
    expect(
      await adapterWith({ clockSkewSeconds: 300 }).authenticate(`Bearer ${token}`),
    ).not.toBeNull();
    const strict = signRsaJwt(validPayload({ iat: nowSec() + 10 }));
    expect(await adapterWith({ clockSkewSeconds: 0 }).authenticate(`Bearer ${strict}`)).toBeNull();
  });

  it('accepts a token without exp by default and warns once', async () => {
    const warn = vi.fn();
    const adapter = adapterWith({ logger: { warn } });
    const token = signRsaJwt(validPayload({ exp: undefined }));
    expect(await adapter.authenticate(`Bearer ${token}`)).not.toBeNull();
    expect(await adapter.authenticate(`Bearer ${token}`)).not.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('requireExp');
  });

  it('accepts a non-numeric exp by default and warns', async () => {
    const warn = vi.fn();
    const token = signRsaJwt(validPayload({ exp: 'never' }));
    expect(await adapterWith({ logger: { warn } }).authenticate(`Bearer ${token}`)).not.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not warn for tokens with a numeric exp', async () => {
    const warn = vi.fn();
    const token = signRsaJwt(validPayload());
    expect(await adapterWith({ logger: { warn } }).authenticate(`Bearer ${token}`)).not.toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('rejects missing or non-numeric exp when requireExp is true', async () => {
    const warn = vi.fn();
    const adapter = adapterWith({ requireExp: true, logger: { warn } });
    const missing = signRsaJwt(validPayload({ exp: undefined }));
    const textual = signRsaJwt(validPayload({ exp: 'never' }));
    expect(await adapter.authenticate(`Bearer ${missing}`)).toBeNull();
    expect(await adapter.authenticate(`Bearer ${textual}`)).toBeNull();
    expect(await adapter.authenticate(`Bearer ${signRsaJwt(validPayload())}`)).not.toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('createOidcAdapter verified-token cache and JWKS indexing', () => {
  beforeEach(() => {
    verifyMock.mockClear();
  });

  it('reuses cached verification without calling crypto.verify again on cache hits', async () => {
    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: `${ISSUER}/.well-known/jwks.json`,
      fetchFn: mockFetch(),
    });
    const token = signEcJwt(validPayload());
    expect((await adapter.authenticate(`Bearer ${token}`))?.userId).toBe('user-42');
    expect((await adapter.authenticate(`Bearer ${token}`))?.userId).toBe('user-42');
    expect(verifyMock).toHaveBeenCalledTimes(1);
  });

  it('immediately rejects a cached token once its exp passes', async () => {
    const baseMs = Date.now();
    let nowMs = baseMs;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      const adapter = createOidcAdapter({
        issuer: ISSUER,
        audience: AUDIENCE,
        jwksUri: `${ISSUER}/.well-known/jwks.json`,
        tokenCacheTtlSeconds: 60,
        fetchFn: mockFetch(),
      });

      const expSec = Math.floor(baseMs / 1000) + 10;
      const token = signRsaJwt(validPayload({ exp: expSec, iat: Math.floor(baseMs / 1000) }));

      // First request verifies & caches
      expect((await adapter.authenticate(`Bearer ${token}`))?.userId).toBe('user-42');
      expect(verifyMock).toHaveBeenCalledTimes(1);
      // Still valid at +5s (cache hit)
      nowMs = baseMs + 5_000;
      expect((await adapter.authenticate(`Bearer ${token}`))?.userId).toBe('user-42');
      expect(verifyMock).toHaveBeenCalledTimes(1);
      // Expired at exp + 1s (well within 60s tokenCacheTtlSeconds) -> MUST return null immediately
      nowMs = expSec * 1000 + 1_000;
      expect(await adapter.authenticate(`Bearer ${token}`)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('clears cached tokens immediately on JWKS refresh (key rotation / revocation)', async () => {
    const baseMs = Date.now();
    let nowMs = baseMs;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      let currentKeys: Record<string, unknown>[] = [rsaJwk];
      const fetchFn = vi.fn(async () => {
        return new Response(JSON.stringify({ keys: currentKeys }), { status: 200 });
      }) as typeof fetch;

      const adapter = createOidcAdapter({
        issuer: ISSUER,
        audience: AUDIENCE,
        jwksUri: `${ISSUER}/.well-known/jwks.json`,
        tokenCacheTtlSeconds: 60,
        fetchFn,
      });

      const rsaToken = signRsaJwt(
        validPayload({ exp: Math.floor(baseMs / 1000) + 3600, iat: Math.floor(baseMs / 1000) }),
      );
      expect((await adapter.authenticate(`Bearer ${rsaToken}`))?.userId).toBe('user-42');

      // Rotate JWKS to remove rsaJwk and publish ecJwk, advance past 30s cooldown (still < 60s token cache TTL)
      currentKeys = [ecJwk];
      nowMs = baseMs + 31_000;

      // Authenticate an EC token with unknown kid to trigger JWKS refresh
      const ecToken = signEcJwt(
        validPayload({
          sub: 'ec-user',
          exp: Math.floor(baseMs / 1000) + 3600,
          iat: Math.floor(baseMs / 1000),
        }),
      );
      expect((await adapter.authenticate(`Bearer ${ecToken}`))?.userId).toBe('ec-user');

      // The previously cached RSA token MUST now be rejected immediately
      expect(await adapter.authenticate(`Bearer ${rsaToken}`)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('does not repopulate verified-token cache from a stale JWKS snapshot after a concurrent refresh removes that key', async () => {
    const baseMs = Date.now();
    let nowMs = baseMs;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      let fetchCount = 0;
      let jsonStartedResolve!: () => void;
      const jsonStarted = new Promise<void>((resolve) => {
        jsonStartedResolve = resolve;
      });
      let resolveRefreshJson!: (body: { keys: Record<string, unknown>[] }) => void;
      const refreshJsonPromise = new Promise<{ keys: Record<string, unknown>[] }>((resolve) => {
        resolveRefreshJson = resolve;
      });

      const fetchFn = vi.fn(async () => {
        fetchCount++;
        if (fetchCount === 1) {
          return new Response(JSON.stringify({ keys: [rsaJwk] }), { status: 200 });
        }
        return {
          ok: true,
          status: 200,
          json: () => {
            jsonStartedResolve();
            return refreshJsonPromise;
          },
        } as unknown as Response;
      }) as typeof fetch;

      const adapter = createOidcAdapter({
        issuer: ISSUER,
        audience: AUDIENCE,
        jwksUri: `${ISSUER}/.well-known/jwks.json`,
        tokenCacheTtlSeconds: 60,
        fetchFn,
      });

      // Prime initial JWKS snapshot containing [rsaJwk]
      const primingToken = signRsaJwt(
        validPayload({
          sub: 'priming-user',
          exp: Math.floor(baseMs / 1000) + 3600,
          iat: Math.floor(baseMs / 1000),
        }),
      );
      expect((await adapter.authenticate(`Bearer ${primingToken}`))?.userId).toBe('priming-user');

      // Advance past 30s JWKS refresh cooldown while keeping initial JWKS valid
      nowMs = baseMs + 31_000;

      // Start an unknown-kid EC request that triggers JWKS refresh replacing [rsaJwk] with [ecJwk]
      const ecToken = signEcJwt(
        validPayload({
          sub: 'ec-user',
          exp: Math.floor(baseMs / 1000) + 3600,
          iat: Math.floor(baseMs / 1000),
        }),
      );
      const refreshRequest = adapter.authenticate(`Bearer ${ecToken}`);
      await jsonStarted;

      // Queue refresh completion microtask FIRST, then start a known-kid RSA verification
      // that synchronously snapshots the old jwksCache before the refresh commits.
      const removedKeyToken = signRsaJwt(
        validPayload({
          sub: 'revoked-key-user',
          exp: Math.floor(baseMs / 1000) + 3600,
          iat: Math.floor(baseMs / 1000),
        }),
      );
      resolveRefreshJson({ keys: [ecJwk] });
      const overlappingRequest = adapter.authenticate(`Bearer ${removedKeyToken}`);

      const [refreshAuth] = await Promise.all([refreshRequest, overlappingRequest]);
      expect(refreshAuth?.userId).toBe('ec-user');

      // Subsequent request with the removed-key token MUST be rejected (not served from cache)
      expect(await adapter.authenticate(`Bearer ${removedKeyToken}`)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('prevents caller mutations of returned AuthContext from poisoning cached entries', async () => {
    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: `${ISSUER}/.well-known/jwks.json`,
      fetchFn: mockFetch(),
    });

    const token = signRsaJwt(validPayload());
    const first = await adapter.authenticate(`Bearer ${token}`);
    expect(first).not.toBeNull();
    first?.roles.push('poisoned-role');
    first?.scopes.push('poisoned-scope');
    first?.authenticatedAt?.setTime(0);

    const second = await adapter.authenticate(`Bearer ${token}`);
    expect(second?.roles).toEqual(['admin']);
    expect(second?.scopes).toEqual(['read', 'write']);
    expect(second?.authenticatedAt?.getTime()).toBeGreaterThan(0);

    // Also mutate the cached-hit copy and verify third call stays clean
    second?.roles.splice(0, second.roles.length);
    const third = await adapter.authenticate(`Bearer ${token}`);
    expect(third?.roles).toEqual(['admin']);
  });

  it('supports tokenCacheTtlSeconds: 0 and non-positive/non-finite values to disable caching', async () => {
    for (const ttl of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      verifyMock.mockClear();
      const adapter = createOidcAdapter({
        issuer: ISSUER,
        audience: AUDIENCE,
        jwksUri: `${ISSUER}/.well-known/jwks.json`,
        tokenCacheTtlSeconds: ttl,
        fetchFn: mockFetch(),
      });
      const token = signEcJwt(validPayload());
      expect((await adapter.authenticate(`Bearer ${token}`))?.userId).toBe('user-42');
      expect((await adapter.authenticate(`Bearer ${token}`))?.userId).toBe('user-42');
      expect(verifyMock).toHaveBeenCalledTimes(2);
    }
  });

  it('skips malformed non-object entries in JWKS arrays such as [validKey, null]', async () => {
    const malformedKeys = [null, 'invalid-entry', 123, {}, rsaJwk, null] as unknown as Record<
      string,
      unknown
    >[];
    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: `${ISSUER}/.well-known/jwks.json`,
      fetchFn: mockFetch(malformedKeys),
    });

    const token = signRsaJwt(validPayload());
    expect((await adapter.authenticate(`Bearer ${token}`))?.userId).toBe('user-42');
  });

  it('accepts valid JWKS keys with null optional members', async () => {
    const variants: Record<string, unknown>[] = [
      { ...rsaJwk, alg: null },
      { ...rsaJwk, use: null },
      { ...rsaJwk, alg: null, use: null, crv: null, x: null, y: null },
    ];

    for (const jwk of variants) {
      const adapter = createOidcAdapter({
        issuer: ISSUER,
        audience: AUDIENCE,
        jwksUri: `${ISSUER}/.well-known/jwks.json`,
        fetchFn: mockFetch([jwk]),
      });

      const token = signRsaJwt(validPayload());
      expect((await adapter.authenticate(`Bearer ${token}`))?.userId).toBe('user-42');
    }

    // Also verify default signing key fallback when kid/use/alg are null
    const adapterNoKid = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: `${ISSUER}/.well-known/jwks.json`,
      fetchFn: mockFetch([
        { ...rsaJwk, kid: null, alg: null, use: null, crv: null, x: null, y: null },
      ]),
    });
    const headerNoKid = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString(
      'base64url',
    );
    const body = Buffer.from(JSON.stringify(validPayload({ sub: 'null-fields-user' }))).toString(
      'base64url',
    );
    const signature = sign('RSA-SHA256', Buffer.from(`${headerNoKid}.${body}`), rsaPrivateKey);
    const tokenNoKid = `${headerNoKid}.${body}.${signature.toString('base64url')}`;
    expect((await adapterNoKid.authenticate(`Bearer ${tokenNoKid}`))?.userId).toBe(
      'null-fields-user',
    );
  });

  it('preserves existing JWKS cache on malformed 200 refresh responses, while valid { keys: [] } replaces it', async () => {
    const malformedBodies: unknown[] = [null, [], { error: 'x' }, { keys: null }, { keys: {} }];

    for (const malformedBody of malformedBodies) {
      const baseMs = Date.now();
      let nowMs = baseMs;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
      try {
        let nextResponseBody: unknown = { keys: [rsaJwk] };
        const fetchFn = vi.fn(
          async () => new Response(JSON.stringify(nextResponseBody), { status: 200 }),
        ) as typeof fetch;

        const adapter = createOidcAdapter({
          issuer: ISSUER,
          audience: AUDIENCE,
          jwksUri: `${ISSUER}/.well-known/jwks.json`,
          tokenCacheTtlSeconds: 60,
          fetchFn,
        });

        const cachedToken = signRsaJwt(
          validPayload({
            sub: 'cached-user',
            exp: Math.floor(baseMs / 1000) + 3600,
            iat: Math.floor(baseMs / 1000),
          }),
        );
        expect((await adapter.authenticate(`Bearer ${cachedToken}`))?.userId).toBe('cached-user');

        // Advance past 30s refresh cooldown and serve a malformed 200 JWKS payload
        nextResponseBody = malformedBody;
        nowMs = baseMs + 31_000;

        const unknownKidToken = signEcJwt(
          validPayload({
            sub: 'unknown-user',
            exp: Math.floor(baseMs / 1000) + 3600,
            iat: Math.floor(baseMs / 1000),
          }),
        );
        expect(await adapter.authenticate(`Bearer ${unknownKidToken}`)).toBeNull();

        // Both the previously cached token and a fresh token signed by rsaJwk MUST still authenticate
        expect((await adapter.authenticate(`Bearer ${cachedToken}`))?.userId).toBe('cached-user');
        const freshToken = signRsaJwt(
          validPayload({
            sub: 'fresh-user',
            exp: Math.floor(baseMs / 1000) + 3600,
            iat: Math.floor(baseMs / 1000),
          }),
        );
        expect((await adapter.authenticate(`Bearer ${freshToken}`))?.userId).toBe('fresh-user');
      } finally {
        clock.mockRestore();
      }
    }

    // Contrast: valid { keys: [] } replaces the JWKS cache and rejects old tokens
    const baseMs = Date.now();
    let nowMs = baseMs;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      let nextResponseBody: unknown = { keys: [rsaJwk] };
      const fetchFn = vi.fn(
        async () => new Response(JSON.stringify(nextResponseBody), { status: 200 }),
      ) as typeof fetch;

      const adapter = createOidcAdapter({
        issuer: ISSUER,
        audience: AUDIENCE,
        jwksUri: `${ISSUER}/.well-known/jwks.json`,
        tokenCacheTtlSeconds: 60,
        fetchFn,
      });

      const cachedToken = signRsaJwt(
        validPayload({
          sub: 'cached-user',
          exp: Math.floor(baseMs / 1000) + 3600,
          iat: Math.floor(baseMs / 1000),
        }),
      );
      expect((await adapter.authenticate(`Bearer ${cachedToken}`))?.userId).toBe('cached-user');

      nextResponseBody = { keys: [] };
      nowMs = baseMs + 31_000;

      const unknownKidToken = signEcJwt(
        validPayload({
          sub: 'unknown-user',
          exp: Math.floor(baseMs / 1000) + 3600,
          iat: Math.floor(baseMs / 1000),
        }),
      );
      expect(await adapter.authenticate(`Bearer ${unknownKidToken}`)).toBeNull();

      // Valid empty key set replaced cache and cleared verified tokens
      expect(await adapter.authenticate(`Bearer ${cachedToken}`)).toBeNull();
      const freshToken = signRsaJwt(
        validPayload({
          sub: 'fresh-user',
          exp: Math.floor(baseMs / 1000) + 3600,
          iat: Math.floor(baseMs / 1000),
        }),
      );
      expect(await adapter.authenticate(`Bearer ${freshToken}`)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('indexes JWKS by kid, skips use=enc keys, and falls back to first signing key when kid is omitted', async () => {
    const encKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const encKeyWithSameKid = {
      ...(encKeyPair.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
      kid: 'test-rsa-key',
      use: 'enc',
      alg: 'RS256',
    };

    const firstSigningKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const firstSigningJwk = {
      ...(firstSigningKeyPair.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
      kid: 'first-signing-key',
      use: 'sig',
      alg: 'RS256',
    };

    const decoyKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const decoyBaseJwk = decoyKeyPair.publicKey.export({ format: 'jwk' }) as Record<
      string,
      unknown
    >;

    const manyKeys: Record<string, unknown>[] = [encKeyWithSameKid, firstSigningJwk];
    for (let i = 0; i < 20; i++) {
      manyKeys.push({ ...decoyBaseJwk, kid: `decoy-${i}`, use: 'sig', alg: 'RS256' });
    }
    manyKeys.push(rsaJwk);

    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: `${ISSUER}/.well-known/jwks.json`,
      fetchFn: mockFetch(manyKeys),
    });

    // Token with explicit kid matches rsaJwk (ignoring encKeyWithSameKid)
    const withKid = signRsaJwt(validPayload());
    expect((await adapter.authenticate(`Bearer ${withKid}`))?.userId).toBe('user-42');

    // Token signed with encKeyWithSameKid's private key MUST be rejected
    const encHeader = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-rsa-key' }),
    ).toString('base64url');
    const encBody = Buffer.from(JSON.stringify(validPayload({ sub: 'enc-user' }))).toString(
      'base64url',
    );
    const encSig = sign(
      'RSA-SHA256',
      Buffer.from(`${encHeader}.${encBody}`),
      encKeyPair.privateKey,
    );
    expect(
      await adapter.authenticate(`Bearer ${encHeader}.${encBody}.${encSig.toString('base64url')}`),
    ).toBeNull();

    // Token without kid falls back to first signing key (firstSigningJwk, skipping encKeyWithSameKid)
    const headerNoKid = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString(
      'base64url',
    );
    const body = Buffer.from(JSON.stringify(validPayload({ sub: 'no-kid-user' }))).toString(
      'base64url',
    );
    const firstSig = sign(
      'RSA-SHA256',
      Buffer.from(`${headerNoKid}.${body}`),
      firstSigningKeyPair.privateKey,
    );
    expect(
      await adapter.authenticate(`Bearer ${headerNoKid}.${body}.${firstSig.toString('base64url')}`),
    ).toMatchObject({ userId: 'no-kid-user' });

    // Token without kid signed by a later key (rsaPrivateKey) MUST be rejected
    const wrongDefaultSig = sign(
      'RSA-SHA256',
      Buffer.from(`${headerNoKid}.${body}`),
      rsaPrivateKey,
    );
    expect(
      await adapter.authenticate(
        `Bearer ${headerNoKid}.${body}.${wrongDefaultSig.toString('base64url')}`,
      ),
    ).toBeNull();
  });

  it('stays bounded past 4,096 unique verified tokens, evicting oldest while keeping newest cached', async () => {
    const adapter = createOidcAdapter({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: `${ISSUER}/.well-known/jwks.json`,
      fetchFn: mockFetch(),
    });

    const tokens: string[] = [];
    for (let i = 0; i < 4_120; i++) {
      const token = signEcJwt(validPayload({ sub: `user-${i}` }));
      tokens.push(token);
      const auth = await adapter.authenticate(`Bearer ${token}`);
      expect(auth?.userId).toBe(`user-${i}`);
    }

    verifyMock.mockClear();

    // Newest token stays cached (0 crypto.verify calls)
    expect((await adapter.authenticate(`Bearer ${tokens[4_119]}`))?.userId).toBe('user-4119');
    expect(verifyMock).toHaveBeenCalledTimes(0);

    // Oldest token was evicted and must re-verify (1 crypto.verify call)
    expect((await adapter.authenticate(`Bearer ${tokens[0]}`))?.userId).toBe('user-0');
    expect(verifyMock).toHaveBeenCalledTimes(1);

    // Now re-cached -> subsequent call hits cache (still 1 crypto.verify call)
    expect((await adapter.authenticate(`Bearer ${tokens[0]}`))?.userId).toBe('user-0');
    expect(verifyMock).toHaveBeenCalledTimes(1);
  }, 30_000);
});
