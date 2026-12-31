import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineFlow } from '../../define/defineFlow.js';
import { createFlowService } from '../flow-service.js';
import { FlowRegistry } from '../registry.js';

describe('FlowService', () => {
  function mockEngine() {
    return {
      start: vi.fn().mockResolvedValue({ id: 'exec-1', flowName: 'test-flow', status: 'created' }),
      resume: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(undefined),
      terminate: vi.fn().mockResolvedValue(undefined),
      status: vi.fn().mockResolvedValue({ id: 'exec-1', flowName: 'test-flow', status: 'running' }),
      wakeTimedWait: vi
        .fn()
        .mockResolvedValue({ executionId: 'exec-1', woken: true, status: 'waiting' }),
      runNext: vi.fn(),
    };
  }

  const auth = {
    userId: 'user-1',
    tenantId: 'tenant-1',
    roles: ['admin'],
    scopes: [],
    provider: 'test',
  };

  it('start() delegates to engine with bound auth', async () => {
    const engine = mockEngine();
    const svc = createFlowService(engine as any, auth);

    const result = await svc.start('test-flow', { data: 1 });
    expect(result.id).toBe('exec-1');
    expect(engine.start).toHaveBeenCalledWith('test-flow', { data: 1 }, auth, undefined);
  });

  it('resume() delegates to engine', async () => {
    const engine = mockEngine();
    const svc = createFlowService(engine as any, auth);

    await svc.resume('exec-1', { signal: 'approved' });
    expect(engine.resume).toHaveBeenCalledWith('exec-1', { signal: 'approved' });
  });

  it('cancel() delegates to engine', async () => {
    const engine = mockEngine();
    const svc = createFlowService(engine as any, auth);

    await svc.cancel('exec-1');
    expect(engine.cancel).toHaveBeenCalledWith('exec-1');
  });

  it('terminate() delegates to the engine without substituting cancel()', async () => {
    const engine = mockEngine();
    const svc = createFlowService(engine as any, auth);

    await svc.terminate('exec-1');
    expect(engine.terminate).toHaveBeenCalledWith('exec-1');
    expect(engine.cancel).not.toHaveBeenCalled();
  });

  it('status() delegates to engine', async () => {
    const engine = mockEngine();
    const svc = createFlowService(engine as any, auth);

    const st = await svc.status('exec-1');
    expect(st.status).toBe('running');
    expect(engine.status).toHaveBeenCalledWith('exec-1');
  });

  it('wake() delegates to the engine with the bound auth, so the engine scopes it to that tenant', async () => {
    const engine = mockEngine();
    const svc = createFlowService(engine as any, auth);

    const result = await svc.wake('exec-1');
    expect(result).toEqual({ executionId: 'exec-1', woken: true, status: 'waiting' });
    expect(engine.wakeTimedWait).toHaveBeenCalledWith('exec-1', auth);
  });

  it('heartbeat() is a no-op outside flow execution', async () => {
    // The real heartbeat is injected onto flowCtx.flows.heartbeat by the engine during runNext.
    // Calling it on a detached service (e.g. from a capability or API handler) must resolve silently
    // rather than touch the db or throw — otherwise consumer code can't portably call ctx.flows.heartbeat().
    const engine = mockEngine();
    const svc = createFlowService(engine as any, auth);

    await expect(svc.heartbeat()).resolves.toBeUndefined();
  });

  it('describe() returns undefined when no registry is supplied', () => {
    const engine = mockEngine();
    const svc = createFlowService(engine as any, auth);
    expect(svc.describe?.('x')).toBeUndefined();
  });

  it('describe() returns undefined for an unregistered flow', () => {
    const engine = mockEngine();
    const registry = new FlowRegistry();
    const svc = createFlowService(engine as any, auth, registry);
    expect(svc.describe?.('missing')).toBeUndefined();
  });

  it('describe() returns name/domain/inputSchema/parameters for a registered flow', () => {
    const engine = mockEngine();
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'demo-flow',
        domain: 'test',
        description: 'A demo flow',
        input: z.object({ q: z.string().optional() }),
        steps: [{ type: 'capability', name: 'stepA' }],
      }),
    );
    const svc = createFlowService(engine as any, auth, registry);
    const desc = svc.describe?.('demo-flow');
    expect(desc).toBeDefined();
    expect(desc?.name).toBe('demo-flow');
    expect(desc?.domain).toBe('test');
    expect(desc?.inputSchema).toBeDefined();
    expect(desc?.parameters).toBeDefined();
    expect(typeof desc?.parameters).toBe('object');
  });

  it('describe() degrades parameters to undefined on ProviderJsonSchemaError', () => {
    const engine = mockEngine();
    const registry = new FlowRegistry();
    const shape: Record<string, z.ZodTypeAny> = {};
    for (let index = 0; index < 25; index += 1) {
      shape[`field${index}`] = z.string().optional();
    }
    registry.register(
      defineFlow({
        name: 'too-many-optionals',
        domain: 'test',
        input: z.object(shape),
        steps: [{ type: 'capability', name: 'stepA' }],
      }),
    );
    const svc = createFlowService(engine as any, auth, registry);
    const desc = svc.describe?.('too-many-optionals');
    expect(desc?.inputSchema).toBeDefined();
    expect(desc?.parameters).toBeUndefined();
    // Repeated call returns an equivalent cloned degraded description.
    const desc2 = svc.describe?.('too-many-optionals');
    expect(desc2).toEqual(desc);
    expect(desc2).not.toBe(desc);
    expect(desc2?.parameters).toBeUndefined();
  });

  it('describe() caches deeply frozen descriptions for frozen flows and prevents cache poisoning', () => {
    const engine = mockEngine();
    const registry = new FlowRegistry();
    registry.register(
      defineFlow({
        name: 'cached-flow',
        domain: 'orders',
        description: 'Cached flow description',
        input: z.object({ orderId: z.string(), count: z.number().int() }),
        steps: [{ type: 'capability', name: 'stepA' }],
      }),
    );
    const svc = createFlowService(engine as any, auth, registry);
    const first = svc.describe?.('cached-flow');
    const second = svc.describe?.('cached-flow');

    expect(first).toBeDefined();
    expect(second).toEqual(first);
    expect(second).not.toBe(first);

    // Mutating the returned object/schema must NOT poison subsequent calls.
    (first as unknown as Record<string, unknown>).description = 'poisoned';
    (first?.inputSchema as Record<string, unknown>).type = 'poisoned';

    expect(svc.describe?.('cached-flow')?.description).toBe('Cached flow description');
    expect(svc.describe?.('cached-flow')?.inputSchema.type).toBe('object');
  });

  it('describe() bypasses cache for dynamic defaults, never freezes app-owned defaults or TypedArrays, and isolates _def/safeParse fields', () => {
    const engine = mockEngine();
    const registry = new FlowRegistry();

    let activeTenant = 'tenant-a';
    registry.register(
      defineFlow({
        name: 'tenant-default-flow',
        domain: 'orders',
        input: z.object({
          tenant: z.string().default(() => activeTenant),
        }),
        steps: [{ type: 'capability', name: 'stepA' }],
      }),
    );

    const appOwnedDefault = { list: [1] };
    const typedDefault = new Uint8Array([1, 2, 3]);
    registry.register(
      defineFlow({
        name: 'object-default-flow',
        domain: 'orders',
        input: z.object({
          cfg: z.any().default(appOwnedDefault),
          bytes: z.any().default(typedDefault),
        }),
        steps: [{ type: 'capability', name: 'stepA' }],
      }),
    );

    registry.register(
      defineFlow({
        name: 'zod-named-props-flow',
        domain: 'orders',
        input: z.object({
          _def: z.string(),
          safeParse: z.string(),
          other: z.number(),
        }),
        steps: [{ type: 'capability', name: 'stepA' }],
      }),
    );

    const svc = createFlowService(engine as any, auth, registry);

    // Tenant-dependent default function is evaluated fresh per call (no cross-tenant leak).
    const descA = svc.describe?.('tenant-default-flow');
    activeTenant = 'tenant-b';
    const descB = svc.describe?.('tenant-default-flow');
    expect(
      (descA?.inputSchema.properties as Record<string, Record<string, unknown>>)?.tenant?.default,
    ).toBe('tenant-a');
    expect(
      (descB?.inputSchema.properties as Record<string, Record<string, unknown>>)?.tenant?.default,
    ).toBe('tenant-b');

    // App-owned defaults and non-empty TypedArray defaults never throw or get frozen.
    const objDesc = svc.describe?.('object-default-flow');
    expect(objDesc).toBeDefined();
    expect(Object.isFrozen(appOwnedDefault)).toBe(false);
    appOwnedDefault.list.push(2);
    expect(appOwnedDefault.list).toEqual([1, 2]);

    // Properties named `_def` and `safeParse` are properly cloned and isolated.
    const named1 = svc.describe?.('zod-named-props-flow');
    const namedProps1 = named1?.inputSchema.properties as Record<string, Record<string, unknown>>;
    namedProps1.other = { type: 'poisoned' };
    const named2 = svc.describe?.('zod-named-props-flow');
    const namedProps2 = named2?.inputSchema.properties as Record<string, Record<string, unknown>>;
    expect(namedProps2.other?.type).toBe('number');
  });

  it('describe() does not cache unfrozen flow definitions so mutations are observed', () => {
    const engine = mockEngine();
    const registry = new FlowRegistry();
    const mutableFlow = {
      name: 'mutable-flow',
      domain: 'orders',
      description: 'v1',
      input: z.object({ a: z.string() }),
      steps: [{ type: 'capability' as const, name: 'stepA' }],
    };
    registry.register(mutableFlow as any);

    const svc = createFlowService(engine as any, auth, registry);
    const first = svc.describe?.('mutable-flow');
    expect(first?.description).toBe('v1');
    expect(first?.inputSchema).toMatchObject({ properties: { a: { type: 'string' } } });

    mutableFlow.description = 'v2';
    mutableFlow.input = z.object({ b: z.number() }) as any;

    const second = svc.describe?.('mutable-flow');
    expect(second?.description).toBe('v2');
    expect(second?.inputSchema).toMatchObject({ properties: { b: { type: 'number' } } });
  });

  it('describe() bypasses cache for frozen flows with own or inherited getter-backed metadata', () => {
    const engine = mockEngine();
    const registry = new FlowRegistry();
    let descText = 'own-v1';
    let currentInput: z.ZodTypeAny = z.object({ a: z.string() });
    const ownGetterFlow = {
      name: 'own-getter-flow',
      domain: 'orders',
      steps: Object.freeze([{ type: 'capability' as const, name: 'stepA' }]),
    };
    Object.defineProperties(ownGetterFlow, {
      description: { enumerable: true, get: () => descText },
      input: { enumerable: true, get: () => currentInput },
    });
    Object.freeze(ownGetterFlow);
    registry.register(ownGetterFlow as any);

    let protoDesc = 'proto-v1';
    class DynamicFlow {
      name = 'proto-getter-flow';
      domain = 'orders';
      input = z.object({ x: z.number() });
      steps = Object.freeze([{ type: 'capability' as const, name: 'stepA' }]);
      get description(): string {
        return protoDesc;
      }
    }
    const protoFlow = Object.freeze(new DynamicFlow());
    registry.register(protoFlow as any);

    const svc = createFlowService(engine as any, auth, registry);
    expect(svc.describe?.('own-getter-flow')?.description).toBe('own-v1');
    expect(svc.describe?.('own-getter-flow')?.inputSchema).toMatchObject({
      properties: { a: { type: 'string' } },
    });
    descText = 'own-v2';
    currentInput = z.object({ b: z.boolean() });
    expect(svc.describe?.('own-getter-flow')?.description).toBe('own-v2');
    expect(svc.describe?.('own-getter-flow')?.inputSchema).toMatchObject({
      properties: { b: { type: 'boolean' } },
    });

    expect(svc.describe?.('proto-getter-flow')?.description).toBe('proto-v1');
    protoDesc = 'proto-v2';
    expect(svc.describe?.('proto-getter-flow')?.description).toBe('proto-v2');
  });
});
