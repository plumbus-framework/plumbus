import type { AIService } from '@plumbus/core';
import { createTestContext, describe, expect, it, mockAI } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { vi } from 'vitest';
import { orderAction } from '../../capabilities/__tests__/order-action.js';
import { staticContext } from '../../context/static-context.js';
import { defineChat } from '../../define/defineChat.js';
import { TraceRecorder } from '../../eval/trace.js';
import { seedSession, seedTurn } from '../../session/__tests__/session-fixtures.js';
import type { Guard } from '../../types/policy.js';
import { collectTurnEvents } from './collect-turn-events.js';

function countingAI(responses: Parameters<typeof mockAI>[0]) {
  const ai = mockAI(responses);
  return {
    ai,
    generate: vi.spyOn(ai, 'generate'),
    stream: vi.spyOn(ai, 'streamGenerate'),
    withUsage: vi.spyOn(ai, 'generateWithUsage'),
  };
}

const inScopeResponse = {
  inScope: true,
  answer: 'Visit the Project page.',
  refusalReason: null,
  citedSources: [],
  requestedAction: null,
};

const refusalResponse = {
  inScope: false,
  answer: '',
  refusalReason: 'off_topic' as const,
  citedSources: [],
  requestedAction: null,
};

function twoSourceChat() {
  return defineChat({
    name: 'test',
    access: {},
    instructions: ['x'],
    context: [
      staticContext({
        id: 'paths',
        items: [{ id: 'p1', kind: 'text', content: 'one' }],
        sourceId: 'paths-src',
      }),
      staticContext({
        id: 'glossary',
        items: [{ id: 'g1', kind: 'text', content: 'two' }],
        sourceId: 'glossary-src',
      }),
    ],
  });
}

describe('runChatTurn — event sequence', () => {
  it('emits turn.started, message.delta, and turn.completed in order', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: inScopeResponse }) });
    const chat = defineChat({ name: 'test', access: {}, instructions: ['You are helpful'] });
    const session = await seedSession(ctx, chat.name);

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'hi',
    });

    const types = events.map((e) => e.type);
    expect(types[0]).toBe('turn.started');
    expect(types).toContain('message.delta');
    expect(types[types.length - 1]).toBe('turn.completed');
  });

  it('turn.completed includes inScope, refusalReason, and sources metadata', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: refusalResponse }) });
    const chat = defineChat({ name: 'test', access: {}, instructions: ['x'] });
    const session = await seedSession(ctx, chat.name);

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'off topic',
    });

    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.type).toBe('turn.completed');
    if (completed?.type !== 'turn.completed') return;
    expect(completed.inScope).toBe(false);
    expect(completed.refusalReason).toBe('off_topic');
    expect(completed.sources).toEqual([]);
  });

  it('emits one source.added per resolved source', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: inScopeResponse }) });
    const chat = twoSourceChat();
    const session = await seedSession(ctx, chat.name);

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'hi',
    });

    expect(events.filter((e) => e.type === 'source.added')).toHaveLength(2);
  });

  it('auto-creates the session when it does not exist (saveToDb: true default)', async () => {
    // This used to emit chat.session_not_found, requiring consumers to ship a
    // separate "chatStart" capability. Now runChatTurn calls getOrCreateSession
    // so a client-generated UUID Just Works on first turn.
    const ctx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], tenantId: 't1', scopes: [], provider: 'test' },
      ai: mockAI({ generate: inScopeResponse }),
    });
    const chat = defineChat({ name: 'test', access: {}, instructions: ['x'] });
    const missingId = '00000000-0000-4000-a000-000000000999';

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: missingId,
      userMessage: 'hi',
    });

    expect(events.filter((e) => e.type === 'turn.failed')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(1);
    const created = await ctx.data.ChatSession?.findById(missingId);
    expect(created?.id).toBe(missingId);
  });
});

