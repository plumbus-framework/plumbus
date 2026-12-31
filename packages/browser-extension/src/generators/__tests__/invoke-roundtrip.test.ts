import type { CapabilityContract } from '@plumbus/core';
import { generateClientModule } from '@plumbus/ui';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { generateAuthStore, generateClientAuth } from '../auth-store.js';
import { generateBackground } from '../background.js';
import { generateInvoke } from '../invoke.js';

function createExtension(fetch: typeof globalThis.fetch, remove = vi.fn()) {
  const config = {
    appName: 'Demo',
    apiBaseUrl: 'https://api.example.com',
    registryEntries: [{ messageKey: 'saveItem', exportName: 'saveItem' }],
  };
  const cap: CapabilityContract = {
    name: 'saveItem',
    domain: 'items',
    kind: 'action',
    input: z.object({}),
    output: z.void(),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => {},
  };
  type Listener = (message: unknown, sender: unknown, reply: (value: unknown) => void) => void;
  let listener: Listener;
  const storage: Record<string, unknown> = { plumbus_auth_token: 'first' };
  const browser = {
    storage: {
      local: {
        get: async () => ({ ...storage }),
        remove: async (keys: string[]) => {
          remove(keys);
          for (const key of keys) delete storage[key];
        },
        set: async (next: object) => Object.assign(storage, next),
      },
    },
    runtime: {
      onMessage: {
        addListener: (fn: Listener) => {
          listener = fn;
        },
      },
      // Chrome's JSON transport drops properties whose values are undefined.
      sendMessage: (message: unknown) =>
        new Promise((resolve) => {
          listener(message, {}, (reply) => resolve(JSON.parse(JSON.stringify(reply))));
        }),
    },
  };
  function load(source: string, imports: Record<string, unknown> = {}) {
    const js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, any> = {};
    new Function('exports', 'require', 'browser', 'fetch', js)(
      exports,
      (id: string) => imports[id],
      browser,
      fetch,
    );
    return exports;
  }
  const invoke = load(generateInvoke().content);
  const client = load(
    generateClientModule([cap], [], {
      baseUrl: config.apiBaseUrl,
      authModuleImport: './auth.js',
    }),
    { './auth.js': load(generateClientAuth().content) },
  );
  load(generateBackground(config).content, {
    'wxt/utils/define-background': { defineBackground: (start: () => void) => start() },
    '../src/client/api.js': client,
    '../src/auth-store.js': load(generateAuthStore(config).content),
    '../src/invoke.js': invoke,
  });
  return invoke.invoke;
}

describe('extension message serialization', () => {
  it.each([
    false,
    true,
  ])('keeps a void result successful across JSON (refresh=%s)', async (refresh) => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    if (refresh) {
      fetch
        .mockResolvedValueOnce(Response.json({ error: { message: 'Expired' } }, { status: 401 }))
        .mockResolvedValueOnce(Response.json({ token: 'second' }));
    }
    fetch.mockResolvedValueOnce(Response.json({}));
    const invoke = createExtension(fetch);
    await expect(invoke('saveItem', {})).resolves.toEqual({ ok: true, data: null });
    expect(fetch).toHaveBeenCalledTimes(refresh ? 3 : 1);
    expect(fetch).toHaveBeenLastCalledWith(
      'https://api.example.com/api/items/save-item',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: refresh ? 'Bearer second' : 'Bearer first',
        }),
      }),
    );
  });

  it.each([401, 403])('clears auth only for a second 401 on retry (status=%i)', async (status) => {
    const remove = vi.fn();
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({}, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ token: 'second' }))
      .mockResolvedValueOnce(
        Response.json({ error: { code: 'denied', message: 'Denied' } }, { status }),
      );
    const invoke = createExtension(fetch, remove);
    await expect(invoke('saveItem', {})).resolves.toEqual({
      ok: false,
      error: { status, code: 'denied', message: 'Denied' },
    });
    // Refresh also drops stale profile metadata. Only a second 401 clears the new token.
    const removedTokens = remove.mock.calls.filter(([keys]) => keys.includes('plumbus_auth_token'));
    expect(removedTokens).toHaveLength(status === 401 ? 1 : 0);
  });

  it('preserves HTTP errors through JSON', async () => {
    const invoke = createExtension(async () =>
      Response.json({ error: { code: 'forbidden', message: 'Denied' } }, { status: 403 }),
    );
    await expect(invoke('saveItem', {})).resolves.toEqual({
      ok: false,
      error: { status: 403, code: 'forbidden', message: 'Denied' },
    });
  });
});
