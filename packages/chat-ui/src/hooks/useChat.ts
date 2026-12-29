'use client';

import type { ChatEvent } from '@plumbus/chat';
// Value import MUST come from the dependency-free `/protocol` subpath: the
// package root reaches node:crypto and the @plumbus/core CLI, which a client
// bundle cannot resolve.
import { CHAT_CSRF_COOKIE_NAME, CHAT_CSRF_HEADER_NAME } from '@plumbus/chat/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { readChatStream } from '../client/event-stream.js';
import {
  applyChatEventsToStreamState,
  buildTurnRequestBody,
  commitStreamingMessage,
  initialChatStreamState,
  pushUserMessageToStreamState,
  type ChatStreamState,
  type ChatUiMessage,
  type ChatUiPendingConfirmation,
} from './useChat-helpers.js';

export type { ChatUiMessage } from './useChat-helpers.js';

const FRAME_FALLBACK_MS = 16;

const IMMEDIATE_FLUSH_EVENT_TYPES = new Set<string>([
  'turn.completed',
  'turn.failed',
  'confirmation_required',
  'confirmation.resolved',
  'session.created',
  'error',
]);

function scheduleFrame(cb: () => void): () => void {
  const canUseRaf =
    typeof requestAnimationFrame === 'function' &&
    typeof cancelAnimationFrame === 'function' &&
    (typeof document === 'undefined' || document.visibilityState !== 'hidden');

  if (canUseRaf) {
    let settled = false;
    const id = requestAnimationFrame(() => {
      if (settled) return;
      settled = true;
      cb();
    });
    return () => {
      if (!settled) {
        settled = true;
        cancelAnimationFrame(id);
      }
    };
  }

  let settled = false;
  const id = setTimeout(() => {
    if (settled) return;
    settled = true;
    cb();
  }, FRAME_FALLBACK_MS);
  return () => {
    if (!settled) {
      settled = true;
      clearTimeout(id);
    }
  };
}

