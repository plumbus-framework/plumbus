import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import { CapabilityRegistry } from '../../execution/capability-registry.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { AuthContext } from '../../types/security.js';
import { isMcpEligible, isMcpExposed } from '../exposure.js';
import { buildMcpManifest } from '../manifest-generator.js';

describe('buildMcpManifest', () => {
  const base = {
    kind: 'query' as const,
    domain: 'billing',
    input: z.object({ id: z.string() }),
    output: z.object({ id: z.string() }),
    effects: { data: ['Refund'], events: [], external: [], ai: false },
    handler: async () => ({ id: '1' }),
  };

  it('includes only MCP-exposed capabilities', () => {
    const mcpCap = defineCapability({
      ...base,
      name: 'getRefund',
      description: 'Get refund',
      exposeAs: ['mcp'],
    });
    const other = defineCapability({
      ...base,
      name: 'listRefunds',
      description: 'List',
    });
    const registry = new CapabilityRegistry();
    registry.registerAll([mcpCap, other] as unknown as CapabilityContract[]);

    const manifest = buildMcpManifest(registry);
    expect(manifest.tools).toHaveLength(1);
    expect(manifest.tools[0]?.name).toBe('billing.getRefund');
  });

  it('serializes input schema and annotations', () => {
    const cap = defineCapability({
      ...base,
      name: 'approveRefund',
      description: 'Approve',
      exposeAs: ['mcp'],
      mcp: { dangerous: true, agentTags: ['billing'] },
      kind: 'action',
    });
    const registry = new CapabilityRegistry();
    registry.register(cap as unknown as CapabilityContract);

    const tool = buildMcpManifest(registry).tools[0];
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      properties: { id: { type: 'string' } },
    });
    expect(tool?.annotations.destructiveHint).toBe(true);
    expect(tool?.annotations.readOnlyHint).toBe(false);
    expect(tool?.agentTags).toEqual(['billing']);
  });

  it('tag-only does not expose', () => {
    const cap = defineCapability({
      ...base,
      name: 'tagged',
      description: 'x',
      tags: ['mcp:expose'],
    });
    expect(isMcpExposed(cap as unknown as CapabilityContract)).toBe(false);
  });

  describe('per-caller filtering', () => {
    const publicCap = defineCapability({
      ...base,
      name: 'ping',
      description: 'Ping',
      exposeAs: ['mcp'],
      access: { public: true },
    });
    const adminCap = defineCapability({
      ...base,
      name: 'purge',
      description: 'Purge',
      exposeAs: ['mcp'],
      access: { roles: ['admin'] },
    });
    const tenantCap = defineCapability({
      ...base,
      name: 'tenantReport',
      description: 'Tenant report',
      exposeAs: ['mcp'],
      access: { roles: ['user'], tenantScoped: true },
    });
    const crossTenantCap = defineCapability({
      ...base,
      name: 'globalReport',
      description: 'Global report',
      exposeAs: ['mcp'],
      access: { roles: ['user'], tenantScoped: false },
    });
    const registry = new CapabilityRegistry();
    registry.registerAll([
      publicCap,
      adminCap,
      tenantCap,
      crossTenantCap,
    ] as unknown as CapabilityContract[]);

    const names = (auth?: AuthContext, isToolAvailable?: (cap: CapabilityContract) => boolean) =>
      buildMcpManifest(registry, { auth, isToolAvailable })
        .tools.map((t) => t.name)
        .sort();
    const anonymous: AuthContext = { roles: [], scopes: [], provider: 'anonymous' };
    const user: AuthContext = { userId: 'u1', roles: ['user'], scopes: [], provider: 'jwt' };

    it('returns every eligible tool when no options are given', () => {
      expect(buildMcpManifest(registry)).toEqual(buildMcpManifest(registry, {}));
      expect(names()).toEqual([
        'billing.globalReport',
        'billing.ping',
        'billing.purge',
        'billing.tenantReport',
      ]);
    });

    it('keeps only tools the access policy allows for the caller', () => {
      expect(names(anonymous)).toEqual(['billing.ping']);
      expect(names({ ...user, roles: ['admin'], tenantId: 't1' })).toEqual([
        'billing.ping',
        'billing.purge',
      ]);
    });

    it('hides tenant-scoped tools from callers without a tenant', () => {
      expect(names(user)).toEqual(['billing.globalReport', 'billing.ping']);
      expect(names({ ...user, tenantId: 't1' })).toEqual([
        'billing.globalReport',
        'billing.ping',
        'billing.tenantReport',
      ]);
    });

    it('applies isToolAvailable, with an anonymous context when auth is omitted', () => {
      const seen: AuthContext[] = [];
      const result = buildMcpManifest(registry, {
        isToolAvailable: (cap, auth) => {
          seen.push(auth);
          return cap.name !== 'purge';
        },
      });
      expect(result.tools.map((t) => t.name)).not.toContain('billing.purge');
      expect(seen[0]?.provider).toBe('anonymous');
      expect(seen[0]?.userId).toBeUndefined();
      expect(names(user, (cap) => cap.name !== 'ping')).toEqual(['billing.globalReport']);
    });
  });

  it('never lists event handlers, even when they claim MCP exposure', () => {
    const query = defineCapability({
      ...base,
      name: 'getRefund',
      description: 'Get refund',
      exposeAs: ['mcp'],
    }) as unknown as CapabilityContract;
    // defineCapability refuses this combination; a hand-built contract can still reach a registry.
    const handler = { ...query, name: 'onRefund', kind: 'eventHandler' } as CapabilityContract;
    expect(isMcpExposed(handler)).toBe(true);
    expect(isMcpEligible(handler)).toBe(false);
    expect(isMcpEligible(query)).toBe(true);
    const registry = new CapabilityRegistry();
    registry.registerAll([query, handler]);
    expect(buildMcpManifest(registry).tools.map((t) => t.name)).toEqual(['billing.getRefund']);
  });
});

