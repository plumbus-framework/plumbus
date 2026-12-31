import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createJwtAdapter, signJwt } from '../adapter.js';

// Placeholder only — not a real credential (min 32 chars for adapter)
const TEST_SECRET = 'test-secret-placeholder-32chars-min';

/** Helper: create a properly HMAC-signed JWT with an arbitrary payload. */
function signedJwt(secret: string, payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

/** Helper: create a fake-signed JWT (invalid signature). */
function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', 'not-the-real-secret')
    .update(`${header}.${body}`)
    .digest('base64url');
  return `${header}.${body}.${sig}`;
}

describe('createJwtAdapter', () => {
  const adapter = createJwtAdapter({ secret: TEST_SECRET });

  it('returns null for missing authorization header', async () => {
    const result = await adapter.authenticate(undefined);
    expect(result).toBeNull();
  });

  it('returns null for non-Bearer token', async () => {
    const result = await adapter.authenticate('Basic abc123');
    expect(result).toBeNull();
  });

  it('returns null for malformed JWT', async () => {
    const result = await adapter.authenticate('Bearer not.a.valid.jwt');
    expect(result).toBeNull();
  });

  it('returns null for invalid signature', async () => {
    const token = fakeJwt({
      sub: 'user-42',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const result = await adapter.authenticate(`Bearer ${token}`);
    expect(result).toBeNull();
  });

  it('returns null for token signed with wrong secret', async () => {
    const token = signedJwt('wrong-secret', {
      sub: 'user-42',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const result = await adapter.authenticate(`Bearer ${token}`);
    expect(result).toBeNull();
  });

  it('extracts AuthContext from valid JWT claims', async () => {
    const token = signedJwt(TEST_SECRET, {
      sub: 'user-42',
      roles: ['admin', 'editor'],
      scope: 'read write',
      tenant_id: 't-1',
      iat: Math.floor(Date.now() / 1000) - 60,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const result = await adapter.authenticate(`Bearer ${token}`);

    expect(result).not.toBeNull();
    expect(result?.userId).toBe('user-42');
    expect(result?.roles).toEqual(['admin', 'editor']);
    expect(result?.scopes).toEqual(['read', 'write']);
    expect(result?.tenantId).toBe('t-1');
    expect(result?.provider).toBe('jwt');
  });

  it('handles space-separated scopes', async () => {
    const token = signedJwt(TEST_SECRET, {
      sub: 'u1',
      scope: 'read write delete',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const result = await adapter.authenticate(`Bearer ${token}`);
    expect(result?.scopes).toEqual(['read', 'write', 'delete']);
  });

  it('handles comma-separated roles', async () => {
    const token = signedJwt(TEST_SECRET, {
      sub: 'u1',
      roles: 'admin,editor',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const result = await adapter.authenticate(`Bearer ${token}`);
    expect(result?.roles).toEqual(['admin', 'editor']);
  });

  it('returns null for expired tokens', async () => {
    const token = signedJwt(TEST_SECRET, {
      sub: 'u1',
      exp: Math.floor(Date.now() / 1000) - 60,
    });

    const result = await adapter.authenticate(`Bearer ${token}`);
    expect(result).toBeNull();
  });

  it('validates issuer when configured', async () => {
    const strictAdapter = createJwtAdapter({
      secret: TEST_SECRET,
      issuer: 'my-app',
    });
    const token = signedJwt(TEST_SECRET, {
      sub: 'u1',
      iss: 'wrong-issuer',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const result = await strictAdapter.authenticate(`Bearer ${token}`);
    expect(result).toBeNull();
  });

  it('allows matching issuer', async () => {
    const strictAdapter = createJwtAdapter({
      secret: TEST_SECRET,
      issuer: 'my-app',
    });
    const token = signedJwt(TEST_SECRET, {
      sub: 'u1',
      iss: 'my-app',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const result = await strictAdapter.authenticate(`Bearer ${token}`);
    expect(result).not.toBeNull();
  });

  it('validates audience when configured', async () => {
    const audAdapter = createJwtAdapter({
      secret: TEST_SECRET,
      audience: 'api',
    });
    const token = signedJwt(TEST_SECRET, {
      sub: 'u1',
      aud: 'other-service',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const result = await audAdapter.authenticate(`Bearer ${token}`);
    expect(result).toBeNull();
  });

  it('declares verifiesAudience only when an audience is configured', () => {
    expect(createJwtAdapter({ secret: TEST_SECRET }).verifiesAudience).toBeUndefined();
    expect(createJwtAdapter({ secret: TEST_SECRET, audience: 'api' }).verifiesAudience).toEqual([
      'api',
    ]);
  });

  it('accepts a token whose aud matches any configured audience in an array', async () => {
    const multi = createJwtAdapter({
      secret: TEST_SECRET,
      audience: ['https://mcp.example.com/mcp', 'api'],
    });
    expect(multi.verifiesAudience).toEqual(['https://mcp.example.com/mcp', 'api']);
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const ok = signedJwt(TEST_SECRET, { sub: 'u1', aud: ['other', 'api'], exp });
    const bad = signedJwt(TEST_SECRET, { sub: 'u1', aud: 'other', exp });
    const missing = signedJwt(TEST_SECRET, { sub: 'u1', exp });
    expect(await multi.authenticate(`Bearer ${ok}`)).not.toBeNull();
    expect(await multi.authenticate(`Bearer ${bad}`)).toBeNull();
    expect(await multi.authenticate(`Bearer ${missing}`)).toBeNull();
  });

  it('rejects an empty audience array or empty audience values', () => {
    expect(() => createJwtAdapter({ secret: TEST_SECRET, audience: [] })).toThrow(/audience/);
    expect(() => createJwtAdapter({ secret: TEST_SECRET, audience: ['api', ''] })).toThrow(
      /audience/,
    );
  });

  it('supports custom claim mapping', async () => {
    const customAdapter = createJwtAdapter({
      secret: TEST_SECRET,
      claimMapping: {
        userId: 'user_id',
        roles: 'permissions',
        scopes: 'grants',
        tenantId: 'org_id',
      },
    });
    const token = signedJwt(TEST_SECRET, {
      user_id: 'custom-user',
      permissions: ['superadmin'],
      grants: 'all',
      org_id: 'org-99',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const result = await customAdapter.authenticate(`Bearer ${token}`);
    expect(result?.userId).toBe('custom-user');
    expect(result?.roles).toEqual(['superadmin']);
    expect(result?.tenantId).toBe('org-99');
  });

  it('sets authenticatedAt from iat claim', async () => {
    const iat = Math.floor(Date.now() / 1000) - 300;
    const token = signedJwt(TEST_SECRET, {
      sub: 'u1',
      iat,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const result = await adapter.authenticate(`Bearer ${token}`);
    expect(result?.authenticatedAt).toEqual(new Date(iat * 1000));
  });
});

describe('signJwt', () => {
  it('produces a valid 3-part JWT', () => {
    const token = signJwt({ secret: TEST_SECRET, sub: 'user-1' });
    expect(token.split('.')).toHaveLength(3);
  });

  it('includes sub claim', () => {
    const token = signJwt({ secret: TEST_SECRET, sub: 'user-1' });
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8'),
    );
    expect(payload.sub).toBe('user-1');
  });

  it('includes roles and scopes', () => {
    const token = signJwt({
      secret: TEST_SECRET,
      sub: 'user-1',
      roles: ['admin', 'user'],
      scopes: ['read', 'write'],
    });
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8'),
    );
    expect(payload.roles).toEqual(['admin', 'user']);
    expect(payload.scope).toBe('read write');
  });

  it('includes tenantId', () => {
    const token = signJwt({
      secret: TEST_SECRET,
      sub: 'user-1',
      tenantId: 'tenant-42',
    });
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8'),
    );
    expect(payload.tenant_id).toBe('tenant-42');
  });

  it('sets expiration', () => {
    const token = signJwt({ secret: 'test', sub: 'user-1', expiresIn: 3600 });
    const payload = JSON.parse(
      Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8'),
    );
    expect(payload.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it('roundtrips through createJwtAdapter', async () => {
    const secret = TEST_SECRET;
    const token = signJwt({
      secret,
      sub: 'user-42',
      roles: ['owner'],
      tenantId: 'tenant-1',
      issuer: 'example-app',
    });

    const adapter = createJwtAdapter({ secret, issuer: 'example-app' });
    const auth = await adapter.authenticate(`Bearer ${token}`);
    expect(auth).not.toBeNull();
    expect(auth?.userId).toBe('user-42');
    expect(auth?.roles).toEqual(['owner']);
    expect(auth?.tenantId).toBe('tenant-1');
  });
});

describe('JWT security boundaries', () => {
  it.each([
    undefined,
    null,
    'never',
    NaN,
    Infinity,
    0,
  ])('rejects missing or invalid expiry %s', async (exp) => {
    const adapter = createJwtAdapter({ secret: TEST_SECRET });
    expect(
      await adapter.authenticate(`Bearer ${signedJwt(TEST_SECRET, { sub: 'user', exp })}`),
    ).toBeNull();
  });
  it('rejects premature tokens and enforces an explicitly configured lifetime cap', async () => {
    const adapter = createJwtAdapter({ secret: TEST_SECRET, maxTokenLifetimeSeconds: 86400 });
    const now = Math.floor(Date.now() / 1000);
    for (const claims of [
      { exp: now + 60, nbf: now + 30 },
      { exp: now + 60, iat: now + 30 },
      { exp: now + 90000 },
    ]) {
      expect(
        await adapter.authenticate(`Bearer ${signedJwt(TEST_SECRET, { sub: 'user', ...claims })}`),
      ).toBeNull();
    }
  });
  it.each([
    'exp',
    'iat',
    'sub',
    'roles',
    'scope',
    'tenant_id',
    'iss',
    'aud',
  ])('rejects reserved additional claim %s', (key) => {
    expect(() =>
      signJwt({ secret: TEST_SECRET, sub: 'user', claims: { [key]: 'injected' } }),
    ).toThrow('reserved authentication claims');
  });
  it.each([
    'development-secret-placeholder-32chars-min',
    'development-secret',
    ' '.repeat(40),
    'short'.padEnd(40),
  ])('rejects insecure keys in every environment: %s', (secret) => {
    expect(() => createJwtAdapter({ secret })).toThrow('JWT secret');
  });
});

it('preserves valid issuer-selected lifetimes when no maximum is configured', async () => {
  const adapter = createJwtAdapter({ secret: TEST_SECRET });
  const token = signJwt({ secret: TEST_SECRET, sub: 'user', expiresIn: 7 * 86400 });
  expect(await adapter.authenticate(`Bearer ${token}`)).toMatchObject({ userId: 'user' });
});

describe('JWT fast-path edge cases', () => {
  const adapter = createJwtAdapter({ secret: TEST_SECRET });

  it.each([
    '',
    'singlepart',
    'two.parts',
    '.missing.header',
    'missing..payload',
    'missing.sig.',
    'too.many.dot.parts',
  ])('rejects structurally malformed token %j', async (token) => {
    expect(await adapter.authenticate(`Bearer ${token}`)).toBeNull();
  });

  it('rejects null/non-object JSON headers and payloads and non-HS256 alg', async () => {
    const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const signRaw = (h: string, p: string) =>
      `${h}.${p}.${createHmac('sha256', TEST_SECRET).update(`${h}.${p}`).digest('base64url')}`;

    const hs256Header = encode({ alg: 'HS256', typ: 'JWT' });
    const noneHeader = encode({ alg: 'none', typ: 'JWT' });
    const validPayload = encode({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 });

    expect(await adapter.authenticate(`Bearer ${signRaw(encode(null), validPayload)}`)).toBeNull();
    expect(await adapter.authenticate(`Bearer ${signRaw(noneHeader, validPayload)}`)).toBeNull();
    expect(await adapter.authenticate(`Bearer ${signRaw(hs256Header, encode(null))}`)).toBeNull();
    expect(await adapter.authenticate(`Bearer ${signRaw(hs256Header, encode([]))}`)).toBeNull();
    expect(
      await adapter.authenticate(`Bearer ${signRaw(hs256Header, encode('string-payload'))}`),
    ).toBeNull();
  });

  it('rejects null or non-finite iat/nbf and missing/empty/non-string sub', async () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const badPayloads: Record<string, unknown>[] = [
      { sub: 'u1', exp, iat: null },
      { sub: 'u1', exp, iat: '123' },
      { sub: 'u1', exp, nbf: null },
      { sub: 'u1', exp, nbf: '123' },
      { sub: '', exp },
      { sub: 123, exp },
      { sub: null, exp },
      { exp },
    ];
    for (const payload of badPayloads) {
      expect(await adapter.authenticate(`Bearer ${signedJwt(TEST_SECRET, payload)}`)).toBeNull();
    }
  });

  it('handles large role/scope arrays, numeric items, and >4 configured audiences', async () => {
    const audiences = ['aud-1', 'aud-2', 'aud-3', 'aud-4', 'aud-5', 'aud-6'];
    const multiAudAdapter = createJwtAdapter({ secret: TEST_SECRET, audience: audiences });
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const roles = Array.from({ length: 100 }, (_, i) => (i === 0 ? 42 : `role_${i}`));
    const token = signedJwt(TEST_SECRET, {
      sub: 'user-big',
      aud: 'aud-6',
      roles,
      scope: ['read', 99],
      exp,
    });

    const auth = await multiAudAdapter.authenticate(`Bearer ${token}`);
    expect(auth).not.toBeNull();
    expect(auth?.roles).toHaveLength(100);
    expect(auth?.roles[0]).toBe('42');
    expect(auth?.scopes).toEqual(['read', '99']);

    // Non-string aud is rejected
    const badAudToken = signedJwt(TEST_SECRET, { sub: 'u1', aud: 123, exp });
    expect(await multiAudAdapter.authenticate(`Bearer ${badAudToken}`)).toBeNull();
  });

  it('observes live mutations to config.secret, config.issuer, and config.maxTokenLifetimeSeconds', async () => {
    const rotatedSecret = 'rotated-secret-placeholder-32chars-min';
    const liveConfig = {
      secret: TEST_SECRET,
      issuer: 'issuer-a',
      maxTokenLifetimeSeconds: 3600,
    };
    const liveAdapter = createJwtAdapter(liveConfig);
    const now = Math.floor(Date.now() / 1000);

    // Initial config verifies token signed with TEST_SECRET, issuer-a, 1800s lifetime
    const tokenA = signedJwt(TEST_SECRET, {
      sub: 'u1',
      iss: 'issuer-a',
      iat: now,
      exp: now + 1800,
    });
    expect(await liveAdapter.authenticate(`Bearer ${tokenA}`)).toMatchObject({ userId: 'u1' });

    // Rotating config.secret immediately rejects old secret and accepts new secret
    liveConfig.secret = rotatedSecret;
    expect(await liveAdapter.authenticate(`Bearer ${tokenA}`)).toBeNull();
    const tokenB = signedJwt(rotatedSecret, {
      sub: 'u1',
      iss: 'issuer-a',
      iat: now,
      exp: now + 1800,
    });
    expect(await liveAdapter.authenticate(`Bearer ${tokenB}`)).toMatchObject({ userId: 'u1' });

    // Mutating config.issuer immediately updates issuer enforcement
    liveConfig.issuer = 'issuer-b';
    expect(await liveAdapter.authenticate(`Bearer ${tokenB}`)).toBeNull();
    const tokenC = signedJwt(rotatedSecret, {
      sub: 'u1',
      iss: 'issuer-b',
      iat: now,
      exp: now + 1800,
    });
    expect(await liveAdapter.authenticate(`Bearer ${tokenC}`)).toMatchObject({ userId: 'u1' });

    // Tightening config.maxTokenLifetimeSeconds immediately rejects longer-lived tokens
    liveConfig.maxTokenLifetimeSeconds = 600;
    expect(await liveAdapter.authenticate(`Bearer ${tokenC}`)).toBeNull();
    const shortToken = signedJwt(rotatedSecret, {
      sub: 'u1',
      iss: 'issuer-b',
      iat: now,
      exp: now + 300,
    });
    expect(await liveAdapter.authenticate(`Bearer ${shortToken}`)).toMatchObject({ userId: 'u1' });
  });

  it('never falls back to the previous cached secret key after config.secret becomes invalid', async () => {
    const liveConfig = { secret: TEST_SECRET };
    const liveAdapter = createJwtAdapter(liveConfig);
    const token = signedJwt(TEST_SECRET, {
      sub: 'u1',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    expect(await liveAdapter.authenticate(`Bearer ${token}`)).toMatchObject({ userId: 'u1' });

    liveConfig.secret = undefined as unknown as string;

    // 1st, 2nd, and 3rd calls must all fail rather than reusing the old cachedSecretKey
    await expect(liveAdapter.authenticate(`Bearer ${token}`)).rejects.toThrow();
    await expect(liveAdapter.authenticate(`Bearer ${token}`)).rejects.toThrow();
    await expect(liveAdapter.authenticate(`Bearer ${token}`)).rejects.toThrow();
  });
});
