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

    // Mutating the returned manifest array and nested tool/schema properties cannot poison cache.
    m1.tools.length = 0;
    const m2 = buildMcpManifest(registry, { outputSchemas: true });
    expect(m2.tools).toHaveLength(1);
    expect(m2.tools[0]?.name).toBe('orders.getOrder');

    (m2.tools[0] as unknown as Record<string, unknown>).description = 'poisoned';
    (m2.tools[0]?.inputSchema as Record<string, unknown>).type = 'poisoned';
    expect(buildMcpManifest(registry, { outputSchemas: true }).tools[0]?.description).toBe(
      'Get order',
    );
    expect(buildMcpManifest(registry, { outputSchemas: true }).tools[0]?.inputSchema.type).toBe(
      'object',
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

  it('filters auth and isToolAvailable before converting schemas and snapshots caller roles before callbacks', () => {
    const registry = new CapabilityRegistry();
    registry.registerAll([
      defineCapability({
        ...base,
        name: 'publicTool',
        description: 'Public',
        exposeAs: ['mcp'],
        access: { public: true },
      }),
      defineCapability({
        ...base,
        name: 'hiddenBrokenAdmin',
        description: 'Admin only with z.record()',
        exposeAs: ['mcp'],
        access: { roles: ['admin'] },
        input: z.object({ extra: z.record(z.string()) }),
      }),
      defineCapability({
        ...base,
        name: 'restrictedAfterPublic',
        description: 'Admin only',
        exposeAs: ['mcp'],
        access: { roles: ['admin'] },
      }),
    ] as unknown as CapabilityContract[]);

    const ordinaryAuth: AuthContext = {
      userId: 'u-1',
      roles: ['member'],
      scopes: [],
      provider: 'jwt',
    };

    // Hidden admin tool with z.record() must NOT fail conversion for an ordinary caller.
    expect(buildMcpManifest(registry, { auth: ordinaryAuth }).tools.map((t) => t.name)).toEqual([
      'orders.publicTool',
    ]);

    // An isToolAvailable callback mutating auth.roles must NOT unlock later restricted tools.
    const mutatingAuth: AuthContext = {
      userId: 'u-2',
      roles: ['member'],
      scopes: [],
      provider: 'jwt',
    };
    const manifest = buildMcpManifest(registry, {
      auth: mutatingAuth,
      isToolAvailable: (cap, caller) => {
        if (cap.name === 'publicTool') {
          caller.roles.push('admin');
        }
        return true;
      },
    });
    expect(manifest.tools.map((t) => t.name)).toEqual(['orders.publicTool']);

    // Excluding the broken tool via isToolAvailable also prevents schema conversion.
    const adminAuth: AuthContext = {
      userId: 'u-admin',
      roles: ['admin'],
      scopes: [],
      provider: 'jwt',
    };
    expect(
      buildMcpManifest(registry, {
        auth: adminAuth,
        isToolAvailable: (cap) => cap.name !== 'hiddenBrokenAdmin',
      }).tools.map((t) => t.name),
    ).toEqual(['orders.publicTool', 'orders.restrictedAfterPublic']);
  });

  it('does not freeze TypedArray or object defaults and isolates properties named _def and safeParse', () => {
    const sabView = new Uint8Array(new SharedArrayBuffer(4));
    const appDefault = { items: [1] };
    const capWithTypedDefault = defineCapability({
      ...base,
      name: 'typedDefault',
      description: 'Typed default',
      exposeAs: ['mcp'],
      input: z.object({ raw: z.any().default(sabView), cfg: z.any().default(appDefault) }),
    });
    const capWithZodPropNames = defineCapability({
      ...base,
      name: 'zodNamedProps',
      description: 'Zod named props',
      exposeAs: ['mcp'],
      input: z.object({
        _def: z.string(),
        safeParse: z.string(),
        count: z.number(),
      }),
    });
    const registry = new CapabilityRegistry();
    registry.registerAll([
      capWithTypedDefault,
      capWithZodPropNames,
    ] as unknown as CapabilityContract[]);

    const first = buildMcpManifest(registry);
    const typedTool = first.tools.find((t) => t.name === 'orders.typedDefault');
    expect(typedTool).toBeDefined();
    expect(Object.isFrozen(appDefault)).toBe(false);
    appDefault.items.push(2);
    expect(appDefault.items).toEqual([1, 2]);

    const namedTool = first.tools.find((t) => t.name === 'orders.zodNamedProps');
    (namedTool?.inputSchema.properties as Record<string, Record<string, unknown>>).count = {
      type: 'poisoned',
    };
    const second = buildMcpManifest(registry);
    const namedTool2 = second.tools.find((t) => t.name === 'orders.zodNamedProps');
    expect(
      (namedTool2?.inputSchema.properties as Record<string, Record<string, unknown>>)?.count?.type,
    ).toBe('number');
  });

  it('refreshes dynamic defaults, invalidates mutated shapes, tolerates throwing output shapes, and observes getter-backed MCP metadata', () => {
    // 1. Dynamic function default in both input & output refreshes across calls and never leaks mutations
    let tenant = 'tenant-a';
    const dynamicCap = defineCapability({
      ...base,
      name: 'dynDefaults',
      description: 'Dynamic defaults',
      exposeAs: ['mcp'],
      input: z.object({ org: z.string().default(() => tenant) }),
      output: z.object({ org: z.string().default(() => tenant) }),
    }) as unknown as CapabilityContract;

    const dynReg = new CapabilityRegistry();
    dynReg.register(dynamicCap);

    const d1 = buildMcpManifest(dynReg, { outputSchemas: true }).tools[0];
    expect(
      (d1?.inputSchema.properties as Record<string, Record<string, unknown>>)?.org?.default,
    ).toBe('tenant-a');
    expect(
      (d1?.outputSchema?.properties as Record<string, Record<string, unknown>>)?.org?.default,
    ).toBe('tenant-a');
    // Mutating returned schema on a dynamic capability must not contaminate the next call
    (d1?.inputSchema.properties as Record<string, Record<string, unknown>>).org = {
      type: 'poisoned',
    };

    tenant = 'tenant-b';
    const d2 = buildMcpManifest(dynReg, { outputSchemas: true }).tools[0];
    expect(
      (d2?.inputSchema.properties as Record<string, Record<string, unknown>>)?.org?.default,
    ).toBe('tenant-b');
    expect(
      (d2?.outputSchema?.properties as Record<string, Record<string, unknown>>)?.org?.default,
    ).toBe('tenant-b');

    // 2. In-place ZodObject shape mutation invalidates both input and output schema caches
    const mutableInput = z.object({ a: z.string() });
    const mutableShapeCap = defineCapability({
      ...base,
      name: 'mutableShape',
      description: 'Mutable shape',
      exposeAs: ['mcp'],
      input: mutableInput,
      output: z.object({ ok: z.boolean() }),
    }) as unknown as CapabilityContract;
    const shapeReg = new CapabilityRegistry();
    shapeReg.register(mutableShapeCap);

    const s1 = buildMcpManifest(shapeReg).tools[0];
    expect(Object.keys((s1?.inputSchema.properties ?? {}) as object)).toEqual(['a']);
    (mutableInput._def as { shape: () => Record<string, z.ZodTypeAny> }).shape = () => ({
      a: z.number(),
      b: z.boolean(),
    });
    const s2 = buildMcpManifest(shapeReg).tools[0];
    const s2Props = s2?.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(s2Props.a?.type).toBe('number');
    expect(s2Props.b?.type).toBe('boolean');

    // 3. Throwing output z.late.object() degrades outputSchema to undefined instead of crashing manifest
    const throwingOutputCap = defineCapability({
      ...base,
      name: 'throwingOutput',
      description: 'Throwing output',
      exposeAs: ['mcp'],
      output: z.late.object(() => {
        throw new Error('output not ready');
      }),
    }) as unknown as CapabilityContract;
    const throwReg = new CapabilityRegistry();
    throwReg.register(throwingOutputCap);
    const throwManifest = buildMcpManifest(throwReg, { outputSchemas: true });
    expect(throwManifest.tools).toHaveLength(1);
    expect(throwManifest.tools[0]?.outputSchema).toBeUndefined();

    // 4. Frozen capability with getter-backed mcp.name re-validates conflicts live
    let dynamicAlias = 'custom_alias';
    const mcpMeta: { name?: string } = {};
    Object.defineProperty(mcpMeta, 'name', {
      enumerable: true,
      get: () => dynamicAlias,
    });
    const getterCap = defineCapability({
      ...base,
      name: 'getterTool',
      description: 'Getter tool',
      exposeAs: ['mcp'],
      mcp: mcpMeta,
    }) as unknown as CapabilityContract;
    const otherCap = defineCapability({
      ...base,
      name: 'targetTool',
      description: 'Target tool',
      exposeAs: ['mcp'],
    }) as unknown as CapabilityContract;
    const getterReg = new CapabilityRegistry();
    getterReg.registerAll([getterCap, otherCap]);
    expect(buildMcpManifest(getterReg).tools.map((t) => t.name)).toEqual([
      'custom_alias',
      'orders.targetTool',
    ]);
    dynamicAlias = 'orders.targetTool';
    expect(() => buildMcpManifest(getterReg)).toThrow(McpToolNameConflictError);

    // 5. Frozen capability with class-prototype getter on mcp.name re-validates conflicts live
    let inheritedAlias = 'proto_alias';
    class DynamicMcpConfig {
      get name(): string {
        return inheritedAlias;
      }
    }
    const protoMcpCap = Object.freeze({
      ...base,
      name: 'protoGetterTool',
      description: 'Proto getter tool',
      exposeAs: Object.freeze(['mcp']),
      mcp: Object.freeze(new DynamicMcpConfig()),
    }) as unknown as CapabilityContract;
    const protoReg = new CapabilityRegistry();
    protoReg.registerAll([protoMcpCap, otherCap]);
    expect(buildMcpManifest(protoReg, { outputSchemas: true }).tools.map((t) => t.name)).toEqual([
      'proto_alias',
      'orders.targetTool',
    ]);
    inheritedAlias = 'orders.targetTool';
    expect(() => buildMcpManifest(protoReg, { outputSchemas: true })).toThrow(
      McpToolNameConflictError,
    );

    // 6. Static primitive .default() and .refine() cache cleanly while dynamic `() => def` refreshes
    let def = 'tenant-1';
    const staticAndDynamicCap = defineCapability({
      ...base,
      name: 'staticDefaultRefine',
      description: 'Static default & refine',
      exposeAs: ['mcp'],
      input: z
        .object({
          limit: z.number().default(10),
          tenant: z.string().default(() => def),
        })
        .refine((v) => v.limit > 0),
    }) as unknown as CapabilityContract;
    const sdReg = new CapabilityRegistry();
    sdReg.register(staticAndDynamicCap);
    const sd1 = buildMcpManifest(sdReg).tools[0];
    expect(
      (sd1?.inputSchema.properties as Record<string, Record<string, unknown>>)?.limit?.default,
    ).toBe(10);
    expect(
      (sd1?.inputSchema.properties as Record<string, Record<string, unknown>>)?.tenant?.default,
    ).toBe('tenant-1');
    def = 'tenant-2';
    const sd2 = buildMcpManifest(sdReg).tools[0];
    expect(
      (sd2?.inputSchema.properties as Record<string, Record<string, unknown>>)?.tenant?.default,
    ).toBe('tenant-2');

    // 7. Each refinement case reachable through optional, coerced, defaulted, or piped
    //    (including a shared refinement reused inside a pipeline) is tested in its own
    //    isolated capability so no case can mask another.
    let required = false;
    const sharedRefine = z.string().refine(() => !required);
    const dynamicRefinementCases: [string, z.ZodTypeAny, string[]][] = [
      [
        'optRefine',
        z.object({
          note: z
            .string()
            .optional()
            .refine((v) => v !== undefined || !required),
        }),
        ['note'],
      ],
      [
        'optSuperRefine',
        z.object({
          extra: z
            .string()
            .optional()
            .superRefine((v, ctx) => {
              if (v === undefined && required) {
                ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'required' });
              }
            }),
        }),
        ['extra'],
      ],
      ['coercedStrRefine', z.object({ v: z.coerce.string().refine(() => !required) }), ['v']],
      ['coercedBoolRefine', z.object({ v: z.coerce.boolean().refine(() => !required) }), ['v']],
      [
        'defaultedRefine',
        z.object({
          v: z
            .string()
            .refine(() => !required)
            .default('a'),
        }),
        ['v'],
      ],
      [
        'pipedDefaultRefine',
        z.object({
          v: z
            .string()
            .default('a')
            .pipe(z.string().refine(() => !required)),
        }),
        ['v'],
      ],
      [
        'pipedCoerceRefine',
        z.object({ v: z.coerce.string().pipe(z.string().refine(() => !required)) }),
        ['v'],
      ],
      [
        'sharedPipedRefine',
        z.object({ shared: sharedRefine, piped: z.coerce.string().pipe(sharedRefine) }),
        ['shared', 'piped'],
      ],
    ];
    for (const [caseName, inputSchema, expectedRequired] of dynamicRefinementCases) {
      required = false;
      const c = defineCapability({
        ...base,
        name: caseName,
        description: caseName,
        exposeAs: ['mcp'],
        input: inputSchema,
      }) as unknown as CapabilityContract;
      const r = new CapabilityRegistry();
      r.register(c);
      const before = buildMcpManifest(r).tools[0];
      if (caseName === 'sharedPipedRefine') {
        expect(before?.inputSchema.required).toEqual(['shared']);
      } else {
        expect(before?.inputSchema.required).toBeUndefined();
      }
      required = true;
      const after = buildMcpManifest(r).tools[0];
      expect(after?.inputSchema.required).toEqual(expectedRequired);
    }

    // 8. Dynamic default callback with toString: null does not crash, and stateful `() => def`
    //    returning A, A, A, B observes B on the second call without extra invocations.
    const nullToStringFn = Object.assign(() => 'safe-val', { toString: null });
    const nullToStringCap = defineCapability({
      ...base,
      name: 'nullToStringDefault',
      description: 'Null toString default',
      exposeAs: ['mcp'],
      input: z.object({ x: z.string().default(nullToStringFn as () => string) }),
    }) as unknown as CapabilityContract;
    const ntsReg = new CapabilityRegistry();
    ntsReg.register(nullToStringCap);
    expect(
      (
        buildMcpManifest(ntsReg).tools[0]?.inputSchema.properties as Record<
          string,
          Record<string, unknown>
        >
      )?.x?.default,
    ).toBe('safe-val');

    const seq = ['A', 'A', 'A', 'B'];
    let readCount = 0;
    Object.defineProperty(globalThis, 'def', {
      configurable: true,
      get() {
        const val = seq[readCount] ?? 'Z';
        readCount += 1;
        return val;
      },
    });
    try {
      const exactDefFn = new Function('return () => def')() as () => string;
      const exactDefCap = defineCapability({
        ...base,
        name: 'exactDefReads',
        description: 'Exact def reads',
        exposeAs: ['mcp'],
        input: z.object({ v: z.string().default(exactDefFn) }),
      }) as unknown as CapabilityContract;
      const exactReg = new CapabilityRegistry();
      exactReg.register(exactDefCap);
      const firstDef = buildMcpManifest(exactReg).tools[0];
      const secondDef = buildMcpManifest(exactReg).tools[0];
      expect(
        (firstDef?.inputSchema.properties as Record<string, Record<string, unknown>>)?.v?.default,
      ).toBe('A');
      expect(
        (secondDef?.inputSchema.properties as Record<string, Record<string, unknown>>)?.v?.default,
      ).toBe('B');
      expect(readCount).toBe(4);
    } finally {
      delete (globalThis as Record<string, unknown>).def;
    }
  });
});
