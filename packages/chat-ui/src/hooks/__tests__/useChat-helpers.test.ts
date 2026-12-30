import type { ChatEvent } from '@plumbus/chat';
import { describe, expect, it } from 'vitest';
import {
  applyChatEvent,
  applyChatEvents,
  applyChatEventsToStreamState,
  buildTurnRequestBody,
  commitStreamingMessage,
  initialChatStreamState,
  initialChatUiState,
  MAX_CHAT_NOTICES,
  pushUserMessage,
  pushUserMessageToStreamState,
  type ChatStreamState,
  type ChatUiMessage,
} from '../useChat-helpers.js';

describe('pushUserMessage', () => {
  it('appends a user message and sets status streaming', () => {
    const next = pushUserMessage(initialChatUiState, 'hello');
    expect(next.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(next.status).toBe('streaming');
  });
});

describe('applyChatEvent — message.delta', () => {
  it('starts a new assistant message when no assistant message exists yet', () => {
    const state = pushUserMessage(initialChatUiState, 'hi');
    const next = applyChatEvent(state, { type: 'message.delta', text: 'Hello!' });
    expect(next.messages).toHaveLength(2);
    expect(next.messages[1]).toEqual({ role: 'assistant', content: 'Hello!' });
  });

  it('appends to the in-progress assistant message instead of pushing a new one', () => {
    let s = pushUserMessage(initialChatUiState, 'hi');
    s = applyChatEvent(s, { type: 'message.delta', text: 'Hel' });
    s = applyChatEvent(s, { type: 'message.delta', text: 'lo!' });
    expect(s.messages).toHaveLength(2);
    expect(s.messages[1]?.content).toBe('Hello!');
  });
});

describe('applyChatEvent — source.added', () => {
  it('attaches the source id to the in-progress assistant message', () => {
    let s = pushUserMessage(initialChatUiState, 'hi');
    s = applyChatEvent(s, { type: 'message.delta', text: 'See it.' });
    s = applyChatEvent(s, {
      type: 'source.added',
      source: { id: 'src_a', origin: 'static', label: 'paths' },
    });
    expect(s.messages[1]?.sources).toEqual(['src_a']);
  });

  it('dedupes when the same source id arrives twice', () => {
    let s = pushUserMessage(initialChatUiState, 'hi');
    s = applyChatEvent(s, { type: 'message.delta', text: 'x' });
    s = applyChatEvent(s, {
      type: 'source.added',
      source: { id: 'src_a', origin: 'static' },
    });
    s = applyChatEvent(s, {
      type: 'source.added',
      source: { id: 'src_a', origin: 'static' },
    });
    expect(s.messages[1]?.sources).toEqual(['src_a']);
  });

  it('ignores source.added before any assistant message exists (no-op)', () => {
    const s = applyChatEvent(initialChatUiState, {
      type: 'source.added',
      source: { id: 'src_a', origin: 'static' },
    });
    expect(s.messages).toEqual([]);
  });
});

describe('applyChatEvent — notices and status', () => {
  it('records notices', () => {
    const s = applyChatEvent(initialChatUiState, {
      type: 'notice',
      code: 'chat.out_of_scope',
      message: 'off-topic',
    });
    expect(s.notices).toHaveLength(1);
    expect(s.notices[0]?.code).toBe('chat.out_of_scope');
  });

  it('flips status to cooldown only on chat.cooldown_active', () => {
    const s = applyChatEvent(initialChatUiState, {
      type: 'notice',
      code: 'chat.cooldown_active',
      message: 'wait',
      retryAfterSeconds: 30,
    });
    expect(s.status).toBe('cooldown');
    expect(s.notices[0]?.retryAfterSeconds).toBe(30);
  });

  it('does NOT flip status to cooldown for other notice codes', () => {
    const s = applyChatEvent(initialChatUiState, {
      type: 'notice',
      code: 'chat.provenance_missing',
      message: 'no cites',
    });
    expect(s.status).toBe('idle');
  });
});

describe('applyChatEvent — confirmation_required', () => {
  it('sets pendingConfirmation and flips status', () => {
    const s = applyChatEvent(initialChatUiState, {
      type: 'confirmation_required',
      actionId: 'a1',
      capabilityName: 'createTicket',
      confirmationMessage: 'Create a ticket?',
      expiresAt: '2099-01-01T00:00:00Z',
    });
    expect(s.status).toBe('awaiting_confirmation');
    expect(s.pendingConfirmation?.actionId).toBe('a1');
    expect(s.pendingConfirmation?.capabilityName).toBe('createTicket');
  });

  it('surfaces schemaHash so apps can call chatConfirmAction', () => {
    const s = applyChatEvent(initialChatUiState, {
      type: 'confirmation_required',
      actionId: 'a1',
      capabilityName: 'createTicket',
      confirmationMessage: 'Create a ticket?',
      expiresAt: '2099-01-01T00:00:00Z',
      schemaHash: 'sha256:abc',
    });
    expect(s.pendingConfirmation?.schemaHash).toBe('sha256:abc');
  });

  it('confirmation_required carries inputSchemaHash and projection', () => {
    const s = applyChatEvent(initialChatUiState, {
      type: 'confirmation_required',
      actionId: 'a1',
      capabilityName: 'createTicket',
      confirmationMessage: 'Create a ticket?',
      expiresAt: '2099-01-01T00:00:00Z',
      inputSchemaHash: 'sha256:def',
      projection: { orderId: 'o-1' },
    });
    expect(s.pendingConfirmation?.inputSchemaHash).toBe('sha256:def');
    expect(s.pendingConfirmation?.projection).toEqual({ orderId: 'o-1' });
  });
});

describe('applyChatEvent — tool and confirmation.resolved', () => {
  it('tool.completed and tool.failed become notices, never messages', () => {
    let s = pushUserMessage(initialChatUiState, 'hi');
    s = applyChatEvent(s, { type: 'message.delta', text: 'answer' });
    const beforeCount = s.messages.length;
    s = applyChatEvent(s, {
      type: 'tool.completed',
      toolCallId: 'tc-1',
      name: 'search',
      kind: 'capability',
    });
    s = applyChatEvent(s, {
      type: 'tool.failed',
      toolCallId: 'tc-2',
      name: 'ship',
      kind: 'capability',
      code: 'chat.tool_failed',
      message: 'failed',
    });
    expect(s.messages).toHaveLength(beforeCount);
    expect(s.notices.length).toBeGreaterThanOrEqual(2);
  });

  it('confirmation.resolved clears pending and records lastConfirmResult', () => {
    let s = applyChatEvent(initialChatUiState, {
      type: 'confirmation_required',
      actionId: 'a1',
      capabilityName: 'cap',
      confirmationMessage: 'go?',
      expiresAt: '2099-01-01T00:00:00Z',
    });
    expect(s.status).toBe('awaiting_confirmation');
    s = applyChatEvent(s, {
      type: 'confirmation.resolved',
      actionId: 'a1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    expect(s.pendingConfirmation).toBeNull();
    expect(s.status).toBe('idle');
    expect(s.lastConfirmResult).toEqual({
      actionId: 'a1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
  });

  it('confirmation.resolved resets status to idle even when status was streaming (decline round-trip)', () => {
    let s = applyChatEvent(initialChatUiState, {
      type: 'confirmation_required',
      actionId: 'a1',
      capabilityName: 'cap',
      confirmationMessage: 'go?',
      expiresAt: '2099-01-01T00:00:00Z',
      inputSchemaHash: 'v2:abc',
    });
    s = { ...s, status: 'streaming' };
    s = applyChatEvent(s, {
      type: 'confirmation.resolved',
      actionId: 'a1',
      decision: 'reject',
      pendingStatus: 'rejected',
      executionStatus: 'not_requested',
    });
    expect(s.status).toBe('idle');
    expect(s.pendingConfirmation).toBeNull();
  });

  it('confirmation.resolved for an older actionId keeps a newer pendingConfirmation and status intact', () => {
    const resolveA1: ChatEvent = {
      type: 'confirmation.resolved',
      actionId: 'a1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    };
    const requireA2: ChatEvent = {
      type: 'confirmation_required',
      actionId: 'a2',
      capabilityName: 'cap2',
      confirmationMessage: 'Approve A2?',
      expiresAt: '2099-01-01T00:00:00Z',
      inputSchemaHash: 'hash-a2',
    };

    const uiWithA2 = applyChatEvent(initialChatUiState, requireA2);
    const uiAfterA1 = applyChatEvent(uiWithA2, resolveA1);
    expect(uiAfterA1.pendingConfirmation?.actionId).toBe('a2');
    expect(uiAfterA1.status).toBe('awaiting_confirmation');
    expect(uiAfterA1.lastConfirmResult?.actionId).toBe('a1');

    const batchedAfterA1 = applyChatEvents(uiWithA2, [resolveA1]);
    expect(batchedAfterA1).toEqual(uiAfterA1);

    const streamWithA2 = applyChatEventsToStreamState(initialChatStreamState, [
      { type: 'message.delta', text: 'Need approval for A2' },
      requireA2,
    ]);
    const streamAfterA1 = applyChatEventsToStreamState(streamWithA2, [resolveA1]);
    expect(streamAfterA1.pendingConfirmation?.actionId).toBe('a2');
    expect(streamAfterA1.status).toBe('awaiting_confirmation');
    expect(streamAfterA1.streamingMessage).toEqual({
      role: 'assistant',
      content: 'Need approval for A2',
    });
    expect(streamAfterA1.lastConfirmResult?.actionId).toBe('a1');
  });

  it('confirmation.resolved transitions status from streaming to idle when pendingConfirmation is null', () => {
    const resolveA1: ChatEvent = {
      type: 'confirmation.resolved',
      actionId: 'a1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    };

    const uiStreaming = { ...initialChatUiState, status: 'streaming' as const };
    const uiNext = applyChatEvent(uiStreaming, resolveA1);
    expect(uiNext.status).toBe('idle');
    expect(uiNext.pendingConfirmation).toBeNull();
    expect(uiNext.lastConfirmResult?.actionId).toBe('a1');

    const batchedNext = applyChatEvents(uiStreaming, [resolveA1]);
    expect(batchedNext).toEqual(uiNext);

    const streamStreaming: ChatStreamState = {
      ...initialChatStreamState,
      streamingMessage: { role: 'assistant', content: 'Confirmed.' },
      status: 'streaming',
    };
    const streamNext = applyChatEventsToStreamState(streamStreaming, [resolveA1]);
    expect(streamNext.status).toBe('idle');
    expect(streamNext.pendingConfirmation).toBeNull();
    expect(streamNext.streamingMessage).toBeNull();
    expect(streamNext.committedMessages).toEqual([{ role: 'assistant', content: 'Confirmed.' }]);
    expect(streamNext.lastConfirmResult?.actionId).toBe('a1');
  });
});

describe('applyChatEvent — terminal events', () => {
  it('turn.completed flips status back to idle', () => {
    const s = applyChatEvent(
      { ...initialChatUiState, status: 'streaming' },
      { type: 'turn.completed', turnId: 't1', usage: { tokensIn: 0, tokensOut: 0 }, cost: 0 },
    );
    expect(s.status).toBe('idle');
  });

  it('turn.completed tags refusal metadata on the last assistant message', () => {
    let s = pushUserMessage(initialChatUiState, 'hi');
    s = applyChatEvent(s, { type: 'message.delta', text: 'nope' });
    s = applyChatEvent(s, {
      type: 'turn.completed',
      turnId: 't1',
      usage: { tokensIn: 0, tokensOut: 0 },
      cost: 0,
      inScope: false,
      refusalReason: 'off_topic',
    });
    expect(s.messages[1]).toMatchObject({
      role: 'assistant',
      inScope: false,
      refusalReason: 'off_topic',
    });
  });

  it('turn.failed flips status to error', () => {
    const s = applyChatEvent(
      { ...initialChatUiState, status: 'streaming' },
      { type: 'turn.failed', code: 'chat.turn_error', message: 'boom' },
    );
    expect(s.status).toBe('error');
  });
});

describe('buildTurnRequestBody', () => {
  it('server-persistence: omits clientHistory entirely', () => {
    const body = buildTurnRequestBody({
      sessionId: 's1',
      userMessage: 'hi',
      audience: 'user',
      locale: 'en',
      persistence: 'server',
      currentMessages: [
        { role: 'user', content: 'earlier' },
        { role: 'assistant', content: 'older' },
      ],
    });
    expect(body.clientHistory).toBeUndefined();
    expect(body.sessionId).toBe('s1');
    expect(body.userMessage).toBe('hi');
  });

  it('client-persistence: sends local history plus the new user message, capped at 20', () => {
    const longHistory = Array.from({ length: 30 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `m${i}`,
    }));
    const body = buildTurnRequestBody({
      sessionId: 's1',
      userMessage: 'new',
      audience: 'user',
      locale: 'en',
      persistence: 'client',
      currentMessages: longHistory,
    });
    expect(body.clientHistory).toBeDefined();
    expect(body.clientHistory).toHaveLength(20);
    // Last entry should always be the new user message.
    expect(body.clientHistory?.[19]).toEqual({ role: 'user', content: 'new' });
  });

  it('client-persistence with short history: includes everything plus the new message', () => {
    const body = buildTurnRequestBody({
      sessionId: 's1',
      userMessage: 'new',
      audience: 'user',
      locale: 'en',
      persistence: 'client',
      currentMessages: [{ role: 'assistant', content: 'one' }],
    });
    expect(body.clientHistory).toEqual([
      { role: 'assistant', content: 'one' },
      { role: 'user', content: 'new' },
    ]);
  });

  it('persistence undefined defaults to server-style (no clientHistory)', () => {
    const body = buildTurnRequestBody({
      sessionId: 's1',
      userMessage: 'hi',
      audience: 'user',
      locale: 'en',
      currentMessages: [],
    });
    expect(body.clientHistory).toBeUndefined();
  });

  it('client-persistence slices before mapping and never reads older messages beyond the 19-message window', () => {
    const total = 500;
    const raw: ChatUiMessage[] = Array.from({ length: total }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `msg-${i}`,
      ...(i === total - 1 ? { refusalReason: 'off_topic' as const } : {}),
    }));

    let accessedOld = false;
    const guarded = new Proxy(raw, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          const idx = Number(prop);
          if (idx < total - 19) {
            accessedOld = true;
          }
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const body = buildTurnRequestBody({
      sessionId: 's1',
      userMessage: 'latest',
      audience: 'user',
      locale: 'en',
      persistence: 'client',
      currentMessages: guarded,
    });

    expect(accessedOld).toBe(false);
    expect(body.clientHistory).toHaveLength(20);
    expect(body.clientHistory?.[0]).toEqual({ role: 'assistant', content: 'msg-481' });
    expect(body.clientHistory?.[18]).toEqual({
      role: 'assistant',
      content: 'msg-499',
      refusalReason: 'off_topic',
    });
    expect(body.clientHistory?.[19]).toEqual({ role: 'user', content: 'latest' });
  });
});

describe('applyChatEvents', () => {
  it('returns the exact same state reference for empty or no-op batches', () => {
    const base = pushUserMessage(initialChatUiState, 'hi');
    expect(applyChatEvents(base, [])).toBe(base);
    expect(
      applyChatEvents(base, [
        { type: 'tool.started', toolCallId: 'tc-1', name: 'search', kind: 'capability' },
        { type: 'source.added', source: { id: 's1', origin: 'static' } },
      ]),
    ).toBe(base);
  });

  it('coalesces 500 message.delta events and matches sequential applyChatEvent identically', () => {
    const base = pushUserMessage(initialChatUiState, 'question');
    const events: ChatEvent[] = [
      { type: 'turn.started', turnId: 't1', ordinal: 1 },
      ...Array.from({ length: 500 }, (_, i) => ({
        type: 'message.delta' as const,
        text: `tok${i} `,
      })),
      { type: 'source.added', source: { id: 'src-1', origin: 'static' } },
      { type: 'source.added', source: { id: 'src-1', origin: 'static' } },
      { type: 'source.added', source: { id: 'src-2', origin: 'rag' } },
      { type: 'message.delta', text: 'tail' },
      { type: 'notice', code: 'chat.info', message: 'FYI' },
      { type: 'tool.completed', toolCallId: 'tc-1', name: 'lookup', kind: 'capability' },
      {
        type: 'tool.failed',
        toolCallId: 'tc-2',
        name: 'ship',
        kind: 'capability',
        code: 'chat.tool_failed',
        message: 'err',
      },
      {
        type: 'turn.completed',
        turnId: 't1',
        usage: { tokensIn: 10, tokensOut: 501 },
        cost: 0.02,
        inScope: true,
        refusalReason: null,
      },
    ];

    let sequential = base;
    for (const evt of events) {
      sequential = applyChatEvent(sequential, evt);
    }

    const batched = applyChatEvents(base, events);
    expect(batched).toEqual(sequential);
  });

  it('preserves empty-string delta creating an assistant message identically to applyChatEvent', () => {
    const base = pushUserMessage(initialChatUiState, 'hi');
    const delta: ChatEvent = { type: 'message.delta', text: '' };
    expect(applyChatEvents(base, [delta])).toEqual(applyChatEvent(base, delta));
  });

  it('caps notices at MAX_CHAT_NOTICES when a single batch exceeds the limit', () => {
    const events: ChatEvent[] = Array.from({ length: 75 }, (_, i) => ({
      type: 'notice',
      code: `n.${i}`,
      message: `Notice ${i}`,
    }));
    const batched = applyChatEvents(initialChatUiState, events);
    expect(batched.notices).toHaveLength(MAX_CHAT_NOTICES);
    expect(batched.notices[0]?.code).toBe('n.25');
    expect(batched.notices.at(-1)?.code).toBe('n.74');
  });
});

describe('applyChatEventsToStreamState (isolated streaming tail)', () => {
  function flattenStream(s: ChatStreamState): ChatUiMessage[] {
    return s.streamingMessage ? [...s.committedMessages, s.streamingMessage] : s.committedMessages;
  }

  it('keeps committedMessages referentially stable across streaming deltas and source updates', () => {
    let s = pushUserMessageToStreamState(initialChatStreamState, 'hello');
    const committedRef = s.committedMessages;

    s = applyChatEventsToStreamState(s, [
      { type: 'message.delta', text: 'Part 1 ' },
      { type: 'message.delta', text: 'Part 2 ' },
    ]);
    expect(s.committedMessages).toBe(committedRef);
    expect(s.streamingMessage).toEqual({ role: 'assistant', content: 'Part 1 Part 2 ' });

    s = applyChatEventsToStreamState(s, [
      { type: 'source.added', source: { id: 'doc-1', origin: 'rag' } },
      { type: 'source.added', source: { id: 'doc-1', origin: 'rag' } },
      { type: 'message.delta', text: 'Part 3' },
    ]);
    expect(s.committedMessages).toBe(committedRef);
    expect(s.streamingMessage).toEqual({
      role: 'assistant',
      content: 'Part 1 Part 2 Part 3',
      sources: ['doc-1'],
    });

    s = applyChatEventsToStreamState(s, [
      {
        type: 'turn.completed',
        turnId: 't1',
        usage: { tokensIn: 5, tokensOut: 10 },
        cost: 0,
        inScope: true,
        refusalReason: null,
      },
    ]);
    expect(s.streamingMessage).toBeNull();
    expect(s.status).toBe('idle');
    expect(s.committedMessages).toHaveLength(2);
    expect(s.committedMessages[1]).toEqual({
      role: 'assistant',
      content: 'Part 1 Part 2 Part 3',
      sources: ['doc-1'],
      inScope: true,
      refusalReason: null,
    });
  });

  it('matches applyChatEvents across multi-turn, confirmation, and failure flows', () => {
    let ui = initialChatUiState;
    let stream = initialChatStreamState;

    const stepUser = (text: string) => {
      ui = pushUserMessage(ui, text);
      stream = pushUserMessageToStreamState(stream, text);
      expect(flattenStream(stream)).toEqual(ui.messages);
      expect(stream.status).toBe(ui.status);
    };

    const stepEvents = (events: ChatEvent[]) => {
      ui = applyChatEvents(ui, events);
      stream = applyChatEventsToStreamState(stream, events);
      expect(flattenStream(stream)).toEqual(ui.messages);
      expect(stream.status).toBe(ui.status);
      expect(stream.notices).toEqual(ui.notices);
      expect(stream.pendingConfirmation).toEqual(ui.pendingConfirmation);
      expect(stream.lastConfirmResult).toEqual(ui.lastConfirmResult);
    };

    stepUser('turn 1');
    stepEvents([{ type: 'message.delta', text: 'Shall I proceed?' }]);
    stepEvents([
      {
        type: 'confirmation_required',
        actionId: 'act-1',
        capabilityName: 'doThing',
        confirmationMessage: 'Proceed?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'h1',
      },
    ]);
    stepEvents([
      {
        type: 'confirmation.resolved',
        actionId: 'act-1',
        decision: 'confirm',
        pendingStatus: 'confirmed',
        executionStatus: 'succeeded',
      },
      { type: 'message.delta', text: ' Done!' },
      { type: 'turn.completed', turnId: 't1', usage: { tokensIn: 1, tokensOut: 2 }, cost: 0 },
    ]);

    stepUser('turn 2');
    stepEvents([{ type: 'message.delta', text: 'Partial before failure' }]);
    stepEvents([{ type: 'turn.failed', code: 'chat.err', message: 'boom' }]);
    expect(stream.streamingMessage).toBeNull();

    // commitStreamingMessage preserves partial text on manual cancel
    stepUser('turn 3');
    stepEvents([{ type: 'message.delta', text: 'Partial before cancel' }]);
    stream = commitStreamingMessage(stream, 'idle');
    expect(stream.streamingMessage).toBeNull();
    expect(stream.status).toBe('idle');
    expect(stream.committedMessages.at(-1)).toEqual({
      role: 'assistant',
      content: 'Partial before cancel',
    });
  });
});

describe('applyChatEvent — message.replaced', () => {
  it('replaces the streamed assistant bubble with the replacement text and records the code', () => {
    let s = pushUserMessage(initialChatUiState, 'hi');
    s = applyChatEvent(s, { type: 'message.delta', text: 'unchecked draft' });
    s = applyChatEvent(s, { type: 'message.replaced', text: 'Fallback line', code: 'app.blocked' });
    expect(s.messages).toHaveLength(2);
    expect(s.messages[1]).toEqual({
      role: 'assistant',
      content: 'Fallback line',
      replacedCode: 'app.blocked',
    });
  });

  it('pushes an assistant message when nothing was streamed yet', () => {
    const s = applyChatEvent(pushUserMessage(initialChatUiState, 'hi'), {
      type: 'message.replaced',
      text: 'Fallback line',
      code: 'app.blocked',
    });
    expect(s.messages[1]?.content).toBe('Fallback line');
  });
});

describe('applyChatEvent — turn.completed client actions', () => {
  it('attaches clientActions to the assistant message', () => {
    let s = pushUserMessage(initialChatUiState, 'hi');
    s = applyChatEvent(s, { type: 'message.delta', text: 'Open it.' });
    s = applyChatEvent(s, {
      type: 'turn.completed',
      turnId: 't1',
      usage: { tokensIn: 1, tokensOut: 1 },
      cost: 0,
      inScope: true,
      refusalReason: null,
      clientActions: [{ kind: 'open', target: 'lesson-2' }],
    });
    expect(s.messages[1]?.clientActions).toEqual([{ kind: 'open', target: 'lesson-2' }]);
  });

  it('leaves messages without clientActions unchanged in shape', () => {
    let s = pushUserMessage(initialChatUiState, 'hi');
    s = applyChatEvent(s, { type: 'message.delta', text: 'ok' });
    s = applyChatEvent(s, {
      type: 'turn.completed',
      turnId: 't1',
      usage: { tokensIn: 1, tokensOut: 1 },
      cost: 0,
      inScope: true,
      refusalReason: null,
    });
    expect(s.messages[1]).not.toHaveProperty('clientActions');
  });
});

describe('batch reducers — replaced replies and client actions', () => {
  const flows: Record<string, ChatEvent[]> = {
    'a draft replaced after streaming': [
      { type: 'turn.started', turnId: 't1', ordinal: 0 },
      { type: 'message.delta', text: 'unchecked ' },
      { type: 'message.delta', text: 'draft' },
      { type: 'message.replaced', text: 'Fallback', code: 'app.blocked' },
      { type: 'message.delta', text: ' line' },
      {
        type: 'turn.completed',
        turnId: 't1',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
        inScope: true,
        refusalReason: null,
        clientActions: [{ kind: 'open', target: 'lesson-2' }],
      },
    ],
    'a replacement before any text': [
      { type: 'message.replaced', text: 'Fallback', code: 'app.blocked' },
      {
        type: 'turn.completed',
        turnId: 't1',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      },
    ],
    'a withdrawn draft and a failed turn': [
      { type: 'message.delta', text: 'unchecked draft' },
      { type: 'message.replaced', text: '', code: 'chat.reply_validation_failed' },
      { type: 'turn.failed', code: 'chat.reply_validation_failed', message: 'x' },
    ],
  };

  for (const [name, events] of Object.entries(flows)) {
    it(`folds ${name} like applyChatEvent, wherever the batch is split`, () => {
      const expected = events.reduce(applyChatEvent, pushUserMessage(initialChatUiState, 'hi'));
      for (let split = 0; split <= events.length; split++) {
        const batches = [events.slice(0, split), events.slice(split)];
        const ui = batches.reduce(applyChatEvents, pushUserMessage(initialChatUiState, 'hi'));
        expect(ui).toEqual(expected);
        const stream = batches.reduce(
          (state, batch) => applyChatEventsToStreamState(state, batch),
          pushUserMessageToStreamState(initialChatStreamState, 'hi'),
        );
        expect(stream.streamingMessage).toBeNull();
        expect(stream.committedMessages).toEqual(expected.messages);
        expect(stream.status).toBe(expected.status);
      }
    });
  }
});
