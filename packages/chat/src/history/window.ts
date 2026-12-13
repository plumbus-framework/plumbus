import type { ExecutionContext } from '@plumbus/core';
import { resolveChatSessionStore, type ChatSessionStore } from '../session/session-store.js';
import type { ChatMessage } from '../types/session.js';

export function selectHistoryWindow(
  rows: ReadonlyArray<{ role: string; content: string }>,
  limit: number,
): ChatMessage[] {
  if (limit <= 0) return [];
  return rows
    .slice(-limit)
    .filter((r) => r.content.length > 0)
    .map((r) => ({
      role: r.role as ChatMessage['role'],
      content: r.content,
    }));
}

export async function loadHistoryWindow(
  ctx: ExecutionContext,
  sessionId: string,
  includeLastTurns: number,
  persistence: 'server' | 'client',
  sessionStore?: ChatSessionStore,
): Promise<ChatMessage[]> {
  if (persistence === 'client') return [];

  const rows = await resolveChatSessionStore(sessionStore).listTurns(ctx, sessionId, {
    limit: includeLastTurns,
  });
  return selectHistoryWindow(rows, includeLastTurns);
}