describe('runChatTurn — empty-answer fallback regression', () => {
  // A completed stream can legitimately have an empty answer. Falling back would charge twice.
  it.each([
    { response: inScopeResponse, userMessage: 'hi' },
    { response: refusalResponse, userMessage: 'something off-topic' },
  ])('completes "$userMessage" in a single stream without fallback', async ({
    response,
    userMessage,
  }) => {
    const { ai, generate, stream, withUsage } = countingAI({ generate: response });
    const ctx = createTestContext({ ai });
    const chat = defineChat({ name: 'test', access: {}, instructions: ['x'] });
    const session = await seedSession(ctx, chat.name);
    const events = await collectTurnEvents(ctx, chat, { sessionId: session.id, userMessage });
    expect(events.at(-1)).toMatchObject({ type: 'turn.completed', inScope: response.inScope });
    expect(stream).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
    expect(withUsage).not.toHaveBeenCalled();
  });
});

describe('runChatTurn — trace recorder', () => {
  it('records resolved sources, prompt, model output, guard verdicts, and events', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: inScopeResponse }) });
    const chat = defineChat({
      name: 'test',
      access: {},
      instructions: ['x'],
      context: [
        staticContext({
          id: 'paths',
          items: [{ id: 'p1', kind: 'text', content: 'one' }],
          sourceId: 'paths-src',
        }),
      ],
    });
    const session = await seedSession(ctx, chat.name);
    const trace = new TraceRecorder();

    await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'hi',
      traceRecorder: trace,
    });

    expect(trace.trace.resolvedSources).not.toBeNull();
    expect(trace.trace.systemPrompt).toBeDefined();
    expect((trace.trace.systemPrompt ?? '').length).toBeGreaterThan(0);
    expect(trace.trace.modelOutput).toBeDefined();
    expect(trace.trace.modelOutput?.inScope).toBe(true);
    expect(trace.trace.guardVerdicts.length).toBeGreaterThan(0);
    expect(trace.trace.events.length).toBeGreaterThan(0);
    expect(trace.trace.events.map((e) => e.type)).toContain('turn.started');
    expect(trace.trace.events.map((e) => e.type)).toContain('turn.completed');
  });
});

describe('runChatTurn — cited-sources persistence', () => {
  it('persists only the sources the model actually cited, not the full retrieved set', async () => {
    // The model cites only "paths-src". The chat retrieves two sources. The
    // saved ChatTurnRow.sources should contain only the cited one — the other
    // was retrieved-but-not-used and shouldn't pollute the audit trail.
    const ctx = createTestContext({
      ai: mockAI({
        generate: {
          inScope: true,
          answer: 'See [src:src_a].',
          refusalReason: null,
          citedSources: ['src_a'],
          requestedAction: null,
        },
      }),
    });
    const chat = twoSourceChat();
    const session = await seedSession(ctx, chat.name);

    await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'hi',
    });

    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: session.id });
    const assistant = turns?.find((t) => t.role === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant?.sources).toHaveLength(1);
    expect(assistant?.sources?.[0]?.id).toBe('src_a');
  });

  it('persists empty sources when the model cites nothing', async () => {
    const ctx = createTestContext({
      ai: mockAI({
        generate: {
          inScope: true,
          answer: 'fine',
          refusalReason: null,
          citedSources: [],
          requestedAction: null,
        },
      }),
    });
    const chat = defineChat({
      name: 'test',
      access: {},
      instructions: ['x'],
      context: [
        staticContext({
          id: 'paths',
          items: [{ id: 'p1', kind: 'text', content: 'one' }],
          sourceId: 'paths-src',
        }),
      ],
    });
    const session = await seedSession(ctx, chat.name);

    await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'hi',
    });

    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: session.id });
    const assistant = turns?.find((t) => t.role === 'assistant');
    expect(assistant?.sources).toEqual([]);
  });
});

