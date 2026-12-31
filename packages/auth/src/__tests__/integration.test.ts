import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { createMemorySessionStore } from '../stores/memory.js';
import { completeLogin, createTestRuntime, EXTERNAL, testProvider } from './runtime.js';
import { startFakeOidcProvider } from '../testing/fake-oidc-provider.js';

describe('auth integration', () => {
  let fake: Awaited<ReturnType<typeof startFakeOidcProvider>>;
  let app: ReturnType<typeof Fastify>;
  let runtime: ReturnType<typeof createTestRuntime>;

  beforeAll(async () => {
    fake = await startFakeOidcProvider();
    app = Fastify();
    runtime = createTestRuntime(fake.issuer, {
      providers: {
        test: { ...testProvider(fake.issuer), discoverable: true, display: { label: 'Test' } },
      },
      resolveAuthorization: async () => ({
        status: 'authorized',
        roles: ['user'],
        scopes: ['read'],
      }),
    });

    await runtime.initialize();
    runtime.registerRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await runtime.close?.();
    await fake.close();
  });

  it('login → callback → session → logout', async () => {
    const providers = await app.inject({ method: 'GET', url: '/auth/providers' });
    const providerList = providers.json();
    expect(providerList.providers[0]?.available).toBe(true);

    const { callbackRes, sessionCookie } = await completeLogin(
      app,
      '/auth/login/test?returnTo=%2Fdashboard%3Ftab%3Dorders',
    );
    expect(new URL(callbackRes.headers.location ?? '', EXTERNAL).href).toBe(
      'http://127.0.0.1:5173/dashboard?tab=orders',
    );

    const sessionRes = await app.inject({
      method: 'GET',
      url: '/auth/session',
      headers: { cookie: sessionCookie },
    });
    const session = sessionRes.json();
    expect(session.authenticated).toBe(true);
    expect(session.csrfToken).toBeTruthy();

    const logoutRes = await app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: {
        cookie: sessionCookie,
        origin: 'http://127.0.0.1:5173',
        'x-csrf-token': session.csrfToken,
      },
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(logoutRes.json().loggedOut).toBe(true);
    expect(logoutRes.headers['set-cookie']).toContain('Max-Age=0');
    const after = await app.inject({ url: '/auth/session', headers: { cookie: sessionCookie } });
    expect(after.json()).toEqual({ authenticated: false });
  });

  it.each([
    ['/auth/login', 'no_default_provider'],
    ['/auth/login/unknown', 'unknown_provider'],
  ])('preserves the missing provider response for %s', async (url, error) => {
    const res = await app.inject(url);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error });
  });

  it('redirects callback errors to the application origin with the request id', async () => {
    const res = await app.inject('/auth/callback/test?error=access_denied');
    expect(res.statusCode).toBe(303);
    const destination = new URL(res.headers.location ?? '', EXTERNAL);
    expect(destination.origin).toBe('http://127.0.0.1:5173');
    expect(destination.pathname).toBe('/login/error');
    expect(destination.searchParams.get('code')).toBe('login_cancelled');
    expect(destination.searchParams.get('requestId')).toBeTruthy();
  });

  it('authenticator captured before initialize() resolves live sessions after init', async () => {
    const runtime = createTestRuntime(fake.issuer, {
      applicationBaseUrl: EXTERNAL,
      resolveAuthorization: async () => ({ status: 'authorized', roles: ['user'], scopes: [] }),
    });

    // Capture before initialize — mirrors createServer capturing routeConfig at bootstrap.
    const captured = runtime.authenticator;

    const early = await captured.authenticate({ cookies: {}, method: 'GET', path: '/x' });
    expect(early.status).toBe('anonymous');

    const preInitApp = Fastify();
    await runtime.initialize();
    runtime.registerRoutes(preInitApp);
    await preInitApp.ready();

    const { callbackRes, sessionCookie } = await completeLogin(preInitApp);
    expect(callbackRes.headers.location).toBe('/');
    const failed = await preInitApp.inject('/auth/callback/test');
    expect(failed.headers.location).toMatch(/^\/login\/error\?code=login_failed&requestId=/);
    const cookieHeader = sessionCookie.split('=');
    const after = await captured.authenticate({
      cookies: { [cookieHeader[0] ?? '']: cookieHeader[1] ?? '' },
      method: 'GET',
      path: '/x',
    });
    expect(after.status).toBe('authenticated');

    await preInitApp.close();
    await runtime.close?.();
  });

  it('GET /auth/session reads the session store once and unsafe CSRF failures skip resolveAuthorization', async () => {
    const sessionStore = createMemorySessionStore();
    const getByIdHashSpy = vi.spyOn(sessionStore, 'getByIdHash');
    const resolveAuthorization = vi.fn(async () => ({
      status: 'authorized' as const,
      roles: ['user'],
      scopes: [],
    }));
    const runtime = createTestRuntime(fake.issuer, {
      applicationId: 'app-single-read',
      sessionStore,
      resolveAuthorization,
    });

    const singleReadApp = Fastify();
    await runtime.initialize();
    runtime.registerRoutes(singleReadApp);
    await singleReadApp.ready();

    try {
      const { sessionCookie } = await completeLogin(singleReadApp);

      getByIdHashSpy.mockClear();
      resolveAuthorization.mockClear();
      const sessionRes = await singleReadApp.inject({
        method: 'GET',
        url: '/auth/session',
        headers: { cookie: sessionCookie },
      });
      expect(sessionRes.statusCode).toBe(200);
      expect(sessionRes.json().authenticated).toBe(true);
      expect(sessionRes.json().csrfToken).toBeTruthy();
      const { user, expiresAt } = sessionRes.json();
      expect(Date.parse(expiresAt) - Date.parse(user.authenticatedAt)).toBe(3_600_000);
      expect(getByIdHashSpy).toHaveBeenCalledTimes(1);
      expect(resolveAuthorization).toHaveBeenCalledTimes(1);

      resolveAuthorization.mockClear();
      const [cookieName, cookieVal] = sessionCookie.split('=');
      const badCsrf = await runtime.authenticator.authenticate({
        cookies: { [cookieName ?? '']: cookieVal ?? '' },
        method: 'POST',
        origin: 'http://127.0.0.1:5173',
        csrfToken: 'wrong-token',
        path: '/api/orders',
      });
      expect(badCsrf).toEqual({ status: 'invalid', code: 'csrf_failed' });
      expect(resolveAuthorization).not.toHaveBeenCalled();
    } finally {
      await singleReadApp.close();
      await runtime.close?.();
    }
  });
});
