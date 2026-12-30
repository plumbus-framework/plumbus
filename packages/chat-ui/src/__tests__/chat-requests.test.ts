import { defineChat } from '@plumbus/chat';
import { CHAT_CSRF_COOKIE_NAME } from '@plumbus/chat/protocol';
import { mockChatRuntime } from '@plumbus/chat/testing';
import { mockAI } from '@plumbus/core/testing';
import { act, createElement, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, assert, expect, it, onTestFinished, vi } from 'vitest';
import { buildTurnRequestBody, ChatPanel, useChat } from '../index.js';

const options = {
  chatName: 'help',
  sessionId: '00000000-0000-4000-8000-00000000aaaa',
  audience: 'user',
  locale: 'en',
  persistence: 'client',
} as const;

const completed = {
  type: 'turn.completed',
  turnId: 't1',
  usage: { tokensIn: 1, tokensOut: 2 },
  cost: 0,
};

function confirmation() {
  return Response.json({
    events: [
      {
        type: 'confirmation_required',
        actionId: 'a1',
        capabilityName: 'cap',
        confirmationMessage: 'go?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-1',
      },
    ],
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

function render(element: ReactElement) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  onTestFinished(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });
  act(() => root.render(element));
  return container;
}

function renderChat() {
  let chat: ReturnType<typeof useChat>;
  function Host() {
    chat = useChat(options);
    return null;
  }
  render(createElement(Host));
  return () => chat;
}

it('admits the first client turn and rejects the second under a one-message ephemeral cap', async () => {
  const chat = defineChat({
    name: options.chatName,
    access: {},
    persistence: { messageContent: 'client', saveToDb: false },
    budget: { perSession: { userMessages: 1 } },
  });
  const ai = mockAI({
    generate: {
      inScope: true,
      answer: 'Hi',
      refusalReason: null,
      citedSources: [],
      requestedAction: null,
    },
  });
  const generate = vi.spyOn(ai, 'streamGenerate');
  const first = buildTurnRequestBody({ ...options, userMessage: 'hello', currentMessages: [] });
  const result = await mockChatRuntime(chat, first, { ai });
  expect(result.events.at(-1)?.type).toBe('turn.completed');
  expect(first.clientHistory).toEqual([]);
  expect(generate.mock.calls[0]?.[0].messages).toEqual([{ role: 'user', content: 'hello' }]);

  const second = buildTurnRequestBody({
    ...options,
    userMessage: 'hello again',
    currentMessages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'Hi' },
    ],
  });
  const blocked = await mockChatRuntime(chat, second, { ai });
  expect(blocked.events.at(-1)).toMatchObject({
    type: 'turn.failed',
    code: 'chat.budget_exceeded',
  });
});

it.each([
  'sse',
  'json',
])('preserves %s refusal history before React commits the previous turn', async (format) => {
  const events = [
    { type: 'message.delta', text: 'No' },
    { ...completed, inScope: false, refusalReason: 'off_topic' },
  ];
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(
      format === 'json'
        ? Response.json({ events })
        : new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')),
    )
    .mockResolvedValueOnce(Response.json({ events: [completed] }));
  vi.stubGlobal('fetch', fetchMock);
  const chat = renderChat();
  await act(async () => {
    await chat().send('first');
    await chat().send('second');
  });
  expect(JSON.parse(fetchMock.mock.calls[1]?.[1].body)).toMatchObject({
    userMessage: 'second',
    clientHistory: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'No', refusalReason: 'off_topic' },
    ],
  });
});

it.each([
  ['network', () => Promise.reject(new TypeError('offline'))],
  ['malformed JSON', () => new Response('{', { headers: { 'content-type': 'application/json' } })],
  ['malformed SSE', () => new Response('data: {\n\n')],
  ['oversize SSE', () => new Response('x'.repeat(1024 * 1024 + 1))],
] as const)('recovers from %s errors and permits the next send', async (_, fail) => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockImplementationOnce(fail)
      .mockResolvedValueOnce(Response.json({ events: [completed] })),
  );
  const chat = renderChat();
  await act(async () => {
    await expect(chat().send('failed')).rejects.toThrow();
  });
  expect(chat().status).toBe('error');
  await act(async () => chat().send('next'));
  expect(chat().status).toBe('idle');
});