describe('runChatTurn — persistence modes', () => {
  it('client-persistence: uses provided clientHistory verbatim and stores empty content', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: inScopeResponse }) });
    const chat = defineChat({
      name: 'test',
      access: {},
      instructions: ['x'],
      persistence: { messageContent: 'client' },
    });
    const session = await seedSession(ctx, chat.name);

    await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'hi',
      clientHistory: [
        { role: 'user', content: 'earlier user msg' },
        { role: 'assistant', content: 'earlier reply' },
      ],
    });

    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: session.id });
    expect(turns).toHaveLength(2);
    // Both stored turns should have empty content in client-persistence mode.
    for (const t of turns ?? []) {
      expect(t.content).toBe('');
    }
  });

  it('server-persistence: stores message content on both user and assistant rows', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: inScopeResponse }) });
    const chat = defineChat({
      name: 'test',
      access: {},
      instructions: ['x'],
      persistence: { messageContent: 'server' },
    });
    const session = await seedSession(ctx, chat.name);

    await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'hi from user',
    });

    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: session.id });
    const user = turns?.find((t) => t.role === 'user');
    const assistant = turns?.find((t) => t.role === 'assistant');
    expect(user?.content).toBe('hi from user');
    expect(assistant?.content).toBe(inScopeResponse.answer);
  });
});

describe('runChatTurn — ordinal incrementing', () => {
  it('appendTurn auto-increments ordinal across turns in the same session', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: inScopeResponse }) });
    const chat = defineChat({ name: 'test', access: {}, instructions: ['x'] });
    const session = await seedSession(ctx, chat.name);

    for (let i = 0; i < 2; i++) {
      await collectTurnEvents(ctx, chat, {
        sessionId: session.id,
        userMessage: `turn ${i}`,
      });
    }

    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: session.id });
    const ordinals = (turns ?? []).map((t) => t.ordinal).sort((a, b) => a - b);
    // 2 turns × (user + assistant) = 4 rows, ordinals 0..3.
    expect(ordinals).toEqual([0, 1, 2, 3]);
  });
});

describe('runChatTurn — saveToDb: false (ephemeral mode)', () => {
  it('completes without writing session or turn rows', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: inScopeResponse }) });
    const chat = defineChat({
      name: 'help',
      access: {},
      instructions: ['x'],
      persistence: { messageContent: 'client', saveToDb: false },
    });

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: '00000000-0000-4000-8000-00000000aaaa',
      userMessage: 'hi',
      clientHistory: [],
    });

    const types = events.map((e) => e.type);
    expect(types[0]).toBe('turn.started');
    expect(types[types.length - 1]).toBe('turn.completed');
    expect(events.filter((e) => e.type === 'turn.failed')).toHaveLength(0);
    expect(await ctx.data.ChatSession?.findMany({})).toEqual([]);
    expect(await ctx.data.ChatTurn?.findMany({})).toEqual([]);
  });

  it('enforces budget.perSession.userMessages by counting clientHistory', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: inScopeResponse }) });
    const chat = defineChat({
      name: 'help',
      access: {},
      instructions: ['x'],
      persistence: { messageContent: 'client', saveToDb: false },
      budget: { perSession: { userMessages: 2 } },
    });

    // 2 prior user messages already in clientHistory → cap is 2 → this turn
    // would make it 3, which exceeds the cap.
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: '00000000-0000-4000-8000-00000000aaaa',
      userMessage: 'third',
      clientHistory: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'fine' },
        { role: 'user', content: 'second' },
        { role: 'assistant', content: 'fine' },
      ],
    });

    const failed = events.find((e) => e.type === 'turn.failed');
    expect(failed?.code).toBe('chat.budget_exceeded');
  });

  it('enforces refusal cooldown from clientHistory when last N assistants are refusals', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: inScopeResponse }) });
    const chat = defineChat({
      name: 'help',
      access: {},
      instructions: ['x'],
      persistence: { messageContent: 'client', saveToDb: false },
      policy: {
        behavioral: {
          cooldowns: [{ trigger: 'refusal', count: 3, durationSeconds: 30, scope: 'session' }],
        },
      },
    });

    // Last 3 assistant turns in history are all refusals → cooldown trips.
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: '00000000-0000-4000-8000-00000000aaaa',
      userMessage: 'one more',
      clientHistory: [
        { role: 'user', content: 'off1' },
        { role: 'assistant', content: '', refusalReason: 'off_topic' },
        { role: 'user', content: 'off2' },
        { role: 'assistant', content: '', refusalReason: 'off_topic' },
        { role: 'user', content: 'off3' },
        { role: 'assistant', content: '', refusalReason: 'off_topic' },
      ],
    });

    const notice = events.find((e) => e.type === 'notice');
    expect(notice?.code).toBe('chat.cooldown_active');
    expect(notice?.retryAfterSeconds).toBe(30);
    const failed = events.find((e) => e.type === 'turn.failed');
    expect(failed?.code).toBe('cooldown_active');
  });

  it('allows normal turn when refusal count in clientHistory is below threshold', async () => {
    const ctx = createTestContext({ ai: mockAI({ generate: inScopeResponse }) });
    const chat = defineChat({
      name: 'help',
      access: {},
      instructions: ['x'],
      persistence: { messageContent: 'client', saveToDb: false },
      policy: {
        behavioral: {
          cooldowns: [{ trigger: 'refusal', count: 3, durationSeconds: 30, scope: 'session' }],
        },
      },
    });

    // Only 2 refusals in history → below threshold of 3.
    const events = await collectTurnEvents(ctx, chat, {
      sessionId: '00000000-0000-4000-8000-00000000aaaa',
      userMessage: 'continuing',
      clientHistory: [
        { role: 'user', content: 'off1' },
        { role: 'assistant', content: '', refusalReason: 'off_topic' },
        { role: 'user', content: 'real question' },
        { role: 'assistant', content: 'real answer' },
        { role: 'user', content: 'off2' },
        { role: 'assistant', content: '', refusalReason: 'off_topic' },
      ],
    });

    // No cooldown should fire — last 3 assistant messages aren't all refusals.
    expect(
      events.find((e) => e.type === 'notice' && e.code === 'chat.cooldown_active'),
    ).toBeUndefined();
    expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(1);
  });
});

