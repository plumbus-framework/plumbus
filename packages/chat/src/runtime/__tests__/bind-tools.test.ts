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
  });
});
