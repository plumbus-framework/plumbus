import { createTestContext } from '@plumbus/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { createInMemoryChatSessionStore } from '../../session/in-memory-session-store.js';
import type { ChatSessionRow, ChatTurnRow } from '../../types/session.js';
import { maybeSummarize } from '../summarizer.js';

function makeTurn(sessionId: string, ordinal: number): ChatTurnRow {
  return {
    id: `t-${ordinal}`,
    sessionId,
    ordinal,
    role: ordinal % 2 === 0 ? 'user' : 'assistant',
    content: `msg-${ordinal}`,
    inScope: true,
    sources: [],
    tokensIn: 10,
    tokensOut: 10,
    costUsd: 0,
    model: 'm',
    latencyMs: 1,
    recordedAt: new Date(),
    userId: 'u1',
  };
}

describe('maybeSummarize incremental history window', () => {
  it('summarizes only unsummarized turns after summaryTurnCount and does not re-trigger on every turn', async () => {
    const ctx = createTestContext();
    const generateSpy = vi.spyOn(ctx.ai, 'generateWithUsage').mockResolvedValue({
      data: { summary: 'rolling summary' },
      model: 'test-model',
      provider: 'test',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      cost: 0,
    } as never);

    const store = createInMemoryChatSessionStore();
    const session: ChatSessionRow = await store.createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });

    // 9 turns with threshold 8 -> unsummarized=9 > 8, summarizes older 5 turns (0..4)
    const turns9 = Array.from({ length: 9 }, (_, i) => makeTurn(session.id, i));
    const first = await maybeSummarize(ctx, session, turns9, { thresholdTurns: 8 }, store);
    expect(first).toEqual({ summary: 'rolling summary', turnsConsumed: 5 });
    expect(generateSpy).toHaveBeenCalledTimes(1);

    // Next turn (10 turns total, 5 already summarized -> only 5 unsummarized <= 8) must NOT re-summarize
    const updatedSession = await store.loadSession(ctx, session.id);
    expect(updatedSession).not.toBeNull();
    if (!updatedSession) throw new Error('expected updatedSession');
    expect(updatedSession.summaryTurnCount).toBe(5);
    const turns10 = [...turns9, makeTurn(session.id, 9)];
    const second = await maybeSummarize(ctx, updatedSession, turns10, { thresholdTurns: 8 }, store);
    expect(second).toBeNull();
    expect(generateSpy).toHaveBeenCalledTimes(1);

    // Crossing threshold again (5 summarized + 9 new = 14 total) only sends turns 5..9 (not 0..4)
    const turns14 = Array.from({ length: 14 }, (_, i) => makeTurn(session.id, i));
    const third = await maybeSummarize(ctx, updatedSession, turns14, { thresholdTurns: 8 }, store);
    expect(third).toEqual({ summary: 'rolling summary', turnsConsumed: 5 });
    expect(generateSpy).toHaveBeenCalledTimes(2);
    const secondCallInput = generateSpy.mock.calls[1]?.[0]?.input as { turnsText: string };
    expect(secondCallInput.turnsText).not.toContain('msg-0');
    expect(secondCallInput.turnsText).toContain('msg-5');
  });

  it('heals legacy sessions whose inflated summaryTurnCount exceeds history length', async () => {
    const ctx = createTestContext();
    vi.spyOn(ctx.ai, 'generateWithUsage').mockResolvedValue({
      data: { summary: 'healed summary' },
      model: 'test-model',
      provider: 'test',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      cost: 0,
    } as never);

    const store = createInMemoryChatSessionStore();
    const session = await store.createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    // Simulate legacy inflated counter > history.length
    await store.updateSessionSummary(ctx, session.id, 'old summary', 99);
    const inflated = await store.loadSession(ctx, session.id);
    expect(inflated?.summaryTurnCount).toBe(99);
    if (!inflated) throw new Error('expected inflated session');

    const turns9 = Array.from({ length: 9 }, (_, i) => makeTurn(session.id, i));
    const res = await maybeSummarize(ctx, inflated, turns9, { thresholdTurns: 8 }, store);
    expect(res).toEqual({ summary: 'healed summary', turnsConsumed: 5 });

    const healed = await store.loadSession(ctx, session.id);
    expect(healed?.summaryTurnCount).toBe(5);
  });
});
