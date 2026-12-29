import { executeCapability } from '@plumbus/core';
import { createTestContext, mockAI } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { describe, expect, it } from 'vitest';
import { orderAction } from '../../capabilities/__tests__/order-action.js';
import { chatConfirmAction } from '../../capabilities/chat-confirm-action.js';
import { defineChat } from '../../define/defineChat.js';
import { chatPendingActionRepo } from '../../internal/chat-repos.js';
import { guardTurn } from '../../policy/__tests__/guard-turn.js';
import { actionGuard } from '../../policy/action-guard.js';
import { capabilityActionHashV2 } from '../../policy/action-schema-hash.js';
import { pendingRow as makePendingRow } from '../../session/__tests__/pending-fixtures.js';
import type { ChatPendingActionV2 } from '../../session/pending-action-v2.js';
import { createSession } from '../../session/service.js';
import type { Guard } from '../../types/policy.js';
import { collectTurnEvents } from './collect-turn-events.js';

function pendingRow(sessionId: string, overrides: Partial<ChatPendingActionV2> = {}) {
  return makePendingRow(sessionId, {
    id: '00000000-0000-4000-8000-000000000002',
    confirmationMessage: 'Ship order?',
    ...overrides,
  });
}

describe('C6 action-confirm matrix', () => {
  it.each([
    false,
    true,
  ])('ignores unlisted model requests and honors trusted guard decisions (guard=%s)', async (custom) => {
    const cap = orderAction({
      name: 'ship',
      access: {},
      input: z.object({ orderId: z.string() }),
      effects: { data: ['orders:write'], events: [], external: [], ai: false },
    });
    const ctx = createTestContext({
      capabilities: [cap],
      ai: mockAI({
        generate: {
          answer: 'Ready.',
          inScope: true,
          citedSources: [],
          requestedAction: {
            capabilityName: 'orders.ship',
            input: { orderId: 'model' },
            confirmationMessage: 'Ship?',
          },
        },
      }),
    });
    const sessionId = crypto.randomUUID();
    const guard: Guard = async () => ({
      decision: 'require_confirmation',
      pendingAction: {
        id: crypto.randomUUID(),
        sessionId,
        capabilityName: 'orders.ship',
        input: { orderId: 'guard' },
        schemaHash: 'hash',
        confirmationMessage: 'Ship?',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        status: 'pending',
      },
    });
    const chat = defineChat({
      name: 'help',
      access: {},
      instructions: ['help'],
      policy: custom ? { customPostTurn: [guard] } : undefined,
    });
    const events = await collectTurnEvents(ctx, chat, { sessionId, userMessage: 'Ship' });
    expect(events.some((evt) => evt.type === 'turn.failed')).toBe(false);
    expect(events.filter((evt) => evt.type === 'confirmation_required')).toHaveLength(
      custom ? 1 : 0,
    );
    const pending = await ctx.data.ChatPendingAction?.findMany({ sessionId });
    expect(pending?.map((row) => row.input)).toEqual(custom ? [{ orderId: 'guard' }] : []);
  });

  it('keeps an unmarked zero-round proposal decision-only after checking its v2 binding', async () => {
    const cap = orderAction({
      name: 'ship',
      access: {},
      input: z.object({ orderId: z.string() }),
    });

    const ctx = createTestContext({ capabilities: [cap] });

    const described = ctx.capabilities.describe?.('orders.ship');
    expect(described).toBeDefined();
    const hash = capabilityActionHashV2(described?.inputSchema ?? {}, { orderId: 'o-1' });

    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'test-user',
      audience: 'user',
      locale: 'en',
    });

    await chatPendingActionRepo(ctx).create(
      pendingRow(session.id, { inputSchemaHash: hash, toolBindingHash: hash }),
    );

    const result = await executeCapability(chatConfirmAction, ctx, {
      actionId: '00000000-0000-4000-8000-000000000002',
      chatName: 'help',
      decision: 'confirm',
      inputSchemaHash: hash,
      toolBindingHash: hash,
      execute: true,
    });
    expect(result).toMatchObject({
      success: true,
      data: { pendingStatus: 'confirmed', executionStatus: 'not_requested' },
    });
  });

  it('action-guard excludes expired rows from the pending cap', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'test-user',
      audience: 'user',
      locale: 'en',
    });

    await chatPendingActionRepo(ctx).create(
      pendingRow(session.id, {
        id: '00000000-0000-4000-8000-000000000010',
        capabilityName: 'testAction',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    );

    const verdict = await actionGuard(guardTurn(session.id, ctx.auth.userId ?? 'test-user'), {
      ctx,
      chatName: 'help',
      policy: { action: { allowedCapabilities: ['testAction'] } },
      resolvedSources: new Set(),
      saveToDb: true,
      budgetActionsPerSession: 1,
      modelOutput: {
        requestedAction: {
          capabilityName: 'testAction',
          input: {},
          confirmationMessage: 'new',
        },
      },
    });

    expect(verdict.decision).toBe('require_confirmation');
  });

  it('claim rejects binding mismatch with chat.binding_changed', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'u1',
      audience: 'user',
      locale: 'en',
    });
    await chatPendingActionRepo(ctx).create(pendingRow(session.id));

    const result = await executeCapability(chatConfirmAction, ctx, {
      actionId: '00000000-0000-4000-8000-000000000002',
      chatName: 'help',
      decision: 'confirm',
      inputSchemaHash: 'wrong-echo',
      toolBindingHash: 'bind-a',
      execute: false,
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error?.metadata?.code).toBe('chat.binding_changed');
    }
  });
});
