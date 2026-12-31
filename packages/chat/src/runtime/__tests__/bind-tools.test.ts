import { describe, expect, it } from 'vitest';
import { z } from '@plumbus/core/zod';
import { type CapabilityContract, defineCapability, type ExecutionContext } from '@plumbus/core';
import { zodToProviderJsonSchema } from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import { capabilityInputSchemaHashV2 } from '../../policy/action-schema-hash.js';
import { bindChatCapabilityTools, ChatToolBindError, resolveToolBinding } from '../bind-tools.js';

function makeCap(name: string, overrides: Partial<CapabilityContract> = {}): CapabilityContract {
  return {
    name,
    kind: 'action',
    domain: 'test',
    description: 'Read something',
    input: z.object({ q: z.string().optional() }),
    output: z.object({ ok: z.boolean() }),
    effects: { data: [], events: [], external: [], ai: true },
    access: { roles: ['user'] },
    handler: async () => ({ ok: true }),
    ...overrides,
  } as CapabilityContract;
}

/** Tool names are portable (no dots); resolve by short capability.name. */
function ctxWithCaps(caps: CapabilityContract[]): ExecutionContext {
  const byName = new Map(caps.map((c) => [c.name, c]));
  const ctx = createTestContext({ capabilities: caps });
  return {
    ...ctx,
    __runtime: {
      ...ctx.__runtime,
      resolveCapability: (name: string) =>
        byName.get(name) ?? ctx.__runtime?.resolveCapability?.(name),
    },
  };
}

