import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CapabilityContract } from '@plumbus/core';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { generateAuthModule, supportsQueryCacheTtl } from '../../index.js';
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
    handler: async () => ({ ok: true }),
  } as CapabilityContract;
}

const getInvoice = cap('getInvoice', 'query');
const approveRefund = cap('approveRefund', 'action');
const trackEvent = cap('trackEvent', 'action', 'analytics');
const capabilities = [
  getInvoice,
  cap('listInvoices', 'query'),
  approveRefund,
  cap('runReport', 'job'),
  trackEvent,
];
const flows = [{ name: 'refundReview', domain: 'billing' }];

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

  it('shares concurrent GETs, but never one with its own AbortSignal, and never a POST', () => {
    const config = { dedupeQueries: true };
    const get = generateTypedClient(getInvoice, config);
    expect(get).toContain('if (options?.signal) return run();');
    expect(get).toContain('return sharedQuery(');
    expect(generateTypedClient(approveRefund, config)).not.toContain('sharedQuery(');
    // Any POST clears all in-flight shared GETs globally so later GETs go to the server.
    expect(generateTypedClient(approveRefund, config)).toContain('forgetSharedQueries();');
    expect(generateTypedClient(trackEvent, config)).toContain('forgetSharedQueries();');
    expect(generateTypedClient(getInvoice, config)).not.toContain('forgetSharedQueries');
    const module = generateClientModule(capabilities, flows, config);
    expect(module.match(/function sharedQuery</g)).toHaveLength(1);
    expect(module).toContain('structuredClone(value)');
    expect(module).toContain('function forgetSharedQueries(): void {');
    expect(module).not.toContain('urlPath.startsWith');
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

  it('imports sharedQuery into query modules and forgetSharedQueries into changes', () => {
    const shared = generateSplitClientFiles(capabilities, flows, { dedupeQueries: true });
    expect(file(shared, 'lib/client/getInvoice.ts')).toContain(
      'import { clientFetchInit, sharedQuery }',
    );
    expect(file(shared, 'lib/client/approveRefund.ts')).toContain(
      'import { clientFetchInit, forgetSharedQueries }',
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
      'if (inFlightQueries.get(key) === request) inFlightQueries.delete(key);',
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
      // An app can type-check cached extension clients before it has any capabilities.
      { path: 'lib/empty.ts', content: generateClientModule([], []) },
      {
        path: 'lib/api.ts',
        content: generateClientModule(capabilities, [], { authModuleImport: './auth.js' }),
      },
      {
        path: 'lib/auth.ts',
        content: [
          'export function getAuthHeaders(): Record<string, string> { return {}; }',
          'export function getStoredToken(): string | null { return null; }',
          'export function registerQueryCacheInvalidator(_clear: () => void): () => void { return () => {}; }',
        ].join('\n'),
      },
      { path: 'stubs/sonner.ts', content: 'export const toast = { error(_m: string) {} };\n' },
      {
        path: 'consumer.ts',
        content: [
          'import { getInvoice, isPlumbusApiError, startRefundReview, type GetInvoiceOutput } from "./lib/client";',
          'import { useApproveRefund, useGetInvoice } from "./hooks/hooks";',
          'export const used: unknown[] = [getInvoice, isPlumbusApiError, startRefundReview, useApproveRefund, useGetInvoice];',
          'export type Out = GetInvoiceOutput;',
          'import { runReport, type RunReportOutput } from "./lib/client";',
          'import { useRunReport } from "./hooks/hooks";',
          'type Result = RunReportOutput | { jobId: string; status: "accepted" };',
          'declare const result: Result;',
          'export const job: Awaited<ReturnType<typeof runReport>> = result;',
          'export const hook: ReturnType<typeof useRunReport>["data"] = result;',
          'declare const response: Awaited<ReturnType<typeof runReport>>;',
          'export const checked: Result = response;',
          'export const handlerOutput: { ok: boolean } = {} as RunReportOutput;',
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
        noUnusedLocals: true,
        noUnusedParameters: true,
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

describe('generated client at runtime', () => {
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

  async function loadClient(reply?: () => Response) {
    const code = generateClientModule(capabilities, flows, { dedupeQueries: true });
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const calls: string[] = [];
    const invalidators = new Set<() => void>();
    const fetch = async (url: string, init: { method: string }) => {
      calls.push(`${init.method} ${url}`);
      await new Promise((r) => setTimeout(r, 5));
      return reply?.() ?? Response.json({ data: { ok: true } });
    };
    const exports: Record<string, any> = {};
    const require = (id: string) =>
      id === './auth'
        ? {
            getAuthHeaders: () => ({}),
            getStoredToken: () => null,
            registerQueryCacheInvalidator: (clear: () => void) => {
              invalidators.add(clear);
              return () => invalidators.delete(clear);
            },
          }
        : {};
    new Function('exports', 'require', 'fetch', js)(exports, require, fetch);
    return {
      client: exports,
      calls,
      invalidateAuth: () => {
        for (const clear of invalidators) clear();
      },
    };
  }

  it('returns the output of actions and inline jobs, or the receipt for queued jobs', async () => {
    const { client } = await loadClient();
    await expect(client.approveRefund({ id: '1' })).resolves.toEqual({ ok: true });
    await expect(client.runReport({ id: '1' })).resolves.toEqual({ ok: true });
    const receipt = { jobId: 'j1', status: 'accepted' };
    const queued = await loadClient(() => Response.json({ data: receipt }, { status: 202 }));
    await expect(queued.client.runReport({ id: '1' })).resolves.toEqual(receipt);
  });

  it('preserves structured HTTP errors', async () => {
    const error = { message: 'Forbidden', code: 'forbidden', metadata: { id: '1' } };
    const { client } = await loadClient(() => Response.json({ error }, { status: 403 }));
    await expect(client.approveRefund({ id: '1' })).rejects.toMatchObject({
      ...error,
      status: 403,
    });
  });

  it('sends one request for concurrent identical GETs in a browser, and hands each caller its own copy', async () => {
    await withBrowserWindow(async () => {
      const { client, calls } = await loadClient();
      const [a, b] = await Promise.all([
        client.getInvoice({ id: '1' }),
        client.getInvoice({ id: '1' }),
      ]);
      expect(calls).toEqual(['GET /api/billing/get-invoice?id=1']);
      expect(a).toEqual({ ok: true });
      expect(a).toEqual(b);
      expect(a).not.toBe(b);
    });
  });

  it('bypasses shared in-flight deduplication during SSR (typeof window === "undefined")', async () => {
    const { client, calls } = await loadClient();
    await Promise.all([client.getInvoice({ id: 'ssr-1' }), client.getInvoice({ id: 'ssr-1' })]);
    expect(calls).toEqual([
      'GET /api/billing/get-invoice?id=ssr-1',
      'GET /api/billing/get-invoice?id=ssr-1',
    ]);
  });

  it('does not share different inputs, calls with an AbortSignal, or a GET started after a POST', async () => {
    await withBrowserWindow(async () => {
      const { client, calls } = await loadClient();
      await Promise.all([client.getInvoice({ id: '1' }), client.getInvoice({ id: '2' })]);
      expect(calls).toHaveLength(2);
      await Promise.all([
        client.getInvoice({ id: '3' }),
        client.getInvoice({ id: '3' }, { signal: new AbortController().signal }),
      ]);
      expect(calls).toHaveLength(4);
      const running = client.getInvoice({ id: '4' });
      await client.approveRefund({ id: '4' });
      await Promise.all([running, client.getInvoice({ id: '4' })]);
      expect(calls.filter((c) => c === 'GET /api/billing/get-invoice?id=4')).toHaveLength(2);
    });
  });

  it('invalidates all in-flight shared GETs globally on any POST across domains and flow triggers', async () => {
    await withBrowserWindow(async () => {
      const { client, calls } = await loadClient();

      // Even a POST in another domain (analytics) calls forgetSharedQueries() globally
      // so later GETs in billing go to the server instead of reusing pre-mutation data.
      const runningBilling = client.getInvoice({ id: '10' });
      const crossDomainPost = client.trackEvent({ id: 'evt-1' });
      const afterCrossDomainPost = client.getInvoice({ id: '10' });
      await Promise.all([runningBilling, crossDomainPost, afterCrossDomainPost]);
      expect(calls.filter((c) => c === 'GET /api/billing/get-invoice?id=10')).toHaveLength(2);

      // Flow triggers also clear all in-flight GETs globally.
      const runningBeforeFlow = client.getInvoice({ id: '11' });
      const flowCall = client.startRefundReview({});
      const afterFlow = client.getInvoice({ id: '11' });
      await Promise.all([runningBeforeFlow, flowCall, afterFlow]);
      expect(calls.filter((c) => c === 'GET /api/billing/get-invoice?id=11')).toHaveLength(2);
    });
  });
});

describe('queryCacheTtlMs', () => {
  it('advertises cache support through the public entry point for CLI feature detection', () => {
    expect(supportsQueryCacheTtl).toBe(true);
  });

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
    opts?: { token?: () => string | null; onRegisterInvalidator?: (clear: () => void) => void },
  ) {
    const code = generateClientModule(capabilities, flows, { queryCacheTtlMs: ttlMs });
    const js = ts.transpileModule(code, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, any> = {};
    const require = (id: string) =>
      id === './auth'
        ? {
            getAuthHeaders: () => ({}),
            getStoredToken: () => opts?.token?.() ?? null,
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
        return Response.json({ data: { ok: true, nested: { list: [1, 2] } } });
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
      return Response.json({ data: { ok: true, seq: ssrCalls } });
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
          return Response.json({ data: { ok: true, token: currentToken, seq: calls } });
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
        return Response.json({ data: { ok: true, attempt: calls } });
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
        return Response.json({ data: { ok: true, version: calls } });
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
          return Response.json({ data: { ok: true } });
        }
        getCalls++;
        const seq = getCalls;
        if (seq === 2) await firstGetGate;
        return Response.json({ data: { ok: true, seq } });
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

  it.each([202, 503])('invalidates GETs started during a job POST with HTTP %s', async (status) => {
    await withBrowserWindow(async () => {
      const post = Promise.withResolvers<Response>();
      let calls = 0;
      const client = loadTtlClient(60_000, async (_url, init) => {
        if (init.method === 'POST') return post.promise;
        return Response.json({ data: { data: ++calls } });
      });
      const job = client.runReport({ id: '1' });
      expect(await client.getInvoice({ id: '1' })).toEqual({ data: 1 });
      const receipt = { jobId: 'j1', status: 'accepted' };
      if (status === 202) {
        post.resolve(Response.json({ data: receipt }, { status }));
        await expect(job).resolves.toEqual(receipt);
      } else {
        post.resolve(Response.json({ error: { message: 'unavailable' } }, { status }));
        await expect(job).rejects.toThrow('unavailable');
      }
      expect(await client.getInvoice({ id: '1' })).toEqual({ data: 2 });
    });
  });

  it('evicts oldest entries cleanly past the 256-entry cache bound', async () => {
    await withBrowserWindow(async () => {
      let calls = 0;
      const client = loadTtlClient(60_000, async (url) => {
        calls++;
        return Response.json({ data: { ok: true, url } });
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
            return Response.json({ data: { ok: true, seq: invoiceCalls } });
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
          return Response.json({ loggedOut: true });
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
