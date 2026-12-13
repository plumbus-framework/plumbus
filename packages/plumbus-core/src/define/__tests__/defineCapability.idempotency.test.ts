import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../defineCapability.js';

const base = {
  name: 'charge',
  domain: 'billing',
  input: z.object({ amount: z.number() }),
  output: z.object({ ok: z.boolean() }),
  effects: { data: [], events: [], external: [], ai: false },
  access: { roles: ['admin'] },
  handler: async () => ({ ok: true }),
};

describe('defineCapability idempotency policy', () => {
  it('accepts a policy on action and job capabilities and freezes it', () => {
    const action = defineCapability({
      ...base,
      kind: 'action',
      idempotency: { mode: 'required', ttl: '24h' },
    });
    expect(action.idempotency).toEqual({ mode: 'required', ttl: '24h' });
    expect(Object.isFrozen(action.idempotency)).toBe(true);
    const job = defineCapability({ ...base, kind: 'job', idempotency: { mode: 'optional' } });
    expect(job.idempotency?.mode).toBe('optional');
  });

  it('rejects a policy on query and eventHandler capabilities', () => {
    expect(() =>
      defineCapability({ ...base, kind: 'query', idempotency: { mode: 'optional' } }),
    ).toThrow(/only valid for action and job/);
    expect(() =>
      defineCapability({ ...base, kind: 'eventHandler', idempotency: { mode: 'optional' } }),
    ).toThrow(/only valid for action and job/);
  });

  it('rejects unknown modes, bad TTLs and extra keys', () => {
    expect(() =>
      defineCapability({ ...base, kind: 'action', idempotency: { mode: 'always' as never } }),
    ).toThrow(/invalid idempotency policy/);
    expect(() =>
      defineCapability({
        ...base,
        kind: 'action',
        idempotency: { mode: 'required', ttl: '1 day' },
      }),
    ).toThrow(/ttl must be a positive duration/);
    expect(() =>
      defineCapability({
        ...base,
        kind: 'action',
        idempotency: { mode: 'required', ttl: '0s' },
      }),
    ).toThrow(/ttl must be a positive duration/);
    expect(() =>
      defineCapability({
        ...base,
        kind: 'action',
        idempotency: { mode: 'required', header: 'X' } as never,
      }),
    ).toThrow(/invalid idempotency policy/);
  });
});
