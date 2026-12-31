import { defineCapability } from '@plumbus/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildDefaultManifest } from '../../manifest/index.js';
import type { ApiPolicy } from '../types.js';
import { validatePolicy } from '../validate-policy.js';

describe('validatePolicy', () => {
  function listUsers(input: z.AnyZodObject) {
    return defineCapability({
      name: 'listUsers',
      kind: 'query',
      domain: 'billing',
      input,
      output: z.object({ users: z.array(z.string()) }),
      effects: { data: [], events: [], external: [], ai: false },
      exposeAs: ['api'],
      api: { operationId: 'listUsers', method: 'GET', path: '/users' },
      handler: async () => ({ users: [] }),
    });
  }

  function checkRefundGet(input: z.AnyZodObject, methodSemantics: ApiPolicy['methodSemantics']) {
    const cap = defineCapability({
      name: 'approveRefund',
      kind: 'action',
      domain: 'billing',
      input,
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      exposeAs: ['api'],
      api: { operationId: 'approveRefund', method: 'GET', path: '/refunds' },
      handler: async () => ({ ok: true }),
    });

    return validatePolicy({ ...buildDefaultManifest([cap]), policy: { methodSemantics } }, [cap]);
  }

  it('flags tenantId in query under auth-context', () => {
    const cap = listUsers(z.object({ tenantId: z.string() }));
    const tenantRouting = { mode: 'auth-context' as const, forbidExplicitTenantInput: true };
    const findings = validatePolicy({ ...buildDefaultManifest([cap]), policy: { tenantRouting } }, [
      cap,
    ]);
    expect(findings.some((f) => f.code === 'policy.tenant-input-forbidden')).toBe(true);
  });

  it('flags mutation capability over GET', () => {
    const findings = checkRefundGet(z.object({ refundId: z.string() }), {
      forbidMutationOverGet: true,
    });
    expect(findings.some((f) => f.code === 'policy.mutation-over-get')).toBe(true);
  });

  it('flags non-query GET with non-path input fields', () => {
    const findings = checkRefundGet(z.object({ refundId: z.string(), reason: z.string() }), {
      forbidGetBody: true,
    });
    expect(findings.some((f) => f.code === 'policy.get-with-body')).toBe(true);
  });

  it('flags public capability with test intent enabled', () => {
    const cap = defineCapability({
      name: 'health',
      kind: 'query',
      domain: 'billing',
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      access: { public: true },
      exposeAs: ['api'],
      api: {
        operationId: 'health',
        method: 'GET',
        path: '/health',
        test: { enabled: true, modes: ['validate-only'] },
      },
      handler: async () => ({ ok: true }),
    });

    const findings = validatePolicy(buildDefaultManifest([cap]), [cap]);
    expect(findings.some((f) => f.code === 'policy.public-test-forbidden')).toBe(true);
  });

  it('allows query capability over GET', () => {
    const cap = listUsers(z.object({}));
    const policy = { methodSemantics: { forbidMutationOverGet: true } };
    const findings = validatePolicy({ ...buildDefaultManifest([cap]), policy }, [cap]);
    expect(findings.some((f) => f.code === 'policy.mutation-over-get')).toBe(false);
  });
});