describe('runChatTurn — saveToDb: true with client-generated sessionId', () => {
  it('auto-creates the chat_session row when loadSession returns null', async () => {
    const ctx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], tenantId: 't1', scopes: [], provider: 'test' },
      ai: mockAI({ generate: inScopeResponse }),
    });
    const chat = defineChat({
      name: 'help',
      access: {},
      instructions: ['x'],
      // explicit default — exercises the auto-create path under DB mode
      persistence: { messageContent: 'client', saveToDb: true },
    });

    const clientSessionId = '00000000-0000-4000-8000-00000000c0fe';
    expect(await ctx.data.ChatSession?.findById(clientSessionId)).toBeNull();

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: clientSessionId,
      userMessage: 'hi',
      clientHistory: [],
    });

    // Session row exists now with the caller-supplied id and identity.
    const created = await ctx.data.ChatSession?.findById(clientSessionId);
    expect(created).not.toBeNull();
    expect(created?.id).toBe(clientSessionId);
    expect(created?.userId).toBe('u1');
    expect(created?.tenantId).toBe('t1');
    expect(created?.chatName).toBe('help');
    expect(created?.audience).toBe('user');
    expect(created?.locale).toBe('en');

    // Turn completed cleanly — no chat.session_not_found.
    expect(events.filter((e) => e.type === 'turn.failed')).toHaveLength(0);
    expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(1);

    // Turn rows written under the new session.
    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: clientSessionId });
    expect((turns ?? []).length).toBeGreaterThan(0);
  });

  it('reuses the existing session on subsequent turns (no double-create)', async () => {
    const ctx = createTestContext({
      auth: { userId: 'u1', roles: ['user'], tenantId: 't1', scopes: [], provider: 'test' },
      ai: mockAI({ generate: inScopeResponse }),
    });
    const chat = defineChat({
      name: 'help',
      access: {},
      instructions: ['x'],
      persistence: { messageContent: 'client', saveToDb: true },
    });

    const sid = '00000000-0000-4000-8000-00000000c0ff';

    // Turn 1: auto-creates
    await collectTurnEvents(ctx, chat, {
      sessionId: sid,
      userMessage: 'first',
      clientHistory: [],
    });
    // Turn 2: same sessionId — must NOT throw "primary key collision"
    await collectTurnEvents(ctx, chat, {
      sessionId: sid,
      userMessage: 'second',
      clientHistory: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'fine' },
      ],
    });

    // One session, two turns × (user+assistant) = 4 chat_turn rows
    const sessions = await ctx.data.ChatSession?.findMany({ id: sid });
    expect(sessions ?? []).toHaveLength(1);
    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: sid });
    expect((turns ?? []).length).toBe(4);
  });
});

