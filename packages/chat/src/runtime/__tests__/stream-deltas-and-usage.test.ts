import { definePrompt } from '@plumbus/core';
import type { AIStreamEvent, ExecutionContext } from '@plumbus/core';
import { createTestContext } from '@plumbus/core/testing';
import { z } from '@plumbus/core/zod';
import { describe, expect, it } from 'vitest';
import { defineChat } from '../../define/defineChat.js';
import { createInMemoryChatSessionStore } from '../../session/in-memory-session-store.js';
import type { ChatEvent } from '../../types/event.js';
import { createStructuredTextStreamer, parsePartialJson } from '../partial-json-stream.js';
import { runChatTurn } from '../run-turn.js';

function makeStreamCtx(
  chunks: AIStreamEvent[],
  fallbackData?: Record<string, unknown>,
): ExecutionContext {
  const ctx = createTestContext();
  ctx.ai = {
    ...ctx.ai,
    async *streamGenerate(): AsyncIterable<AIStreamEvent> {
      for (const chunk of chunks) {
        yield chunk;
      }
    },
    generateWithUsage: (async () => ({
      data: fallbackData ?? { inScope: true, answer: 'fallback', refusalReason: null },
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
      },
      model: 'mock',
      provider: 'mock',
      cost: 0.001,
    })) as ExecutionContext['ai']['generateWithUsage'],
  };
  return ctx;
}

describe('parsePartialJson', () => {
  it('parses incomplete strings, trailing escapes, partial unicode escapes, and open containers', () => {
    expect(parsePartialJson('{"inScope":true,"answer":"Hello ')).toEqual({
      inScope: true,
      answer: 'Hello ',
    });
    // Trailing single backslash inside string
    expect(parsePartialJson('{"answer":"line1\\')).toEqual({ answer: 'line1' });
    // Trailing escaped backslash (even count) inside string
    expect(parsePartialJson('{"answer":"path\\\\')).toEqual({ answer: 'path\\' });
    // Partial \uXXXX escape
    expect(parsePartialJson('{"answer":"hi\\u05')).toEqual({ answer: 'hi' });
    // Incomplete object key and dangling colon
    expect(parsePartialJson('{"inScope":true,"ans')).toEqual({ inScope: true });
    expect(parsePartialJson('{"inScope":true,"answer":')).toEqual({ inScope: true });
    // Partial literal value
    expect(parsePartialJson('{"a":1,"b":tr')).toEqual({ a: 1 });
    expect(parsePartialJson('{"a":1,"b":12.')).toEqual({ a: 1 });
    // Nested array of structured blocks
    expect(
      parsePartialJson('{"meta":{"safe":true},"parts":[{"text":"First "},{"text":"Sec'),
    ).toEqual({
      meta: { safe: true },
      parts: [{ text: 'First ' }, { text: 'Sec' }],
    });
  });

  it('returns undefined for empty input', () => {
    expect(parsePartialJson('')).toBeUndefined();
    expect(parsePartialJson('   ')).toBeUndefined();
  });
});

