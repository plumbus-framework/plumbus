import type { ExecutionContext } from '@plumbus/core';
import type { ChatSessionRow, ChatTurnRow } from '../types/session.js';
import { resolveChatSessionStore, type ChatSessionStore } from '../session/session-store.js';

export async function maybeSummarize(
  ctx: ExecutionContext,
  session: ChatSessionRow,
  history: ChatTurnRow[],
  opts?: {
    strategy?: 'rolling' | 'threshold';
    thresholdTurns?: number;
    targetTokens?: number;
  },
  sessionStore?: ChatSessionStore,
  signal?: AbortSignal,
): Promise<{ summary: string; turnsConsumed: number } | null> {
  if (!opts?.thresholdTurns) return null;
  const rawSummarized = Math.max(0, session.summaryTurnCount);
  // Legacy sessions could have an inflated summaryTurnCount (> history.length);
  // reset the offset to 0 so summarization resumes and heals summaryTurnCount.
  const alreadySummarized = rawSummarized > history.length ? 0 : rawSummarized;
  const unsummarized = history.slice(alreadySummarized);
  if (unsummarized.length <= opts.thresholdTurns) return null;

  const older = unsummarized.slice(0, Math.max(0, unsummarized.length - 4));
  if (older.length === 0) return null;
  const turnsText = older.map((t) => `${t.role}: ${t.content}`).join('\n');
  const { data } = await ctx.ai.generateWithUsage({
    prompt: 'chat.summarize.history',
    input: {
      previousSummary: session.summaryText ?? '',
      turnsText,
    },
    ...(signal ? { signal } : {}),
  });

  const summary = (data as { summary?: string }).summary ?? '';
  await resolveChatSessionStore(sessionStore).updateSessionSummary(
    ctx,
    session.id,
    summary,
    alreadySummarized + older.length,
  );

  return { summary, turnsConsumed: older.length };
}
