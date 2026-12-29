// @vitest-environment jsdom
import * as React from 'react';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { type AuthHelperConfig, generateAuthModule } from '../auth-generator.js';
import { generateAuthProvider } from '../nextjs-template.js';

function compile(source: string) {
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      esModuleInterop: true,
    },
  }).outputText;
  return new Function('exports', 'require', 'fetch', 'window', js);
}

const defaults = { provider: 'oidc', transport: 'session' } as const;
const defaultModule = compile(generateAuthModule(defaults));
const providerModule = compile(
  generateAuthProvider({ appName: 'App', authTransport: 'session' }).content,
);

function sessionClient(options?: Partial<AuthHelperConfig>) {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      Response.json({ authenticated: true, user: { userId: 'alice' }, csrfToken: 'initial' }),
    );
  const assign = vi.fn();
  const auth: Record<string, any> = {};
  const init = options ? compile(generateAuthModule({ ...defaults, ...options })) : defaultModule;
  init(auth, () => React, fetch, { location: { assign } });
  return { auth, assign, fetch };
}

async function mountSession(initial?: Promise<Response>) {
  const { auth, assign, fetch } = sessionClient();
  if (initial) fetch.mockReset().mockReturnValueOnce(initial);
  const scaffold: Record<string, any> = {};
  providerModule(scaffold, (name: string) => (name === 'react' ? React : auth), fetch, window);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.createElement('div'));
  onTestFinished(async () => {
    await act(() => root.unmount());
    vi.unstubAllGlobals();
  });
  let actions: any;
  let context: any;
  function Consumer() {
    actions = auth.useAuth();
    context = scaffold.useAuthContext();
    return null;
  }
  await act(async () => {
    root.render(createElement(scaffold.AuthProvider, null, createElement(Consumer)));
  });
  return { actions, auth, fetch, assign, state: () => context, current: () => actions };
}

