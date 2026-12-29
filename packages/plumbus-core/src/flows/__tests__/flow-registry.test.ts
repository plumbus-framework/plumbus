import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { defineFlow } from '../../define/defineFlow.js';
import { FlowStepType } from '../../types/enums.js';
import { FlowRegistry } from '../registry.js';

function makeFlow(name: string, domain = 'orders', opts?: { trigger?: string; schedule?: string }) {
  return defineFlow({
    name,
    domain,
    input: z.object({ id: z.string() }),
    steps: [{ name: 'step1', type: FlowStepType.Capability }],
    trigger: opts?.trigger ? { event: opts.trigger } : undefined,
    schedule: opts?.schedule ? { cron: opts.schedule } : undefined,
  });
}

describe('FlowRegistry', () => {
  it('registers and retrieves a flow by name', () => {
    const reg = new FlowRegistry();
    const flow = makeFlow('order-processing');
    reg.register(flow);
    expect(reg.get('order-processing')).toBe(flow);
  });

  it('throws on duplicate registration', () => {
    const reg = new FlowRegistry();
    reg.register(makeFlow('order-processing'));
    expect(() => reg.register(makeFlow('order-processing'))).toThrow('already registered');
  });

  it('has() returns correct boolean', () => {
    const reg = new FlowRegistry();
    expect(reg.has('nope')).toBe(false);
    reg.register(makeFlow('order-processing'));
    expect(reg.has('order-processing')).toBe(true);
  });

  it('getAll() lists all flows', () => {
    const reg = new FlowRegistry();
    reg.registerAll([makeFlow('a'), makeFlow('b')]);
    expect(reg.getAll()).toHaveLength(2);
  });

  it('getByDomain() filters correctly', () => {
    const reg = new FlowRegistry();
    reg.register(makeFlow('a', 'billing'));
    reg.register(makeFlow('b', 'orders'));
    reg.register(makeFlow('c', 'billing'));
    expect(reg.getByDomain('billing')).toHaveLength(2);
    expect(reg.getByDomain('orders')).toHaveLength(1);
  });

  it('getByTriggerEvent() finds flows with matching event trigger', () => {
    const reg = new FlowRegistry();
    reg.register(makeFlow('a', 'orders', { trigger: 'order.created' }));
    reg.register(makeFlow('b', 'orders', { trigger: 'order.updated' }));
    reg.register(makeFlow('c', 'orders'));
    expect(reg.getByTriggerEvent('order.created')).toHaveLength(1);
    expect(reg.getByTriggerEvent('order.created')[0]?.name).toBe('a');
    expect(reg.getByTriggerEvent('nothing')).toHaveLength(0);
  });

  it('getScheduled() returns flows with a schedule', () => {
    const reg = new FlowRegistry();
    reg.register(makeFlow('a', 'orders', { schedule: 'every:60m' }));
    reg.register(makeFlow('b', 'orders'));
    expect(reg.getScheduled()).toHaveLength(1);
    expect(reg.getScheduled()[0]?.name).toBe('a');
  });

  it('discoverFlows() returns empty array for non-existent directory', async () => {
    const reg = new FlowRegistry();
    const result = await reg.discoverFlows('/tmp/non-existent-dir-plumbus');
    expect(result).toEqual([]);
  });

  it('getByTriggerEvent() returns all matching flows in order and updates on subsequent registrations', () => {
    const reg = new FlowRegistry();
    const f1 = makeFlow('a', 'orders', { trigger: 'order.created' });
    const f2 = makeFlow('b', 'orders', { trigger: 'order.created' });
    reg.register(f1);
    const snap1 = reg.getByTriggerEvent('order.created');
    expect(snap1.map((f) => f.name)).toEqual(['a']);

    // Caller mutation (push/sort) works on the returned mutable array and cannot poison the index.
    snap1.push(f2);
    expect(reg.getByTriggerEvent('order.created').map((f) => f.name)).toEqual(['a']);

    reg.register(f2);
    const snap2 = reg.getByTriggerEvent('order.created');
    expect(snap2.map((f) => f.name)).toEqual(['a', 'b']);
    snap2.reverse();
    expect(reg.getByTriggerEvent('order.created').map((f) => f.name)).toEqual(['a', 'b']);
  });

  it('getByTriggerEvent() observes trigger mutations on unfrozen flow objects', () => {
    const reg = new FlowRegistry();
    const mutableFlow = {
      name: 'mutable-trigger',
      domain: 'orders',
      input: z.object({ id: z.string() }),
      steps: [{ name: 'step1', type: FlowStepType.Capability }],
      trigger: { event: 'order.created' },
    };
    reg.register(mutableFlow as any);
    expect(reg.getByTriggerEvent('order.created')).toHaveLength(1);

    mutableFlow.trigger.event = 'order.cancelled';
    expect(reg.getByTriggerEvent('order.created')).toHaveLength(0);
    expect(reg.getByTriggerEvent('order.cancelled')).toHaveLength(1);
  });

  it('getByTriggerEvent() bypasses the trigger index for frozen flows with getter-backed trigger events', () => {
    let currentEvent = 'order.created';
    const trigger: { event: string } = Object.defineProperty({} as { event: string }, 'event', {
      enumerable: true,
      get: () => currentEvent,
    });
    const frozenGetterFlow = Object.freeze({
      name: 'getter-trigger',
      domain: 'orders',
      input: z.object({ id: z.string() }),
      steps: Object.freeze([{ name: 'step1', type: FlowStepType.Capability }]),
      trigger: Object.freeze(trigger),
    });
    const reg = new FlowRegistry();
    reg.register(frozenGetterFlow as any);
    expect(reg.getByTriggerEvent('order.created').map((f) => f.name)).toEqual(['getter-trigger']);

    currentEvent = 'order.shipped';
    expect(reg.getByTriggerEvent('order.created')).toEqual([]);
    expect(reg.getByTriggerEvent('order.shipped').map((f) => f.name)).toEqual(['getter-trigger']);
  });

  it('register() does not eagerly read dynamic/throwing trigger getters and bypasses trigger index for prototype getters', () => {
    const reg = new FlowRegistry();
    let ready = false;
    const throwingTriggerFlow = Object.freeze({
      name: 'deferred-trigger-flow',
      domain: 'orders',
      input: z.object({ id: z.string() }),
      steps: Object.freeze([{ name: 'step1', type: FlowStepType.Capability }]),
      trigger: Object.freeze(
        Object.defineProperty({} as { event: string }, 'event', {
          enumerable: true,
          get() {
            if (!ready) throw new Error('trigger not initialized yet');
            return 'order.ready';
          },
        }),
      ),
    });

    // Must not invoke the throwing trigger.event getter during register()
    expect(() => reg.register(throwingTriggerFlow as any)).not.toThrow();
    expect(reg.has('deferred-trigger-flow')).toBe(true);
    ready = true;
    expect(reg.getByTriggerEvent('order.ready').map((f) => f.name)).toEqual([
      'deferred-trigger-flow',
    ]);

    // Class-based inherited trigger getter must also bypass trigger index
    let protoEvent = 'billing.v1';
    class DynamicTrigger {
      get event(): string {
        return protoEvent;
      }
    }
    const protoReg = new FlowRegistry();
    const protoFlow = Object.freeze({
      name: 'proto-trigger-flow',
      domain: 'billing',
      input: z.object({ id: z.string() }),
      steps: Object.freeze([{ name: 'step1', type: FlowStepType.Capability }]),
      trigger: Object.freeze(new DynamicTrigger()),
    });
    protoReg.register(protoFlow as any);
    expect(protoReg.getByTriggerEvent('billing.v1').map((f) => f.name)).toEqual([
      'proto-trigger-flow',
    ]);
    protoEvent = 'billing.v2';
    expect(protoReg.getByTriggerEvent('billing.v1')).toEqual([]);
    expect(protoReg.getByTriggerEvent('billing.v2').map((f) => f.name)).toEqual([
      'proto-trigger-flow',
    ]);

    // Callable object (function) with throwing/dynamic `event` getter must
    // never be treated as a frozen plain data object during register() or trigger lookup.
    let callableReady = false;
    let callableEvent = 'fn.v1';
    function callableTrigger(): void {}
    Object.defineProperty(callableTrigger, 'event', {
      enumerable: true,
      get(): string {
        if (!callableReady) throw new Error('static trigger not ready');
        return callableEvent;
      },
    });
    const fnReg = new FlowRegistry();
    const fnFlow = Object.freeze({
      name: 'callable-trigger-flow',
      domain: 'billing',
      input: z.object({ id: z.string() }),
      steps: Object.freeze([{ name: 'step1', type: FlowStepType.Capability }]),
      trigger: callableTrigger,
    });
    expect(() => fnReg.register(fnFlow as any)).not.toThrow();
    callableReady = true;
    expect(fnReg.getByTriggerEvent('fn.v1').map((f) => f.name)).toEqual(['callable-trigger-flow']);
    callableEvent = 'fn.v2';
    expect(fnReg.getByTriggerEvent('fn.v1')).toEqual([]);
    expect(fnReg.getByTriggerEvent('fn.v2').map((f) => f.name)).toEqual(['callable-trigger-flow']);
  });
});
