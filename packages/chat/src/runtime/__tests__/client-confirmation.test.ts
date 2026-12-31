import type { AIService } from '@plumbus/core';
import { defineCapability, definePrompt } from '@plumbus/core/sdk';
import { createTestContext, mockAI } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { describe, expect, it, vi } from 'vitest';
import { defineChat } from '../../define/defineChat.js';
import type { ChatEvent } from '../../types/event.js';
import { createChatConversationStore } from '../chat-conversation-store.js';
import { runChatTurn } from '../run-turn.js';

describe('client-owned chat content', () => {
  it.each([
    'action',
    'agent',
  ] as const)('refuses an %s confirmation before storage', async (path) => {
    const handler = vi.fn(async () => ({ ok: true }));
    const cap = defineCapability({
      name: 'ship',
      domain: 'orders',
      kind: 'action',
      access: {},
      input: z.object({ orderId: z.string() }),
      output: z.object({ ok: z.boolean() }),
      effects: { data: ['orders:write'], events: [], external: [], ai: false },
      handler,
    });
    const input = { orderId: 'private-order' };
    const ai = mockAI({
      generate: {
        inScope: true,
        answer: 'private-answer',
        refusalReason: null,
        citedSources: [],
        requestedAction: {
          capabilityName: 'orders.ship',
          confirmationMessage: 'private-confirmation',
          input,
        },
      },
    });
    if (path === 'agent') {
      ai.generateWithUsage = vi.fn(async () => ({
        finishReason: 'tool_calls',
        toolCalls: [{ id: 'tc-ship', name: 'ship', argumentsStatus: 'parsed', arguments: input }],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        model: 'mock',
        provider: 'mock',
        cost: 0.01,
      })) as AIService['generateWithUsage'];
    }
    const ctx = createTestContext({ capabilities: [cap], ai });
    const chat = defineChat({
      name: 'help',
      access: {},
      persistence: { messageContent: 'client' },
      ...(path === 'agent'
        ? {
            prompt: definePrompt({
              name: 'orders.agent',
              domain: 'orders',
              description: 'Help with orders',
              input: z.object({}).passthrough(),
              output: z.object({ content: z.string() }),
            }),
            policy: {
              toolCalling: {
                enabled: true,
                orchestration: 'agent' as const,
                capabilities: ['orders.ship'],
              },
            },
          }
        : { policy: { action: { allowedCapabilities: ['orders.ship'] } } }),
    });
    const events: ChatEvent[] = [];
    const sessionId = crypto.randomUUID();
    const conversationStore = createChatConversationStore(ctx);
    const commit = vi.spyOn(conversationStore, 'commitProposal');
    for await (const event of runChatTurn(
      ctx,
      {
        chatDefinition: chat,
        sessionId,
        userMessage: 'private-request',
        audience: 'user',
        locale: 'en',
        clientHistory: [{ role: 'assistant', content: 'private-history' }],
        promptInput: { orderContext: 'private-prompt' },
      },
      path === 'agent' ? { conversationStore } : undefined,
    )) {
      events.push(event);
    }

    expect(events).not.toContainEqual(expect.objectContaining({ type: 'confirmation_required' }));
    expect(events).toContainEqual(
      expect.objectContaining({
        type: path === 'agent' ? 'tool.failed' : 'notice',
        code: 'chat.storage_unsupported',
      }),
    );
    expect(commit).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(await ctx.data.ChatPendingAction?.findMany({ sessionId })).toEqual([]);
    const turns = await ctx.data.ChatTurn?.findMany({ sessionId });
    expect(turns).toMatchObject([{ content: '' }, { content: '' }]);
    expect(JSON.stringify(turns)).not.toContain('private-');
    if (path === 'agent') {
      expect(turns?.[1]).toMatchObject({
        tokensIn: 10,
        tokensOut: 5,
        costUsd: 0.01,
        toolsExecuted: [{ status: 'not_executed', errorCode: 'chat.storage_unsupported' }],
      });
    }
  });
});