describe('generated session logout', () => {
  it('rejects a failed POST and keeps CSRF for direct callers', async () => {
    const { auth, fetch } = sessionClient();
    await auth.loadSession();
    fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(auth.logout()).rejects.toThrow(/403/);
    expect(auth.getCsrfToken()).toBe('initial');
  });

  it('honors an explicit failure and still supports a no-content logout endpoint', async () => {
    const { auth, fetch, assign } = sessionClient();
    await auth.loadSession();
    fetch.mockResolvedValueOnce(Response.json({ loggedOut: false, providerLogoutUrl: '/done' }));
    await expect(auth.logout()).rejects.toThrow(/Logout failed/);
    expect(auth.getCsrfToken()).toBe('initial');
    expect(assign).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await auth.logout();
    expect(auth.getCsrfToken()).toBeNull();
  });

  it.each([
    '<html>fallback</html>',
    '{',
    '{}',
    'null',
    '{"loggedOut":"true"}',
  ])('rejects an unconfirmed HTTP 200 response %s', async (body) => {
    const { auth, fetch } = sessionClient();
    await auth.loadSession();
    fetch.mockResolvedValueOnce(new Response(body));
    await expect(auth.logout()).rejects.toThrow(/Logout failed/);
    expect(auth.getCsrfToken()).toBe('initial');
  });

  it('shares reconciliation and retry across both hooks despite an older refresh', async () => {
    const { actions, auth, fetch, state, current, assign } = await mountSession();
    const pending = Promise.withResolvers<Response>();
    fetch
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(
        Response.json({ authenticated: true, user: { userId: 'bob' }, csrfToken: 'fresh' }),
      );
    const refresh = actions.refreshSession();
    await act(async () => {
      await expect(actions.logout()).rejects.toThrow(/403/);
    });
    await act(async () => {
      pending.resolve(
        Response.json({ authenticated: true, user: { userId: 'alice' }, csrfToken: 'stale' }),
      );
      await refresh;
    });
    for (const consumer of [current(), state()]) {
      expect(consumer).toMatchObject({
        user: { userId: 'bob' },
        isAuthenticated: true,
        error: expect.any(Error),
      });
    }
    expect(auth.getCsrfToken()).toBe('fresh');
    expect(assign).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(Response.json({ loggedOut: true, providerLogoutUrl: '/done' }));
    await act(() => actions.logout());
    expect(fetch).toHaveBeenLastCalledWith('/auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers: { 'X-CSRF-Token': 'fresh' },
    });
    for (const consumer of [current(), state()]) {
      expect(consumer).toMatchObject({ user: null, isAuthenticated: false, error: null });
    }
    expect(auth.getCsrfToken()).toBeNull();
    expect(assign).toHaveBeenCalledWith('/done');
  });

  it('ignores late initial session data after confirmed logout', async () => {
    const pending = Promise.withResolvers<Response>();
    const { actions, auth, fetch, state, current } = await mountSession(pending.promise);
    fetch.mockResolvedValueOnce(Response.json({ loggedOut: true }));
    await act(() => actions.logout());
    await act(async () => {
      pending.resolve(
        Response.json({ authenticated: true, user: { userId: 'old' }, csrfToken: 'stale' }),
      );
    });
    expect(auth.getCsrfToken()).toBeNull();
    for (const consumer of [current(), state()]) {
      expect(consumer).toMatchObject({
        user: null,
        isAuthenticated: false,
        isLoading: false,
        error: null,
      });
    }
  });

  it('retains the last known session when the logout and the session probe fail', async () => {
    const { actions, auth, fetch, state } = await mountSession();
    const offline = new TypeError('offline');
    fetch.mockRejectedValueOnce(offline).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await act(async () => {
      await expect(actions.logout()).rejects.toBe(offline);
    });
    expect(fetch).toHaveBeenLastCalledWith('/auth/session', { credentials: 'include' });
    expect(state()).toMatchObject({
      user: { userId: 'alice' },
      isAuthenticated: true,
      error: offline,
    });
    expect(auth.getCsrfToken()).toBe('initial');
  });

  it('accepts confirmed anonymity after a lost response while surfacing the error', async () => {
    const { actions, auth, fetch, state } = await mountSession();
    const lost = new TypeError('lost response');
    fetch
      .mockRejectedValueOnce(lost)
      .mockResolvedValueOnce(Response.json({ authenticated: false }));
    await act(async () => {
      await expect(actions.logout()).rejects.toBe(lost);
    });
    expect(state()).toMatchObject({ user: null, isAuthenticated: false, error: lost });
    expect(auth.getCsrfToken()).toBeNull();
  });
});

describe('generated session URLs', () => {
  it.each([
    { baseUrl: undefined, prefix: '' },
    { baseUrl: 'https://api.example.test:8443/v1/', prefix: 'https://api.example.test:8443/v1' },
    { baseUrl: '/gateway', prefix: '/gateway' },
  ])('uses the configured base $baseUrl for all four routes', async ({ baseUrl, prefix }) => {
    const { auth, fetch, assign } = sessionClient({ baseUrl });
    await auth.loadSession();
    fetch
      .mockResolvedValueOnce(Response.json({ providers: [] }))
      .mockResolvedValueOnce(Response.json({ loggedOut: true }));
    await auth.fetchProviders();
    auth.startLogin('a/b', '/home?tab=1');
    await auth.logout();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      `${prefix}/auth/session`,
      `${prefix}/auth/providers`,
      `${prefix}/auth/logout`,
    ]);
    expect(assign).toHaveBeenCalledWith(`${prefix}/auth/login/a%2Fb?returnTo=%2Fhome%3Ftab%3D1`);
  });

  it('uses explicit endpoints as supplied even with a configured base', async () => {
    const { auth, fetch, assign } = sessionClient({
      baseUrl: 'https://api.example.test',
      sessionEndpoint: '/session',
      providersEndpoint: '/discovery',
      logoutEndpoint: 'https://gateway.example.test/end',
      loginEndpoint: '/start',
    });
    await auth.loadSession();
    fetch
      .mockResolvedValueOnce(Response.json({ providers: [] }))
      .mockResolvedValueOnce(Response.json({ loggedOut: true }));
    await auth.fetchProviders();
    auth.startLogin('test');
    await auth.logout();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      '/session',
      '/discovery',
      'https://gateway.example.test/end',
    ]);
    expect(assign).toHaveBeenCalledWith('/start/test');
  });
});
