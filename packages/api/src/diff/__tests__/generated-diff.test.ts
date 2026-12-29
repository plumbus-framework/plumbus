import { defineCapability, type ApiExposureConfig } from '@plumbus/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildDefaultManifest, diffOpenApi, generateOpenApi } from '../../index.js';

function spec({
  method = 'POST',
  path = '/items',
  input = z.object({}),
  output = z.object({}),
  mode,
  idempotency,
}: {
  method?: 'GET' | 'POST';
  path?: string;
  input?: z.ZodTypeAny;
  output?: z.ZodTypeAny;
  mode?: 'optional' | 'required';
  idempotency?: ApiExposureConfig['idempotency'];
}) {
  const cap = defineCapability({
    name: 'items',
    domain: 'catalog',
    kind: method === 'GET' ? 'query' : 'action',
    input,
    output,
    effects: { data: [], events: [], external: [], ai: false },
    exposeAs: ['api'],
    api: { operationId: 'items', method, path, idempotency },
    idempotency: mode && { mode },
    handler: async () => ({}),
  });
  return generateOpenApi([cap], buildDefaultManifest([cap]));
}

describe('diffOpenApi with generated operations', () => {
  it.each(['/items', '/items/{id}'])('compares the first query parameter on GET %s', (path) => {
    const input = path.includes('{id}') ? z.object({ id: z.string() }) : z.object({});
    const get = (schema: z.ZodTypeAny) => spec({ method: 'GET', path, input: schema });
    const before = get(input);
    const required = get(input.extend({ filter: z.string() }));
    const optional = get(input.extend({ filter: z.string().optional() }));
    expect(diffOpenApi(before, required).breaking).toMatchObject([
      { kind: 'added-required-input', message: expect.stringContaining('"filter"') },
    ]);
    expect(diffOpenApi(before, optional)).toMatchObject({
      breaking: [],
      nonBreaking: [{ kind: 'added-optional-input' }],
    });
    expect(diffOpenApi(optional, before).nonBreaking).toMatchObject([
      { kind: 'removed-request-field' },
    ]);
  });

  it('compares nested object fields and items inside the generated success envelope', () => {
    const response = (item: z.ZodTypeAny) =>
      spec({ output: z.object({ data: z.array(item), count: z.number() }) });
    const before = response(z.object({ id: z.string(), tags: z.array(z.array(z.string())) }));
    const after = response(
      z.object({ tags: z.array(z.array(z.number())), label: z.string().optional() }),
    );
    expect(diffOpenApi(before, after)).toMatchObject({
      breaking: [
        { kind: 'removed-response-field', message: expect.stringContaining('"data[].id"') },
        { kind: 'changed-response-type', message: expect.stringContaining('"data[].tags[][]"') },
      ],
      nonBreaking: [
        {
          kind: 'added-optional-response-field',
          message: expect.stringContaining('"data[].label"'),
        },
      ],
    });
  });

  it('compares arrays at the root of the response data', () => {
    const before = spec({ output: z.array(z.object({ id: z.string() })) });
    const after = spec({ output: z.array(z.object({})) });
    expect(diffOpenApi(before, after).breaking).toMatchObject([
      { kind: 'removed-response-field', message: expect.stringContaining('[].id') },
    ]);
  });

  it('keeps inline objects wrapped in allOf comparable with plain objects', () => {
    const request = (fields: z.ZodTypeAny) => spec({ input: z.object({ item: fields }) });
    const id = z.object({ id: z.string() });
    const wrapped = request(z.intersection(id, z.object({})));
    expect(diffOpenApi(wrapped, request(id))).toEqual({ breaking: [], nonBreaking: [] });
    expect(diffOpenApi(wrapped, request(id.extend({ name: z.string() }))).breaking).toMatchObject([
      { kind: 'added-required-input', message: expect.stringContaining('"item.name"') },
    ]);
  });

  it('reports nested input paths without requiring fields beneath a new optional parent', () => {
    const request = (address: z.ZodTypeAny) =>
      spec({
        input: z.object({ orders: z.array(z.object({ address })) }),
      });
    const before = request(z.object({ street: z.string().optional() }));
    const after = request(
      z.object({
        street: z.string(),
        country: z.string(),
        contact: z.object({ phone: z.string() }).optional(),
      }),
    );
    expect(diffOpenApi(before, after)).toMatchObject({
      breaking: [
        {
          kind: 'added-required-input',
          message: expect.stringContaining('"orders[].address.country"'),
        },
        {
          kind: 'request-field-became-required',
          message: expect.stringContaining('"orders[].address.street"'),
        },
      ],
      nonBreaking: [
        {
          kind: 'added-optional-input',
          message: expect.stringContaining('"orders[].address.contact"'),
        },
      ],
    });
  });

  it('detects mandatory keys and renamed required headers from policy or HTTP overrides', () => {
    const required = spec({ mode: 'required' });
    const custom = spec({ mode: 'optional', idempotency: { required: true, header: 'X-Retry' } });
    for (const before of [spec({}), spec({ mode: 'optional' })]) {
      expect(diffOpenApi(before, required).breaking).toMatchObject([
        {
          kind: 'added-required-idempotency-key',
          message: expect.stringContaining('Idempotency-Key'),
        },
      ]);
    }
    expect(diffOpenApi(required, custom).breaking).toMatchObject([
      { kind: 'changed-idempotency-header', message: expect.stringContaining('X-Retry') },
    ]);
    for (const header of ['IDEMPOTENCY-KEY', '']) {
      expect(
        diffOpenApi(required, spec({ idempotency: { required: true, header } })).breaking,
      ).toEqual([]);
    }
    const relaxed = spec({ mode: 'required', idempotency: { required: false, header: 'X-Retry' } });
    expect(diffOpenApi(required, relaxed).breaking).toEqual([]);
    expect(diffOpenApi(spec({}), relaxed).breaking).toEqual([]);
  });
});
