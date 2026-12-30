import type { CapabilityContract } from '@plumbus/core';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { FlowTriggerInput } from '../client-generator.js';
import {
  capabilityClientFnName,
  flowTriggerFnName,
  generateCapabilityTypes,
  generateClientModule,
  generateErrorTypes,
  generateFlowTrigger,
  generateHooksModule,
  generateMutationHook,
  generateQueryHook,
  generateReactHook,
  generateSplitClientFiles,
  generateTypedClient,
} from '../client-generator.js';

// ── Test Fixtures ──

function makeCap(overrides: Partial<CapabilityContract> = {}): CapabilityContract {
  return {
    name: 'getInvoice',
    kind: 'query',
    domain: 'billing',
    description: 'Retrieve an invoice',
    input: z.object({ invoiceId: z.string() }),
    output: z.object({ amount: z.number() }),
    effects: { data: [], events: [], external: [], ai: false },
    handler: async () => ({ amount: 0 }),
    exposeAs: ['api'],
    ...overrides,
  } as CapabilityContract;
}

function makeActionCap(): CapabilityContract {
  return makeCap({
    name: 'approveRefund',
    kind: 'action',
    domain: 'billing',
    description: 'Approve a refund request',
  });
}

// ── generateCapabilityTypes ──

describe('generateCapabilityTypes', () => {
  it('generates Input and Output type aliases from Zod schemas', () => {
    const code = generateCapabilityTypes(makeCap());
    expect(code).toContain('export type GetInvoiceInput');
    expect(code).toContain('export type GetInvoiceOutput');
    expect(code).toContain('invoiceId: string');
    expect(code).toContain('amount: number');
  });

  it('generates Record<string, unknown> when schema has no fields', () => {
    const code = generateCapabilityTypes(makeCap({ input: z.object({}) }));
    expect(code).toContain('Record<string, unknown>');
  });

  it('handles optional and enum fields', () => {
    const cap = makeCap({
      input: z.object({
        name: z.string(),
        role: z.enum(['admin', 'user']),
        bio: z.string().optional(),
      }),
    });
    const code = generateCapabilityTypes(cap);
    expect(code).toContain('name: string');
    expect(code).toContain('role: "admin" | "user"');
    expect(code).toContain('bio?: string');
  });

  it('converts name to PascalCase', () => {
    const code = generateCapabilityTypes(makeCap({ name: 'list-all-orders' }));
    expect(code).toContain('ListAllOrdersInput');
    expect(code).toContain('ListAllOrdersOutput');
  });

  it('unwraps ZodEffects from superRefine to the inner object shape', () => {
    const cap = makeCap({
      input: z
        .object({
          orderIntakeId: z.string().guid(),
          sortBy: z.literal('name').default('name'),
        })
        .superRefine(() => undefined),
    });
    const code = generateCapabilityTypes(cap);
    expect(code).toContain('orderIntakeId: string');
    expect(code).not.toContain('GetInvoiceInput = unknown');
  });

  it('leaves an output .transform() as unknown rather than the pre-transform shape', () => {
    const cap = makeCap({
      // A transform's OUTPUT type is its function's return value, which Zod does not
      // expose statically; emitting `{ cents: number }` would be confidently wrong.
      output: z.object({ cents: z.number() }).transform((o) => ({ dollars: o.cents / 100 })),
    });
    const code = generateCapabilityTypes(cap);
    expect(code).toContain('GetInvoiceOutput = unknown');
    expect(code).not.toContain('cents: number');
  });

  it('emits the source shape for an input .transform() (client sends the pre-transform value)', () => {
    const cap = makeCap({
      // In INPUT position the wire carries the pre-transform value, so the source
      // schema is the correct type — not `unknown`.
      input: z.object({ raw: z.string() }).transform((o) => ({ parsed: o.raw })),
    });
    const code = generateCapabilityTypes(cap);
    expect(code).toContain('raw: string');
    expect(code).not.toContain('GetInvoiceInput = unknown');
  });

  it('marks a ZodEffects-wrapped optional field as optional', () => {
    const cap = makeCap({
      input: z.object({
        name: z.string(),
        note: z
          .string()
          .optional()
          .superRefine(() => undefined),
      }),
    });
    const code = generateCapabilityTypes(cap);
    expect(code).toContain('note?: string');
  });

  it('handles array and nullable fields', () => {
    const cap = makeCap({
      input: z.object({
        tags: z.array(z.string()),
        note: z.string().nullable(),
      }),
    });
    const code = generateCapabilityTypes(cap);
    expect(code).toContain('tags: string[]');
    expect(code).toContain('note: string | null');
  });

  /*
   * `.nullable()` and `.optional()` compose in either order, and the order that means "may be
   * omitted, and may be sent as null to clear it" puts ZodOptional outermost. A flat check on the
   * outer wrapper missed that, and generated a client whose callers could not construct the null
   * the capability accepts — turning every clearable field write-only.
   */
  it('keeps null in the type whichever way nullable and optional are composed', () => {
    const cap = makeCap({
      input: z.object({
        clearable: z.string().nullable().optional(),
        alsoClearable: z.string().optional().nullable(),
        plainOptional: z.string().optional(),
      }),
    });
    const code = generateCapabilityTypes(cap);
    expect(code).toContain('clearable?: string | null');
    expect(code).toContain('alsoClearable?: string | null');
    expect(code).toContain('plainOptional?: string;');
  });
});