it.each([
  'send',
  'confirm',
  'decline',
] as const)('exits streaming on an invalid CSRF cookie during %s', async (operation) => {
  const fetchMock = vi.fn().mockResolvedValueOnce(confirmation());
  vi.stubGlobal('fetch', fetchMock);
  const chat = renderChat();
  if (operation !== 'send') await act(async () => chat().send('start'));
  vi.spyOn(document, 'cookie', 'get').mockReturnValue(`${CHAT_CSRF_COOKIE_NAME}=%zz`);
  await act(async () => {
    await expect(chat()[operation]('a1')).rejects.toThrow(URIError);
  });
  expect(chat().status).toBe('error');
  expect(fetchMock).toHaveBeenCalledTimes(operation === 'send' ? 0 : 1);
});

it('leaves streaming when an SSE response ends before the terminal event', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(new Response('data: {"type":"message.delta","text":"partial"}\n\n')),
  );
  const chat = renderChat();
  await act(async () => chat().send('hello'));
  expect(chat().status).toBe('error');
  expect(chat().messages.at(-1)?.content).toBe('partial');
});

it.each([
  'send',
  'confirm',
  'decline',
] as const)('commits partial text and recovers from incomplete JSON during %s', async (operation) => {
  const fetchMock = vi.fn();
  if (operation !== 'send') fetchMock.mockResolvedValueOnce(confirmation());
  fetchMock
    .mockResolvedValueOnce(Response.json({ events: [{ type: 'message.delta', text: 'partial' }] }))
    .mockResolvedValueOnce(Response.json({ events: [completed] }));
  vi.stubGlobal('fetch', fetchMock);
  const chat = renderChat();
  if (operation !== 'send') await act(async () => chat().send('start'));
  await act(async () => chat()[operation]('a1'));
  expect(chat().status).toBe('error');
  expect(chat().committedMessages.at(-1)?.content).toBe('partial');
  expect(chat().streamingMessage).toBeNull();
  expect(chat().pendingConfirmation).toBeNull();
  await act(async () => chat().send('next'));
  expect(chat().status).toBe('idle');
});

it('ignores a cancelled confirmation failure without aborting its POST', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(confirmation())
    .mockRejectedValueOnce(new TypeError('offline'));
  vi.stubGlobal('fetch', fetchMock);
  const chat = renderChat();
  await act(async () => chat().send('start'));
  await act(async () => {
    const pending = chat().confirm();
    chat().cancel();
    await pending;
  });
  expect(fetchMock.mock.calls[1]?.[1]).not.toHaveProperty('signal');
  expect(chat().status).toBe('idle');
});

it('ignores late failures after a turn is cancelled', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
  const chat = renderChat();
  await act(async () => {
    const pending = chat().send('cancel me');
    chat().cancel();
    await pending;
  });
  expect(chat().status).toBe('idle');
});

it.each([
  'Send',
  'Confirm',
  'Cancel',
])('handles rejected %s requests in ChatPanel', async (button) => {
  const fetchMock = vi.fn().mockRejectedValue(new TypeError('offline'));
  if (button !== 'Send') fetchMock.mockResolvedValueOnce(confirmation());
  vi.stubGlobal('fetch', fetchMock);
  const panel = render(createElement(ChatPanel, options));
  const input = panel.querySelector('textarea');
  assert.isNotNull(input);
  input.value = 'hello';
  await act(async () => panel.querySelector('form')?.requestSubmit());
  if (button !== 'Send') {
    const action = Array.from(panel.querySelectorAll('button')).find(
      (b) => b.textContent === button,
    );
    await act(async () => action?.click());
  }
  expect(fetchMock).toHaveBeenCalledTimes(button === 'Send' ? 1 : 2);
  expect(input.disabled).toBe(false);
  expect(panel.querySelector('[role="alert"]')).toBeTruthy();
});