describe('chat streamDeltas and extended ChatUsage', () => {
  it('streams incremental message.delta chunks for standard answer schema without duplicating text on done', async () => {
    const store = createInMemoryChatSessionStore();
    const chat = defineChat({
      name: 'help-stream',
      access: { public: true },
      streaming: true,
      streamDeltas: true,
      persistence: { messageContent: 'client', saveToDb: false },
    });

    const fullJson = JSON.stringify({
      inScope: true,
      answer: 'First part, second part.',
      refusalReason: null,
      citedSources: [],
      requestedAction: null,
    });
    const ctx = makeStreamCtx([
      { type: 'delta', text: fullJson.slice(0, 32) },
      { type: 'delta', text: fullJson.slice(32, 46) },
      { type: 'delta', text: fullJson.slice(46) },
      {
        type: 'done',
        data: JSON.parse(fullJson) as Record<string, unknown>,
        usage: {
          inputTokens: 1200,
          outputTokens: 80,
          totalTokens: 1280,
          cachedInputTokens: 900,
          cacheWriteTokens: 100,
          reasoningTokens: 30,
        },
        model: 'gpt-6-luna',
        provider: 'openai',
        cost: 0.004,
      },
    ]);

    const events: ChatEvent[] = [];
    for await (const evt of runChatTurn(
      ctx,
      {
        chatDefinition: chat,
        sessionId: 'sess-1',
        userMessage: 'Help me',
        audience: 'member',
        locale: 'en',
      },
      { sessionStore: store },
    )) {
      events.push(evt);
    }

    const deltas = events.filter((e) => e.type === 'message.delta').map((e) => e.text);
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.join('')).toBe('First part, second part.');
    expect(events.some((e) => e.type === 'message.replaced')).toBe(false);

    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.usage).toEqual({
      tokensIn: 1200,
      tokensOut: 80,
      cachedInputTokens: 900,
      cacheWriteTokens: 100,
      reasoningTokens: 30,
    });
  });

  it('gates incremental deltas on custom structured prompt until gate returns true and reconciles on validateReply replace', async () => {
    const store = createInMemoryChatSessionStore();
    const customPrompt = definePrompt({
      name: 'structuredPartsChat',
      input: z.object({ userMessage: z.string() }),
      output: z.object({
        classification: z.object({ safe: z.boolean() }),
        parts: z.array(z.object({ text: z.string() })),
      }),
    });

    const extractParts = (out: unknown): string => {
      if (!out || typeof out !== 'object') return '';
      const parts = (out as { parts?: Array<{ text?: string }> }).parts;
      if (!Array.isArray(parts)) return '';
      return parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n');
    };

    const chat = defineChat({
      name: 'gated-parts',
      access: { public: true },
      prompt: customPrompt,
      answerOf: extractParts,
      streamDeltas: {
        gate: (partial) =>
          Boolean(
            (partial as { classification?: { safe?: boolean } })?.classification?.safe === true,
          ),
      },
      persistence: { messageContent: 'client', saveToDb: false },
    });

    const rawChunks = [
      '{"classification":{"sa',
      'fe":true},"parts":[{"text":"Alpha "}',
      ',{"text":"Beta"}]}',
    ];
    const parsedFinal = JSON.parse(rawChunks.join('')) as Record<string, unknown>;
    const ctx = makeStreamCtx([
      ...rawChunks.map((text): AIStreamEvent => ({ type: 'delta', text })),
      {
        type: 'done',
        data: parsedFinal,
        usage: { inputTokens: 200, outputTokens: 20, totalTokens: 220 },
        model: 'mock',
        provider: 'mock',
        cost: 0.001,
      },
    ]);

    const events: ChatEvent[] = [];
    for await (const evt of runChatTurn(
      ctx,
      {
        chatDefinition: chat,
        sessionId: 'sess-2',
        userMessage: 'Go',
        audience: 'member',
        locale: 'en',
      },
      {
        sessionStore: store,
        validateReply: async () => ({
          decision: 'replace',
          text: 'Policy replacement',
          code: 'app.replaced',
        }),
      },
    )) {
      events.push(evt);
    }

    const deltas = events.filter((e) => e.type === 'message.delta').map((e) => e.text);
    expect(deltas).toEqual(['Alpha ', '\nBeta']);
    const replaced = events.find((e) => e.type === 'message.replaced');
    expect(replaced).toEqual({
      type: 'message.replaced',
      text: 'Policy replacement',
      code: 'app.replaced',
    });

    // Optional usage fields stay absent when provider did not report them.
    const completed = events.find((e) => e.type === 'turn.completed');
    expect(completed?.usage).toEqual({ tokensIn: 200, tokensOut: 20 });
  });

  it('withdraws streamed deltas when per-turn token budget is exceeded', async () => {
    const store = createInMemoryChatSessionStore();
    const chat = defineChat({
      name: 'budget-stream',
      access: { public: true },
      streamDeltas: true,
      budget: { perTurn: { tokens: 100 } },
      persistence: { messageContent: 'client', saveToDb: false },
    });

    const fullJson = JSON.stringify({
      inScope: true,
      answer: 'Partial streamed answer.',
      refusalReason: null,
      citedSources: [],
      requestedAction: null,
    });
    const ctx = makeStreamCtx([
      { type: 'delta', text: fullJson.slice(0, 40) },
      { type: 'delta', text: fullJson.slice(40) },
      {
        type: 'done',
        data: JSON.parse(fullJson) as Record<string, unknown>,
        usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 },
        model: 'mock',
        provider: 'mock',
        cost: 0.001,
      },
    ]);

    const events: ChatEvent[] = [];
    for await (const evt of runChatTurn(
      ctx,
      {
        chatDefinition: chat,
        sessionId: 'sess-3',
        userMessage: 'Hi',
        audience: 'member',
        locale: 'en',
      },
      { sessionStore: store },
    )) {
      events.push(evt);
    }

    expect(events.some((e) => e.type === 'message.delta')).toBe(true);
    expect(events).toContainEqual({
      type: 'message.replaced',
      text: '',
      code: 'chat.budget_exceeded',
    });
    expect(events.some((e) => e.type === 'turn.failed' && e.code === 'chat.budget_exceeded')).toBe(
      true,
    );
  });

  it('streams escapes, unicode escapes, nested answer keys, and post-answer gates cleanly across chunk boundaries', () => {
    const streamer = createStructuredTextStreamer({ streamDeltas: true });
    expect(streamer).not.toBeNull();
    if (!streamer) throw new Error('expected streamer');
    // Nested "answer" inside meta must be ignored; escapes split across chunks must decode intact.
    const raw =
      '{"meta":{"answer":"ignore-me"},"answer":"Line1\\nQuote:\\"ok\\" Path:\\\\a\\u05D0\\u05D1","tail":"x"}';
    let assembled = '';
    for (let i = 0; i < raw.length; i += 2) {
      assembled += streamer.push(raw.slice(i, i + 2));
    }
    expect(assembled).toBe('Line1\nQuote:"ok" Path:\\aאב');
    expect(streamer.emitted()).toBe('Line1\nQuote:"ok" Path:\\aאב');

    // Gate that only becomes true AFTER top-level "answer" has already closed.
    const gated = createStructuredTextStreamer({
      streamDeltas: {
        gate: (p) => (p as { safe?: boolean }).safe === true,
      },
    });
    if (!gated) throw new Error('expected gated streamer');
    expect(gated.push('{"answer":"Buffered answer","safe":')).toBe('');
    expect(gated.push('true}')).toBe('Buffered answer');
    expect(gated.push('')).toBe('');

    // Null answer must not emit anything.
    const nullStreamer = createStructuredTextStreamer({ streamDeltas: true });
    if (!nullStreamer) throw new Error('expected nullStreamer');
    expect(nullStreamer.push('{"answer":null,"refusalReason":"nope"}')).toBe('');
  });
});
