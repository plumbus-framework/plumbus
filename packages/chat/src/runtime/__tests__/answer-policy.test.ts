import {
  buildCapabilityRuntimeDeps,
  CapabilityRegistry,
  createAIService,
  defineCapability,
  definePrompt,
  PromptRegistry,
  type ProviderRequest,
} from '@plumbus/core/sdk';
import { createTestContext, mockAI, mockEvents } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { staticContext } from '../../context/static-context.js';
import { defineChat } from '../../define/defineChat.js';
import { chatScopeCheckPrompt } from '../../prompt/chat-scope-check.prompt.js';
import { chatToolRoundPrompt } from '../../prompt/chat-tool-round.prompt.js';
import { chatTurnPrompt } from '../../prompt/chat-turn.prompt.js';
import { createInMemoryChatSessionStore } from '../../session/in-memory-session-store.js';
import type { ChatEvent } from '../../types/event.js';
import type { Guard } from '../../types/policy.js';
import { createChatRegistry } from '../chat-registry.js';
import { registerChatRoutes } from '../http.js';
import { createInMemoryChatConversationStore } from '../in-memory-conversation-store.js';
import { runChatTurn } from '../run-turn.js';

const turn = {
  sessionId: '00000000-0000-4000-8000-000000000355',
  audience: 'member',
  locale: 'fr',
  userMessage: 'Ship this order',
};
const answer = {
  inScope: true,
  answer: 'secret [src:fake]order',
  refusalReason: null,
  citedSources: ['fake', 'src_b'],
  requestedAction: null,
};

async function collectEvents(turnEvents: AsyncIterable<ChatEvent>) {
  const events: ChatEvent[] = [];
  for await (const event of turnEvents) events.push(event);
  return events;
}

const moderate: Guard = async (_turnCtx, state) => {
  if (state.modelOutput?.answer) state.modelOutput.answer = `Reviewed: ${state.modelOutput.answer}`;
  return { decision: 'allow' };
};

describe('guarded answer delivery', () => {
  it.each([true, false])('emits just the stored answer (stream succeeds: %s)', async (stream) => {
    const ai = mockAI({ generate: { ...answer } });
    const ctx = createTestContext({ ai });
    if (!stream) {
      ai.streamGenerate = () => {
        throw ctx.errors.internal('stream unavailable');
      };
    }
    const sessionStore = createInMemoryChatSessionStore();
    const chatDefinition = defineChat({
      name: 'help',
      access: {},
      policy: { privacy: { redact: ['secret'] }, customPostTurn: [moderate] },
    });
    const events = await collectEvents(
      runChatTurn(ctx, { ...turn, chatDefinition }, { sessionStore }),
    );
    const stored = sessionStore.__turns.at(-1)?.content;
    expect(stored).toBe('Reviewed: [redacted] order');
    expect(events.filter((e) => e.type === 'message.delta')).toEqual([
      { type: 'message.delta', text: stored },
    ]);
  });

  it('emits an empty delta when a custom guard clears the answer', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: { ...answer } }) });
    const chatDefinition = defineChat({
      name: 'help',
      access: {},
      policy: {
        customPostTurn: [
          async (_turnCtx, state) => {
            if (state.modelOutput) state.modelOutput.answer = '';
            return { decision: 'block', reason: 'moderation' };
          },
        ],
      },
    });
    const events = await collectEvents(runChatTurn(ctx, { ...turn, chatDefinition }));
    expect(events.filter((e) => e.type === 'message.delta')).toEqual([
      { type: 'message.delta', text: '' },
    ]);
  });

  it('does not expose a draft if a post-turn guard fails', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: { ...answer } }) });
    const chatDefinition = defineChat({
      name: 'help',
      access: {},
      policy: {
        customPostTurn: [
          async () => {
            throw ctx.errors.internal('moderation failed');
          },
        ],
      },
    });
    const events = await collectEvents(runChatTurn(ctx, { ...turn, chatDefinition }));
    expect(events.at(-1)?.type).toBe('turn.failed');
    expect(events.some((e) => e.type === 'message.delta')).toBe(false);
  });
});

type Mode = 'staged' | 'agent' | 'legacy' | 'custom';

