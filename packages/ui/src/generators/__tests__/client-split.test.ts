import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CapabilityContract } from '@plumbus/core';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { generateAuthModule } from '../auth-generator.js';
import {
  generateClientModule,
  generateHooksModule,
  generateSplitClientFiles,
  generateSplitHooksFiles,
  generateTypedClient,
} from '../client-generator.js';

function cap(
  name: string,
  kind: CapabilityContract['kind'],
  domain = 'billing',
): CapabilityContract {
  return {
    name,
    kind,
    domain,
    input: z.object({ id: z.string() }),
    output: z.object({ ok: z.boolean() }),
    effects: { data: [], events: [], external: [], ai: false },
    exposeAs: ['api'],
    handler: async () => ({ ok: true }),
  } as CapabilityContract;
}

const getInvoice = cap('getInvoice', 'query');
const approveRefund = cap('approveRefund', 'action');
const trackEvent = cap('trackEvent', 'action', 'analytics');
const capabilities = [getInvoice, cap('listInvoices', 'query'), approveRefund, trackEvent];
const flows = [
  { name: 'refundReview', domain: 'billing', startPath: '/api/flows/billing/refund-review' },
];

const valueExports = (code: string) =>
  [...code.matchAll(/^export (?:async )?function (\w+)|^export \{ (\w+) \}/gm)]
    .map((m) => m[1] ?? m[2])
    .sort();
const file = (files: Array<{ path: string; content: string }>, p: string) =>
  files.find((f) => f.path === p)?.content ?? '';

describe('dedupeQueries', () => {
  it('is off by default: no shared-request code in the client', () => {
    expect(generateClientModule(capabilities, flows)).not.toContain('sharedQuery');
  });

  it('shares concurrent GETs including callers with AbortSignals, and never a POST', () => {
    const config = { dedupeQueries: true };
    const get = generateTypedClient(getInvoice, config);
    expect(get).toContain('return sharedQuery(');
    expect(get).toContain('options?.signal');
    expect(generateTypedClient(approveRefund, config)).not.toContain('sharedQuery(');
    // Any change clears all in-flight shared queries globally so later ones go to the server.
    expect(generateTypedClient(approveRefund, config)).toContain('forgetSharedQueries();');
    expect(generateTypedClient(trackEvent, config)).toContain('forgetSharedQueries();');
    expect(generateTypedClient(getInvoice, config)).not.toContain('forgetSharedQueries');
    const module = generateClientModule(capabilities, flows, config);
    expect(module.match(/function sharedQuery</g)).toHaveLength(1);
    expect(module).toContain('structuredClone(value)');
    expect(module).toContain('function forgetSharedQueries(): void {');
    expect(module).not.toContain('urlPath.startsWith');
  });

  it('shares POST query capabilities without calling forgetSharedQueries', () => {
    const postQuery: CapabilityContract = {
      name: 'searchInvoices',
      kind: 'query',
      domain: 'billing',
      input: z.object({ ids: z.array(z.string()) }),
      output: z.object({ items: z.array(z.string()) }),
      effects: { data: [], events: [], external: [], ai: false },
      exposeAs: ['api'],
      api: { method: 'POST' },
      handler: async () => ({ items: [] }),
    };
    const config = { dedupeQueries: true };
    const code = generateTypedClient(postQuery, config);
    expect(code).toContain('return sharedQuery(');
    expect(code).toContain('POST /api/billing/search-invoices');
    expect(code).not.toContain('forgetSharedQueries');
    const split = generateSplitClientFiles([...capabilities, postQuery], flows, config);
    const mod = file(split, 'lib/client/searchInvoices.ts');
    expect(mod).toContain('sharedQuery');
    expect(mod).not.toContain('forgetSharedQueries');
  });
});

