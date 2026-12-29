import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineFlow } from '../../define/defineFlow.js';
import { FlowRegistry } from '../registry.js';
import { createFlowService } from '../flow-service.js';

describe('FlowService', () => {
  function mockEngine() {
    return {
      start: vi.fn().mockResolvedValue({ id: 'exec-1', flowName: 'test-flow', status: 'created' }),
      resume: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(undefined),
      status: vi.fn().mockResolvedValue({ id: 'exec-1', flowName: 'test-flow', status: 'running' }),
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

  it('status() delegates to engine', async () => {
    const engine = mockEngine();
    const svc = createFlowService(engine as any, auth);

    const st = await svc.status('exec-1');
    expect(st.status).toBe('running');
    expect(engine.status).toHaveBeenCalledWith('exec-1');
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
    // Repeated call returns the same cached degraded description.
    const desc2 = svc.describe?.('too-many-optionals');
    expect(desc2).toBe(desc);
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
    expect(second).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first?.inputSchema)).toBe(true);
    expect(Object.isFrozen(first?.parameters)).toBe(true);

    expect(() => {
      (first as unknown as Record<string, unknown>).description = 'poisoned';
    }).toThrow(TypeError);
    expect(() => {
      (first?.inputSchema as Record<string, unknown>).type = 'poisoned';
    }).toThrow(TypeError);

    expect(svc.describe?.('cached-flow')?.description).toBe('Cached flow description');
    expect(svc.describe?.('cached-flow')?.inputSchema.type).toBe('object');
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
});
