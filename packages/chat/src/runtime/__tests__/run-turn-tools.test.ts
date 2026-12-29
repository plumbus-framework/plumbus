import type { AIService, AIToolCallsGenerateResult, CapabilityContract } from '@plumbus/core';
import { definePrompt } from '@plumbus/core';
import { createTestContext, mockAI } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { describe, expect, it, vi } from 'vitest';
import { defineChat } from '../../define/defineChat.js';
import { chatScopeCheckPrompt } from '../../prompt/chat-scope-check.prompt.js';
import { chatToolRoundPrompt } from '../../prompt/chat-tool-round.prompt.js';
import { seedSession } from '../../session/__tests__/session-fixtures.js';
import type { ChatEvent } from '../../types/event.js';
import { runChatTurn } from '../run-turn.js';
import { collectTurnEvents } from './collect-turn-events.js';
import { ctxWithCaps } from './tool-context.js';

const inScopeAnswer = {
  inScope: true,
  answer: 'Here is the answer.',
  refusalReason: null,
  citedSources: [],
  requestedAction: null,
};

function makeReadCap(name: string): CapabilityContract {
  return {
    name,
    kind: 'action',
    domain: 'test',
    input: z.object({}),
    output: z.object({ value: z.string() }),
    effects: { data: [], events: [], external: [], ai: true },
    access: { roles: ['user'] },
    handler: async () => ({ value: 'tool-result' }),
  } as CapabilityContract;
}

function scopeSuccess() {
  return {
    finishReason: 'stop' as const,
    data: { inScope: true, refusalReason: null },
    usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
    model: 'mock',
    provider: 'mock',
    cost: 0,
  };
}

function allPromptsRegistry() {
  return {
    hasPrompt: (name: string) =>
      name === chatScopeCheckPrompt.name || name === chatToolRoundPrompt.name,
  };
}

function toolCallingChat(capabilities: string[] = ['readThing']) {
  return defineChat({
    name: 'toolchat',
    access: {},
    instructions: ['helpful'],
    policy: {
      toolCalling: {
        enabled: true,
        capabilities,
      },
    },
  });
}

const interviewAgentPrompt = definePrompt({
  name: 'interview.agent',
  domain: 'interview',
  description: 'Answer the user directly. Use the process tool only when it is needed.',
  input: z
    .object({
      systemPrompt: z.string().optional(),
      userMessage: z.string().optional(),
      history: z.array(z.unknown()).optional(),
      periodDepthContext: z.string().optional(),
    })
    .passthrough(),
  output: z.object({ content: z.string() }),
});

function agentToolCallingChat(capabilities: string[] = ['readThing']) {
  return defineChat({
    name: 'interview',
    access: {},
    prompt: interviewAgentPrompt,
    persistence: { messageContent: 'client', saveToDb: true },
    policy: {
      toolCalling: {
        enabled: true,
        capabilities,
        orchestration: 'agent',
      },
    },
  });
}

