import type { ExecutionContext } from '@plumbus/core';
import type { ChatSessionRow, ChatTurnRow } from '../../types/session.js';
import { appendTurn, createSession } from '../service.js';

export function seedSession(ctx: ExecutionContext, chatName: string) {
  return createSession(ctx, {
    chatName,
    userId: ctx.auth.userId ?? 'u1',
    audience: 'user',
    locale: 'en',
  });
}

export function seedTurn(
  ctx: ExecutionContext,
  session: ChatSessionRow,
  turn: Pick<ChatTurnRow, 'role' | 'content' | 'tokensIn' | 'tokensOut' | 'costUsd'>,
) {
  return appendTurn(
    ctx,
    {
      sessionId: session.id,
      userId: session.userId,
      ordinal: 0,
      inScope: true,
      sources: [],
      model: 'm',
      latencyMs: 1,
      recordedAt: new Date(),
      ...turn,
    },
    { persistContent: true },
  );
}

export async function seedBudgetSession(
  ctx: ExecutionContext,
  turn: Parameters<typeof seedTurn>[2],
  tenantId?: string,
) {
  const session = await createSession(ctx, {
    chatName: 'help',
    userId: 'u1',
    audience: 'user',
    locale: 'en',
    tenantId,
  });
  await seedTurn(ctx, session, turn);
  return session;
}
