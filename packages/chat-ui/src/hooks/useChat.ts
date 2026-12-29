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
  type ChatStreamState,
  type ChatUiMessage,
  type ChatUiPendingConfirmation,
  commitStreamingMessage,
  initialChatStreamState,
  pushUserMessageToStreamState,
} from './useChat-helpers.js';

export type { ChatUiMessage } from './useChat-helpers.js';

const FRAME_FALLBACK_MS = 16;
const RAF_FALLBACK_TIMEOUT_MS = 50;

const TERMINAL_STREAM_EVENT_TYPES = new Set<ChatEvent['type']>([
  'turn.completed',
  'turn.failed',
  'confirmation_required',
  'confirmation.resolved',
]);

const IMMEDIATE_FLUSH_EVENT_TYPES = new Set<ChatEvent['type']>(TERMINAL_STREAM_EVENT_TYPES);

// Pair-scoped lazy cache for the backwards-compatible `messages` getter so
// reading an older hook result never evicts the current result's cached array.
const combinedMessagesCache = new WeakMap<
  readonly ChatUiMessage[],
  WeakMap<ChatUiMessage, ChatUiMessage[]>
>();

function getCombinedMessages(
  committed: ChatUiMessage[],
  streaming: ChatUiMessage | null,
): ChatUiMessage[] {
  if (!streaming) return committed;
  let byStreaming = combinedMessagesCache.get(committed);
  if (!byStreaming) {
    byStreaming = new WeakMap<ChatUiMessage, ChatUiMessage[]>();
    combinedMessagesCache.set(committed, byStreaming);
  }
  let combined = byStreaming.get(streaming);
  if (!combined) {
    combined = [...committed, streaming];
    byStreaming.set(streaming, combined);
  }
  return combined;
}

