import { createTestContext } from '@plumbus/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { defineChat } from '../../define/defineChat.js';
import { runChatTurn } from '../../runtime/run-turn.js';
import { createInMemoryChatSessionStore } from '../../session/in-memory-session-store.js';
import { createTurnTimeout } from '../timeout.js';

describe('createTurnTimeout & runChatTurn timer/abort hygiene', () => {
  it('clears its timer and detaches parent listener on dispose()', () => {
    vi.useFakeTimers();
    try {
      const parent = new AbortController();
      const removeSpy = vi.spyOn(parent.signal, 'removeEventListener');
      const handle = createTurnTimeout(parent.signal, 120_000);
      expect(vi.getTimerCount()).toBe(1);

      handle.dispose();
      expect(vi.getTimerCount()).toBe(0);
      expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(handle.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves zero pending turn timers after runChatTurn completes', async () => {
    vi.useFakeTimers();
    try {
      const ctx = createTestContext({
        auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
      });
      ctx.ai.streamGenerate = () =>
        (async function* () {
          yield {
            type: 'done' as const,
            data: { answer: 'ok', inScope: true, refusalReason: null },
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
            model: 'test-model',
            provider: 'test',
            cost: 0,
          };
        })();

      const store = createInMemoryChatSessionStore();
      const session = await store.createSession(ctx, {
        chatName: 'help',
        userId: 'u1',
        audience: 'user',
        locale: 'en',
      });
      const chat = defineChat({
        name: 'help',
        access: { roles: ['user'] },
        budget: { timeout: { perTurnSeconds: 120 } },
      });

      const events = [];
      for await (const evt of runChatTurn(
        ctx,
        {
          chatDefinition: chat,
          sessionId: session.id,
          userMessage: 'hi',
          audience: 'user',
          locale: 'en',
        },
        { sessionStore: store },
      )) {
        events.push(evt);
      }

      expect(events.some((e) => e.type === 'turn.completed')).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not invoke generateWithUsage fallback when stream is aborted', async () => {
    const ctx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
    });
    const generateSpy = vi.spyOn(ctx.ai, 'generateWithUsage');
    const abortController = new AbortController();

    ctx.ai.streamGenerate = () => ({
      [Symbol.asyncIterator]() {
        return {
          async next() {
            abortController.abort(new Error('client disconnected'));
            const err = new Error('The operation was aborted');
            err.name = 'AbortError';
            throw err;
          },
        };
      },
    });

    const store = createInMemoryChatSessionStore();
    const session = await store.createSession(ctx, {
      chatName: 'help',
      userId: 'u1',
      audience: 'user',
      locale: 'en',
    });
    const chat = defineChat({ name: 'help', access: { roles: ['user'] } });

    const events = [];
    for await (const evt of runChatTurn(
      ctx,
      {
        chatDefinition: chat,
        sessionId: session.id,
        userMessage: 'hi',
        audience: 'user',
        locale: 'en',
        signal: abortController.signal,
      },
      { sessionStore: store },
    )) {
      events.push(evt);
    }

    expect(generateSpy).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'turn.failed')).toBe(true);
  });
});
