import type { ExecutionContext } from '@plumbus/core';
import { evaluateAccess } from '@plumbus/core/sdk';
import { chatActionConfirmedEvent } from '../events/chat-events.js';
import { confirmedCapability } from '../policy/pending-action-factory.js';
import { isToolProposal, type ChatPendingActionV2 } from '../session/pending-action-v2.js';
import type { ChatConversationStore, SessionMutationLease } from './chat-conversation-store.js';

/** Finalize a claimed decision under the caller's lease, without invoking or resuming. */
export async function confirmDecision(
  ctx: ExecutionContext,
  store: ChatConversationStore,
  pending: ChatPendingActionV2,
  lease: SessionMutationLease,
  attemptId: string,
) {
  // Legacy actions still require a valid target and input before the domain
  // event can authorize application work. A tool caller may opt out of execution.
  let valid = true;
  if (!isToolProposal(pending.resumePayload)) {
    const cap = ctx.__runtime?.resolveCapability?.(pending.capabilityName);
    valid =
      !!cap &&
      evaluateAccess(cap.access, ctx.auth).allowed &&
      confirmedCapability(cap, pending.input).input.safeParse(structuredClone(pending.input))
        .success;
  }
  const pendingStatus = valid ? 'confirmed' : 'failed';
  await store.completePending({
    actionId: pending.id,
    attemptId,
    lease,
    expectedRevision: lease.sessionRevision,
    terminalStatus: pendingStatus,
    completedAt: ctx.time.now().toISOString(),
  });
  if (valid) {
    await ctx.events.emit(chatActionConfirmedEvent.name, {
      actionId: pending.id,
      capabilityName: pending.capabilityName,
    });
  }
  return {
    type: 'confirmation.resolved',
    actionId: pending.id,
    decision: 'confirm',
    pendingStatus,
    executionStatus: 'not_requested',
  } as const;
}