function scheduleFrame(cb: () => void): () => void {
  const canUseRaf =
    typeof requestAnimationFrame === 'function' &&
    typeof cancelAnimationFrame === 'function' &&
    (typeof document === 'undefined' || document.visibilityState !== 'hidden');

  if (canUseRaf) {
    let settled = false;
    let rafId: number | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    };

    const run = () => {
      if (settled) return;
      settled = true;
      cleanup();
      cb();
    };

    const id = requestAnimationFrame(() => {
      rafId = null;
      run();
    });
    if (!settled) {
      rafId = id;
      timeoutId = setTimeout(() => {
        timeoutId = null;
        run();
      }, RAF_FALLBACK_TIMEOUT_MS);
    }

    return () => {
      if (!settled) {
        settled = true;
        cleanup();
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

  // Synchronously authoritative mirror of ChatStreamState. Every state update
  // flows through `updateState`, so back-to-back `send()` or `cancel(); send()`
  // calls in the same tick always include the latest messages in clientHistory.
  const streamStateRef = useRef<ChatStreamState>(initialChatStreamState);

  const activeAbortRef = useRef<AbortController | null>(null);
  const activeStreamFlushRef = useRef<(() => void) | null>(null);
  const activeRequestSessionIdRef = useRef<string | null>(null);
  const stateSessionIdRef = useRef<string | undefined>(sessionId === '' ? undefined : sessionId);
  const prevSessionIdRef = useRef(sessionId);
  const pendingTimersRef = useRef<Set<() => void>>(new Set());
  const unmountedRef = useRef(false);
  const sessionGenRef = useRef(0);
  const requestGenRef = useRef(0);
  const sendGenRef = useRef(0);
  const confirmGenRef = useRef(0);

  const updateState = useCallback(
    (updater: ChatStreamState | ((prev: ChatStreamState) => ChatStreamState)): ChatStreamState => {
      if (unmountedRef.current) return streamStateRef.current;
      const prev = streamStateRef.current;
      const next = typeof updater === 'function' ? updater(prev) : updater;
      streamStateRef.current = next;
      if (next !== prev) {
        setState(next);
      }
      return next;
    },
    [],
  );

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
      requestGenRef.current += 1;
      confirmGenRef.current += 1;
      sessionGenRef.current += 1;
      activeStreamFlushRef.current = null;
      activeRequestSessionIdRef.current = null;
      cancelAllPendingTimers();
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, [cancelAllPendingTimers]);

  // Synchronously derive empty state on the very first render where the
  // sessionId prop switches away from the session owning current state, so
  // React never commits even a single frame showing the previous session's
  // messages, notices, or pending confirmation before the cleanup effect runs.
  const isSessionSwitchRender =
    prevSessionIdRef.current !== sessionId &&
    activeRequestSessionIdRef.current !== sessionId &&
    stateSessionIdRef.current !== undefined &&
    stateSessionIdRef.current !== sessionId;

  // When the sessionId prop changes to a different session, reset all
  // session-scoped state, invalidate outstanding turn/confirm generations, and
  // abort active turn streams so the new session never sees the old session's
  // messages, confirmations, or clientHistory. Lazy session promotion
  // (`send(text, { sessionId: 'real' })` followed by prop `sessionId="real"`)
  // keeps the active request and state intact.
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;

    if (
      activeRequestSessionIdRef.current === sessionId ||
      stateSessionIdRef.current === sessionId
    ) {
      stateSessionIdRef.current = sessionId === '' ? undefined : sessionId;
      return;
    }

    stateSessionIdRef.current = sessionId === '' ? undefined : sessionId;
    sessionGenRef.current += 1;
    confirmGenRef.current += 1;
    requestGenRef.current += 1;
    activeStreamFlushRef.current = null;
    activeRequestSessionIdRef.current = null;
    cancelAllPendingTimers();
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    updateState(initialChatStreamState);
  }, [cancelAllPendingTimers, sessionId, updateState]);

  const beginRequest = useCallback(
    (
      effectiveSessionId: string,
    ): { controller: AbortController; requestGen: number; sessionGen: number } => {
      const isCrossSession =
        stateSessionIdRef.current !== undefined &&
        effectiveSessionId !== undefined &&
        effectiveSessionId !== stateSessionIdRef.current;

      if (isCrossSession) {
        // Switching sessions via send(text, { sessionId: other }) must wipe
        // prior session state and invalidate prior turn/confirm generations
        // BEFORE send() snapshots clientHistory.
        activeStreamFlushRef.current = null;
        sessionGenRef.current += 1;
        confirmGenRef.current += 1;
        cancelAllPendingTimers();
        activeAbortRef.current?.abort();
        updateState(initialChatStreamState);
      } else {
        // Flush any already-received deltas before advancing requestGen and
        // aborting so partial streamed text in the same session is preserved.
        activeStreamFlushRef.current?.();
        activeStreamFlushRef.current = null;
        activeAbortRef.current?.abort();
      }

      const requestGen = ++requestGenRef.current;
      sendGenRef.current += 1;
      const controller = new AbortController();
      activeAbortRef.current = controller;
      activeRequestSessionIdRef.current = effectiveSessionId;
      stateSessionIdRef.current = effectiveSessionId;
      return { controller, requestGen, sessionGen: sessionGenRef.current };
    },
    [cancelAllPendingTimers, updateState],
  );

  const consumeEventStream = useCallback(
    async (
      res: Response,
      options: {
        controller?: AbortController;
        isStale: () => boolean;
        registerFlush: boolean;
        canRegisterFlush?: () => boolean;
        applyEvents?: (events: readonly ChatEvent[]) => void;
      },
    ): Promise<{ sawTerminalEvent: boolean }> => {
      const { controller, isStale, registerFlush, canRegisterFlush, applyEvents } = options;
      let queued: ChatEvent[] = [];
      let cancelScheduledFlush: (() => void) | null = null;
      let sawTerminalEvent = false;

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
        if (queued.length === 0 || isStale() || (!allowWhenAborted && controller?.signal.aborted)) {
          queued = [];
          return;
        }
        const batch = queued;
        queued = [];
        if (applyEvents) {
          applyEvents(batch);
        } else {
          updateState((prev) => applyChatEventsToStreamState(prev, batch));
        }
      };

      const onAbort = () => {
        clearScheduled();
        queued = [];
      };

      controller?.signal.addEventListener('abort', onAbort, { once: true });

      const flushNow = () => flush(true);
      if (
        registerFlush &&
        !isStale() &&
        (canRegisterFlush
          ? canRegisterFlush()
          : !controller || activeAbortRef.current === controller)
      ) {
        activeStreamFlushRef.current = flushNow;
      }

      try {
        for await (const evt of readChatStream(res)) {
          if (controller?.signal.aborted || isStale()) break;
          if (TERMINAL_STREAM_EVENT_TYPES.has(evt.type)) {
            sawTerminalEvent = true;
          } else if (evt.type === 'turn.started' || evt.type === 'message.delta') {
            sawTerminalEvent = false;
          }
          queued.push(evt);
          if (IMMEDIATE_FLUSH_EVENT_TYPES.has(evt.type)) {
            flush();
          } else if (!cancelScheduledFlush) {
            let fired = false;
            let cancelFn: (() => void) | undefined;
            cancelFn = scheduleFrame(() => {
              fired = true;
              if (cancelFn && cancelScheduledFlush === cancelFn) {
                cancelScheduledFlush = null;
              }
              if (cancelFn) {
                pendingTimersRef.current.delete(cancelFn);
              }
              flush();
            });
            if (!fired) {
              cancelScheduledFlush = cancelFn;
              pendingTimersRef.current.add(cancelFn);
            }
          }
        }
      } finally {
        controller?.signal.removeEventListener('abort', onAbort);
        if (activeStreamFlushRef.current === flushNow) {
          activeStreamFlushRef.current = null;
        }
        flush();
      }

      return { sawTerminalEvent };
    },
    [updateState],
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
      const effectiveSessionId = extras?.sessionId ?? sessionId;
      const { controller, requestGen, sessionGen } = beginRequest(effectiveSessionId);
      const isStale = () =>
        unmountedRef.current ||
        sessionGen !== sessionGenRef.current ||
        requestGen !== requestGenRef.current;

      const cur = streamStateRef.current;
      const snapshot: ChatUiMessage[] = cur.streamingMessage
        ? [...cur.committedMessages, cur.streamingMessage]
        : cur.committedMessages;
      updateState((prev) => pushUserMessageToStreamState(prev, text));

      const turnBody = buildTurnRequestBody({
        sessionId: effectiveSessionId,
        userMessage: text,
        audience,
        locale: extras?.locale ?? locale,
        persistence,
        currentMessages: snapshot,
      });
      const body: Record<string, unknown> = {
        ...(extras?.extraBody ?? {}),
        ...turnBody,
      };
      if (persistence !== 'client') {
        delete body.clientHistory;
      }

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

        if (controller.signal.aborted || isStale()) {
          await res.body?.cancel?.().catch(() => {});
          return;
        }

        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          if (!controller.signal.aborted && !isStale()) {
            updateState((prev) => commitStreamingMessage(prev, 'error'));
          }
          return;
        }

        const contentType = res.headers.get('content-type') ?? '';
        if (contentType.startsWith('application/json')) {
          const payload = (await res.json()) as { events: ChatEvent[] };
          if (controller.signal.aborted || isStale()) return;
          updateState((prev) => applyChatEventsToStreamState(prev, payload.events));
          return;
        }

        const { sawTerminalEvent } = await consumeEventStream(res, {
          controller,
          isStale,
          registerFlush: true,
        });
        if (!controller.signal.aborted && !isStale() && !sawTerminalEvent) {
          updateState((prev) => commitStreamingMessage(prev, 'error'));
        }
      } catch (err) {
        if (controller.signal.aborted || isStale()) return;
        updateState((prev) => commitStreamingMessage(prev, 'error'));
        throw err;
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
          activeRequestSessionIdRef.current = null;
        }
      }
    },
    [
      audience,
      beginRequest,
      chatName,
      consumeEventStream,
      locale,
      persistence,
      sessionId,
      turnUrl,
      updateState,
    ],
  );

  const postDecision = useCallback(
    async (decision: 'confirm' | 'reject', pc: ChatUiPendingConfirmation, actionId: string) => {
      if (!pc.inputSchemaHash) {
        // Server derives capability/input from storage but still requires the echoed
        // inputSchemaHash; without it the confirm cannot be issued.
        updateState((prev) => commitStreamingMessage(prev, 'error'));
        return;
      }

      // Flush any buffered deltas from a still-open turn stream before advancing
      // requestGen so a superseded turn's EOF cannot overwrite this confirmation.
      // Confirmations are gated by their own confirmGenRef (not requestGenRef)
      // so cancel() or a follow-up send() in the same session never discards
      // the server's confirmation outcome.
      activeStreamFlushRef.current?.();
      activeStreamFlushRef.current = null;
      const sessionGen = sessionGenRef.current;
      const confirmGen = ++confirmGenRef.current;
      const confirmRequestGen = ++requestGenRef.current;
      const confirmSendGen = sendGenRef.current;
      const isStale = () =>
        unmountedRef.current ||
        sessionGen !== sessionGenRef.current ||
        confirmGen !== confirmGenRef.current;
      const hasSupersededByNewerSend = () => sendGenRef.current !== confirmSendGen;
      const applyConfirmEvents = (events: readonly ChatEvent[]) => {
        updateState((prev) => {
          if (hasSupersededByNewerSend()) {
            let next = prev;
            for (const evt of events) {
              if (evt.type !== 'confirmation.resolved') continue;
              const matchesPending = next.pendingConfirmation?.actionId === evt.actionId;
              next = {
                ...next,
                pendingConfirmation: matchesPending ? null : next.pendingConfirmation,
                lastConfirmResult: {
                  actionId: evt.actionId,
                  decision: evt.decision,
                  pendingStatus: evt.pendingStatus,
                  executionStatus: evt.executionStatus,
                },
              };
            }
            return next;
          }
          return applyChatEventsToStreamState(prev, events);
        });
      };

      // Do not tie confirm/reject fetch to activeAbortRef so unmounting,
      // calling cancel(), or switching sessions never aborts a confirmed server
      // capability mid-flight.
      updateState((prev) => ({ ...prev, status: 'streaming' }));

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

        if (isStale()) {
          await res.body?.cancel?.().catch(() => {});
          return;
        }

        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          if (!isStale()) {
            updateState((prev) => {
              const matchesPending = prev.pendingConfirmation?.actionId === actionId;
              if (hasSupersededByNewerSend()) {
                return matchesPending ? { ...prev, pendingConfirmation: null } : prev;
              }
              return {
                ...commitStreamingMessage(prev, 'error'),
                pendingConfirmation: matchesPending ? null : prev.pendingConfirmation,
              };
            });
          }
          return;
        }

        const contentType = res.headers.get('content-type') ?? '';
        if (contentType.startsWith('application/json')) {
          const payload = (await res.json()) as { events: ChatEvent[] };
          if (isStale()) return;
          applyConfirmEvents(payload.events);
          return;
        }

        const { sawTerminalEvent } = await consumeEventStream(res, {
          isStale,
          registerFlush: true,
          canRegisterFlush: () => requestGenRef.current === confirmRequestGen,
          applyEvents: applyConfirmEvents,
        });
        if (!isStale() && !sawTerminalEvent && !hasSupersededByNewerSend()) {
          updateState((prev) => commitStreamingMessage(prev, 'error'));
        }
      } catch (err) {
        if (isStale()) return;
        if (!hasSupersededByNewerSend()) {
          updateState((prev) => commitStreamingMessage(prev, 'error'));
        }
        throw err;
      }
    },
    [chatName, confirmUrl, consumeEventStream, updateState],
  );

  const confirm = useCallback(
    async (actionId?: string) => {
      const pc = streamStateRef.current.pendingConfirmation;
      if (!pc) return;
      await postDecision('confirm', pc, actionId ?? pc.actionId);
    },
    [postDecision],
  );

  const decline = useCallback(
    async (actionId?: string) => {
      const pc = streamStateRef.current.pendingConfirmation;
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
    requestGenRef.current += 1;
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    activeRequestSessionIdRef.current = null;
    updateState((prev) => commitStreamingMessage(prev, 'idle'));
  }, [updateState]);

  const visibleState = isSessionSwitchRender ? initialChatStreamState : state;
  const { committedMessages, streamingMessage } = visibleState;

  return {
    get messages(): ChatUiMessage[] {
      return getCombinedMessages(committedMessages, streamingMessage);
    },
    committedMessages,
    streamingMessage,
    status: visibleState.status,
    notices: visibleState.notices,
    pendingConfirmation: visibleState.pendingConfirmation,
    lastConfirmResult: visibleState.lastConfirmResult,
    send,
    confirm,
    decline,
    cancel,
  };
}
