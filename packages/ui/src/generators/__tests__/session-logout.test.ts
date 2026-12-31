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

async function mountSession(initial?: Promise<Response>, independent = false) {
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
  let other: any;
  function IndependentConsumer() {
    other = auth.useAuth();
    return null;
  }
  let actions: any;
  let context: any;
  function Consumer() {
    actions = auth.useAuth();
    context = scaffold.useAuthContext();
    return null;
  }
  await act(async () => {
    root.render(
      createElement(
        React.Fragment,
        null,
        createElement(scaffold.AuthProvider, null, createElement(Consumer)),
        independent ? createElement(IndependentConsumer) : null,
      ),
    );
  });
  return {
    actions,
    auth,
    fetch,
    assign,
    other: () => other,
    state: () => context,
    current: () => actions,
  };
}

describe('generated session logout', () => {
  it('rejects a failed POST and keeps CSRF for direct callers', async () => {
    const { auth, fetch } = sessionClient();
    await auth.loadSession();
    fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(auth.logout()).rejects.toThrow(/403/);
    expect(auth.getCsrfToken()).toBe('initial');
  });

  it('shares one logout POST and restores the original CSRF token for a retry', async () => {
    const { auth, fetch, assign } = sessionClient();
    await auth.loadSession();
    const pending = Promise.withResolvers<Response>();
    fetch.mockReturnValueOnce(pending.promise);
    const first = auth.logout();
    const second = auth.logout();
    expect(fetch).toHaveBeenCalledTimes(2);
    pending.resolve(new Response(null, { status: 403 }));
    await Promise.all([
      expect(first).rejects.toThrow(/403/),
      expect(second).rejects.toThrow(/403/),
    ]);
    expect(auth.getCsrfToken()).toBe('initial');

    fetch.mockResolvedValueOnce(Response.json({ loggedOut: true, providerLogoutUrl: '/done' }));
    await Promise.all([auth.logout(), auth.logout()]);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenLastCalledWith(
      '/auth/logout',
      expect.objectContaining({
        headers: { 'X-CSRF-Token': 'initial' },
      }),
    );
    expect(assign).toHaveBeenCalledTimes(1);
    expect(auth.getCsrfToken()).toBeNull();
  });

  it('retries a mounting session only after an exported logout fails', async () => {
    const initial = Promise.withResolvers<Response>();
    const post = Promise.withResolvers<Response>();
    const { auth, fetch, state } = await mountSession(initial.promise);
    fetch
      .mockReturnValueOnce(post.promise)
      .mockResolvedValueOnce(
        Response.json({ authenticated: true, user: { userId: 'bob' }, csrfToken: 'fresh' }),
      );
    const logout = auth.logout();
    await act(async () => {
      initial.resolve(Response.json({ authenticated: false }));
    });
    expect(state().isLoading).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      post.resolve(new Response(null, { status: 503 }));
      await expect(logout).rejects.toThrow(/503/);
    });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(state()).toMatchObject({
      user: { userId: 'bob' },
      isAuthenticated: true,
      isLoading: false,
    });
    expect(auth.getCsrfToken()).toBe('fresh');
  });

  it('shares the session probe across independent hooks after a failed logout', async () => {
    const { actions, other, auth, fetch, state } = await mountSession(undefined, true);
    const stale = Promise.withResolvers<Response>();
    const post = Promise.withResolvers<Response>();
    fetch
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(post.promise)
      .mockResolvedValueOnce(
        Response.json({ authenticated: true, user: { userId: 'bob' }, csrfToken: 'fresh' }),
      );
    const refresh = actions.refreshSession();
    const logout = other().logout();
    await act(async () => {
      post.resolve(new Response(null, { status: 403 }));
      await Promise.all([expect(logout).rejects.toThrow(/403/), refresh]);
    });
    await act(async () => {
      stale.resolve(
        Response.json({ authenticated: true, user: { userId: 'alice' }, csrfToken: 'stale' }),
      );
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/auth/session',
      '/auth/session',
      '/auth/logout',
      '/auth/session',
    ]);
    for (const consumer of [other(), state()]) {
      expect(consumer).toMatchObject({
        user: { userId: 'bob' },
        isAuthenticated: true,
        isLoading: false,
      });
    }
    expect(other().error).toBeInstanceOf(Error);
    expect(auth.getCsrfToken()).toBe('fresh');
  });

  it.each([
    true,
    false,
  ])('waits on an active exported logout before refreshing (confirmed = %s)', async (confirmed) => {
    const { actions, auth, fetch, state } = await mountSession();
    const post = Promise.withResolvers<Response>();
    fetch
      .mockReturnValueOnce(post.promise)
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    const logout = auth.logout();
    const refresh = actions.refreshSession();
    await act(async () => {});
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ user: { userId: 'alice' }, isAuthenticated: true });
    await act(async () => {
      post.resolve(Response.json({ loggedOut: confirmed }));
      if (confirmed) await logout;
      else await expect(logout).rejects.toThrow(/Logout failed/);
      await refresh;
    });
    expect(fetch).toHaveBeenCalledTimes(confirmed ? 2 : 3);
    expect(state()).toMatchObject({
      user: confirmed ? null : { userId: 'alice' },
      isAuthenticated: !confirmed,
      isLoading: false,
    });
    expect(auth.getCsrfToken()).toBe(confirmed ? null : 'initial');
  });

  it('keeps a confirmed logout when the provider redirect throws', async () => {
    const { actions, auth, fetch, assign, state } = await mountSession();
    const blocked = new TypeError('navigation blocked');
    assign.mockImplementationOnce(() => {
      throw blocked;
    });
    fetch.mockResolvedValueOnce(Response.json({ loggedOut: true, providerLogoutUrl: '/done' }));
    await act(async () => {
      await expect(actions.logout()).rejects.toBe(blocked);
    });
    expect(state()).toMatchObject({ user: null, isAuthenticated: false, error: blocked });
    expect(auth.getCsrfToken()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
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