async function propose(
  mode: Mode,
  options: {
    refusalReason?: 'unsafe' | 'off_topic';
    promptInput?: Record<string, unknown>;
    unstableToolInput?: boolean;
    tokenCap?: number;
  } = {},
) {
  const { refusalReason, promptInput = { region: 'north' }, unstableToolInput } = options;
  const handler = vi.fn(async () => ({ shipped: true }));
  const cap = defineCapability({
    name: 'ship',
    domain: 'orders',
    kind: 'action',
    access: { roles: ['user'] },
    input: unstableToolInput
      ? z.object({ units: z.number().transform((n) => n * 100) })
      : z.object({}),
    output: z.object({ shipped: z.boolean() }),
    effects: { data: ['orders'], events: [], external: [], ai: false },
    handler,
  });
  const registry = new CapabilityRegistry();
  registry.register(cap);
  const agent = mode === 'agent';
  const prompt =
    agent || mode === 'custom'
      ? definePrompt({
          name: 'orders.agent',
          domain: 'orders',
          system: '{{systemPrompt}} {{region}}',
          description: '{{userMessage}}',
          input: z.object({
            systemPrompt: z.string(),
            userMessage: z.string(),
            region: z.string(),
            deliveryDate: z.date().optional(),
          }),
          output: agent ? z.object({ content: z.string() }) : chatTurnPrompt.output,
        })
      : undefined;
  const promptRegistry = new PromptRegistry();
  promptRegistry.register(chatScopeCheckPrompt);
  promptRegistry.register(chatToolRoundPrompt);
  promptRegistry.register(prompt ?? chatTurnPrompt);
  const requests: ProviderRequest[] = [];
  const ai = createAIService({
    defaultProvider: 'local',
    promptRegistry,
    providers: {
      local: {
        name: 'local',
        embed: vi.fn(),
        stream: vi.fn(),
        async complete(request) {
          requests.push(request);
          const base = {
            model: 'local',
            cost: 0.01,
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          };
          if (request.tools)
            return {
              ...base,
              finishReason: 'tool_calls',
              content: '',
              toolCalls: [
                {
                  id: 'ship-1',
                  name: 'ship',
                  argumentsStatus: 'parsed',
                  arguments: unstableToolInput ? { units: 2 } : {},
                },
              ],
            };
          if (!request.messages)
            return {
              ...base,
              finishReason: 'stop',
              content: JSON.stringify({ inScope: true, refusalReason: null }),
            };
          const result = refusalReason
            ? { ...answer, answer: '', inScope: false, refusalReason, citedSources: [] }
            : {
                ...answer,
                requestedAction: {
                  capabilityName: 'orders.ship',
                  input: {},
                  confirmationMessage: 'Again?',
                },
              };
          return {
            ...base,
            finishReason: 'stop',
            content: agent ? 'secret order' : JSON.stringify(result),
          };
        },
      },
    },
  });
  const domainEvents = mockEvents();
  const ctx = createTestContext({
    ai,
    events: domainEvents,
    capabilities: [cap],
    auth: { userId: 'u1', roles: ['user'] },
  });
  const observed = vi.fn<Guard>(async (turnCtx, state) => moderate(turnCtx, state));
  const chat = defineChat({
    name: 'orders',
    access: { roles: ['user'] },
    streaming: false,
    budget: options.tokenCap === undefined ? undefined : { perTurn: { tokens: options.tokenCap } },
    instructions: ['Keep it short.'],
    prompt,
    context: ['first', 'second'].map((id) =>
      staticContext({ id, items: [{ id, kind: 'text', content: id }] }),
    ),
    policy: {
      toolCalling: {
        enabled: true,
        orchestration: agent ? 'agent' : 'staged',
        capabilities: ['orders.ship'],
      },
      privacy: { redact: ['secret'] },
      provenance: { required: true },
      behavioral: { cooldowns: [{ trigger: 'refusal', count: 1, durationSeconds: 30 }] },
      customPostTurn: [observed],
    },
  });
  const sessionStore = createInMemoryChatSessionStore();
  const store = createInMemoryChatConversationStore({
    sessions: [{ id: turn.sessionId, userId: 'u1', chatName: chat.name }],
  });
  const proposal = await collectEvents(
    runChatTurn(
      ctx,
      {
        ...turn,
        chatDefinition: chat,
        registry: createChatRegistry(promptRegistry),
        promptInput,
        trustedHistory: [{ role: 'assistant', content: 'Prior response' }],
      },
      { sessionStore, conversationStore: store },
    ),
  );
  return {
    proposal,
    handler,
    store,
    sessionStore,
    requests,
    ctx,
    registry,
    chat,
    promptRegistry,
    observed,
    domainEvents,
  };
}

