/**
 * @vitest-environment jsdom
 */
import { act, createElement, memo, Profiler, startTransition } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatInput as PublicChatInput, MemoChatInput as ChatInput } from '../components/ChatInput.js';
import { ChatMessages as PublicChatMessages, MemoChatMessages as ChatMessages } from '../components/ChatMessages.js';
import { ChatPanel } from '../components/ChatPanel.js';
import { ConfirmationDialog as PublicConfirmationDialog, MemoConfirmationDialog as ConfirmationDialog } from '../components/ConfirmationDialog.js';
import { useChat } from '../hooks/useChat.js';

function createControlledSseStream() {
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
  });
  return {
    response: new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    push(event: unknown) {
      streamController?.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
    },
    close() {
      streamController?.close();
    },
    error(err: Error) {
      streamController?.error(err);
    },
  };
}

describe('ChatPanel & streaming performance / edge cases', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = undefined;
    }
    container?.remove();
    container = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('memoizes ChatMessages, ChatInput, and ConfirmationDialog and keeps committed history stable during streaming', async () => {
    // Verify exported components are wrapped in React.memo.
    const REACT_MEMO_TYPE = Symbol.for('react.memo');
    expect((ChatMessages as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
    expect((ChatInput as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);
    expect((ConfirmationDialog as unknown as { $$typeof?: symbol }).$$typeof).toBe(REACT_MEMO_TYPE);

    const sse = createControlledSseStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse.response));

    let chat: ReturnType<typeof useChat> | undefined;
    let committedListRenders = 0;
    let inputRenders = 0;
    let dialogRenders = 0;

    // Memoized spies mirroring ChatPanel's exact props prove React.memo bails out
    // (0 re-renders) for committed history, ChatInput, and ConfirmationDialog on streaming tokens.
    const TrackedCommitted = memo(function TrackedCommitted({
      messages,
    }: {
      messages: ReturnType<typeof useChat>['committedMessages'];
    }) {
      committedListRenders++;
      return createElement(ChatMessages, { messages });
    });

    const TrackedInput = memo(function TrackedInput(props: {
      pending: boolean;
      onSend: (text: string) => void;
    }) {
      inputRenders++;
      return createElement(ChatInput, props);
    });

    const TrackedDialog = memo(function TrackedDialog(props: {
      pendingConfirmation: ReturnType<typeof useChat>['pendingConfirmation'];
      onConfirm: () => void;
      onReject: () => void;
      busy: boolean;
    }) {
      dialogRenders++;
      return createElement(ConfirmationDialog, props);
    });

    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-memo',
        audience: 'user',
        locale: 'en',
      });
      const isStreaming = chat.status === 'streaming';
      return createElement(
        'div',
        null,
        createElement(TrackedCommitted, { messages: chat.committedMessages }),
        createElement(ChatMessages, {
          messages: chat.committedMessages,
          streamingMessage: chat.streamingMessage,
        }),
        createElement(TrackedDialog, {
          pendingConfirmation: chat.pendingConfirmation,
          onConfirm: chat.confirm,
          onReject: chat.decline,
          busy: isStreaming,
        }),
        createElement(TrackedInput, {
          pending: isStreaming,
          onSend: chat.send,
        }),
      );
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      void chat?.send('hello');
    });

    const committedRefDuringStream = chat?.committedMessages;
    const committedRendersAfterStart = committedListRenders;
    const inputRendersAfterStart = inputRenders;
    const dialogRendersAfterStart = dialogRenders;

    // Emit multiple separate animation-frame bursts of tokens while streaming.
    for (let burst = 0; burst < 5; burst++) {
      await act(async () => {
        sse.push({ type: 'message.delta', text: `chunk-${burst} ` });
        await new Promise((r) => setTimeout(r, 25));
      });
      // Committed history array identity MUST NOT change during streaming!
      expect(chat?.committedMessages).toBe(committedRefDuringStream);
      expect(chat?.streamingMessage?.content).toContain(`chunk-${burst}`);
      // Backwards-compatible `chat.messages` getter includes both committed and streaming message.
      expect(chat?.messages).toHaveLength(2);
      expect(chat?.messages[1]?.content).toContain(`chunk-${burst}`);
      // Cached getter returns stable reference across reads within same state.
      expect(chat?.messages).toBe(chat?.messages);
    }

    // Committed history, ChatInput, and ConfirmationDialog MUST NEVER re-render during streaming tokens!
    expect(committedListRenders).toBe(committedRendersAfterStart);
    expect(inputRenders).toBe(inputRendersAfterStart);
    expect(dialogRenders).toBe(dialogRendersAfterStart);

    // Complete turn — flushes immediately and commits streamingMessage.
    await act(async () => {
      sse.push({
        type: 'turn.completed',
        turnId: 't-memo',
        usage: { tokensIn: 1, tokensOut: 5 },
        cost: 0,
      });
      sse.close();
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(chat?.streamingMessage).toBeNull();
    expect(chat?.status).toBe('idle');
    expect(chat?.committedMessages).toHaveLength(2);
    expect(chat?.messages).toBe(chat?.committedMessages);
  });

  it('batches delta bursts into frames and flushes immediately on confirmation_required without waiting for frame timer', async () => {
    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
    let nextRafId = 1;
    const cancelledIds = new Set<number>();

    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      cancelledIds.add(id);
    });

    const sse = createControlledSseStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse.response));

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        createElement(ChatPanel, {
          chatName: 'help',
          audience: 'user',
          locale: 'en',
          sessionId: 'sess-confirm-immediate',
        }),
      );
    });

    const form = container.querySelector('form') as HTMLFormElement;
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;

    await act(async () => {
      textarea.value = 'please delete item';
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });

    // Push 3 deltas — should schedule ONLY 1 rAF and NOT render them before rAF fires.
    await act(async () => {
      sse.push({ type: 'message.delta', text: 'Are ' });
      sse.push({ type: 'message.delta', text: 'you ' });
      sse.push({ type: 'message.delta', text: 'sure?' });
      await new Promise((r) => setTimeout(r, 5));
    });

    expect(rafQueue).toHaveLength(1);
    const pendingRafId = rafQueue[0]?.id ?? -1;

    // Now push confirmation_required — MUST flush immediately and cancel the pending rAF!
    await act(async () => {
      sse.push({
        type: 'confirmation_required',
        actionId: 'act-delete',
        capabilityName: 'deleteItem',
        confirmationMessage: 'Confirm deleting item?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'sha256:xyz',
      });
      await new Promise((r) => setTimeout(r, 5));
    });

    expect(cancelledIds.has(pendingRafId)).toBe(true);
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
      'Confirm deleting item?',
    );
    expect(container.textContent).toContain('Are you sure?');

    sse.close();
  });

  it('falls back to 16ms setTimeout when document.visibilityState is hidden', async () => {
    const rafSpy = vi.fn(() => 999);
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    const visSpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

    const sse = createControlledSseStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse.response));

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-hidden',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      void chat?.send('hi');
      await Promise.resolve();
    });

    await act(async () => {
      sse.push({ type: 'message.delta', text: 'hidden-tab-token' });
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(rafSpy).not.toHaveBeenCalled();
    expect(chat?.streamingMessage?.content).toBe('hidden-tab-token');

    sse.close();
    visSpy.mockRestore();
  });

  it('cancels pending rAF/timer on cancel() mid-stream and preserves already-received partial text', async () => {
    const cancelledIds = new Set<number>();
    let nextRafId = 10;
    vi.stubGlobal('requestAnimationFrame', () => nextRafId++);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      cancelledIds.add(id);
    });

    const sse = createControlledSseStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse.response));

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-cancel',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      void chat?.send('stream then cancel');
      await Promise.resolve();
    });

    // Enqueue partial deltas that are waiting in the rAF queue (rAF never fires).
    await act(async () => {
      sse.push({ type: 'message.delta', text: 'Partial ' });
      sse.push({ type: 'message.delta', text: 'answer' });
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(nextRafId).toBe(11);

    // Cancel mid-stream: cancels rAF 10, preserves partial text, resets status to idle.
    await act(async () => {
      chat?.cancel();
    });

    expect(cancelledIds.has(10)).toBe(true);
    expect(chat?.status).toBe('idle');
    expect(chat?.streamingMessage).toBeNull();
    expect(chat?.messages.at(-1)).toEqual({ role: 'assistant', content: 'Partial answer' });

    // Further tokens pushed after cancel MUST be ignored.
    await act(async () => {
      try {
        sse.push({ type: 'message.delta', text: 'SHOULD_NOT_APPEAR' });
      } catch {
        // stream may already be cancelled
      }
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(chat?.messages.at(-1)?.content).toBe('Partial answer');
  });

  it('cancels pending rAF/timer on unmount mid-stream with zero post-unmount state updates', async () => {
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    const cancelledIds = new Set<number>();
    let nextRafId = 100;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      cancelledIds.add(id);
      rafCallbacks.delete(id);
    });

    const sse = createControlledSseStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse.response));

    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-unmount',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      void chat?.send('stream then unmount');
      await Promise.resolve();
    });

    await act(async () => {
      sse.push({ type: 'message.delta', text: 'Before unmount' });
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(rafCallbacks.size).toBe(1);

    // Unmount while rAF is still pending
    await act(async () => {
      root?.unmount();
    });
    root = undefined;

    expect(cancelledIds.has(100)).toBe(true);
    expect(rafCallbacks.size).toBe(0);
    // No React unmounted state update errors
    const unmountedWarnings = consoleErrorSpy.mock.calls.filter((c) =>
      String(c[0]).includes('unmounted'),
    );
    expect(unmountedWarnings).toHaveLength(0);
    consoleErrorSpy.mockRestore();
  });

  it('preserves partial text and sets status error on dropped SSE network error mid-stream', async () => {
    const sse = createControlledSseStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse.response));

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-drop',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    let caughtError: unknown;
    let sendPromise: Promise<void> | undefined;
    await act(async () => {
      sendPromise = chat?.send('drop me').catch((e) => {
        caughtError = e;
      });
      await Promise.resolve();
    });

    await act(async () => {
      sse.push({ type: 'message.delta', text: 'Partial before ' });
      sse.push({ type: 'message.delta', text: 'disconnect' });
      await new Promise((r) => setTimeout(r, 5));
      sse.error(new Error('network connection reset'));
      await sendPromise;
    });

    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).message).toContain('network connection reset');
    expect(chat?.status).toBe('error');
    expect(chat?.streamingMessage).toBeNull();
    expect(chat?.messages.at(-1)).toEqual({
      role: 'assistant',
      content: 'Partial before disconnect',
    });
  });

  it('aborts the in-flight stream and prevents token leakage when sessionId switches mid-stream', async () => {
    const cancelledIds = new Set<number>();
    let nextRafId = 500;
    vi.stubGlobal('requestAnimationFrame', () => nextRafId++);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      cancelledIds.add(id);
    });

    const sse1 = createControlledSseStream();
    const sse2 = createControlledSseStream();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sse1.response)
      .mockResolvedValueOnce(sse2.response);
    vi.stubGlobal('fetch', fetchMock);

    let chat: ReturnType<typeof useChat> | undefined;
    function Host({ sessionId }: { sessionId: string }) {
      chat = useChat({
        chatName: 'help',
        sessionId,
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host, { sessionId: 'sess-A' }));
    });

    await act(async () => {
      void chat?.send('message in A');
      await Promise.resolve();
    });

    await act(async () => {
      sse1.push({ type: 'message.delta', text: 'Session-A-buffered' });
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(nextRafId).toBe(501);

    // Switch sessionId mid-stream while rAF 500 is still pending!
    await act(async () => {
      root?.render(createElement(Host, { sessionId: 'sess-B' }));
      await new Promise((r) => setTimeout(r, 10));
    });

    expect(cancelledIds.has(500)).toBe(true);
    expect(chat?.status).toBe('idle');
    // Buffered chunks from sess-A MUST NOT leak after session switch!
    expect(chat?.messages.some((m) => m.content.includes('Session-A-buffered'))).toBe(false);

    // Sending a turn in sess-B works cleanly.
    await act(async () => {
      const p = chat?.send('message in B');
      await Promise.resolve();
      sse2.push({ type: 'message.delta', text: 'Reply for B' });
      sse2.push({
        type: 'turn.completed',
        turnId: 't-B',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sse2.close();
      await p;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'Reply for B' });
  });

  it('handles rapid consecutive turns cleanly by aborting superseded stream', async () => {
    const sse1 = createControlledSseStream();
    const sse2 = createControlledSseStream();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sse1.response)
      .mockResolvedValueOnce(sse2.response);
    vi.stubGlobal('fetch', fetchMock);

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-rapid',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      void chat?.send('first');
      await Promise.resolve();
      sse1.push({ type: 'message.delta', text: 'STALE-FIRST' });
      // Immediately fire a second turn before first settles
      const p2 = chat?.send('second');
      await Promise.resolve();
      sse2.push({ type: 'message.delta', text: 'FRESH-SECOND' });
      sse2.push({
        type: 'turn.completed',
        turnId: 't-2',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sse2.close();
      await p2;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'FRESH-SECOND' });
    expect(chat?.messages.some((m) => m.content.includes('STALE-FIRST'))).toBe(false);
  });

  it('bounds ChatPanel React Profiler commits for a 500-token burst SSE stream', async () => {
    const encoder = new TextEncoder();
    const numTokens = 500;
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (i < numTokens) {
          controller.enqueue(
            encoder.encode(`data: {"type":"message.delta","text":"t${i} "}\n\n`),
          );
          i++;
        } else {
          controller.enqueue(
            encoder.encode(
              `data: {"type":"turn.completed","turnId":"t-burst","usage":{"tokensIn":5,"tokensOut":${numTokens}},"cost":0}\n\n`,
            ),
          );
          controller.close();
        }
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(body, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      ),
    );

    let commits = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        createElement(
          Profiler,
          {
            id: 'chat-panel-burst',
            onRender: () => {
              commits++;
            },
          },
          createElement(ChatPanel, {
            chatName: 'help',
            audience: 'user',
            locale: 'en',
            sessionId: 'sess-burst-regression',
          }),
        ),
      );
    });

    const commitsAfterMount = commits;
    const form = container.querySelector('form') as HTMLFormElement;
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;

    await act(async () => {
      textarea.value = 'stream 500 tokens';
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 30));
    });

    const streamCommits = commits - commitsAfterMount;
    expect(streamCommits).toBeLessThanOrEqual(5);
    const allMessages = container.querySelectorAll('[data-role]');
    expect(allMessages).toHaveLength(2);
    expect(allMessages[1]?.textContent).toContain(`t${numTokens - 1}`);
  });

  it('preserves active request and state on lazy session creation (send with extras.sessionId then prop update)', async () => {
    const sse1 = createControlledSseStream();
    const sse2 = createControlledSseStream();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sse1.response)
      .mockResolvedValueOnce(sse2.response);
    vi.stubGlobal('fetch', fetchMock);

    let chat: ReturnType<typeof useChat> | undefined;
    function Host({ sessionId }: { sessionId: string }) {
      chat = useChat({
        chatName: 'help',
        sessionId,
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // Mount with empty placeholder sessionId
    await act(async () => {
      root?.render(createElement(Host, { sessionId: '' }));
    });

    // Case 1: prop updates to 'sess-real' while the lazy send() is still in-flight
    let p1: Promise<void> | undefined;
    await act(async () => {
      p1 = chat?.send('first lazy message', { sessionId: 'sess-real' });
      await Promise.resolve();
      sse1.push({ type: 'message.delta', text: 'Part 1 ' });
      await new Promise((r) => setTimeout(r, 25));
    });

    await act(async () => {
      root?.render(createElement(Host, { sessionId: 'sess-real' }));
      await new Promise((r) => setTimeout(r, 5));
    });

    // Stream MUST NOT be aborted when sessionId prop catches up to extras.sessionId
    expect(chat?.status).toBe('streaming');
    expect(chat?.streamingMessage?.content).toBe('Part 1 ');

    await act(async () => {
      sse1.push({ type: 'message.delta', text: 'Part 2' });
      sse1.push({
        type: 'turn.completed',
        turnId: 't-lazy-1',
        usage: { tokensIn: 1, tokensOut: 2 },
        cost: 0,
      });
      sse1.close();
      await p1;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'first lazy message' },
      { role: 'assistant', content: 'Part 1 Part 2', inScope: undefined, refusalReason: null },
    ]);

    // Case 2: lazy send() completes BEFORE the sessionId prop updates to 'sess-real-2'
    await act(async () => {
      const p2 = chat?.send('second lazy message', { sessionId: 'sess-real-2' });
      await Promise.resolve();
      sse2.push({ type: 'message.delta', text: 'Completed before prop update' });
      sse2.push({
        type: 'turn.completed',
        turnId: 't-lazy-2',
        usage: { tokensIn: 1, tokensOut: 2 },
        cost: 0,
      });
      sse2.close();
      await p2;
    });

    await act(async () => {
      root?.render(createElement(Host, { sessionId: 'sess-real-2' }));
    });

    expect(chat?.messages.at(-1)?.content).toBe('Completed before prop update');
  });

  it('clears all session-scoped state and clientHistory when switching from session A to session B', async () => {
    const sseA = createControlledSseStream();
    const sseB = createControlledSseStream();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sseA.response)
      .mockResolvedValueOnce(sseB.response);
    vi.stubGlobal('fetch', fetchMock);

    let chat: ReturnType<typeof useChat> | undefined;
    function Host({ sessionId }: { sessionId: string }) {
      chat = useChat({
        chatName: 'help',
        sessionId,
        audience: 'user',
        locale: 'en',
        persistence: 'client',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host, { sessionId: 'sess-A' }));
    });

    await act(async () => {
      const p = chat?.send('secret in A');
      await Promise.resolve();
      sseA.push({ type: 'notice', code: 'chat.info', message: 'Notice A' });
      sseA.push({ type: 'message.delta', text: 'Reply A' });
      sseA.push({
        type: 'confirmation_required',
        actionId: 'act-A',
        capabilityName: 'deleteAll',
        confirmationMessage: 'Confirm A?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A',
      });
      sseA.close();
      await p;
    });

    expect(chat?.messages).toHaveLength(2);
    expect(chat?.notices).toHaveLength(1);
    expect(chat?.pendingConfirmation?.actionId).toBe('act-A');
    expect(chat?.status).toBe('awaiting_confirmation');

    // Switch to a DIFFERENT session B
    await act(async () => {
      root?.render(createElement(Host, { sessionId: 'sess-B' }));
    });

    expect(chat?.committedMessages).toEqual([]);
    expect(chat?.streamingMessage).toBeNull();
    expect(chat?.messages).toEqual([]);
    expect(chat?.notices).toEqual([]);
    expect(chat?.pendingConfirmation).toBeNull();
    expect(chat?.lastConfirmResult).toBeNull();
    expect(chat?.status).toBe('idle');

    // Sending in Session B must NOT leak Session A into clientHistory
    await act(async () => {
      const pB = chat?.send('hello B');
      await Promise.resolve();
      sseB.push({ type: 'message.delta', text: 'Reply B' });
      sseB.push({
        type: 'turn.completed',
        turnId: 't-B',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sseB.close();
      await pB;
    });

    const bodyB = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(bodyB.sessionId).toBe('sess-B');
    expect(bodyB.clientHistory).toEqual([{ role: 'user', content: 'hello B' }]);
  });

  it('flushes received partial text on superseding send() and includes it in clientHistory', async () => {
    let nextRafId = 1;
    vi.stubGlobal('requestAnimationFrame', () => nextRafId++);
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const sse1 = createControlledSseStream();
    const sse2 = createControlledSseStream();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sse1.response)
      .mockResolvedValueOnce(sse2.response);
    vi.stubGlobal('fetch', fetchMock);

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-supersede',
        audience: 'user',
        locale: 'en',
        persistence: 'client',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      void chat?.send('first');
      await Promise.resolve();
      sse1.push({ type: 'message.delta', text: 'Partial ' });
      sse1.push({ type: 'message.delta', text: 'reply' });
      // Allow readChatStream to buffer deltas in the rAF queue (rAF never fires)
      await new Promise((r) => setTimeout(r, 5));
    });

    await act(async () => {
      const p2 = chat?.send('second');
      await Promise.resolve();
      // Late chunks on sse1 after superseding send() MUST be dropped
      try {
        sse1.push({ type: 'message.delta', text: 'LATE-DROPPED' });
        sse1.close();
      } catch {
        // stream may already be cancelled
      }
      sse2.push({ type: 'message.delta', text: 'Second reply' });
      sse2.push({
        type: 'turn.completed',
        turnId: 't-2',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sse2.close();
      await p2;
    });

    const body2 = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(body2.clientHistory).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'Partial reply' },
      { role: 'user', content: 'second' },
    ]);
    expect(chat?.messages.some((m) => m.content.includes('LATE-DROPPED'))).toBe(false);
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'Partial reply' },
      { role: 'user', content: 'second' },
      { role: 'assistant', content: 'Second reply', inScope: undefined, refusalReason: null },
    ]);
  });

  it('maintains synchronous clientHistory for same-tick cancel(); send() and back-to-back send() calls', async () => {
    let nextRafId = 1;
    vi.stubGlobal('requestAnimationFrame', () => nextRafId++);
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const sse1 = createControlledSseStream();
    const sse2 = createControlledSseStream();
    const sse3 = createControlledSseStream();
    const sse4 = createControlledSseStream();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sse1.response)
      .mockResolvedValueOnce(sse2.response)
      .mockResolvedValueOnce(sse3.response)
      .mockResolvedValueOnce(sse4.response);
    vi.stubGlobal('fetch', fetchMock);

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-sync-history',
        audience: 'user',
        locale: 'en',
        persistence: 'client',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    // Case A: cancel() followed immediately by send() in the same tick
    await act(async () => {
      void chat?.send('q1');
      await Promise.resolve();
      sse1.push({ type: 'message.delta', text: 'Half answer' });
      await new Promise((r) => setTimeout(r, 5));
    });

    await act(async () => {
      chat?.cancel();
      const p2 = chat?.send('q2');
      await Promise.resolve();
      sse2.push({ type: 'message.delta', text: 'Answer 2' });
      sse2.push({
        type: 'turn.completed',
        turnId: 't-2',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sse2.close();
      await p2;
    });

    const bodyAfterCancel = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(bodyAfterCancel.clientHistory).toEqual([
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'Half answer' },
      { role: 'user', content: 'q2' },
    ]);

    // Case B: back-to-back send('q3'); send('q4') in the exact same tick
    await act(async () => {
      void chat?.send('q3');
      const p4 = chat?.send('q4');
      await Promise.resolve();
      sse4.push({ type: 'message.delta', text: 'Answer 4' });
      sse4.push({
        type: 'turn.completed',
        turnId: 't-4',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sse4.close();
      await p4;
    });

    const body4 = JSON.parse(String(fetchMock.mock.calls[3]?.[1]?.body));
    expect(body4.clientHistory).toEqual([
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'Half answer' },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'Answer 2' },
      { role: 'user', content: 'q3' },
      { role: 'user', content: 'q4' },
    ]);
  });

  it('prevents original turn EOF from clobbering confirmation and drops late confirmations after session switch without aborting POST', async () => {
    const sseTurn1 = createControlledSseStream();
    const sseConfirm1 = createControlledSseStream();
    const sseTurn2 = createControlledSseStream();
    let resolveLateConfirm: ((res: Response) => void) | undefined;
    const lateConfirmPromise = new Promise<Response>((resolve) => {
      resolveLateConfirm = resolve;
    });

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sseTurn1.response)
      .mockResolvedValueOnce(sseConfirm1.response)
      .mockResolvedValueOnce(sseTurn2.response)
      .mockReturnValueOnce(lateConfirmPromise);
    vi.stubGlobal('fetch', fetchMock);

    let chat: ReturnType<typeof useChat> | undefined;
    function Host({ sessionId }: { sessionId: string }) {
      chat = useChat({
        chatName: 'help',
        sessionId,
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host, { sessionId: 'sess-A' }));
    });

    // Turn 1 emits confirmation_required while keeping sseTurn1 OPEN
    let turn1Promise: Promise<void> | undefined;
    await act(async () => {
      turn1Promise = chat?.send('run dangerous tool');
      await Promise.resolve();
      sseTurn1.push({ type: 'message.delta', text: 'Need confirmation.' });
      sseTurn1.push({
        type: 'confirmation_required',
        actionId: 'act-1',
        capabilityName: 'danger',
        confirmationMessage: 'Proceed?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-1',
      });
      await new Promise((r) => setTimeout(r, 5));
    });

    expect(chat?.status).toBe('awaiting_confirmation');

    // User clicks confirm BEFORE turn 1's SSE stream hits EOF
    let confirm1Promise: Promise<void> | undefined;
    await act(async () => {
      confirm1Promise = chat?.confirm('act-1');
      await Promise.resolve();
    });
    expect(chat?.status).toBe('streaming');

    // Now turn 1's SSE stream closes (EOF) — MUST NOT reset confirm's streaming status!
    await act(async () => {
      sseTurn1.close();
      await turn1Promise;
    });
    expect(chat?.status).toBe('streaming');

    // Now confirm1 completes normally
    await act(async () => {
      sseConfirm1.push({
        type: 'confirmation.resolved',
        actionId: 'act-1',
        decision: 'confirm',
        pendingStatus: 'confirmed',
        executionStatus: 'succeeded',
      });
      sseConfirm1.push({ type: 'message.delta', text: ' Executed!' });
      sseConfirm1.push({
        type: 'turn.completed',
        turnId: 't-confirm-1',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sseConfirm1.close();
      await confirm1Promise;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.lastConfirmResult?.actionId).toBe('act-1');
    expect(chat?.messages.at(-1)?.content).toContain('Executed!');

    // Part 2: Late confirmation response from Session A after switching to Session B
    await act(async () => {
      const p = chat?.send('second action in A');
      await Promise.resolve();
      sseTurn2.push({
        type: 'confirmation_required',
        actionId: 'act-2',
        capabilityName: 'danger2',
        confirmationMessage: 'Proceed 2?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-2',
      });
      sseTurn2.close();
      await p;
    });
    expect(chat?.status).toBe('awaiting_confirmation');

    let lateConfirmCall: Promise<void> | undefined;
    await act(async () => {
      lateConfirmCall = chat?.confirm('act-2');
      await Promise.resolve();
    });

    // Confirm POST must NOT have an AbortSignal (server-side confirm is never aborted)
    const lateConfirmInit = fetchMock.mock.calls[3]?.[1] as RequestInit | undefined;
    expect(lateConfirmInit?.signal).toBeUndefined();

    // Switch to Session B while Session A's confirm POST is still in-flight
    await act(async () => {
      root?.render(createElement(Host, { sessionId: 'sess-B' }));
    });
    expect(chat?.messages).toEqual([]);
    expect(chat?.status).toBe('idle');

    // Now resolve Session A's late confirm POST with events already ready on the stream
    const lateSse = createControlledSseStream();
    lateSse.push({
      type: 'confirmation.resolved',
      actionId: 'act-2',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    lateSse.push({ type: 'message.delta', text: 'LEAKED FROM SESSION A' });
    lateSse.push({
      type: 'turn.completed',
      turnId: 't-late',
      usage: { tokensIn: 1, tokensOut: 1 },
      cost: 0,
    });
    lateSse.close();

    await act(async () => {
      resolveLateConfirm?.(lateSse.response);
      await lateConfirmCall;
    });

    // Session B MUST remain completely untouched!
    expect(chat?.messages).toEqual([]);
    expect(chat?.lastConfirmResult).toBeNull();
    expect(chat?.pendingConfirmation).toBeNull();
    expect(chat?.status).toBe('idle');
  });

  it('keeps messages getter referentially stable per (committedMessages, streamingMessage) pair when older hook results are read', async () => {
    const sse = createControlledSseStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse.response));

    const snapshots: Array<ReturnType<typeof useChat>> = [];
    function Host() {
      const result = useChat({
        chatName: 'help',
        sessionId: 'sess-getter-cache',
        audience: 'user',
        locale: 'en',
      });
      snapshots.push(result);
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      void snapshots.at(-1)?.send('hello');
      await Promise.resolve();
    });

    await act(async () => {
      sse.push({ type: 'message.delta', text: 'frame-1 ' });
      await new Promise((r) => setTimeout(r, 25));
    });
    const snap1 = snapshots.at(-1);

    await act(async () => {
      sse.push({ type: 'message.delta', text: 'frame-2' });
      await new Promise((r) => setTimeout(r, 25));
    });
    const snap2 = snapshots.at(-1);

    expect(snap1).toBeDefined();
    expect(snap2).toBeDefined();
    // Both snapshots share the exact same committedMessages reference
    expect(snap1?.committedMessages).toBe(snap2?.committedMessages);
    expect(snap1?.streamingMessage).not.toBe(snap2?.streamingMessage);

    const currentBefore = snap2?.messages;
    // Reading an older hook result MUST NOT evict the current result's cached array!
    const oldFirst = snap1?.messages;
    const currentAfter = snap2?.messages;
    const oldSecond = snap1?.messages;

    expect(currentAfter).toBe(currentBefore);
    expect(oldSecond).toBe(oldFirst);
    expect(oldFirst).not.toBe(currentBefore);
    expect(oldFirst?.at(-1)?.content).toBe('frame-1 ');
    expect(currentBefore?.at(-1)?.content).toBe('frame-1 frame-2');

    sse.close();
  });

  it('flushes buffered deltas via fallback timer and cancels stalled rAF when tab becomes hidden mid-rAF', async () => {
    const cancelledIds = new Set<number>();
    let nextRafId = 700;
    const rafSpy = vi.fn(() => nextRafId++);
    vi.stubGlobal('requestAnimationFrame', rafSpy);
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      cancelledIds.add(id);
    });

    let currentVisibility: DocumentVisibilityState = 'visible';
    const visSpy = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockImplementation(() => currentVisibility);

    const sse = createControlledSseStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse.response));

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-mid-raf-hidden',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      void chat?.send('hi');
      await Promise.resolve();
    });

    // Delta arrives while tab is visible -> rAF 700 is scheduled (and stalls)
    await act(async () => {
      sse.push({ type: 'message.delta', text: 'mid-raf-hidden' });
      await new Promise((r) => setTimeout(r, 5));
    });

    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(chat?.streamingMessage).toBeNull();

    // Tab becomes hidden AFTER rAF was scheduled; fallback timer must fire and cancel rAF 700
    currentVisibility = 'hidden';
    await act(async () => {
      await new Promise((r) => setTimeout(r, 75));
    });

    expect(cancelledIds.has(700)).toBe(true);
    expect(chat?.streamingMessage?.content).toBe('mid-raf-hidden');

    sse.close();
    visSpy.mockRestore();
  });

  it('preserves partial text and sets status error on truncated SSE stream and unexpected AbortError', async () => {
    const sseTruncated = createControlledSseStream();
    const sseUnexpectedAbort = createControlledSseStream();
    const sseConfirmTrigger = createControlledSseStream();
    const sseConfirmAbort = createControlledSseStream();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseTruncated.response)
        .mockResolvedValueOnce(sseUnexpectedAbort.response)
        .mockResolvedValueOnce(sseConfirmTrigger.response)
        .mockResolvedValueOnce(sseConfirmAbort.response),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-truncated',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    // Case 1: SSE stream ends cleanly (EOF) without any terminal event
    await act(async () => {
      const p = chat?.send('truncate me');
      await Promise.resolve();
      sseTruncated.push({ type: 'message.delta', text: 'Truncated partial' });
      sseTruncated.close();
      await p;
    });

    expect(chat?.status).toBe('error');
    expect(chat?.streamingMessage).toBeNull();
    expect(chat?.messages.at(-1)).toEqual({
      role: 'assistant',
      content: 'Truncated partial',
    });

    // Case 2: Stream rejects with an unexpected AbortError when cancel() was NOT called
    let caughtSendAbort: unknown;
    await act(async () => {
      const p = chat?.send('unexpected abort').catch((e) => {
        caughtSendAbort = e;
      });
      await Promise.resolve();
      sseUnexpectedAbort.push({ type: 'message.delta', text: 'Before unexpected abort' });
      await new Promise((r) => setTimeout(r, 5));
      const abortErr = Object.assign(new Error('upstream aborted'), { name: 'AbortError' });
      sseUnexpectedAbort.error(abortErr);
      await p;
    });

    expect(caughtSendAbort).toBeInstanceOf(Error);
    expect((caughtSendAbort as Error).name).toBe('AbortError');
    expect(chat?.status).toBe('error');
    expect(chat?.streamingMessage).toBeNull();
    expect(chat?.messages.at(-1)).toEqual({
      role: 'assistant',
      content: 'Before unexpected abort',
    });

    // Case 3: Confirm stream rejects with an unexpected AbortError
    await act(async () => {
      const p = chat?.send('trigger confirm');
      await Promise.resolve();
      sseConfirmTrigger.push({
        type: 'confirmation_required',
        actionId: 'act-abort',
        capabilityName: 'cap',
        confirmationMessage: 'Go?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-abort',
      });
      sseConfirmTrigger.close();
      await p;
    });

    let caughtConfirmAbort: unknown;
    await act(async () => {
      const p = chat?.confirm('act-abort').catch((e) => {
        caughtConfirmAbort = e;
      });
      await Promise.resolve();
      sseConfirmAbort.push({ type: 'message.delta', text: 'Partial confirm reply' });
      await new Promise((r) => setTimeout(r, 5));
      const abortErr = Object.assign(new Error('confirm aborted'), { name: 'AbortError' });
      sseConfirmAbort.error(abortErr);
      await p;
    });

    expect(caughtConfirmAbort).toBeInstanceOf(Error);
    expect((caughtConfirmAbort as Error).name).toBe('AbortError');
    expect(chat?.status).toBe('error');
    expect(chat?.streamingMessage).toBeNull();
    expect(chat?.messages.at(-1)).toEqual({
      role: 'assistant',
      content: 'Partial confirm reply',
    });
  });

  it('keeps CommittedMessageList memoized with O(1) children during streaming regardless of history length', async () => {
    // Directly verify ChatMessages returns a constant 2-child tuple
    // [CommittedMessageList, streamingItem] independent of history length (2 vs 100).
    const renderChatMessagesFn = (
      ChatMessages as unknown as {
        type: (props: {
          messages: Array<{ role: 'user' | 'assistant'; content: string }>;
          streamingMessage?: { role: 'user' | 'assistant'; content: string } | null;
        }) => { props: { children: unknown[] } };
      }
    ).type;

    const smallHistory = [
      { role: 'user' as const, content: 'u0' },
      { role: 'assistant' as const, content: 'a0' },
    ];
    const largeHistory = Array.from({ length: 100 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `msg-${i}`,
    }));
    const liveBubble = { role: 'assistant' as const, content: 'streaming...' };

    const smallTree = renderChatMessagesFn({
      messages: smallHistory,
      streamingMessage: liveBubble,
    });
    const largeTree = renderChatMessagesFn({
      messages: largeHistory,
      streamingMessage: liveBubble,
    });

    expect(Array.isArray(smallTree.props.children)).toBe(true);
    expect(Array.isArray(largeTree.props.children)).toBe(true);
    expect(smallTree.props.children).toHaveLength(2);
    expect(largeTree.props.children).toHaveLength(2);

    // Mount ChatMessages with a 100-message committed history where reading any
    // committed message's `content` increments a counter. Across 20 streaming
    // frames, CommittedMessageList must bail out completely (0 committed reads).
    let committedContentReads = 0;
    const trackedCommitted = Array.from({ length: 100 }, (_, i) => {
      const text = `committed-${i}`;
      return {
        role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
        get content() {
          committedContentReads++;
          return text;
        },
      };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        createElement(ChatMessages, {
          messages: trackedCommitted,
          streamingMessage: null,
        }),
      );
    });

    expect(committedContentReads).toBe(100);
    const firstCommittedNode = container.querySelector('[data-role="user"]');
    expect(firstCommittedNode).not.toBeNull();

    // Stream 20 token frames with the same committedMessages array reference.
    for (let frame = 1; frame <= 20; frame++) {
      await act(async () => {
        root?.render(
          createElement(ChatMessages, {
            messages: trackedCommitted,
            streamingMessage: { role: 'assistant', content: `stream-frame-${frame}` },
          }),
        );
      });
    }

    // CommittedMessageList did NOT re-render during any of the 20 streaming frames!
    expect(committedContentReads).toBe(100);
    expect(container.querySelector('[data-role="user"]')).toBe(firstCommittedNode);
    expect(container.querySelectorAll('[data-role]')).toHaveLength(101);
    expect(container.querySelectorAll('[data-role]')[100]?.textContent).toBe('stream-frame-20');

    // On turn.completed, the final bubble commits into committedMessages.
    const nextCommitted = [
      ...trackedCommitted,
      { role: 'assistant' as const, content: 'stream-frame-20 final' },
    ];
    await act(async () => {
      root?.render(
        createElement(ChatMessages, {
          messages: nextCommitted,
          streamingMessage: null,
        }),
      );
    });

    expect(container.querySelectorAll('[data-role]')).toHaveLength(101);
    expect(container.querySelectorAll('[data-role]')[100]?.textContent).toBe(
      'stream-frame-20 final',
    );
  });

  it('retains confirmation resolution and reply when cancel() is called while /confirm is in-flight', async () => {
    const sseTurn = createControlledSseStream();
    let resolveConfirm: ((res: Response) => void) | undefined;
    const confirmResponsePromise = new Promise<Response>((resolve) => {
      resolveConfirm = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(sseTurn.response).mockReturnValueOnce(confirmResponsePromise),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-confirm-cancel',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      const p = chat?.send('run action');
      await Promise.resolve();
      sseTurn.push({
        type: 'confirmation_required',
        actionId: 'act-cancel',
        capabilityName: 'doThing',
        confirmationMessage: 'Approve?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-cancel',
      });
      sseTurn.close();
      await p;
    });

    expect(chat?.pendingConfirmation?.actionId).toBe('act-cancel');

    // Start confirm(), then immediately call cancel() before the server replies.
    let confirmPromise: Promise<void> | undefined;
    await act(async () => {
      confirmPromise = chat?.confirm('act-cancel');
      await Promise.resolve();
      chat?.cancel();
    });

    // Server still executed the action and replies with confirmation.resolved + text.
    const sseConfirm = createControlledSseStream();
    sseConfirm.push({
      type: 'confirmation.resolved',
      actionId: 'act-cancel',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    sseConfirm.push({ type: 'message.delta', text: 'Action completed cleanly.' });
    sseConfirm.push({
      type: 'turn.completed',
      turnId: 't-confirm-cancel',
      usage: { tokensIn: 1, tokensOut: 3 },
      cost: 0,
    });
    sseConfirm.close();

    await act(async () => {
      resolveConfirm?.(sseConfirm.response);
      await confirmPromise;
    });

    expect(chat?.pendingConfirmation).toBeNull();
    expect(chat?.lastConfirmResult).toEqual({
      actionId: 'act-cancel',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    expect(chat?.messages.some((m) => m.content.includes('Action completed cleanly.'))).toBe(true);
    expect(chat?.status).toBe('idle');
  });

  it('retains confirmation resolution when send() is called in the same session while /confirm is in-flight', async () => {
    const sseTurn1 = createControlledSseStream();
    let resolveConfirm: ((res: Response) => void) | undefined;
    const confirmResponsePromise = new Promise<Response>((resolve) => {
      resolveConfirm = resolve;
    });
    const sseTurn2 = createControlledSseStream();

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseTurn1.response)
        .mockReturnValueOnce(confirmResponsePromise)
        .mockResolvedValueOnce(sseTurn2.response),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-confirm-send',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      const p = chat?.send('delete record');
      await Promise.resolve();
      sseTurn1.push({
        type: 'confirmation_required',
        actionId: 'act-send',
        capabilityName: 'deleteRecord',
        confirmationMessage: 'Delete?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-send',
      });
      sseTurn1.close();
      await p;
    });

    expect(chat?.pendingConfirmation?.actionId).toBe('act-send');

    // Start confirm(), then fire a follow-up send() in the same session before /confirm replies.
    let confirmPromise: Promise<void> | undefined;
    let send2Promise: Promise<void> | undefined;
    await act(async () => {
      confirmPromise = chat?.confirm('act-send');
      await Promise.resolve();
      send2Promise = chat?.send('follow up question');
      await Promise.resolve();
    });

    expect(chat?.status).toBe('streaming');

    // Follow-up send() starts streaming before /confirm replies.
    await act(async () => {
      sseTurn2.push({ type: 'message.delta', text: 'Follow ' });
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(chat?.streamingMessage).toEqual({ role: 'assistant', content: 'Follow ' });

    // /confirm replies while send2 is still in-flight; its message.delta / turn.completed
    // MUST NOT merge into send2's streamingMessage or prematurely commit it.
    const sseConfirm = createControlledSseStream();
    sseConfirm.push({
      type: 'confirmation.resolved',
      actionId: 'act-send',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    sseConfirm.push({ type: 'message.delta', text: 'Deleted.' });
    sseConfirm.push({
      type: 'turn.completed',
      turnId: 't-confirm-send',
      usage: { tokensIn: 1, tokensOut: 1 },
      cost: 0,
    });
    sseConfirm.close();

    await act(async () => {
      resolveConfirm?.(sseConfirm.response);
      await confirmPromise;
    });

    // Confirmation resolved and cleared pendingConfirmation while follow-up send() stays streaming.
    expect(chat?.pendingConfirmation).toBeNull();
    expect(chat?.lastConfirmResult).toEqual({
      actionId: 'act-send',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    expect(chat?.status).toBe('streaming');
    expect(chat?.streamingMessage).toEqual({ role: 'assistant', content: 'Follow ' });

    // Follow-up send() completes cleanly with exact unmerged message text.
    await act(async () => {
      sseTurn2.push({ type: 'message.delta', text: 'up answer.' });
      sseTurn2.push({
        type: 'turn.completed',
        turnId: 't-send-2',
        usage: { tokensIn: 1, tokensOut: 2 },
        cost: 0,
      });
      sseTurn2.close();
      await send2Promise;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.pendingConfirmation).toBeNull();
    expect(chat?.lastConfirmResult?.actionId).toBe('act-send');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'delete record' },
      { role: 'assistant', content: 'Deleted.', inScope: undefined, refusalReason: null },
      { role: 'user', content: 'follow up question' },
      { role: 'assistant', content: 'Follow up answer.', inScope: undefined, refusalReason: null },
    ]);
  });

  it('preserves newer pendingConfirmation A2 and its status when an older A1 confirmation resolves or fails late', async () => {
    const sseTurn1 = createControlledSseStream();
    let resolveConfirmA1: ((res: Response) => void) | undefined;
    const confirmA1PromiseResponse = new Promise<Response>((resolve) => {
      resolveConfirmA1 = resolve;
    });
    const sseTurn2 = createControlledSseStream();
    let resolveConfirmA2Error: ((res: Response) => void) | undefined;
    const confirmA2ErrorPromiseResponse = new Promise<Response>((resolve) => {
      resolveConfirmA2Error = resolve;
    });
    const sseTurn3 = createControlledSseStream();

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseTurn1.response)
        .mockReturnValueOnce(confirmA1PromiseResponse)
        .mockResolvedValueOnce(sseTurn2.response)
        .mockReturnValueOnce(confirmA2ErrorPromiseResponse)
        .mockResolvedValueOnce(sseTurn3.response),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-scoped-confirm',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    // Turn 1 proposes A1.
    await act(async () => {
      const p1 = chat?.send('propose A1');
      await Promise.resolve();
      sseTurn1.push({
        type: 'confirmation_required',
        actionId: 'A1',
        capabilityName: 'capA1',
        confirmationMessage: 'Approve A1?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A1',
      });
      sseTurn1.close();
      await p1;
    });
    expect(chat?.pendingConfirmation?.actionId).toBe('A1');

    // Start confirming A1, then send a follow-up turn that proposes A2 before A1 resolves.
    let confirmA1Call: Promise<void> | undefined;
    await act(async () => {
      confirmA1Call = chat?.confirm('A1');
      await Promise.resolve();
      const p2 = chat?.send('propose A2');
      await Promise.resolve();
      sseTurn2.push({ type: 'message.delta', text: 'Need approval for A2.' });
      sseTurn2.push({
        type: 'confirmation_required',
        actionId: 'A2',
        capabilityName: 'capA2',
        confirmationMessage: 'Approve A2?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A2',
      });
      sseTurn2.close();
      await p2;
    });

    expect(chat?.pendingConfirmation?.actionId).toBe('A2');
    expect(chat?.status).toBe('awaiting_confirmation');

    // A1 now resolves late with confirmation.resolved + message.delta + turn.completed.
    const sseConfirmA1 = createControlledSseStream();
    sseConfirmA1.push({
      type: 'confirmation.resolved',
      actionId: 'A1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    sseConfirmA1.push({ type: 'message.delta', text: 'Late A1 text.' });
    sseConfirmA1.push({
      type: 'turn.completed',
      turnId: 't-confirm-A1',
      usage: { tokensIn: 1, tokensOut: 2 },
      cost: 0,
    });
    sseConfirmA1.close();

    await act(async () => {
      resolveConfirmA1?.(sseConfirmA1.response);
      await confirmA1Call;
    });

    // A2 MUST remain pending and awaiting_confirmation; A1's text MUST NOT merge into A2's turn.
    expect(chat?.pendingConfirmation?.actionId).toBe('A2');
    expect(chat?.status).toBe('awaiting_confirmation');
    expect(chat?.lastConfirmResult).toEqual({
      actionId: 'A1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'propose A1' },
      { role: 'assistant', content: 'Late A1 text.', inScope: undefined, refusalReason: null },
      { role: 'user', content: 'propose A2' },
      { role: 'assistant', content: 'Need approval for A2.' },
    ]);

    // Also verify a late HTTP error response for A2 does NOT clear a newer pending A3.
    let confirmA2Call: Promise<void> | undefined;
    await act(async () => {
      confirmA2Call = chat?.confirm('A2');
      await Promise.resolve();
      const p3 = chat?.send('propose A3');
      await Promise.resolve();
      sseTurn3.push({
        type: 'confirmation_required',
        actionId: 'A3',
        capabilityName: 'capA3',
        confirmationMessage: 'Approve A3?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A3',
      });
      sseTurn3.close();
      await p3;
    });

    expect(chat?.pendingConfirmation?.actionId).toBe('A3');
    expect(chat?.status).toBe('awaiting_confirmation');

    await act(async () => {
      resolveConfirmA2Error?.(new Response('server error', { status: 500 }));
      await confirmA2Call;
    });

    expect(chat?.pendingConfirmation?.actionId).toBe('A3');
    expect(chat?.status).toBe('awaiting_confirmation');
  });

  it('lets extraBody override turn fields without leaking Session A history under session B', async () => {
    const sseA1 = createControlledSseStream();
    const sseA2 = createControlledSseStream();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sseA1.response)
      .mockResolvedValueOnce(sseA2.response);
    vi.stubGlobal('fetch', fetchMock);

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-A',
        audience: 'user',
        locale: 'en',
        persistence: 'client',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      const p1 = chat?.send('secret in session A');
      await Promise.resolve();
      sseA1.push({ type: 'message.delta', text: 'secret reply A' });
      sseA1.push({
        type: 'turn.completed',
        turnId: 't-extra-1',
        usage: { tokensIn: 1, tokensOut: 2 },
        cost: 0,
      });
      sseA1.close();
      await p1;
    });

    // A session named in extraBody is the turn's session: session A's history stays out of it.
    await act(async () => {
      const p2 = chat?.send('follow up', {
        extraBody: {
          sessionId: 'B',
          audience: 'staff',
          locale: 'fr',
          customField: 'preserved',
        },
      });
      await Promise.resolve();
      sseA2.push({ type: 'message.delta', text: 'ok' });
      sseA2.push({
        type: 'turn.completed',
        turnId: 't-extra-2',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sseA2.close();
      await p2;
    });

    const body2 = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(body2).toMatchObject({
      sessionId: 'B',
      audience: 'staff',
      locale: 'fr',
      userMessage: 'follow up',
      customField: 'preserved',
    });
    expect(JSON.stringify(body2)).not.toContain('session A');
  });

  it('resets session state and excludes Session A from clientHistory when send() targets a different sessionId', async () => {
    const sseA = createControlledSseStream();
    const sseB = createControlledSseStream();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sseA.response)
      .mockResolvedValueOnce(sseB.response);
    vi.stubGlobal('fetch', fetchMock);

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-A',
        audience: 'user',
        locale: 'en',
        persistence: 'client',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    // Complete a turn in Session A with notices and pending confirmation.
    await act(async () => {
      const pA = chat?.send('secret message in A');
      await Promise.resolve();
      sseA.push({ type: 'notice', code: 'chat.info', message: 'Notice from A' });
      sseA.push({ type: 'message.delta', text: 'Secret reply in A' });
      sseA.push({
        type: 'confirmation_required',
        actionId: 'act-cross-A',
        capabilityName: 'capA',
        confirmationMessage: 'Confirm A?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-cross-A',
      });
      sseA.close();
      await pA;
    });

    expect(chat?.messages).toHaveLength(2);
    expect(chat?.notices).toHaveLength(1);
    expect(chat?.pendingConfirmation?.actionId).toBe('act-cross-A');

    // Call send('hi B', { sessionId: 'B' }) directly without first changing sessionId prop.
    await act(async () => {
      const pB = chat?.send('hi B', { sessionId: 'B' });
      await Promise.resolve();
      sseB.push({ type: 'message.delta', text: 'Reply for B' });
      sseB.push({
        type: 'turn.completed',
        turnId: 't-cross-B',
        usage: { tokensIn: 1, tokensOut: 2 },
        cost: 0,
      });
      sseB.close();
      await pB;
    });

    // POST body for Session B MUST contain ZERO messages from Session A!
    const bodyB = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));
    expect(bodyB.sessionId).toBe('B');
    expect(bodyB.clientHistory).toEqual([{ role: 'user', content: 'hi B' }]);

    // Session A's messages, notices, and confirmation MUST be completely cleared!
    expect(chat?.notices).toEqual([]);
    expect(chat?.pendingConfirmation).toBeNull();
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'hi B' },
      { role: 'assistant', content: 'Reply for B', inScope: undefined, refusalReason: null },
    ]);
  });

  it('never exposes Session A text even on the very first committed render when sessionId prop switches from A to B', async () => {
    const sseA = createControlledSseStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(sseA.response));

    let chat: ReturnType<typeof useChat> | undefined;
    const committedTextsBySession: Array<{ sessionId: string; domText: string }> = [];
    const renderSnapshotsBySession: Array<{ sessionId: string; contents: string[] }> = [];

    function Host({ sessionId }: { sessionId: string }) {
      chat = useChat({
        chatName: 'help',
        sessionId,
        audience: 'user',
        locale: 'en',
      });
      renderSnapshotsBySession.push({
        sessionId,
        contents: chat.messages.map((m) => m.content),
      });
      return createElement(ChatMessages, {
        messages: chat.committedMessages,
        streamingMessage: chat.streamingMessage,
      });
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        createElement(
          Profiler,
          {
            id: 'session-switch-profiler',
            onRender: () => {
              committedTextsBySession.push({
                sessionId: 'sess-A',
                domText: container?.textContent ?? '',
              });
            },
          },
          createElement(Host, { sessionId: 'sess-A' }),
        ),
      );
    });

    await act(async () => {
      const p = chat?.send('TOP-SECRET-SESSION-A');
      await Promise.resolve();
      sseA.push({ type: 'message.delta', text: 'CONFIDENTIAL-REPLY-A' });
      sseA.push({
        type: 'turn.completed',
        turnId: 't-secret-A',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sseA.close();
      await p;
    });

    expect(container.textContent).toContain('TOP-SECRET-SESSION-A');
    expect(container.textContent).toContain('CONFIDENTIAL-REPLY-A');

    // Clear recorded snapshots right before switching sessionId prop A -> B.
    committedTextsBySession.length = 0;
    renderSnapshotsBySession.length = 0;

    await act(async () => {
      root?.render(
        createElement(
          Profiler,
          {
            id: 'session-switch-profiler',
            onRender: () => {
              committedTextsBySession.push({
                sessionId: 'sess-B',
                domText: container?.textContent ?? '',
              });
            },
          },
          createElement(Host, { sessionId: 'sess-B' }),
        ),
      );
    });

    // At least one render and commit occurred for sess-B, and NOT A SINGLE ONE
    // exposed Session A's text!
    expect(renderSnapshotsBySession.length).toBeGreaterThanOrEqual(1);
    expect(committedTextsBySession.length).toBeGreaterThanOrEqual(1);
    for (const snap of renderSnapshotsBySession) {
      expect(snap.sessionId).toBe('sess-B');
      expect(snap.contents).toEqual([]);
    }
    for (const commit of committedTextsBySession) {
      expect(commit.domText).not.toContain('TOP-SECRET-SESSION-A');
      expect(commit.domText).not.toContain('CONFIDENTIAL-REPLY-A');
    }
  });

  it('handles synchronous requestAnimationFrame stubs without TDZ ReferenceError or stalled flushes', async () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const sse = createControlledSseStream();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(sse.response));

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-sync-raf',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    let caughtError: unknown;
    let sendPromise: Promise<void> | undefined;
    await act(async () => {
      sendPromise = chat?.send('sync raf test').catch((err) => {
        caughtError = err;
      });
      await Promise.resolve();
    });

    await act(async () => {
      sse.push({ type: 'message.delta', text: 'First ' });
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(chat?.streamingMessage?.content).toBe('First ');

    // A second delta MUST also flush cleanly (proving cancelScheduledFlush was not left stuck).
    await act(async () => {
      sse.push({ type: 'message.delta', text: 'Second!' });
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(chat?.streamingMessage?.content).toBe('First Second!');

    await act(async () => {
      sse.push({
        type: 'turn.completed',
        turnId: 't-sync-raf',
        usage: { tokensIn: 1, tokensOut: 2 },
        cost: 0,
      });
      sse.close();
      await sendPromise;
    });

    expect(caughtError).toBeUndefined();
    expect(chat?.status).toBe('idle');
    expect(chat?.streamingMessage).toBeNull();
    expect(chat?.messages.at(-1)?.content).toBe('First Second!');
  });

  it('never renders Session A private messages under Session B during an interrupted React startTransition', async () => {
    const sseA = createControlledSseStream();
    const sseB = createControlledSseStream();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(sseA.response).mockResolvedValueOnce(sseB.response),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    let activeSessionProp = 'A';
    const renderSnapshotsForB: Array<{ contents: string[]; status: string }> = [];
    const committedDomTextsForB: string[] = [];

    function Host({ sessionId }: { sessionId: string }) {
      chat = useChat({
        chatName: 'help',
        sessionId,
        audience: 'user',
        locale: 'en',
      });
      if (sessionId === 'B') {
        renderSnapshotsForB.push({
          contents: chat.messages.map((m) => m.content),
          status: chat.status,
        });
      }
      return createElement(ChatMessages, {
        messages: chat.committedMessages,
        streamingMessage: chat.streamingMessage,
      });
    }

    const renderWithProfiler = (sessionId: string) => {
      activeSessionProp = sessionId;
      root?.render(
        createElement(
          Profiler,
          {
            id: 'transition-session-profiler',
            onRender: () => {
              if (activeSessionProp === 'B') {
                committedDomTextsForB.push(container?.textContent ?? '');
              }
            },
          },
          createElement(Host, { sessionId }),
        ),
      );
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      renderWithProfiler('A');
    });

    await act(async () => {
      const pA = chat?.send('PRIVATE-MSG-A');
      await Promise.resolve();
      sseA.push({ type: 'message.delta', text: 'PRIVATE-REPLY-A' });
      sseA.push({
        type: 'turn.completed',
        turnId: 't-trans-A',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sseA.close();
      await pA;
    });

    expect(container.textContent).toContain('PRIVATE-MSG-A');
    expect(container.textContent).toContain('PRIVATE-REPLY-A');

    // Start a cross-session send inside startTransition, then immediately force
    // an urgent prop update to sessionId="B" before the transition commits.
    let sendBPromise: Promise<void> | undefined;
    await act(async () => {
      startTransition(() => {
        sendBPromise = chat?.send('hello B', { sessionId: 'B' });
      });
      flushSync(() => {
        renderWithProfiler('B');
      });
      await Promise.resolve();
    });

    expect(renderSnapshotsForB.length).toBeGreaterThanOrEqual(1);
    expect(committedDomTextsForB.length).toBeGreaterThanOrEqual(1);
    // The urgent flushSync render occurs before the transition commits, so the
    // first render for Session B must synchronously show empty state rather
    // than Session A's private messages.
    expect(renderSnapshotsForB[0]?.contents).toEqual([]);
    for (const snap of renderSnapshotsForB) {
      expect(snap.contents.join(' ')).not.toContain('PRIVATE-MSG-A');
      expect(snap.contents.join(' ')).not.toContain('PRIVATE-REPLY-A');
    }
    for (const domText of committedDomTextsForB) {
      expect(domText).not.toContain('PRIVATE-MSG-A');
      expect(domText).not.toContain('PRIVATE-REPLY-A');
    }

    // Session B's in-flight stream should still complete cleanly.
    await act(async () => {
      sseB.push({ type: 'message.delta', text: 'Reply for B' });
      sseB.push({
        type: 'turn.completed',
        turnId: 't-trans-B',
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sseB.close();
      await sendBPromise;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'hello B' },
      { role: 'assistant', content: 'Reply for B', inScope: undefined, refusalReason: null },
    ]);
  });

  it('preserves late /confirm reply and transitions to idle when a follow-up send() fails with HTTP 409 chat.session_busy', async () => {
    const sseTurn1 = createControlledSseStream();
    let resolveConfirm: ((res: Response) => void) | undefined;
    const confirmResponsePromise = new Promise<Response>((resolve) => {
      resolveConfirm = resolve;
    });

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseTurn1.response)
        .mockReturnValueOnce(confirmResponsePromise)
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ code: 'chat.session_busy' }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          }),
        ),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-confirm-409-reply',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      const p = chat?.send('delete item');
      await Promise.resolve();
      sseTurn1.push({
        type: 'confirmation_required',
        actionId: 'A1',
        capabilityName: 'deleteItem',
        confirmationMessage: 'Delete item?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A1',
      });
      sseTurn1.close();
      await p;
    });

    // Confirm A1, then fire a follow-up send() that receives HTTP 409 chat.session_busy.
    let confirmPromise: Promise<void> | undefined;
    await act(async () => {
      confirmPromise = chat?.confirm('A1');
      await Promise.resolve();
      await chat?.send('too early follow up');
    });

    expect(chat?.status).toBe('error');

    // Late /confirm stream emits reply text, confirmation.resolved, and turn.completed.
    const sseConfirm = createControlledSseStream();
    sseConfirm.push({ type: 'message.delta', text: 'Record deleted.' });
    sseConfirm.push({
      type: 'confirmation.resolved',
      actionId: 'A1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    sseConfirm.push({
      type: 'turn.completed',
      turnId: 't-confirm-409',
      usage: { tokensIn: 1, tokensOut: 2 },
      cost: 0,
    });
    sseConfirm.close();

    await act(async () => {
      resolveConfirm?.(sseConfirm.response);
      await confirmPromise;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.pendingConfirmation).toBeNull();
    expect(chat?.lastConfirmResult?.actionId).toBe('A1');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'delete item' },
      { role: 'assistant', content: 'Record deleted.', inScope: undefined, refusalReason: null },
      { role: 'user', content: 'too early follow up' },
    ]);
  });

  it('applies nested confirmation_required (A2) from late /confirm when a follow-up send() fails with HTTP 409 chat.session_busy', async () => {
    const sseTurn1 = createControlledSseStream();
    let resolveConfirm: ((res: Response) => void) | undefined;
    const confirmResponsePromise = new Promise<Response>((resolve) => {
      resolveConfirm = resolve;
    });

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseTurn1.response)
        .mockReturnValueOnce(confirmResponsePromise)
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ code: 'chat.session_busy' }), {
            status: 409,
            headers: { 'content-type': 'application/json' },
          }),
        ),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-confirm-409-nested',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      const p = chat?.send('run two-step flow');
      await Promise.resolve();
      sseTurn1.push({
        type: 'confirmation_required',
        actionId: 'A1',
        capabilityName: 'stepOne',
        confirmationMessage: 'Approve step 1?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A1',
      });
      sseTurn1.close();
      await p;
    });

    let confirmPromise: Promise<void> | undefined;
    await act(async () => {
      confirmPromise = chat?.confirm('A1');
      await Promise.resolve();
      await chat?.send('status?');
    });

    expect(chat?.status).toBe('error');

    // Late /confirm stream resolves A1 and requests nested approval A2.
    const sseConfirm = createControlledSseStream();
    sseConfirm.push({
      type: 'confirmation.resolved',
      actionId: 'A1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    sseConfirm.push({ type: 'message.delta', text: 'Step 1 done. Approve step 2?' });
    sseConfirm.push({
      type: 'confirmation_required',
      actionId: 'A2',
      capabilityName: 'stepTwo',
      confirmationMessage: 'Approve step 2?',
      expiresAt: '2099-01-01T00:00:00Z',
      inputSchemaHash: 'hash-A2',
    });
    sseConfirm.close();

    await act(async () => {
      resolveConfirm?.(sseConfirm.response);
      await confirmPromise;
    });

    expect(chat?.lastConfirmResult?.actionId).toBe('A1');
    expect(chat?.pendingConfirmation?.actionId).toBe('A2');
    expect(chat?.pendingConfirmation?.capabilityName).toBe('stepTwo');
    expect(chat?.status).toBe('awaiting_confirmation');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'run two-step flow' },
      { role: 'assistant', content: 'Step 1 done. Approve step 2?' },
      { role: 'user', content: 'status?' },
    ]);
  });

  it('keeps interleaved /confirm reply and follow-up send() reply as separate assistant messages without concatenating', async () => {
    const sseTurn1 = createControlledSseStream();
    let resolveConfirm: ((res: Response) => void) | undefined;
    const confirmResponsePromise = new Promise<Response>((resolve) => {
      resolveConfirm = resolve;
    });
    const sseTurn2 = createControlledSseStream();

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseTurn1.response)
        .mockReturnValueOnce(confirmResponsePromise)
        .mockResolvedValueOnce(sseTurn2.response),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-confirm-no-merge',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      const p1 = chat?.send('trigger A1');
      await Promise.resolve();
      sseTurn1.push({
        type: 'confirmation_required',
        actionId: 'A1',
        capabilityName: 'doAction',
        confirmationMessage: 'Approve?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A1',
      });
      sseTurn1.close();
      await p1;
    });

    let confirmPromise: Promise<void> | undefined;
    let send2Promise: Promise<void> | undefined;
    await act(async () => {
      confirmPromise = chat?.confirm('A1');
      await Promise.resolve();
      send2Promise = chat?.send('ask something else');
      await Promise.resolve();
    });

    // Interleave chunks from both streams.
    const sseConfirm = createControlledSseStream();
    await act(async () => {
      resolveConfirm?.(sseConfirm.response);
      await Promise.resolve();
      sseTurn2.push({ type: 'message.delta', text: 'New ' });
      sseConfirm.push({ type: 'message.delta', text: 'Confirm ' });
      await new Promise((r) => setTimeout(r, 25));
    });

    expect(chat?.streamingMessage).toEqual({ role: 'assistant', content: 'New ' });

    await act(async () => {
      sseConfirm.push({ type: 'message.delta', text: 'reply' });
      sseConfirm.push({
        type: 'confirmation.resolved',
        actionId: 'A1',
        decision: 'confirm',
        pendingStatus: 'confirmed',
        executionStatus: 'succeeded',
      });
      sseConfirm.push({
        type: 'turn.completed',
        turnId: 't-confirm-sep',
        usage: { tokensIn: 1, tokensOut: 2 },
        cost: 0,
      });
      sseConfirm.close();
      await confirmPromise;
    });

    // Newer turn's streamingMessage must remain untouched while confirm reply commits separately.
    expect(chat?.status).toBe('streaming');
    expect(chat?.streamingMessage).toEqual({ role: 'assistant', content: 'New ' });

    await act(async () => {
      sseTurn2.push({ type: 'message.delta', text: 'reply' });
      sseTurn2.push({
        type: 'turn.completed',
        turnId: 't-new-sep',
        usage: { tokensIn: 1, tokensOut: 2 },
        cost: 0,
      });
      sseTurn2.close();
      await send2Promise;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'trigger A1' },
      { role: 'assistant', content: 'Confirm reply', inScope: undefined, refusalReason: null },
      { role: 'user', content: 'ask something else' },
      { role: 'assistant', content: 'New reply', inScope: undefined, refusalReason: null },
    ]);
    const assistantMessages = chat?.messages.filter((m) => m.role === 'assistant') ?? [];
    expect(assistantMessages.map((m) => m.content)).toEqual(['Confirm reply', 'New reply']);
    for (const msg of assistantMessages) {
      expect(msg.content).not.toContain('Confirm replyNew');
      expect(msg.content).not.toContain('New Confirm');
    }
  });

  it('keeps /confirm reply separate and ordered when /confirm finishes BEFORE newer send() first delta', async () => {
    const sseTurn1 = createControlledSseStream();
    let resolveConfirm: ((res: Response) => void) | undefined;
    const confirmResponsePromise = new Promise<Response>((resolve) => {
      resolveConfirm = resolve;
    });
    const sseTurn2 = createControlledSseStream();

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseTurn1.response)
        .mockReturnValueOnce(confirmResponsePromise)
        .mockResolvedValueOnce(sseTurn2.response),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-confirm-before-delta',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      const p1 = chat?.send('delete item');
      await Promise.resolve();
      sseTurn1.push({
        type: 'confirmation_required',
        actionId: 'A1',
        capabilityName: 'deleteItem',
        confirmationMessage: 'Delete item?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A1',
      });
      sseTurn1.close();
      await p1;
    });

    let confirmPromise: Promise<void> | undefined;
    let send2Promise: Promise<void> | undefined;
    await act(async () => {
      confirmPromise = chat?.confirm('A1');
      await Promise.resolve();
      send2Promise = chat?.send('ask off topic');
      await Promise.resolve();
    });

    // /confirm finishes COMPLETELY BEFORE sseTurn2 emits its first delta!
    const sseConfirm = createControlledSseStream();
    sseConfirm.push({ type: 'message.delta', text: 'Confirmed.' });
    sseConfirm.push({
      type: 'confirmation.resolved',
      actionId: 'A1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    sseConfirm.push({
      type: 'turn.completed',
      turnId: 't-confirm-first',
      inScope: true,
      refusalReason: null,
      usage: { tokensIn: 1, tokensOut: 2 },
      cost: 0,
    });
    sseConfirm.close();

    await act(async () => {
      resolveConfirm?.(sseConfirm.response);
      await confirmPromise;
    });

    // Newer send() is still streaming; confirm reply sits chronologically before the newer user message.
    expect(chat?.status).toBe('streaming');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'delete item' },
      { role: 'assistant', content: 'Confirmed.', inScope: true, refusalReason: null },
      { role: 'user', content: 'ask off topic' },
    ]);

    // Now newer send() emits its first delta and completes with distinct metadata.
    await act(async () => {
      sseTurn2.push({ type: 'message.delta', text: 'New reply.' });
      sseTurn2.push({
        type: 'turn.completed',
        turnId: 't-send2-after-confirm',
        inScope: false,
        refusalReason: 'off_topic',
        usage: { tokensIn: 1, tokensOut: 2 },
        cost: 0,
      });
      sseTurn2.close();
      await send2Promise;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'delete item' },
      { role: 'assistant', content: 'Confirmed.', inScope: true, refusalReason: null },
      { role: 'user', content: 'ask off topic' },
      { role: 'assistant', content: 'New reply.', inScope: false, refusalReason: 'off_topic' },
    ]);
  });

  it('does not overwrite /confirm reply metadata when /confirm finishes BEFORE newer send() textless turn.completed', async () => {
    const sseTurn1 = createControlledSseStream();
    let resolveConfirm: ((res: Response) => void) | undefined;
    const confirmResponsePromise = new Promise<Response>((resolve) => {
      resolveConfirm = resolve;
    });
    const sseTurn2 = createControlledSseStream();

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseTurn1.response)
        .mockReturnValueOnce(confirmResponsePromise)
        .mockResolvedValueOnce(sseTurn2.response),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-confirm-before-textless',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      const p1 = chat?.send('delete item');
      await Promise.resolve();
      sseTurn1.push({
        type: 'confirmation_required',
        actionId: 'A1',
        capabilityName: 'deleteItem',
        confirmationMessage: 'Delete item?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A1',
      });
      sseTurn1.close();
      await p1;
    });

    let confirmPromise: Promise<void> | undefined;
    let send2Promise: Promise<void> | undefined;
    await act(async () => {
      confirmPromise = chat?.confirm('A1');
      await Promise.resolve();
      send2Promise = chat?.send('off topic prompt');
      await Promise.resolve();
    });

    // /confirm finishes first with inScope: true, refusalReason: null.
    const sseConfirm = createControlledSseStream();
    sseConfirm.push({ type: 'message.delta', text: 'Confirmed.' });
    sseConfirm.push({
      type: 'confirmation.resolved',
      actionId: 'A1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    sseConfirm.push({
      type: 'turn.completed',
      turnId: 't-confirm-meta',
      inScope: true,
      refusalReason: null,
      usage: { tokensIn: 1, tokensOut: 2 },
      cost: 0,
    });
    sseConfirm.close();

    await act(async () => {
      resolveConfirm?.(sseConfirm.response);
      await confirmPromise;
    });

    // Newer send() completes with a textless turn.completed carrying refusal metadata.
    await act(async () => {
      sseTurn2.push({
        type: 'turn.completed',
        turnId: 't-send2-textless',
        inScope: false,
        refusalReason: 'off_topic',
        usage: { tokensIn: 1, tokensOut: 0 },
        cost: 0,
      });
      sseTurn2.close();
      await send2Promise;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'delete item' },
      { role: 'assistant', content: 'Confirmed.', inScope: true, refusalReason: null },
      { role: 'user', content: 'off topic prompt' },
    ]);
  });

  it('updates pre-superseded /confirm message metadata and late deltas when text arrived before send() superseded it', async () => {
    const sseTurn1 = createControlledSseStream();
    const sseConfirm = createControlledSseStream();
    const sseTurn2 = createControlledSseStream();

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseTurn1.response)
        .mockResolvedValueOnce(sseConfirm.response)
        .mockResolvedValueOnce(sseTurn2.response),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-confirm-presuperseded-meta',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      const p1 = chat?.send('run action');
      await Promise.resolve();
      sseTurn1.push({
        type: 'confirmation_required',
        actionId: 'A1',
        capabilityName: 'doAction',
        confirmationMessage: 'Approve?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A1',
      });
      sseTurn1.close();
      await p1;
    });

    let confirmPromise: Promise<void> | undefined;
    await act(async () => {
      confirmPromise = chat?.confirm('A1');
      await Promise.resolve();
      // Confirm emits initial text BEFORE send() supersedes it.
      sseConfirm.push({ type: 'message.delta', text: 'Confirmed ' });
      await new Promise((r) => setTimeout(r, 25));
    });

    expect(chat?.streamingMessage).toEqual({ role: 'assistant', content: 'Confirmed ' });

    // Newer send() supersedes /confirm, committing 'Confirmed ' right before the new user message.
    let send2Promise: Promise<void> | undefined;
    await act(async () => {
      send2Promise = chat?.send('next question');
      await Promise.resolve();
    });

    // Confirm finishes after being superseded with remaining text + turn.completed metadata.
    await act(async () => {
      sseConfirm.push({ type: 'message.delta', text: 'and done.' });
      sseConfirm.push({
        type: 'confirmation.resolved',
        actionId: 'A1',
        decision: 'confirm',
        pendingStatus: 'confirmed',
        executionStatus: 'succeeded',
      });
      sseConfirm.push({
        type: 'turn.completed',
        turnId: 't-confirm-pre',
        inScope: true,
        refusalReason: null,
        usage: { tokensIn: 1, tokensOut: 3 },
        cost: 0,
      });
      sseConfirm.close();
      await confirmPromise;
    });

    // Newer turn replies cleanly.
    await act(async () => {
      sseTurn2.push({ type: 'message.delta', text: 'Answer.' });
      sseTurn2.push({
        type: 'turn.completed',
        turnId: 't-send2-pre',
        inScope: true,
        refusalReason: null,
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sseTurn2.close();
      await send2Promise;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'run action' },
      { role: 'assistant', content: 'Confirmed and done.', inScope: true, refusalReason: null },
      { role: 'user', content: 'next question' },
      { role: 'assistant', content: 'Answer.', inScope: true, refusalReason: null },
    ]);
  });

  it('replaces the text of a pre-superseded /confirm reply and keeps its client actions', async () => {
    const sseTurn1 = createControlledSseStream();
    const sseConfirm = createControlledSseStream();
    const sseTurn2 = createControlledSseStream();

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseTurn1.response)
        .mockResolvedValueOnce(sseConfirm.response)
        .mockResolvedValueOnce(sseTurn2.response),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-confirm-presuperseded-replaced',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      const p1 = chat?.send('run action');
      await Promise.resolve();
      sseTurn1.push({
        type: 'confirmation_required',
        actionId: 'A1',
        capabilityName: 'doAction',
        confirmationMessage: 'Approve?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A1',
      });
      sseTurn1.close();
      await p1;
    });

    let confirmPromise: Promise<void> | undefined;
    await act(async () => {
      confirmPromise = chat?.confirm('A1');
      await Promise.resolve();
      // Confirm emits initial text BEFORE send() supersedes it.
      sseConfirm.push({ type: 'message.delta', text: 'Confirmed ' });
      await new Promise((r) => setTimeout(r, 25));
    });

    expect(chat?.streamingMessage).toEqual({ role: 'assistant', content: 'Confirmed ' });

    // Newer send() supersedes /confirm, committing 'Confirmed ' right before the new user message.
    let send2Promise: Promise<void> | undefined;
    await act(async () => {
      send2Promise = chat?.send('next question');
      await Promise.resolve();
    });

    // Confirm finishes after being superseded with remaining text + turn.completed metadata.
    await act(async () => {
      sseConfirm.push({ type: 'message.delta', text: 'and done.' });
      sseConfirm.push({ type: 'message.replaced', text: 'Checked reply', code: 'app.rewritten' });
      sseConfirm.push({
        type: 'confirmation.resolved',
        actionId: 'A1',
        decision: 'confirm',
        pendingStatus: 'confirmed',
        executionStatus: 'succeeded',
      });
      sseConfirm.push({
        type: 'turn.completed',
        turnId: 't-confirm-pre',
        inScope: true,
        refusalReason: null,
        clientActions: [{ kind: 'open' }],
        usage: { tokensIn: 1, tokensOut: 3 },
        cost: 0,
      });
      sseConfirm.close();
      await confirmPromise;
    });

    // Newer turn replies cleanly.
    await act(async () => {
      sseTurn2.push({ type: 'message.delta', text: 'Answer.' });
      sseTurn2.push({
        type: 'turn.completed',
        turnId: 't-send2-pre',
        inScope: true,
        refusalReason: null,
        usage: { tokensIn: 1, tokensOut: 1 },
        cost: 0,
      });
      sseTurn2.close();
      await send2Promise;
    });

    expect(chat?.status).toBe('idle');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'run action' },
      {
        role: 'assistant',
        content: 'Checked reply',
        replacedCode: 'app.rewritten',
        inScope: true,
        refusalReason: null,
        clientActions: [{ kind: 'open' }],
      },
      { role: 'user', content: 'next question' },
      { role: 'assistant', content: 'Answer.', inScope: true, refusalReason: null },
    ]);
  });

  it('settles to awaiting_confirmation when nested A2 arrives from /confirm FIRST and follow-up send() subsequently returns HTTP 409', async () => {
    const sseTurn1 = createControlledSseStream();
    let resolveConfirm: ((res: Response) => void) | undefined;
    const confirmResponsePromise = new Promise<Response>((resolve) => {
      resolveConfirm = resolve;
    });
    let resolveSend2: ((res: Response) => void) | undefined;
    const send2ResponsePromise = new Promise<Response>((resolve) => {
      resolveSend2 = resolve;
    });

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(sseTurn1.response)
        .mockReturnValueOnce(confirmResponsePromise)
        .mockReturnValueOnce(send2ResponsePromise),
    );

    let chat: ReturnType<typeof useChat> | undefined;
    function Host() {
      chat = useChat({
        chatName: 'help',
        sessionId: 'sess-confirm-a2-before-409',
        audience: 'user',
        locale: 'en',
      });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(createElement(Host));
    });

    await act(async () => {
      const p1 = chat?.send('run two-step flow');
      await Promise.resolve();
      sseTurn1.push({
        type: 'confirmation_required',
        actionId: 'A1',
        capabilityName: 'stepOne',
        confirmationMessage: 'Approve step 1?',
        expiresAt: '2099-01-01T00:00:00Z',
        inputSchemaHash: 'hash-A1',
      });
      sseTurn1.close();
      await p1;
    });

    // Confirm A1, then fire a follow-up send() that remains in flight while /confirm returns A2.
    let confirmPromise: Promise<void> | undefined;
    let send2Promise: Promise<void> | undefined;
    await act(async () => {
      confirmPromise = chat?.confirm('A1');
      await Promise.resolve();
      send2Promise = chat?.send('status?');
      await Promise.resolve();
    });

    // /confirm finishes FIRST with confirmation.resolved(A1) + nested confirmation_required(A2).
    const sseConfirm = createControlledSseStream();
    sseConfirm.push({
      type: 'confirmation.resolved',
      actionId: 'A1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    });
    sseConfirm.push({ type: 'message.delta', text: 'Step 1 done. Approve step 2?' });
    sseConfirm.push({
      type: 'confirmation_required',
      actionId: 'A2',
      capabilityName: 'stepTwo',
      confirmationMessage: 'Approve step 2?',
      expiresAt: '2099-01-01T00:00:00Z',
      inputSchemaHash: 'hash-A2',
    });
    sseConfirm.close();

    await act(async () => {
      resolveConfirm?.(sseConfirm.response);
      await confirmPromise;
    });

    // While send2 is still in flight, A2 is recorded and status stays streaming.
    expect(chat?.pendingConfirmation?.actionId).toBe('A2');
    expect(chat?.status).toBe('streaming');

    // THEN follow-up send() returns HTTP 409 chat.session_busy -> MUST settle to awaiting_confirmation, NOT error!
    await act(async () => {
      resolveSend2?.(
        new Response(JSON.stringify({ code: 'chat.session_busy' }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await send2Promise;
    });

    expect(chat?.lastConfirmResult?.actionId).toBe('A1');
    expect(chat?.pendingConfirmation?.actionId).toBe('A2');
    expect(chat?.pendingConfirmation?.capabilityName).toBe('stepTwo');
    expect(chat?.status).toBe('awaiting_confirmation');
    expect(chat?.messages).toEqual([
      { role: 'user', content: 'run two-step flow' },
      { role: 'assistant', content: 'Step 1 done. Approve step 2?' },
      { role: 'user', content: 'status?' },
    ]);
  });

  describe('pending action across requests', () => {
    const proposal = {
      type: 'confirmation_required',
      actionId: 'A1',
      capabilityName: 'doAction',
      confirmationMessage: 'Approve?',
      expiresAt: '2099-01-01T00:00:00Z',
      inputSchemaHash: 'hash-A1',
    };
    const resolved = {
      type: 'confirmation.resolved',
      actionId: 'A1',
      decision: 'confirm',
      pendingStatus: 'confirmed',
      executionStatus: 'succeeded',
    };
    const completed = {
      type: 'turn.completed',
      turnId: 't2',
      usage: { tokensIn: 1, tokensOut: 1 },
      cost: 0,
      inScope: true,
    };
    const failed = { type: 'turn.failed', code: 'chat.failed', message: 'Failed' };

    async function mountWithProposal() {
      const turn = createControlledSseStream();
      turn.push({ type: 'message.delta', text: 'Are you sure?' });
      turn.push(proposal);
      turn.close();
      const fetchMock = vi.fn().mockResolvedValueOnce(turn.response);
      vi.stubGlobal('fetch', fetchMock);
      let chat: ReturnType<typeof useChat>;
      function Host() {
        chat = useChat({ chatName: 'help', sessionId: 'sess', audience: 'user', locale: 'en' });
        return null;
      }

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => root?.render(createElement(Host)));
      await act(async () => chat.send('run action'));
      const current = () => chat;
      expect(current().status).toBe('awaiting_confirmation');
      return { current, fetchMock };
    }

    it('cancel() returns to idle without answering the proposal', async () => {
      const { current, fetchMock } = await mountWithProposal();
      act(() => current().cancel());
      expect(current().status).toBe('idle');
      expect(current().pendingConfirmation?.actionId).toBe('A1');
      expect(current().streamingMessage).toBeNull();
      expect(current().committedMessages.at(-1)?.content).toBe('Are you sure?');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['HTTP 500', 'error'],
      ['turn.failed', 'error'],
      ['network error', 'error'],
      ['truncated SSE', 'error'],
      ['turn.completed', 'idle'],
    ])('preserves the send outcome for %s with an older unanswered action', async (outcome, status) => {
      const { current, fetchMock } = await mountWithProposal();
      if (outcome === 'HTTP 500') {
        fetchMock.mockResolvedValueOnce(new Response(null, { status: 500 }));
      } else if (outcome === 'network error') {
        fetchMock.mockRejectedValueOnce(new TypeError('offline'));
      } else {
        const turn = createControlledSseStream();
        turn.push({ type: 'message.delta', text: 'Answer' });
        if (outcome !== 'truncated SSE') turn.push(outcome === 'turn.failed' ? failed : completed);
        turn.close();
        fetchMock.mockResolvedValueOnce(turn.response);
      }
      await act(async () => {
        const send = current().send('next');
        if (outcome === 'network error') await expect(send).rejects.toThrow('offline');
        else await send;
      });
      expect(current().status).toBe(status);
      expect(current().pendingConfirmation?.actionId).toBe('A1');
      expect(current().streamingMessage).toBeNull();
    });

    it.each([
      failed,
      completed,
    ])('prioritizes A2 arriving between $type and EOF', async (terminal) => {
      const { current, fetchMock } = await mountWithProposal();
      const confirm = createControlledSseStream();
      const turn = createControlledSseStream();
      fetchMock.mockResolvedValueOnce(confirm.response).mockResolvedValueOnce(turn.response);
      let confirming: Promise<void>;
      let sending: Promise<void>;
      await act(async () => {
        confirming = current().confirm();
        sending = current().send('next');
        turn.push(terminal);
      });
      expect(current().status).toBe(terminal.type === 'turn.failed' ? 'error' : 'idle');
      await act(async () => {
        confirm.push(resolved);
        confirm.push({ ...proposal, actionId: 'A2', inputSchemaHash: 'hash-A2' });
        confirm.close();
        await confirming;
      });
      expect(current().pendingConfirmation?.actionId).toBe('A2');
      await act(async () => {
        turn.close();
        await sending;
      });
      expect(current().pendingConfirmation?.actionId).toBe('A2');
      expect(current().status).toBe('awaiting_confirmation');
    });

    it('leaves the proposal intact when /confirm completes without reply text', async () => {
      const { current, fetchMock } = await mountWithProposal();
      const original = current().messages.at(-1);
      fetchMock.mockResolvedValueOnce(
        Response.json({
          events: [
            resolved,
            { type: 'source.added', source: { id: 'reply-only', origin: 'context' } },
            completed,
          ],
        }),
      );
      await act(async () => current().confirm());
      expect(current().status).toBe('idle');
      expect(current().messages.at(-1)).toBe(original);
      expect(current().messages).toHaveLength(2);
    });

    it.each([
      'before',
      'after',
    ])('keeps proposal and reply separate when the confirm delta arrives %s send()', async (order) => {
      const { current, fetchMock } = await mountWithProposal();
      const confirm = createControlledSseStream();
      const turn = createControlledSseStream();
      fetchMock.mockResolvedValueOnce(confirm.response).mockResolvedValueOnce(turn.response);
      const delta = { type: 'message.delta', text: 'Confirmed' };
      let confirming: Promise<void>;
      let sending: Promise<void>;
      await act(async () => {
        confirming = current().confirm();
        if (order === 'before') confirm.push(delta);
      });
      await act(async () => {
        sending = current().send('next');
        if (order === 'after') confirm.push(delta);
        confirm.push(resolved);
        confirm.push({ ...completed, turnId: 't-confirm' });
        confirm.close();
        await confirming;
      });
      await act(async () => {
        turn.push({ type: 'message.delta', text: 'Answer' });
        turn.push(completed);
        turn.close();
        await sending;
      });
      expect(current().messages).toEqual([
        { role: 'user', content: 'run action' },
        { role: 'assistant', content: 'Are you sure?' },
        { role: 'assistant', content: 'Confirmed', inScope: true, refusalReason: null },
        { role: 'user', content: 'next' },
        { role: 'assistant', content: 'Answer', inScope: true, refusalReason: null },
      ]);
    });

    it.each([
      'before',
      'after',
    ])('preserves a newer send turn.failed error when an older /confirm resolves %s EOF', async (order) => {
      const { current, fetchMock } = await mountWithProposal();
      const confirm = createControlledSseStream();
      const turn = createControlledSseStream();
      fetchMock.mockResolvedValueOnce(confirm.response).mockResolvedValueOnce(turn.response);

      let confirming: Promise<void>;
      let sending: Promise<void>;
      await act(async () => {
        confirming = current().confirm();
        sending = current().send('next');
        await Promise.resolve();
      });

      const finishConfirm = async () => {
        confirm.push({ type: 'message.delta', text: 'Confirmed' });
        confirm.push(resolved);
        confirm.push({ ...completed, turnId: 't-confirm' });
        confirm.close();
        await confirming;
      };

      await act(async () => {
        turn.push({ type: 'turn.failed', code: 'internal', message: 'model failed' });
        if (order === 'before') {
          await finishConfirm();
        }
        turn.close();
        await sending;
        if (order === 'after') {
          await finishConfirm();
        }
      });

      expect(current().status).toBe('error');
      expect(current().lastConfirmResult?.actionId).toBe('A1');
    });

    it.each([
      ['chat.pending_action_exists', JSON.stringify({ code: 'chat.pending_action_exists' })],
      ['application conflict', JSON.stringify({ code: 'order.already_cancelled' })],
      ['non-JSON 409 body', 'conflict'],
    ])('does not clear error status on late /confirm after non-busy HTTP 409 (%s)', async (_label, body) => {
      const { current, fetchMock } = await mountWithProposal();
      const confirm = createControlledSseStream();
      fetchMock.mockResolvedValueOnce(confirm.response).mockResolvedValueOnce(
        new Response(body, {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
      );

      let confirming: Promise<void>;
      await act(async () => {
        confirming = current().confirm();
        await Promise.resolve();
        await current().send('conflict send');
      });

      expect(current().status).toBe('error');

      await act(async () => {
        confirm.push({ type: 'message.delta', text: 'Confirmed' });
        confirm.push(resolved);
        confirm.push({ ...completed, turnId: 't-confirm-nonbusy' });
        confirm.close();
        await confirming;
      });

      expect(current().status).toBe('error');
      expect(current().lastConfirmResult?.actionId).toBe('A1');
    });
  });
});

describe('exported components', () => {
  it('are plain functions that show a message list changed in place', async () => {
    for (const component of [PublicChatInput, PublicChatMessages, PublicConfirmationDialog]) {
      expect(typeof component).toBe('function');
    }
    const host = document.createElement('div');
    const hostRoot = createRoot(host);
    const messages = [{ role: 'user' as const, content: 'one' }];
    const show = () => act(async () => hostRoot.render(createElement(PublicChatMessages, { messages })));
    await show();
    messages.push({ role: 'user', content: 'two' });
    if (messages[0]) messages[0].content = 'edited';
    await show();
    expect(host.textContent).toBe('editedtwo');
    await act(async () => hostRoot.unmount());
  });
});
