import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineCapability } from '../../define/defineCapability.js';
import { McpToolNameConflictError } from '../../errors/index.js';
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

describe('buildMcpManifest — caching, invalidation, and mutation safety', () => {
  const base = {
    kind: 'query' as const,
    domain: 'orders',
    input: z.object({ id: z.string() }),
    output: z.object({ ok: z.boolean() }),
    effects: { data: [], events: [], external: [], ai: false },
    access: { roles: ['agent'] },
    handler: async () => ({ ok: true }),
  };

  it('prevents cache poisoning when caller mutates manifest.tools or attempts to mutate tool definitions', () => {
    const cap = defineCapability({
      ...base,
      name: 'getOrder',
      description: 'Get order',
      exposeAs: ['mcp'],
    });
    const registry = new CapabilityRegistry();
    registry.register(cap as unknown as CapabilityContract);

    const m1 = buildMcpManifest(registry, { outputSchemas: true });
    expect(m1.tools).toHaveLength(1);
    expect(Object.isFrozen(m1.tools[0])).toBe(true);
    expect(Object.isFrozen(m1.tools[0]?.annotations)).toBe(true);
    expect(Object.isFrozen(m1.tools[0]?.inputSchema)).toBe(true);

    // Mutating the returned manifest array cannot affect subsequent calls.
    m1.tools.length = 0;
    const m2 = buildMcpManifest(registry, { outputSchemas: true });
    expect(m2.tools).toHaveLength(1);
    expect(m2.tools[0]?.name).toBe('orders.getOrder');

    // Mutating the tool itself fails in strict mode.
    expect(() => {
      (m2.tools[0] as unknown as Record<string, unknown>).description = 'poisoned';
    }).toThrow(TypeError);
    expect(buildMcpManifest(registry, { outputSchemas: true }).tools[0]?.description).toBe(
      'Get order',
    );

    // outputSchemas: false vs true stay isolated.
    expect(
      buildMcpManifest(registry, { outputSchemas: false }).tools[0]?.outputSchema,
    ).toBeUndefined();
    expect(
      buildMcpManifest(registry, { outputSchemas: true }).tools[0]?.outputSchema,
    ).toBeDefined();
  });

  it('invalidates cached registry manifest when new capabilities are registered dynamically', () => {
    const registry = new CapabilityRegistry();
    const capA = defineCapability({
      ...base,
      name: 'first',
      description: 'First',
      exposeAs: ['mcp'],
    });
    registry.register(capA as unknown as CapabilityContract);
    expect(buildMcpManifest(registry).tools.map((t) => t.name)).toEqual(['orders.first']);

    const capB = defineCapability({
      ...base,
      name: 'second',
      description: 'Second',
      exposeAs: ['mcp'],
    });
    registry.register(capB as unknown as CapabilityContract);
    expect(buildMcpManifest(registry).tools.map((t) => t.name)).toEqual([
      'orders.first',
      'orders.second',
    ]);

    // Adding a conflicting tool name after cache population still throws.
    const conflict = defineCapability({
      ...base,
      name: 'third',
      description: 'Conflict',
      exposeAs: ['mcp'],
      mcp: { name: 'orders.first' },
    });
    registry.register(conflict as unknown as CapabilityContract);
    expect(() => buildMcpManifest(registry)).toThrow(McpToolNameConflictError);
  });

  it('falls back cleanly for mocked or subclassed registries with overridden getAll()', () => {
    const capA = defineCapability({
      ...base,
      name: 'alpha',
      description: 'Alpha',
      exposeAs: ['mcp'],
    }) as unknown as CapabilityContract;
    const capB = defineCapability({
      ...base,
      name: 'beta',
      description: 'Beta',
      exposeAs: ['mcp'],
    }) as unknown as CapabilityContract;

    let current = [capA];
    const mockRegistry = {
      getAll: () => current,
    } as unknown as CapabilityRegistry;

    expect(buildMcpManifest(mockRegistry).tools.map((t) => t.name)).toEqual(['orders.alpha']);
    current = [capA, capB];
    expect(buildMcpManifest(mockRegistry).tools.map((t) => t.name)).toEqual([
      'orders.alpha',
      'orders.beta',
    ]);

    class CustomRegistry extends CapabilityRegistry {
      extra: CapabilityContract[] = [];
      override getAll(): CapabilityContract[] {
        return [...super.getAll(), ...this.extra];
      }
    }
    const sub = new CustomRegistry();
    sub.register(capA);
    expect(buildMcpManifest(sub).tools.map((t) => t.name)).toEqual(['orders.alpha']);
    sub.extra.push(capB);
    expect(buildMcpManifest(sub).tools.map((t) => t.name)).toEqual(['orders.alpha', 'orders.beta']);
  });

  it('does not cache unfrozen capabilities so post-register mutations are observed', () => {
    const mutableCap: CapabilityContract = {
      ...base,
      name: 'mutableTool',
      description: 'Initial',
      exposeAs: ['mcp'],
    } as unknown as CapabilityContract;
    const registry = new CapabilityRegistry();
    registry.register(mutableCap);

    expect(buildMcpManifest(registry).tools[0]?.description).toBe('Initial');
    (mutableCap as { description?: string }).description = 'Updated';
    expect(buildMcpManifest(registry).tools[0]?.description).toBe('Updated');
  });

  it('evaluates auth roles, internal->system mapping, scopes, and serviceAccounts dynamically', () => {
    const registry = new CapabilityRegistry();
    registry.registerAll([
      defineCapability({
        ...base,
        name: 'sysOnly',
        description: 'System',
        exposeAs: ['mcp'],
        access: { roles: ['system'] },
      }),
      defineCapability({
        ...base,
        name: 'scoped',
        description: 'Scoped',
        exposeAs: ['mcp'],
        access: { scopes: ['orders:read', 'orders:write'] },
      }),
      defineCapability({
        ...base,
        name: 'svcOnly',
        description: 'Service account',
        exposeAs: ['mcp'],
        access: { serviceAccounts: ['svc-bot'], roles: ['nobody'] },
      }),
    ] as unknown as CapabilityContract[]);

    const internalAuth: AuthContext = {
      userId: 'u-int',
      roles: [],
      scopes: [],
      provider: 'internal',
      internal: true,
    };
    expect(buildMcpManifest(registry, { auth: internalAuth }).tools.map((t) => t.name)).toEqual([
      'orders.sysOnly',
    ]);

    const scopedAuth: AuthContext = {
      userId: 'u-scoped',
      roles: [],
      scopes: ['orders:read', 'orders:write'],
      provider: 'jwt',
    };
    expect(buildMcpManifest(registry, { auth: scopedAuth }).tools.map((t) => t.name)).toEqual([
      'orders.scoped',
    ]);

    const partialScopeAuth: AuthContext = { ...scopedAuth, scopes: ['orders:read'] };
    expect(buildMcpManifest(registry, { auth: partialScopeAuth }).tools).toEqual([]);

    const svcAuth: AuthContext = {
      userId: 'svc-bot',
      roles: [],
      scopes: [],
      provider: 'service',
    };
    expect(buildMcpManifest(registry, { auth: svcAuth }).tools.map((t) => t.name)).toEqual([
      'orders.svcOnly',
    ]);
  });
});
