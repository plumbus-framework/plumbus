import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CapabilityContract } from '@plumbus/core';
import ts from 'typescript';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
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
const capabilities = [getInvoice, cap('listInvoices', 'query'), approveRefund];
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
    // A change makes running GETs stale: a POST clears them before it is sent.
    expect(generateTypedClient(approveRefund, config)).toContain('forgetSharedQueries();');
    expect(generateTypedClient(getInvoice, config)).not.toContain('forgetSharedQueries');
    const module = generateClientModule(capabilities, flows, config);
    expect(module.match(/function sharedQuery</g)).toHaveLength(1);
    expect(module).toContain('structuredClone(value)');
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
  async function loadClient(authTransport: 'session' | 'bearer' = 'session') {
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
    const require = (id: string) =>
      id === './auth'
        ? {
            getAuthHeaders: () => (auth.token ? { Authorization: `Bearer ${auth.token}` } : {}),
            csrfHeaders: (method: string) =>
              auth.token && method !== 'GET' ? { 'X-CSRF-Token': auth.token } : {},
          }
        : {};
    new Function('exports', 'require', 'fetch', js)(exports, require, fetch);
    return { client: exports, calls, signals, auth };
  }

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

describe('a query sent while a change is under way (dedupeQueries)', () => {
  /** The generated client, run against a server whose every answer waits until the test gives it. */
  function runClient() {
    const code = generateClientModule(capabilities, flows, { dedupeQueries: true });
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
    new Function('module', 'exports', 'require', 'fetch', js)(
      module,
      module.exports,
      () => ({ getAuthHeaders: () => ({}), csrfHeaders: () => ({}) }),
      fetch,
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