describe('generateSplitClientFiles', () => {
  const files = generateSplitClientFiles(capabilities, flows);

  it('keeps lib/client.ts exporting the same names as the single-file client', () => {
    expect(valueExports(file(files, 'lib/client.ts'))).toEqual(
      valueExports(generateClientModule(capabilities, flows)),
    );
  });

  it('puts each endpoint in its own module and marks the folder side-effect free', () => {
    expect(file(files, 'lib/client/getInvoice.ts')).toContain('export async function getInvoice(');
    expect(file(files, 'lib/client/getInvoice.ts')).not.toContain('listInvoices');
    expect(file(files, 'lib/client/startRefundReview.ts')).toContain(
      'export async function startRefundReview(',
    );
    expect(JSON.parse(file(files, 'lib/client/package.json'))).toEqual({ sideEffects: false });
  });

  it('imports auth one folder up, and honours a .js import extension', () => {
    expect(file(files, 'lib/client/_runtime.ts')).toContain('from "../auth"');
    const js = generateSplitClientFiles(capabilities, flows, {
      authModuleImport: './auth.js',
      importExtension: '.js',
    });
    expect(file(js, 'lib/client/_runtime.ts')).toContain('from "../auth.js"');
    expect(file(js, 'lib/client/getInvoice.ts')).toContain('from "./_types.js"');
    expect(file(js, 'lib/client.ts')).toContain('from "./client/getInvoice.js"');
  });

  it('covers the same surface as the single-file client: API capabilities, routed flows', () => {
    const internal = { ...cap('reindex', 'action'), exposeAs: [] } as CapabilityContract;
    const handler = cap('onPaid', 'eventHandler');
    const split = generateSplitClientFiles(
      [...capabilities, internal, handler],
      [...flows, { name: 'nightlyClose', domain: 'billing' }],
    );
    const paths = split.map((f) => f.path);
    expect(paths).not.toContain('lib/client/reindex.ts');
    expect(paths).not.toContain('lib/client/onPaid.ts');
    expect(paths).not.toContain('lib/client/startNightlyClose.ts');
    expect(file(split, 'lib/client/_types.ts')).not.toContain('ReindexInput');
    const hooks = generateSplitHooksFiles([...capabilities, internal, handler]).map((f) => f.path);
    expect(hooks).not.toContain('hooks/generated/useReindex.ts');
    expect(hooks).not.toContain('hooks/generated/useOnPaid.ts');
  });

  it('keeps envelope unwrapping, idempotency keys and keepalive in split modules', () => {
    const runtime = file(files, 'lib/client/_runtime.ts');
    expect(runtime).toContain('export function unwrapEnvelope<T>');
    expect(runtime).toContain('export function withIdempotencyKey(');
    expect(runtime).toContain('export function clientIdempotencyKey(');
    expect(runtime).toContain('export function plumbusRequestIdOf(');
    const refund = file(files, 'lib/client/approveRefund.ts');
    expect(refund).toContain('withIdempotencyKey(options?.headers)');
    expect(refund).toContain('keepalive: options?.keepalive');
    expect(refund).toContain('return unwrapEnvelope<ApproveRefundOutput>(');
    expect(file(files, 'lib/client/getInvoice.ts')).not.toContain('withIdempotencyKey');
    expect(file(files, 'lib/client/startRefundReview.ts')).toContain(
      'clientFetchInit("POST", withIdempotencyKey(options?.headers))',
    );
  });

  it('imports sharedQuery into query modules and forgetSharedQueries into changes', () => {
    const shared = generateSplitClientFiles(capabilities, flows, { dedupeQueries: true });
    expect(file(shared, 'lib/client/getInvoice.ts')).toContain(
      'import { clientFetchInit, plumbusRequestIdOf, unwrapEnvelope, sharedQuery }',
    );
    expect(file(shared, 'lib/client/approveRefund.ts')).toContain(
      'import { clientFetchInit, plumbusRequestIdOf, unwrapEnvelope, withIdempotencyKey, forgetSharedQueries }',
    );
    expect(file(shared, 'lib/client/startRefundReview.ts')).toContain('forgetSharedQueries();');
  });
});

describe('generateSplitHooksFiles', () => {
  const files = generateSplitHooksFiles(capabilities);

  it('keeps hooks/hooks.ts exporting the same names as the single-file hooks', () => {
    expect(valueExports(file(files, 'hooks/hooks.ts'))).toEqual(
      valueExports(generateHooksModule(capabilities)),
    );
  });

  it('imports only what each hook uses, and its client function module directly', () => {
    expect(file(files, 'hooks/generated/useApproveRefund.ts')).toContain(
      'import { useState, useCallback, useRef } from "react";',
    );
    expect(file(files, 'hooks/generated/useGetInvoice.ts')).toContain(
      'import { useState, useEffect, useRef } from "react";',
    );
    expect(file(files, 'hooks/generated/useGetInvoice.ts')).toContain(
      'from "../../lib/client/getInvoice"',
    );
    expect(JSON.parse(file(files, 'hooks/generated/package.json'))).toEqual({ sideEffects: false });
  });

  it('guards sharedQuery cleanup against deleting a newer in-flight request', () => {
    const clientFiles = generateSplitClientFiles(capabilities, flows, { dedupeQueries: true });
    expect(file(clientFiles, 'lib/client/_runtime.ts')).toContain(
      'if (inFlightQueries.get(partitioned) === request) inFlightQueries.delete(partitioned);',
    );
  });
});

describe('clearQueryCache export', () => {
  it('exists only with the TTL cache, so a capability of that name still works with dedupeQueries', () => {
    const clear = {
      ...(capabilities[1] as (typeof capabilities)[number]),
      name: 'clearQueryCache',
    };
    const all = [...capabilities, clear];
    const barrel = (config: { dedupeQueries?: boolean; queryCacheTtlMs?: number }) =>
      file(generateSplitClientFiles(capabilities, flows, config), 'lib/client.ts');
    expect(barrel({ dedupeQueries: true })).not.toContain('clearQueryCache');
    expect(barrel({ queryCacheTtlMs: 1000 })).toContain('export { clearQueryCache }');
    expect(generateClientModule(capabilities, flows, { queryCacheTtlMs: 1000 })).toContain(
      'as clearQueryCache',
    );
    const single = generateClientModule(all, flows, { dedupeQueries: true });
    expect(single.match(/export .*clearQueryCache/g)).toHaveLength(1);
    // Names a capability cannot have: generated function names never start with an underscore.
    for (const name of ['getStoredToken', 'registerQueryCacheInvalidator', 'authModule']) {
      const client = generateClientModule([...capabilities, { ...clear, name }], flows, {
        dedupeQueries: true,
      });
      expect(client.match(new RegExp(`(?:function|const|as) ${name}\\b`, 'g')), name).toHaveLength(
        1,
      );
    }
  });
});