function readCsrfCookie(): string | undefined {
  if (typeof document === 'undefined') return undefined;
  for (const part of document.cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === CHAT_CSRF_COOKIE_NAME) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export function useChat(args: {
  chatName: string;
  sessionId: string;
  audience: string;
  locale: string;
  persistence?: 'server' | 'client';
  turnUrl?: string;
  confirmUrl?: string;
}) {
  const { chatName, sessionId, audience, locale, persistence, turnUrl, confirmUrl } = args;
  const [state, setState] = useState<ChatStreamState>(initialChatStreamState);

  // Mirror latest state for synchronous callbacks (confirm/decline/send).
  const stateRef = useRef<ChatStreamState>(state);
  stateRef.current = state;

  // Cache combined `messages` array per (committedMessages, streamingMessage)
  // pair so consumers reading `useChat().messages` get referential stability
  // while `<ChatPanel />` avoids O(N) array cloning during streaming.
  const messagesCacheRef = useRef<{
    committed: ChatUiMessage[];
    streaming: ChatUiMessage | null;
    combined: ChatUiMessage[];
  } | null>(null);

  const activeAbortRef = useRef<AbortController | null>(null);
  const activeStreamFlushRef = useRef<(() => void) | null>(null);
  const pendingTimersRef = useRef<Set<() => void>>(new Set());
  const unmountedRef = useRef(false);
  const prevSessionIdRef = useRef(sessionId);

  const cancelAllPendingTimers = useCallback(() => {
    for (const cancelFn of pendingTimersRef.current) {
      cancelFn();
    }
    pendingTimersRef.current.clear();
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      activeStreamFlushRef.current = null;
      cancelAllPendingTimers();
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, [cancelAllPendingTimers]);

  // If the caller switches sessions mid-stream, abort the old session's stream
  // and drop its buffered frames so chunks cannot leak into the new session.
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      if (activeAbortRef.current) {
        activeStreamFlushRef.current = null;
        activeAbortRef.current.abort();
        activeAbortRef.current = null;
        setState((prev) =>
          prev.status === 'streaming' ? commitStreamingMessage(prev, 'idle') : prev,
        );
      }
    }
  }, [sessionId]);

  const beginRequest = useCallback((): AbortController => {
    activeStreamFlushRef.current = null;
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    return controller;
  }, []);

  const consumeEventStream = useCallback(
    async (res: Response, controller: AbortController): Promise<void> => {
      let queued: ChatEvent[] = [];
      let cancelScheduledFlush: (() => void) | null = null;

      const clearScheduled = () => {
        if (cancelScheduledFlush) {
          const cancelFn = cancelScheduledFlush;
          cancelScheduledFlush = null;
          pendingTimersRef.current.delete(cancelFn);
          cancelFn();
        }
      };

      const flush = (allowWhenAborted = false) => {
        clearScheduled();
        if (
          queued.length === 0 ||
          unmountedRef.current ||
          (!allowWhenAborted && controller.signal.aborted)
        ) {
          queued = [];
          return;
        }
        const batch = queued;
        queued = [];
        setState((prev) => applyChatEventsToStreamState(prev, batch));
      };

      const onAbort = () => {
        clearScheduled();
        queued = [];
      };

      controller.signal.addEventListener('abort', onAbort, { once: true });

      const flushNow = () => flush(true);
      if (activeAbortRef.current === controller) {
        activeStreamFlushRef.current = flushNow;
      }

      try {
        for await (const evt of readChatStream(res)) {
          if (controller.signal.aborted || unmountedRef.current) break;
          queued.push(evt);
          if (IMMEDIATE_FLUSH_EVENT_TYPES.has(evt.type)) {
            flush();
          } else if (!cancelScheduledFlush) {
            const cancelFn = scheduleFrame(() => {
              if (cancelScheduledFlush === cancelFn) {
                cancelScheduledFlush = null;
              }
              pendingTimersRef.current.delete(cancelFn);
              flush();
            });
            cancelScheduledFlush = cancelFn;
            pendingTimersRef.current.add(cancelFn);
          }
        }
      } finally {
        controller.signal.removeEventListener('abort', onAbort);
        if (activeStreamFlushRef.current === flushNow) {
          activeStreamFlushRef.current = null;
        }
        flush();
      }
    },
    [],
  );

  const send = useCallback(
    async (
      text: string,
      extras?: {
        sessionId?: string;
        locale?: string;
        extraBody?: Record<string, unknown>;
      },
    ) => {
      const controller = beginRequest();
      const cur = stateRef.current;
      let snapshot: ChatUiMessage[] = cur.streamingMessage
        ? [...cur.committedMessages, cur.streamingMessage]
        : cur.committedMessages;
      setState((prev) => {
        snapshot = prev.streamingMessage
          ? [...prev.committedMessages, prev.streamingMessage]
          : prev.committedMessages;
        return pushUserMessageToStreamState(prev, text);
      });

      const body = {
        ...buildTurnRequestBody({
          sessionId: extras?.sessionId ?? sessionId,
          userMessage: text,
          audience,
          locale: extras?.locale ?? locale,
          persistence,
          currentMessages: snapshot,
        }),
        ...(extras?.extraBody ?? {}),
      };

      const csrf = readCsrfCookie();
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (csrf) headers[CHAT_CSRF_HEADER_NAME] = csrf;

      try {
        const res = await fetch(turnUrl ?? `/chat/${chatName}/turn`, {
          method: 'POST',
          headers,
          credentials: 'include',
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        if (controller.signal.aborted || unmountedRef.current) return;

        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          setState((prev) => commitStreamingMessage(prev, 'error'));
          return;
        }

        const contentType = res.headers.get('content-type') ?? '';
        if (contentType.startsWith('application/json')) {
          const payload = (await res.json()) as { events: ChatEvent[] };
          if (controller.signal.aborted || unmountedRef.current) return;
          setState((prev) => applyChatEventsToStreamState(prev, payload.events));
          return;
        }

        await consumeEventStream(res, controller);
        if (!controller.signal.aborted && !unmountedRef.current) {
          setState((prev) =>
            prev.status === 'streaming' ? commitStreamingMessage(prev, 'idle') : prev,
          );
        }
      } catch (err) {
        if (controller.signal.aborted || unmountedRef.current || isAbortError(err)) return;
        setState((prev) => commitStreamingMessage(prev, 'error'));
        throw err;
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
        }
      }
    },
    [audience, beginRequest, chatName, consumeEventStream, locale, persistence, sessionId, turnUrl],
  );

  const postDecision = useCallback(
    async (decision: 'confirm' | 'reject', pc: ChatUiPendingConfirmation, actionId: string) => {
      if (!pc.inputSchemaHash) {
        // Server derives capability/input from storage but still requires the echoed
        // inputSchemaHash; without it the confirm cannot be issued.
        setState((prev) => commitStreamingMessage(prev, 'error'));
        return;
      }
      // Do not tie confirm/reject fetch to activeAbortRef so unmounting or
      // calling cancel() never aborts a confirmed server capability mid-flight.
      const streamGuard = new AbortController();
      setState((prev) => ({ ...prev, status: 'streaming' }));

      const csrf = readCsrfCookie();
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (csrf) headers[CHAT_CSRF_HEADER_NAME] = csrf;

      try {
        const res = await fetch(confirmUrl ?? `/chat/${chatName}/confirm`, {
          method: 'POST',
          headers,
          credentials: 'include',
          body: JSON.stringify({ actionId, inputSchemaHash: pc.inputSchemaHash, decision }),
        });

        if (unmountedRef.current) {
          await res.body?.cancel?.().catch(() => {});
          return;
        }

        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          setState((prev) => ({
            ...commitStreamingMessage(prev, 'error'),
            pendingConfirmation: null,
          }));
          return;
        }

        const contentType = res.headers.get('content-type') ?? '';
        if (contentType.startsWith('application/json')) {
          const payload = (await res.json()) as { events: ChatEvent[] };
          if (unmountedRef.current) return;
          setState((prev) => applyChatEventsToStreamState(prev, payload.events));
          return;
        }

        await consumeEventStream(res, streamGuard);
        if (!unmountedRef.current) {
          setState((prev) =>
            prev.status === 'streaming' ? commitStreamingMessage(prev, 'idle') : prev,
          );
        }
      } catch (err) {
        if (unmountedRef.current || isAbortError(err)) return;
        setState((prev) => commitStreamingMessage(prev, 'error'));
        throw err;
      }
    },
    [chatName, confirmUrl, consumeEventStream],
  );

  const confirm = useCallback(
    async (actionId?: string) => {
      const pc = stateRef.current.pendingConfirmation;
      if (!pc) return;
      await postDecision('confirm', pc, actionId ?? pc.actionId);
    },
    [postDecision],
  );

  const decline = useCallback(
    async (actionId?: string) => {
      const pc = stateRef.current.pendingConfirmation;
      if (!pc) return;
      await postDecision('reject', pc, actionId ?? pc.actionId);
    },
    [postDecision],
  );

  // Flush any already-received deltas, abort any in-flight request/stream, and
  // reset status to idle while preserving partial text cleanly.
  const cancel = useCallback(() => {
    activeStreamFlushRef.current?.();
    activeStreamFlushRef.current = null;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    setState((prev) => commitStreamingMessage(prev, 'idle'));
  }, []);

  return {
    get messages(): ChatUiMessage[] {
      if (!state.streamingMessage) return state.committedMessages;
      const cached = messagesCacheRef.current;
      if (
        cached &&
        cached.committed === state.committedMessages &&
        cached.streaming === state.streamingMessage
      ) {
        return cached.combined;
      }
      const combined = [...state.committedMessages, state.streamingMessage];
      messagesCacheRef.current = {
        committed: state.committedMessages,
        streaming: state.streamingMessage,
        combined,
      };
      return combined;
    },
    committedMessages: state.committedMessages,
    streamingMessage: state.streamingMessage,
    status: state.status,
    notices: state.notices,
    pendingConfirmation: state.pendingConfirmation,
    lastConfirmResult: state.lastConfirmResult,
    send,
    confirm,
    decline,
    cancel,
  };
}
