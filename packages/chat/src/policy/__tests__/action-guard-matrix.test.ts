import { createTestContext } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { describe, expect, it, vi } from 'vitest';
import { orderAction } from '../../capabilities/__tests__/order-action.js';
import { chatPendingActionRepo } from '../../internal/chat-repos.js';
import { minimalResume } from '../../session/__tests__/pending-fixtures.js';
import { seedSession } from '../../session/__tests__/session-fixtures.js';
import { actionGuard } from '../action-guard.js';
import { guardTurn } from './guard-turn.js';

function shippingContext() {
  const cap = orderAction({
    name: 'ship',
    input: z.object({ orderId: z.string() }),
  });
  return createTestContext({ capabilities: [cap] });
}

describe('C6 action-guard matrix extensions', () => {
  it.each([
    {},
    { action: {} },
    { action: { allowedCapabilities: [] } },
  ])('denies model proposals without explicit membership in %j', async (policy) => {
    const verdict = await actionGuard(guardTurn('s1', 'u1'), {
      ctx: createTestContext(),
      chatName: 'help',
      policy,
      resolvedSources: new Set(),
      saveToDb: true,
      modelOutput: {
        requestedAction: {
          capabilityName: 'orders.ship',
          input: { orderId: 'o-1' },
          confirmationMessage: 'Ship?',
        },
      },
    });
    expect(verdict).toEqual({ decision: 'block', reason: 'action_not_allowed' });
  });

  it('blocks invalid propose input with action_input_invalid', async () => {
    const ctx = shippingContext();

    const verdict = await actionGuard(guardTurn('s1', 'u1'), {
      ctx,
      chatName: 'help',
      policy: { action: { allowedCapabilities: ['orders.ship'] } },
      resolvedSources: new Set(),
      saveToDb: true,
      modelOutput: {
        requestedAction: {
          capabilityName: 'orders.ship',
          input: { orderId: 123 },
          confirmationMessage: 'Ship?',
        },
      },
    });

    expect(verdict).toMatchObject({ decision: 'block', reason: 'action_input_invalid' });
  });

  it('blocks when pending action cap is reached (action_budget_exceeded)', async () => {
    const ctx = shippingContext();
    const session = await seedSession(ctx, 'help');

    await chatPendingActionRepo(ctx).create({
      version: 2,
      id: '00000000-0000-4000-8000-000000000030',
      sessionId: session.id,
      expectedSessionRevision: 0,
      capabilityName: 'orders.ship',
      input: { orderId: 'o-1' },
      inputSchemaHash: 'legacy',
      toolBindingHash: 'legacy',
      confirmationMessage: 'pending',
      status: 'pending',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      resumePayload: minimalResume({
        logicalTurnId: 'lt',
        proposalAssistantTurnId: 'lt',
        toolCallId: 'tc',
        messages: [{ role: 'user', content: 'x' }],
      }),
    });

    const verdict = await actionGuard(guardTurn(session.id, 'u1'), {
      ctx,
      chatName: 'help',
      policy: { action: { allowedCapabilities: ['orders.ship'] } },
      resolvedSources: new Set(),
      saveToDb: true,
      budgetActionsPerSession: 1,
      modelOutput: {
        requestedAction: {
          capabilityName: 'orders.ship',
          input: { orderId: 'o-2' },
          confirmationMessage: 'Ship?',
        },
      },
    });

    expect(verdict).toMatchObject({ decision: 'block', reason: 'action_budget_exceeded' });
  });

  it('warns and uses legacy hash when describe is unavailable', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = createTestContext();

    const verdict = await actionGuard(guardTurn('s1', 'u1'), {
      ctx,
      chatName: 'help',
      policy: { action: { allowedCapabilities: ['missing.cap'] } },
      resolvedSources: new Set(),
      saveToDb: true,
      modelOutput: {
        requestedAction: {
          capabilityName: 'missing.cap',
          input: { x: 1 },
          confirmationMessage: 'Go?',
        },
      },
    });

    expect(verdict).toMatchObject({
      decision: 'require_confirmation',
      pendingAction: { schemaHash: expect.stringMatching(/^(?!v2:).+/) },
    });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('ctx.capabilities.describe unavailable'),
    );
    warnSpy.mockRestore();
  });
});
