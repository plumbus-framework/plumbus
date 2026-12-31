import {
  createExecutionContext,
  createInMemoryIdempotencyStore,
  executeCapability,
} from '@plumbus/core';
import { createTestContext, mockEvents } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { describe, expect, it, vi } from 'vitest';
import {
  pendingRow as makePendingRow,
  minimalResume,
} from '../../session/__tests__/pending-fixtures.js';
import { seedSession } from '../../session/__tests__/session-fixtures.js';
import type { ChatPendingActionV2 } from '../../session/pending-action-v2.js';
import { createSession } from '../../session/service.js';
import { chatConfirmAction } from '../chat-confirm-action.js';
import { orderAction } from './order-action.js';

function pendingRow(sessionId: string, overrides: Partial<ChatPendingActionV2> = {}) {
  return makePendingRow(sessionId, {
    id: '00000000-0000-4000-8000-000000000301',
    input: { orderId: 'stored-o-1', priority: 1 },
    resumePayload: minimalResume({ counters: { toolRoundsUsed: 1 } }),
    ...overrides,
  });
}

async function seedPending(
  ctx: ReturnType<typeof createTestContext>,
  overrides: Partial<ChatPendingActionV2> = {},
) {
  const session = await seedSession(ctx, 'help');
  const pending = pendingRow(session.id, overrides);
  await ctx.data.ChatPendingAction?.create(pending);
  return pending;
}