describe('bindChatCapabilityTools', () => {
  it('binds a read capability with mode auto and provider schema', () => {
    const cap = makeCap('readThing');
    const ctx = ctxWithCaps([cap]);
    const bound = bindChatCapabilityTools(ctx, ['readThing'], { maxTools: 32 });
    expect(bound).toHaveLength(1);
    expect(bound[0]?.mode).toBe('auto');
    const { schema } = zodToProviderJsonSchema(cap.input, { promptName: 'readThing' });
    expect(bound[0]?.tool.parameters).toEqual(schema);
  });

  it('sets targetVersion from cap.version when present, else schema-hash fallback', () => {
    const capNoVersion = makeCap('readA');
    const ctxA = ctxWithCaps([capNoVersion]);
    const boundA = bindChatCapabilityTools(ctxA, ['readA'], { maxTools: 32 });
    const { schema } = zodToProviderJsonSchema(capNoVersion.input, {
      promptName: 'readA',
    });
    const inputSchemaHash = capabilityInputSchemaHashV2(schema);
    expect(boundA[0]?.targetVersion).toBe(inputSchemaHash);

    const capVersioned = makeCap('readB', { version: '2.0.0' });
    const ctxB = ctxWithCaps([capVersioned]);
    const boundB = bindChatCapabilityTools(ctxB, ['readB'], { maxTools: 32 });
    expect(boundB[0]?.targetVersion).toBe('2.0.0');
  });

  it('throws chat.tool_name_invalid for the reserved flow__ prefix', () => {
    const cap = makeCap('flow__bad');
    const ctx = ctxWithCaps([cap]);
    expect(() => bindChatCapabilityTools(ctx, ['flow__bad'], { maxTools: 32 })).toThrow(
      ChatToolBindError,
    );
    try {
      bindChatCapabilityTools(ctx, ['flow__bad'], { maxTools: 32 });
    } catch (err) {
      expect(err).toBeInstanceOf(ChatToolBindError);
      expect((err as ChatToolBindError).code).toBe('chat.tool_name_invalid');
    }
  });

  it('throws chat.tool_unknown_capability when resolve returns undefined', () => {
    const base = createTestContext();
    const ctx: ExecutionContext = {
      ...base,
      __runtime: {
        ...base.__runtime,
        resolveCapability: () => undefined,
      },
    };
    expect(() => bindChatCapabilityTools(ctx, ['missing'], { maxTools: 32 })).toThrow(
      ChatToolBindError,
    );
    try {
      bindChatCapabilityTools(ctx, ['missing'], { maxTools: 32 });
    } catch (err) {
      expect((err as ChatToolBindError).code).toBe('chat.tool_unknown_capability');
    }
  });

  it('throws chat.tools_runtime_unavailable without resolveCapability', () => {
    const ctx = createTestContext();
    expect(() => bindChatCapabilityTools(ctx, ['readThing'], { maxTools: 32 })).toThrow(
      ChatToolBindError,
    );
    try {
      bindChatCapabilityTools(ctx, ['readThing'], { maxTools: 32 });
    } catch (err) {
      expect((err as ChatToolBindError).code).toBe('chat.tools_runtime_unavailable');
    }
  });

  describe('with the runtime resolver (canonical names only, as over HTTP)', () => {
    it('binds a canonical name and gives the provider the capability name', () => {
      const cap = makeCap('readHelpPage', { domain: 'support' });
      const ctx = createTestContext({ capabilities: [cap] });
      const bound = bindChatCapabilityTools(ctx, ['support.readHelpPage'], { maxTools: 32 });
      expect(bound).toHaveLength(1);
      expect(bound[0]?.tool.name).toBe('readHelpPage');
      expect(bound[0]?.targetName).toBe('support.readHelpPage');
      expect(bound[0]?.capability).toBe(cap);
    });

    it('keeps the binding hash in step with resolveToolBinding for the canonical target', async () => {
      const cap = makeCap('openTicket', {
        domain: 'support',
        effects: { data: ['Ticket'], events: [], external: [], ai: false },
      });
      const ctx = createTestContext({ capabilities: [cap] });
      const [bound] = bindChatCapabilityTools(ctx, ['support.openTicket'], { maxTools: 32 });
      const recomputed = await resolveToolBinding(ctx, 'capability', 'support.openTicket');
      expect(recomputed).toEqual({
        ok: true,
        inputSchemaHash: bound?.inputSchemaHash,
        toolBindingHash: bound?.toolBindingHash,
      });
    });

    it('explains the canonical form when a bare name cannot be resolved', () => {
      const cap = makeCap('readHelpPage', { domain: 'support' });
      const ctx = createTestContext({ capabilities: [cap] });
      try {
        bindChatCapabilityTools(ctx, ['readHelpPage'], { maxTools: 32 });
        expect.unreachable('expected a bind error');
      } catch (err) {
        expect((err as ChatToolBindError).code).toBe('chat.tool_unknown_capability');
        expect((err as Error).message).toContain('<domain>.<name>');
      }
    });

    it('rejects two canonical names that bind to the same tool name', () => {
      const a = makeCap('lookup', { domain: 'orders' });
      const b = makeCap('lookup', { domain: 'billing' });
      const ctx = createTestContext({ capabilities: [a, b] });
      try {
        bindChatCapabilityTools(ctx, ['orders.lookup', 'billing.lookup'], { maxTools: 32 });
        expect.unreachable('expected a bind error');
      } catch (err) {
        expect((err as ChatToolBindError).code).toBe('chat.tool_name_invalid');
      }
    });

    it('still rejects a canonical entry whose capability name is not portable', () => {
      const cap = makeCap('flow__sneaky', { domain: 'support' });
      const ctx = createTestContext({ capabilities: [cap] });
      try {
        bindChatCapabilityTools(ctx, ['support.flow__sneaky'], { maxTools: 32 });
        expect.unreachable('expected a bind error');
      } catch (err) {
        expect((err as ChatToolBindError).code).toBe('chat.tool_name_invalid');
      }
    });
  });

  it('caps to maxTools', () => {
    const caps = [makeCap('capA'), makeCap('capB'), makeCap('capC')];
    const ctx = ctxWithCaps(caps);
    const bound = bindChatCapabilityTools(ctx, ['capA', 'capB', 'capC'], { maxTools: 2 });
    expect(bound).toHaveLength(2);
    expect(bound.map((b) => b.tool.name)).toEqual(['capA', 'capB']);
  });

  describe('binding cache safety', () => {
    it('reuses frozen cached bindings for defineCapability contracts across bind and resolveToolBinding', async () => {
      const cap = defineCapability({
        name: 'lookupOrder',
        kind: 'query',
        domain: 'commerce',
        description: 'Look up an order',
        input: z.object({ orderId: z.string().uuid() }),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });
      const ctx = createTestContext({ capabilities: [cap] });

      const [first] = bindChatCapabilityTools(ctx, ['commerce.lookupOrder'], { maxTools: 32 });
      const [second] = bindChatCapabilityTools(ctx, ['commerce.lookupOrder'], { maxTools: 32 });
      expect(first).toBeDefined();
      expect(second).toBe(first);
      expect(Object.isFrozen(first)).toBe(true);
      expect(Object.isFrozen(first?.tool)).toBe(true);
      expect(Object.isFrozen(first?.annotations)).toBe(true);

      const resolved = await resolveToolBinding(ctx, 'capability', 'commerce.lookupOrder');
      expect(resolved).toEqual({
        ok: true,
        inputSchemaHash: first?.inputSchemaHash,
        toolBindingHash: first?.toolBindingHash,
      });
    });

    it('never serves stale hashes or schemas when an unfrozen capability is mutated in tests', async () => {
      const mutableCap = makeCap('mutableCap', {
        domain: 'test',
        description: 'Initial description',
        input: z.object({ a: z.string() }),
      });
      const ctx = ctxWithCaps([mutableCap]);

      const [before] = bindChatCapabilityTools(ctx, ['mutableCap'], { maxTools: 32 });
      const resolvedBefore = await resolveToolBinding(ctx, 'capability', 'mutableCap');

      // Mutate schema, description, version, and effects in-place on the same object reference
      (mutableCap as { input: unknown }).input = z.object({ a: z.string(), b: z.number() });
      (mutableCap as { description?: string }).description = 'Updated description';
      (mutableCap as { version?: string }).version = '2.0.0';
      mutableCap.effects.data.push('Order');

      const [after] = bindChatCapabilityTools(ctx, ['mutableCap'], { maxTools: 32 });
      const resolvedAfter = await resolveToolBinding(ctx, 'capability', 'mutableCap');

      expect(after?.tool.description).toBe('Updated description');
      expect(after?.mode).toBe('confirm');
      expect(after?.targetVersion).toBe('2.0.0');
      expect(after?.inputSchemaHash).not.toBe(before?.inputSchemaHash);
      expect(after?.toolBindingHash).not.toBe(before?.toolBindingHash);
      expect(resolvedBefore).toEqual({
        ok: true,
        inputSchemaHash: before?.inputSchemaHash,
        toolBindingHash: before?.toolBindingHash,
      });
      expect(resolvedAfter).toEqual({
        ok: true,
        inputSchemaHash: after?.inputSchemaHash,
        toolBindingHash: after?.toolBindingHash,
      });
    });

    it('does not cache shallowly frozen contracts whose effects arrays remain mutable', () => {
      const shallowCap = Object.freeze(makeCap('shallowCap'));
      const ctx = ctxWithCaps([shallowCap]);

      const [before] = bindChatCapabilityTools(ctx, ['shallowCap'], { maxTools: 32 });
      expect(before?.mode).toBe('auto');

      shallowCap.effects.data.push('MutatedEntity');
      const [after] = bindChatCapabilityTools(ctx, ['shallowCap'], { maxTools: 32 });
      expect(after?.mode).toBe('confirm');
      expect(after?.toolBindingHash).not.toBe(before?.toolBindingHash);
    });

    it('detects in-place Zod input schema mutations on frozen defineCapability contracts across bindChatCapabilityTools and resolveToolBinding', async () => {
      const inputSchema = z.object({
        orderId: z.string().min(1),
        meta: z.object({ region: z.string() }),
      });
      const cap = defineCapability({
        name: 'shipOrder',
        kind: 'action',
        domain: 'commerce',
        description: 'Ship an order',
        input: inputSchema,
        output: z.object({ ok: z.boolean() }),
        effects: { data: ['Order'], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });
      const ctx = createTestContext({ capabilities: [cap] });

      const [beforeBind] = bindChatCapabilityTools(ctx, ['commerce.shipOrder'], { maxTools: 32 });
      const beforeResolve = await resolveToolBinding(ctx, 'capability', 'commerce.shipOrder');
      expect(beforeResolve).toEqual({
        ok: true,
        inputSchemaHash: beforeBind?.inputSchemaHash,
        toolBindingHash: beforeBind?.toolBindingHash,
      });

      // Mutate the Zod object's shape in-place (deepFreeze intentionally skips Zod schemas).
      (inputSchema.shape as Record<string, z.ZodTypeAny>).expedited = z.boolean();

      const afterResolve = await resolveToolBinding(ctx, 'capability', 'commerce.shipOrder');
      const [afterBind] = bindChatCapabilityTools(ctx, ['commerce.shipOrder'], { maxTools: 32 });
      expect(afterBind?.inputSchemaHash).not.toBe(beforeBind?.inputSchemaHash);
      expect(afterBind?.toolBindingHash).not.toBe(beforeBind?.toolBindingHash);
      expect(
        (afterBind?.tool.parameters as { properties?: Record<string, unknown> }).properties,
      ).toHaveProperty('expedited');
      expect(afterResolve).toEqual({
        ok: true,
        inputSchemaHash: afterBind?.inputSchemaHash,
        toolBindingHash: afterBind?.toolBindingHash,
      });

      // Mutate a nested Zod object's shape in-place as well.
      (inputSchema.shape.meta.shape as Record<string, z.ZodTypeAny>).warehouse = z.string();
      const nestedResolve = await resolveToolBinding(ctx, 'capability', 'commerce.shipOrder');
      const nestedBypass = await resolveToolBinding(ctx, 'capability', 'commerce.shipOrder', {
        bypassCache: true,
      });
      expect(nestedResolve).toEqual(nestedBypass);
      expect(nestedResolve.ok && nestedResolve.inputSchemaHash).not.toBe(
        afterBind?.inputSchemaHash,
      );
    });

    it('bypasses cache for dynamic ZodDefault closures so schema and hashes update immediately', async () => {
      let region = 'EU';
      const cap = defineCapability({
        name: 'dispatchParcel',
        kind: 'action',
        domain: 'commerce',
        description: 'Dispatch parcel',
        input: z.object({
          orderId: z.string(),
          region: z.string().default(() => region),
        }),
        output: z.object({ ok: z.boolean() }),
        effects: { data: ['Order'], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });
      const ctx = createTestContext({ capabilities: [cap] });

      const [euBind] = bindChatCapabilityTools(ctx, ['commerce.dispatchParcel'], { maxTools: 32 });
      const euResolve = await resolveToolBinding(ctx, 'capability', 'commerce.dispatchParcel');
      const euBypass = await resolveToolBinding(ctx, 'capability', 'commerce.dispatchParcel', {
        bypassCache: true,
      });
      expect(euResolve).toEqual(euBypass);
      expect(
        (euBind?.tool.parameters as { properties?: Record<string, { default?: unknown }> })
          .properties?.region?.default,
      ).toBe('EU');

      region = 'US';

      const [usBind] = bindChatCapabilityTools(ctx, ['commerce.dispatchParcel'], { maxTools: 32 });
      const usResolve = await resolveToolBinding(ctx, 'capability', 'commerce.dispatchParcel');
      const usBypass = await resolveToolBinding(ctx, 'capability', 'commerce.dispatchParcel', {
        bypassCache: true,
      });
      expect(usBind?.inputSchemaHash).not.toBe(euBind?.inputSchemaHash);
      expect(
        (usBind?.tool.parameters as { properties?: Record<string, { default?: unknown }> })
          .properties?.region?.default,
      ).toBe('US');
      expect(usResolve).toEqual(usBypass);
      expect(usResolve).toEqual({
        ok: true,
        inputSchemaHash: usBind?.inputSchemaHash,
        toolBindingHash: usBind?.toolBindingHash,
      });
    });

    it('bypasses cache for ZodEffects (preprocess), ZodCatch, and object shapes with getter accessors or non-plain prototypes', async () => {
      const preprocessCap = defineCapability({
        name: 'preprocessOp',
        kind: 'query',
        domain: 'commerce',
        description: 'Preprocess input',
        input: z.object({
          code: z.preprocess((v) => (typeof v === 'string' ? v.trim() : v), z.string()),
        }),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });

      const catchCap = defineCapability({
        name: 'catchOp',
        kind: 'query',
        domain: 'commerce',
        description: 'Catch fallback input',
        input: z.object({
          tag: z.string().catch('fallback'),
        }),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });

      let getterType: z.ZodTypeAny = z.string();
      const getterShape = {} as Record<string, z.ZodTypeAny>;
      Object.defineProperty(getterShape, 'dynamicField', {
        enumerable: true,
        configurable: true,
        get: () => getterType,
      });
      const getterCap = defineCapability({
        name: 'getterShapeOp',
        kind: 'query',
        domain: 'commerce',
        description: 'Getter shape input',
        input: z.object(getterShape),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });

      class CustomShape {
        field = z.string();
      }
      const nonPlainShapeCap = defineCapability({
        name: 'nonPlainShapeOp',
        kind: 'query',
        domain: 'commerce',
        description: 'Non-plain prototype shape input',
        input: z.object(new CustomShape() as unknown as Record<string, z.ZodTypeAny>),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });

      const ctx = createTestContext({
        capabilities: [preprocessCap, catchCap, getterCap, nonPlainShapeCap],
      });

      // Dynamic ZodEffects and ZodCatch never reuse a cached frozen binding object.
      const [p1] = bindChatCapabilityTools(ctx, ['commerce.preprocessOp'], { maxTools: 32 });
      const [p2] = bindChatCapabilityTools(ctx, ['commerce.preprocessOp'], { maxTools: 32 });
      expect(p1).toBeDefined();
      expect(p2).not.toBe(p1);

      const [c1] = bindChatCapabilityTools(ctx, ['commerce.catchOp'], { maxTools: 32 });
      const [c2] = bindChatCapabilityTools(ctx, ['commerce.catchOp'], { maxTools: 32 });
      expect(c1).toBeDefined();
      expect(c2).not.toBe(c1);

      // Getter-backed shape compiles fresh and reflects getter changes immediately.
      const [g1] = bindChatCapabilityTools(ctx, ['commerce.getterShapeOp'], { maxTools: 32 });
      getterType = z.number();
      const [g2] = bindChatCapabilityTools(ctx, ['commerce.getterShapeOp'], { maxTools: 32 });
      const g2Bypass = await resolveToolBinding(ctx, 'capability', 'commerce.getterShapeOp', {
        bypassCache: true,
      });
      expect(g2).not.toBe(g1);
      expect(g2?.inputSchemaHash).not.toBe(g1?.inputSchemaHash);
      expect(g2Bypass).toEqual({
        ok: true,
        inputSchemaHash: g2?.inputSchemaHash,
        toolBindingHash: g2?.toolBindingHash,
      });

      // Non-plain prototype shape bypasses cache too.
      const [np1] = bindChatCapabilityTools(ctx, ['commerce.nonPlainShapeOp'], { maxTools: 32 });
      const [np2] = bindChatCapabilityTools(ctx, ['commerce.nonPlainShapeOp'], { maxTools: 32 });
      expect(np1).toBeDefined();
      expect(np2).not.toBe(np1);
    });

    it('does not misidentify a ZodObject shape containing a _def field as a Zod schema', async () => {
      const inputSchema = z.object({ _def: z.string() });
      const cap = defineCapability({
        name: 'inspectDefField',
        kind: 'action',
        domain: 'commerce',
        description: 'Inspect _def field',
        input: inputSchema,
        output: z.object({ ok: z.boolean() }),
        effects: { data: ['Order'], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });
      const ctx = createTestContext({ capabilities: [cap] });

      const [beforeBind] = bindChatCapabilityTools(ctx, ['commerce.inspectDefField'], {
        maxTools: 32,
      });
      const [cachedBind] = bindChatCapabilityTools(ctx, ['commerce.inspectDefField'], {
        maxTools: 32,
      });
      // Still cacheable when unchanged.
      expect(cachedBind).toBe(beforeBind);

      // Mutate a sibling field into .shape — snapshot must inspect the shape map keys
      // rather than mistaking the shape object for a Zod schema via its `_def` field.
      (inputSchema.shape as Record<string, z.ZodTypeAny>).sibling = z.number();

      const [afterBind] = bindChatCapabilityTools(ctx, ['commerce.inspectDefField'], {
        maxTools: 32,
      });
      const afterResolve = await resolveToolBinding(ctx, 'capability', 'commerce.inspectDefField');
      const afterBypass = await resolveToolBinding(ctx, 'capability', 'commerce.inspectDefField', {
        bypassCache: true,
      });

      expect(afterBind?.inputSchemaHash).not.toBe(beforeBind?.inputSchemaHash);
      expect(
        (afterBind?.tool.parameters as { properties?: Record<string, unknown> }).properties,
      ).toHaveProperty('sibling');
      expect(afterResolve).toEqual(afterBypass);
      expect(afterResolve).toEqual({
        ok: true,
        inputSchemaHash: afterBind?.inputSchemaHash,
        toolBindingHash: afterBind?.toolBindingHash,
      });
    });

    it('preserves single-evaluation snapshot/compilation parity for dynamic z.late.object() top-level and nested schemas', () => {
      const stringShape = { payload: z.string() };
      const numberShape = { payload: z.number() };

      const expectedStringSchema = zodToProviderJsonSchema(z.object(stringShape), {
        promptName: 'dynamicLateTop',
      }).schema;
      const expectedNumberSchema = zodToProviderJsonSchema(z.object(numberShape), {
        promptName: 'dynamicLateTop',
      }).schema;
      const expectedStringHash = capabilityInputSchemaHashV2(expectedStringSchema);
      const expectedNumberHash = capabilityInputSchemaHashV2(expectedNumberSchema);

      // 1. Top-level z.late.object() returning [stringShape, numberShape, stringShape]
      const topSequence = [stringShape, numberShape, stringShape];
      let topCalls = 0;
      const topLateCap = defineCapability({
        name: 'dynamicLateTop',
        kind: 'query',
        domain: 'commerce',
        description: 'Top-level dynamic late object',
        input: z.late.object(() => {
          const next = topSequence[topCalls] ?? stringShape;
          topCalls += 1;
          return next;
        }),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });

      // 2. Nested z.late.object() inside another z.object() returning [stringShape, numberShape, stringShape]
      const nestedSequence = [stringShape, numberShape, stringShape];
      let nestedCalls = 0;
      const nestedLateCap = defineCapability({
        name: 'dynamicLateNested',
        kind: 'query',
        domain: 'commerce',
        description: 'Nested dynamic late object',
        input: z.object({
          envelope: z.late.object(() => {
            const next = nestedSequence[nestedCalls] ?? stringShape;
            nestedCalls += 1;
            return next;
          }),
        }),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });

      const expectedNestedStringSchema = zodToProviderJsonSchema(
        z.object({ envelope: z.object(stringShape) }),
        { promptName: 'dynamicLateNested' },
      ).schema;
      const expectedNestedNumberSchema = zodToProviderJsonSchema(
        z.object({ envelope: z.object(numberShape) }),
        { promptName: 'dynamicLateNested' },
      ).schema;
      const expectedNestedStringHash = capabilityInputSchemaHashV2(expectedNestedStringSchema);
      const expectedNestedNumberHash = capabilityInputSchemaHashV2(expectedNestedNumberSchema);

      // 3. Nested z.late.object() alongside an uncacheable ZodDefault sibling
      const mixedSequence = [stringShape, numberShape, stringShape];
      let mixedCalls = 0;
      const mixedLateCap = defineCapability({
        name: 'dynamicLateMixed',
        kind: 'query',
        domain: 'commerce',
        description: 'Dynamic late object with uncacheable sibling',
        input: z.object({
          envelope: z.late.object(() => {
            const next = mixedSequence[mixedCalls] ?? stringShape;
            mixedCalls += 1;
            return next;
          }),
          tag: z.string().default('v1'),
        }),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });

      const ctx = createTestContext({ capabilities: [topLateCap, nestedLateCap, mixedLateCap] });

      // Top-level: each bind evaluates shape() exactly once and compiles the matching schema
      const [top1] = bindChatCapabilityTools(ctx, ['commerce.dynamicLateTop'], { maxTools: 32 });
      expect(topCalls).toBe(1);
      expect(top1?.tool.parameters).toEqual(expectedStringSchema);
      expect(top1?.inputSchemaHash).toBe(expectedStringHash);

      const [top2] = bindChatCapabilityTools(ctx, ['commerce.dynamicLateTop'], { maxTools: 32 });
      expect(topCalls).toBe(2);
      expect(top2?.tool.parameters).toEqual(expectedNumberSchema);
      expect(top2?.inputSchemaHash).toBe(expectedNumberHash);

      const [top3] = bindChatCapabilityTools(ctx, ['commerce.dynamicLateTop'], { maxTools: 32 });
      expect(topCalls).toBe(3);
      expect(top3?.tool.parameters).toEqual(expectedStringSchema);
      expect(top3?.inputSchemaHash).toBe(expectedStringHash);

      // Nested: each bind evaluates shape() exactly once and compiles the matching schema
      const [nested1] = bindChatCapabilityTools(ctx, ['commerce.dynamicLateNested'], {
        maxTools: 32,
      });
      expect(nestedCalls).toBe(1);
      expect(nested1?.tool.parameters).toEqual(expectedNestedStringSchema);
      expect(nested1?.inputSchemaHash).toBe(expectedNestedStringHash);

      const [nested2] = bindChatCapabilityTools(ctx, ['commerce.dynamicLateNested'], {
        maxTools: 32,
      });
      expect(nestedCalls).toBe(2);
      expect(nested2?.tool.parameters).toEqual(expectedNestedNumberSchema);
      expect(nested2?.inputSchemaHash).toBe(expectedNestedNumberHash);

      const [nested3] = bindChatCapabilityTools(ctx, ['commerce.dynamicLateNested'], {
        maxTools: 32,
      });
      expect(nestedCalls).toBe(3);
      expect(nested3?.tool.parameters).toEqual(expectedNestedStringSchema);
      expect(nested3?.inputSchemaHash).toBe(expectedNestedStringHash);

      // Mixed with uncacheable sibling: still single-read per bind and exact type sequence
      const [mixed1] = bindChatCapabilityTools(ctx, ['commerce.dynamicLateMixed'], {
        maxTools: 32,
      });
      const [mixed2] = bindChatCapabilityTools(ctx, ['commerce.dynamicLateMixed'], {
        maxTools: 32,
      });
      const [mixed3] = bindChatCapabilityTools(ctx, ['commerce.dynamicLateMixed'], {
        maxTools: 32,
      });
      expect(mixedCalls).toBe(3);
      expect(
        (
          mixed1?.tool.parameters as {
            properties?: { envelope?: { properties?: { payload?: { type?: string } } } };
          }
        ).properties?.envelope?.properties?.payload?.type,
      ).toBe('string');
      expect(
        (
          mixed2?.tool.parameters as {
            properties?: { envelope?: { properties?: { payload?: { type?: string } } } };
          }
        ).properties?.envelope?.properties?.payload?.type,
      ).toBe('number');
      expect(
        (
          mixed3?.tool.parameters as {
            properties?: { envelope?: { properties?: { payload?: { type?: string } } } };
          }
        ).properties?.envelope?.properties?.payload?.type,
      ).toBe('string');
    });

    it('does not evaluate accessor-backed shape fields named _def or typeName during proxy classification', async () => {
      let defReads = 0;
      let typeNameReads = 0;
      const shape = {} as Record<string, z.ZodTypeAny>;
      Object.defineProperty(shape, '_def', {
        enumerable: true,
        configurable: true,
        get: () => {
          defReads += 1;
          return defReads === 1 ? z.string() : z.number();
        },
      });
      Object.defineProperty(shape, 'typeName', {
        enumerable: true,
        configurable: true,
        get: () => {
          typeNameReads += 1;
          return typeNameReads === 1 ? z.boolean() : z.string();
        },
      });

      const cap = defineCapability({
        name: 'accessorDefTypeName',
        kind: 'query',
        domain: 'commerce',
        description: 'Accessor-backed _def and typeName shape fields',
        input: z.object(shape),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });
      const ctx = createTestContext({ capabilities: [cap] });

      const [bound] = bindChatCapabilityTools(ctx, ['commerce.accessorDefTypeName'], {
        maxTools: 32,
      });
      expect(defReads).toBe(1);
      expect(typeNameReads).toBe(1);

      defReads = 0;
      typeNameReads = 0;
      const bypassed = await resolveToolBinding(ctx, 'capability', 'commerce.accessorDefTypeName', {
        bypassCache: true,
      });
      expect(defReads).toBe(1);
      expect(typeNameReads).toBe(1);
      expect(bypassed).toEqual({
        ok: true,
        inputSchemaHash: bound?.inputSchemaHash,
        toolBindingHash: bound?.toolBindingHash,
      });
    });

    it('propagates exceptions from throwing z.late.object() shape factories without retrying', () => {
      let topAttempts = 0;
      const topBoom = new Error('top late shape boom');
      const topThrowCap = defineCapability({
        name: 'throwingLateTop',
        kind: 'query',
        domain: 'commerce',
        description: 'Top-level throwing late object',
        input: z.late.object(() => {
          topAttempts += 1;
          if (topAttempts === 1) throw topBoom;
          return { ok: z.string() };
        }),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });

      let nestedAttempts = 0;
      const nestedBoom = new Error('nested late shape boom');
      const nestedThrowCap = defineCapability({
        name: 'throwingLateNested',
        kind: 'query',
        domain: 'commerce',
        description: 'Nested throwing late object',
        input: z.object({
          inner: z.late.object(() => {
            nestedAttempts += 1;
            if (nestedAttempts === 1) throw nestedBoom;
            return { ok: z.string() };
          }),
        }),
        output: z.object({ ok: z.boolean() }),
        effects: { data: [], events: [], external: [], ai: false },
        access: { roles: ['user'] },
        handler: async () => ({ ok: true }),
      });

      const ctx = createTestContext({ capabilities: [topThrowCap, nestedThrowCap] });

      expect(() =>
        bindChatCapabilityTools(ctx, ['commerce.throwingLateTop'], { maxTools: 32 }),
      ).toThrow(topBoom);
      expect(topAttempts).toBe(1);

      expect(() =>
        bindChatCapabilityTools(ctx, ['commerce.throwingLateNested'], { maxTools: 32 }),
      ).toThrow(nestedBoom);
      expect(nestedAttempts).toBe(1);
    });
  });
});