async function confirm(mode: Mode, refusalReason?: 'unsafe' | 'off_topic') {
  const {
    proposal,
    handler,
    store,
    sessionStore,
    requests,
    ctx,
    registry,
    chat,
    promptRegistry,
    observed,
    domainEvents,
  } = await propose(mode, { refusalReason });
  const pause = proposal.find((e) => e.type === 'confirmation_required');
  expect(pause, JSON.stringify(proposal)).toBeDefined();
  const pending = store.__pending.get(pause?.actionId ?? '');
  if (!pending) throw ctx.errors.internal('Expected a committed proposal');
  // Exercise the persisted representation and the upgrade path from pre-snapshot v1 rows.
  pending.resumePayload = JSON.parse(JSON.stringify(pending.resumePayload));
  if (mode === 'legacy') {
    delete pending.resumePayload.turnContext;
    delete pending.resumePayload.stagedPromptInput;
    delete pending.resumePayload.proposalKind;
  }
  const app = Fastify();
  registerChatRoutes(
    app,
    {
      authAdapter: { authenticate: async () => ctx.auth },
      createDependencies: () => ({ ...ctx, ...buildCapabilityRuntimeDeps(registry) }),
    } as never,
    [chat],
    { store, sessionStore, chatRegistry: createChatRegistry(promptRegistry) },
  );
  try {
    const response = await app.inject({
      method: 'POST',
      url: '/chat/orders/confirm',
      headers: { authorization: 'Bearer test' },
      payload: {
        actionId: pause?.actionId,
        inputSchemaHash: pause?.inputSchemaHash,
        decision: 'confirm',
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(response.json().result.resume.status).toBe('completed');
    expect(requests).toHaveLength(mode === 'agent' ? 2 : 3);
    expect(requests.at(-1)?.tools).toBeUndefined();
    expect(requests.at(-1)?.messages?.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'ship-1' });
    expect(requests.at(-1)?.system).toContain('Keep it short.');
    expect(requests.at(-1)?.system).toContain('Ship this order');
    expect(requests.at(-1)?.system).toContain("Reply in 'fr'");
    expect(requests.at(-1)?.messages?.[0]).toEqual({
      role: 'assistant',
      content: 'Prior response',
    });
    if (mode !== 'legacy') expect(requests.at(-1)?.system).toContain('second');
    if (chat.prompt) expect(requests.at(-1)?.system).toContain('north');
    expect(observed).toHaveBeenCalledTimes(1);
    expect(observed.mock.calls[0]?.[0]).toMatchObject({ ...turn, ordinal: 0, userId: 'u1' });
    expect(observed.mock.calls[0]?.[1].modelOutput?.requestedAction).toBeNull();
    return {
      events: response.json().events as ChatEvent[],
      stored: store.__turns.at(-1)?.write,
      session: sessionStore.__sessions.get(turn.sessionId),
      domainEvents: domainEvents.emitted,
    };
  } finally {
    await app.close();
  }
}

describe('answer-only confirmation with registered prompts', () => {
  it.each([
    ['missing a required field', {}],
    [
      'a Date that becomes a string in JSON',
      { region: 'north', deliveryDate: new Date('2026-12-01') },
    ],
    ['a non-serializable field', { region: 'north', order: 2n }],
  ] as const)('rejects staged prompt input with %s before confirmation', async (_case, promptInput) => {
    const { proposal, store, handler, sessionStore } = await propose('custom', { promptInput });
    expect(proposal.at(-1)).toMatchObject({
      type: 'turn.failed',
      code: 'chat.resume_payload_invalid',
    });
    expect(proposal.some((e) => e.type === 'confirmation_required')).toBe(false);
    expect(store.__pending.size).toBe(0);
    expect(handler).not.toHaveBeenCalled();
    expect(sessionStore.__turns.at(-1)).toMatchObject({
      tokensIn: 2,
      tokensOut: 2,
      costUsd: 0.02,
      toolsExecuted: [{ status: 'not_executed', errorCode: 'chat.resume_payload_invalid' }],
    });
  });

  it('rejects an agent prompt that no longer validates after serialization', async () => {
    const { proposal, store, handler } = await propose('agent', {
      promptInput: { region: 'north', deliveryDate: new Date('2026-12-01') },
    });
    expect(proposal.at(-1)).toMatchObject({
      type: 'turn.failed',
      code: 'chat.resume_payload_invalid',
    });
    expect(store.__pending.size).toBe(0);
    expect(handler).not.toHaveBeenCalled();
  });

  it('persists the same serialized input that passed validation', async () => {
    const timestamp = new Date('2026-12-01');
    const { store } = await propose('custom', { promptInput: { region: 'north', timestamp } });
    const [pending] = store.__pending.values();
    expect(pending?.resumePayload.stagedPromptInput?.timestamp).toBe(timestamp.toISOString());
  });

  it.each([
    'staged',
    'agent',
  ] as const)('records %s usage and closes the tool when normalization fails', async (mode) => {
    const { proposal, store, handler, sessionStore } = await propose(mode, {
      unstableToolInput: true,
    });
    const calls = mode === 'staged' ? 2 : 1;
    expect(proposal).toContainEqual(
      expect.objectContaining({
        type: 'tool.failed',
        toolCallId: 'ship-1',
        code: 'chat.tool_arguments_invalid',
      }),
    );
    expect(proposal.some((e) => e.type === 'confirmation_required')).toBe(false);
    expect(proposal.at(-1)).toMatchObject({
      type: 'turn.completed',
      usage: { tokensIn: calls, tokensOut: calls },
      cost: calls * 0.01,
    });
    expect(sessionStore.__turns.at(-1)).toMatchObject({
      role: 'assistant',
      tokensIn: calls,
      tokensOut: calls,
      costUsd: calls * 0.01,
      toolsExecuted: [
        { toolCallId: 'ship-1', status: 'not_executed', errorCode: 'chat.tool_arguments_invalid' },
      ],
    });
    expect(store.__pending.size).toBe(0);
    expect(handler).not.toHaveBeenCalled();
  });

  it('enforces per-turn caps with the usage from a rejected proposal', async () => {
    const { proposal, sessionStore } = await propose('staged', {
      unstableToolInput: true,
      tokenCap: 3,
    });
    expect(proposal.at(-1)).toMatchObject({ type: 'turn.failed', code: 'chat.budget_exceeded' });
    expect(sessionStore.__turns.at(-1)).toMatchObject({
      tokensIn: 2,
      tokensOut: 2,
      costUsd: 0.02,
      toolsExecuted: [{ status: 'not_executed', errorCode: 'chat.tool_arguments_invalid' }],
    });
  });

  it.each([
    'staged',
    'agent',
    'legacy',
    'custom',
  ] as const)('moderates and filters citations on %s resume', async (mode) => {
    const { events, stored } = await confirm(mode);
    const sources = mode === 'agent' ? [] : [expect.objectContaining({ id: 'src_b' })];
    expect(stored).toMatchObject({ content: 'Reviewed: [redacted] order', sources });
    expect(events.filter((e) => e.type === 'message.delta')).toEqual([
      { type: 'message.delta', text: stored?.content },
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'turn.completed', sources });
    expect(events.some((e) => e.type === 'confirmation_required')).toBe(false);
    expect(events.some((e) => e.type === 'notice' && e.code === 'chat.provenance_missing')).toBe(
      mode === 'agent',
    );
  });

  it('applies the preflight scope decision before refusal events and cooldowns on resume', async () => {
    const { events, session, domainEvents, stored } = await confirm('staged', 'off_topic');
    expect(events.at(-1)).toMatchObject({
      type: 'turn.completed',
      inScope: true,
      refusalReason: null,
    });
    expect(stored).toMatchObject({ inScope: true, refusalReason: null });
    expect(events).not.toContainEqual(expect.objectContaining({ code: 'chat.out_of_scope' }));
    expect(domainEvents).not.toContainEqual(
      expect.objectContaining({ eventName: 'chat.refusal.recorded' }),
    );
    expect(session?.behavioralState).toEqual({});
  });

  it('preserves empty refusals and records the cooldown on the injected session', async () => {
    const { events, session, domainEvents, stored } = await confirm('staged', 'unsafe');
    expect(events.filter((e) => e.type === 'message.delta')).toEqual([
      { type: 'message.delta', text: '' },
    ]);
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'notice', code: 'chat.out_of_scope' }),
    );
    expect(stored).toMatchObject({
      content: '',
      inScope: false,
      refusalReason: 'unsafe',
      sources: [],
    });
    expect(session?.behavioralState[`cooldown:refusal:session:${turn.sessionId}`]).toBeDefined();
    expect(domainEvents).toContainEqual({
      eventName: 'chat.refusal.recorded',
      payload: { sessionId: turn.sessionId, chatName: 'orders', refusalReason: 'unsafe' },
    });
  });
});