describe('runChatTurn — C7 perTurn budget', () => {
  it('blocks when perTurn token cap is exceeded after generation', async () => {
    const base = mockAI({ generate: inScopeResponse });
    const ai: AIService = {
      ...base,
      async *streamGenerate(cfg) {
        for await (const chunk of base.streamGenerate(cfg)) {
          if (chunk.type === 'done') {
            yield {
              ...chunk,
              usage: { inputTokens: 80, outputTokens: 80, totalTokens: 160 },
              cost: 0.5,
            };
          } else {
            yield chunk;
          }
        }
      },
    };
    const ctx = createTestContext({ ai });
    const chat = defineChat({
      name: 'test',
      access: {},
      instructions: ['x'],
      budget: { perTurn: { tokens: 100 } },
    });
    const session = await seedSession(ctx, chat.name);

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'hi',
    });

    expect(events.filter((e) => e.type === 'turn.failed')).toHaveLength(1);
    expect(events.find((e) => e.type === 'turn.failed')).toMatchObject({
      code: 'chat.budget_exceeded',
    });
    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: session.id });
    expect((turns ?? []).length).toBeGreaterThanOrEqual(2);
  });
});

describe('runChatTurn — custom guards (pre-turn vs post-turn)', () => {
  it('runs policy.custom pre-turn (no modelOutput) and policy.customPostTurn post-turn (modelOutput present)', async () => {
    const seen: Array<{ stage: string; hasOutput: boolean; answer?: unknown }> = [];
    const preGuard: Guard = async (_turnCtx, state) => {
      seen.push({ stage: 'pre', hasOutput: state.modelOutput !== undefined });
      return { decision: 'allow' };
    };
    const postGuard: Guard = async (_turnCtx, state) => {
      seen.push({
        stage: 'post',
        hasOutput: state.modelOutput !== undefined,
        answer: state.modelOutput?.answer,
      });
      return { decision: 'allow' };
    };
    const ctx = createTestContext({ ai: mockAI({ generate: inScopeResponse }) });
    const chat = defineChat({
      name: 'test',
      access: {},
      instructions: ['x'],
      policy: { custom: [preGuard], customPostTurn: [postGuard] },
    });
    const session = await seedSession(ctx, chat.name);

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'hi',
    });

    expect(seen).toEqual([
      { stage: 'pre', hasOutput: false },
      { stage: 'post', hasOutput: true, answer: 'Visit the Project page.' },
    ]);
    expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(1);
  });

  it('a pre-turn custom guard blocks the turn before the model is called', async () => {
    const { ai, generate, stream, withUsage } = countingAI({ generate: inScopeResponse });
    const blockGuard: Guard = async (turnCtx) =>
      turnCtx.userMessage?.includes('block-me')
        ? {
            decision: 'block',
            reason: 'my.blocked',
            emit: { type: 'notice', code: 'my.blocked', message: 'Not allowed.' },
          }
        : { decision: 'allow' };
    const ctx = createTestContext({ ai });
    const chat = defineChat({
      name: 'test',
      access: {},
      instructions: ['x'],
      policy: { custom: [blockGuard] },
    });
    const session = await seedSession(ctx, chat.name);

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'block-me please',
    });

    expect(events.filter((e) => e.type === 'turn.failed')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'turn.completed')).toHaveLength(0);
    // Blocked pre-turn → the model is never called.
    expect(generate).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    expect(withUsage).not.toHaveBeenCalled();
  });
});

