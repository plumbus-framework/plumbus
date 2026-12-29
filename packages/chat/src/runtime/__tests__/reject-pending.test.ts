import { createTestContext } from '@plumbus/core/testing';
import { describe, expect, it } from 'vitest';
import { chatPendingActionRepo } from '../../internal/chat-repos.js';
import {
  pendingRow as makePendingRow,
  minimalResume,
} from '../../session/__tests__/pending-fixtures.js';
import type { ChatPendingActionV2 } from '../../session/pending-action-v2.js';
import { createSession } from '../../session/service.js';
import { rejectPending } from '../pending-actions.js';

function pending(sessionId: string, overrides: Partial<ChatPendingActionV2> = {}) {
  return makePendingRow(sessionId, {
    id: '00000000-0000-4000-8000-000000000020',
    capabilityName: 'testAction',
    input: {},
    inputSchemaHash: 'legacy',
    toolBindingHash: 'legacy',
    confirmationMessage: 'confirm?',
    resumePayload: minimalResume({ toolName: 'test', messages: [{ role: 'user', content: 'x' }] }),
    ...overrides,
  });
}

describe('rejectPending idempotency', () => {
  it('returns already_terminal when row is already rejected', async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: ctx.auth.userId ?? 'test-user',
      audience: 'user',
      locale: 'en',
    });

    await chatPendingActionRepo(ctx).create(pending(session.id, { status: 'rejected' }));

    await expect(
      rejectPending(ctx, {
        actionId: '00000000-0000-4000-8000-000000000020',
        ownerUserId: ctx.auth.userId ?? 'test-user',
        sessionUserId: session.userId,
      }),
    ).resolves.toEqual({ rejected: false, reason: 'already_terminal' });
  });

  it('returns not_found when row is missing', async () => {
    const ctx = createTestContext();
    await expect(
      rejectPending(ctx, {
        actionId: '00000000-0000-4000-8000-000000000099',
        ownerUserId: ctx.auth.userId ?? 'test-user',
        sessionUserId: 'test-user',
      }),
    ).resolves.toEqual({ rejected: false, reason: 'not_found' });
  });
});