describe('buildMcpManifest — idempotent tools', () => {
  it('injects an optional idempotencyKey argument only for capabilities with a policy', () => {
    const effects = { data: [], events: [], external: [], ai: false };
    const charge = defineCapability({
      name: 'charge',
      domain: 'billing',
      description: 'Charge',
      kind: 'action',
      exposeAs: ['mcp'],
      access: { roles: ['admin'] },
      idempotency: { mode: 'required' },
      input: z.object({ amount: z.number() }),
      output: z.object({ ok: z.boolean() }),
      effects,
      handler: async () => ({ ok: true }),
    });
    const refund = defineCapability({
      name: 'refund',
      domain: 'billing',
      description: 'Refund',
      kind: 'action',
      exposeAs: ['mcp'],
      access: { roles: ['admin'] },
      input: z.object({ amount: z.number() }),
      output: z.object({ ok: z.boolean() }),
      effects,
      handler: async () => ({ ok: true }),
    });
    const registry = new CapabilityRegistry();
    registry.register(charge);
    registry.register(refund);
    const { tools } = buildMcpManifest(registry);
    const chargeSchema = tools.find((t) => t.name === 'billing.charge')?.inputSchema as {
      properties: Record<string, { type: string; description: string }>;
      required?: string[];
    };
    expect(chargeSchema.properties.idempotencyKey?.type).toBe('string');
    expect(chargeSchema.properties.idempotencyKey?.description).toMatch(/^Required/);
    expect(chargeSchema.properties.idempotencyKey?.description).toMatch(/retry/);
    expect(chargeSchema.required ?? []).not.toContain('idempotencyKey');
    const refundSchema = tools.find((t) => t.name === 'billing.refund')?.inputSchema as {
      properties: Record<string, unknown>;
    };
    expect(refundSchema.properties).not.toHaveProperty('idempotencyKey');
  });
});
