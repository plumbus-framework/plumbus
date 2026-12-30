import { defineCapability } from '@plumbus/core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ApiManifest } from '../../manifest/types.js';
import { mapCoreError } from '../../runtime/envelope.js';
import { generateOpenApi } from '../generate.js';

function apiCap() {
  return defineCapability({
    name: 'getRefund',
    kind: 'query',
    domain: 'billing',
    description: 'Get refund',
    input: z.object({ refundId: z.string() }),
    output: z.object({ refundId: z.string(), status: z.string() }),
    effects: { data: ['Refund'], events: [], external: [], ai: false },
    exposeAs: ['api'],
    api: {
      operationId: 'getRefund',
      method: 'GET',
      path: '/refunds/{refundId}',
      stability: 'deprecated',
      auth: { scopes: ['refunds:read'] },
    },
    handler: async (_ctx, input) => ({ refundId: input.refundId, status: 'ok' }),
  });
}

const manifest: ApiManifest = {
  apiVersion: 'plumbus.dev/v1',
  name: 'partner-api',
  basePath: '/api/v1',
  identity: { defaultSecurityScheme: 'partnerOAuth', audience: 'partners' },
  securitySchemes: {
    partnerOAuth: {
      type: 'oauth2',
      flows: {
        clientCredentials: {
          tokenUrl: 'https://identity.example.com/oauth2/token',
          scopes: { 'refunds:read': 'Read refunds' },
        },
      },
    },
  },
  expose: [
    {
      capability: 'billing.getRefund',
      operationId: 'getRefund',
      method: 'GET',
      path: '/refunds/{refundId}',
      auth: { scopes: ['refunds:read'] },
    },
  ],
};