describe('split output compiles', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'plumbus-split-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('type-checks the split client and hooks, and a consumer of the barrels', () => {
    const all = [
      ...generateSplitClientFiles(capabilities, flows, { dedupeQueries: true }),
      ...generateSplitHooksFiles(capabilities),
      {
        path: 'lib/auth.ts',
        content: [
          'export function getAuthHeaders(): Record<string, string> { return {}; }',
          'export function csrfHeaders(_method: string): Record<string, string> { return {}; }',
          '',
        ].join('\n'),
      },
      { path: 'stubs/sonner.ts', content: 'export const toast = { error(_m: string) {} };\n' },
      {
        path: 'consumer.ts',
        content: [
          'import { clientIdempotencyKey, getInvoice, isPlumbusApiError, plumbusRequestIdOf, startRefundReview, type GetInvoiceOutput } from "./lib/client";',
          'import { useApproveRefund, useGetInvoice } from "./hooks/hooks";',
          'export const used: unknown[] = [clientIdempotencyKey, getInvoice, isPlumbusApiError, plumbusRequestIdOf, startRefundReview, useApproveRefund, useGetInvoice];',
          'export type Out = GetInvoiceOutput;',
        ].join('\n'),
      },
    ];
    for (const f of all) {
      mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true });
      writeFileSync(path.join(dir, f.path), f.content);
    }
    const program = ts.createProgram(
      all.filter((f) => f.path.endsWith('.ts')).map((f) => path.join(dir, f.path)),
      {
        strict: true,
        noEmit: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
        baseUrl: dir,
        paths: { sonner: ['stubs/sonner.ts'] },
        typeRoots: [path.resolve('node_modules/@types')],
        types: ['react'],
        skipLibCheck: true,
      },
    );
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    expect(diagnostics).toEqual([]);
  });
});