// ── generateTypedClient ──

describe('generateTypedClient', () => {
  it('sends an Idempotency-Key on every state-changing call unless the caller supplied one', () => {
    const code = generateTypedClient(makeActionCap());
    expect(code).toContain('clientFetchInit("POST", withIdempotencyKey(options?.headers))');
  });

  it('sends no Idempotency-Key on a read', () => {
    const code = generateTypedClient(makeCap());
    expect(code).toContain('clientFetchInit("GET", options?.headers)');
    expect(code).not.toContain('withIdempotencyKey');
  });

  it('generates a GET client for query capabilities', () => {
    const code = generateTypedClient(makeCap());
    expect(code).toContain('export async function getInvoice');
    expect(code).toContain('method: "GET"');
    expect(code).toContain('URLSearchParams');
    expect(code).toContain('/api/billing/get-invoice');
  });

  it('generates a POST client for action capabilities', () => {
    const code = generateTypedClient(makeActionCap());
    expect(code).toContain('export async function approveRefund');
    expect(code).toContain('method: "POST"');
    expect(code).toContain('body: JSON.stringify(input)');
  });

  it('uses baseUrl config', () => {
    const code = generateTypedClient(makeCap(), { baseUrl: 'https://api.example.com' });
    expect(code).toContain('https://api.example.com/api/billing/get-invoice');
  });

  it('includes JSDoc when configured', () => {
    const code = generateTypedClient(makeCap(), { includeJsDoc: true });
    expect(code).toContain('/** Retrieve an invoice */');
  });

  /**
   * A route answers `{ data: <output> }`; the function's return type says `<output>`. Returning
   * the envelope under that type is a lie no compiler catches — every property access
   * type-checks and every one is `undefined` at run time — so the client has to take it off.
   */
  it('returns the capability output, not the envelope the route wrapped it in', () => {
    const code = generateTypedClient(makeCap());
    expect(code).toContain('return unwrapEnvelope<GetInvoiceOutput>(await response.json());');
    expect(code).not.toContain('response.json() as Promise<GetInvoiceOutput>');
  });

  it('generates proper error handling', () => {
    const code = generateTypedClient(makeCap());
    expect(code).toContain('if (!response.ok)');
    expect(code).toContain('throw Object.assign');
    expect(code).toContain('const err = body.error ?? body');
    expect(code).toContain('err.code');
    expect(code).toContain('err.metadata');
  });

  it('supports AbortSignal', () => {
    const code = generateTypedClient(makeCap());
    expect(code).toContain('signal?: AbortSignal');
    expect(code).toContain('signal: options?.signal');
  });

  it('accepts keepalive and passes it to fetch', () => {
    for (const cap of [makeCap(), makeActionCap()]) {
      const code = generateTypedClient(cap);
      expect(code).toContain('keepalive?: boolean');
      expect(code).toContain('keepalive: options?.keepalive');
    }
  });
});

// ── keepalive at run time ──

/**
 * A page that is closing can still send one last write when the request is `keepalive`. The
 * call must keep everything an ordinary call sends: credentials, the CSRF header (session
 * transport), the bearer header (bearer transport) and the Idempotency-Key.
 */
