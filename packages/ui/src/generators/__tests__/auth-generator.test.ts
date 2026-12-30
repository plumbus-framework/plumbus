import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthHelperConfig } from '../auth-generator.js';
import {
  __resetTransportWarningForTests,
  generateAuthFunctions,
  generateAuthModule,
  generateAuthTypes,
  generateRouteGuard,
  generateTenantContext,
  generateTokenUtils,
  generateUseAuthHook,
  generateUseCurrentUserHook,
} from '../auth-generator.js';

// ── generateAuthTypes ──

describe('generateAuthTypes', () => {
  it('generates AuthUser interface', () => {
    const code = generateAuthTypes();
    expect(code).toContain('export interface AuthUser');
    expect(code).toContain('userId: string');
    expect(code).toContain('roles: string[]');
    expect(code).toContain('scopes: string[]');
    expect(code).toContain('tenantId?: string');
    expect(code).toContain('provider: string');
  });

  it('generates AuthState interface', () => {
    const code = generateAuthTypes();
    expect(code).toContain('export interface AuthState');
    expect(code).toContain('user: AuthUser | null');
    expect(code).toContain('isAuthenticated: boolean');
    expect(code).toContain('isLoading: boolean');
    expect(code).toContain('error: Error | null');
  });

  it('generates LoginCredentials interface', () => {
    const code = generateAuthTypes();
    expect(code).toContain('export interface LoginCredentials');
    expect(code).toContain('email?: string');
    expect(code).toContain('password?: string');
  });

  it('generates AuthActions interface', () => {
    const code = generateAuthTypes();
    expect(code).toContain('export interface AuthActions');
    expect(code).toContain('login(credentials: LoginCredentials): Promise<void>');
    expect(code).toContain('logout(): Promise<void>');
    expect(code).toContain('refreshSession(): Promise<void>');
    expect(code).toContain('getToken(): string | null');
  });
});

// ── generateTokenUtils ──

describe('generateTokenUtils', () => {
  it('generates token storage functions', () => {
    const code = generateTokenUtils();
    expect(code).toContain('export function getStoredToken');
    expect(code).toContain('export function setStoredToken');
    expect(code).toContain('export function clearStoredToken');
    expect(code).toContain('localStorage');
  });

  it('uses default token key', () => {
    const code = generateTokenUtils();
    expect(code).toContain('TOKEN_KEY = "plumbus_auth_token"');
  });

  it('uses custom token key from config', () => {
    const code = generateTokenUtils({ provider: 'jwt', tokenKey: 'my_app_token' });
    expect(code).toContain('TOKEN_KEY = "my_app_token"');
  });

  it('generates JWT parsing utility', () => {
    const code = generateTokenUtils();
    expect(code).toContain('export function parseJwtPayload');
    expect(code).toContain('atob');
  });

  it('generates token expiration check', () => {
    const code = generateTokenUtils();
    expect(code).toContain('export function isTokenExpired');
    expect(code).toContain('payload.exp');
    expect(code).toContain('Date.now()');
  });
});

// ── generateAuthFunctions ──

describe('generateAuthFunctions (bearer transport)', () => {
  beforeEach(() => {
    __resetTransportWarningForTests();
  });

  it('generates login function', () => {
    const code = generateAuthFunctions({ provider: 'jwt', transport: 'bearer' });
    expect(code).toContain('export async function login');
    expect(code).toContain('LoginCredentials');
    expect(code).toContain('Promise<AuthUser>');
    expect(code).toContain('/api/auth/login');
  });

  it('generates logout function', () => {
    const code = generateAuthFunctions({ provider: 'jwt', transport: 'bearer' });
    expect(code).toContain('export async function logout');
    expect(code).toContain('/api/auth/logout');
    expect(code).toContain('clearStoredToken');
  });

  it('generates refresh function', () => {
    const code = generateAuthFunctions({ provider: 'jwt', transport: 'bearer' });
    expect(code).toContain('export async function refreshSession');
    expect(code).toContain('/api/auth/refresh');
    expect(code).toContain('AuthUser | null');
  });

  it('generates getAuthHeaders function', () => {
    const code = generateAuthFunctions({ provider: 'jwt', transport: 'bearer' });
    expect(code).toContain('export function getAuthHeaders');
    expect(code).toContain('Authorization');
    expect(code).toContain('Bearer');
  });

  it('uses custom endpoints from config', () => {
    const config: AuthHelperConfig = {
      provider: 'jwt',
      transport: 'bearer',
      loginEndpoint: '/auth/signin',
      logoutEndpoint: '/auth/signout',
      refreshEndpoint: '/auth/renew',
    };
    const code = generateAuthFunctions(config);
    expect(code).toContain('/auth/signin');
    expect(code).toContain('/auth/signout');
    expect(code).toContain('/auth/renew');
  });
});

// ── generateUseAuthHook ──

describe('generateUseAuthHook', () => {
  it('generates useAuth hook', () => {
    const code = generateUseAuthHook();
    expect(code).toContain('export function useAuth(): AuthState & AuthActions');
    expect(code).toContain('useState');
    expect(code).toContain('useEffect');
  });

  it('initializes with loading state', () => {
    const code = generateUseAuthHook();
    expect(code).toContain('isLoading: true');
  });

  it('checks token on mount', () => {
    const code = generateUseAuthHook();
    expect(code).toContain('getStoredToken');
    expect(code).toContain('isTokenExpired');
    expect(code).toContain('refreshSession');
  });

  it('returns auth actions', () => {
    const code = generateUseAuthHook();
    expect(code).toContain('login:');
    expect(code).toContain('logout:');
    expect(code).toContain('refreshSession:');
    expect(code).toContain('getToken: getStoredToken');
  });
});

