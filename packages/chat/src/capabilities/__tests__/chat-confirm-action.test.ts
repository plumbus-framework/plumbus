import { describe, expect, it, vi } from 'vitest';
import { z } from '@plumbus/core/zod';
import {
  CapabilityRegistry,
  buildCapabilityRuntimeDeps,
  createExecutionContext,
  createInMemoryIdempotencyStore,
  defineCapability,
  executeCapability,
} from '@plumbus/core';
import { createTestContext, mockEvents } from '@plumbus/core/testing';
import { chatConfirmAction } from '../chat-confirm-action.js';
import type {
  ChatPendingActionV2,
  ChatToolResumePayloadV1,
} from '../../session/pending-action-v2.js';
import { createSession } from '../../session/service.js';

function minimalResume(): ChatToolResumePayloadV1 {
  return {
    version: 1,
    chatName: 'help',
    logicalTurnId: 'lt-1',
    proposalAssistantTurnId: 'lt-1',
    toolCallId: 'tc-1',
    toolName: 'orders.ship',
    messages: [{ role: 'user', content: 'go' }],
    counters: {
      toolRoundsUsed: 1,
      flowStartsUsed: 0,
      flowAwaitMsUsed: 0,
      inputTokensUsed: 0,
      outputTokensUsed: 0,
      costUsed: 0,
    },
    toolsExecuted: [],
    sourceRefs: [],
  };
}

function pendingRow(
  sessionId: string,
  overrides: Partial<ChatPendingActionV2> = {},
): ChatPendingActionV2 {
  return {
    version: 2,
    id: '00000000-0000-4000-8000-000000000301',
    sessionId,
    expectedSessionRevision: 0,
    capabilityName: 'orders.ship',
    input: { orderId: 'stored-o-1', priority: 1 },
    inputSchemaHash: 'hash-a',
    toolBindingHash: 'bind-a',
    confirmationMessage: 'Ship?',
    status: 'pending',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    resumePayload: minimalResume(),
    ...overrides,
  };
}

function ctxWithCaps(
  caps: ReturnType<typeof defineCapability>[],
  shared?: ReturnType<typeof createTestContext>,
) {
  const base = shared ?? createTestContext();
  const registry = new CapabilityRegistry();
  for (const cap of caps) registry.register(cap);
  return createExecutionContext({
    auth: base.auth,
    data: base.data,
    events: base.events,
    audit: base.audit,
    logger: base.logger,
    time: base.time,
    ...buildCapabilityRuntimeDeps(registry),
  });
}

describe('chatConfirmAction', () => {
  it('keeps keyed external child writes when the confirmation rolls back after the tool ran', async () => {
    const charge = defineCapability({
      name: 'charge',
      domain: 'orders',
      kind: 'action',
      input: z.object({ orderId: z.string() }),
      output: z.object({ ok: z.boolean() }),
      access: {},
      effects: { data: ['Charge'], events: [], external: ['payments'], ai: false },
      handler: async (ctx, input) => {
        await ctx.data.Charge?.create(input);
        return { ok: true };
      },
    });
    const ship = defineCapability({
      name: 'ship',
      domain: 'orders',
      kind: 'action',
      input: z.object({ orderId: z.string(), priority: z.number() }),
      output: z.object({ ok: z.boolean() }),
      access: {},
      effects: { data: [], events: [], external: [], ai: false, capabilities: ['orders.charge'] },
      handler: async (ctx, input) => {
        await ctx.capabilities.invoke('orders.charge', input, { idempotencyKey: input.orderId });
        return { ok: true };
      },
    });
    const ctx = ctxWithCaps([ship, charge]);
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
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
    const shipCap = defineCapability({
      name: 'ship',
      kind: 'action',
      domain: 'orders',
      input: z.object({ orderId: z.string(), priority: z.number().default(1) }),
      output: z.object({ ok: z.boolean() }),
      access: {},
      effects: { data: [], events: [], external: [], ai: false },
      handler: async (_ctx, input) => {
        received = input;
        return { ok: true };
      },
    });

    const base = createTestContext();
    const ctx = ctxWithCaps([shipCap], base);
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const pending = pendingRow(session.id);
    await ctx.data.ChatPendingAction?.create(pending);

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
    const cap = defineCapability({
      name: 'ship',
      domain: 'orders',
      kind: 'action',
      access: proposalKind === 'denied' ? { roles: ['not-granted'] } : {},
      input: z.object({
        orderId: z.string(),
        priority: proposalKind === 'tool' ? z.number().transform((n) => n * 100) : z.number(),
      }),
      output: z.object({ ok: z.boolean() }),
      effects: { data: ['orders:write'], events: [], external: [], ai: false },
      handler,
    });
    const ctx = ctxWithCaps([cap]);
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const pending = pendingRow(session.id, {
      resumePayload: {
        ...minimalResume(),
        proposalKind: proposalKind === 'tool' ? 'tool' : 'action',
      },
    });
    await ctx.data.ChatPendingAction?.create(pending);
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
      const slowCap = defineCapability({
        name: 'ship',
        kind: 'action',
        domain: 'orders',
        input: z.object({ orderId: z.string(), priority: z.number().default(1) }),
        output: z.object({ ok: z.boolean() }),
        access: {},
        effects: { data: [], events: [], external: [], ai: false },
        handler: async () => {
          await gate;
          return { ok: true };
        },
      });

      const base = createTestContext();
      const ctx = ctxWithCaps([slowCap], base);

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

      const session = await createSession(ctx, {
        chatName: 'help',
        userId: ctx.auth.userId ?? 'u1',
        audience: 'user',
        locale: 'en',
      });
      const pending = pendingRow(session.id);
      await ctx.data.ChatPendingAction?.create(pending);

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
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const pending = pendingRow(session.id);
    await ctx.data.ChatPendingAction?.create(pending);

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
    const deniedCap = defineCapability({
      name: 'ship',
      kind: 'action',
      domain: 'orders',
      input: z.object({ orderId: z.string() }),
      output: z.object({ ok: z.boolean() }),
      access: { roles: ['admin'] },
      effects: { data: [], events: [], external: [], ai: false },
      handler: async () => ({ ok: true }),
    });

    const base = createTestContext({
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
    });
    const ctx = ctxWithCaps([deniedCap], base);
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    const pending = pendingRow(session.id, { input: { orderId: 'o-1' } });
    await ctx.data.ChatPendingAction?.create(pending);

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
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const pending = pendingRow(session.id);
    await ctx.data.ChatPendingAction?.create(pending);

    const result = await executeCapability(chatConfirmAction, ctx, {
      actionId: pending.id,
      chatName: 'help',
      decision: 'reject',
      inputSchemaHash: 'hash-a',
      toolBindingHash: 'bind-a',
      execute: false,
    });

    expect(result.success).toBe(true);
    expect(ctx.events.emitted.some((e) => e.eventName === 'chat.action.rejected')).toBe(true);
  });

  it('claim losing the race surfaces chat.action_already_claimed', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    const pending = pendingRow(session.id, {
      status: 'confirming',
      attemptId: 'other-attempt',
    });
    await ctx.data.ChatPendingAction?.create(pending);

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