describe('generated client keepalive (executed)', () => {
  async function loadClient(authTransport: 'session' | 'bearer') {
    const ts = await import('typescript');
    const source = generateClientModule(
      [makeCap(), makeActionCap()],
      [{ name: 'refundFlow', startPath: '/api/billing/request-refund' }],
      { authTransport },
    );
    const js = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const auth = {
      csrfHeaders: (method: string) => (method === 'GET' ? {} : { 'X-CSRF-Token': 'csrf-1' }),
      getAuthHeaders: () => ({ Authorization: 'Bearer tok-1' }),
    };
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ data: { amount: 1, executionId: 'e-1', status: 'running' } }),
      };
    };
    const exports: Record<string, unknown> = {};
    new Function('exports', 'require', 'fetch', js)(exports, () => auth, fakeFetch);
    return { exports: exports as Record<string, (...args: unknown[]) => Promise<unknown>>, calls };
  }

  it('sends keepalive with the CSRF header, credentials and an idempotency key (session)', async () => {
    const { exports, calls } = await loadClient('session');
    await exports.approveRefund({ invoiceId: 'i-1' }, { keepalive: true });
    const init = calls[0].init;
    const headers = init.headers as Record<string, string>;
    expect(init.keepalive).toBe(true);
    expect(init.credentials).toBe('include');
    expect(headers['X-CSRF-Token']).toBe('csrf-1');
    expect(headers['Idempotency-Key']).toMatch(/\S+/);
    expect(init.body).toBe(JSON.stringify({ invoiceId: 'i-1' }));
  });

  it('sends keepalive with the bearer header (bearer)', async () => {
    const { exports, calls } = await loadClient('bearer');
    await exports.approveRefund({ invoiceId: 'i-1' }, { keepalive: true });
    expect(calls[0].init.keepalive).toBe(true);
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer tok-1');
  });

  it('leaves keepalive off unless asked, for reads and writes', async () => {
    const { exports, calls } = await loadClient('session');
    await exports.getInvoice({ invoiceId: 'i-1' });
    await exports.approveRefund({ invoiceId: 'i-1' });
    expect(calls.map((c) => c.init.keepalive)).toEqual([undefined, undefined]);
  });

  it('passes keepalive on a flow trigger', async () => {
    const { exports, calls } = await loadClient('session');
    await exports.startRefundFlow({}, { keepalive: true });
    expect(calls[0].url).toBe('/api/billing/request-refund');
    expect(calls[0].init.keepalive).toBe(true);
  });
});

// ── generateQueryHook ──

describe('generateQueryHook', () => {
  it('generates a React query hook', () => {
    const code = generateQueryHook(makeCap());
    expect(code).toContain('export function useGetInvoice');
    expect(code).toContain('GetInvoiceInput');
    expect(code).toContain('GetInvoiceOutput');
    expect(code).toContain('useState');
    expect(code).toContain('useEffect');
  });

  it('includes cancellation logic with AbortController', () => {
    const code = generateQueryHook(makeCap());
    expect(code).toContain('let cancelled = false');
    expect(code).toContain('const controller = new AbortController()');
    expect(code).toContain('return () => { cancelled = true; controller.abort(); }');
  });

  it('returns data, loading, error', () => {
    const code = generateQueryHook(makeCap());
    expect(code).toContain('return { data, loading, error }');
  });

  it('accepts optional onError callback', () => {
    const code = generateQueryHook(makeCap());
    expect(code).toContain('options?: { onError?: (err: Error) => void }');
  });

  it('calls toast.error by default on error', () => {
    const code = generateQueryHook(makeCap());
    expect(code).toContain('toast.error(e.message)');
  });

  it('calls onError instead of toast when provided', () => {
    const code = generateQueryHook(makeCap());
    expect(code).toContain('if (onErrorRef.current) onErrorRef.current(e)');
    expect(code).toContain('else toast.error(e.message)');
  });
});

// ── generateMutationHook ──

