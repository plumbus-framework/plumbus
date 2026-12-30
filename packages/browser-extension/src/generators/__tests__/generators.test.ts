import type { CapabilityContract } from '@plumbus/core';
import { capabilityClientFnName, flowTriggerFnName, generateClientModule } from '@plumbus/ui';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { hostPermission } from '../constants.js';
import { generateAuthStore } from '../auth-store.js';
import { generateBackground } from '../background.js';
import { generateBrowserExtensionScaffold } from '../scaffold.js';
import { generateInvoke } from '../invoke.js';
import { generateContent } from '../content.js';
import { generatePackageJson } from '../package-json.js';
import { generatePopupFiles } from '../popup.js';
import { generateWxtConfig } from '../wxt-config.js';
function makeCap(overrides: Partial<CapabilityContract> = {}): CapabilityContract {
  return {
    name: 'listItems',
    kind: 'query',
    domain: 'items',
    input: z.object({}),
    output: z.object({ items: z.array(z.string()) }),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => ({ items: [] }),
    exposeAs: ['api'],
    ...overrides,
  } as CapabilityContract;
}

describe('hostPermission', () => {
  it('uses origin only', () => {
    expect(hostPermission('https://api.example.com/v1')).toBe('https://api.example.com/*');
    expect(hostPermission('https://api.example.com/')).toBe('https://api.example.com/*');
    expect(hostPermission('http://localhost:3000')).toBe('http://localhost:3000/*');
  });
});

describe('generateWxtConfig', () => {
  it('branches API host access for Manifest V2 (Firefox) vs V3 (Chrome)', () => {
    const file = generateWxtConfig({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      browsers: ['chrome', 'firefox'],
      registryEntries: [],
    });
    expect(file.content).toContain('manifest: ({ manifestVersion })');
    expect(file.content).toContain('manifestVersion === 2');
    expect(file.content).toContain(
      'manifestVersion === 2 ? [\'storage\', "https://api.example.com/*"]',
    );
    expect(file.content).toContain('host_permissions: manifestVersion === 2 ? [] :');
    expect(file.content).toContain('["https://api.example.com/*"]');
  });

  it('respects firefox-only browser option', () => {
    const file = generateWxtConfig({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      browsers: ['firefox'],
      registryEntries: [],
    });
    expect(file.content).toContain('firefox');
  });
});

