import { createTestContext } from '@plumbus/core/testing';
import { describe, expect, it } from 'vitest';
import { chatPendingActionRepo, chatSessionRepo } from '../../internal/chat-repos.js';
import {
  pendingRow as makePendingRow,
  minimalResume,
} from '../../session/__tests__/pending-fixtures.js';
import { seedSession } from '../../session/__tests__/session-fixtures.js';
import type { ChatPendingActionV2 } from '../../session/pending-action-v2.js';
import { createSession } from '../../session/service.js';
import { CONFIRMING_LEASE_GRACE_MS, fenceExpiredSessionLease } from '../confirming-reaper.js';
import { checkLivePending } from '../pending-actions.js';

function pending(sessionId: string, overrides: Partial<ChatPendingActionV2> = {}) {
  return makePendingRow(sessionId, {
    id: '00000000-0000-4000-8000-000000000001',
    capabilityName: 'testAction',
    input: { x: 1 },
    inputSchemaHash: 'hash-1',
    toolBindingHash: 'hash-1',
    confirmationMessage: 'Confirm?',
    resumePayload: minimalResume({ toolName: 'test', messages: [{ role: 'user', content: 'x' }] }),
    ...overrides,
  });
}

describe('checkLivePending', () => {
  it('returns chat.pending_action_exists for a live pending row', async () => {
    const ctx = createTestContext();
    const session = await seedSession(ctx, 'help');
    await chatPendingActionRepo(ctx).create(pending(session.id));

    const live = await checkLivePending(ctx, session.id);
    expect(live).toMatchObject({
      blocked: true,
      code: 'chat.pending_action_exists',
      actionId: '00000000-0000-4000-8000-000000000001',
    });
  });

  it('returns chat.session_busy when an action is confirming with an active resume lease', async () => {
    const ctx = createTestContext();
    const session = await seedSession(ctx, 'help');
    const attemptId = 'a1';
    await chatSessionRepo(ctx).update(session.id, {
      leaseToken: attemptId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    await chatPendingActionRepo(ctx).create(
      pending(session.id, {
        status: 'confirming',
        attemptId,
        claimedAt: new Date().toISOString(),
        executionStartedAt: new Date().toISOString(),
      }),
    );

    const live = await checkLivePending(ctx, session.id);
    expect(live).toMatchObject({ blocked: true, code: 'chat.session_busy' });
  });

  it('returns chat.session_busy during claim grace before resume acquires the lease', async () => {
    const ctx = createTestContext();
    const session = await seedSession(ctx, 'help');
    await chatPendingActionRepo(ctx).create(
      pending(session.id, {
        status: 'confirming',
        attemptId: 'a1',
        claimedAt: new Date().toISOString(),
      }),
    );

    const live = await checkLivePending(ctx, session.id);
    expect(live).toMatchObject({ blocked: true, code: 'chat.session_busy' });
  });

  it('does not reap a confirming row whose propose-time expiresAt elapsed while resume lease is active', async () => {
    const ctx = createTestContext();
    const session = await seedSession(ctx, 'help');
    const attemptId = 'a1';
    await chatSessionRepo(ctx).update(session.id, {
      leaseToken: attemptId,
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    await chatPendingActionRepo(ctx).create(
      pending(session.id, {
        status: 'confirming',
        attemptId,
        claimedAt: new Date().toISOString(),
        executionStartedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      }),
    );

    const live = await checkLivePending(ctx, session.id);
    expect(live).toMatchObject({ blocked: true, code: 'chat.session_busy' });
  });

  it('terminalizes an orphaned confirming row when resume lease expired and allows the turn', async () => {
    const ctx = createTestContext();
    const session = await seedSession(ctx, 'help');
    await chatPendingActionRepo(ctx).create(
      pending(session.id, {
        status: 'confirming',
        attemptId: 'a1',
        claimedAt: new Date(Date.now() - CONFIRMING_LEASE_GRACE_MS - 1000).toISOString(),
        executionStartedAt: new Date(Date.now() - CONFIRMING_LEASE_GRACE_MS - 1000).toISOString(),
      }),
    );

    const live = await checkLivePending(ctx, session.id);
    expect(live).toEqual({ blocked: false });
    const row = await chatPendingActionRepo(ctx).findById('00000000-0000-4000-8000-000000000001');
    expect(row?.status).toBe('failed');
  });

  it('terminalizes an expired pending and allows the turn', async () => {
    const ctx = createTestContext();
    const session = await seedSession(ctx, 'help');
    await chatPendingActionRepo(ctx).create(
      pending(session.id, { expiresAt: new Date(Date.now() - 1000).toISOString() }),
    );

    const live = await checkLivePending(ctx, session.id);
    expect(live).toEqual({ blocked: false });
    const row = await chatPendingActionRepo(ctx).findById('00000000-0000-4000-8000-000000000001');
    expect(row?.status).toBe('expired');
  });

  // Integration: exercises the fence CAS through the REAL repo comparator (not a stub),
  // so the Date-valued { leaseToken, leaseExpiresAt } predicate is verified end-to-end.
  it('reaps a confirming row whose lease token is present but expired (CAS-match path), clearing the lease', async () => {
    const ctx = createTestContext();
    const session = await seedSession(ctx, 'help');
    const old = new Date(Date.now() - CONFIRMING_LEASE_GRACE_MS - 1000);
    await chatSessionRepo(ctx).update(session.id, {
      leaseToken: 'a1',
      leaseExpiresAt: new Date(Date.now() - 1000), // expired, token present
    });
    await chatPendingActionRepo(ctx).create(
      pending(session.id, {
        status: 'confirming',
        attemptId: 'a1',
        claimedAt: old.toISOString(),
        executionStartedAt: old.toISOString(),
      }),
    );

    const live = await checkLivePending(ctx, session.id);
    expect(live).toEqual({ blocked: false });
    const row = await chatPendingActionRepo(ctx).findById('00000000-0000-4000-8000-000000000001');
    expect(row?.status).toBe('failed');
    const s = await chatSessionRepo(ctx).findById(session.id);
    expect(s?.leaseToken ?? null).toBe(null); // fence cleared the dead lease
  });

  // Renewal-in-gap guard against the REAL repo: the fence CAS must MISS when the stored
  // leaseExpiresAt differs from the observed (pre-renewal) value, so a live confirm survives.
  it('fenceExpiredSessionLease declines (no reap) when a renewal changed the stored lease expiry', async () => {
    const ctx = createTestContext();
    const session = await seedSession(ctx, 'help');
    // Stored state = "renewed" (future expiry); observed = the older pre-renewal expiry.
    await chatSessionRepo(ctx).update(session.id, {
      leaseToken: 'a1',
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    const declined = await fenceExpiredSessionLease(chatSessionRepo(ctx), session.id, {
      leaseToken: 'a1',
      leaseExpiresAt: new Date(Date.now() - 1000),
    });
    expect(declined).toBe(false);
    const s = await chatSessionRepo(ctx).findById(session.id);
    expect(s?.leaseToken).toBe('a1'); // lease left intact
  });

  it('fails closed with chat.storage_unsupported when a reap is needed but updateWhere is missing', async () => {
    const ctx = createTestContext();
    const session = await seedSession(ctx, 'help');
    // A confirming row means checkLivePending will need a conditional write.
    await chatPendingActionRepo(ctx).create(
      pending(session.id, { status: 'confirming', attemptId: 'a1' }),
    );
    // Simulate a store (older @plumbus/core) without a conditional-write path.
    Object.defineProperty(ctx.data.ChatPendingAction, 'updateWhere', { value: undefined });

    await expect(checkLivePending(ctx, session.id)).rejects.toThrow(/conditional-write/i);
  });

  it("with a scope, reports not blocked for a session that is another user's or another chat's", async () => {
    const ctx = createTestContext();
    const session = await createSession(ctx, {
      chatName: 'help',
      userId: 'owner',
      audience: 'user',
      locale: 'en',
    });
    await chatPendingActionRepo(ctx).create(pending(session.id));

    expect(
      await checkLivePending(ctx, session.id, { userId: 'owner', chatName: 'help' }),
    ).toMatchObject({ blocked: true, code: 'chat.pending_action_exists' });
    expect(
      await checkLivePending(ctx, session.id, { userId: 'stranger', chatName: 'help' }),
    ).toEqual({ blocked: false });
    expect(
      await checkLivePending(ctx, session.id, { userId: 'owner', chatName: 'billing' }),
    ).toEqual({ blocked: false });
  });
});
