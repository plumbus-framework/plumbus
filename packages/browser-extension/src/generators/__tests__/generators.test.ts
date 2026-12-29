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
    expect(file.content).toContain('let refreshInFlight');
    expect(file.content).toContain('let refreshInFlightToken');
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

  it('rechecks authGeneration after await readToken() when clearAuth() or setAuthToken() runs mid-read', async () => {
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
      suspendOnReadTokenCall: number,
      fetchImpl: (url: string, init?: { headers?: Record<string, string> }) => Promise<Response>,
    ) => {
      const backing: Record<string, unknown> = {
        plumbus_auth_token: 'tok-a',
        plumbus_auth_user: { id: 'user-a' },
      };
      let readTokenCalls = 0;
      const readTokenStarted = createDeferred<void>();
      const readTokenGate = createDeferred<Record<string, unknown>>();

      const browserMock = {
        storage: {
          local: {
            async get(keys: string | string[]) {
              const list = Array.isArray(keys) ? keys : [keys];
              const isReadToken = list.length === 1 && list[0] === 'plumbus_auth_token';
              if (isReadToken) {
                readTokenCalls += 1;
                if (readTokenCalls === suspendOnReadTokenCall) {
                  readTokenStarted.resolve();
                  return readTokenGate.promise;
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
      return { store, readTokenStarted, readTokenGate };
    };

    // Case 1: clearAuth() runs while the 2nd await readToken() (post-json, pre-setAuthToken) is suspended
    const h1 = makeHarness(
      2,
      async () =>
        new Response(JSON.stringify({ token: 'tok-a-rotated', user: { id: 'user-a' } }), {
          status: 200,
        }),
    );
    const refresh1 = h1.store.refreshAuth?.();
    await h1.readTokenStarted.promise;
    await h1.store.clearAuth?.();
    // Resolve the suspended readToken() with the stale pre-clear token snapshot
    h1.readTokenGate.resolve({ plumbus_auth_token: 'tok-a' });
    expect(await refresh1).toEqual({ status: 'anonymous' });
    expect(await h1.store.getAuthState?.()).toEqual({ status: 'anonymous' });
    expect(await h1.store.authHeaders?.()).toEqual({});

    // Case 2: setAuthToken('tok-b') runs while the 1st await readToken() (post-fetch 401, pre-clearAuth) is suspended
    const h2 = makeHarness(1, async () => new Response('{}', { status: 401 }));
    const refresh2 = h2.store.refreshAuth?.();
    await h2.readTokenStarted.promise;
    await h2.store.setAuthToken?.('tok-b', { id: 'user-b' });
    // Resolve the suspended readToken() with the stale pre-switch token snapshot
    h2.readTokenGate.resolve({ plumbus_auth_token: 'tok-a' });
    expect(await refresh2).toEqual({
      status: 'authenticated',
      token: 'tok-b',
      user: { id: 'user-b' },
    });
    expect(await h2.store.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });

    // Case 3: setAuthToken('tok-b') runs while the 2nd await readToken() (post-json 200, pre-setAuthToken) is suspended
    const h3 = makeHarness(
      2,
      async () =>
        new Response(JSON.stringify({ token: 'tok-a-rotated', user: { id: 'user-a' } }), {
          status: 200,
        }),
    );
    const refresh3 = h3.store.refreshAuth?.();
    await h3.readTokenStarted.promise;
    await h3.store.setAuthToken?.('tok-b', { id: 'user-b' });
    h3.readTokenGate.resolve({ plumbus_auth_token: 'tok-a' });
    expect(await refresh3).toEqual({
      status: 'authenticated',
      token: 'tok-b',
      user: { id: 'user-b' },
    });
    expect(await h3.store.authHeaders?.()).toEqual({ Authorization: 'Bearer tok-b' });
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
    const flows = [{ name: 'sync', domain: 'flows' }];
    const clientCode = generateClientModule(caps, flows, { baseUrl: 'https://api.example.com' });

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
