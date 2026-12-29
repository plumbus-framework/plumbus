import Fastify from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AuthRuntimeConfig } from '../config/types.js';
import { createAuthRuntime, type CreateAuthRuntimeOptions } from '../runtime/create-runtime.js';
import { createMemoryLoginTransactionStore, createMemorySessionStore } from '../stores/memory.js';
import type { LoginTransactionStore, SessionStore } from '../stores/types.js';
import { startFakeOidcProvider } from '../testing/fake-oidc-provider.js';

const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const EXTERNAL = 'http://127.0.0.1:3000';
const APP_ORIGIN = 'http://127.0.0.1:5173';

type App = ReturnType<typeof Fastify>;

describe('auth abuse controls (route level)', () => {
  let fake: Awaited<ReturnType<typeof startFakeOidcProvider>>;
  const cleanups: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    fake = await startFakeOidcProvider();
  });

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    await fake.close();
  });

  async function createApp(
    overrides: {
      applicationId?: string;
      sessionStore?: SessionStore;
      transactionStore?: LoginTransactionStore;
      transactions?: AuthRuntimeConfig['transactions'];
      clientId?: string;
      clientSecret?: string;
      trustProxy?: boolean | number | string;
      /** Hide Fastify's internal options so registration cannot read `trustProxy`. */
      hideFastifyOptions?: boolean;
    } = {},
    runtimeOpts?: CreateAuthRuntimeOptions,
  ): Promise<App> {
    const app =
      overrides.trustProxy !== undefined && overrides.trustProxy !== false
        ? Fastify({ trustProxy: overrides.trustProxy })
        : Fastify();
    const runtime = createAuthRuntime(
      {
        applicationId: overrides.applicationId ?? 'app1',
        externalBaseUrl: EXTERNAL,
        applicationBaseUrl: APP_ORIGIN,
        defaultReturnPath: '/',
        errorPath: '/login/error',
        environment: 'development',
        session: { ttl: '1h' },
        ...(overrides.transactions ? { transactions: overrides.transactions } : {}),
        providers: {
          test: {
            type: 'oidc',
            issuer: fake.issuer,
            clientId: overrides.clientId ?? 'test-client',
            clientSecret: overrides.clientSecret ?? 'test-secret',
            scopes: ['openid'],
          },
        },
        defaultProvider: 'test',
        sessionStore: overrides.sessionStore ?? createMemorySessionStore(),
        transactionStore: overrides.transactionStore ?? createMemoryLoginTransactionStore(),
        storageProtection: { activeKey: { id: 'k1', value: TEST_KEY } },
        // The fake IdP's subject becomes the app user id, so tests can log in distinct users.
        resolveIdentity: async (identity) => ({ status: 'admitted', userId: identity.subject }),
        resolveAuthorization: async () => ({ status: 'authorized', roles: [], scopes: [] }),
        deployment: { assumeSameSite: true },
      },
      runtimeOpts,
    );
    await runtime.initialize();
    runtime.registerRoutes(
      overrides.hideFastifyOptions
        ? new Proxy(app, {
            ownKeys: (target) => Reflect.ownKeys(target).filter((k) => typeof k === 'string'),
            getPrototypeOf: () => null,
          })
        : app,
    );
    await app.ready();
    cleanups.push(async () => {
      await app.close();
      await runtime.close?.();
    });
    return app;
  }

  function startLogin(app: App, ip: string, cookie?: string) {
    return app.inject({
      method: 'GET',
      url: '/auth/login/test?returnTo=/',
      remoteAddress: ip,
      ...(cookie ? { headers: { cookie } } : {}),
    });
  }

  /** Follows the IdP redirect (as user `sub`) and calls back with the browser's binding cookie. */
  async function finishLogin(app: App, location: string, cookie: string, sub = 'user-1') {
    const authorize = new URL(location);
    authorize.searchParams.set('fake_sub', sub);
    const providerRes = await fetch(authorize, { redirect: 'manual' });
    const callback = new URL(providerRes.headers.get('location') ?? '');
    const res = await app.inject({
      method: 'GET',
      url: `${callback.pathname}${callback.search}`,
      headers: { cookie },
    });
    const sessionCookie = String(res.headers['set-cookie'] ?? '').split(';')[0] ?? '';
    return { res, sessionCookie };
  }

  async function login(app: App, ip: string, sub: string) {
    const start = await startLogin(app, ip);
    expect(start.statusCode).toBe(302);
    const binding = String(start.headers['set-cookie'] ?? '').split(';')[0] ?? '';
    return finishLogin(app, start.headers.location ?? '', binding, sub);
  }

  async function isAuthenticated(app: App, sessionCookie: string): Promise<boolean> {
    const res = await app.inject({
      method: 'GET',
      url: '/auth/session',
      headers: { cookie: sessionCookie },
    });
    return res.json().authenticated === true;
  }

  describe('login transaction exhaustion', () => {
    it('an anonymous cookie-less flood from many clients cannot stop a legitimate user from logging in', async () => {
      const transactionStore = createMemoryLoginTransactionStore({ maxEntries: 50 });
      const app = await createApp({ transactionStore });

      // Attacker: 400 login starts, never retaining the binding cookie, spread across
      // 400 addresses so the per-client limiter does not stop them.
      for (let i = 0; i < 400; i++) {
        const res = await startLogin(app, `10.0.${Math.floor(i / 250)}.${i % 250}`);
        expect(res.statusCode).toBe(302);
      }

      // Legitimate user still starts (store full, but the oldest transaction is evicted)...
      const start = await startLogin(app, '203.0.113.7');
      expect(start.statusCode).toBe(302);
      expect(start.headers.location).toContain('/authorize');
      // ...and completes the login.
      const binding = String(start.headers['set-cookie'] ?? '').split(';')[0] ?? '';
      const { res, sessionCookie } = await finishLogin(
        app,
        start.headers.location ?? '',
        binding,
        'legit-user',
      );
      expect(res.statusCode).toBe(303);
      expect(res.headers.location).toBe(`${APP_ORIGIN}/`);
      expect(await isAuthenticated(app, sessionCookie)).toBe(true);
    });

    it('an evicted login transaction fails its callback safely and the user can start again', async () => {
      const transactionStore = createMemoryLoginTransactionStore({ maxEntries: 5 });
      const app = await createApp({ transactionStore });

      const victim = await startLogin(app, '203.0.113.8');
      const victimBinding = String(victim.headers['set-cookie'] ?? '').split(';')[0] ?? '';
      for (let i = 0; i < 10; i++) {
        await startLogin(app, `10.1.0.${i}`);
      }
      const evicted = await finishLogin(app, victim.headers.location ?? '', victimBinding);
      expect(evicted.res.statusCode).toBe(303);
      expect(evicted.res.headers.location).toContain(`${APP_ORIGIN}/login/error?code=login_failed`);
      expect(evicted.sessionCookie).not.toMatch(/plumbus_session=/);

      const retry = await startLogin(app, '203.0.113.8', victimBinding);
      expect(retry.statusCode).toBe(302);
      const ok = await finishLogin(app, retry.headers.location ?? '', victimBinding);
      expect(ok.res.statusCode).toBe(303);
      expect(ok.res.headers.location).toBe(`${APP_ORIGIN}/`);
    });

    it('a strict custom store (no supportsClientBucket) receives the 0.3.2 record shape and logins work', async () => {
      /** Exactly the keys @plumbus/auth 0.3.2 passed to `LoginTransactionStore.create`. */
      const V032_KEYS = [
        'applicationId',
        'browserBindingHash',
        'createdAt',
        'expiresAt',
        'payloadEnvelope',
        'providerId',
        'schemaVersion',
        'stateHash',
      ];
      const inner = createMemoryLoginTransactionStore();
      const seenKeys: string[][] = [];
      const strict: LoginTransactionStore = {
        async create(record) {
          const keys = Object.keys(record).sort();
          seenKeys.push(keys);
          const unknown = keys.filter((k) => !V032_KEYS.includes(k));
          if (unknown.length > 0) throw new TypeError(`unknown column(s): ${unknown.join(', ')}`);
          await inner.create(record);
        },
        consume: (q) => inner.consume(q),
        countForBinding: (q) => inner.countForBinding(q),
        evictOldestForBinding: (q) => inner.evictOldestForBinding(q),
        deleteExpired: (now) => inner.deleteExpired(now),
      };
      const app = await createApp({ transactionStore: strict });

      const session = await login(app, '203.0.113.20', 'strict-user');
      expect(session.res.headers.location).toBe(`${APP_ORIGIN}/`);
      expect(await isAuthenticated(app, session.sessionCookie)).toBe(true);
      expect(seenKeys).toEqual([V032_KEYS]);
    });

    it('a store declaring supportsClientBucket receives an HMAC client bucket, never the raw address', async () => {
      const inner = createMemoryLoginTransactionStore();
      const buckets: Array<string | null | undefined> = [];
      const declared: LoginTransactionStore = {
        supportsClientBucket: true,
        async create(record) {
          buckets.push(record.clientBucket);
          await inner.create(record);
        },
        consume: (q) => inner.consume(q),
        countForBinding: (q) => inner.countForBinding(q),
        evictOldestForBinding: (q) => inner.evictOldestForBinding(q),
        deleteExpired: (now) => inner.deleteExpired(now),
      };
      const app = await createApp({ transactionStore: declared });

      expect((await startLogin(app, '203.0.113.21')).statusCode).toBe(302);
      expect((await startLogin(app, '203.0.113.21')).statusCode).toBe(302);
      expect(buckets).toHaveLength(2);
      expect(typeof buckets[0]).toBe('string');
      expect(buckets[0]).toBe(buckets[1]);
      expect(buckets[0]).not.toContain('203.0.113');
    });

    it('rate-limits login starts per client before any transaction is created', async () => {
      const transactionStore = createMemoryLoginTransactionStore();
      const createSpy = vi.spyOn(transactionStore, 'create');
      const onLoginRateLimited = vi.fn();
      let offsetMs = 0;
      const app = await createApp(
        { transactionStore, transactions: { loginStartLimit: { max: 10, window: '1m' } } },
        { clock: () => new Date(Date.now() + offsetMs), metrics: { onLoginRateLimited } },
      );

      const statuses: number[] = [];
      for (let i = 0; i < 50; i++) {
        statuses.push((await startLogin(app, '198.51.100.9')).statusCode);
      }
      expect(statuses.filter((s) => s === 302)).toHaveLength(10);
      expect(statuses.filter((s) => s === 429)).toHaveLength(40);
      expect(createSpy).toHaveBeenCalledTimes(10);
      expect(onLoginRateLimited).toHaveBeenCalledTimes(40);
      expect(onLoginRateLimited).toHaveBeenCalledWith('test');

      const limited = await startLogin(app, '198.51.100.9');
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toEqual({ error: 'too_many_login_attempts' });
      expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(60);
      expect(limited.headers['cache-control']).toBe('no-store');

      // The default-provider route shares the same quota.
      const viaDefault = await app.inject({
        method: 'GET',
        url: '/auth/login',
        remoteAddress: '198.51.100.9',
      });
      expect(viaDefault.statusCode).toBe(429);

      // Another client is unaffected and completes a login.
      const other = await login(app, '198.51.100.10', 'other-user');
      expect(other.res.statusCode).toBe(303);
      expect(other.res.headers.location).toBe(`${APP_ORIGIN}/`);

      // The window resets.
      offsetMs = 61_000;
      expect((await startLogin(app, '198.51.100.9')).statusCode).toBe(302);
    });

    it('treats addresses in one IPv6 /64 (and IPv4-mapped IPv6) as one client', async () => {
      const app = await createApp({ transactions: { loginStartLimit: { max: 3 } } });
      const rotating = Array.from({ length: 6 }, (_, i) => `2001:db8:1:2::${(i + 1).toString(16)}`);
      const statuses: number[] = [];
      for (const ip of rotating) statuses.push((await startLogin(app, ip)).statusCode);
      expect(statuses).toEqual([302, 302, 302, 429, 429, 429]);
      // A different /64 has its own quota.
      expect((await startLogin(app, '2001:db8:1:3::1')).statusCode).toBe(302);

      for (let i = 0; i < 3; i++) {
        expect((await startLogin(app, '192.0.2.44')).statusCode).toBe(302);
      }
      expect((await startLogin(app, '::ffff:192.0.2.44')).statusCode).toBe(429);
    });

    it('loginStartLimit: false disables the limiter', async () => {
      const app = await createApp({ transactions: { loginStartLimit: false } });
      for (let i = 0; i < 80; i++) {
        expect((await startLogin(app, '198.51.100.20')).statusCode).toBe(302);
      }
    });

    it('legitimate parallel logins from one browser in several tabs all complete', async () => {
      const app = await createApp();
      const first = await startLogin(app, '203.0.113.50');
      const binding = String(first.headers['set-cookie'] ?? '').split(';')[0] ?? '';
      const others = await Promise.all(
        Array.from({ length: 4 }, () => startLogin(app, '203.0.113.50', binding)),
      );
      const starts = [first, ...others];
      for (const start of starts) expect(start.statusCode).toBe(302);

      // Complete the tabs out of order.
      const results = await Promise.all(
        [...starts]
          .reverse()
          .map((start) => finishLogin(app, start.headers.location ?? '', binding, 'tab-user')),
      );
      for (const { res, sessionCookie } of results) {
        expect(res.statusCode).toBe(303);
        expect(res.headers.location).toBe(`${APP_ORIGIN}/`);
        expect(await isAuthenticated(app, sessionCookie)).toBe(true);
      }
    });
  });

  describe('fair eviction of pending logins', () => {
    it("a /48 rotating /64s cannot evict a legitimate user's pending login", async () => {
      const transactionStore = createMemoryLoginTransactionStore({ maxEntries: 50 });
      const createSpy = vi.spyOn(transactionStore, 'create');
      const app = await createApp({ transactionStore });

      // The legitimate user starts a login and goes off to the identity provider.
      const victim = await startLogin(app, '203.0.113.7');
      expect(victim.statusCode).toBe(302);
      const victimBinding = String(victim.headers['set-cookie'] ?? '').split(';')[0] ?? '';

      // Attacker: 400 cookie-less starts, each from a fresh /64 of one /48, so the
      // per-client limiter admits every one. The store is full after 50.
      for (let i = 0; i < 400; i++) {
        const res = await startLogin(app, `2001:db8:bad:${i.toString(16)}::1`);
        expect(res.statusCode).toBe(302);
      }

      // Buckets are stored as keyed HMACs: one value per /48, never the raw address.
      const buckets = createSpy.mock.calls.map(([record]) => record.clientBucket);
      expect(new Set(buckets.slice(1)).size).toBe(1);
      expect(buckets[0]).not.toBe(buckets[1]);
      for (const bucket of buckets) {
        expect(bucket).toMatch(/^[A-Za-z0-9_-]{43}$/);
      }

      // The user returns from the IdP: their transaction survived and the login completes.
      const done = await finishLogin(app, victim.headers.location ?? '', victimBinding, 'alice');
      expect(done.res.statusCode).toBe(303);
      expect(done.res.headers.location).toBe(`${APP_ORIGIN}/`);
      expect(await isAuthenticated(app, done.sessionCookie)).toBe(true);
    });

    it("a single-address flood (limiter disabled) evicts only the flooder's own logins", async () => {
      const transactionStore = createMemoryLoginTransactionStore({ maxEntries: 20 });
      const app = await createApp({ transactionStore, transactions: { loginStartLimit: false } });
      const victims = await Promise.all(
        ['192.0.2.71', '192.0.2.72', '2001:db8:1:2::7'].map((ip) => startLogin(app, ip)),
      );
      for (let i = 0; i < 300; i++) {
        expect((await startLogin(app, '198.51.100.66')).statusCode).toBe(302);
      }
      for (const [i, victim] of victims.entries()) {
        const binding = String(victim.headers['set-cookie'] ?? '').split(';')[0] ?? '';
        const done = await finishLogin(app, victim.headers.location ?? '', binding, `user-${i}`);
        expect(done.res.headers.location).toBe(`${APP_ORIGIN}/`);
      }
    });
  });

  describe('trustProxy warnings', () => {
    it('with trustProxy, a request with no usable client address is not limited (warned once)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const onLoginStartLimitWarning = vi.fn();
        const app = await createApp(
          { trustProxy: true, transactions: { loginStartLimit: { max: 2 } } },
          { metrics: { onLoginStartLimitWarning } },
        );
        // A trusted proxy forwarding no usable address (e.g. `X-Forwarded-For: unknown`):
        // request.ip is not an IP literal, so every user would share one bucket.
        for (let i = 0; i < 6; i++) {
          const res = await app.inject({
            method: 'GET',
            url: '/auth/login/test?returnTo=/',
            remoteAddress: '127.0.0.1',
            headers: { 'x-forwarded-for': 'unknown' },
          });
          expect(res.statusCode).toBe(302);
        }
        expect(
          onLoginStartLimitWarning.mock.calls.filter((c) => c[0] === 'unknown_client_not_limited'),
        ).toHaveLength(1);
        // A real forwarded client address is still limited.
        const statuses: number[] = [];
        for (let i = 0; i < 3; i++) {
          const res = await app.inject({
            method: 'GET',
            url: '/auth/login/test?returnTo=/',
            remoteAddress: '127.0.0.1',
            headers: { 'x-forwarded-for': '198.51.100.90' },
          });
          statuses.push(res.statusCode);
        }
        expect(statuses).toEqual([302, 302, 429]);
      } finally {
        warn.mockRestore();
      }
    });

    it('without trustProxy, a peer with no parsable address (Unix-socket listener) is not limited', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const app = await createApp({ transactions: { loginStartLimit: { max: 2 } } });
        // request.ip is not an IP literal (e.g. Fastify on a Unix socket behind a local proxy):
        // all users would share one bucket, so it is treated like a private peer.
        for (let i = 0; i < 6; i++) {
          expect((await startLogin(app, 'unix-socket-peer')).statusCode).toBe(302);
        }
        // A public client is still limited.
        const statuses: number[] = [];
        for (let i = 0; i < 3; i++)
          statuses.push((await startLogin(app, '198.51.100.77')).statusCode);
        expect(statuses).toEqual([302, 302, 429]);
      } finally {
        warn.mockRestore();
      }
    });

    it('without trustProxy: warns once at registration, never limits loopback/private peers (warned once), limits public peers', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const onLoginStartLimitWarning = vi.fn();
        const transactionStore = createMemoryLoginTransactionStore();
        const createSpy = vi.spyOn(transactionStore, 'create');
        const app = await createApp(
          { transactionStore, transactions: { loginStartLimit: { max: 2 } } },
          { metrics: { onLoginStartLimitWarning } },
        );
        expect(onLoginStartLimitWarning.mock.calls).toEqual([['trust_proxy_unset']]);
        const registration = warn.mock.calls.map((call) => String(call[0]));
        expect(registration.filter((m) => m.includes('trustProxy is not configured'))).toHaveLength(
          1,
        );
        expect(registration.join('\n')).toMatch(/2 per 1m/);
        expect(registration.join('\n')).toMatch(/loginStartLimit/);

        // Attack path: a public client is limited as before, with no proxy hint.
        const publicStatuses: number[] = [];
        for (let i = 0; i < 4; i++) {
          publicStatuses.push((await startLogin(app, '198.51.100.30')).statusCode);
        }
        expect(publicStatuses).toEqual([302, 302, 429, 429]);
        expect(onLoginStartLimitWarning).toHaveBeenCalledTimes(1);

        // Compatibility: every user behind a private proxy / LB (or a dev/E2E run on
        // localhost) looks like one private address. It is never limited; warned once.
        for (const ip of ['127.0.0.1', '10.0.0.9', '100.64.1.2', '169.254.1.1', '::1', 'fd00::5']) {
          for (let i = 0; i < 5; i++) {
            expect((await startLogin(app, ip)).statusCode).toBe(302);
          }
        }
        expect(onLoginStartLimitWarning.mock.calls).toEqual([
          ['trust_proxy_unset'],
          ['private_client_not_limited'],
        ]);
        const privateWarnings = warn.mock.calls
          .map((call) => String(call[0]))
          .filter((m) => m.includes('loopback/private address'));
        expect(privateWarnings).toEqual([expect.stringContaining('127.0.0.1')]);
        expect(createSpy).toHaveBeenCalledTimes(2 + 30);
      } finally {
        warn.mockRestore();
      }
    });

    it('E2E-style: 200 complete logins from 127.0.0.1 with the default limit all succeed', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const app = await createApp();
        for (let i = 0; i < 200; i++) {
          const { res } = await login(app, '127.0.0.1', `e2e-user-${i}`);
          expect(res.statusCode).toBe(303);
          expect(res.headers.location).toBe(`${APP_ORIGIN}/`);
        }
      } finally {
        warn.mockRestore();
      }
    });

    it('without trustProxy, the first 429 to a public peer sending X-Forwarded-For warns once (shared CDN quota hint)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const onLoginStartLimitWarning = vi.fn();
        const app = await createApp(
          { transactions: { loginStartLimit: { max: 1 } } },
          { metrics: { onLoginStartLimitWarning } },
        );
        const viaCdn = () =>
          app.inject({
            method: 'GET',
            url: '/auth/login/test?returnTo=/',
            remoteAddress: '198.51.100.77',
            headers: { 'x-forwarded-for': '203.0.113.9' },
          });
        // A forged header does not exempt a public peer: it is still limited.
        expect((await viaCdn()).statusCode).toBe(302);
        expect((await viaCdn()).statusCode).toBe(429);
        expect((await viaCdn()).statusCode).toBe(429);
        expect(onLoginStartLimitWarning.mock.calls).toEqual([
          ['trust_proxy_unset'],
          ['forwarded_client_limited'],
        ]);
        expect(
          warn.mock.calls
            .map((call) => String(call[0]))
            .filter((m) => m.includes('forwarding header')),
        ).toHaveLength(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('with trustProxy, forwarded public clients are limited per client; private addresses are not (opt-in limitPrivateClients)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const onLoginStartLimitWarning = vi.fn();
        const app = await createApp(
          { trustProxy: true, transactions: { loginStartLimit: { max: 1 } } },
          { metrics: { onLoginStartLimitWarning } },
        );
        const via = (target: App, xff: string) =>
          target.inject({
            method: 'GET',
            url: '/auth/login/test?returnTo=/',
            remoteAddress: '127.0.0.1',
            headers: { 'x-forwarded-for': xff },
          });
        // A forwarded public client is limited per client.
        expect((await via(app, '203.0.113.200')).statusCode).toBe(302);
        expect((await via(app, '203.0.113.200')).statusCode).toBe(429);
        expect((await via(app, '203.0.113.201')).statusCode).toBe(302);
        // A private address — the proxy itself, or an inner hop trustProxy resolved to
        // (e.g. a load balancer that overwrote X-Forwarded-For) — is shared: not limited.
        for (let i = 0; i < 4; i++) {
          expect((await via(app, '10.0.0.2')).statusCode).toBe(302);
          expect((await startLogin(app, '127.0.0.1')).statusCode).toBe(302);
        }
        expect(onLoginStartLimitWarning.mock.calls).toEqual([['private_client_not_limited']]);
        expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).not.toMatch(
          /trustProxy is not configured|forwarding header/,
        );

        // Opt-in: limitPrivateClients limits forwarded private clients per client.
        const strict = await createApp({
          trustProxy: true,
          transactions: { loginStartLimit: { max: 1, limitPrivateClients: true } },
        });
        expect((await via(strict, '10.1.2.3')).statusCode).toBe(302);
        expect((await via(strict, '10.1.2.3')).statusCode).toBe(429);
        expect((await via(strict, '10.1.2.4')).statusCode).toBe(302);
      } finally {
        warn.mockRestore();
      }
    });

    it('trustProxy set to a hop count or a non-matching CIDR does not pool users behind a private proxy', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        for (const trustProxy of [1, '10.0.0.0/8'] as const) {
          const runtimeApp = await createApp({
            trustProxy,
            transactions: { loginStartLimit: { max: 2 } },
          });
          const statuses: number[] = [];
          for (let i = 0; i < 6; i++) {
            const res = await runtimeApp.inject({
              method: 'GET',
              url: '/auth/login/test?returnTo=/',
              remoteAddress: '127.0.0.1',
              headers: { 'x-forwarded-for': `198.51.100.${i + 1}` },
            });
            statuses.push(res.statusCode);
          }
          expect(statuses).toEqual([302, 302, 302, 302, 302, 302]);
        }
      } finally {
        warn.mockRestore();
      }
    });

    it('when registration cannot tell, the first login request decides (request.ips)', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const unsetMetric = vi.fn();
        const unset = await createApp(
          { hideFastifyOptions: true, transactions: { loginStartLimit: { max: 1 } } },
          { metrics: { onLoginStartLimitWarning: unsetMetric } },
        );
        expect(unsetMetric).not.toHaveBeenCalled();
        for (let i = 0; i < 3; i++) {
          expect((await startLogin(unset, '127.0.0.1')).statusCode).toBe(302);
        }
        expect(unsetMetric.mock.calls).toEqual([
          ['trust_proxy_unset'],
          ['private_client_not_limited'],
        ]);

        const setMetric = vi.fn();
        const configured = await createApp(
          {
            hideFastifyOptions: true,
            trustProxy: true,
            transactions: { loginStartLimit: { max: 1 } },
          },
          { metrics: { onLoginStartLimitWarning: setMetric } },
        );
        // With trustProxy, a forwarded public client address is the real client: limited.
        const viaProxy = () =>
          configured.inject({
            method: 'GET',
            url: '/auth/login/test?returnTo=/',
            remoteAddress: '127.0.0.1',
            headers: { 'x-forwarded-for': '198.51.100.99' },
          });
        expect((await viaProxy()).statusCode).toBe(302);
        expect((await viaProxy()).statusCode).toBe(429);
        expect(setMetric).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('does not warn when the limiter is disabled', async () => {
      const onLoginStartLimitWarning = vi.fn();
      const app = await createApp(
        { transactions: { loginStartLimit: false } },
        { metrics: { onLoginStartLimitWarning } },
      );
      for (let i = 0; i < 3; i++) await startLogin(app, '127.0.0.1');
      expect(onLoginStartLimitWarning).not.toHaveBeenCalled();
    });
  });

  describe('session store capacity', () => {
    it("a new login at capacity evicts the application's least recently used session (0.3.2 compat)", async () => {
      const sessionStore = createMemorySessionStore({ maxEntries: 3 });
      const app = await createApp({ sessionStore });

      const alice = await login(app, '192.0.2.1', 'alice');
      const bob = await login(app, '192.0.2.2', 'bob');
      const carol = await login(app, '192.0.2.3', 'carol');
      for (const s of [alice, bob, carol]) expect(s.res.headers.location).toBe(`${APP_ORIGIN}/`);
      // Bob and carol are active; alice holds the least recently used session.
      for (const s of [bob, carol]) expect(await isAuthenticated(app, s.sessionCookie)).toBe(true);

      const dave = await login(app, '192.0.2.4', 'dave');
      expect(dave.res.headers.location).toBe(`${APP_ORIGIN}/`);
      expect(await isAuthenticated(app, dave.sessionCookie)).toBe(true);
      expect(await isAuthenticated(app, alice.sessionCookie)).toBe(false);
      expect(await isAuthenticated(app, bob.sessionCookie)).toBe(true);
      expect(await isAuthenticated(app, carol.sessionCookie)).toBe(true);

      // The same user signing in again replaces their own oldest session first.
      const bob2 = await login(app, '192.0.2.2', 'bob');
      expect(bob2.res.headers.location).toBe(`${APP_ORIGIN}/`);
      expect(await isAuthenticated(app, bob2.sessionCookie)).toBe(true);
      expect(await isAuthenticated(app, bob.sessionCookie)).toBe(false);
      expect(await isAuthenticated(app, carol.sessionCookie)).toBe(true);
      expect(await isAuthenticated(app, dave.sessionCookie)).toBe(true);
    });

    it('one application filling a shared memory store never logs out another application', async () => {
      const shared = createMemorySessionStore({ maxEntries: 2 });
      const appA = await createApp({ applicationId: 'appA', sessionStore: shared });
      const appB = await createApp({ applicationId: 'appB', sessionStore: shared });

      const b1 = await login(appB, '192.0.2.20', 'bob');
      expect(b1.res.headers.location).toBe(`${APP_ORIGIN}/`);
      const a1 = await login(appA, '192.0.2.21', 'alice');
      expect(a1.res.headers.location).toBe(`${APP_ORIGIN}/`);

      // Store full: a new appA user takes appA's own least recently used session, never appB's.
      const a2 = await login(appA, '192.0.2.22', 'mallory');
      expect(a2.res.headers.location).toBe(`${APP_ORIGIN}/`);
      expect(await isAuthenticated(appA, a1.sessionCookie)).toBe(false);
      expect(await isAuthenticated(appA, a2.sessionCookie)).toBe(true);
      expect(await isAuthenticated(appB, b1.sessionCookie)).toBe(true);
    });

    it("an application's first login is admitted when the store is full of other applications' sessions", async () => {
      const shared = createMemorySessionStore({ maxEntries: 2 });
      const appA = await createApp({ applicationId: 'appA', sessionStore: shared });
      const appB = await createApp({ applicationId: 'appB', sessionStore: shared });

      const b1 = await login(appB, '192.0.2.40', 'bob');
      const b2 = await login(appB, '192.0.2.41', 'carol');
      for (const s of [b1, b2]) expect(s.res.headers.location).toBe(`${APP_ORIGIN}/`);

      // appA holds nothing: the store-wide oldest session makes room (0.3.2 behaviour).
      const a1 = await login(appA, '192.0.2.42', 'alice');
      expect(a1.res.headers.location).toBe(`${APP_ORIGIN}/`);
      expect(await isAuthenticated(appA, a1.sessionCookie)).toBe(true);
      expect(await isAuthenticated(appB, b1.sessionCookie)).toBe(false);
      expect(await isAuthenticated(appB, b2.sessionCookie)).toBe(true);

      // Now appA holds a session: its next new user evicts within appA, never appB.
      const a2 = await login(appA, '192.0.2.43', 'mallory');
      expect(a2.res.headers.location).toBe(`${APP_ORIGIN}/`);
      expect(await isAuthenticated(appA, a1.sessionCookie)).toBe(false);
      expect(await isAuthenticated(appB, b2.sessionCookie)).toBe(true);
    });
  });

  describe('OIDC discovery isolation', () => {
    it('two runtimes with the same issuer and provider id use their own client credentials', async () => {
      const appA = await createApp({
        applicationId: 'appA',
        clientId: 'client-a',
        clientSecret: 'secret-a',
      });
      // Runtime B initializes after A has discovered (and cached) the same issuer.
      const appB = await createApp({
        applicationId: 'appB',
        clientId: 'client-b',
        clientSecret: 'secret-b',
      });

      const b = await login(appB, '192.0.2.30', 'bob');
      expect(b.res.headers.location).toBe(`${APP_ORIGIN}/`);
      expect(fake.lastTokenRequest?.client_id).toBe('client-b');
      expect(fake.lastTokenRequest?.client_secret).toBe('secret-b');

      const a = await login(appA, '192.0.2.31', 'alice');
      expect(a.res.headers.location).toBe(`${APP_ORIGIN}/`);
      expect(fake.lastTokenRequest?.client_id).toBe('client-a');
      expect(fake.lastTokenRequest?.client_secret).toBe('secret-a');
    });
  });
});