// ── generateUseCurrentUserHook ──

describe('generateUseCurrentUserHook', () => {
  it('generates useCurrentUser hook', () => {
    const code = generateUseCurrentUserHook();
    expect(code).toContain('export function useCurrentUser');
    expect(code).toContain('useAuth');
    expect(code).toContain('user, isAuthenticated, isLoading');
  });
});

// ── generateRouteGuard ──

describe('generateRouteGuard', () => {
  it('generates RouteGuard component', () => {
    const code = generateRouteGuard();
    expect(code).toContain('export function RouteGuard');
    expect(code).toContain('RouteGuardProps');
    expect(code).toContain('children');
  });

  it('supports role-based access', () => {
    const code = generateRouteGuard();
    expect(code).toContain('roles?: string[]');
    expect(code).toContain('user.roles.includes(r)');
  });

  it('supports scope-based access', () => {
    const code = generateRouteGuard();
    expect(code).toContain('scopes?: string[]');
    expect(code).toContain('user.scopes.includes(s)');
  });

  it('supports redirect', () => {
    const code = generateRouteGuard();
    expect(code).toContain('redirectTo?: string');
    expect(code).toContain('window.location.href = redirectTo');
  });

  it('supports fallback', () => {
    const code = generateRouteGuard();
    expect(code).toContain('fallback?: React.ReactNode');
    expect(code).toContain('fallback ?? null');
  });
});

// ── generateTenantContext ──

describe('generateTenantContext', () => {
  it('generates useTenant hook', () => {
    const code = generateTenantContext();
    expect(code).toContain('export function useTenant');
    expect(code).toContain('TenantContextValue');
    expect(code).toContain('tenantId');
    expect(code).toContain('setTenantId');
  });

  it('integrates with useAuth for initial tenant', () => {
    const code = generateTenantContext();
    expect(code).toContain('useAuth');
    expect(code).toContain('user?.tenantId');
  });
});

// ── generateAuthModule ──

