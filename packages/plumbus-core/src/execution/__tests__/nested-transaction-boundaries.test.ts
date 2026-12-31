import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createInMemoryIdempotencyStore } from '../../idempotency/index.js';
import { createTestContext, mockEvents, mockFlows } from '../../testing/index.js';
import type { CapabilityContract } from '../../types/capability.js';
import type { TransactionScope } from '../../types/context.js';
import { executeCapability } from '../index.js';

function action(
  name: string,
  handler: CapabilityContract['handler'],
  targets: string[] = [],
): CapabilityContract {
  return {
    name,
    domain: 'orders',
    kind: 'action',
    input: z.object({ id: z.string() }),
    output: z.object({ id: z.string() }),
    access: { public: true },
    effects: { data: ['Order'], events: ['saved'], external: [], ai: false, capabilities: targets },
    handler,
  };
}

function setup(...capabilities: CapabilityContract[]) {
  const events = mockEvents();
  const flows = mockFlows();
  const ctx = createTestContext({
    auth: { userId: 'user' },
    capabilities,
    events,
    flows,
    idempotencyStore: createInMemoryIdempotencyStore(),
  });
  const saved: string[] = [];
  const data = (rows: string[]) =>
    ({
      Order: { create: async ({ id }: { id: string }) => rows.push(id) },
    }) as never;
  ctx.data = data(saved);
  const enqueue = vi.fn(async () => 'job-id');
  ctx.jobs = { enqueue };
  const commit = vi.fn();
  const rollback = vi.fn();
  ctx.__runtime = {
    ...ctx.__runtime,
    withTransaction: async <T>(work: (scope: TransactionScope) => Promise<T>) => {
      const pending: string[] = [];
      const pendingEvents = mockEvents();
      const scope: TransactionScope = {
        data: data(pending),
        events: pendingEvents,
        deferred: [],
        rollback: [],
      };
      let result: T;
      try {
        result = await work(scope);
      } catch (error) {
        rollback();
        for (const callback of scope.rollback ?? []) await callback();
        throw error;
      }
      commit();
      saved.push(...pending);
      events.emitted.push(...pendingEvents.emitted);
      for (const callback of scope.deferred ?? []) await callback();
      return result;
    },
  };
  return { ctx, saved, events, flows, enqueue, commit, rollback };
}

const write: CapabilityContract['handler'] = async (ctx, input) => {
  await ctx.data.Order?.create(input);
  await ctx.events.emit('saved', input);
  await ctx.flows.start('notify', input);
  await ctx.jobs.enqueue('orders.send', input);
  return input;
};

describe('nested capability transaction boundaries', () => {
  it('shares pending flow visibility between caller and child until commit', async () => {
    const child = action('child', async (ctx, input) => {
      const parentFlow = await ctx.flows.status(input.id);
      if (parentFlow.status !== 'pending') throw ctx.errors.validation('missing parent flow');
      return ctx.flows.start('childFlow', {});
    });
    const parent = action(
      'parent',
      async (ctx) => {
        const started = await ctx.flows.start('parentFlow', {});
        const childFlow = (await ctx.capabilities.invoke('orders.child', { id: started.id })) as {
          id: string;
        };
        const status = await ctx.flows.status(childFlow.id);
        return { id: status.status };
      },
      ['orders.child'],
    );
    const { ctx, flows, commit } = setup(parent, child);
    const status = vi
      .spyOn(flows, 'status')
      .mockRejectedValue(ctx.errors.notFound('not committed'));
    expect(await executeCapability(parent, ctx, { id: 'order' })).toEqual({
      success: true,
      data: { id: 'pending' },
    });
    expect(commit).toHaveBeenCalledOnce();
    expect(status).not.toHaveBeenCalled();
    expect(flows.started.map((flow) => flow.flowName)).toEqual(['parentFlow', 'childFlow']);
  });

  it.each([
    'external',
    'ai',
    'opt-out',
  ])('keeps %s effects with the keyed result across parent rollback', async (kind) => {
    const run = vi.fn(write);
    const child = action('child', run);
    if (kind === 'external') child.effects.external = ['payment'];
    if (kind === 'ai') child.effects.ai = true;
    if (kind === 'opt-out') child.transactional = false;
    const middle = action(
      'middle',
      async (ctx, input) => {
        return ctx.capabilities.invoke('orders.child', input, { idempotencyKey: 'key' });
      },
      ['orders.child'],
    );
    let fail = true;
    const parent = action(
      'parent',
      async (ctx, input) => {
        const result = await ctx.capabilities.invoke('orders.middle', input);
        if (fail) throw ctx.errors.validation('parent failed');
        return result;
      },
      ['orders.middle'],
    );
    const { ctx, saved, events, flows, enqueue, rollback } = setup(parent, middle, child);

    const input = { id: 'order' };
    expect(await executeCapability(parent, ctx, input)).toMatchObject({
      success: false,
      error: { message: 'parent failed' },
    });
    expect(rollback).toHaveBeenCalledOnce();
    expect(saved).toEqual(['order']);
    expect(events.emitted).toHaveLength(1);
    expect(flows.started).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledOnce();

    fail = false;
    expect(await executeCapability(parent, ctx, input)).toEqual({ success: true, data: input });
    expect(run).toHaveBeenCalledOnce();
    expect(saved).toEqual(['order']);
  });

  it('uses the ordinary data service for a query outside the transaction', async () => {
    const child = action('lookup', async (ctx) => ({
      id: ctx.data === outer.data ? 'outer' : 'pending',
    }));
    child.kind = 'query';
    const parent = action(
      'parent',
      async (ctx, input) => ctx.capabilities.invoke('orders.lookup', input),
      ['orders.lookup'],
    );
    const { ctx: outer } = setup(parent, child);
    expect(await executeCapability(parent, outer, { id: 'order' })).toEqual({
      success: true,
      data: { id: 'outer' },
    });
  });

  it.each([
    'throw',
    'invalid output',
  ])('rolls back shared work after a caught child %s', async (failure) => {
    const child = action('child', async (ctx, input) => {
      await write(ctx, input);
      if (failure === 'throw') throw ctx.errors.validation('child failed');
      return { id: 42 };
    });
    const caught = vi.fn();
    const parent = action(
      'parent',
      async (ctx, input) => {
        await ctx.capabilities.invoke('orders.child', input).catch(caught);
        return input;
      },
      ['orders.child'],
    );
    const { ctx, saved, events, flows, enqueue, commit, rollback } = setup(parent, child);
    const result = await executeCapability(parent, ctx, { id: 'order' });
    expect(caught).toHaveBeenCalledOnce();
    expect(result).toMatchObject({
      success: false,
      error: { message: failure === 'throw' ? 'child failed' : 'Invalid output from capability' },
    });
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    expect(saved).toEqual([]);
    expect(events.emitted).toEqual([]);
    expect(flows.started).toEqual([]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('allows recovery from invalid input before the child runs', async () => {
    const child = action('child', write);
    const parent = action(
      'parent',
      async (ctx, input) => {
        await ctx.capabilities.invoke('orders.child', {}).catch(() => {});
        return ctx.capabilities.invoke('orders.child', input);
      },
      ['orders.child'],
    );
    const { ctx, saved, events, flows, enqueue, commit } = setup(parent, child);
    expect(await executeCapability(parent, ctx, { id: 'order' })).toMatchObject({ success: true });
    expect(commit).toHaveBeenCalledOnce();
    expect(saved).toEqual(['order']);
    expect(events.emitted).toHaveLength(1);
    expect(flows.started).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledOnce();
  });
});