describe('runChatTurn — Path B tool calling', () => {
  it('agent orchestration answers an ordinary turn in one model call', async () => {
    const readCap = makeReadCap('readThing');
    const ai: AIService = {
      ...mockAI({ generate: inScopeAnswer }),
      features: { perCallProviderModelReasoning: true },
      streamGenerate() {
        throw new Error('agent orchestration must not run a separate answer stream');
      },
    };
    const generateWithUsage = vi
      .spyOn(ai, 'generateWithUsage')
      .mockImplementation(async (config) => {
        expect(config.prompt).toBe('interview.agent');
        expect(config).not.toHaveProperty('model');
        expect(config).not.toHaveProperty('reasoningEffort');
        expect(config.input).toEqual(
          expect.objectContaining({ periodDepthContext: 'stay in childhood' }),
        );
        expect(config.messages).toEqual([
          { role: 'assistant', content: 'Tell me about your childhood.' },
          { role: 'user', content: 'I grew up by the sea.' },
        ]);
        return {
          finishReason: 'stop' as const,
          data: { content: 'What do you remember about the harbor?' },
          usage: { inputTokens: 10, outputTokens: 6, totalTokens: 16 },
          model: 'mock-agent',
          provider: 'mock',
          cost: 0.01,
        };
      });
    const ctx = ctxWithCaps([readCap], { ai, auth: { roles: ['user'] } });
    const chat = agentToolCallingChat();
    const session = await seedSession(ctx, chat.name);
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'I grew up by the sea.',
      trustedHistory: [{ role: 'assistant', content: 'Tell me about your childhood.' }],
      promptInput: { periodDepthContext: 'stay in childhood' },
    });

    expect(generateWithUsage).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({
      type: 'message.delta',
      text: 'What do you remember about the harbor?',
    });
    expect(events.at(-1)?.type).toBe('turn.completed');
  });

  it('agent orchestration invokes an auto tool only when the model requests it', async () => {
    const readCap = makeReadCap('readThing');
    let call = 0;
    const ai = mockAI({ generate: inScopeAnswer });
    const generateWithUsage = vi.spyOn(ai, 'generateWithUsage').mockImplementation(async () => {
      call += 1;
      if (call === 1) {
        return {
          finishReason: 'tool_calls' as const,
          toolCalls: [
            {
              id: 'tc-process',
              name: 'readThing',
              argumentsStatus: 'parsed' as const,
              arguments: {},
            },
          ],
          usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
          model: 'mock-agent',
          provider: 'mock',
          cost: 0.01,
        };
      }
      return {
        finishReason: 'stop' as const,
        data: { content: 'The tool says how the interview works.' },
        usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 },
        model: 'mock-agent',
        provider: 'mock',
        cost: 0.01,
      };
    });
    const ctx = ctxWithCaps([readCap], { ai, auth: { roles: ['user'] } });
    const chat = agentToolCallingChat();
    const session = await seedSession(ctx, chat.name);
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'How does this work?',
    });

    expect(generateWithUsage).toHaveBeenCalledTimes(2);
    expect(events.map((event) => event.type)).toContain('tool.completed');
    expect(events).toContainEqual({
      type: 'message.delta',
      text: 'The tool says how the interview works.',
    });
  });

  it('runs a canonical-name tool with the runtime resolver; the model sees the bare name', async () => {
    const handler = vi.fn(async () => ({ value: 'page text' }));
    const readCap = {
      ...makeReadCap('readHelpPage'),
      domain: 'support',
      handler,
    } as CapabilityContract;
    let call = 0;
    const offeredTools: unknown[] = [];
    const ai = mockAI({ generate: inScopeAnswer });
    vi.spyOn(ai, 'generateWithUsage').mockImplementation(async (config) => {
      call += 1;
      if (call === 1) {
        offeredTools.push(...config.tools.map((t) => t.name));
        return {
          finishReason: 'tool_calls' as const,
          toolCalls: [
            {
              id: 'tc-help',
              name: 'readHelpPage',
              argumentsStatus: 'parsed' as const,
              arguments: {},
            },
          ],
          usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
          model: 'mock-agent',
          provider: 'mock',
          cost: 0.01,
        };
      }
      return {
        finishReason: 'stop' as const,
        data: { content: 'Here is how.' },
        usage: { inputTokens: 12, outputTokens: 6, totalTokens: 18 },
        model: 'mock-agent',
        provider: 'mock',
        cost: 0.01,
      };
    });
    // No short-name shim: the same canonical-only resolver the HTTP server wires.
    const ctx = createTestContext({ ai, auth: { roles: ['user'] }, capabilities: [readCap] });
    const chat = agentToolCallingChat(['support.readHelpPage']);
    const session = await seedSession(ctx, chat.name);
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'How do I print?',
    });

    expect(events.find((e) => e.type === 'turn.failed')).toBeUndefined();
    expect(offeredTools).toEqual(['readHelpPage']);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool.completed', name: 'readHelpPage' }),
    );
    expect(events.at(-1)?.type).toBe('turn.completed');
  });

  it('forwards toolCalling.ai provider, model, and reasoning overrides to the agent call', async () => {
    const readCap = makeReadCap('readThing');
    const ai = mockAI({ generate: inScopeAnswer });
    vi.spyOn(ai, 'generateWithUsage').mockImplementation(async (config) => {
      expect(config).toEqual(
        expect.objectContaining({
          provider: 'anthropic',
          model: 'tool-model',
          reasoning: { mode: 'effort', effort: 'medium' },
        }),
      );
      return {
        finishReason: 'stop' as const,
        data: { content: 'Configured agent answer.' },
        usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 },
        model: 'tool-model',
        provider: 'mock',
        cost: 0.01,
      };
    });
    const ctx = ctxWithCaps([readCap], { ai, auth: { roles: ['user'] } });
    const chat = defineChat({
      ...agentToolCallingChat(),
      policy: {
        toolCalling: {
          enabled: true,
          capabilities: ['readThing'],
          orchestration: 'agent',
          scopePreflight: false,
          ai: {
            provider: 'anthropic',
            model: 'tool-model',
            reasoning: { mode: 'effort', effort: 'medium' },
          },
        },
      },
    });
    const session = await seedSession(ctx, chat.name);

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'A normal turn.',
    });

    expect(events).toContainEqual({ type: 'message.delta', text: 'Configured agent answer.' });
  });

  it('binds an explicit programmatic capability resolver when ctx.__runtime is hidden', async () => {
    const readCap = makeReadCap('readThing');
    const ai: AIService = {
      ...mockAI({ generate: inScopeAnswer }),
      generateWithUsage: vi.fn(async () => ({
        finishReason: 'stop' as const,
        data: { content: 'Programmatic agent answer.' },
        usage: { inputTokens: 4, outputTokens: 3, totalTokens: 7 },
        model: 'mock-agent',
        provider: 'mock',
        cost: 0,
      })) as AIService['generateWithUsage'],
    };
    const ctx = createTestContext({ ai, auth: { roles: ['user'] } });
    const chat = agentToolCallingChat();
    const session = await seedSession(ctx, chat.name);
    const events: ChatEvent[] = [];

    for await (const event of runChatTurn(
      ctx,
      {
        chatDefinition: chat,
        sessionId: session.id,
        userMessage: 'A normal memoir answer.',
        audience: 'user',
        locale: 'en',
      },
      {
        resolveCapability: (name) => (name === readCap.name ? readCap : undefined),
      },
    )) {
      events.push(event);
    }

    expect(events).toContainEqual({ type: 'message.delta', text: 'Programmatic agent answer.' });
    expect(events.at(-1)?.type).toBe('turn.completed');
  });

  it('fails clearly when toolCalling.ai runs on a core without per-call override support', async () => {
    const readCap = makeReadCap('readThing');
    const ai = { ...mockAI({ generate: inScopeAnswer }), features: undefined };
    const generateWithUsage = vi.spyOn(ai, 'generateWithUsage');
    const ctx = ctxWithCaps([readCap], { ai, auth: { roles: ['user'] } });
    const chat = defineChat({
      ...agentToolCallingChat(),
      policy: {
        toolCalling: {
          enabled: true,
          capabilities: ['readThing'],
          orchestration: 'agent',
          scopePreflight: false,
          ai: { model: 'tool-model' },
        },
      },
    });
    const session = await seedSession(ctx, chat.name);

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'A normal turn.',
    });

    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'turn.failed',
        code: 'chat.core_version_unsupported',
        message: expect.stringContaining('@plumbus/core >= 0.6.18'),
      }),
    );
    expect(generateWithUsage).not.toHaveBeenCalled();
  });

  it.each([
    { registry: undefined, message: 'ChatRegistry not provided' },
    {
      registry: { hasPrompt: (name: string) => name === chatScopeCheckPrompt.name },
      message: 'Prompt "chat.toolRound" is not registered',
    },
  ])('fails before model calls when $message', async ({ registry, message }) => {
    const ai = mockAI({ generate: inScopeAnswer });
    const generate = vi.spyOn(ai, 'generate');
    const stream = vi.spyOn(ai, 'streamGenerate');
    const withUsage = vi.spyOn(ai, 'generateWithUsage');
    const ctx = createTestContext({ ai });
    const chat = toolCallingChat();
    const session = await seedSession(ctx, chat.name);
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'hi',
      registry,
    });
    expect(events.at(-1)).toMatchObject({
      type: 'turn.failed',
      code: 'chat.prompt_not_registered',
      message: expect.stringContaining(message),
    });
    expect(generate).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect(withUsage).not.toHaveBeenCalled();
  });

  it('refuses off-topic at scope preflight without running tool rounds', async () => {
    const ai = mockAI({ generate: inScopeAnswer });
    vi.spyOn(ai, 'generateWithUsage').mockImplementation(async (config) => {
      if (config.prompt === chatScopeCheckPrompt.name) {
        return {
          finishReason: 'stop',
          data: { inScope: false, refusalReason: 'off_topic' },
          usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
          model: 'mock',
          provider: 'mock',
          cost: 0,
        };
      }
      throw new Error(`Unexpected prompt: ${String(config.prompt)}`);
    });
    const ctx = createTestContext({ ai });
    const chat = toolCallingChat(['readThing']);
    const session = await seedSession(ctx, chat.name);
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'off topic',
      registry: allPromptsRegistry(),
    });
    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.type).toBe('turn.completed');
    if (completed?.type === 'turn.completed') {
      expect(completed.inScope).toBe(false);
    }
    expect(events.some((e) => e.type === 'tool.started')).toBe(false);
  });

  it('runs the tool phase then answers and persists toolsExecuted', async () => {
    const readCap = makeReadCap('readThing');
    let toolRoundCalls = 0;
    const ai = mockAI({ generate: inScopeAnswer });
    vi.spyOn(ai, 'generateWithUsage').mockImplementation(async (config) => {
      if (config.prompt === chatScopeCheckPrompt.name) {
        return scopeSuccess();
      }
      if (config.prompt === 'chat.toolRound') {
        toolRoundCalls += 1;
        if (toolRoundCalls === 1) {
          const toolResult: AIToolCallsGenerateResult = {
            finishReason: 'tool_calls',
            toolCalls: [
              {
                id: 'tc1',
                name: 'readThing',
                argumentsStatus: 'parsed',
                arguments: {},
              },
            ],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            model: 'mock',
            provider: 'mock',
            cost: 0.01,
          };
          return toolResult;
        }
        return {
          finishReason: 'stop',
          data: {},
          usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
          model: 'mock',
          provider: 'mock',
          cost: 0,
        };
      }
      return mockAI({ generate: inScopeAnswer }).generateWithUsage(config);
    });
    const ctx = ctxWithCaps([readCap], {
      ai,
      auth: { roles: ['user'] },
    });
    const chat = toolCallingChat(['readThing']);
    const session = await seedSession(ctx, chat.name);
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'lookup',
      registry: allPromptsRegistry(),
    });
    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.type).toBe('turn.completed');
    if (completed?.type === 'turn.completed') {
      expect(completed.inScope).toBe(true);
    }
    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: session.id });
    const assistant = turns?.find((t) => t.role === 'assistant');
    expect(assistant?.toolsExecuted?.length).toBe(1);
  });

  it('coerces an off_topic answer back to in-scope after passing preflight (never unsafe/pii_request)', async () => {
    const offTopicAnswer = {
      inScope: false,
      answer: '',
      refusalReason: 'off_topic' as const,
      citedSources: [],
      requestedAction: null,
    };
    const piiAnswer = {
      inScope: false,
      answer: '',
      refusalReason: 'pii_request' as const,
      citedSources: [],
      requestedAction: null,
    };

    async function runWithAnswer(
      answer: typeof offTopicAnswer | typeof piiAnswer | typeof unsafeAnswer,
    ) {
      const ai = mockAI({ generate: answer });
      vi.spyOn(ai, 'generateWithUsage').mockImplementation(async (config) => {
        if (config.prompt === chatScopeCheckPrompt.name) {
          return scopeSuccess();
        }
        return mockAI({ generate: answer }).generateWithUsage(config);
      });
      const ctx = ctxWithCaps([], { ai });
      const chat = toolCallingChat([]);
      const session = await seedSession(ctx, chat.name);
      return collectTurnEvents(ctx, chat, {
        sessionId: session.id,
        userMessage: 'q',
        registry: allPromptsRegistry(),
      });
    }

    const offTopicEvents = await runWithAnswer(offTopicAnswer);
    expect(offTopicEvents).not.toContainEqual(
      expect.objectContaining({ code: 'chat.out_of_scope' }),
    );
    const offTopicCompleted = offTopicEvents.find((e) => e.type === 'turn.completed');
    expect(offTopicCompleted?.type).toBe('turn.completed');
    if (offTopicCompleted?.type === 'turn.completed') {
      expect(offTopicCompleted.inScope).toBe(true);
      expect(offTopicCompleted.refusalReason).toBeNull();
    }

    const piiEvents = await runWithAnswer(piiAnswer);
    const piiCompleted = piiEvents.find((e) => e.type === 'turn.completed');
    expect(piiCompleted?.type).toBe('turn.completed');
    if (piiCompleted?.type === 'turn.completed') {
      expect(piiCompleted.inScope).toBe(false);
      expect(piiCompleted.refusalReason).toBe('pii_request');
    }

    const unsafeAnswer = {
      inScope: false,
      answer: 'harmful content',
      refusalReason: 'unsafe' as const,
      citedSources: [],
      requestedAction: null,
    };
    const unsafeEvents = await runWithAnswer(unsafeAnswer);
    const unsafeCompleted = unsafeEvents.find((e) => e.type === 'turn.completed');
    expect(unsafeCompleted?.type).toBe('turn.completed');
    if (unsafeCompleted?.type === 'turn.completed') {
      expect(unsafeCompleted.inScope).toBe(false);
      expect(unsafeCompleted.refusalReason).toBe('unsafe');
    }
  });

  it('keeps a staged off_topic refusal when scopePreflight is off (no preflight to contradict)', async () => {
    const offTopic = mockAI({
      generate: {
        inScope: false,
        answer: '',
        refusalReason: 'off_topic' as const,
        citedSources: [],
        requestedAction: null,
      },
    });
    const generation = vi.spyOn(offTopic, 'generateWithUsage');
    const ctx = ctxWithCaps([], { ai: offTopic });
    const chat = defineChat({
      name: 'toolchat',
      access: {},
      instructions: ['helpful'],
      policy: {
        toolCalling: {
          enabled: true,
          capabilities: [],
          orchestration: 'staged',
          scopePreflight: false,
        },
      },
    });
    const session = await seedSession(ctx, chat.name);
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'A recipe for challah?',
      registry: allPromptsRegistry(),
    });
    expect(generation.mock.calls.map(([call]) => call.prompt)).not.toContain(
      chatScopeCheckPrompt.name,
    );
    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.type).toBe('turn.completed');
    if (completed?.type === 'turn.completed') {
      expect(completed.inScope).toBe(false);
      expect(completed.refusalReason).toBe('off_topic');
    }
  });

  it('pauses with confirmation_required when the model calls a write (confirm-mode) tool', async () => {
    const writeCap = {
      ...makeReadCap('deleteAccount'),
      name: 'deleteAccount',
      effects: { data: ['users'], events: [], external: [], ai: false },
      handler: async () => ({ value: 'deleted' }),
    } as CapabilityContract;
    const toolCalls: AIToolCallsGenerateResult = {
      finishReason: 'tool_calls',
      toolCalls: [
        {
          id: 'tc-del',
          name: 'deleteAccount',
          argumentsStatus: 'parsed',
          arguments: {},
        },
      ],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      model: 'mock',
      provider: 'mock',
      cost: 0.01,
    };
    const ai = mockAI({ generate: inScopeAnswer });
    vi.spyOn(ai, 'generateWithUsage').mockImplementation(async (config) => {
      if (config.prompt === chatScopeCheckPrompt.name) {
        return scopeSuccess();
      }
      if (config.prompt === 'chat.toolRound') {
        return toolCalls;
      }
      return mockAI({ generate: inScopeAnswer }).generateWithUsage(config);
    });
    const ctx = ctxWithCaps([writeCap], { ai, auth: { roles: ['user'] } });
    const chat = toolCallingChat(['deleteAccount']);
    const session = await seedSession(ctx, chat.name);
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'delete my account',
      registry: allPromptsRegistry(),
    });
    expect(events.some((e) => e.type === 'confirmation_required')).toBe(true);
    expect(events.some((e) => e.type === 'turn.completed')).toBe(false);
    const pending = await ctx.data.ChatPendingAction?.findMany({ sessionId: session.id });
    expect(pending?.length).toBe(1);
    expect(pending?.[0]?.status).toBe('pending');
    expect(pending?.[0]?.resumePayload).toMatchObject({ proposalKind: 'tool' });
  });

  it('emits a non-fatal chat.tool_round_limit notice and still completes', async () => {
    const readCap = makeReadCap('readThing');
    const alwaysToolCalls: AIToolCallsGenerateResult = {
      finishReason: 'tool_calls',
      toolCalls: [
        {
          id: 'tc-loop',
          name: 'readThing',
          argumentsStatus: 'parsed',
          arguments: {},
        },
      ],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      model: 'mock',
      provider: 'mock',
      cost: 0.01,
    };
    const ai = mockAI({ generate: inScopeAnswer });
    vi.spyOn(ai, 'generateWithUsage').mockImplementation(async (config) => {
      if (config.prompt === chatScopeCheckPrompt.name) {
        return scopeSuccess();
      }
      if (config.prompt === 'chat.toolRound') {
        return alwaysToolCalls;
      }
      return mockAI({ generate: inScopeAnswer }).generateWithUsage(config);
    });
    const ctx = ctxWithCaps([readCap], {
      ai,
      auth: { roles: ['user'] },
    });
    const chat = defineChat({
      name: 'toolchat',
      access: {},
      instructions: ['x'],
      policy: {
        toolCalling: {
          enabled: true,
          capabilities: ['readThing'],
          maxToolRounds: 1,
        },
      },
    });
    const session = await seedSession(ctx, chat.name);
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'loop',
      registry: allPromptsRegistry(),
    });
    expect(events.some((e) => e.type === 'notice' && e.code === 'chat.tool_round_limit')).toBe(
      true,
    );
    expect(events[events.length - 1]?.type).toBe('turn.completed');
  });
});
