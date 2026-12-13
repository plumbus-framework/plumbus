import {
  assertBoundedHeapGrowth,
  assertGarbageCollected,
  createTestContext,
  describe,
  expect,
  it,
  mockAI,
} from '@plumbus/core/testing';
import { defineChat } from '../../define/defineChat.js';
import { createSession } from '../../session/service.js';
import { runChatTurn } from '../run-turn.js';

const chat = defineChat({
  name: 'memoryChat',
  access: { roles: ['user'] },
  instructions: ['You are a concise assistant.'],
  budgets: { maxTurnDurationMs: 5_000 },
});

const okAnswer = {
  inScope: true,
  answer: 'Hello!',
  refusalReason: null,
  citedSources: [],
  requestedAction: null,
};

describe('@plumbus/chat Tier 2 memory & GC regressions', () => {
  it('collects ExecutionContext sentinel after completed and aborted runChatTurn cycles', async () => {
    await assertGarbageCollected(
      async (sentinel) => {
        const ctx = Object.assign(
          createTestContext({
            auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
            ai: mockAI({ generate: okAnswer }),
          }),
          { _sentinel: sentinel },
        );
        const session = await createSession(ctx, {
          chatName: chat.name,
          userId: 'u1',
          audience: 'user',
          locale: 'en',
        });

        // Completed turn
        for await (const _evt of runChatTurn(ctx, {
          chatDefinition: chat,
          sessionId: session.id,
          userMessage: 'hello',
          audience: 'user',
          locale: 'en',
        })) {
          // consume
        }

        // Pre-aborted / disconnected turn
        const ac = new AbortController();
        ac.abort();
        for await (const _evt of runChatTurn(ctx, {
          chatDefinition: chat,
          sessionId: session.id,
          userMessage: 'cancelled',
          audience: 'user',
          locale: 'en',
          signal: ac.signal,
        })) {
          // consume
        }
      },
      { label: 'runChatTurn ExecutionContext sentinel' },
    );
  });

  it('keeps heap growth bounded across repeated turn cycles', async () => {
    await assertBoundedHeapGrowth({
      label: 'runChatTurn soak',
      warmup: 10,
      iterations: 80,
      maxBytesPerIteration: 32 * 1024,
      fn: async (i) => {
        const ctx = createTestContext({
          auth: { userId: 'u1', roles: ['user'], scopes: [], provider: 'test' },
          ai: mockAI({ generate: okAnswer }),
        });
        const session = await createSession(ctx, {
          chatName: chat.name,
          userId: 'u1',
          audience: 'user',
          locale: 'en',
        });
        let seenCompleted = false;
        for await (const evt of runChatTurn(ctx, {
          chatDefinition: chat,
          sessionId: session.id,
          userMessage: `turn-${i}`,
          audience: 'user',
          locale: 'en',
        })) {
          if (evt.type === 'turn.completed') seenCompleted = true;
        }
        expect(seenCompleted).toBe(true);
      },
    });
  });
});
