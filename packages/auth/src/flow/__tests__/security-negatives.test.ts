import { afterAll, assert, beforeAll, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import type { HttpAuthenticationRuntime } from '@plumbus/core';
import { createStorageProtection } from '../../crypto/protection.js';
import type { CreateAuthRuntimeOptions } from '../../runtime/create-runtime.js';
import { createMemorySessionStore } from '../../stores/memory.js';
import type { SessionStore } from '../../stores/types.js';
import {
  APP_ORIGIN,
  completeLogin,
  createTestRuntime,
  TEST_KEY,
  testProvider,
} from '../../__tests__/runtime.js';
import { startFakeOidcProvider } from '../../testing/fake-oidc-provider.js';
import { validateReturnTo } from '../login-flow.js';
import type { ResolveAuthorization } from '../../resolvers/types.js';

interface TestHarness {
  app: ReturnType<typeof Fastify>;
  runtime: HttpAuthenticationRuntime;
  sessionStore: SessionStore;
  close(): Promise<void>;
}

async function createHarness(
  overrides: {
    resolveAuthorization?: ResolveAuthorization;
    fakeOpts?: Parameters<typeof startFakeOidcProvider>[0];
    fetchUserInfo?: boolean;
  } = {},
  runtimeOpts?: CreateAuthRuntimeOptions,
): Promise<TestHarness> {
  const fake = await startFakeOidcProvider(overrides.fakeOpts);
  const app = Fastify();
  const sessionStore = createMemorySessionStore();
  const runtime = createTestRuntime(
    fake.issuer,
    {
      providers: {
        test: {
          ...testProvider(fake.issuer),
          discoverable: true,
          display: { label: 'Test' },
          fetchUserInfo: overrides.fetchUserInfo,
        },
      },
      sessionStore,
      ...(overrides.resolveAuthorization && {
        resolveAuthorization: overrides.resolveAuthorization,
      }),
    },
    runtimeOpts,
  );
  await runtime.initialize();
  runtime.registerRoutes(app);
  await app.ready();
  return {
    app,
    runtime,
    sessionStore,
    close: async () => {
      await app.close();
      await runtime.close?.();
      await fake.close();
    },
  };
}

async function storedSession(harness: TestHarness, sessionCookieHeader: string) {
  const cookieValue = decodeURIComponent(sessionCookieHeader.split('=')[1] ?? '');
  const protection = await createStorageProtection(
    { activeKey: { id: 'k1', value: TEST_KEY } },
    { applicationId: 'app1', environment: 'development' },
  );
  const sessionIdHash = protection.hmac('session-id-hmac', cookieValue);
  const record = await harness.sessionStore.getByIdHash({
    applicationId: 'app1',
    sessionIdHash,
  });
  assert.isNotNull(record, 'session record missing');
  return { record, protection };
}

async function csrfForSessionCookie(harness: TestHarness, sessionCookie: string) {
  const { record, protection } = await storedSession(harness, sessionCookie);
  const principal = protection.openJson(
    'session-principal',
    1,
    record.sessionRef,
    record.principalEnvelope,
  ) as { csrfToken: string };
  return principal.csrfToken;
}

describe('§25.2 security negatives', () => {
  describe('returnTo validation', () => {
    it('rejects open redirects via control characters after decode', () => {
      expect(() => validateReturnTo('/%09/evil', '/', new URL(`${APP_ORIGIN}/app`))).toThrow(
        /invalid returnTo/,
      );
    });

    it('rejects a protocol-relative path produced by URL normalization', () => {
      expect(() => validateReturnTo('/a/..//other.example', '/', new URL(APP_ORIGIN))).toThrow(
        /invalid returnTo/,
      );
    });

    it('rejects return paths outside the application base path', () => {
      expect(() => validateReturnTo('/outside', '/', new URL(`${APP_ORIGIN}/app`))).toThrow(
        /invalid returnTo/,
      );
    });
  });

  describe('callback and login flow', () => {
    let harness: TestHarness;

    beforeAll(async () => {
      harness = await createHarness();
    });
    afterAll(async () => {
      await harness.close();
    });

    it.each([
      'code',
      'state',
      'error',
      'iss',
    ])('rejects duplicate %s before handling a provider error', async (key) => {
      const query = new URLSearchParams({ error: 'access_denied' });
      query.append(key, 'one');
      query.append(key, 'two');
      const res = await harness.app.inject(`/auth/callback/test?${query}`);
      expect(res.headers.location).toContain('code=login_failed');
    });

    it('rejects front-channel token parameters on callback', async () => {
      const res = await harness.app.inject({
        method: 'GET',
        url: '/auth/callback/test?id_token=leaked&state=x',
      });
      expect(res.statusCode).toBe(303);
      expect(res.headers.location).toContain('code=login_failed');
    });

    it('rejects reused callback codes', async () => {
      const first = await completeLogin(harness.app, '/auth/login/test?returnTo=/');
      expect(first.sessionCookie).toBeTruthy();
      const replay = await harness.app.inject({
        method: 'GET',
        url: first.callbackPath,
        headers: { cookie: first.binding },
      });
      expect(replay.statusCode).toBe(303);
      expect(replay.headers.location).toContain('code=login_failed');
    });

    it('rejects callback without browser binding cookie', async () => {
      const loginRes = await harness.app.inject({ method: 'GET', url: '/auth/login/test' });
      const providerRes = await fetch(loginRes.headers.location ?? '', { redirect: 'manual' });
      const callbackLocation = new URL(providerRes.headers.get('location') ?? '');
      const callbackRes = await harness.app.inject({
        method: 'GET',
        url: `${callbackLocation.pathname}${callbackLocation.search}`,
      });
      expect(callbackRes.statusCode).toBe(303);
      expect(callbackRes.headers.location).toContain('code=login_failed');
    });
  });

  describe('provider token validation', () => {
    it('rejects UserInfo subject mismatch', async () => {
      const harness = await createHarness({
        fakeOpts: { userinfoSubOverride: 'other-subject' },
        fetchUserInfo: true,
      });
      try {
        const result = await completeLogin(harness.app, '/auth/login/test?returnTo=/');
        expect(result.sessionCookie).toBe('');
        expect(result.callbackRes.headers.location).toContain('code=login_failed');
      } finally {
        await harness.close();
      }
    });
  });

  describe('session CSRF and logout', () => {
    it('rejects logout without CSRF on a live session', async () => {
      const harness = await createHarness();
      try {
        const { sessionCookie } = await completeLogin(harness.app, '/auth/login/test?returnTo=/');
        const logoutRes = await harness.app.inject({
          method: 'POST',
          url: '/auth/logout',
          headers: { cookie: sessionCookie, origin: APP_ORIGIN },
        });
        expect(logoutRes.statusCode).toBe(403);
      } finally {
        await harness.close();
      }
    });

    it('logout succeeds when resolveAuthorization is unavailable', async () => {
      const harness = await createHarness({
        resolveAuthorization: async () => {
          throw new Error('resolver_down');
        },
      });
      try {
        const { sessionCookie } = await completeLogin(harness.app, '/auth/login/test?returnTo=/');
        const sessionRes = await harness.app.inject({
          method: 'GET',
          url: '/auth/session',
          headers: { cookie: sessionCookie },
        });
        expect(sessionRes.statusCode).toBe(503);

        const csrfToken = await csrfForSessionCookie(harness, sessionCookie);
        const logoutRes = await harness.app.inject({
          method: 'POST',
          url: '/auth/logout',
          headers: {
            cookie: sessionCookie,
            origin: APP_ORIGIN,
            'x-csrf-token': csrfToken,
          },
        });
        expect(logoutRes.statusCode).toBe(200);
        expect(logoutRes.json().loggedOut).toBe(true);
      } finally {
        await harness.close();
      }
    });
  });

  describe('credential precedence', () => {
    it('does not fall back to session cookie when Authorization header is invalid', async () => {
      const harness = await createHarness({}, { bearer: { authenticate: async () => null } });
      try {
        const { sessionCookie } = await completeLogin(harness.app, '/auth/login/test?returnTo=/');
        const cookieName = 'plumbus_session';
        const cookieValue = decodeURIComponent(sessionCookie.split('=')[1] ?? '');
        const result = await harness.runtime.authenticator.authenticate({
          authorization: 'Bearer invalid',
          cookies: { [cookieName]: cookieValue },
          method: 'GET',
          path: '/api/test',
        });
        expect(result.status).toBe('invalid');
        if (result.status === 'invalid') {
          expect(result.code).toBe('invalid_authorization');
        }
      } finally {
        await harness.close();
      }
    });

    it('rejects tampered session records', async () => {
      const harness = await createHarness();
      try {
        const { sessionCookie } = await completeLogin(harness.app, '/auth/login/test?returnTo=/');
        const { record } = await storedSession(harness, sessionCookie);
        await harness.sessionStore.create({
          ...record,
          principalEnvelope: `${record.principalEnvelope}x`,
        });
        const sessionRes = await harness.app.inject({
          method: 'GET',
          url: '/auth/session',
          headers: { cookie: sessionCookie },
        });
        expect(sessionRes.statusCode).toBe(503);
      } finally {
        await harness.close();
      }
    });
  });
});