describe('chatConfirmAction', () => {
  it('keeps keyed external child writes when the confirmation rolls back after the tool ran', async () => {
    const charge = orderAction({
      name: 'charge',
      input: z.object({ orderId: z.string() }),
      access: {},
      effects: { data: ['Charge'], events: [], external: ['payments'], ai: false },
      handler: async (ctx, input) => {
        await ctx.data.Charge?.create(input);
        return { ok: true };
      },
    });
    const ship = orderAction({
      name: 'ship',
      input: z.object({ orderId: z.string(), priority: z.number() }),
      access: {},
      effects: { data: [], events: [], external: [], ai: false, capabilities: ['orders.charge'] },
      handler: async (ctx, input) => {
        await ctx.capabilities.invoke('orders.charge', input, { idempotencyKey: input.orderId });
        return { ok: true };
      },
    });
    const ctx = createTestContext({ capabilities: [ship, charge] });
    const session = await seedSession(ctx, 'help');
    const pending = pendingRow(session.id);
    const events = mockEvents();
    vi.spyOn(events, 'emit').mockRejectedValueOnce(ctx.errors.validation('confirmation failed'));
    ctx.__runtime = {
      ...ctx.__runtime,
      idempotencyStore: createInMemoryIdempotencyStore(),
      withTransaction: async (work) => {
        // Each attempt starts from the original pending proposal. Writes to this
        // snapshot disappear on failure. The external child uses the outer data.
        const tx = createTestContext();
        await tx.data.ChatSession?.create(session);
        await tx.data.ChatPendingAction?.create(pending);
        const deferred: Array<() => Promise<void>> = [];
        const result = await work({ data: tx.data, events, deferred, rollback: [] });
        for (const callback of deferred) await callback();
        return result;
      },
    };
    const confirm = () =>
      executeCapability(chatConfirmAction, ctx, {
        actionId: pending.id,
        chatName: 'help',
        decision: 'confirm',
        inputSchemaHash: pending.inputSchemaHash,
        toolBindingHash: pending.toolBindingHash,
        execute: true,
      });
    expect(await confirm()).toMatchObject({
      success: false,
      error: { message: 'confirmation failed' },
    });
    expect(await ctx.data.Charge?.findMany({})).toMatchObject([{ orderId: 'stored-o-1' }]);
    expect(await confirm()).toMatchObject({
      success: true,
      data: { executionStatus: 'succeeded' },
    });
    expect(await ctx.data.Charge?.findMany({})).toHaveLength(1);
  });

  it('confirm executes the capability through executeCapability using stored normalized input, not client input', async () => {
    let received: unknown;
    const shipCap = orderAction({
      name: 'ship',
      input: z.object({ orderId: z.string(), priority: z.number().default(1) }),
      access: {},
      handler: async (_ctx, input) => {
        received = input;
        return { ok: true };
      },
    });

    const ctx = createTestContext({ capabilities: [shipCap] });
    const pending = await seedPending(ctx);

    const result = await executeCapability(chatConfirmAction, ctx, {
      actionId: pending.id,
      chatName: 'help',
      decision: 'confirm',
      inputSchemaHash: 'hash-a',
      toolBindingHash: 'bind-a',
      execute: true,
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.executionStatus).toBe('succeeded');
      expect(received).toEqual({ orderId: 'stored-o-1', priority: 1 });
    }
  });

  it.each([
    'action',
    'denied',
    'tool',
  ] as const)('never executes a changed normalized input or an action proposal (%s)', async (proposalKind) => {
    const handler = vi.fn(async () => ({ ok: true }));
    const cap = orderAction({
      name: 'ship',
      access: proposalKind === 'denied' ? { roles: ['not-granted'] } : {},
      input: z.object({
        orderId: z.string(),
        priority: proposalKind === 'tool' ? z.number().transform((n) => n * 100) : z.number(),
      }),
      effects: { data: ['orders:write'], events: [], external: [], ai: false },
      handler,
    });
    const ctx = createTestContext({ capabilities: [cap] });
    const pending = await seedPending(ctx, {
      resumePayload: minimalResume({
        counters: { toolRoundsUsed: 1 },
        proposalKind: proposalKind === 'tool' ? 'tool' : 'action',
      }),
    });
    const result = await executeCapability(chatConfirmAction, ctx, {
      actionId: pending.id,
      chatName: 'help',
      decision: 'confirm',
      inputSchemaHash: pending.inputSchemaHash,
      toolBindingHash: pending.toolBindingHash,
      execute: true,
    });
    expect(handler).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      data: {
        pendingStatus: proposalKind === 'action' ? 'confirmed' : 'failed',
        executionStatus: proposalKind === 'tool' ? 'failed' : 'not_requested',
      },
    });
  });

  it('renews the session lease while a long-running capability executes (so the reaper does not reap it)', async () => {
    vi.useFakeTimers();
    try {
      let releaseCap: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        releaseCap = resolve;
      });
      const slowCap = orderAction({
        name: 'ship',
        input: z.object({ orderId: z.string(), priority: z.number().default(1) }),
        access: {},
        handler: async () => {
          await gate;
          return { ok: true };
        },
      });

      const ctx = createTestContext({ capabilities: [slowCap] });

      // Count lease RENEWALS: a renew is an updateWhere on ChatSession whose updates set
      // leaseExpiresAt without touching leaseToken (acquire/release both set leaseToken).
      const sessionsRepo = (ctx.data as Record<string, { updateWhere?: unknown }>).ChatSession as {
        updateWhere: (id: string, predicate: unknown, updates: Record<string, unknown>) => unknown;
      };
      const origUpdateWhere = sessionsRepo.updateWhere.bind(sessionsRepo);
      let renewals = 0;
      sessionsRepo.updateWhere = (id, predicate, updates) => {
        if (updates && 'leaseExpiresAt' in updates && !('leaseToken' in updates)) renewals += 1;
        return origUpdateWhere(id, predicate, updates);
      };

      const pending = await seedPending(ctx);

      const resultPromise = executeCapability(chatConfirmAction, ctx, {
        actionId: pending.id,
        chatName: 'help',
        decision: 'confirm',
        inputSchemaHash: 'hash-a',
        toolBindingHash: 'bind-a',
        execute: true,
      });

      // Advance past a 15s renewal interval while executeCapability is still blocked.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(renewals).toBeGreaterThanOrEqual(1);

      releaseCap?.();
      const result = await resultPromise;
      expect(result.success).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('confirm with execute:false records decision-only (executionStatus not_requested, pendingStatus confirmed)', async () => {
    const ctx = createTestContext();
    const pending = await seedPending(ctx);

    const result = await executeCapability(chatConfirmAction, ctx, {
      actionId: pending.id,
      chatName: 'help',
      decision: 'confirm',
      inputSchemaHash: 'hash-a',
      toolBindingHash: 'bind-a',
      execute: false,
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.executionStatus).toBe('not_requested');
      expect(result.data.pendingStatus).toBe('confirmed');
    }
  });

  it('confirm maps access-denied to chat.tool_access_denied and marks pending failed', async () => {
    const deniedCap = orderAction({
      name: 'ship',
      input: z.object({ orderId: z.string() }),
      access: { roles: ['admin'] },
    });

    const ctx = createTestContext({
      capabilities: [deniedCap],
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
    });
    const pending = await seedPending(ctx, { input: { orderId: 'o-1' } });

    const result = await executeCapability(chatConfirmAction, ctx, {
      actionId: pending.id,
      chatName: 'help',
      decision: 'confirm',
      inputSchemaHash: 'hash-a',
      toolBindingHash: 'bind-a',
      execute: true,
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.pendingStatus).toBe('failed');
      const toolFailed = result.data.events.find(
        (e) =>
          typeof e === 'object' && e !== null && (e as { type?: string }).type === 'tool.failed',
      ) as { code?: string } | undefined;
      expect(toolFailed).toMatchObject({
        code: 'chat.tool_access_denied',
        message: 'Access denied',
      });
    }
  });

  it('reject flips pending→rejected once and emits chatActionRejectedEvent', async () => {
    const events = mockEvents();
    const ctx = createTestContext({ events });
    const pending = await seedPending(ctx);

    const result = await executeCapability(chatConfirmAction, ctx, {
      actionId: pending.id,
      chatName: 'help',
      decision: 'reject',
      inputSchemaHash: 'hash-a',
      toolBindingHash: 'bind-a',
      execute: false,
    });

    expect(result.success).toBe(true);
    expect(events.emitted.some((e) => e.eventName === 'chat.action.rejected')).toBe(true);
  });

  it('claim losing the race surfaces chat.action_already_claimed', async () => {
    const ctx = createTestContext();
    const pending = await seedPending(ctx, {
      status: 'confirming',
      attemptId: 'other-attempt',
    });

    const result = await executeCapability(chatConfirmAction, ctx, {
      actionId: pending.id,
      chatName: 'help',
      decision: 'confirm',
      inputSchemaHash: 'hash-a',
      toolBindingHash: 'bind-a',
      execute: false,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error?.metadata?.code).toBe('chat.action_already_claimed');
    }
  });

  it('non-owner confirm returns chat.action_not_found', async () => {
    const ownerCtx = createTestContext({
      auth: { userId: 'owner', roles: ['user'], scopes: [], provider: 'test' },
    });
    const session = await createSession(ownerCtx, {
      chatName: 'help',
      userId: 'owner',
      audience: 'user',
      locale: 'en',
    });
    const pending = pendingRow(session.id);
    await ownerCtx.data.ChatPendingAction?.create(pending);

    const attacker = createExecutionContext({
      auth: { userId: 'attacker', roles: ['user'], scopes: [], provider: 'test' },
      data: ownerCtx.data,
      events: ownerCtx.events,
      audit: ownerCtx.audit,
      logger: ownerCtx.logger,
      time: ownerCtx.time,
    });

    const result = await executeCapability(chatConfirmAction, attacker, {
      actionId: pending.id,
      chatName: 'help',
      decision: 'confirm',
      inputSchemaHash: 'hash-a',
      toolBindingHash: 'bind-a',
      execute: false,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error?.code).toBe('notFound');
    }
  });
});