describe('shared GETs at runtime', () => {
  async function loadClient(authTransport: 'session' | 'bearer' = 'session', browser = true) {
    const code = generateClientModule(capabilities, flows, { dedupeQueries: true, authTransport });
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const calls: string[] = [];
    const signals: Array<AbortSignal | undefined> = [];
    // The credential the auth module currently holds (bearer token or session CSRF token).
    const auth = { token: null as string | null };
    const fetch = async (
      url: string,
      init: { method: string; headers: Record<string, string>; signal?: AbortSignal },
    ) => {
      calls.push(`${init.method} ${url}`);
      signals.push(init.signal);
      const at = calls.length;
      // Bearer: the Authorization header; session: whoever the cookie names when it is sent.
      const caller = init.headers.Authorization ?? `session ${auth.token ?? 'anonymous'}`;
      await new Promise<void>((resolve, reject) => {
        if (init.signal?.aborted) {
          reject(init.signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        const timer = setTimeout(resolve, 5);
        init.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(
              init.signal?.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }),
            );
          },
          { once: true },
        );
      });
      return new Response(JSON.stringify({ ok: true, at, caller }), { status: 200 });
    };
    const exports: Record<string, any> = {};
    const invalidators = new Set<() => void>();
    const require = (id: string) =>
      id === './auth'
        ? {
            registerQueryCacheInvalidator: (clear: () => void) => {
              invalidators.add(clear);
              return () => invalidators.delete(clear);
            },
            getAuthHeaders: () => (auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
            csrfHeaders: (method: string) =>
              auth.token && method !== 'GET' ? { 'X-CSRF-Token': auth.token } : {},
          }
        : {};
    new Function('exports', 'require', 'fetch', 'window', js)(
      exports,
      require,
      fetch,
      browser ? {} : undefined,
    );
    const invalidateAuth = () => {
      for (const clear of invalidators) clear();
    };
    return { client: exports, calls, signals, auth, invalidateAuth };
  }

  it('does not share requests during server rendering (no window)', async () => {
    const { client, calls } = await loadClient('session', false);
    const signal = new AbortController().signal;
    await Promise.all([
      client.getInvoice({ id: 'ssr-1' }),
      client.getInvoice({ id: 'ssr-1' }),
      client.getInvoice({ id: 'ssr-1' }, { signal }),
    ]);
    expect(calls).toHaveLength(3);
  });

  it('drops running requests from the share when the auth module reports a change', async () => {
    const { client, calls, invalidateAuth } = await loadClient();
    const before = client.getInvoice({ id: '1' });
    invalidateAuth();
    await Promise.all([before, client.getInvoice({ id: '1' })]);
    expect(calls).toHaveLength(2);
  });

  it('drops all running shared queries on a change in another domain and on a flow start', async () => {
    const { client, calls } = await loadClient();
    await Promise.all([
      client.getInvoice({ id: '10' }),
      client.trackEvent({ id: 'evt-1' }),
      client.getInvoice({ id: '10' }),
    ]);
    expect(calls.filter((c) => c === 'GET /api/billing/get-invoice?id=10')).toHaveLength(2);
    await Promise.all([
      client.getInvoice({ id: '11' }),
      client.startRefundReview({}),
      client.getInvoice({ id: '11' }),
    ]);
    expect(calls.filter((c) => c === 'GET /api/billing/get-invoice?id=11')).toHaveLength(2);
  });

  it.each([
    'bearer',
    'session',
  ] as const)('never hands a request sent as one account to a caller after an account switch (%s)', async (transport) => {
    const { client, calls, auth } = await loadClient(transport);
    auth.token = 'user-a';
    const asA = client.getInvoice({ id: '1' });
    auth.token = 'user-b';
    const asB = client.getInvoice({ id: '1' });
    const [a, b] = await Promise.all([asA, asB]);
    expect(calls).toEqual([
      'GET /api/billing/get-invoice?id=1',
      'GET /api/billing/get-invoice?id=1',
    ]);
    const prefix = transport === 'bearer' ? 'Bearer' : 'session';
    expect(a.caller).toBe(`${prefix} user-a`);
    expect(b.caller).toBe(`${prefix} user-b`);
  });

  it('still shares concurrent GETs made with the same credentials', async () => {
    const { client, calls, auth } = await loadClient('bearer');
    auth.token = 'user-a';
    const [a, b] = await Promise.all([
      client.getInvoice({ id: '1' }),
      client.getInvoice({ id: '1' }),
    ]);
    expect(calls).toHaveLength(1);
    expect(a).toEqual(b);
  });

  it('drops requests sent with old credentials: switching back does not rejoin them', async () => {
    const { client, calls, auth } = await loadClient('bearer');
    auth.token = 'user-a';
    const first = client.getInvoice({ id: '1' });
    auth.token = 'user-b';
    const second = client.getInvoice({ id: '1' });
    auth.token = 'user-a';
    const third = client.getInvoice({ id: '1' });
    await Promise.all([first, second, third]);
    expect(calls).toHaveLength(3);
  });

  it('sends one request for concurrent identical GETs, and hands each caller its own copy', async () => {
    const { client, calls } = await loadClient();
    const [a, b] = await Promise.all([
      client.getInvoice({ id: '1' }),
      client.getInvoice({ id: '1' }),
    ]);
    expect(calls).toEqual(['GET /api/billing/get-invoice?id=1']);
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
  });

  it('does not share different inputs or a GET started after a POST', async () => {
    const { client, calls } = await loadClient();
    await Promise.all([client.getInvoice({ id: '1' }), client.getInvoice({ id: '2' })]);
    expect(calls).toHaveLength(2);
    const running = client.getInvoice({ id: '4' });
    await client.approveRefund({ id: '4' });
    await Promise.all([running, client.getInvoice({ id: '4' })]);
    expect(calls.filter((c) => c === 'GET /api/billing/get-invoice?id=4')).toHaveLength(2);
  });

  it('shares concurrent GETs carrying AbortSignals and aborts fetch only when all callers abort', async () => {
    const { client, calls, signals } = await loadClient();
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const first = client.getInvoice({ id: '3' }, { signal: ac1.signal });
    const second = client.getInvoice({ id: '3' }, { signal: ac2.signal });
    expect(calls).toHaveLength(1);

    // Aborting one caller rejects only that caller; the sibling still resolves.
    ac1.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(signals[0]?.aborted).toBe(false);
    const secondResult = await second;
    expect(secondResult.ok).toBe(true);

    // Aborting every caller aborts the underlying fetch signal.
    const ac3 = new AbortController();
    const ac4 = new AbortController();
    const third = client.getInvoice({ id: '5' }, { signal: ac3.signal });
    const fourth = client.getInvoice({ id: '5' }, { signal: ac4.signal });
    expect(calls).toHaveLength(2);
    ac3.abort();
    expect(signals[1]?.aborted).toBe(false);
    ac4.abort();
    expect(signals[1]?.aborted).toBe(true);
    await expect(third).rejects.toMatchObject({ name: 'AbortError' });
    await expect(fourth).rejects.toMatchObject({ name: 'AbortError' });

    // An already-aborted signal rejects without touching fetch.
    const pre = new AbortController();
    pre.abort();
    await expect(client.getInvoice({ id: '6' }, { signal: pre.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(calls).toHaveLength(2);
  });
});

describe.each([
  ['dedupeQueries', { dedupeQueries: true }],
  ['queryCacheTtlMs', { queryCacheTtlMs: 60_000 }],
] as const)('a query sent while a change is under way (%s)', (_name, config) => {
  /** The generated client, run against a server whose every answer waits until the test gives it. */
  function runClient() {
    const code = generateClientModule(capabilities, flows, config);
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const sent: Array<{
      url: string;
      /** The answer's headers arrive; its body arrives with `body`. */
      headers: (ok?: boolean) => void;
      body: (data: unknown) => void;
      answer: (data: unknown, ok?: boolean) => void;
      lose: () => void;
    }> = [];
    const fetch = (url: string) =>
      new Promise((resolve, reject) => {
        let body: (data: unknown) => void = () => undefined;
        const arrived = new Promise((done) => {
          body = done;
        });
        const headers = (ok = true) =>
          resolve({ ok, status: ok ? 200 : 409, headers: new Headers(), json: () => arrived });
        sent.push({
          url,
          headers,
          body,
          answer: (data, ok = true) => {
            headers(ok);
            body(ok ? { data } : { error: { message: 'no' } });
          },
          lose: () => reject(new TypeError('network')),
        });
      });
    const module = { exports: {} as Record<string, (input: unknown) => Promise<{ ok: boolean }>> };
    new Function('module', 'exports', 'require', 'fetch', 'window', js)(
      module,
      module.exports,
      () => ({ getAuthHeaders: () => ({}), csrfHeaders: () => ({}) }),
      fetch,
      {},
    );
    const call = (name: string, input: unknown) => {
      const fn = module.exports[name];
      if (!fn) throw new Error(`the client has no ${name}`);
      return fn(input);
    };
    const request = (at: number) => {
      const found = sent[at];
      if (!found) throw new Error(`request ${at} was not sent`);
      return found;
    };
    return { call, request, sent };
  }

  for (const [change, input] of [
    ['approveRefund', { id: '1' }],
    ['startRefundReview', {}],
  ] as const) {
    for (const end of ['answered', 'refused', 'lost'] as const) {
      it(`is not joined by a query sent after the change ended: ${change}, ${end}`, async () => {
        const { call, request, sent } = runClient();
        const changing = call(change, input).catch(() => undefined);
        // A background refresh leaves while the change is under way: the server may answer it from before the change.
        const during = call('getInvoice', { id: '1' });
        if (end === 'lost') request(0).lose();
        else request(0).answer({ ok: true, executionId: 'e', status: 's' }, end === 'answered');
        await changing;
        // The re-read after the change is a request of its own, and gets its own answer.
        const after = call('getInvoice', { id: '1' });
        expect(sent).toHaveLength(3);
        request(1).answer({ ok: false });
        request(2).answer({ ok: true });
        expect(await during).toEqual({ ok: false });
        expect(await after).toEqual({ ok: true });
      });
    }
  }

  it('nor one sent while the answer of the change was still arriving', async () => {
    const { call, request, sent } = runClient();
    const changing = call('approveRefund', { id: '1' });
    request(0).headers();
    await new Promise((later) => setTimeout(later, 0));
    const during = call('getInvoice', { id: '1' });
    request(0).body({ data: { ok: true } });
    await changing;
    const after = call('getInvoice', { id: '1' });
    expect(sent).toHaveLength(3);
    request(1).answer({ ok: false });
    request(2).answer({ ok: true });
    expect(await during).toEqual({ ok: false });
    expect(await after).toEqual({ ok: true });
  });
});

describe('queryCacheTtlMs', () => {
  function withBrowserWindow<T>(fn: () => Promise<T>): Promise<T> {
    const g = globalThis as Record<string, unknown>;
    const hadWindow = 'window' in g;
    const prevWindow = g.window;
    g.window = {};
    return fn().finally(() => {
      if (hadWindow) g.window = prevWindow;
      else delete g.window;
    });
  }

  it('is disabled by default and for non-positive/non-finite/non-integer values', () => {
    for (const cfg of [
      {},
      { queryCacheTtlMs: 0 },
      { queryCacheTtlMs: -50 },
      { queryCacheTtlMs: 1.5 },
      { queryCacheTtlMs: Number.NaN },
    ]) {
      const code = generateClientModule(capabilities, flows, cfg);
      expect(code).not.toContain('queryCache');
      expect(code).not.toContain('sharedQuery');
    }
    const dedupeOnly = generateClientModule(capabilities, flows, { dedupeQueries: true });
    expect(dedupeOnly).toContain('sharedQuery');
    expect(dedupeOnly).not.toContain('QUERY_CACHE_TTL_MS');
  });

  it('type-checks split client and hooks with queryCacheTtlMs and strict noUncheckedIndexedAccess for both transports', () => {
    for (const authTransport of ['bearer', 'session'] as const) {
      const dir = mkdtempSync(path.join(tmpdir(), `plumbus-ttl-${authTransport}-`));
      try {
        const all = [
          ...generateSplitClientFiles(capabilities, flows, {
            authTransport,
            queryCacheTtlMs: 2000,
          }),
          ...generateSplitHooksFiles(capabilities, { authTransport, queryCacheTtlMs: 2000 }),
          {
            path: 'lib/auth.ts',
            content: [
              'export function getAuthHeaders(): Record<string, string> { return {}; }',
              'export function csrfHeaders(_m: string): Record<string, string> { return {}; }',
              'export function getStoredToken(): string | null { return null; }',
              'export function registerQueryCacheInvalidator(_clear: () => void): () => void { return () => {}; }',
            ].join('\n'),
          },
          { path: 'stubs/sonner.ts', content: 'export const toast = { error(_m: string) {} };\n' },
        ];
        for (const f of all) {
          mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true });
          writeFileSync(path.join(dir, f.path), f.content);
        }
        const program = ts.createProgram(
          all.filter((f) => f.path.endsWith('.ts')).map((f) => path.join(dir, f.path)),
          {
            strict: true,
            noUncheckedIndexedAccess: true,
            noEmit: true,
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
            baseUrl: dir,
            paths: { sonner: ['stubs/sonner.ts'] },
            typeRoots: [path.resolve('node_modules/@types')],
            types: ['react'],
            skipLibCheck: true,
          },
        );
        const diagnostics = ts
          .getPreEmitDiagnostics(program)
          .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        expect(diagnostics).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function loadTtlClient(
    ttlMs: number,
    fetchImpl: (url: string, init: { method: string }) => Promise<Response>,
    opts?: {
      token?: () => string | null;
      onRegisterInvalidator?: (clear: () => void) => void;
      capabilities?: CapabilityContract[];
    },
  ) {
    const code = generateClientModule(opts?.capabilities ?? capabilities, flows, {
      authTransport: 'bearer',
      queryCacheTtlMs: ttlMs,
    });
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, any> = {};
    const require = (id: string) =>
      id === './auth'
        ? {
            getAuthHeaders: () => {
              const token = opts?.token?.();
              return token ? { Authorization: `Bearer ${token}` } : {};
            },
            registerQueryCacheInvalidator: (clear: () => void) => {
              opts?.onRegisterInvalidator?.(clear);
              return () => {};
            },
          }
        : {};
    new Function('exports', 'require', 'fetch', js)(exports, require, fetchImpl);
    return exports;
  }

  it('collapses staggered waves to 1 HTTP call and clones cached payloads for mutation safety', async () => {
    await withBrowserWindow(async () => {
      let calls = 0;
      const client = loadTtlClient(2000, async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 5));
        return new Response(JSON.stringify({ ok: true, nested: { list: [1, 2] } }), {
          status: 200,
        });
      });

      // 4 staggered waves x 5 concurrent callers = 20 logical calls -> 1 HTTP request
      const results: Array<{ ok: boolean; nested: { list: number[] } }> = [];
      for (let wave = 0; wave < 4; wave++) {
        const batch = await Promise.all(
          Array.from({ length: 5 }, () => client.getInvoice({ id: 'inv_1' })),
        );
        results.push(...batch);
      }
      expect(calls).toBe(1);

      // Mutating the first returned payload must NOT corrupt cached reads
      results[0]?.nested.list.push(999);
      const freshRead = await client.getInvoice({ id: 'inv_1' });
      expect(calls).toBe(1);
      expect(freshRead.nested.list).toEqual([1, 2]);
      freshRead.nested.list.push(888);
      const nextRead = await client.getInvoice({ id: 'inv_1' });
      expect(nextRead.nested.list).toEqual([1, 2]);
    });
  });

  it('isolates cached queries by bearer token, clears on auth invalidation / clearQueryCache, and bypasses SSR', async () => {
    // SSR bypass (no window)
    let ssrCalls = 0;
    const ssrClient = loadTtlClient(60_000, async () => {
      ssrCalls++;
      return new Response(JSON.stringify({ ok: true, seq: ssrCalls }), { status: 200 });
    });
    expect(await ssrClient.getInvoice({ id: 'ssr' })).toEqual({ ok: true, seq: 1 });
    expect(await ssrClient.getInvoice({ id: 'ssr' })).toEqual({ ok: true, seq: 2 });
    expect(ssrCalls).toBe(2);

    await withBrowserWindow(async () => {
      let currentToken: string | null = 'tok-user-a';
      const invalidators: Array<() => void> = [];
      let calls = 0;
      const client = loadTtlClient(
        60_000,
        async () => {
          calls++;
          return new Response(JSON.stringify({ ok: true, token: currentToken, seq: calls }), {
            status: 200,
          });
        },
        {
          token: () => currentToken,
          onRegisterInvalidator: (clear) => invalidators.push(clear),
        },
      );

      expect(await client.getInvoice({ id: 'me' })).toEqual({
        ok: true,
        token: 'tok-user-a',
        seq: 1,
      });
      // Switching token never serves user A's cached response
      currentToken = 'tok-user-b';
      expect(await client.getInvoice({ id: 'me' })).toEqual({
        ok: true,
        token: 'tok-user-b',
        seq: 2,
      });
      // Auth invalidation clears cached entries
      for (const clear of invalidators) clear();
      expect(await client.getInvoice({ id: 'me' })).toEqual({
        ok: true,
        token: 'tok-user-b',
        seq: 3,
      });
      // Explicit clearQueryCache clears cached entries
      client.clearQueryCache();
      expect(await client.getInvoice({ id: 'me' })).toEqual({
        ok: true,
        token: 'tok-user-b',
        seq: 4,
      });
    });
  });

  it('never caches rejected or HTTP error GET responses', async () => {
    await withBrowserWindow(async () => {
      let calls = 0;
      const client = loadTtlClient(2000, async () => {
        calls++;
        if (calls === 1) throw new Error('network dropped');
        if (calls === 2) return new Response(JSON.stringify({ message: 'boom' }), { status: 500 });
        return new Response(JSON.stringify({ ok: true, attempt: calls }), { status: 200 });
      });

      await expect(client.getInvoice({ id: 'err_1' })).rejects.toThrow('network dropped');
      await expect(client.getInvoice({ id: 'err_1' })).rejects.toThrow('boom');
      const ok = await client.getInvoice({ id: 'err_1' });
      expect(ok).toEqual({ ok: true, attempt: 3 });
      expect(calls).toBe(3);

      // Subsequent call now hits the cache from the successful 3rd attempt
      const cached = await client.getInvoice({ id: 'err_1' });
      expect(cached).toEqual({ ok: true, attempt: 3 });
      expect(calls).toBe(3);
    });
  });

  it('refetches cleanly after TTL expiration', async () => {
    await withBrowserWindow(async () => {
      let calls = 0;
      const client = loadTtlClient(30, async () => {
        calls++;
        return new Response(JSON.stringify({ ok: true, version: calls }), { status: 200 });
      });

      const first = await client.getInvoice({ id: 'ttl_1' });
      const hit = await client.getInvoice({ id: 'ttl_1' });
      expect(first).toEqual({ ok: true, version: 1 });
      expect(hit).toEqual({ ok: true, version: 1 });
      expect(calls).toBe(1);

      await new Promise((r) => setTimeout(r, 45));
      const refreshed = await client.getInvoice({ id: 'ttl_1' });
      expect(refreshed).toEqual({ ok: true, version: 2 });
      expect(calls).toBe(2);
    });
  });

  it('invalidates cached queries on POST/flow (including failed POSTs) and prevents stale in-flight GET from poisoning cache', async () => {
    await withBrowserWindow(async () => {
      let getCalls = 0;
      let releaseFirstGet!: () => void;
      const firstGetGate = new Promise<void>((r) => {
        releaseFirstGet = r;
      });

      const client = loadTtlClient(2000, async (_url, init) => {
        if (init.method === 'POST') {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        getCalls++;
        const seq = getCalls;
        if (seq === 2) await firstGetGate;
        return new Response(JSON.stringify({ ok: true, seq }), { status: 200 });
      });

      // 1) Cached GET is immediately invalidated by POST mutation
      expect(await client.getInvoice({ id: 'inv_m' })).toEqual({ ok: true, seq: 1 });
      expect(await client.getInvoice({ id: 'inv_m' })).toEqual({ ok: true, seq: 1 });
      expect(getCalls).toBe(1);

      await client.approveRefund({ id: 'inv_m' });

      // 2) Stale in-flight GET started BEFORE another POST must NOT populate cache after POST
      const staleInFlight = client.getInvoice({ id: 'inv_m' });
      await Promise.resolve();
      await client.startRefundReview({ id: 'inv_m' });
      releaseFirstGet();
      expect(await staleInFlight).toEqual({ ok: true, seq: 2 });

      // Next GET must go to server (seq: 3) rather than reading stale seq: 2 from cache!
      expect(await client.getInvoice({ id: 'inv_m' })).toEqual({ ok: true, seq: 3 });
      expect(getCalls).toBe(3);
    });
  });

  it('evicts oldest entries cleanly past the 256-entry cache bound', async () => {
    await withBrowserWindow(async () => {
      let calls = 0;
      const client = loadTtlClient(60_000, async (url) => {
        calls++;
        return new Response(JSON.stringify({ ok: true, url }), { status: 200 });
      });

      // Populate 260 unique keys (exceeds 256 bound by 4)
      for (let i = 0; i < 260; i++) {
        await client.getInvoice({ id: `k_${i}` });
      }
      expect(calls).toBe(260);

      // Keys 4..259 (256 newest) MUST still be cached (0 new HTTP calls)
      for (let i = 4; i < 260; i++) {
        await client.getInvoice({ id: `k_${i}` });
      }
      expect(calls).toBe(260);

      // Keys 0..3 (oldest 4) MUST have been evicted (4 new HTTP calls)
      for (let i = 0; i < 4; i++) {
        await client.getInvoice({ id: `k_${i}` });
      }
      expect(calls).toBe(264);
    });
  });

  it('answers a call carrying an AbortSignal from the cache, as the generated hooks send it', async () => {
    await withBrowserWindow(async () => {
      let calls = 0;
      const client = loadTtlClient(60_000, async () => {
        calls++;
        return new Response(JSON.stringify({ ok: true, seq: calls }), { status: 200 });
      });
      const first = new AbortController();
      expect(await client.getInvoice({ id: '1' }, { signal: first.signal })).toMatchObject({
        seq: 1,
      });
      // Unmounting afterwards does not take the answer out of the cache.
      first.abort();
      const signal = new AbortController().signal;
      expect(await client.getInvoice({ id: '1' }, { signal })).toMatchObject({ seq: 1 });
      await expect(
        client.getInvoice({ id: '1' }, { signal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(calls).toBe(1);
    });
  });

  it('does not keep the answer of a query sent before or during a change', async () => {
    await withBrowserWindow(async () => {
      const release: Array<() => void> = [];
      let reads = 0;
      const client = loadTtlClient(60_000, async (_url, init) => {
        const read = init.method === 'GET' ? ++reads : 0;
        await new Promise<void>((resolve) => release.push(resolve));
        return new Response(JSON.stringify({ ok: true, read }), { status: 200 });
      });
      const before = client.getInvoice({ id: '1' });
      const change = client.approveRefund({ id: '1' });
      const during = client.getInvoice({ id: '1' });
      release[1]?.();
      await change;
      release[0]?.();
      release[2]?.();
      expect([(await before).read, (await during).read]).toEqual([1, 2]);
      const after = client.getInvoice({ id: '1' });
      release[3]?.();
      expect((await after).read).toBe(3);
    });
  });

  it('caches a query sent as POST by its input, and never a streamed answer', async () => {
    const { streamedBodyOutput } = await import('@plumbus/core');
    const search = {
      ...cap('searchInvoices', 'query'),
      api: { method: 'POST' },
    } as CapabilityContract;
    const download = {
      ...cap('downloadInvoice', 'query'),
      output: streamedBodyOutput,
    } as unknown as CapabilityContract;
    await withBrowserWindow(async () => {
      let calls = 0;
      const client = loadTtlClient(
        60_000,
        async () => {
          calls++;
          return new Response(JSON.stringify({ ok: true, seq: calls }), { status: 200 });
        },
        { capabilities: [search, download] },
      );
      expect(await client.searchInvoices({ id: '1' })).toMatchObject({ seq: 1 });
      expect(await client.searchInvoices({ id: '1' })).toMatchObject({ seq: 1 });
      expect(await client.searchInvoices({ id: '2' })).toMatchObject({ seq: 2 });
      await client.downloadInvoice({ id: '1' });
      await client.downloadInvoice({ id: '1' });
      expect(calls).toBe(4);
    });
  });

  it('wires real generated auth module invalidation into the generated TTL client for bearer and session transports', async () => {
    for (const transport of ['bearer', 'session'] as const) {
      const storage = new Map<string, string>();
      const g = globalThis as Record<string, unknown>;
      const hadWindow = 'window' in g;
      const prevWindow = g.window;
      const hadLocalStorage = 'localStorage' in g;
      const prevLocalStorage = g.localStorage;
      const assignedUrls: string[] = [];
      g.window = { location: { assign: (u: string) => assignedUrls.push(u) } };
      g.localStorage = {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
      };

      try {
        const authCode = generateAuthModule({ provider: 'jwt', transport });
        const clientCode = generateClientModule(capabilities, flows, {
          authTransport: transport,
          queryCacheTtlMs: 60_000,
        });
        const authJs = ts.transpileModule(authCode, {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText;
        const clientJs = ts.transpileModule(clientCode, {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText;

        let invoiceCalls = 0;
        const fetchMock = async (url: string) => {
          if (url.includes('/api/billing/get-invoice')) {
            invoiceCalls++;
            return new Response(JSON.stringify({ ok: true, seq: invoiceCalls }), { status: 200 });
          }
          if (url.includes('/api/auth/login') || url.includes('/api/auth/refresh')) {
            return new Response(
              JSON.stringify({
                token: `tok-${invoiceCalls + 1}`,
                user: { userId: 'u1', roles: [], scopes: [], provider: 'jwt' },
              }),
              { status: 200 },
            );
          }
          if (url.includes('/auth/session')) {
            return new Response(
              JSON.stringify({
                authenticated: true,
                csrfToken: `csrf-${invoiceCalls + 1}`,
                user: { userId: 'u1', roles: [], scopes: [], provider: 'oidc' },
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        };

        const authExports: Record<string, any> = {};
        new Function('exports', 'require', 'fetch', authJs)(
          authExports,
          (id: string) => (id === 'react' ? { createContext: () => ({}) } : {}),
          fetchMock,
        );
        const clientExports: Record<string, any> = {};
        new Function('exports', 'require', 'fetch', clientJs)(
          clientExports,
          (id: string) => (id === './auth' ? authExports : {}),
          fetchMock,
        );

        // Prime cache
        expect(await clientExports.getInvoice({ id: '1' })).toEqual({ ok: true, seq: 1 });
        expect(await clientExports.getInvoice({ id: '1' })).toEqual({ ok: true, seq: 1 });
        expect(invoiceCalls).toBe(1);

        if (transport === 'bearer') {
          authExports.setStoredToken('tok-a');
          expect(await clientExports.getInvoice({ id: '1' })).toEqual({ ok: true, seq: 2 });
          await authExports.refreshSession();
          expect(await clientExports.getInvoice({ id: '1' })).toEqual({ ok: true, seq: 3 });
          await authExports.login({ email: 'a@b.com', password: 'pw' });
          expect(await clientExports.getInvoice({ id: '1' })).toEqual({ ok: true, seq: 4 });
          await authExports.logout();
          expect(await clientExports.getInvoice({ id: '1' })).toEqual({ ok: true, seq: 5 });
        } else {
          authExports.setCsrfToken('csrf-a');
          expect(await clientExports.getInvoice({ id: '1' })).toEqual({ ok: true, seq: 2 });
          await authExports.loadSession();
          expect(await clientExports.getInvoice({ id: '1' })).toEqual({ ok: true, seq: 3 });
          authExports.startLogin('google');
          expect(await clientExports.getInvoice({ id: '1' })).toEqual({ ok: true, seq: 4 });
          await authExports.logout();
          expect(await clientExports.getInvoice({ id: '1' })).toEqual({ ok: true, seq: 5 });
        }
      } finally {
        if (hadWindow) g.window = prevWindow;
        else delete g.window;
        if (hadLocalStorage) g.localStorage = prevLocalStorage;
        else delete g.localStorage;
      }
    }
  });
});
