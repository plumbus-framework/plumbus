import { defineCapability } from '@plumbus/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { resolveExposure } from '../resolve.js';
import { validatePathParams } from '../path-params.js';

describe('validatePathParams', () => {
  function getItem(input: z.AnyZodObject, path: string) {
    return defineCapability({
      name: 'getItem',
      kind: 'query',
      domain: 'billing',
      input,
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      exposeAs: ['api'],
      api: { operationId: 'getItem', method: 'GET', path },
      handler: async () => ({ ok: true }),
    });
  }

  it('flags unmapped path parameters', () => {
    const cap = getItem(z.object({}), '/items/{itemId}');
    const resolved = resolveExposure(cap);
    const findings = validatePathParams(cap, resolved);
    expect(findings.some((f) => f.code === 'manifest.path-param-unmapped')).toBe(true);
  });

  it('flags duplicate path parameter tokens', () => {
    const cap = getItem(z.object({ itemId: z.string() }), '/items/{itemId}/related/{itemId}');
    const resolved = resolveExposure(cap);
    const findings = validatePathParams(cap, resolved);
    expect(findings.some((f) => f.code === 'manifest.path-param-collision')).toBe(true);
  });
});
