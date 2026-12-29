import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import type { CapabilityContract } from '../../types/capability.js';
import { renderSkillFile } from '../skill-generator.js';

describe('renderSkillFile', () => {
  it('renders required sections', () => {
    const cap = defineCapability({
      name: 'getUser',
      kind: 'query',
      domain: 'users',
      description: 'Fetch user',
      exposeAs: ['mcp'],
      input: z.object({ userId: z.string() }),
      output: z.object({ id: z.string() }),
      effects: { data: ['User'], events: [], external: [], ai: false },
      access: { scopes: ['users:read'], tenantScoped: true },
      mcp: { dangerous: false, agentTags: ['identity'] },
      handler: async () => ({ id: '1' }),
    });

    const md = renderSkillFile(cap as unknown as CapabilityContract);
    expect(md).toContain('## Name\n\nusers.getUser\n');
    expect(md).toContain('## Required Scopes\n\n- `users:read`\n');
    expect(md).toContain('## Tenant Scoped\n\nyes\n');
    expect(md).toContain('## Agent Tags\n\nidentity\n');
    expect(md).toContain('## Dangerous\n\nno\n');
  });

  it('renders empty scopes gracefully', () => {
    const cap = defineCapability({
      name: 'ping',
      kind: 'query',
      domain: 'ops',
      description: 'Ping',
      exposeAs: ['mcp'],
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => ({ ok: true }),
    });

    const md = renderSkillFile(cap as unknown as CapabilityContract);
    expect(md).toContain('## Required Scopes\n\n(none)\n');
  });
});

describe('renderSkillFile — idempotency', () => {
  it('documents the key for capabilities with a policy', () => {
    const cap = defineCapability({
      name: 'charge',
      domain: 'billing',
      description: 'Charge',
      kind: 'action',
      exposeAs: ['mcp'],
      access: { roles: ['admin'] },
      idempotency: { mode: 'optional' },
      input: z.object({ amount: z.number() }),
      output: z.object({ ok: z.boolean() }),
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => ({ ok: true }),
    });
    const skill = renderSkillFile(cap);
    expect(skill).toContain('## Idempotency');
    expect(skill).toContain('dev.plumbus/idempotency-key');
    expect(skill).toContain('"idempotencyKey"');
  });
});
