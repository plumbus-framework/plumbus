'use client';

import type { ChatEvent } from '@plumbus/chat';
// Value import MUST come from the dependency-free `/protocol` subpath: the
// package root reaches node:crypto and the @plumbus/core CLI, which a client
// bundle cannot resolve.
import { CHAT_CSRF_COOKIE_NAME, CHAT_CSRF_HEADER_NAME } from '@plumbus/chat/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';
import { readChatStream } from '../client/event-stream.js';
import {
  applyChatEvent,
  buildTurnRequestBody,
  initialChatUiState,
  pushUserMessage,
  type ChatUiState,
} from './useChat-helpers.js';

export type { ChatUiMessage } from './useChat-helpers.js';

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
  const [state, setState] = useState<ChatUiState>(initialChatUiState);
  // React may defer a render past the next send. Keep the same immutable
  // snapshot for request construction and rendering, even within one batch.
  const stateRef = useRef(state);
  const updateState = useCallback((next: ChatUiState) => {
    stateRef.current = next;
    setState(next);
  }, []);

  const activeAbortRef = useRef<AbortController | null>(null);
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      activeAbortRef.current?.abort();
      activeAbortRef.current = null;
    };
  }, []);

  const post = useCallback(
    async (kind: 'turn' | 'decision', url: string, body: object) => {
      activeAbortRef.current?.abort();
      const controller = new AbortController();
      activeAbortRef.current = controller;
      const inactive = () => controller.signal.aborted || unmountedRef.current;
      const fail = () => {
        const current = stateRef.current;
        updateState({
          ...current,
          status: 'error',
          pendingConfirmation: kind === 'decision' ? null : current.pendingConfirmation,
        });
      };

      try {
        const csrf = readCsrfCookie();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (csrf) headers[CHAT_CSRF_HEADER_NAME] = csrf;

        const res = await fetch(url, {
          method: 'POST',
          headers,
          credentials: 'include',
          body: JSON.stringify(body),
          // Cancelling a decision stops UI updates only. Never interrupt an
          // already submitted capability by passing its fetch an abort signal.
          ...(kind === 'turn' ? { signal: controller.signal } : {}),
        });

        if (inactive() || !res.ok) {
          await res.body?.cancel?.().catch(() => {});
          if (!inactive()) fail();
          return;
        }

        const contentType = res.headers.get('content-type') ?? '';
        if (contentType.startsWith('application/json')) {
          const payload = (await res.json()) as { events: ChatEvent[] };
          if (inactive()) return;
          updateState(payload.events.reduce(applyChatEvent, stateRef.current));
        } else {
          for await (const event of readChatStream(res)) {
            if (inactive()) return;
            updateState(applyChatEvent(stateRef.current, event));
          }
        }
        // An empty or truncated response can end without a terminal event.
        if (!inactive() && stateRef.current.status === 'streaming') fail();
      } catch (err) {
        if (inactive()) return;
        fail();
        throw err;
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
        }
      }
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
      const current = stateRef.current;
      const body = {
        ...buildTurnRequestBody({
          sessionId: extras?.sessionId ?? sessionId,
          userMessage: text,
          audience,
          locale: extras?.locale ?? locale,
          persistence,
          currentMessages: current.messages,
        }),
        ...(extras?.extraBody ?? {}),
      };

      updateState(pushUserMessage(current, text));
      await post('turn', turnUrl ?? `/chat/${chatName}/turn`, body);
    },
    [audience, chatName, locale, persistence, post, sessionId, turnUrl, updateState],
  );

  const postDecision = useCallback(
    async (decision: 'confirm' | 'reject', actionId?: string) => {
      const current = stateRef.current;
      const pc = current.pendingConfirmation;
      if (!pc) return;
      if (!pc.inputSchemaHash) {
        // The server requires the echoed hash even when it loads input from storage.
        updateState({ ...current, status: 'error' });
        return;
      }
      updateState({ ...current, status: 'streaming' });
      await post('decision', confirmUrl ?? `/chat/${chatName}/confirm`, {
        actionId: actionId ?? pc.actionId,
        inputSchemaHash: pc.inputSchemaHash,
        decision,
      });
    },
    [chatName, confirmUrl, post, updateState],
  );

  const confirm = useCallback(
    (actionId?: string) => postDecision('confirm', actionId),
    [postDecision],
  );

  const decline = useCallback(
    (actionId?: string) => postDecision('reject', actionId),
    [postDecision],
  );

  // Abort any in-flight request/stream and reset status to idle.
  const cancel = useCallback(() => {
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    updateState({ ...stateRef.current, status: 'idle' });
  }, [updateState]);

  return {
    messages: state.messages,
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