describe('generateOpenApi', () => {
  it('emits per-field path parameters for GET', () => {
    const doc = generateOpenApi([apiCap()], manifest);
    const path = doc.paths['/refunds/{refundId}'];
    expect(path).toBeDefined();
    const getOp = path?.get as Record<string, unknown>;
    expect(getOp).toBeDefined();
    const params = getOp.parameters as {
      in: string;
      name: string;
      schema: Record<string, unknown>;
    }[];
    const refundParam = params.find((p) => p.name === 'refundId');
    expect(refundParam?.in).toBe('path');
    expect(refundParam?.schema).toHaveProperty('type', 'string');
  });

  it('emits per-field query parameters for GET list operations', () => {
    const listCap = defineCapability({
      name: 'listRefunds',
      kind: 'query',
      domain: 'billing',
      input: z.object({ limit: z.number(), status: z.string().optional() }),
      output: z.object({ items: z.array(z.string()) }),
      effects: { data: [], events: [], external: [], ai: false },
      exposeAs: ['api'],
      api: { operationId: 'listRefunds', method: 'GET', path: '/refunds' },
      handler: async () => ({ items: [] }),
    });
    const listManifest: ApiManifest = {
      ...manifest,
      expose: [
        {
          capability: 'billing.listRefunds',
          operationId: 'listRefunds',
          method: 'GET',
          path: '/refunds',
        },
      ],
    };
    const doc = generateOpenApi([listCap], listManifest);
    const getOp = doc.paths['/refunds']?.get as {
      parameters?: { in: string; name: string }[];
    };
    const names = getOp.parameters?.map((p) => `${p.in}:${p.name}`) ?? [];
    expect(names).toContain('query:limit');
    expect(names).toContain('query:status');
  });

  it('omits non-api capabilities', () => {
    const internal = defineCapability({
      name: 'internal',
      kind: 'query',
      domain: 'billing',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => ({ ok: true }),
    });
    const doc = generateOpenApi([apiCap(), internal], manifest);
    expect(Object.keys(doc.paths)).toHaveLength(1);
  });

  it('includes security scopes and declares explicit oauth2 scheme', () => {
    const doc = generateOpenApi([apiCap()], manifest);
    const getOp = doc.paths['/refunds/{refundId}']?.get as {
      security?: { partnerOAuth: string[] }[];
    };
    expect(getOp.security?.[0]?.partnerOAuth).toContain('refunds:read');
    const schemes = doc.components?.securitySchemes as Record<
      string,
      { flows?: { clientCredentials?: { tokenUrl?: string; scopes?: Record<string, string> } } }
    >;
    expect(schemes.partnerOAuth).toBeDefined();
    expect(schemes.partnerOAuth?.flows?.clientCredentials?.tokenUrl).toBe(
      'https://identity.example.com/oauth2/token',
    );
    expect(schemes.partnerOAuth?.flows?.clientCredentials?.scopes?.['refunds:read']).toBe(
      'Read refunds',
    );
    expect(schemes.oauth2).toBeUndefined();
  });

  it('does not invent oauth2 from scopes alone', () => {
    const scopesOnlyManifest: ApiManifest = {
      ...manifest,
      identity: undefined,
      securitySchemes: undefined,
      expose: [
        {
          capability: 'billing.getRefund',
          operationId: 'getRefund',
          method: 'GET',
          path: '/refunds/{refundId}',
          auth: { scopes: ['refunds:read'] },
        },
      ],
    };
    const doc = generateOpenApi([apiCap()], scopesOnlyManifest);
    const getOp = doc.paths['/refunds/{refundId}']?.get as { security?: unknown };
    expect(getOp.security).toBeUndefined();
    expect(doc.components?.securitySchemes).toEqual({});
  });

  it('warns on duplicate method+path', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dupCap = defineCapability({
      name: 'getRefundDup',
      kind: 'query',
      domain: 'billing',
      input: z.object({ refundId: z.string() }),
      output: z.object({ refundId: z.string() }),
      effects: { data: [], events: [], external: [], ai: false },
      exposeAs: ['api'],
      api: { operationId: 'getRefundDup', method: 'GET', path: '/refunds/{refundId}' },
      handler: async (_ctx, input) => ({ refundId: input.refundId }),
    });
    const dupManifest: ApiManifest = {
      ...manifest,
      expose: [
        ...manifest.expose,
        {
          capability: 'billing.getRefundDup',
          operationId: 'getRefundDup',
          method: 'GET',
          path: '/refunds/{refundId}',
        },
      ],
    };
    generateOpenApi([apiCap(), dupCap], dupManifest);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('maps legacy defaultAuth to bearer and x-plumbus-required-scopes', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const legacyManifest: ApiManifest = {
      apiVersion: 'plumbus.dev/v1',
      name: 'partner-api',
      basePath: '/api/v1',
      identity: { defaultAuth: 'partnerOAuth' },
      expose: [
        {
          capability: 'billing.getRefund',
          operationId: 'getRefund',
          method: 'GET',
          path: '/refunds/{refundId}',
          auth: { scopes: ['refunds:read'] },
        },
      ],
    };
    const doc = generateOpenApi([apiCap()], legacyManifest);
    const getOp = doc.paths['/refunds/{refundId}']?.get as {
      security?: { bearer?: string[] }[];
      'x-plumbus-required-scopes'?: string[];
    };
    expect(getOp.security?.[0]?.bearer).toEqual([]);
    expect(getOp['x-plumbus-required-scopes']).toEqual(['refunds:read']);
    const schemes = doc.components?.securitySchemes as Record<
      string,
      { type?: string; scheme?: string }
    >;
    expect(schemes.bearer).toEqual({ type: 'http', scheme: 'bearer' });
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('supports auth.scheme alternatives as OpenAPI security OR', () => {
    const altManifest: ApiManifest = {
      ...manifest,
      securitySchemes: {
        partnerOAuth: manifest.securitySchemes?.partnerOAuth ?? {
          type: 'oauth2',
          flows: {
            clientCredentials: {
              tokenUrl: 'https://identity.example.com/oauth2/token',
            },
          },
        },
        sessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'plumbus_session',
        },
      },
      expose: [
        {
          capability: 'billing.getRefund',
          operationId: 'getRefund',
          method: 'GET',
          path: '/refunds/{refundId}',
          auth: { scheme: ['partnerOAuth', 'sessionCookie'], scopes: ['refunds:read'] },
        },
      ],
    };
    const doc = generateOpenApi([apiCap()], altManifest);
    const getOp = doc.paths['/refunds/{refundId}']?.get as {
      security?: Record<string, string[]>[];
    };
    expect(getOp.security).toHaveLength(2);
    expect(getOp.security?.[0]?.partnerOAuth).toContain('refunds:read');
    expect(getOp.security?.[1]?.sessionCookie).toEqual([]);
  });

  it('marks deprecated operations', () => {
    const doc = generateOpenApi([apiCap()], manifest);
    const getOp = doc.paths['/refunds/{refundId}']?.get as { deprecated?: boolean };
    expect(getOp.deprecated).toBe(true);
  });

  it('error envelope component present', () => {
    const doc = generateOpenApi([apiCap()], manifest);
    const schemas = doc.components?.schemas as Record<string, unknown>;
    expect(schemas.ApiErrorEnvelope).toBeDefined();
  });

  it('operation responses include 503 authentication_unavailable', () => {
    const doc = generateOpenApi([apiCap()], manifest);
    const getOp = doc.paths['/refunds/{refundId}']?.get as {
      responses?: Record<string, unknown>;
    };
    expect(getOp.responses).toHaveProperty('503');
    expect(getOp.responses).toHaveProperty('401');
    expect(getOp.responses).toHaveProperty('403');
  });

  it('uses server basePath with route-relative paths', () => {
    const doc = generateOpenApi([apiCap()], manifest);
    expect(doc.servers?.[0]?.url).toBe('/api/v1');
    expect(doc.paths['/refunds/{refundId}']).toBeDefined();
    expect(doc.paths['/api/v1/refunds/{refundId}']).toBeUndefined();
  });

  it('includes access.scopes when manifest auth scopes are absent', () => {
    const cap = defineCapability({
      name: 'approveRefund',
      kind: 'action',
      domain: 'billing',
      input: z.object({ refundId: z.string(), note: z.string().optional() }),
      output: z.object({ refundId: z.string(), status: z.string() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { scopes: ['refunds:write'] },
      exposeAs: ['api'],
      api: {
        operationId: 'approveRefund',
        method: 'POST',
        path: '/refunds/{refundId}/approve',
      },
      handler: async (_ctx, input) => ({ refundId: input.refundId, status: 'ok' }),
    });
    const approveManifest: ApiManifest = {
      ...manifest,
      identity: { defaultSecurityScheme: 'partnerOAuth' },
      expose: [
        {
          capability: 'billing.approveRefund',
          operationId: 'approveRefund',
          method: 'POST',
          path: '/refunds/{refundId}/approve',
        },
      ],
    };
    const doc = generateOpenApi([cap], approveManifest);
    const postOp = doc.paths['/refunds/{refundId}/approve']?.post as {
      security?: { partnerOAuth: string[] }[];
    };
    expect(postOp.security?.[0]?.partnerOAuth).toContain('refunds:write');
    const schemes = doc.components?.securitySchemes as Record<
      string,
      { flows?: { clientCredentials?: { scopes?: Record<string, string> } } }
    >;
    expect(
      schemes.partnerOAuth?.flows?.clientCredentials?.scopes?.['refunds:write'],
    ).toBeUndefined();
  });

  it('omits path parameters from non-GET requestBody schema', () => {
    const cap = defineCapability({
      name: 'approveRefund',
      kind: 'action',
      domain: 'billing',
      input: z.object({ refundId: z.string(), note: z.string().optional() }),
      output: z.object({ refundId: z.string(), status: z.string() }),
      effects: { data: [], events: [], external: [], ai: false },
      exposeAs: ['api'],
      api: {
        operationId: 'approveRefund',
        method: 'POST',
        path: '/refunds/{refundId}/approve',
      },
      handler: async (_ctx, input) => ({ refundId: input.refundId, status: 'ok' }),
    });
    const approveManifest: ApiManifest = {
      ...manifest,
      expose: [
        {
          capability: 'billing.approveRefund',
          operationId: 'approveRefund',
          method: 'POST',
          path: '/refunds/{refundId}/approve',
        },
      ],
    };
    const doc = generateOpenApi([cap], approveManifest);
    const postOp = doc.paths['/refunds/{refundId}/approve']?.post as {
      requestBody?: {
        content?: { 'application/json'?: { schema?: { properties?: Record<string, unknown> } } };
      };
    };
    const props = postOp.requestBody?.content?.['application/json']?.schema?.properties ?? {};
    expect(props).toHaveProperty('note');
    expect(props).not.toHaveProperty('refundId');
  });

  it('mutating a generated OpenAPI document does not affect subsequent calls', () => {
    const cap = defineCapability({
      name: 'mutateCheck',
      kind: 'action',
      domain: 'billing',
      input: z.object({
        refundId: z.string().uuid(),
        meta: z.object({ reason: z.string() }),
      }),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      exposeAs: ['api'],
      api: {
        operationId: 'mutateCheck',
        method: 'POST',
        path: '/refunds/{refundId}/check',
      },
      handler: async () => ({ ok: true }),
    });
    const m: ApiManifest = {
      ...manifest,
      expose: [
        {
          capability: 'billing.mutateCheck',
          operationId: 'mutateCheck',
          method: 'POST',
          path: '/refunds/{refundId}/check',
        },
      ],
    };

    const doc1 = generateOpenApi([cap], m);
    const op1 = doc1.paths['/refunds/{refundId}/check']?.post as {
      parameters: Array<{ schema: Record<string, unknown> }>;
      requestBody: {
        content: {
          'application/json': { schema: { properties: Record<string, Record<string, unknown>> } };
        };
      };
      responses: {
        '200': {
          content: {
            'application/json': {
              schema: { allOf: Array<{ properties?: { data?: Record<string, unknown> } }> };
            };
          };
        };
      };
    };
    op1.parameters[0].schema.type = 'POISONED';
    (
      op1.requestBody.content['application/json'].schema.properties.meta.properties as Record<
        string,
        Record<string, unknown>
      >
    ).reason.type = 'POISONED';
    const dataSchema1 = op1.responses['200'].content['application/json'].schema.allOf[1]?.properties
      ?.data as Record<string, unknown>;
    dataSchema1.type = 'POISONED';

    const doc2 = generateOpenApi([cap], m);
    const op2 = doc2.paths['/refunds/{refundId}/check']?.post as typeof op1;
    expect(op2.parameters[0].schema.type).toBe('string');
    expect(
      (
        op2.requestBody.content['application/json'].schema.properties.meta.properties as Record<
          string,
          Record<string, unknown>
        >
      ).reason.type,
    ).toBe('string');
    const dataSchema2 = op2.responses['200'].content['application/json'].schema.allOf[1]?.properties
      ?.data as Record<string, unknown>;
    expect(dataSchema2.type).toBe('object');
  });
});

describe('mapCoreError', () => {
  it('mapCoreError maps validation to validation_failed', () => {
    const { body } = mapCoreError({ code: 'validation', message: 'bad' }, 'req_1', 'v1');
    expect(body.error.code).toBe('validation_failed');
  });

  it('mapCoreError maps notFound to not_found', () => {
    const { body } = mapCoreError({ code: 'notFound', message: 'x' }, 'req_1', 'v1');
    expect(body.error.code).toBe('not_found');
  });

  it('mapCoreError maps forbidden to forbidden', () => {
    const { body } = mapCoreError({ code: 'forbidden', message: 'x' }, 'req_1', 'v1');
    expect(body.error.code).toBe('forbidden');
  });

  it('mapCoreError maps conflict to conflict', () => {
    const { body } = mapCoreError({ code: 'conflict', message: 'x' }, 'req_1', 'v1');
    expect(body.error.code).toBe('conflict');
  });

  it('mapCoreError maps internal to internal_error with generic message', () => {
    const { body } = mapCoreError({ code: 'internal', message: 'secret details' }, 'req_1', 'v1');
    expect(body.error.code).toBe('internal_error');
    expect(body.error.message).toBe('An internal error occurred');
  });
});

it('refuses to advertise query API keys that the runtime does not read', () => {
  expect(() =>
    generateOpenApi([apiCap()], {
      ...manifest,
      securitySchemes: { key: { type: 'apiKey', in: 'query', name: 'api_key' } },
    }),
  ).toThrow('Query-string API keys');
});

describe('generateOpenApi — a streamed answer', () => {
  it('documents the bytes, not a JSON envelope', async () => {
    const { streamedBodyOutput, streamedBody } = await import('@plumbus/core');
    const { Readable } = await import('node:stream');
    const cap = defineCapability({
      name: 'downloadRefundReceipt',
      kind: 'query',
      domain: 'billing',
      description: 'Download a refund receipt',
      input: z.object({ refundId: z.string() }),
      output: streamedBodyOutput,
      effects: { data: ['Refund'], events: [], external: [], ai: false },
      exposeAs: ['api'],
      api: {
        operationId: 'downloadRefundReceipt',
        method: 'GET',
        path: '/refunds/{refundId}/receipt',
      },
      handler: async () => streamedBody(Readable.from([]), { contentType: 'application/pdf' }),
    });
    const doc = generateOpenApi([cap], { ...manifest, expose: [] });
    const [path] = Object.keys(doc.paths);
    expect(path).toMatch(/\/refunds\/\{refundId\}\/receipt$/);
    const op = (doc.paths[path as string] as Record<string, any>).get;
    expect(op.responses['200'].content).toEqual({
      'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
    });
    // A JSON capability keeps its envelope.
    const json = generateOpenApi([apiCap()], manifest);
    const jsonOp = (Object.values(json.paths)[0] as Record<string, any>).get;
    expect(Object.keys(jsonOp.responses['200'].content)).toEqual(['application/json']);
  });
});

describe('generateOpenApi — an upload', () => {
  it('documents the body as bytes and the other fields as optional query and header input', async () => {
    const { streamedUploadInput } = await import('@plumbus/core');
    const cap = defineCapability({
      name: 'attachRefundReceipt',
      kind: 'action',
      domain: 'billing',
      description: 'Attach a receipt',
      input: z.object({
        refundId: z.string(),
        note: z.string(),
        file: streamedUploadInput({ maxBytes: 2048, contentTypes: ['image/png'] }),
      }),
      output: z.object({ ok: z.boolean() }),
      effects: { data: ['Refund'], events: [], external: [], ai: false },
      exposeAs: ['api'],
      api: {
        operationId: 'attachRefundReceipt',
        method: 'POST',
        path: '/refunds/{refundId}/receipt',
      },
      handler: async () => ({ ok: true }),
    });
    const doc = generateOpenApi([cap], { ...manifest, expose: [] });
    const op = (Object.values(doc.paths)[0] as Record<string, any>).post;
    expect(op.requestBody.content).toEqual({
      'image/png': { schema: { type: 'string', format: 'binary' } },
    });
    expect(op.parameters.map((p: any) => `${p.in}:${p.name}:${p.required}`)).toEqual([
      'path:refundId:true',
      'query:note:false',
      'header:x-plumbus-input:false',
    ]);
    expect(op['x-plumbus-upload']).toEqual({ maxBytes: 2048 });
  });
});