describe('generateMutationHook', () => {
  it('generates a mutation hook for action capabilities', () => {
    const code = generateMutationHook(makeActionCap());
    expect(code).toContain('export function useApproveRefund');
    expect(code).toContain('ApproveRefundInput');
    expect(code).toContain('mutate');
    expect(code).toContain('reset');
  });

  it('returns mutate, data, loading, error, reset', () => {
    const code = generateMutationHook(makeActionCap());
    expect(code).toContain('return { mutate, data, loading, error, reset }');
  });

  it('accepts optional onError callback', () => {
    const code = generateMutationHook(makeActionCap());
    expect(code).toContain('options?: { onError?: (err: Error) => void }');
  });

  it('calls toast.error by default on mutation error', () => {
    const code = generateMutationHook(makeActionCap());
    expect(code).toContain('toast.error(err.message)');
  });

  it('calls onError instead of toast when provided', () => {
    const code = generateMutationHook(makeActionCap());
    expect(code).toContain('if (onErrorRef.current) onErrorRef.current(err)');
    expect(code).toContain('else toast.error(err.message)');
  });

  it('stabilizes mutate and reset with useCallback', () => {
    const code = generateMutationHook(makeActionCap());
    expect(code).toContain('const mutate = useCallback(async');
    expect(code).toContain('const reset = useCallback(');
  });

  it('re-throws error after handling', () => {
    const code = generateMutationHook(makeActionCap());
    expect(code).toContain('throw err;');
  });

  it('forwards request options (headers, signal, keepalive) from mutate to the client', () => {
    const code = generateMutationHook(makeActionCap());
    expect(code).toContain(
      'const mutate = useCallback(async (input: ApproveRefundInput, request?: Parameters<typeof approveRefund>[1]) => {',
    );
    expect(code).toContain('await approveRefund(input, request);');
  });
});

// ── generateReactHook ──

describe('generateReactHook', () => {
  it('dispatches query hook for query capabilities', () => {
    const code = generateReactHook(makeCap());
    expect(code).toContain('useGetInvoice');
    expect(code).toContain('useEffect');
  });

  it('dispatches mutation hook for action capabilities', () => {
    const code = generateReactHook(makeActionCap());
    expect(code).toContain('useApproveRefund');
    expect(code).toContain('mutate');
  });
});

// ── generateFlowTrigger ──

describe('generateFlowTrigger', () => {
  const flow: FlowTriggerInput = {
    name: 'refundApproval',
    domain: 'billing',
    description: 'Start refund approval flow',
    startPath: '/api/billing/request-refund',
  };

  it('generates a flow trigger function', () => {
    const code = generateFlowTrigger(flow);
    expect(code).toContain('export async function startRefundApproval');
    expect(code).toContain('RefundApprovalFlowInput');
    expect(code).toContain('/api/billing/request-refund');
    expect(code).not.toContain('/refund-approval/start');
    expect(code).toContain('method: "POST"');
  });

  it('returns executionId and status', () => {
    const code = generateFlowTrigger(flow);
    expect(code).toContain('executionId: string');
    expect(code).toContain('status: string');
  });

  it('omits a discovered flow with no declared HTTP start route', () => {
    expect(generateFlowTrigger({ name: 'onboarding' })).toBe('');
    const module = generateClientModule([], [{ name: 'onboarding' }]);
    expect(module).not.toContain('startOnboarding');
    expect(module).not.toContain('OnboardingFlowInput');
    expect(module).not.toContain('/start');
  });

  it('accepts keepalive and passes it to fetch', () => {
    const code = generateFlowTrigger(flow);
    expect(code).toContain('options?: { headers?: Record<string, string>; keepalive?: boolean }');
    expect(code).toContain('keepalive: options?.keepalive');
  });

  it('includes JSDoc when configured', () => {
    const code = generateFlowTrigger(flow, { includeJsDoc: true });
    expect(code).toContain('/** Start flow: Start refund approval flow */');
  });
});

// ── generateErrorTypes ──