describe('generateAuthModule', () => {
  it('generates a complete auth module', () => {
    const code = generateAuthModule();
    expect(code).toContain('Auto-generated by @plumbus/ui');
    expect(code).toContain('import React');
    expect(code).toContain('interface AuthUser');
    expect(code).toContain('function getStoredToken');
    expect(code).toContain('function login');
    expect(code).toContain('function useAuth');
    expect(code).toContain('function useCurrentUser');
    expect(code).toContain('function RouteGuard');
  });

  it('excludes tenant context by default', () => {
    const code = generateAuthModule();
    expect(code).not.toContain('function useTenant');
  });

  it('includes tenant context when multiTenant is true', () => {
    const code = generateAuthModule({ provider: 'jwt', multiTenant: true });
    expect(code).toContain('function useTenant');
    expect(code).toContain('TenantContextValue');
  });

  it('respects custom config', () => {
    const config: AuthHelperConfig = {
      provider: 'jwt',
      transport: 'bearer',
      tokenKey: 'custom_token',
      loginEndpoint: '/custom/login',
      logoutEndpoint: '/custom/logout',
      refreshEndpoint: '/custom/refresh',
    };
    const code = generateAuthModule(config);
    expect(code).toContain('TOKEN_KEY = "custom_token"');
    expect(code).toContain('/custom/login');
    expect(code).toContain('/custom/logout');
    expect(code).toContain('/custom/refresh');
  });

  it('generates session transport without localStorage', () => {
    const code = generateAuthModule({ provider: 'oidc', transport: 'session' });
    expect(code).toContain('loadSession');
    expect(code).toContain('fetchProviders');
    expect(code).toContain('AUTH_ERROR_MESSAGES');
    expect(code).toContain('window.location.assign');
    expect(code).toContain('credentials: "include"');
    expect(code).toContain('csrfHeaders');
    expect(code).not.toContain('localStorage');
  });

  it('defaults to the session transport without a warning', () => {
    __resetTransportWarningForTests();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const code = generateAuthFunctions({ provider: 'jwt' });
    expect(code).not.toContain('localStorage');
    expect(code).not.toContain('clearStoredToken');
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('warns once when the bearer transport is chosen', () => {
    __resetTransportWarningForTests();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    generateAuthModule({ provider: 'jwt', transport: 'bearer' });
    generateAuthModule({ provider: 'jwt', transport: 'bearer' });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain('localStorage');
    warnSpy.mockRestore();
  });
});

// ── Runtime regression tests for bearer & session auth coalescing and race guards ──

function makeFutureJwt(sub: string): string {
  const payload = btoa(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }));
  return `hdr.${payload}.sig`;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function loadAuthModule(transport: 'bearer' | 'session', fetchImpl: typeof fetch) {
  const code = generateAuthModule({
    provider: transport === 'session' ? 'oidc' : 'jwt',
    transport,
  });
  const js = ts.transpileModule(code, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };

  let hookState: Record<string, unknown> | undefined;
  let stateInitialized = false;
  const refs: Array<{ current: unknown }> = [];
  let refIndex = 0;
  const pendingEffects: Array<() => undefined | (() => void)> = [];
  const effectCleanups: Array<() => void> = [];
  const fakeReact = {
    createContext: () => ({ Provider: () => null }),
    useCallback: <T>(fn: T) => fn,
    useContext: () => null,
    useEffect: (fn: () => undefined | (() => void)) => {
      pendingEffects.push(fn);
    },
    useMemo: <T>(fn: () => T) => fn(),
    useRef: <T>(initial: T) => {
      const idx = refIndex++;
      if (!refs[idx]) {
        refs[idx] = { current: initial };
      }
      return refs[idx] as { current: T };
    },
    useState: <T>(initial: T) => {
      if (!stateInitialized) {
        hookState = initial as Record<string, unknown>;
        stateInitialized = true;
      }
      const setter = (next: unknown) => {
        hookState = (
          typeof next === 'function' ? (next as (prev: unknown) => unknown)(hookState) : next
        ) as Record<string, unknown>;
      };
      return [hookState, setter];
    },
    createElement: () => null,
  };

  const exports: Record<string, (...args: unknown[]) => unknown> = {};
  const req = (id: string) => (id === 'react' ? { default: fakeReact, ...fakeReact } : {});
  new Function('exports', 'require', 'fetch', 'window', 'localStorage', js)(
    exports,
    req,
    fetchImpl,
    { location: { assign: () => {}, href: '' } },
    storage,
  );

  return {
    mod: exports,
    store,
    mountUseAuth: () => {
      refIndex = 0;
      const actions = exports.useAuth?.() as {
        login(creds: Record<string, unknown>): Promise<void>;
        logout(): Promise<void>;
        refreshSession(): Promise<void>;
        getToken(): string | null;
      };
      const effects = pendingEffects.splice(0);
      for (const effect of effects) {
        const cleanup = effect();
        if (typeof cleanup === 'function') {
          effectCleanups.push(cleanup);
        }
      }
      return actions;
    },
    unmountUseAuth: () => {
      const cleanups = effectCleanups.splice(0);
      for (const cleanup of cleanups) cleanup();
    },
    getHookState: () => hookState,
  };
}

describe('bearer refreshSession runtime coalescing and generation guards', () => {
  it('coalesces 20 concurrent bearer refreshSession() calls into one fetch', async () => {
    let fetchCalls = 0;
    const { mod } = loadAuthModule('bearer', (async () => {
      fetchCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(
        JSON.stringify({
          token: 'new-tok',
          user: { userId: 'u1', roles: ['admin'], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      );
    }) as typeof fetch);

    mod.setStoredToken?.('initial-tok');
    const results = await Promise.all(
      Array.from(
        { length: 20 },
        () => mod.refreshSession?.() as Promise<{ userId: string } | null>,
      ),
    );

    expect(fetchCalls).toBe(1);
    expect(results).toHaveLength(20);
    for (const user of results) {
      expect(user?.userId).toBe('u1');
    }
    expect(mod.getStoredToken?.()).toBe('new-tok');
  });

  it('does not cache rejected promises on dropped network and retries cleanly on next call', async () => {
    let fetchCalls = 0;
    const { mod } = loadAuthModule('bearer', (async () => {
      fetchCalls++;
      await new Promise((r) => setTimeout(r, 5));
      if (fetchCalls === 1) {
        throw new TypeError('Failed to fetch');
      }
      return new Response(
        JSON.stringify({
          token: 'recovered-tok',
          user: { userId: 'u-recovered', roles: [], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      );
    }) as typeof fetch);

    mod.setStoredToken?.('initial-tok');

    // Concurrent calls during network drop both observe the error
    const firstWave = await Promise.allSettled([
      mod.refreshSession?.() as Promise<unknown>,
      mod.refreshSession?.() as Promise<unknown>,
    ]);
    expect(fetchCalls).toBe(1);
    expect(firstWave[0]?.status).toBe('rejected');
    expect(firstWave[1]?.status).toBe('rejected');

    // Next call starts a fresh network request and succeeds
    const recovered = (await mod.refreshSession?.()) as { userId: string } | null;
    expect(fetchCalls).toBe(2);
    expect(recovered?.userId).toBe('u-recovered');
    expect(mod.getStoredToken?.()).toBe('recovered-tok');
  });

  it('returns null without fetching when no token is stored', async () => {
    let fetchCalls = 0;
    const { mod } = loadAuthModule('bearer', (async () => {
      fetchCalls++;
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    const user = await mod.refreshSession?.();
    expect(user).toBeNull();
    expect(fetchCalls).toBe(0);
  });

  it('discards late Refresh A after logout() so token and React auth state stay cleared', async () => {
    const refreshDeferred = createDeferred<Response>();
    const { mod, mountUseAuth, getHookState } = loadAuthModule('bearer', (async (
      url: string | URL | Request,
    ) => {
      const target = String(url);
      if (target.endsWith('/api/auth/refresh')) {
        return refreshDeferred.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    mod.setStoredToken?.(makeFutureJwt('user-a'));
    const auth = mountUseAuth();
    // Mount effect starts Refresh A; also invoke refreshSession directly
    const directRefresh = mod.refreshSession?.() as Promise<{ userId: string } | null>;

    await auth.logout();
    expect(mod.getStoredToken?.()).toBeNull();
    expect(getHookState()?.isAuthenticated).toBe(false);
    expect(getHookState()?.user).toBeNull();

    // Now late Refresh A resolves with user A's rotated token
    refreshDeferred.resolve(
      new Response(
        JSON.stringify({
          token: makeFutureJwt('user-a-rotated'),
          user: { userId: 'user-a', roles: [], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );

    const staleResult = await directRefresh;
    await new Promise((r) => setTimeout(r, 0));

    expect(staleResult).toBeNull();
    expect(mod.getStoredToken?.()).toBeNull();
    expect(getHookState()?.isAuthenticated).toBe(false);
    expect(getHookState()?.user).toBeNull();
  });

  it('does not share Refresh A with User B after login(), and late Refresh A cannot overwrite B', async () => {
    const refreshADeferred = createDeferred<Response>();
    const refreshBDeferred = createDeferred<Response>();
    const refreshHeaders: string[] = [];

    const tokA = makeFutureJwt('user-a');
    const tokB = makeFutureJwt('user-b');
    const tokBRotated = makeFutureJwt('user-b-rotated');

    const { mod, mountUseAuth, getHookState } = loadAuthModule('bearer', (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const target = String(url);
      if (target.endsWith('/api/auth/login')) {
        return new Response(
          JSON.stringify({
            token: tokB,
            user: { userId: 'user-b', roles: ['member'], scopes: [], provider: 'jwt' },
          }),
          { status: 200 },
        );
      }
      if (target.endsWith('/api/auth/refresh')) {
        const authHeader = String((init?.headers as Record<string, string>)?.Authorization ?? '');
        refreshHeaders.push(authHeader);
        if (authHeader === `Bearer ${tokA}`) {
          return refreshADeferred.promise;
        }
        return refreshBDeferred.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    mod.setStoredToken?.(tokA);
    const auth = mountUseAuth();
    const refreshAPromise = mod.refreshSession?.() as Promise<{ userId: string } | null>;

    // User B logs in while Refresh A is still in flight
    await auth.login({ email: 'b@example.com', password: 'secret' });
    expect(mod.getStoredToken?.()).toBe(tokB);
    expect((getHookState()?.user as { userId: string } | null)?.userId).toBe('user-b');

    // Refresh B MUST NOT reuse Refresh A
    const refreshBPromise = mod.refreshSession?.() as Promise<{ userId: string } | null>;
    expect(refreshHeaders).toEqual([`Bearer ${tokA}`, `Bearer ${tokB}`]);

    refreshBDeferred.resolve(
      new Response(
        JSON.stringify({
          token: tokBRotated,
          user: { userId: 'user-b', roles: ['member'], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    const userB = await refreshBPromise;
    expect(userB?.userId).toBe('user-b');
    expect(mod.getStoredToken?.()).toBe(tokBRotated);

    // Late Refresh A resolves with user A's token — must be discarded
    refreshADeferred.resolve(
      new Response(
        JSON.stringify({
          token: makeFutureJwt('user-a-stale'),
          user: { userId: 'user-a', roles: [], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    const staleA = await refreshAPromise;
    await new Promise((r) => setTimeout(r, 0));

    expect(staleA).toBeNull();
    expect(mod.getStoredToken?.()).toBe(tokBRotated);
    expect((getHookState()?.user as { userId: string } | null)?.userId).toBe('user-b');
    expect(getHookState()?.isAuthenticated).toBe(true);
  });

  it('prevents a late failing Refresh A (401) from clearing User B token after setStoredToken', async () => {
    const refreshADeferred = createDeferred<Response>();
    const tokA = makeFutureJwt('user-a');
    const tokB = makeFutureJwt('user-b');

    const { mod } = loadAuthModule(
      'bearer',
      (async () => refreshADeferred.promise) as typeof fetch,
    );

    mod.setStoredToken?.(tokA);
    const refreshAPromise = mod.refreshSession?.() as Promise<{ userId: string } | null>;

    // Token switched directly while Refresh A is in flight
    mod.setStoredToken?.(tokB);

    // Refresh A fails with 401 — must NOT call clearStoredToken() on tokB
    refreshADeferred.resolve(new Response('{}', { status: 401 }));
    expect(await refreshAPromise).toBeNull();
    expect(mod.getStoredToken?.()).toBe(tokB);
  });

  it('keeps pending login(B) alive when an overlapping refresh of token A completes first', async () => {
    const refreshADeferred = createDeferred<Response>();
    const loginBDeferred = createDeferred<Response>();
    const tokA = makeFutureJwt('user-a');
    const tokARotated = makeFutureJwt('user-a-rotated');
    const tokB = makeFutureJwt('user-b');
    let refreshFetches = 0;

    const { mod, mountUseAuth, getHookState } = loadAuthModule('bearer', (async (
      url: string | URL | Request,
    ) => {
      const target = String(url);
      if (target.endsWith('/api/auth/refresh')) {
        refreshFetches += 1;
        return refreshADeferred.promise;
      }
      if (target.endsWith('/api/auth/login')) {
        return loginBDeferred.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    mod.setStoredToken?.(tokA);
    const auth = mountUseAuth();
    // Mount started Refresh A for tokA
    expect(refreshFetches).toBe(1);

    // Start login('B') while token A is still stored and Refresh A is in flight
    const loginPromise = auth.login({ email: 'b@example.com', password: 'secret' });

    // A refresh triggered during pending login is also suppressed (does not invalidate login B)
    const midLoginRefresh = await (mod.refreshSession?.() as Promise<{ userId: string } | null>);
    expect(midLoginRefresh).toBeNull();
    expect(refreshFetches).toBe(1);

    // Refresh A completes BEFORE login('B') completes
    refreshADeferred.resolve(
      new Response(
        JSON.stringify({
          token: tokARotated,
          user: { userId: 'user-a', roles: [], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    await new Promise((r) => setTimeout(r, 0));

    // Now login('B') resolves — must commit tokB and update React state to user-b
    loginBDeferred.resolve(
      new Response(
        JSON.stringify({
          token: tokB,
          user: { userId: 'user-b', roles: ['member'], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    await loginPromise;

    expect(mod.getStoredToken?.()).toBe(tokB);
    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(true);
    expect((getHookState()?.user as { userId: string } | null)?.userId).toBe('user-b');
  });

  it('settles bearer mount isLoading to false and authenticates Tab 1 user after two-tab token rotation', async () => {
    const firstRefresh = createDeferred<Response>();
    const secondRefresh = createDeferred<Response>();
    const tok1 = makeFutureJwt('tab1-initial');
    const tok2 = makeFutureJwt('tab1-rotated');
    const tok3 = makeFutureJwt('tab2-synced');
    const seenHeaders: string[] = [];

    const { mod, store, mountUseAuth, getHookState } = loadAuthModule('bearer', (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      if (String(url).endsWith('/api/auth/refresh')) {
        const authHeader = String((init?.headers as Record<string, string>)?.Authorization ?? '');
        seenHeaders.push(authHeader);
        return authHeader === `Bearer ${tok1}` ? firstRefresh.promise : secondRefresh.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    mod.setStoredToken?.(tok1);
    mountUseAuth();
    expect(getHookState()?.isLoading).toBe(true);
    expect(seenHeaders).toEqual([`Bearer ${tok1}`]);

    // Simulate Tab 1 rotating localStorage while Tab 2's mount refresh of tok1 is in flight
    store.set('plumbus_auth_token', tok2);

    // Tab 2's refresh with already-consumed tok1 returns 401 -> stale because storage now holds tok2
    firstRefresh.resolve(new Response('{}', { status: 401 }));
    await new Promise((r) => setTimeout(r, 0));

    // Tab 2 automatically retries with Tab 1's rotated token tok2
    expect(seenHeaders).toEqual([`Bearer ${tok1}`, `Bearer ${tok2}`]);
    secondRefresh.resolve(
      new Response(
        JSON.stringify({
          token: tok3,
          user: { userId: 'tab1-user', roles: ['member'], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(true);
    expect((getHookState()?.user as { userId: string } | null)?.userId).toBe('tab1-user');
    expect(mod.getStoredToken?.()).toBe(tok3);
  });

  it('settles bearer mount isLoading to false when exported logout() runs during mount refresh', async () => {
    const mountRefresh = createDeferred<Response>();
    const tokA = makeFutureJwt('user-a');

    const { mod, mountUseAuth, getHookState } = loadAuthModule('bearer', (async (
      url: string | URL | Request,
    ) => {
      if (String(url).endsWith('/api/auth/refresh')) {
        return mountRefresh.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    mod.setStoredToken?.(tokA);
    mountUseAuth();
    expect(getHookState()?.isLoading).toBe(true);

    // Call exported logout() outside the hook while mount refresh is in flight
    await mod.logout?.();

    // Delayed mount refresh finishes after logout — must settle isLoading: false and stay logged out
    mountRefresh.resolve(
      new Response(
        JSON.stringify({
          token: makeFutureJwt('user-a-stale'),
          user: { userId: 'user-a', roles: [], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(mod.getStoredToken?.()).toBeNull();
    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(false);
    expect(getHookState()?.user).toBeNull();
  });

  it('settles handleLogin isLoading to false when exported logout() supersedes an in-flight login', async () => {
    const loginDeferred = createDeferred<Response>();

    const { mod, mountUseAuth, getHookState } = loadAuthModule('bearer', (async (
      url: string | URL | Request,
    ) => {
      if (String(url).endsWith('/api/auth/login')) {
        return loginDeferred.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    const auth = mountUseAuth();
    await new Promise((r) => setTimeout(r, 0));
    expect(getHookState()?.isLoading).toBe(false);

    const loginPromise = auth.login({ email: 'b@example.com', password: 'secret' });
    expect(getHookState()?.isLoading).toBe(true);

    // Exported logout() runs while handleLogin is still in flight
    await mod.logout?.();

    loginDeferred.resolve(
      new Response(
        JSON.stringify({
          token: makeFutureJwt('user-b'),
          user: { userId: 'user-b', roles: [], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    await loginPromise;

    expect(mod.getStoredToken?.()).toBeNull();
    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(false);
    expect(getHookState()?.user).toBeNull();
  });

  it('settles isLoading to false and sets error when refreshSession() rejects during bearer mount', async () => {
    const refreshDeferred = createDeferred<Response>();
    const tokA = makeFutureJwt('user-a');

    const { mod, mountUseAuth, getHookState } = loadAuthModule('bearer', (async (
      url: string | URL | Request,
    ) => {
      if (String(url).endsWith('/api/auth/refresh')) {
        return refreshDeferred.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    mod.setStoredToken?.(tokA);
    const auth = mountUseAuth();
    expect(getHookState()?.isLoading).toBe(true);

    // Call refreshSession() while mount sync is still pending (coalesces onto the in-flight refresh)
    const refreshPromise = auth.refreshSession();

    const networkError = new TypeError('Bearer refresh network failure');
    refreshDeferred.reject(networkError);

    await expect(refreshPromise).rejects.toThrow('Bearer refresh network failure');
    await new Promise((r) => setTimeout(r, 0));

    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(false);
    expect(getHookState()?.error).toBeInstanceOf(Error);
    expect((getHookState()?.error as Error | null)?.message).toBe('Bearer refresh network failure');
  });

  it('allows refresh and mount auth for user B when an earlier login(A) hangs after login(B) completes', async () => {
    const loginADeferred = createDeferred<Response>();
    const loginBDeferred = createDeferred<Response>();
    const tokA = makeFutureJwt('user-a');
    const tokB = makeFutureJwt('user-b');
    const tokBRotated = makeFutureJwt('user-b-rotated');
    const refreshHeaders: string[] = [];

    const { mod, mountUseAuth, getHookState } = loadAuthModule('bearer', (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const target = String(url);
      if (target.endsWith('/api/auth/login')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { email?: string };
        return body.email === 'a@example.com' ? loginADeferred.promise : loginBDeferred.promise;
      }
      if (target.endsWith('/api/auth/refresh')) {
        const authHeader = String((init?.headers as Record<string, string>)?.Authorization ?? '');
        refreshHeaders.push(authHeader);
        return new Response(
          JSON.stringify({
            token: tokBRotated,
            user: { userId: 'user-b', roles: ['member'], scopes: [], provider: 'jwt' },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    // Start login(A) which hangs indefinitely
    const loginAPromise = mod.login?.({ email: 'a@example.com', password: 'secret' }) as Promise<{
      userId: string;
    }>;

    // Start & complete login(B) while login(A) is still pending
    const loginBPromise = mod.login?.({ email: 'b@example.com', password: 'secret' }) as Promise<{
      userId: string;
    }>;
    loginBDeferred.resolve(
      new Response(
        JSON.stringify({
          token: tokB,
          user: { userId: 'user-b', roles: ['member'], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    expect((await loginBPromise).userId).toBe('user-b');
    expect(mod.getStoredToken?.()).toBe(tokB);

    // Direct refreshSession() must NOT be blocked by the superseded hanging login(A)
    const refreshedUser = (await mod.refreshSession?.()) as { userId: string } | null;
    expect(refreshedUser?.userId).toBe('user-b');
    expect(mod.getStoredToken?.()).toBe(tokBRotated);

    // Mounting useAuth() while login(A) is STILL hanging must authenticate user B cleanly
    mountUseAuth();
    await new Promise((r) => setTimeout(r, 0));

    expect(refreshHeaders).toEqual([`Bearer ${tokB}`, `Bearer ${tokBRotated}`]);
    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(true);
    expect((getHookState()?.user as { userId: string } | null)?.userId).toBe('user-b');

    // Late resolution of hanging login(A) must not overwrite user B's token
    loginADeferred.resolve(
      new Response(
        JSON.stringify({
          token: tokA,
          user: { userId: 'user-a', roles: [], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    await loginAPromise;
    expect(mod.getStoredToken?.()).toBe(tokBRotated);
  });

  it('allows mount auth for token C when an earlier login(A) hangs across logout() + setStoredToken(C)', async () => {
    const loginADeferred = createDeferred<Response>();
    const tokA = makeFutureJwt('user-a');
    const tokC = makeFutureJwt('user-c');
    const tokCRotated = makeFutureJwt('user-c-rotated');
    const refreshHeaders: string[] = [];

    const { mod, mountUseAuth, getHookState } = loadAuthModule('bearer', (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const target = String(url);
      if (target.endsWith('/api/auth/login')) {
        return loginADeferred.promise;
      }
      if (target.endsWith('/api/auth/refresh')) {
        const authHeader = String((init?.headers as Record<string, string>)?.Authorization ?? '');
        refreshHeaders.push(authHeader);
        return new Response(
          JSON.stringify({
            token: tokCRotated,
            user: { userId: 'user-c', roles: ['admin'], scopes: [], provider: 'jwt' },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    // Start login(A) which hangs
    const loginAPromise = mod.login?.({ email: 'a@example.com', password: 'secret' }) as Promise<{
      userId: string;
    }>;

    // Logout and inject a fresh valid token C while login(A) is still hanging
    await mod.logout?.();
    mod.setStoredToken?.(tokC);

    // Mount useAuth() — must NOT be suppressed by superseded hanging login(A)
    mountUseAuth();
    await new Promise((r) => setTimeout(r, 0));

    expect(refreshHeaders).toEqual([`Bearer ${tokC}`]);
    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(true);
    expect((getHookState()?.user as { userId: string } | null)?.userId).toBe('user-c');
    expect(mod.getStoredToken?.()).toBe(tokCRotated);

    // Late resolution of hanging login(A) must not overwrite token C
    loginADeferred.resolve(
      new Response(
        JSON.stringify({
          token: tokA,
          user: { userId: 'user-a', roles: [], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    await loginAPromise;
    expect(mod.getStoredToken?.()).toBe(tokCRotated);
  });

  it('settles bearer mount immediately when exported login(B) supersedes a hanging login(A) while A is still pending', async () => {
    const loginADeferred = createDeferred<Response>();
    const loginBDeferred = createDeferred<Response>();
    const tokA = makeFutureJwt('user-a');
    const tokB = makeFutureJwt('user-b');

    const { mod, mountUseAuth, getHookState } = loadAuthModule('bearer', (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const target = String(url);
      if (target.endsWith('/api/auth/login')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { email?: string };
        return body.email === 'a@example.com' ? loginADeferred.promise : loginBDeferred.promise;
      }
      if (target.endsWith('/api/auth/refresh')) {
        return new Response(
          JSON.stringify({
            token: tokB,
            user: { userId: 'user-b', roles: ['member'], scopes: [], provider: 'jwt' },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    // 1) Start login(A) which hangs indefinitely
    const loginAPromise = mod.login?.({ email: 'a@example.com', password: 'secret' }) as Promise<{
      userId: string;
    }>;

    // 2) Mount useAuth() while login(A) is in flight — syncBearerAuth now awaits inFlightLogin A
    mountUseAuth();
    expect(getHookState()?.isLoading).toBe(true);

    // 3) Complete exported login(B) while login(A) is STILL pending
    const loginBPromise = mod.login?.({ email: 'b@example.com', password: 'secret' }) as Promise<{
      userId: string;
    }>;
    loginBDeferred.resolve(
      new Response(
        JSON.stringify({
          token: tokB,
          user: { userId: 'user-b', roles: ['member'], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    expect((await loginBPromise).userId).toBe('user-b');
    await new Promise((r) => setTimeout(r, 0));

    // 4) useAuth() must have settled immediately with user B without waiting for login(A)
    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(true);
    expect((getHookState()?.user as { userId: string } | null)?.userId).toBe('user-b');
    expect(mod.getStoredToken?.()).toBe(tokB);

    // 5) Late resolution of hanging login(A) must not overwrite user B
    loginADeferred.resolve(
      new Response(
        JSON.stringify({
          token: tokA,
          user: { userId: 'user-a', roles: [], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    await loginAPromise;
    await new Promise((r) => setTimeout(r, 0));
    expect(mod.getStoredToken?.()).toBe(tokB);
    expect((getHookState()?.user as { userId: string } | null)?.userId).toBe('user-b');
  });

  it('settles bearer mount immediately when exported logout() supersedes a hanging login(A) while A is still pending', async () => {
    const loginADeferred = createDeferred<Response>();
    const tokA = makeFutureJwt('user-a');

    const { mod, mountUseAuth, getHookState } = loadAuthModule('bearer', (async (
      url: string | URL | Request,
    ) => {
      if (String(url).endsWith('/api/auth/login')) {
        return loginADeferred.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    const loginAPromise = mod.login?.({ email: 'a@example.com', password: 'secret' }) as Promise<{
      userId: string;
    }>;

    mountUseAuth();
    expect(getHookState()?.isLoading).toBe(true);

    // Exported logout() supersedes hanging login(A)
    await mod.logout?.();
    await new Promise((r) => setTimeout(r, 0));

    // Must settle immediately without waiting for login(A)
    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(false);
    expect(getHookState()?.user).toBeNull();
    expect(mod.getStoredToken?.()).toBeNull();

    loginADeferred.resolve(
      new Response(
        JSON.stringify({
          token: tokA,
          user: { userId: 'user-a', roles: [], scopes: [], provider: 'jwt' },
        }),
        { status: 200 },
      ),
    );
    await loginAPromise;
    expect(mod.getStoredToken?.()).toBeNull();
  });
});

describe('session transport loadSession/logout generation guards', () => {
  it('discards late session load after logout() so CSRF and React auth state stay cleared', async () => {
    const sessionDeferred = createDeferred<Response>();
    const logoutHeaders: Record<string, string>[] = [];

    const { mod, mountUseAuth, getHookState } = loadAuthModule('session', (async (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      const target = String(url);
      if (target.endsWith('/auth/session')) {
        return sessionDeferred.promise;
      }
      if (target.endsWith('/auth/logout')) {
        logoutHeaders.push((init?.headers as Record<string, string>) ?? {});
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    // Seed an existing CSRF token so we also verify logout sends it and clears it
    mod.setCsrfToken?.('csrf-before-logout');
    const auth = mountUseAuth();
    // Mount effect initiated loadSession(); also grab the coalesced promise
    const pendingLoad = mod.loadSession?.() as Promise<{ userId: string } | null>;

    await auth.logout();
    expect(logoutHeaders[0]?.['X-CSRF-Token']).toBe('csrf-before-logout');
    expect(mod.getCsrfToken?.()).toBeNull();
    expect(getHookState()?.isAuthenticated).toBe(false);
    expect(getHookState()?.user).toBeNull();

    // Delayed /auth/session response arrives after logout completed
    sessionDeferred.resolve(
      new Response(
        JSON.stringify({
          authenticated: true,
          user: { userId: 'stale-user', roles: ['admin'], scopes: [], provider: 'oidc' },
          csrfToken: 'stale-csrf-token',
        }),
        { status: 200 },
      ),
    );

    const result = await pendingLoad;
    await new Promise((r) => setTimeout(r, 0));

    expect(result).toBeNull();
    expect(mod.getCsrfToken?.()).toBeNull();
    expect(getHookState()?.isAuthenticated).toBe(false);
    expect(getHookState()?.user).toBeNull();
  });

  it('coalesces concurrent loadSession calls and does not reuse pre-logout load after logout', async () => {
    const firstSession = createDeferred<Response>();
    const secondSession = createDeferred<Response>();
    let sessionFetches = 0;

    const { mod } = loadAuthModule('session', (async (url: string | URL | Request) => {
      if (String(url).endsWith('/auth/session')) {
        sessionFetches++;
        return sessionFetches === 1 ? firstSession.promise : secondSession.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    const p1 = mod.loadSession?.() as Promise<{ userId: string } | null>;
    const p2 = mod.loadSession?.() as Promise<{ userId: string } | null>;
    expect(sessionFetches).toBe(1);

    await mod.logout?.();

    const p3 = mod.loadSession?.() as Promise<{ userId: string } | null>;
    expect(sessionFetches).toBe(2);

    secondSession.resolve(
      new Response(
        JSON.stringify({
          authenticated: true,
          user: { userId: 'fresh-user', roles: [], scopes: [], provider: 'oidc' },
          csrfToken: 'fresh-csrf',
        }),
        { status: 200 },
      ),
    );
    expect((await p3)?.userId).toBe('fresh-user');
    expect(mod.getCsrfToken?.()).toBe('fresh-csrf');

    firstSession.resolve(
      new Response(
        JSON.stringify({
          authenticated: true,
          user: { userId: 'old-user', roles: [], scopes: [], provider: 'oidc' },
          csrfToken: 'old-csrf',
        }),
        { status: 200 },
      ),
    );
    expect(await p1).toBeNull();
    expect(await p2).toBeNull();
    expect(mod.getCsrfToken?.()).toBe('fresh-csrf');
  });

  it('suppresses loadSession() while logout() is in flight so delayed responses never restore user or CSRF', async () => {
    const logoutDeferred = createDeferred<Response>();
    let sessionFetches = 0;

    const { mod } = loadAuthModule('session', (async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith('/auth/logout')) {
        return logoutDeferred.promise;
      }
      if (target.endsWith('/auth/session')) {
        sessionFetches += 1;
        return new Response(
          JSON.stringify({
            authenticated: true,
            user: { userId: 'restored-user', roles: ['admin'], scopes: [], provider: 'oidc' },
            csrfToken: 'restored-csrf',
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    mod.setCsrfToken?.('initial-csrf');
    const logoutPromise = mod.logout?.() as Promise<void>;
    expect(mod.getCsrfToken?.()).toBeNull();

    // Calling loadSession() while logout() is in flight must return null immediately without fetching
    const midLogoutUser = await (mod.loadSession?.() as Promise<{ userId: string } | null>);
    expect(midLogoutUser).toBeNull();
    expect(sessionFetches).toBe(0);
    expect(mod.getCsrfToken?.()).toBeNull();

    logoutDeferred.resolve(new Response('{}', { status: 200 }));
    await logoutPromise;

    expect(sessionFetches).toBe(0);
    expect(mod.getCsrfToken?.()).toBeNull();

    // After logout completes, a subsequent loadSession() works normally
    const afterLogoutUser = await (mod.loadSession?.() as Promise<{ userId: string } | null>);
    expect(sessionFetches).toBe(1);
    expect(afterLogoutUser?.userId).toBe('restored-user');
    expect(mod.getCsrfToken?.()).toBe('restored-csrf');
  });

  it('settles session mount isLoading to false when exported logout() runs during mount loadSession()', async () => {
    const mountSession = createDeferred<Response>();
    let sessionFetches = 0;

    const { mod, mountUseAuth, getHookState } = loadAuthModule('session', (async (
      url: string | URL | Request,
    ) => {
      if (String(url).endsWith('/auth/session')) {
        sessionFetches += 1;
        return mountSession.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    mountUseAuth();
    expect(getHookState()?.isLoading).toBe(true);
    expect(sessionFetches).toBe(1);

    // Exported logout() runs outside the hook while mount loadSession() is in flight
    await mod.logout?.();

    // Stale mount loadSession() resolves — must not restore user/CSRF or reload, and must settle isLoading: false
    mountSession.resolve(
      new Response(
        JSON.stringify({
          authenticated: true,
          user: { userId: 'stale-user', roles: [], scopes: [], provider: 'oidc' },
          csrfToken: 'stale-csrf',
        }),
        { status: 200 },
      ),
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(sessionFetches).toBe(1);
    expect(mod.getCsrfToken?.()).toBeNull();
    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(false);
    expect(getHookState()?.user).toBeNull();
  });

  it('reloads once (bounded) and settles session mount isLoading to false on non-logout invalidation', async () => {
    const firstSession = createDeferred<Response>();
    const secondSession = createDeferred<Response>();
    let sessionFetches = 0;

    const { mod, mountUseAuth, getHookState } = loadAuthModule('session', (async (
      url: string | URL | Request,
    ) => {
      if (String(url).endsWith('/auth/session')) {
        sessionFetches += 1;
        return sessionFetches === 1 ? firstSession.promise : secondSession.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    mountUseAuth();
    expect(getHookState()?.isLoading).toBe(true);

    // Non-logout generation bump while mount loadSession() is in flight
    mod.startLogin?.('oidc');

    firstSession.resolve(
      new Response(
        JSON.stringify({
          authenticated: true,
          user: { userId: 'stale-user', roles: [], scopes: [], provider: 'oidc' },
          csrfToken: 'stale-csrf',
        }),
        { status: 200 },
      ),
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(sessionFetches).toBe(2);
    secondSession.resolve(
      new Response(
        JSON.stringify({
          authenticated: true,
          user: { userId: 'fresh-user', roles: ['member'], scopes: [], provider: 'oidc' },
          csrfToken: 'fresh-csrf',
        }),
        { status: 200 },
      ),
    );
    await new Promise((r) => setTimeout(r, 0));

    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(true);
    expect((getHookState()?.user as { userId: string } | null)?.userId).toBe('fresh-user');
    expect(mod.getCsrfToken?.()).toBe('fresh-csrf');
  });

  it('settles isLoading to false and sets error when refreshSession() rejects during session mount', async () => {
    const sessionDeferred = createDeferred<Response>();

    const { mountUseAuth, getHookState } = loadAuthModule('session', (async (
      url: string | URL | Request,
    ) => {
      if (String(url).endsWith('/auth/session')) {
        return sessionDeferred.promise;
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch);

    const auth = mountUseAuth();
    expect(getHookState()?.isLoading).toBe(true);

    // Call refreshSession() while mount loadSession() is still pending
    const refreshPromise = auth.refreshSession();

    const networkError = new TypeError('Session refresh network failure');
    sessionDeferred.reject(networkError);

    await expect(refreshPromise).rejects.toThrow('Session refresh network failure');
    await new Promise((r) => setTimeout(r, 0));

    expect(getHookState()?.isLoading).toBe(false);
    expect(getHookState()?.isAuthenticated).toBe(false);
    expect(getHookState()?.error).toBeInstanceOf(Error);
    expect((getHookState()?.error as Error | null)?.message).toBe(
      'Session refresh network failure',
    );
  });
});

describe('generated auth module compiles under strict TypeScript', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'plumbus-auth-gen-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('typechecks both bearer and session outputs with noUnusedLocals and noUnusedParameters', () => {
    const bearerPath = path.join(dir, 'auth-bearer.ts');
    const sessionPath = path.join(dir, 'auth-session.ts');
    writeFileSync(
      bearerPath,
      generateAuthModule({ provider: 'jwt', transport: 'bearer', multiTenant: true }),
    );
    writeFileSync(
      sessionPath,
      generateAuthModule({ provider: 'oidc', transport: 'session', multiTenant: true }),
    );

    const program = ts.createProgram([bearerPath, sessionPath], {
      strict: true,
      noEmit: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
      typeRoots: [path.resolve('node_modules/@types')],
      types: ['react'],
      skipLibCheck: true,
    });
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    expect(diagnostics).toEqual([]);
  });
});
