/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHAT_CSRF_COOKIE_NAME, CHAT_CSRF_HEADER_NAME } from '@plumbus/chat';
import { readChatStream } from '../client/event-stream.js';
import { confirmation, renderChat } from './chat-fixtures.js';

describe('readChatStream', () => {
  it('parses SSE frames', async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"type":"message.delta","text":"Hi"}\n\ndata: {"type":"turn.completed","turnId":"1","usage":{"tokensIn":0,"tokensOut":0},"cost":0}\n\n',
          ),
        );
        controller.close();
      },
    });
    const res = new Response(body);
    const events = [];
    for await (const evt of readChatStream(res)) {
      events.push(evt);
    }
    expect(events.length).toBe(2);
    expect(events[0]?.type).toBe('message.delta');
  });

  it('cancels the underlying ReadableStream reader on early consumer break', async () => {
    const cancelSpy = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"type":"message.delta","text":"one"}\n\ndata: {"type":"message.delta","text":"two"}\n\n',
          ),
        );
      },
      cancel: cancelSpy,
    });
    const res = new Response(body);
    for await (const evt of readChatStream(res)) {
      expect(evt.type).toBe('message.delta');
      break;
    }
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('aborts with an error and cancels reader when frame exceeds maxBufferChars', async () => {
    const cancelSpy = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${'x'.repeat(200)}`));
      },
      cancel: cancelSpy,
    });
    const res = new Response(body);
    await expect(async () => {
      for await (const _evt of readChatStream(res, { maxBufferChars: 64 })) {
        // should throw
      }
    }).rejects.toThrow(/maximum buffer size/);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it('allows a large network chunk containing multiple small complete frames', async () => {
    const eventsPayload = Array.from(
      { length: 10 },
      (_, i) => `data: ${JSON.stringify({ type: 'message.delta', text: `chunk-${i}` })}\n\n`,
    ).join('');
    // Combined chunk exceeds maxBufferChars, but each individual frame fits
    expect(eventsPayload.length).toBeGreaterThan(128);
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(eventsPayload));
        controller.close();
      },
    });
    const res = new Response(body);
    const received: string[] = [];
    for await (const evt of readChatStream(res, { maxBufferChars: 128 })) {
      if (evt.type === 'message.delta') received.push(evt.text);
    }
    expect(received).toHaveLength(10);
    expect(received[0]).toBe('chunk-0');
    expect(received[9]).toBe('chunk-9');
  });
});

function resolved(decision: 'confirm' | 'reject') {
  return Response.json({
    events: [
      {
        type: 'confirmation.resolved',
        actionId: 'a1',
        decision,
        pendingStatus: decision === 'confirm' ? 'confirmed' : 'rejected',
        executionStatus: decision === 'confirm' ? 'succeeded' : 'not_requested',
      },
    ],
  });
}

async function proposeAction(decision: 'confirm' | 'reject') {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(confirmation())
    .mockResolvedValueOnce(resolved(decision));
  vi.stubGlobal('fetch', fetchMock);
  const { chat } = renderChat();
  await act(async () => chat().send('trigger confirm'));
  expect(chat().status).toBe('awaiting_confirmation');
  return { chat, fetchMock };
}

describe('useChat', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('applies events from application/json turn responses', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        events: [
          { type: 'message.delta', text: 'Hello from JSON' },
          {
            type: 'turn.completed',
            turnId: 't1',
            usage: { tokensIn: 1, tokensOut: 2 },
            cost: 0,
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { chat } = renderChat();

    await act(async () => {
      await chat().send('hi');
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/chat/help/turn',
      expect.objectContaining({ credentials: 'include', method: 'POST' }),
    );
    const assistant = chat().messages.find((m) => m.role === 'assistant');
    expect(assistant?.content).toContain('Hello from JSON');
  });

  it('aborts in-flight fetch on cancel() and on component unmount', async () => {
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise(() => {
        /* stay pending */
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { chat, unmount } = renderChat();

    await act(async () => {
      void chat().send('first');
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);

    await act(async () => {
      chat().cancel();
    });
    expect(signals[0]?.aborted).toBe(true);

    await act(async () => {
      void chat().send('second');
    });
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);

    unmount();
    expect(signals[1]?.aborted).toBe(true);
  });

  it('posts to the override turnUrl when supplied', async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ events: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const { chat } = renderChat({ turnUrl: '/api/chat/help/turn' });

    await act(async () => {
      await chat().send('hi');
    });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/chat/help/turn',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('confirm POSTs {actionId,inputSchemaHash,decision:confirm} with credentials include', async () => {
    const { chat, fetchMock } = await proposeAction('confirm');
    await act(async () => chat().confirm('a1'));
    expect(chat().lastConfirmResult?.decision).toBe('confirm');
    expect(chat().status).toBe('idle');

    const confirmCall = fetchMock.mock.calls[1];
    expect(confirmCall?.[0]).toBe('/chat/help/confirm');
    expect(confirmCall?.[1]).toMatchObject({
      method: 'POST',
      credentials: 'include',
    });
    expect(JSON.parse(String(confirmCall?.[1]?.body))).toEqual({
      actionId: 'a1',
      inputSchemaHash: 'hash-1',
      decision: 'confirm',
    });
  });

  it('confirm sends the CSRF header when the cookie is present', async () => {
    vi.spyOn(document, 'cookie', 'get').mockReturnValue(
      `${CHAT_CSRF_COOKIE_NAME}=csrf-token-value`,
    );
    const { chat, fetchMock } = await proposeAction('confirm');
    await act(async () => chat().confirm());
    expect(chat().lastConfirmResult?.decision).toBe('confirm');
    expect(chat().status).toBe('idle');

    const confirmCall = fetchMock.mock.calls[1];
    expect(confirmCall?.[0]).toBe('/chat/help/confirm');
    expect(confirmCall?.[1]?.headers?.[CHAT_CSRF_HEADER_NAME]).toBe('csrf-token-value');
  });

  it('decline POSTs decision:reject', async () => {
    const { chat, fetchMock } = await proposeAction('reject');
    await act(async () => chat().decline());
    expect(chat().lastConfirmResult?.decision).toBe('reject');
    expect(chat().status).toBe('idle');

    const declineCall = fetchMock.mock.calls[1];
    expect(declineCall?.[0]).toBe('/chat/help/confirm');
    expect(JSON.parse(String(declineCall?.[1]?.body))).toEqual({
      decision: 'reject',
      actionId: 'a1',
      inputSchemaHash: 'hash-1',
    });
  });

  it('confirm with a pending missing inputSchemaHash does not POST and sets status error', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(confirmation({ inputSchemaHash: undefined }));
    vi.stubGlobal('fetch', fetchMock);
    const { chat } = renderChat();
    await act(async () => chat().send('x'));
    expect(chat().status).toBe('awaiting_confirmation');

    const callsBefore = fetchMock.mock.calls.length;
    await act(async () => {
      await chat().confirm();
    });
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
    expect(chat().status).toBe('error');
  });

  it('applies rapid SSE deltas in order and caps accumulated notices at 50', async () => {
    const frames: string[] = [];
    for (let i = 0; i < 60; i++) {
      frames.push(
        `data: ${JSON.stringify({ type: 'notice', code: `n.${i}`, message: `Notice ${i}` })}\n\n`,
      );
    }
    for (let i = 0; i < 20; i++) {
      frames.push(`data: ${JSON.stringify({ type: 'message.delta', text: String(i) })}\n\n`);
    }
    frames.push(
      `data: ${JSON.stringify({ type: 'turn.completed', turnId: 't-batch', usage: { tokensIn: 1, tokensOut: 20 }, cost: 0 })}\n\n`,
    );

    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frames.join('')));
        controller.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body)));

    const { chat, renderCount } = renderChat({ sessionId: 'sess-batch' });
    const rendersBeforeSend = renderCount();
    await act(async () => {
      await chat().send('go');
    });

    // React coalesces updates inside act. This bounds renders in this test only.
    expect(renderCount() - rendersBeforeSend).toBeLessThan(10);
    expect(chat().messages.at(-1)?.content).toBe('012345678910111213141516171819');
    expect(chat().notices).toHaveLength(50);
    expect(chat().notices[0]?.code).toBe('n.10');
    expect(chat().notices.at(-1)?.code).toBe('n.59');
  });
});