describe('runChatTurn — confirmation proposal', () => {
  const shipCap = orderAction({
    name: 'ship',
    input: z.object({ orderId: z.string() }),
  });

  it('require_confirmation commits a proposal (2 turns + pending) and does not double-write via appendTurn', async () => {
    const ctx = createTestContext({
      capabilities: [shipCap],
      ai: mockAI({
        generate: {
          inScope: true,
          answer: 'I can ship that.',
          refusalReason: null,
          citedSources: [],
          requestedAction: {
            capabilityName: 'orders.ship',
            input: { orderId: 'o-1' },
            confirmationMessage: 'Ship order o-1?',
          },
        },
      }),
    });
    const chat = defineChat({
      name: 'test',
      access: {},
      instructions: ['x'],
      policy: { action: { allowedCapabilities: ['orders.ship'] } },
    });
    const session = await seedSession(ctx, chat.name);

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'ship order o-1',
    });

    expect(events.filter((e) => e.type === 'confirmation_required')).toHaveLength(1);
    const turns = await ctx.data.ChatTurn?.findMany({ sessionId: session.id });
    expect(turns?.length).toBe(2);
    const pending = await ctx.data.ChatPendingAction?.findMany({ sessionId: session.id });
    expect(pending?.length).toBe(1);
  });

  it('require_confirmation with un-normalizable input emits one chat.tool_arguments_invalid notice and no pending', async () => {
    const invalidGuard: Guard = async () => ({
      decision: 'require_confirmation',
      pendingAction: {
        id: '00000000-0000-4000-8000-000000000401',
        sessionId: 'placeholder',
        capabilityName: 'orders.ship',
        input: { orderId: 123 },
        schemaHash: 'hash',
        confirmationMessage: 'Ship?',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        status: 'pending',
      },
    });
    const ctx = createTestContext({
      capabilities: [shipCap],
      ai: mockAI({ generate: inScopeResponse }),
    });
    const chat = defineChat({
      name: 'test',
      access: {},
      instructions: ['x'],
      policy: { customPostTurn: [invalidGuard] },
    });
    const session = await seedSession(ctx, chat.name);

    const events = await collectTurnEvents(ctx, chat, {
      sessionId: session.id,
      userMessage: 'ship',
    });

    const notices = events.filter(
      (n) => n.type === 'notice' && n.code === 'chat.tool_arguments_invalid',
    );
    expect(notices).toHaveLength(1);
    expect(await ctx.data.ChatPendingAction?.findMany({ sessionId: session.id })).toEqual([]);
  });
});

describe('runChatTurn — rolling summaries', () => {
  async function followUp(
    summaryText: string,
    turnCount: number,
    thresholdTurns: number,
    userMessage: string,
  ) {
    const { ai, stream, withUsage } = countingAI({ generate: inScopeResponse });
    const ctx = createTestContext({ ai });
    const chat = defineChat({
      name: 'test',
      access: {},
      streaming: false,
      instructions: ['Be helpful'],
      history: { includeLastTurns: 4, summarize: { strategy: 'rolling', thresholdTurns } },
    });
    const session = await seedSession(ctx, chat.name);
    await ctx.data.ChatSession?.update(session.id, { summaryText, summaryTurnCount: 4 });
    for (let i = 0; i < turnCount; i++) {
      await seedTurn(ctx, session, {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `message-${i}`,
        tokensIn: 1,
        tokensOut: 1,
        costUsd: 0,
      });
    }
    const events = await collectTurnEvents(ctx, chat, { sessionId: session.id, userMessage });
    expect(events.at(-1)?.type).toBe('turn.completed');
    expect(withUsage).not.toHaveBeenCalled();
    expect(stream).toHaveBeenCalledTimes(1);
    return stream.mock.calls[0]?.[0].input;
  }

  it('retains the existing summary in the system prompt between summarizations', async () => {
    const input = await followUp(
      'Earlier conversation summary about order #42',
      5,
      6,
      'follow up question',
    );
    expect(input?.systemPrompt).toContain('Earlier conversation summary about order #42');
  });

  it('includes unsummarized turns outside includeLastTurns so no context gap occurs', async () => {
    // Turns 0..3 are summarized. Turns 4 and 5 fall outside the four most recent messages.
    const input = await followUp('Summary of turns 0..3', 10, 10, 'what did I say in message-4?');
    expect(input?.systemPrompt).toContain('Summary of turns 0..3');
    expect(input?.history).toEqual(
      ['message-4', 'message-5', 'message-6', 'message-7', 'message-8', 'message-9'].map(
        (content) => expect.objectContaining({ content }),
      ),
    );
  });
});
