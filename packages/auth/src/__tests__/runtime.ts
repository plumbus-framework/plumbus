import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import type { AuthRuntimeConfig, OidcProviderRegistration } from '../config/types.js';
import { createAuthRuntime, type CreateAuthRuntimeOptions } from '../runtime/create-runtime.js';
import { createMemoryLoginTransactionStore, createMemorySessionStore } from '../stores/memory.js';

export const TEST_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
export const EXTERNAL = 'http://127.0.0.1:3000';
export const APP_ORIGIN = 'http://127.0.0.1:5173';

export function testProvider(issuer: string): OidcProviderRegistration {
  return {
    type: 'oidc',
    issuer,
    clientId: 'test-client',
    clientSecret: 'test-secret',
    scopes: ['openid'],
  };
}

export function createTestRuntime(
  issuer: string,
  overrides: Partial<AuthRuntimeConfig> = {},
  options?: CreateAuthRuntimeOptions,
) {
  return createAuthRuntime(
    {
      applicationId: 'app1',
      externalBaseUrl: EXTERNAL,
      applicationBaseUrl: APP_ORIGIN,
      defaultReturnPath: '/',
      errorPath: '/login/error',
      environment: 'development',
      session: { ttl: '1h' },
      providers: { test: testProvider(issuer) },
      storageProtection: { activeKey: { id: 'k1', value: TEST_KEY } },
      resolveIdentity: async () => ({ status: 'admitted', userId: 'user-1' }),
      resolveAuthorization: async () => ({ status: 'authorized', roles: [], scopes: [] }),
      deployment: { assumeSameSite: true },
      ...overrides,
      sessionStore: overrides.sessionStore ?? createMemorySessionStore(),
      transactionStore: overrides.transactionStore ?? createMemoryLoginTransactionStore(),
    },
    options,
  );
}

export async function completeLogin(app: FastifyInstance, url = '/auth/login/test') {
  const loginRes = await app.inject({ method: 'GET', url });
  expect(loginRes.statusCode).toBe(302);
  const binding = String(loginRes.headers['set-cookie'] ?? '').split(';')[0] ?? '';
  expect(binding).toBeTruthy();
  const location = loginRes.headers.location ?? '';
  expect(location).toContain('/authorize');

  const providerRes = await fetch(location, { redirect: 'manual' });
  expect(providerRes.status).toBe(302);
  const callbackLocation = new URL(providerRes.headers.get('location') ?? '');

  const callbackPath = `${callbackLocation.pathname}${callbackLocation.search}`;
  const callbackRes = await app.inject({
    method: 'GET',
    url: callbackPath,
    headers: { cookie: binding },
  });
  expect(callbackRes.statusCode).toBe(303);
  const sessionCookie = String(callbackRes.headers['set-cookie'] ?? '').split(';')[0] ?? '';
  return { binding, callbackPath, callbackRes, sessionCookie };
}
