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
  completedTurnFields,
  initialChatStreamState,
  MAX_CHAT_NOTICES,
  pushUserMessageToStreamState,
} from './useChat-helpers.js';

export type { ChatUiMessage } from './useChat-helpers.js';

interface OwnedChatStreamState {
  ownerSessionId: string;
  sourcePropSessionId: string;
  stream: ChatStreamState;
}

interface ActiveConfirmTracker {
  confirmGen: number;
  inFlightActionId: string | null;
  supersedingUserMessage: ChatUiMessage | null;
}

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
  const [ownedState, setOwnedState] = useState<OwnedChatStreamState>(() => ({
    ownerSessionId: sessionId,
    sourcePropSessionId: sessionId,
    stream: initialChatStreamState,
  }));

  // Synchronously authoritative mirror of OwnedChatStreamState. Every state
  // update flows through `updateOwnedState`, so back-to-back `send()` or
  // `cancel(); send()` calls in the same tick always include the latest
  // messages in clientHistory.
  const ownedStateRef = useRef<OwnedChatStreamState>(ownedState);

  const activeAbortRef = useRef<AbortController | null>(null);
  const activeStreamFlushRef = useRef<(() => void) | null>(null);
  const activeRequestSessionIdRef = useRef<string | null>(null);
  const lastSendFailedBusyRef = useRef(false);
  const stateSessionIdRef = useRef<string | undefined>(sessionId === '' ? undefined : sessionId);
  const prevSessionIdRef = useRef(sessionId);
  const pendingTimersRef = useRef<Set<() => void>>(new Set());
  const unmountedRef = useRef(false);
  const sessionGenRef = useRef(0);
  const requestGenRef = useRef(0);
  const sendGenRef = useRef(0);
  const confirmGenRef = useRef(0);
  const activeConfirmRef = useRef<ActiveConfirmTracker | null>(null);

  const hasUnansweredPendingConfirmation = useCallback((state: ChatStreamState): boolean => {
    return (
      state.pendingConfirmation !== null &&
      state.pendingConfirmation.actionId !== activeConfirmRef.current?.inFlightActionId
    );
  }, []);

  const updateOwnedState = useCallback(
    (
      updater: OwnedChatStreamState | ((prev: OwnedChatStreamState) => OwnedChatStreamState),
    ): OwnedChatStreamState => {
      if (unmountedRef.current) return ownedStateRef.current;
      const prev = ownedStateRef.current;
      const next = typeof updater === 'function' ? updater(prev) : updater;
      ownedStateRef.current = next;
      if (next !== prev) {
        setOwnedState(next);
      }
      return next;
    },
    [],
  );

  const updateState = useCallback(
    (updater: ChatStreamState | ((prev: ChatStreamState) => ChatStreamState)): ChatStreamState => {
      const nextOwned = updateOwnedState((prev) => {
        const nextStream = typeof updater === 'function' ? updater(prev.stream) : updater;
        return nextStream === prev.stream ? prev : { ...prev, stream: nextStream };
      });
      return nextOwned.stream;
    },
    [updateOwnedState],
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
      activeConfirmRef.current = null;
      activeStreamFlushRef.current = null;
      activeRequestSessionIdRef.current = null;
      cancelAllPendingTimers();
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, [cancelAllPendingTimers]);

  // Synchronously derive empty state purely from the committed React state's
  // session ownership (never from eagerly-mutated refs) whenever the rendered
  // `sessionId` prop does not match the state snapshot's owner or source prop.
  // This prevents cross-session leaks both on normal prop switches and during
  // interrupted React `startTransition` renders before state commits.
  const isStateOwnedByCurrentSession =
    ownedState.ownerSessionId === sessionId || ownedState.sourcePropSessionId === sessionId;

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
      const nextOwned = updateOwnedState((prev) =>
        prev.ownerSessionId === sessionId && prev.sourcePropSessionId === sessionId
          ? prev
          : { ...prev, ownerSessionId: sessionId, sourcePropSessionId: sessionId },
      );
      setOwnedState(nextOwned);
      return;
    }

    stateSessionIdRef.current = sessionId === '' ? undefined : sessionId;
    sessionGenRef.current += 1;
    confirmGenRef.current += 1;
    requestGenRef.current += 1;
    activeConfirmRef.current = null;
    activeStreamFlushRef.current = null;
    activeRequestSessionIdRef.current = null;
    cancelAllPendingTimers();
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    updateOwnedState({
      ownerSessionId: sessionId,
      sourcePropSessionId: sessionId,
      stream: initialChatStreamState,
    });
  }, [cancelAllPendingTimers, sessionId, updateOwnedState]);

  const beginRequest = useCallback(
    (
      effectiveSessionId: string,
      currentPropSessionId: string,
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
        activeConfirmRef.current = null;
        cancelAllPendingTimers();
        activeAbortRef.current?.abort();
        updateOwnedState({
          ownerSessionId: effectiveSessionId,
          sourcePropSessionId: currentPropSessionId,
          stream: initialChatStreamState,
        });
      } else {
        // Flush any already-received deltas before advancing requestGen and
        // aborting so partial streamed text in the same session is preserved.
        activeStreamFlushRef.current?.();
        activeStreamFlushRef.current = null;
        activeAbortRef.current?.abort();
        updateOwnedState((prev) =>
          prev.ownerSessionId === effectiveSessionId &&
          prev.sourcePropSessionId === currentPropSessionId
            ? prev
            : {
                ...prev,
                ownerSessionId: effectiveSessionId,
                sourcePropSessionId: currentPropSessionId,
              },
        );
      }

      const requestGen = ++requestGenRef.current;
      sendGenRef.current += 1;
      const controller = new AbortController();
      activeAbortRef.current = controller;
      activeRequestSessionIdRef.current = effectiveSessionId;
      stateSessionIdRef.current = effectiveSessionId;
      return { controller, requestGen, sessionGen: sessionGenRef.current };
    },
    [cancelAllPendingTimers, updateOwnedState],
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
          } else if (
            evt.type === 'turn.started' ||
            evt.type === 'message.delta' ||
            evt.type === 'message.replaced'
          ) {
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
      // `extraBody` overrides the turn's own fields. A session named there is the session this
      // turn belongs to, so it gets that session's history and never another one's.
      const bodySessionId = extras?.extraBody?.sessionId;
      const effectiveSessionId =
        typeof bodySessionId === 'string' ? bodySessionId : (extras?.sessionId ?? sessionId);
      const { controller, requestGen, sessionGen } = beginRequest(effectiveSessionId, sessionId);
      lastSendFailedBusyRef.current = false;
      const isStale = () =>
        unmountedRef.current ||
        sessionGen !== sessionGenRef.current ||
        requestGen !== requestGenRef.current;

      const cur = ownedStateRef.current.stream;
      const initialPendingActionId = cur.pendingConfirmation?.actionId;
      const snapshot: ChatUiMessage[] = cur.streamingMessage
        ? [...cur.committedMessages, cur.streamingMessage]
        : cur.committedMessages;
      let pushedUserMessage: ChatUiMessage | null = null;
      updateState((prev) => {
        const next = pushUserMessageToStreamState(prev, text);
        pushedUserMessage = next.committedMessages[next.committedMessages.length - 1] ?? null;
        return next;
      });
      if (
        pushedUserMessage &&
        activeConfirmRef.current &&
        activeConfirmRef.current.supersedingUserMessage === null
      ) {
        activeConfirmRef.current.supersedingUserMessage = pushedUserMessage;
      }

      // Only a new unanswered action can take precedence over this send's outcome.
      const reconcileSendStatus = (state: ChatStreamState): ChatStreamState => {
        if (
          (state.status === 'idle' || state.status === 'error') &&
          state.pendingConfirmation?.actionId !== initialPendingActionId &&
          hasUnansweredPendingConfirmation(state)
        ) {
          return { ...state, status: 'awaiting_confirmation' };
        }
        return state;
      };
      const applySendEvents = (events: readonly ChatEvent[]) => {
        updateState((prev) => reconcileSendStatus(applyChatEventsToStreamState(prev, events)));
      };
      const failSend = (prev: ChatStreamState) =>
        reconcileSendStatus(commitStreamingMessage(prev, 'error'));

      const turnBody = buildTurnRequestBody({
        sessionId: effectiveSessionId,
        userMessage: text,
        audience,
        locale: extras?.locale ?? locale,
        persistence,
        currentMessages: snapshot,
      });
      const body: Record<string, unknown> = {
        ...turnBody,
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

        if (controller.signal.aborted || isStale()) {
          await res.body?.cancel?.().catch(() => {});
          return;
        }

        if (!res.ok) {
          let isBusyConflict = false;
          if (res.status === 409) {
            try {
              const errBody = (await res.json()) as { code?: unknown } | null;
              isBusyConflict = errBody?.code === 'chat.session_busy';
            } catch {
              // Non-JSON or unreadable 409 body — treat as non-busy error
            }
          }
          if (!res.bodyUsed) {
            await res.body?.cancel?.().catch(() => {});
          }
          if (!controller.signal.aborted && !isStale()) {
            lastSendFailedBusyRef.current = isBusyConflict;
            updateState(failSend);
          }
          return;
        }

        const contentType = res.headers.get('content-type') ?? '';
        if (contentType.startsWith('application/json')) {
          const payload = (await res.json()) as { events: ChatEvent[] };
          if (controller.signal.aborted || isStale()) return;
          applySendEvents(payload.events);
          return;
        }

        const { sawTerminalEvent } = await consumeEventStream(res, {
          controller,
          isStale,
          registerFlush: true,
          applyEvents: applySendEvents,
        });
        if (!controller.signal.aborted && !isStale()) {
          // A concurrent /confirm may have proposed another action after the
          // terminal event while this /turn stream was still open.
          updateState(sawTerminalEvent ? reconcileSendStatus : failSend);
        }
      } catch (err) {
        if (controller.signal.aborted || isStale()) return;
        updateState(failSend);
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
      hasUnansweredPendingConfirmation,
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
      const confirmAnchor: ActiveConfirmTracker = {
        confirmGen,
        inFlightActionId: actionId,
        supersedingUserMessage: null,
      };
      activeConfirmRef.current = confirmAnchor;
      const isStale = () =>
        unmountedRef.current ||
        sessionGen !== sessionGenRef.current ||
        confirmGen !== confirmGenRef.current;
      const hasSupersededByNewerSend = () => sendGenRef.current !== confirmSendGen;
      const hasNewerActiveTurn = () =>
        activeAbortRef.current !== null && requestGenRef.current !== confirmRequestGen;

      // Local buffer used when a newer send() superseded this /confirm stream so
      // confirm deltas never concatenate into the newer turn's streamingMessage,
      // while confirm replies and nested confirmations are never lost (e.g. when
      // a follow-up send() fails with HTTP 409 chat.session_busy).
      let supersededText = '';
      let supersededHasText = false;
      // Set by `message.replaced`: the buffered text then takes the place of the reply's
      // earlier text instead of continuing it.
      let supersededReplacedCode: string | undefined;
      let supersededSources: string[] = [];
      let preSupersededAssistantMsg: ChatUiMessage | null = null;
      let lastCommittedSupersededMsg: ChatUiMessage | null = null;

      const commitSupersededBuffer = (
        current: ChatStreamState,
        meta?: ReturnType<typeof completedTurnFields>,
      ): ChatStreamState => {
        const existingMsg = lastCommittedSupersededMsg ?? preSupersededAssistantMsg;
        const hasPendingSources = supersededSources.length > 0;
        if (!supersededHasText && !hasPendingSources && !meta) return current;

        if (existingMsg) {
          const existingIdx = current.committedMessages.lastIndexOf(existingMsg);
          if (existingIdx >= 0) {
            const mergedSources =
              existingMsg.sources || hasPendingSources
                ? Array.from(new Set([...(existingMsg.sources ?? []), ...supersededSources]))
                : undefined;
            const updated: ChatUiMessage = {
              ...existingMsg,
              content:
                supersededReplacedCode === undefined
                  ? existingMsg.content + supersededText
                  : supersededText,
              ...(supersededReplacedCode === undefined
                ? {}
                : { replacedCode: supersededReplacedCode }),
              ...(mergedSources ? { sources: mergedSources } : {}),
              ...meta,
            };
            supersededText = '';
            supersededHasText = false;
            supersededReplacedCode = undefined;
            supersededSources = [];
            lastCommittedSupersededMsg = updated;
            preSupersededAssistantMsg = null;
            const committedMessages = current.committedMessages.slice();
            committedMessages[existingIdx] = updated;
            return { ...current, committedMessages };
          }
        }

        if (!supersededHasText) return current;

        const msg: ChatUiMessage = {
          role: 'assistant',
          content: supersededText,
          ...(supersededReplacedCode === undefined ? {} : { replacedCode: supersededReplacedCode }),
          ...(hasPendingSources ? { sources: [...supersededSources] } : {}),
          ...meta,
        };
        supersededText = '';
        supersededHasText = false;
        supersededReplacedCode = undefined;
        supersededSources = [];
        lastCommittedSupersededMsg = msg;
        preSupersededAssistantMsg = null;

        // Insert immediately BEFORE the user message of the send() that superseded
        // this /confirm so the transcript stays in chronological order and the newer
        // turn's user message remains last in committedMessages (preventing the
        // newer turn's first delta or textless turn.completed from mutating this
        // confirm reply).
        const anchorUserMsg = confirmAnchor.supersedingUserMessage;
        const insertIdx = anchorUserMsg ? current.committedMessages.indexOf(anchorUserMsg) : -1;
        const committedMessages = current.committedMessages.slice();
        if (insertIdx >= 0) {
          committedMessages.splice(insertIdx, 0, msg);
        } else {
          committedMessages.push(msg);
        }
        return {
          ...current,
          committedMessages,
        };
      };

      const appendBoundedNotice = (
        notices: ChatStreamState['notices'],
        notice: ChatStreamState['notices'][number],
      ): ChatStreamState['notices'] => {
        const next = [...notices, notice];
        return next.length > MAX_CHAT_NOTICES ? next.slice(next.length - MAX_CHAT_NOTICES) : next;
      };

      const flushRemainingSupersededBuffer = () => {
        if ((!supersededHasText && supersededSources.length === 0) || isStale()) return;
        updateState((prev) => commitSupersededBuffer(prev));
      };

      // Finish the proposal before /confirm starts. Only messages from this
      // reply may be reopened by later deltas or updated by completion metadata.
      const replyStartIndex = updateState((prev) => commitStreamingMessage(prev, 'streaming'))
        .committedMessages.length;

      const applyConfirmEvents = (events: readonly ChatEvent[]) => {
        updateState((prev) => {
          if (!hasSupersededByNewerSend()) {
            const next = applyChatEventsToStreamState(prev, events, replyStartIndex);
            let sawDelta = false;
            for (const evt of events) {
              if (evt.type === 'message.delta' || evt.type === 'message.replaced') {
                sawDelta = true;
              } else if (
                evt.type === 'confirmation_required' ||
                (evt.type === 'confirmation.resolved' && evt.actionId === actionId)
              ) {
                confirmAnchor.inFlightActionId = null;
              }
            }
            if (sawDelta || preSupersededAssistantMsg !== null) {
              if (next.streamingMessage) {
                preSupersededAssistantMsg = next.streamingMessage;
              } else {
                const last = next.committedMessages[next.committedMessages.length - 1];
                if (last?.role === 'assistant') {
                  preSupersededAssistantMsg = last;
                }
              }
            }
            return next;
          }

          let next = prev;
          const newerTurnActive = hasNewerActiveTurn();

          for (const evt of events) {
            switch (evt.type) {
              case 'message.delta':
                supersededText += evt.text;
                supersededHasText = true;
                break;

              case 'message.replaced':
                supersededText = evt.text;
                supersededHasText = true;
                supersededReplacedCode = evt.code;
                break;

              case 'source.added':
                if (
                  (supersededHasText ||
                    lastCommittedSupersededMsg !== null ||
                    preSupersededAssistantMsg !== null) &&
                  !supersededSources.includes(evt.source.id)
                ) {
                  supersededSources.push(evt.source.id);
                }
                break;

              case 'notice': {
                const notices = appendBoundedNotice(next.notices, {
                  code: evt.code,
                  message: evt.message,
                  retryAfterSeconds: evt.retryAfterSeconds,
                });
                const hasOtherPending =
                  next.pendingConfirmation !== null &&
                  next.pendingConfirmation.actionId !== actionId;
                next = {
                  ...next,
                  notices,
                  status:
                    evt.code === 'chat.cooldown_active' && !newerTurnActive && !hasOtherPending
                      ? 'cooldown'
                      : next.status,
                };
                break;
              }

              case 'tool.completed':
                next = {
                  ...next,
                  notices: appendBoundedNotice(next.notices, {
                    code: 'chat.tool_completed',
                    message: `Tool ${evt.name} completed`,
                  }),
                };
                break;

              case 'tool.failed':
                next = {
                  ...next,
                  notices: appendBoundedNotice(next.notices, {
                    code: evt.code,
                    message: evt.message,
                  }),
                };
                break;

              case 'confirmation_required': {
                confirmAnchor.inFlightActionId = null;
                next = commitSupersededBuffer(next);
                const hasNewerPending =
                  next.pendingConfirmation !== null &&
                  next.pendingConfirmation.actionId !== actionId &&
                  next.pendingConfirmation.actionId !== evt.actionId;
                if (!hasNewerPending) {
                  next = {
                    ...next,
                    pendingConfirmation: {
                      actionId: evt.actionId,
                      capabilityName: evt.capabilityName,
                      confirmationMessage: evt.confirmationMessage,
                      expiresAt: evt.expiresAt,
                      schemaHash: evt.schemaHash,
                      inputSchemaHash: evt.inputSchemaHash,
                      projection: evt.projection,
                    },
                    status: newerTurnActive ? next.status : 'awaiting_confirmation',
                  };
                }
                break;
              }

              case 'confirmation.resolved': {
                if (evt.actionId === actionId) {
                  confirmAnchor.inFlightActionId = null;
                }
                next = commitSupersededBuffer(next);
                const hasDifferentPending =
                  next.pendingConfirmation !== null &&
                  next.pendingConfirmation.actionId !== evt.actionId;
                const preserveNewerSendError =
                  hasSupersededByNewerSend() &&
                  next.status === 'error' &&
                  !lastSendFailedBusyRef.current;
                next = {
                  ...next,
                  pendingConfirmation: hasDifferentPending ? next.pendingConfirmation : null,
                  status:
                    newerTurnActive ||
                    hasDifferentPending ||
                    preserveNewerSendError ||
                    next.status === 'cooldown'
                      ? next.status
                      : 'idle',
                  lastConfirmResult: {
                    actionId: evt.actionId,
                    decision: evt.decision,
                    pendingStatus: evt.pendingStatus,
                    executionStatus: evt.executionStatus,
                  },
                };
                break;
              }

              case 'turn.completed': {
                next = commitSupersededBuffer(next, completedTurnFields(evt));
                const hasOtherPending =
                  next.pendingConfirmation !== null &&
                  next.pendingConfirmation.actionId !== actionId;
                const preserveNewerSendError =
                  hasSupersededByNewerSend() &&
                  next.status === 'error' &&
                  !lastSendFailedBusyRef.current;
                if (
                  !newerTurnActive &&
                  !hasOtherPending &&
                  !preserveNewerSendError &&
                  next.status !== 'cooldown'
                ) {
                  next = { ...next, status: 'idle' };
                }
                break;
              }

              case 'turn.failed': {
                next = commitSupersededBuffer(next);
                const hasOtherPending =
                  next.pendingConfirmation !== null &&
                  next.pendingConfirmation.actionId !== actionId;
                if (!newerTurnActive && !hasOtherPending) {
                  next = { ...next, status: 'error' };
                }
                break;
              }

              default:
                break;
            }
          }

          return next;
        });
      };

      const csrf = readCsrfCookie();
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (csrf) headers[CHAT_CSRF_HEADER_NAME] = csrf;

      try {
        // Keep the server decision independent of /turn cancellation.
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
          flushRemainingSupersededBuffer();
          return;
        }

        const { sawTerminalEvent } = await consumeEventStream(res, {
          isStale,
          registerFlush: true,
          canRegisterFlush: () => requestGenRef.current === confirmRequestGen,
          applyEvents: applyConfirmEvents,
        });
        if (!isStale()) {
          flushRemainingSupersededBuffer();
          if (!sawTerminalEvent) {
            if (!hasSupersededByNewerSend()) {
              updateState((prev) =>
                commitStreamingMessage(
                  prev,
                  hasUnansweredPendingConfirmation(prev) ? 'awaiting_confirmation' : 'error',
                ),
              );
            } else if (!hasNewerActiveTurn()) {
              updateState((prev) => {
                const hasOtherPending =
                  prev.pendingConfirmation !== null &&
                  prev.pendingConfirmation.actionId !== actionId;
                return hasOtherPending
                  ? prev.status === 'awaiting_confirmation'
                    ? prev
                    : { ...prev, status: 'awaiting_confirmation' }
                  : { ...prev, status: 'error' };
              });
            }
          }
        }
      } catch (err) {
        if (isStale()) return;
        flushRemainingSupersededBuffer();
        if (!hasSupersededByNewerSend()) {
          updateState((prev) =>
            commitStreamingMessage(
              prev,
              hasUnansweredPendingConfirmation(prev) ? 'awaiting_confirmation' : 'error',
            ),
          );
        } else if (!hasNewerActiveTurn()) {
          updateState((prev) => {
            const hasOtherPending =
              prev.pendingConfirmation !== null && prev.pendingConfirmation.actionId !== actionId;
            return hasOtherPending
              ? prev.status === 'awaiting_confirmation'
                ? prev
                : { ...prev, status: 'awaiting_confirmation' }
              : { ...prev, status: 'error' };
          });
        }
        throw err;
      } finally {
        if (activeConfirmRef.current === confirmAnchor) {
          activeConfirmRef.current = null;
        }
      }
    },
    [chatName, confirmUrl, consumeEventStream, hasUnansweredPendingConfirmation, updateState],
  );

  const confirm = useCallback(
    async (actionId?: string) => {
      const pc = ownedStateRef.current.stream.pendingConfirmation;
      if (!pc) return;
      await postDecision('confirm', pc, actionId ?? pc.actionId);
    },
    [postDecision],
  );

  const decline = useCallback(
    async (actionId?: string) => {
      const pc = ownedStateRef.current.stream.pendingConfirmation;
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

  const visibleState = isStateOwnedByCurrentSession ? ownedState.stream : initialChatStreamState;
  const { committedMessages, streamingMessage } = visibleState;

  return {
    get messages(): ChatUiMessage[] {
      return getCombinedMessages(committedMessages, streamingMessage);
    },
    // Assignable, like the plain property it was before.
    set messages(value: ChatUiMessage[]) {
      Object.defineProperty(this, 'messages', {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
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