describe('generateAuthStore', () => {
  it('uses browser.storage.local and absolute auth URLs', () => {
    const file = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com/',
      registryEntries: [],
    });
    expect(file.content).toContain('browser.storage.local');
    expect(file.content).toContain('API_BASE_URL}/api/auth/refresh');
    expect(file.content).toContain('const API_BASE_URL = "https://api.example.com"');
    expect(file.content).not.toMatch(/fetch\("\/api\/auth/);
  });

  it('single-flights concurrent refreshAuth calls with generation and token guards, without an in-memory token cache', () => {
    const file = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [],
    });
    expect(file.content).toContain('let authGeneration = 0;');
    expect(file.content).toContain('const refreshInFlightByToken = new Map');
    expect(file.content).toContain('const rotatedFromTo = new Map');
    expect(file.content).toContain('async function withAuthStorageLock');
    expect(file.content).toContain("Symbol.for('plumbus.extension.authStorageLocks')");
    expect(file.content).toContain("locks.request('plumbus:auth-store'");
    expect(file.content).toContain('async function refreshAuthOnce(');
    expect(file.content).toContain('refreshAuthOnce(token, user, generation).finally');
    expect(file.content).not.toContain('cachedToken');
    expect(file.content).not.toContain('storageListenerRegistered');
  });

  it('reads only the token key in authHeaders (never user profile) and observes storage updates immediately without caching', async () => {
    const file = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [],
    });
    const js = ts.transpileModule(file.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const backing: Record<string, unknown> = {
      plumbus_auth_token: 'tok-1',
      plumbus_auth_user: { id: 'u1', profile: 'x'.repeat(10_000) },
    };
    const requestedKeys: string[][] = [];

    const browserMock = {
      storage: {
        local: {
          async get(keys: string | string[]) {
            const list = Array.isArray(keys) ? keys : [keys];
            requestedKeys.push(list);
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (k in backing) out[k] = backing[k];
            }
            return out;
          },
          async set(items: Record<string, unknown>) {
            Object.assign(backing, items);
          },
          async remove(keys: string | string[]) {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              delete backing[k];
            }
          },
        },
      },
    };

    const store: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    new Function('exports', 'browser', 'fetch', js)(store, browserMock, fetch);

    // 1) Reads only TOKEN_STORAGE_KEY (never USER_STORAGE_KEY)
    expect(await store.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-1' });
    expect(requestedKeys).toEqual([['plumbus_auth_token']]);

    // 2) External/cross-context storage write is observed immediately even without storage.onChanged
    backing.plumbus_auth_token = 'tok-2';
    expect(await store.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-2' });

    // 3) External/cross-context logout is observed immediately
    delete backing.plumbus_auth_token;
    expect(await store.authHeaders?.()).toEqual({});
    expect(requestedKeys).toEqual([
      ['plumbus_auth_token'],
      ['plumbus_auth_token'],
      ['plumbus_auth_token'],
    ]);
  });

  it('guards refreshAuth against concurrent clearAuth() and setAuthToken() races', async () => {
    const file = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [],
    });
    const js = ts.transpileModule(file.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const backing: Record<string, unknown> = {
      plumbus_auth_token: 'tok-a',
      plumbus_auth_user: { id: 'user-a' },
    };

    const browserMock = {
      storage: {
        local: {
          async get(keys: string | string[]) {
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (k in backing) out[k] = backing[k];
            }
            return out;
          },
          async set(items: Record<string, unknown>) {
            Object.assign(backing, items);
          },
          async remove(keys: string | string[]) {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              delete backing[k];
            }
          },
        },
      },
    };

    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const refreshADeferred = createDeferred<Response>();
    const refreshBDeferred = createDeferred<Response>();
    const refreshHeaders: string[] = [];

    const fetchMock = async (_url: string, init?: { headers?: Record<string, string> }) => {
      const authHeader = init?.headers?.Authorization ?? '';
      refreshHeaders.push(authHeader);
      if (authHeader === 'Bearer tok-a') {
        return refreshADeferred.promise;
      }
      return refreshBDeferred.promise;
    };

    const store: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    new Function('exports', 'browser', 'fetch', js)(store, browserMock, fetchMock);

    // Case 1: Concurrent same-token refresh coalesces into one fetch, and clearAuth() prevents restoration
    const r1 = store.refreshAuth?.();
    const r2 = store.refreshAuth?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(refreshHeaders).toEqual(['Bearer tok-a']);

    await store.clearAuth?.();
    expect(await store.authHeaders?.()).toEqual({});

    // Late refresh A resolves after clearAuth() — must NOT restore cleared credentials
    refreshADeferred.resolve(
      new Response(JSON.stringify({ token: 'tok-a-rotated', user: { id: 'user-a' } }), {
        status: 200,
      }),
    );
    const [res1, res2] = await Promise.all([r1, r2]);
    expect(res1).toEqual({ status: 'anonymous' });
    expect(res2).toEqual({ status: 'anonymous' });
    expect(await store.getAuthState?.()).toEqual({ status: 'anonymous' });
    expect(await store.authHeaders?.()).toEqual({});

    // Case 2: Token switch mid-refresh does not reuse stale refresh and late refresh cannot overwrite new token
    const staleDeferred = createDeferred<Response>();
    let useStale = true;
    const store2: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    const refreshHeaders2: string[] = [];
    new Function('exports', 'browser', 'fetch', js)(
      store2,
      browserMock,
      async (_url: string, init?: { headers?: Record<string, string> }) => {
        const authHeader = init?.headers?.Authorization ?? '';
        refreshHeaders2.push(authHeader);
        if (useStale) {
          useStale = false;
          return staleDeferred.promise;
        }
        return refreshBDeferred.promise;
      },
    );

    await store2.setAuthToken?.('tok-old', { id: 'old' });
    const oldRefresh = store2.refreshAuth?.();
    await new Promise((r) => setTimeout(r, 0));

    // Switch to user B before oldRefresh completes
    await store2.setAuthToken?.('tok-b', { id: 'user-b' });
    const newRefresh = store2.refreshAuth?.();
    await new Promise((r) => setTimeout(r, 0));
    expect(refreshHeaders2).toEqual(['Bearer tok-old', 'Bearer tok-b']);

    refreshBDeferred.resolve(
      new Response(JSON.stringify({ token: 'tok-b-rotated', user: { id: 'user-b' } }), {
        status: 200,
      }),
    );
    expect(await newRefresh).toEqual({
      status: 'authenticated',
      token: 'tok-b-rotated',
      user: { id: 'user-b' },
    });

    // Late stale refresh resolves (even with 401) — must NOT clear or overwrite tok-b-rotated
    staleDeferred.resolve(new Response('{}', { status: 401 }));
    expect(await oldRefresh).toEqual({
      status: 'authenticated',
      token: 'tok-b-rotated',
      user: { id: 'user-b' },
    });
    expect(await store2.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b-rotated' });
  });

  it('rechecks authGeneration after await readStorageRaw() when clearAuth() or setAuthToken() runs mid-read', async () => {
    const file = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [],
    });
    const js = ts.transpileModule(file.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const makeHarness = (
      suspendOnReadStorageCall: number,
      fetchImpl: (url: string, init?: { headers?: Record<string, string> }) => Promise<Response>,
    ) => {
      const backing: Record<string, unknown> = {
        plumbus_auth_token: 'tok-a',
        plumbus_auth_user: { id: 'user-a' },
      };
      let readStorageCalls = 0;
      const readStorageStarted = createDeferred<void>();
      const readStorageGate = createDeferred<Record<string, unknown>>();

      const browserMock = {
        storage: {
          local: {
            async get(keys: string | string[]) {
              const list = Array.isArray(keys) ? keys : [keys];
              const isReadStorage =
                list.includes('plumbus_auth_token') && list.includes('plumbus_auth_user');
              if (isReadStorage) {
                readStorageCalls += 1;
                if (readStorageCalls === suspendOnReadStorageCall) {
                  readStorageStarted.resolve();
                  return readStorageGate.promise;
                }
              }
              const out: Record<string, unknown> = {};
              for (const k of list) {
                if (k in backing) out[k] = backing[k];
              }
              return out;
            },
            async set(items: Record<string, unknown>) {
              Object.assign(backing, items);
            },
            async remove(keys: string | string[]) {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                delete backing[k];
              }
            },
          },
        },
      };

      const store: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
      new Function('exports', 'browser', 'fetch', js)(store, browserMock, fetchImpl);
      return { store, readStorageStarted, readStorageGate };
    };

    // Case 1: clearAuth() runs while post-fetch 200 locked readStorageRaw() is suspended
    const h1 = makeHarness(
      2,
      async () =>
        new Response(JSON.stringify({ token: 'tok-a-rotated', user: { id: 'user-a' } }), {
          status: 200,
        }),
    );
    const refresh1 = h1.store.refreshAuth?.();
    await h1.readStorageStarted.promise;
    const clear1 = h1.store.clearAuth?.();
    // Resolve the suspended locked storage read with the stale pre-clear snapshot
    h1.readStorageGate.resolve({
      plumbus_auth_token: 'tok-a',
      plumbus_auth_user: { id: 'user-a' },
    });
    await clear1;
    expect(await refresh1).toEqual({ status: 'anonymous' });
    expect(await h1.store.getAuthState?.()).toEqual({ status: 'anonymous' });
    expect(await h1.store.authHeaders?.()).toEqual({});

    // Case 2: setAuthToken('tok-b') runs while post-fetch 401 locked readStorageRaw() is suspended
    const h2 = makeHarness(2, async () => new Response('{}', { status: 401 }));
    const refresh2 = h2.store.refreshAuth?.();
    await h2.readStorageStarted.promise;
    const set2 = h2.store.setAuthToken?.('tok-b', { id: 'user-b' });
    h2.readStorageGate.resolve({
      plumbus_auth_token: 'tok-a',
      plumbus_auth_user: { id: 'user-a' },
    });
    await set2;
    expect(await refresh2).toEqual({
      status: 'authenticated',
      token: 'tok-b',
      user: { id: 'user-b' },
    });
    expect(await h2.store.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });

    // Case 3: setAuthToken('tok-b') runs while post-fetch 200 locked readStorageRaw() is suspended
    const h3 = makeHarness(
      2,
      async () =>
        new Response(JSON.stringify({ token: 'tok-a-rotated', user: { id: 'user-a' } }), {
          status: 200,
        }),
    );
    const refresh3 = h3.store.refreshAuth?.();
    await h3.readStorageStarted.promise;
    const set3 = h3.store.setAuthToken?.('tok-b', { id: 'user-b' });
    h3.readStorageGate.resolve({
      plumbus_auth_token: 'tok-a',
      plumbus_auth_user: { id: 'user-a' },
    });
    await set3;
    expect(await refresh3).toEqual({
      status: 'authenticated',
      token: 'tok-b',
      user: { id: 'user-b' },
    });
    expect(await h3.store.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });
  });

  it('serializes cross-context storage mutations across separate auth-store instances during delayed storage reads', async () => {
    const file = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [],
    });
    const js = ts.transpileModule(file.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const createCrossContextHarness = (
      suspendGetCall: number,
      bgFetch: (url: string, init?: { headers?: Record<string, string> }) => Promise<Response>,
      customNavigator?: {
        locks?: { request: <T>(name: string, cb: () => Promise<T>) => Promise<T> };
      },
    ) => {
      const backing: Record<string, unknown> = {
        plumbus_auth_token: 'tok-a',
        plumbus_auth_user: { id: 'user-a' },
      };
      let getCount = 0;
      const getStarted = createDeferred<void>();
      const getGate = createDeferred<void>();

      const sharedStorageLocal = {
        async get(keys: string | string[]) {
          getCount += 1;
          const snapshot: Record<string, unknown> = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            if (k in backing) snapshot[k] = backing[k];
          }
          if (getCount === suspendGetCall) {
            getStarted.resolve();
            await getGate.promise;
          }
          return snapshot;
        },
        async set(items: Record<string, unknown>) {
          Object.assign(backing, items);
        },
        async remove(keys: string | string[]) {
          for (const k of Array.isArray(keys) ? keys : [keys]) {
            delete backing[k];
          }
        },
      };

      const browserMock = { storage: { local: sharedStorageLocal } };
      const bgStore: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
      const popupStore: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

      if (customNavigator) {
        new Function('exports', 'browser', 'fetch', 'navigator', js)(
          bgStore,
          browserMock,
          bgFetch,
          customNavigator,
        );
        new Function('exports', 'browser', 'fetch', 'navigator', js)(
          popupStore,
          browserMock,
          bgFetch,
          customNavigator,
        );
      } else {
        new Function('exports', 'browser', 'fetch', js)(bgStore, browserMock, bgFetch);
        new Function('exports', 'browser', 'fetch', js)(popupStore, browserMock, bgFetch);
      }

      return { backing, bgStore, popupStore, getStarted, getGate };
    };

    // Test 1: Retry 401 (clearAuthIfToken) with delayed storage read while popup calls setAuthToken('tok-b')
    const t1 = createCrossContextHarness(1, async () => new Response('{}', { status: 200 }));
    const bgClear = t1.bgStore.clearAuthIfToken?.('tok-a');
    await t1.getStarted.promise;
    const popupLogin1 = t1.popupStore.setAuthToken?.('tok-b', { id: 'user-b' });
    t1.getGate.resolve();
    await Promise.all([bgClear, popupLogin1]);
    expect(await t1.popupStore.getAuthState?.()).toEqual({
      status: 'authenticated',
      token: 'tok-b',
      user: { id: 'user-b' },
    });
    expect(await t1.bgStore.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });

    // Test 2: Refresh 401 with delayed storage read while popup calls setAuthToken('tok-b')
    // getCount: 1 = refreshAuthForToken initial readStorageRaw, 2 = locked post-401 readStorageRaw
    const t2 = createCrossContextHarness(2, async () => new Response('{}', { status: 401 }));
    const bgRefresh2 = t2.bgStore.refreshAuthForToken?.('tok-a');
    await t2.getStarted.promise;
    const popupLogin2 = t2.popupStore.setAuthToken?.('tok-b', { id: 'user-b' });
    t2.getGate.resolve();
    await Promise.all([bgRefresh2, popupLogin2]);
    expect(await t2.popupStore.getAuthState?.()).toEqual({
      status: 'authenticated',
      token: 'tok-b',
      user: { id: 'user-b' },
    });
    expect(await t2.bgStore.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });

    // Test 3: Refresh 200 with delayed storage read while popup calls setAuthToken('tok-b')
    // getCount: 1 = refreshAuthForToken initial readStorageRaw, 2 = locked post-200 readStorageRaw
    const t3 = createCrossContextHarness(
      2,
      async () =>
        new Response(JSON.stringify({ token: 'tok-a-rotated', user: { id: 'user-a' } }), {
          status: 200,
        }),
    );
    const bgRefresh3 = t3.bgStore.refreshAuthForToken?.('tok-a');
    await t3.getStarted.promise;
    const popupLogin3 = t3.popupStore.setAuthToken?.('tok-b', { id: 'user-b' });
    t3.getGate.resolve();
    await Promise.all([bgRefresh3, popupLogin3]);
    expect(await t3.popupStore.getAuthState?.()).toEqual({
      status: 'authenticated',
      token: 'tok-b',
      user: { id: 'user-b' },
    });
    expect(await t3.bgStore.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });

    // Test 4: Does NOT hold storage lock across fetch('/api/auth/refresh') and uses navigator.locks when present
    const lockNames: string[] = [];
    let lockTail: Promise<void> = Promise.resolve();
    const mockNavigator = {
      locks: {
        async request<T>(name: string, cb: () => Promise<T>): Promise<T> {
          lockNames.push(name);
          const prev = lockTail;
          let release!: () => void;
          lockTail = prev.then(
            () =>
              new Promise<void>((res) => {
                release = res;
              }),
          );
          await prev;
          try {
            return await cb();
          } finally {
            release();
          }
        },
      },
    };
    const fetchStarted = createDeferred<void>();
    const fetchGate = createDeferred<Response>();
    const t4 = createCrossContextHarness(
      99,
      async () => {
        fetchStarted.resolve();
        return fetchGate.promise;
      },
      mockNavigator,
    );
    const bgRefresh4 = t4.bgStore.refreshAuthForToken?.('tok-a');
    await fetchStarted.promise;
    // Popup setAuthToken MUST complete immediately while background fetch is still in flight
    await t4.popupStore.setAuthToken?.('tok-b', { id: 'user-b' });
    expect(await t4.popupStore.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });
    fetchGate.resolve(
      new Response(JSON.stringify({ token: 'tok-a-rotated', user: { id: 'user-a' } }), {
        status: 200,
      }),
    );
    const res4 = await bgRefresh4;
    expect(res4).toEqual({
      status: 'superseded',
      state: { status: 'authenticated', token: 'tok-b', user: { id: 'user-b' } },
    });
    expect(await t4.bgStore.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });
    expect(lockNames.length).toBeGreaterThanOrEqual(2);
    expect(lockNames.every((n) => n === 'plumbus:auth-store')).toBe(true);
  });

  it('contacts /api/auth/refresh when a reissued token is refreshed again instead of short-circuiting a rotation cycle', async () => {
    const file = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [],
    });
    const js = ts.transpileModule(file.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const backing: Record<string, unknown> = {
      plumbus_auth_token: 'tok-a',
      plumbus_auth_user: { id: 'user-a' },
    };

    const browserMock = {
      storage: {
        local: {
          async get(keys: string | string[]) {
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (k in backing) out[k] = backing[k];
            }
            return out;
          },
          async set(items: Record<string, unknown>) {
            Object.assign(backing, items);
          },
          async remove(keys: string | string[]) {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              delete backing[k];
            }
          },
        },
      },
    };

    const seenRefreshAuth: string[] = [];
    const responses = ['tok-a2', 'tok-a', 'tok-a3', 'tok-a3', 'tok-a4'];
    const store: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    new Function('exports', 'browser', 'fetch', js)(
      store,
      browserMock,
      async (_url: string, init?: { headers?: Record<string, string> }) => {
        seenRefreshAuth.push(init?.headers?.Authorization ?? '');
        const nextToken = responses.shift() ?? 'tok-unexpected';
        return new Response(JSON.stringify({ token: nextToken, user: { id: 'user-a' } }), {
          status: 200,
        });
      },
    );

    // 1) tok-a -> tok-a2
    expect(await store.refreshAuthForToken?.('tok-a')).toEqual({
      status: 'refreshed',
      token: 'tok-a2',
      user: { id: 'user-a' },
    });
    // 2) tok-a2 -> tok-a (backend reissues tok-a)
    expect(await store.refreshAuthForToken?.('tok-a2')).toEqual({
      status: 'refreshed',
      token: 'tok-a',
      user: { id: 'user-a' },
    });
    // 3) Refreshing reissued tok-a MUST contact /api/auth/refresh (3rd fetch call), not short-circuit locally
    expect(await store.refreshAuthForToken?.('tok-a')).toEqual({
      status: 'refreshed',
      token: 'tok-a3',
      user: { id: 'user-a' },
    });
    // 4) Same-token refresh (tok-a3 -> tok-a3) must not insert a self-loop
    expect(await store.refreshAuthForToken?.('tok-a3')).toEqual({
      status: 'refreshed',
      token: 'tok-a3',
      user: { id: 'user-a' },
    });
    // 5) Subsequent refresh of tok-a3 must still contact /api/auth/refresh
    expect(await store.refreshAuthForToken?.('tok-a3')).toEqual({
      status: 'refreshed',
      token: 'tok-a4',
      user: { id: 'user-a' },
    });

    expect(seenRefreshAuth).toEqual([
      'Bearer tok-a',
      'Bearer tok-a2',
      'Bearer tok-a',
      'Bearer tok-a3',
      'Bearer tok-a3',
    ]);
    expect(await store.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-a4' });
  });
});