describe('generateErrorTypes', () => {
  it('generates PlumbusApiError interface', () => {
    const code = generateErrorTypes();
    expect(code).toContain('export interface PlumbusApiError');
    expect(code).toContain('status: number');
    expect(code).toContain('code?: string');
    expect(code).toContain('message: string');
  });

  it('names the request id on the error type', () => {
    expect(generateErrorTypes()).toContain('requestId?: string;');
  });

  it('reads the request id from error, envelope meta, then the x-request-id header', async () => {
    const ts = await import('typescript');
    const js = ts.transpileModule(generateErrorTypes(), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports: Record<string, unknown> = {};
    new Function('exports', js)(exports);
    const requestIdOf = exports.plumbusRequestIdOf as (body: unknown, response: unknown) => unknown;
    const response = (id: string | null) => ({ headers: { get: () => id } });

    expect(requestIdOf({ error: { requestId: 'from-error-01' } }, response('hdr'))).toBe(
      'from-error-01',
    );
    expect(requestIdOf({ ok: false, meta: { requestId: 'from-meta-01' } }, response(null))).toBe(
      'from-meta-01',
    );
    expect(requestIdOf({ error: { code: 'x' } }, response('from-header-01'))).toBe(
      'from-header-01',
    );
    expect(requestIdOf({}, response(null))).toBeUndefined();
  });

  it('generates type guard', () => {
    const code = generateErrorTypes();
    expect(code).toContain('export function isPlumbusApiError');
    expect(code).toContain('error is PlumbusApiError');
  });
});

// ── client export names ──

describe('capabilityClientFnName', () => {
  it('matches generateTypedClient export name', () => {
    const cap = makeCap({ name: 'list-all-orders' });
    expect(capabilityClientFnName(cap)).toBe('listAllOrders');
    const code = generateTypedClient(cap);
    expect(code).toContain('export async function listAllOrders');
  });
});

describe('flowTriggerFnName', () => {
  it('matches generateFlowTrigger export name', () => {
    const flow: FlowTriggerInput = {
      name: 'refund-flow',
      domain: 'billing',
      startPath: '/api/billing/request-refund',
    };
    expect(flowTriggerFnName(flow)).toBe('startRefundFlow');
    const code = generateFlowTrigger(flow);
    expect(code).toContain('export async function startRefundFlow');
  });
});

// ── generateClientModule ──

describe('generateClientModule', () => {
  it('emits the idempotency helpers once, for either auth transport', () => {
    for (const authTransport of ['session', 'bearer'] as const) {
      const code = generateClientModule([makeActionCap()], [], { authTransport });
      expect(code.split('export function clientIdempotencyKey(')).toHaveLength(2);
      expect(code).toContain('function withIdempotencyKey(');
      expect(code).toContain('"Idempotency-Key"');
    }
  });

  it.each([
    'session',
    'bearer',
  ] as const)('emits the envelope helper once under %s transport, so every function can use it', (authTransport) => {
    const code = generateClientModule([makeCap(), makeActionCap()], [], { authTransport });
    expect(code.match(/function unwrapEnvelope</g)).toHaveLength(1);
    expect(code).toContain('const ENVELOPE_KEYS = new Set(["data", "ok", "meta"]);');
  });

  it('generates a complete client module', () => {
    const caps = [makeCap(), makeActionCap()];
    const flows: FlowTriggerInput[] = [
      { name: 'refundFlow', domain: 'billing', startPath: '/api/billing/request-refund' },
    ];
    const code = generateClientModule(caps, flows);

    expect(code).toContain('Auto-generated by @plumbus/ui');
    expect(code).toContain('GetInvoiceInput');
    expect(code).toContain('ApproveRefundInput');
    expect(code).toContain('RefundFlowFlowInput');
    expect(code).toContain('getInvoice');
    expect(code).toContain('approveRefund');
    expect(code).toContain('startRefundFlow');
    expect(code).toContain('PlumbusApiError');
  });

  it('attaches requestId to every thrown capability and flow error', () => {
    const code = generateClientModule(
      [makeCap(), makeActionCap()],
      [{ name: 'refundFlow', domain: 'billing', startPath: '/api/billing/request-refund' }],
    );
    expect(code.match(/requestId: plumbusRequestIdOf\(body, response\)/g)).toHaveLength(3);
    expect(code.match(/export function plumbusRequestIdOf\(/g)).toHaveLength(1);
  });

  it('includes session transport fetch helpers', () => {
    const code = generateClientModule([makeCap()], [], { authTransport: 'session' });
    expect(code).toContain('import { csrfHeaders } from "./auth"');
    expect(code).toContain('credentials: "include"');
    expect(code).toContain('clientFetchInit');
  });

  it('uses the session transport (cookies + CSRF) by default', () => {
    const code = generateClientModule([makeCap()], []);
    expect(code).toContain('credentials: "include"');
    expect(code).not.toContain('getAuthHeaders');
  });

  it('includes the bearer auth headers helper for the bearer transport', () => {
    const code = generateClientModule([makeCap()], [], { authTransport: 'bearer' });
    expect(code).toContain('import { getAuthHeaders } from "./auth"');
    expect(code).not.toContain('credentials: "include"');
  });

  it('defaults to an extensionless auth specifier so bundler resolution works', () => {
    // Turbopack has no `extensionAlias`, so "./auth.js" cannot resolve to auth.ts.
    const bearer = generateClientModule([makeCap()], [], { authTransport: 'bearer' });
    const session = generateClientModule([makeCap()], []);
    expect(bearer).not.toContain('"./auth.js"');
    expect(session).not.toContain('"./auth.js"');
  });

  it('emits an explicitly configured auth specifier verbatim for node16 targets', () => {
    const code = generateClientModule([makeCap()], [], {
      authTransport: 'bearer',
      authModuleImport: './auth.js',
    });
    expect(code).toContain('import { getAuthHeaders } from "./auth.js"');
  });

  it('omits capabilities that are not exposeAs api', () => {
    const code = generateClientModule(
      [makeCap({ name: 'closeTenant', exposeAs: undefined }), makeCap()],
      [],
    );
    expect(code).toContain('export async function getInvoice');
    expect(code).not.toContain('closeTenant');
  });

  it('omits mcp-only capabilities', () => {
    const code = generateClientModule(
      [makeCap({ name: 'agentTool', exposeAs: ['mcp'] }), makeCap()],
      [],
    );
    expect(code).not.toContain('agentTool');
    expect(code).toContain('getInvoice');
  });

  it('omits eventHandler capabilities even when exposeAs includes api', () => {
    const code = generateClientModule(
      [makeCap({ name: 'onUserCreated', kind: 'eventHandler', exposeAs: ['api'] })],
      [],
    );
    expect(code).not.toContain('onUserCreated');
  });

  it('omits Content-Type on GET/HEAD and keeps Content-Type: application/json on POST', async () => {
    for (const authTransport of ['session', 'bearer'] as const) {
      const code = generateClientModule([makeCap(), makeActionCap()], [], { authTransport });
      const js = ts.transpileModule(code, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;

      const recorded: Array<{ method: string; headers: Record<string, string> }> = [];
      const fetchMock = async (
        _url: string,
        init: { method: string; headers: Record<string, string> },
      ) => {
        recorded.push({ method: init.method, headers: init.headers });
        return new Response(JSON.stringify({ amount: 42 }), { status: 200 });
      };

      const exports: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
      const req = (id: string) =>
        id === './auth'
          ? {
              csrfHeaders: (m: string) => (m === 'POST' ? { 'X-CSRF-Token': 'tok' } : {}),
              getAuthHeaders: () => ({ Authorization: 'Bearer abc' }),
            }
          : {};
      new Function('exports', 'require', 'fetch', js)(exports, req, fetchMock);

      await exports.getInvoice?.({ invoiceId: '1' });
      await exports.approveRefund?.({});
      await exports.getInvoice?.({ invoiceId: '2' }, { headers: { 'X-Custom': 'yes' } });

      expect(recorded[0]?.method).toBe('GET');
      expect(recorded[0]?.headers['Content-Type']).toBeUndefined();
      if (authTransport === 'session') {
        expect(recorded[0]?.headers).toEqual({});
      } else {
        expect(recorded[0]?.headers).toEqual({ Authorization: 'Bearer abc' });
      }

      expect(recorded[1]?.method).toBe('POST');
      expect(recorded[1]?.headers['Content-Type']).toBe('application/json');

      expect(recorded[2]?.method).toBe('GET');
      expect(recorded[2]?.headers['Content-Type']).toBeUndefined();
      expect(recorded[2]?.headers['X-Custom']).toBe('yes');

      // Also verify HEAD directly via exported split runtime clientFetchInit
      const runtimeFile = generateSplitClientFiles([makeCap()], [], { authTransport }).find(
        (f) => f.path === 'lib/client/_runtime.ts',
      );
      const runtimeJs = ts.transpileModule(runtimeFile?.content ?? '', {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const runtimeExports: Record<string, (...args: unknown[]) => unknown> = {};
      new Function('exports', 'require', runtimeJs)(runtimeExports, (id: string) =>
        id === '../auth' ? req('./auth') : {},
      );
      const headInit = runtimeExports.clientFetchInit?.('HEAD') as {
        headers: Record<string, string>;
      };
      expect(headInit.headers['Content-Type']).toBeUndefined();
      const postInit = runtimeExports.clientFetchInit?.('POST') as {
        headers: Record<string, string>;
      };
      expect(postInit.headers['Content-Type']).toBe('application/json');
    }
  });

  it('uses global forgetSharedQueries() on POST when dedupeQueries is enabled', () => {
    const code = generateClientModule([makeCap(), makeActionCap()], [], { dedupeQueries: true });
    expect(code).toContain('function forgetSharedQueries(): void {');
    expect(code).toContain('forgetSharedQueries();');
    expect(code).not.toContain('forgetSharedQueries("billing")');
  });
});

// ── generateHooksModule ──

describe('generateHooksModule', () => {
  it('generates a hooks module with imports', () => {
    const caps = [makeCap(), makeActionCap()];
    const code = generateHooksModule(caps);

    expect(code).toContain('Auto-generated by @plumbus/ui');
    expect(code).toContain('import { useState, useEffect, useCallback, useRef } from "react"');
    expect(code).toContain(
      'import type { GetInvoiceInput, GetInvoiceOutput } from "../lib/client"',
    );
    expect(code).toContain('import { getInvoice } from "../lib/client"');
    expect(code).toContain('useGetInvoice');
    expect(code).toContain('useApproveRefund');
  });

  it('imports toast from sonner by default', () => {
    const caps = [makeCap()];
    const code = generateHooksModule(caps);
    expect(code).toContain('import { toast } from "sonner"');
  });

  it('uses custom toast import when configured', () => {
    const caps = [makeCap()];
    const code = generateHooksModule(caps, { toastImport: 'my-toast-lib' });
    expect(code).toContain('import { toast } from "my-toast-lib"');
    expect(code).not.toContain('sonner');
  });

  it('omits hooks for capabilities that are not exposeAs api', () => {
    const code = generateHooksModule([
      makeCap({ name: 'closeTenant', exposeAs: undefined }),
      makeCap(),
    ]);
    expect(code).toContain('useGetInvoice');
    expect(code).not.toContain('closeTenant');
    expect(code).not.toContain('useCloseTenant');
  });

  it('imports only the React hooks needed for query-only vs mutation-only modules', () => {
    const withQueries = generateHooksModule([makeCap(), makeCap({ name: 'listInvoices' })]);
    expect(withQueries).toContain('import { useState, useEffect, useRef } from "react";');
    expect(withQueries).toContain('const inputKey = JSON.stringify(input);');

    const mutationsOnly = generateHooksModule([makeActionCap()]);
    expect(mutationsOnly).toContain('import { useState, useCallback, useRef } from "react";');
    expect(mutationsOnly).not.toContain('useEffect');

    const empty = generateHooksModule([]);
    expect(empty).toContain('export {};');
  });
});

// ── Streamed answers (`output: streamedBodyOutput`) ──

describe('a capability answering with a streamed body', () => {
  async function streamedCap(kind: 'query' | 'action'): Promise<CapabilityContract> {
    const { streamedBodyOutput } = await import('@plumbus/core');
    return makeCap({
      name: 'downloadInvoicePdf',
      kind,
      output: streamedBodyOutput as never,
    });
  }

  it('types its output as the fetch Response', async () => {
    const code = generateCapabilityTypes(await streamedCap('query'));
    expect(code).toContain('export type DownloadInvoicePdfOutput = Response;');
  });

  it('hands the caller the Response instead of parsing JSON', async () => {
    for (const kind of ['query', 'action'] as const) {
      const code = generateTypedClient(await streamedCap(kind));
      expect(code).toContain('return response;');
      expect(code).not.toContain('unwrapEnvelope<DownloadInvoicePdfOutput>(await response.json())');
      // A refused call is still read as the JSON error body.
      expect(code).toContain('if (!response.ok)');
    }
  });

  it('never shares a streamed GET between callers, even with query dedupe on', async () => {
    const code = generateTypedClient(await streamedCap('query'), { dedupeQueries: true });
    expect(code).not.toContain('sharedQuery(');
    expect(code).toContain('return response;');
  });

  it('leaves a JSON capability as it was', () => {
    const code = generateTypedClient(makeCap());
    expect(code).toContain('return unwrapEnvelope<GetInvoiceOutput>(await response.json());');
  });
});