describe('generateBackground', () => {
  it('includes message type and registry entries', () => {
    const file = generateBackground({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [
        { messageKey: 'listItems', exportName: 'listItems' },
        { messageKey: 'startOnboarding', exportName: 'startOnboarding' },
      ],
    });
    expect(file.content).toContain('wxt/utils/define-background');
    expect(file.content).not.toContain('wxt/sandbox');
    expect(file.content).toContain('INVOKE_MESSAGE_TYPE');
    expect(file.content).toContain("from '../src/invoke.js'");
    expect(file.content).toContain('(input) => wrapHandler(client.listItems');
    expect(file.content).not.toMatch(/:\s*wrapHandler\(client\.listItems/);
    expect(file.content).toContain('.catch((err) => sendResponse');
    expect(file.content).toContain('try {\n    const headers = await authHeaders()');
    expect(file.content).toContain('if (!isUnauthorized(retryErr))');
    expect(file.content).toContain('UNKNOWN_CAPABILITY');
    expect(file.content).toContain('defineBackground');
  });

  it('does not retry Account A operation under replacement Account B when account switches mid-refresh and preserves Account B credentials', async () => {
    const authStoreFile = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });
    const backgroundFile = generateBackground({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });

    const authStoreJs = ts.transpileModule(authStoreFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const backgroundJs = ts.transpileModule(backgroundFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const createHarness = (
      clientImpl: (
        input: unknown,
        options: { headers?: Record<string, string> },
      ) => Promise<unknown>,
      fetchImpl: (url: string, init?: { headers?: Record<string, string> }) => Promise<Response>,
    ) => {
      const backing: Record<string, unknown> = {
        plumbus_auth_token: 'tok-a',
        plumbus_auth_user: { id: 'user-a' },
      };

      type MessageListener = (
        message: unknown,
        sender: unknown,
        sendResponse: (response: unknown) => void,
      ) => unknown;
      let listener: MessageListener | null = null;

      const browserMock = {
        storage: {
          local: {
            async get(keys: string | string[]) {
              const list = Array.isArray(keys) ? keys : [keys];
              const out: Record<string, unknown> = {};
              for (const k of list) {
                if (k in backing) out[k] = backing[k];
              }
              return out;
            },
            async set(items: Record<string, unknown>) {
              Object.assign(backing, items);
            },
            async remove(keys: string | string[]) {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                delete backing[k];
              }
            },
          },
        },
        runtime: {
          onMessage: {
            addListener(fn: MessageListener) {
              listener = fn;
            },
          },
        },
      };

      const authStore: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
      new Function('exports', 'browser', 'fetch', authStoreJs)(authStore, browserMock, fetchImpl);

      const bgExports: { default?: () => void } = {};
      const req = (id: string) => {
        if (id === 'wxt/utils/define-background') {
          return { defineBackground: (fn: () => void) => fn };
        }
        if (id === '../src/client/api.js') {
          return { listItems: clientImpl };
        }
        if (id === '../src/auth-store.js') {
          return authStore;
        }
        if (id === '../src/invoke.js') {
          return { INVOKE_MESSAGE_TYPE: 'plumbus:invoke' };
        }
        throw new Error(`Unexpected import: ${id}`);
      };
      new Function('exports', 'require', 'browser', backgroundJs)(bgExports, req, browserMock);
      bgExports.default?.();

      const invokeBackground = (input: unknown = {}) =>
        new Promise<Record<string, unknown>>((resolve) => {
          listener?.({ type: 'plumbus:invoke', messageKey: 'listItems', input }, {}, (resp) =>
            resolve(resp as Record<string, unknown>),
          );
        });

      return { backing, authStore, invokeBackground };
    };

    // Case 1: Account A gets 401 -> refresh starts -> Account B logs in mid-refresh via setAuthToken('tok-b')
    const refreshStarted = createDeferred<void>();
    const refreshADeferred = createDeferred<Response>();
    const seenClientAuth: string[] = [];
    const seenRefreshAuth: string[] = [];

    const h1 = createHarness(
      async (_input, options) => {
        seenClientAuth.push(options.headers?.Authorization ?? '');
        throw { status: 401, code: 'UNAUTHORIZED', message: 'Token expired' };
      },
      async (_url, init) => {
        seenRefreshAuth.push(init?.headers?.Authorization ?? '');
        refreshStarted.resolve();
        return refreshADeferred.promise;
      },
    );

    const pendingInvoke = h1.invokeBackground({});
    await refreshStarted.promise;
    expect(seenClientAuth).toEqual(['Bearer tok-a']);
    expect(seenRefreshAuth).toEqual(['Bearer tok-a']);

    // Account B logs in while Account A's refresh is still in flight
    await h1.authStore.setAuthToken?.('tok-b', { id: 'user-b' });

    // Account A's refresh finishes — must NOT retry Account A's call under tok-b and must keep tok-b intact
    refreshADeferred.resolve(
      new Response(JSON.stringify({ token: 'tok-a-rotated', user: { id: 'user-a' } }), {
        status: 200,
      }),
    );

    const response1 = await pendingInvoke;
    expect(seenClientAuth).toEqual(['Bearer tok-a']);
    expect(response1).toEqual({
      ok: false,
      error: {
        code: 'AUTH_CHANGED',
        message: 'Session changed while request was in flight — request cancelled',
        status: 401,
      },
    });
    expect(await h1.authStore.getAuthState?.()).toEqual({
      status: 'authenticated',
      token: 'tok-b',
      user: { id: 'user-b' },
    });
    expect(await h1.authStore.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });

    // Case 2: Cross-context account switch (popup writes tok-b to storage) BEFORE Account A's 401 returns
    const seenClientAuth2: string[] = [];
    const seenRefreshAuth2: string[] = [];
    let backing2!: Record<string, unknown>;
    const h2 = createHarness(
      async (_input, options) => {
        seenClientAuth2.push(options.headers?.Authorization ?? '');
        backing2.plumbus_auth_token = 'tok-b';
        backing2.plumbus_auth_user = { id: 'user-b' };
        throw { status: 401, code: 'UNAUTHORIZED', message: 'Token expired' };
      },
      async (_url, init) => {
        seenRefreshAuth2.push(init?.headers?.Authorization ?? '');
        return new Response('{}', { status: 200 });
      },
    );
    backing2 = h2.backing;

    const response2 = await h2.invokeBackground({});
    expect(seenClientAuth2).toEqual(['Bearer tok-a']);
    expect(seenRefreshAuth2).toEqual([]);
    expect(response2).toEqual({
      ok: false,
      error: {
        code: 'AUTH_CHANGED',
        message: 'Session changed while request was in flight — request cancelled',
        status: 401,
      },
    });
    expect(await h2.authStore.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });

    // Case 3: Legitimate 401 refresh for Account A rotates tok-a -> tok-a2 and retries cleanly with tok-a2
    const seenClientAuth3: string[] = [];
    const h3 = createHarness(
      async (_input, options) => {
        const auth = options.headers?.Authorization ?? '';
        seenClientAuth3.push(auth);
        if (auth === 'Bearer tok-a') {
          throw { status: 401, code: 'UNAUTHORIZED', message: 'Token expired' };
        }
        return { items: ['account-a-item'] };
      },
      async () =>
        new Response(JSON.stringify({ token: 'tok-a2', user: { id: 'user-a' } }), { status: 200 }),
    );

    const response3 = await h3.invokeBackground({});
    expect(seenClientAuth3).toEqual(['Bearer tok-a', 'Bearer tok-a2']);
    expect(response3).toEqual({ ok: true, data: { items: ['account-a-item'] } });
    expect(await h3.authStore.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-a2' });

    // Case 4: Account B logs in while Account A's retry with tok-a2 is in flight and retry returns 401 — must NOT clear tok-b
    const retryStarted = createDeferred<void>();
    const retryRelease = createDeferred<void>();
    const h4 = createHarness(
      async (_input, options) => {
        const auth = options.headers?.Authorization ?? '';
        if (auth === 'Bearer tok-a') {
          throw { status: 401, code: 'UNAUTHORIZED', message: 'Token expired' };
        }
        retryStarted.resolve();
        await retryRelease.promise;
        throw { status: 401, code: 'UNAUTHORIZED', message: 'Revoked' };
      },
      async () =>
        new Response(JSON.stringify({ token: 'tok-a2', user: { id: 'user-a' } }), { status: 200 }),
    );

    const pending4 = h4.invokeBackground({});
    await retryStarted.promise;
    await h4.authStore.setAuthToken?.('tok-b', { id: 'user-b' });
    retryRelease.resolve();

    const response4 = await pending4;
    expect(response4).toEqual({
      ok: false,
      error: { code: 'UNAUTHORIZED', message: 'Revoked', status: 401 },
    });
    expect(await h4.authStore.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });
  });

  it('coalesces concurrent same-account 401s across storage write latency without returning AUTH_CHANGED', async () => {
    const authStoreFile = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });
    const backgroundFile = generateBackground({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });

    const authStoreJs = ts.transpileModule(authStoreFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const backgroundJs = ts.transpileModule(backgroundFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const runScenario = async (opts: {
      storageDelayMs: number;
      second401LagMs: number;
      suspendDuringSet?: boolean;
    }) => {
      const backing: Record<string, unknown> = {
        plumbus_auth_token: 'tok-a',
        plumbus_auth_user: { id: 'user-a' },
      };

      type MessageListener = (
        message: unknown,
        sender: unknown,
        sendResponse: (response: unknown) => void,
      ) => unknown;
      let listener: MessageListener | null = null;
      const setStarted = createDeferred<void>();
      const setGate = createDeferred<void>();
      let refreshCalls = 0;

      const browserMock = {
        storage: {
          local: {
            async get(keys: string | string[]) {
              if (opts.storageDelayMs > 0) {
                await new Promise((r) => setTimeout(r, opts.storageDelayMs));
              }
              const list = Array.isArray(keys) ? keys : [keys];
              const out: Record<string, unknown> = {};
              for (const k of list) {
                if (k in backing) out[k] = backing[k];
              }
              return out;
            },
            async set(items: Record<string, unknown>) {
              // Mutate storage before the promise resolves to simulate readers observing tok-a2 mid-write
              Object.assign(backing, items);
              if (opts.suspendDuringSet) {
                setStarted.resolve();
                await setGate.promise;
              } else if (opts.storageDelayMs > 0) {
                await new Promise((r) => setTimeout(r, opts.storageDelayMs));
              }
            },
            async remove(keys: string | string[]) {
              if (opts.storageDelayMs > 0) {
                await new Promise((r) => setTimeout(r, opts.storageDelayMs));
              }
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                delete backing[k];
              }
            },
          },
        },
        runtime: {
          onMessage: {
            addListener(fn: MessageListener) {
              listener = fn;
            },
          },
        },
      };

      const authStore: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
      new Function('exports', 'browser', 'fetch', authStoreJs)(authStore, browserMock, async () => {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 5));
        return new Response(JSON.stringify({ token: 'tok-a2', user: { id: 'user-a' } }), {
          status: 200,
        });
      });

      const req2Should401 = createDeferred<void>();
      const clientImpl = async (input: unknown, options: { headers?: Record<string, string> }) => {
        const auth = options.headers?.Authorization ?? '';
        const tag = (input as { tag?: string })?.tag ?? 'req';
        if (auth === 'Bearer tok-a') {
          if (tag === 'req2') {
            if (opts.suspendDuringSet) {
              await req2Should401.promise;
            } else if (opts.second401LagMs > 0) {
              await new Promise((r) => setTimeout(r, opts.second401LagMs));
            }
          }
          throw { status: 401, code: 'UNAUTHORIZED', message: 'Token expired' };
        }
        return { tag, tokenUsed: auth };
      };

      const bgExports: { default?: () => void } = {};
      const req = (id: string) => {
        if (id === 'wxt/utils/define-background') {
          return { defineBackground: (fn: () => void) => fn };
        }
        if (id === '../src/client/api.js') return { listItems: clientImpl };
        if (id === '../src/auth-store.js') return authStore;
        if (id === '../src/invoke.js') return { INVOKE_MESSAGE_TYPE: 'plumbus:invoke' };
        throw new Error(`Unexpected import: ${id}`);
      };
      new Function('exports', 'require', 'browser', backgroundJs)(bgExports, req, browserMock);
      bgExports.default?.();

      const invokeBackground = (input: unknown) =>
        new Promise<Record<string, unknown>>((resolve) => {
          listener?.({ type: 'plumbus:invoke', messageKey: 'listItems', input }, {}, (resp) =>
            resolve(resp as Record<string, unknown>),
          );
        });

      const p1 = invokeBackground({ tag: 'req1' });
      const p2 = invokeBackground({ tag: 'req2' });

      if (opts.suspendDuringSet) {
        await setStarted.promise;
        // Release req2's 401 right while tok-a2 is mid-storage.set (storage already contains tok-a2,
        // before lastRefreshedFromToken/lastRefreshedToToken are published)
        req2Should401.resolve();
        await new Promise((r) => setTimeout(r, 10));
        setGate.resolve();
      }

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual({ ok: true, data: { tag: 'req1', tokenUsed: 'Bearer tok-a2' } });
      expect(r2).toEqual({ ok: true, data: { tag: 'req2', tokenUsed: 'Bearer tok-a2' } });
      expect(refreshCalls).toBe(1);
    };

    // Explicit mid-write window test: second 401 arrives while tok-a2 storage.set is suspended
    await runScenario({ storageDelayMs: 0, second401LagMs: 0, suspendDuringSet: true });

    // Staggered lag sweep with simulated 10ms storage latency
    for (const lagMs of [0, 5, 10, 15, 25, 40]) {
      await runScenario({ storageDelayMs: 10, second401LagMs: lagMs });
    }
  });

  it('returns AUTH_EXPIRED (never AUTH_CHANGED) for concurrent and staggered 401s after a rejected refresh or logout', async () => {
    const authStoreFile = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });
    const backgroundFile = generateBackground({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });

    const authStoreJs = ts.transpileModule(authStoreFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const backgroundJs = ts.transpileModule(backgroundFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const createExpiredHarness = (
      clientImpl: (
        input: unknown,
        options: { headers?: Record<string, string> },
      ) => Promise<unknown>,
      fetchImpl: () => Promise<Response>,
    ) => {
      const backing: Record<string, unknown> = {
        plumbus_auth_token: 'tok-a',
        plumbus_auth_user: { id: 'user-a' },
      };

      type MessageListener = (
        message: unknown,
        sender: unknown,
        sendResponse: (response: unknown) => void,
      ) => unknown;
      let listener: MessageListener | null = null;

      const browserMock = {
        storage: {
          local: {
            async get(keys: string | string[]) {
              const list = Array.isArray(keys) ? keys : [keys];
              const out: Record<string, unknown> = {};
              for (const k of list) {
                if (k in backing) out[k] = backing[k];
              }
              return out;
            },
            async set(items: Record<string, unknown>) {
              Object.assign(backing, items);
            },
            async remove(keys: string | string[]) {
              for (const k of Array.isArray(keys) ? keys : [keys]) {
                delete backing[k];
              }
            },
          },
        },
        runtime: {
          onMessage: {
            addListener(fn: MessageListener) {
              listener = fn;
            },
          },
        },
      };

      const authStore: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
      new Function('exports', 'browser', 'fetch', authStoreJs)(authStore, browserMock, fetchImpl);

      const bgExports: { default?: () => void } = {};
      const req = (id: string) => {
        if (id === 'wxt/utils/define-background') {
          return { defineBackground: (fn: () => void) => fn };
        }
        if (id === '../src/client/api.js') return { listItems: clientImpl };
        if (id === '../src/auth-store.js') return authStore;
        if (id === '../src/invoke.js') return { INVOKE_MESSAGE_TYPE: 'plumbus:invoke' };
        throw new Error(`Unexpected import: ${id}`);
      };
      new Function('exports', 'require', 'browser', backgroundJs)(bgExports, req, browserMock);
      bgExports.default?.();

      const invokeBackground = (input: unknown) =>
        new Promise<Record<string, unknown>>((resolve) => {
          listener?.({ type: 'plumbus:invoke', messageKey: 'listItems', input }, {}, (resp) =>
            resolve(resp as Record<string, unknown>),
          );
        });

      return { authStore, invokeBackground };
    };

    // Case 1: Concurrent + staggered 401s when refresh fails with 401
    const req3Gate = createDeferred<void>();
    const refreshGate = createDeferred<Response>();
    let refreshCalls = 0;

    const h1 = createExpiredHarness(
      async (input) => {
        const tag = (input as { tag?: string })?.tag;
        if (tag === 'req3') {
          await req3Gate.promise;
        }
        throw { status: 401, code: 'UNAUTHORIZED', message: 'Expired' };
      },
      async () => {
        refreshCalls += 1;
        return refreshGate.promise;
      },
    );

    const p1 = h1.invokeBackground({ tag: 'req1' });
    const p2 = h1.invokeBackground({ tag: 'req2' });
    const p3 = h1.invokeBackground({ tag: 'req3' });

    await new Promise((r) => setTimeout(r, 10));
    refreshGate.resolve(new Response('{}', { status: 401 }));

    const [r1, r2] = await Promise.all([p1, p2]);
    // Now release staggered req3 AFTER refresh already cleared storage to anonymous
    req3Gate.resolve();
    const r3 = await p3;

    const expectedExpired = {
      ok: false,
      error: {
        code: 'AUTH_EXPIRED',
        message: 'Session expired — log in again',
        status: 401,
      },
    };
    expect(r1).toEqual(expectedExpired);
    expect(r2).toEqual(expectedExpired);
    expect(r3).toEqual(expectedExpired);
    expect(refreshCalls).toBe(1);

    // Case 2: Explicit logout (clearAuth) while request is in flight -> AUTH_EXPIRED (never AUTH_CHANGED)
    const callStarted = createDeferred<void>();
    const callGate = createDeferred<void>();
    const h2 = createExpiredHarness(
      async () => {
        callStarted.resolve();
        await callGate.promise;
        throw { status: 401, code: 'UNAUTHORIZED', message: 'Expired' };
      },
      async () => new Response('{}', { status: 200 }),
    );
    const pLogout = h2.invokeBackground({});
    await callStarted.promise;
    await h2.authStore.clearAuth?.();
    callGate.resolve();
    expect(await pLogout).toEqual(expectedExpired);
  });

  it('revalidates completed rotations after a delayed initial storage read without issuing a duplicate refresh', async () => {
    const authStoreFile = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });
    const backgroundFile = generateBackground({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });

    const authStoreJs = ts.transpileModule(authStoreFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const backgroundJs = ts.transpileModule(backgroundFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const backing: Record<string, unknown> = {
      plumbus_auth_token: 'tok-a',
      plumbus_auth_user: { id: 'user-a' },
    };

    type MessageListener = (
      message: unknown,
      sender: unknown,
      sendResponse: (response: unknown) => void,
    ) => unknown;
    let listener: MessageListener | null = null;
    let fullReadCount = 0;
    const caller1ReadStarted = createDeferred<void>();
    const caller1ReadGate = createDeferred<void>();
    let refreshCalls = 0;

    const browserMock = {
      storage: {
        local: {
          async get(keys: string | string[]) {
            const list = Array.isArray(keys) ? keys : [keys];
            const snapshot: Record<string, unknown> = {};
            for (const k of list) {
              if (k in backing) snapshot[k] = backing[k];
            }
            const isFullRead =
              list.includes('plumbus_auth_token') && list.includes('plumbus_auth_user');
            if (isFullRead) {
              fullReadCount += 1;
              if (fullReadCount === 1) {
                // Suspend Caller 1's initial readStorageRaw() with the stale tok-a snapshot
                caller1ReadStarted.resolve();
                await caller1ReadGate.promise;
                return snapshot;
              }
            }
            return snapshot;
          },
          async set(items: Record<string, unknown>) {
            Object.assign(backing, items);
          },
          async remove(keys: string | string[]) {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              delete backing[k];
            }
          },
        },
      },
      runtime: {
        onMessage: {
          addListener(fn: MessageListener) {
            listener = fn;
          },
        },
      },
    };

    const authStore: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    new Function('exports', 'browser', 'fetch', authStoreJs)(authStore, browserMock, async () => {
      refreshCalls += 1;
      return new Response(JSON.stringify({ token: 'tok-a2', user: { id: 'user-a' } }), {
        status: 200,
      });
    });

    const clientImpl = async (input: unknown, options: { headers?: Record<string, string> }) => {
      const auth = options.headers?.Authorization ?? '';
      const tag = (input as { tag?: string })?.tag ?? 'req';
      if (auth === 'Bearer tok-a') {
        throw { status: 401, code: 'UNAUTHORIZED', message: 'Token expired' };
      }
      return { tag, tokenUsed: auth };
    };

    const bgExports: { default?: () => void } = {};
    const req = (id: string) => {
      if (id === 'wxt/utils/define-background') {
        return { defineBackground: (fn: () => void) => fn };
      }
      if (id === '../src/client/api.js') return { listItems: clientImpl };
      if (id === '../src/auth-store.js') return authStore;
      if (id === '../src/invoke.js') return { INVOKE_MESSAGE_TYPE: 'plumbus:invoke' };
      throw new Error(`Unexpected import: ${id}`);
    };
    new Function('exports', 'require', 'browser', backgroundJs)(bgExports, req, browserMock);
    bgExports.default?.();

    const invokeBackground = (input: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        listener?.({ type: 'plumbus:invoke', messageKey: 'listItems', input }, {}, (resp) =>
          resolve(resp as Record<string, unknown>),
        );
      });

    // Caller 1 starts and suspends inside its initial storage.get returning tok-a
    const p1 = invokeBackground({ tag: 'caller1' });
    await caller1ReadStarted.promise;

    // Caller 2 completes tok-a -> tok-a2 AND clears the in-flight refresh entry
    const r2 = await invokeBackground({ tag: 'caller2' });
    expect(r2).toEqual({ ok: true, data: { tag: 'caller2', tokenUsed: 'Bearer tok-a2' } });
    expect(refreshCalls).toBe(1);
    await new Promise((r) => setTimeout(r, 0));

    // Caller 1's delayed initial read now resumes with stale tok-a
    caller1ReadGate.resolve();
    const r1 = await p1;
    expect(r1).toEqual({ ok: true, data: { tag: 'caller1', tokenUsed: 'Bearer tok-a2' } });
    expect(refreshCalls).toBe(1);
  });

  it('keeps an in-flight tok-a refresh joinable when tok-a2 starts a concurrent refresh mid-write and resolves transitive rotations', async () => {
    const authStoreFile = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });
    const backgroundFile = generateBackground({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });

    const authStoreJs = ts.transpileModule(authStoreFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const backgroundJs = ts.transpileModule(backgroundFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const backing: Record<string, unknown> = {
      plumbus_auth_token: 'tok-a',
      plumbus_auth_user: { id: 'user-a' },
    };

    type MessageListener = (
      message: unknown,
      sender: unknown,
      sendResponse: (response: unknown) => void,
    ) => unknown;
    let listener: MessageListener | null = null;
    const setA2Started = createDeferred<void>();
    const setA2Gate = createDeferred<void>();
    const fetchA2Started = createDeferred<void>();
    const fetchA2Gate = createDeferred<Response>();
    const req3Should401 = createDeferred<void>();
    const req4Should401 = createDeferred<void>();
    const seenRefreshAuth: string[] = [];

    const browserMock = {
      storage: {
        local: {
          async get(keys: string | string[]) {
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (k in backing) out[k] = backing[k];
            }
            return out;
          },
          async set(items: Record<string, unknown>) {
            // Make tok-a2 visible immediately, then suspend before storage.set resolves
            Object.assign(backing, items);
            if (items.plumbus_auth_token === 'tok-a2') {
              setA2Started.resolve();
              await setA2Gate.promise;
            }
          },
          async remove(keys: string | string[]) {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              delete backing[k];
            }
          },
        },
      },
      runtime: {
        onMessage: {
          addListener(fn: MessageListener) {
            listener = fn;
          },
        },
      },
    };

    const authStore: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    new Function('exports', 'browser', 'fetch', authStoreJs)(
      authStore,
      browserMock,
      async (_url: string, init?: { headers?: Record<string, string> }) => {
        const auth = init?.headers?.Authorization ?? '';
        seenRefreshAuth.push(auth);
        if (auth === 'Bearer tok-a') {
          return new Response(JSON.stringify({ token: 'tok-a2', user: { id: 'user-a' } }), {
            status: 200,
          });
        }
        if (auth === 'Bearer tok-a2') {
          fetchA2Started.resolve();
          return fetchA2Gate.promise;
        }
        return new Response('{}', { status: 401 });
      },
    );

    const clientImpl = async (input: unknown, options: { headers?: Record<string, string> }) => {
      const auth = options.headers?.Authorization ?? '';
      const tag = (input as { tag?: string })?.tag ?? 'req';
      if (auth === 'Bearer tok-a') {
        if (tag === 'req3') await req3Should401.promise;
        if (tag === 'req4') await req4Should401.promise;
        throw { status: 401, code: 'UNAUTHORIZED', message: 'Token expired' };
      }
      if (tag === 'reqA2' && auth === 'Bearer tok-a2') {
        throw { status: 401, code: 'UNAUTHORIZED', message: 'Token A2 expired' };
      }
      return { tag, tokenUsed: auth };
    };

    const bgExports: { default?: () => void } = {};
    const req = (id: string) => {
      if (id === 'wxt/utils/define-background') {
        return { defineBackground: (fn: () => void) => fn };
      }
      if (id === '../src/client/api.js') return { listItems: clientImpl };
      if (id === '../src/auth-store.js') return authStore;
      if (id === '../src/invoke.js') return { INVOKE_MESSAGE_TYPE: 'plumbus:invoke' };
      throw new Error(`Unexpected import: ${id}`);
    };
    new Function('exports', 'require', 'browser', backgroundJs)(bgExports, req, browserMock);
    bgExports.default?.();

    const invokeBackground = (input: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        listener?.({ type: 'plumbus:invoke', messageKey: 'listItems', input }, {}, (resp) =>
          resolve(resp as Record<string, unknown>),
        );
      });

    // Launch req1, req3, req4 while storage still holds tok-a
    const p1 = invokeBackground({ tag: 'req1' });
    const p3 = invokeBackground({ tag: 'req3' });
    const p4 = invokeBackground({ tag: 'req4' });

    // Wait until tok-a -> tok-a2 is suspended mid-storage.set (backing already has tok-a2)
    await setA2Started.promise;

    // A request using already-visible tok-a2 starts a concurrent tok-a2 -> tok-a3 refresh
    const pA2 = invokeBackground({ tag: 'reqA2' });
    await fetchA2Started.promise;

    // Staggered 401 for tok-a arrives while tok-a's flight is still mid-write AND tok-a2's flight is active
    req3Should401.resolve();
    await new Promise((r) => setTimeout(r, 10));

    // Complete tok-a -> tok-a2 write, then complete tok-a2 -> tok-a3 refresh
    setA2Gate.resolve();
    fetchA2Gate.resolve(
      new Response(JSON.stringify({ token: 'tok-a3', user: { id: 'user-a' } }), { status: 200 }),
    );

    const [r1, r3, rA2] = await Promise.all([p1, p3, pA2]);
    expect(r1).toEqual({ ok: true, data: { tag: 'req1', tokenUsed: 'Bearer tok-a2' } });
    expect(r3).toEqual({ ok: true, data: { tag: 'req3', tokenUsed: 'Bearer tok-a2' } });
    expect(rA2).toEqual({ ok: true, data: { tag: 'reqA2', tokenUsed: 'Bearer tok-a3' } });

    // Even after both tok-a -> tok-a2 and tok-a2 -> tok-a3 finish, a late tok-a 401 resolves transitively to tok-a3
    req4Should401.resolve();
    const r4 = await p4;
    expect(r4).toEqual({ ok: true, data: { tag: 'req4', tokenUsed: 'Bearer tok-a3' } });
    expect(seenRefreshAuth).toEqual(['Bearer tok-a', 'Bearer tok-a2']);
  });

  it('does not let a retrying 401 clear storage or cancel an active downstream tok-a2 -> tok-a3 refresh', async () => {
    const authStoreFile = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });
    const backgroundFile = generateBackground({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });

    const authStoreJs = ts.transpileModule(authStoreFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const backgroundJs = ts.transpileModule(backgroundFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const backing: Record<string, unknown> = {
      plumbus_auth_token: 'tok-a',
      plumbus_auth_user: { id: 'user-a' },
    };

    type MessageListener = (
      message: unknown,
      sender: unknown,
      sendResponse: (response: unknown) => void,
    ) => unknown;
    let listener: MessageListener | null = null;

    const req1RetryStarted = createDeferred<void>();
    const req1RetryGate = createDeferred<void>();
    const fetchA2Started = createDeferred<void>();
    const fetchA2Gate = createDeferred<Response>();
    const seenRefreshAuth: string[] = [];

    const browserMock = {
      storage: {
        local: {
          async get(keys: string | string[]) {
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (k in backing) out[k] = backing[k];
            }
            return out;
          },
          async set(items: Record<string, unknown>) {
            Object.assign(backing, items);
          },
          async remove(keys: string | string[]) {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              delete backing[k];
            }
          },
        },
      },
      runtime: {
        onMessage: {
          addListener(fn: MessageListener) {
            listener = fn;
          },
        },
      },
    };

    const authStore: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    new Function('exports', 'browser', 'fetch', authStoreJs)(
      authStore,
      browserMock,
      async (_url: string, init?: { headers?: Record<string, string> }) => {
        const auth = init?.headers?.Authorization ?? '';
        seenRefreshAuth.push(auth);
        if (auth === 'Bearer tok-a') {
          return new Response(JSON.stringify({ token: 'tok-a2', user: { id: 'user-a' } }), {
            status: 200,
          });
        }
        if (auth === 'Bearer tok-a2') {
          fetchA2Started.resolve();
          return fetchA2Gate.promise;
        }
        return new Response('{}', { status: 401 });
      },
    );

    const clientImpl = async (input: unknown, options: { headers?: Record<string, string> }) => {
      const auth = options.headers?.Authorization ?? '';
      const tag = (input as { tag?: string })?.tag ?? 'req';
      if (tag === 'req1' && auth === 'Bearer tok-a') {
        throw { status: 401, code: 'UNAUTHORIZED', message: 'Token A expired' };
      }
      if (tag === 'req1' && auth === 'Bearer tok-a2') {
        req1RetryStarted.resolve();
        await req1RetryGate.promise;
        throw { status: 401, code: 'UNAUTHORIZED', message: 'Token A2 expired' };
      }
      if (tag === 'req2' && auth === 'Bearer tok-a2') {
        throw { status: 401, code: 'UNAUTHORIZED', message: 'Token A2 expired' };
      }
      return { tag, tokenUsed: auth };
    };

    const bgExports: { default?: () => void } = {};
    const req = (id: string) => {
      if (id === 'wxt/utils/define-background') {
        return { defineBackground: (fn: () => void) => fn };
      }
      if (id === '../src/client/api.js') return { listItems: clientImpl };
      if (id === '../src/auth-store.js') return authStore;
      if (id === '../src/invoke.js') return { INVOKE_MESSAGE_TYPE: 'plumbus:invoke' };
      throw new Error(`Unexpected import: ${id}`);
    };
    new Function('exports', 'require', 'browser', backgroundJs)(bgExports, req, browserMock);
    bgExports.default?.();

    const invokeBackground = (input: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        listener?.({ type: 'plumbus:invoke', messageKey: 'listItems', input }, {}, (resp) =>
          resolve(resp as Record<string, unknown>),
        );
      });

    // req1 refreshes tok-a -> tok-a2 and pauses while retrying with tok-a2
    const p1 = invokeBackground({ tag: 'req1' });
    await req1RetryStarted.promise;

    // req2 starts with tok-a2, gets 401, and starts an in-flight tok-a2 -> tok-a3 refresh
    const p2 = invokeBackground({ tag: 'req2' });
    await fetchA2Started.promise;

    // req1's retry with tok-a2 now fails 401 -> calls clearAuthIfToken('tok-a2')
    // It MUST NOT clear storage or cancel the in-flight tok-a2 -> tok-a3 refresh
    req1RetryGate.resolve();
    const r1 = await p1;
    expect(r1).toEqual({
      ok: false,
      error: { code: 'UNAUTHORIZED', message: 'Token A2 expired', status: 401 },
    });
    expect(await authStore.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-a2' });

    // Downstream tok-a2 -> tok-a3 refresh completes cleanly with tok-a3 stored and req2 succeeding
    fetchA2Gate.resolve(
      new Response(JSON.stringify({ token: 'tok-a3', user: { id: 'user-a' } }), { status: 200 }),
    );
    const r2 = await p2;
    expect(r2).toEqual({ ok: true, data: { tag: 'req2', tokenUsed: 'Bearer tok-a3' } });
    expect(await authStore.getAuthState?.()).toEqual({
      status: 'authenticated',
      token: 'tok-a3',
      user: { id: 'user-a' },
    });
    expect(seenRefreshAuth).toEqual(['Bearer tok-a', 'Bearer tok-a2']);
  });

  it('bumps authGeneration when a rejected refresh clears storage so a delayed initial storage read returns AUTH_EXPIRED without a duplicate refresh', async () => {
    const authStoreFile = generateAuthStore({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });
    const backgroundFile = generateBackground({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
    });

    const authStoreJs = ts.transpileModule(authStoreFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const backgroundJs = ts.transpileModule(backgroundFile.content, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;

    const createDeferred = <T>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const backing: Record<string, unknown> = {
      plumbus_auth_token: 'tok-a',
      plumbus_auth_user: { id: 'user-a' },
    };

    type MessageListener = (
      message: unknown,
      sender: unknown,
      sendResponse: (response: unknown) => void,
    ) => unknown;
    let listener: MessageListener | null = null;
    let fullReadCount = 0;
    const caller1ReadStarted = createDeferred<void>();
    const caller1ReadGate = createDeferred<void>();
    let refreshCalls = 0;

    const browserMock = {
      storage: {
        local: {
          async get(keys: string | string[]) {
            const list = Array.isArray(keys) ? keys : [keys];
            const snapshot: Record<string, unknown> = {};
            for (const k of list) {
              if (k in backing) snapshot[k] = backing[k];
            }
            const isFullRead =
              list.includes('plumbus_auth_token') && list.includes('plumbus_auth_user');
            if (isFullRead) {
              fullReadCount += 1;
              if (fullReadCount === 1) {
                caller1ReadStarted.resolve();
                await caller1ReadGate.promise;
                return snapshot;
              }
            }
            return snapshot;
          },
          async set(items: Record<string, unknown>) {
            Object.assign(backing, items);
          },
          async remove(keys: string | string[]) {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              delete backing[k];
            }
          },
        },
      },
      runtime: {
        onMessage: {
          addListener(fn: MessageListener) {
            listener = fn;
          },
        },
      },
    };

    const authStore: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
    new Function('exports', 'browser', 'fetch', authStoreJs)(authStore, browserMock, async () => {
      refreshCalls += 1;
      return new Response('{}', { status: 401 });
    });

    const clientImpl = async () => {
      throw { status: 401, code: 'UNAUTHORIZED', message: 'Token expired' };
    };

    const bgExports: { default?: () => void } = {};
    const req = (id: string) => {
      if (id === 'wxt/utils/define-background') {
        return { defineBackground: (fn: () => void) => fn };
      }
      if (id === '../src/client/api.js') return { listItems: clientImpl };
      if (id === '../src/auth-store.js') return authStore;
      if (id === '../src/invoke.js') return { INVOKE_MESSAGE_TYPE: 'plumbus:invoke' };
      throw new Error(`Unexpected import: ${id}`);
    };
    new Function('exports', 'require', 'browser', backgroundJs)(bgExports, req, browserMock);
    bgExports.default?.();

    const invokeBackground = (input: unknown) =>
      new Promise<Record<string, unknown>>((resolve) => {
        listener?.({ type: 'plumbus:invoke', messageKey: 'listItems', input }, {}, (resp) =>
          resolve(resp as Record<string, unknown>),
        );
      });

    const expectedExpired = {
      ok: false,
      error: {
        code: 'AUTH_EXPIRED',
        message: 'Session expired — log in again',
        status: 401,
      },
    };

    // Caller 1 starts and suspends inside its initial storage.get returning tok-a
    const p1 = invokeBackground({ tag: 'caller1' });
    await caller1ReadStarted.promise;

    // Caller 2's refresh for tok-a receives 401, clears storage, and bumps authGeneration
    const r2 = await invokeBackground({ tag: 'caller2' });
    expect(r2).toEqual(expectedExpired);
    expect(refreshCalls).toBe(1);
    expect(await authStore.getAuthState?.()).toEqual({ status: 'anonymous' });
    await new Promise((r) => setTimeout(r, 0));

    // Caller 1 resumes with its stale tok-a snapshot -> returns AUTH_EXPIRED with ZERO duplicate refresh calls
    caller1ReadGate.resolve();
    const r1 = await p1;
    expect(r1).toEqual(expectedExpired);
    expect(refreshCalls).toBe(1);
  });
});

describe('generateInvoke', () => {
  it('returns TRANSPORT_ERROR when sendMessage rejects', () => {
    const file = generateInvoke();
    expect(file.content).toContain("code: 'TRANSPORT_ERROR'");
    expect(file.content).toMatch(/try \{\s*raw = await browser\.runtime\.sendMessage/s);
  });
});

describe('generateContent', () => {
  it('uses WXT 0.20 content-script helper and runtime registration', () => {
    const file = generateContent();
    expect(file.content).toContain('wxt/utils/define-content-script');
    expect(file.content).toContain("registration: 'runtime'");
    expect(file.content).toContain('matches: []');
  });
});

describe('generatePopupFiles', () => {
  it('imports src modules from popup depth and JSON-encodes login URL', () => {
    const files = generatePopupFiles({
      config: {
        appName: 'Demo',
        apiBaseUrl: 'https://api.example.com',
        registryEntries: [],
        sampleMessageKey: 'listItems',
      },
      capabilities: [makeCap()],
      flows: [],
    });
    const app = files.find((f) => f.path === 'entrypoints/popup/App.tsx');
    expect(app?.content).toContain("from '../../src/auth-store.js'");
    expect(app?.content).toContain('fetch("https://api.example.com/api/auth/login"');
    expect(app?.content).not.toMatch(/fetch\(`https:\/\//);
  });

  it('escapes braces in JSX app title', () => {
    const files = generatePopupFiles({
      config: {
        appName: 'Acme {Beta}',
        apiBaseUrl: 'https://api.example.com',
        registryEntries: [],
      },
      capabilities: [],
      flows: [],
    });
    const app = files.find((f) => f.path === 'entrypoints/popup/App.tsx');
    expect(app?.content).toContain('<h1>Acme &lbrace;Beta&rbrace;</h1>');
    const html = files.find((f) => f.path === 'entrypoints/popup/index.html');
    expect(html?.content).toContain('<title>Acme {Beta}</title>');
  });
});

describe('generatePackageJson', () => {
  it('omits firefox scripts when --browser chrome', () => {
    const file = generatePackageJson({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      browsers: ['chrome'],
      registryEntries: [],
    });
    expect(file.content).toContain('"dev:chrome"');
    expect(file.content).not.toContain('dev:firefox');
    expect(file.content).toContain('postinstall');
  });

  it('defaults dev to firefox when firefox-only', () => {
    const file = generatePackageJson({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      browsers: ['firefox'],
      registryEntries: [],
    });
    expect(file.content).toContain('"dev": "wxt -b firefox"');
    expect(file.content).not.toContain('dev:chrome');
  });
});

describe('registry ↔ client cross-file resolution', () => {
  it('every registry exportName exists on generated client module', () => {
    const caps = [
      makeCap(),
      makeCap({ name: 'get-item', kind: 'query', input: z.object({ id: z.string() }) }),
    ];
    const flows = [{ name: 'sync', domain: 'flows', startPath: '/api/sync/request-sync' }];
    const clientCode = generateClientModule(caps, [...flows, { name: 'internalOnly' }], {
      baseUrl: 'https://api.example.com',
    });
    expect(clientCode).not.toContain('startInternalOnly');

    const registryEntries = [
      ...caps.map((c) => ({
        messageKey: capabilityClientFnName(c),
        exportName: capabilityClientFnName(c),
      })),
      {
        messageKey: flowTriggerFnName(flows[0]),
        exportName: flowTriggerFnName(flows[0]),
      },
    ];

    const bg = generateBackground({
      appName: 'Demo',
      apiBaseUrl: 'https://api.example.com',
      registryEntries,
    }).content;

    for (const entry of registryEntries) {
      expect(clientCode).toContain(`export async function ${entry.exportName}`);
      expect(bg).toContain(`client.${entry.exportName}`);
    }
  });
});

describe('generateBrowserExtensionScaffold', () => {
  it('emits expected shell paths', () => {
    const files = generateBrowserExtensionScaffold({
      config: {
        appName: 'Demo',
        apiBaseUrl: 'https://api.example.com',
        registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
        sampleMessageKey: 'listItems',
      },
      capabilities: [makeCap()],
      flows: [],
    });
    const paths = files.map((f) => f.path);
    expect(paths).toContain('wxt.config.ts');
    expect(paths).toContain('entrypoints/background.ts');
    expect(paths).toContain('src/auth-store.ts');
    expect(paths).toContain('entrypoints/popup/App.tsx');
  });

  it('popup sample uses registry messageKey for zero-input invoke', () => {
    const files = generateBrowserExtensionScaffold({
      config: {
        appName: 'Demo',
        apiBaseUrl: 'https://api.example.com',
        registryEntries: [{ messageKey: 'listItems', exportName: 'listItems' }],
        sampleMessageKey: 'listItems',
      },
      capabilities: [makeCap()],
      flows: [],
    });
    const app = files.find((f) => f.path === 'entrypoints/popup/App.tsx');
    expect(app?.content).toContain('invoke("listItems", {})');
    expect(app?.content).not.toContain('Edit inputs');
  });
});
