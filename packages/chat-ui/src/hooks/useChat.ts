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
  type ChatUiMessage,
  type ChatUiPendingConfirmation,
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
  const [state, setState] = useState<ChatUiState>(initialChatUiState);
  // Mirror current pending so confirm()/decline() read the latest inputSchemaHash.
  const pendingRef = useRef<ChatUiPendingConfirmation | null>(state.pendingConfirmation);
  pendingRef.current = state.pendingConfirmation;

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

  const beginRequest = useCallback((): AbortController => {
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    return controller;
  }, []);

  const consumeEventStream = useCallback(
    async (res: Response, controller: AbortController): Promise<void> => {
      let queued: ChatEvent[] = [];
      let flushScheduled = false;

      const flush = () => {
        flushScheduled = false;
        if (queued.length === 0 || controller.signal.aborted || unmountedRef.current) {
          queued = [];
          return;
        }
        const batch = queued;
        queued = [];
        setState((prev) => {
          let next = prev;
          for (const item of batch) {
            next = applyChatEvent(next, item);
          }
          return next;
        });
      };

      try {
        for await (const evt of readChatStream(res)) {
          if (controller.signal.aborted || unmountedRef.current) break;
          queued.push(evt);
          if (!flushScheduled) {
            flushScheduled = true;
            queueMicrotask(flush);
          }
        }
      } finally {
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
      let snapshot: ChatUiMessage[] = [];
      setState((prev) => {
        snapshot = prev.messages;
        return pushUserMessage(prev, text);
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
          setState((prev) => ({ ...prev, status: 'error' }));
          return;
        }

        const contentType = res.headers.get('content-type') ?? '';
        if (contentType.startsWith('application/json')) {
          const payload = (await res.json()) as { events: ChatEvent[] };
          if (controller.signal.aborted || unmountedRef.current) return;
          setState((prev) => {
            let next = prev;
            for (const evt of payload.events) {
              next = applyChatEvent(next, evt);
            }
            return next;
          });
          return;
        }

        await consumeEventStream(res, controller);
      } catch (err) {
        if (controller.signal.aborted || unmountedRef.current || isAbortError(err)) return;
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
        setState((prev) => ({ ...prev, status: 'error' }));
        return;
      }
      const controller = beginRequest();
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
          signal: controller.signal,
        });

        if (controller.signal.aborted || unmountedRef.current) return;

        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          setState((prev) => ({ ...prev, status: 'error', pendingConfirmation: null }));
          return;
        }

        const contentType = res.headers.get('content-type') ?? '';
        if (contentType.startsWith('application/json')) {
          const payload = (await res.json()) as { events: ChatEvent[] };
          if (controller.signal.aborted || unmountedRef.current) return;
          setState((prev) => {
            let next = prev;
            for (const evt of payload.events) {
              next = applyChatEvent(next, evt);
            }
            return next;
          });
          return;
        }

        await consumeEventStream(res, controller);
      } catch (err) {
        if (controller.signal.aborted || unmountedRef.current || isAbortError(err)) return;
        throw err;
      } finally {
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
        }
      }
    },
    [beginRequest, chatName, confirmUrl, consumeEventStream],
  );

  const confirm = useCallback(
    async (actionId?: string) => {
      const pc = pendingRef.current;
      if (!pc) return;
      await postDecision('confirm', pc, actionId ?? pc.actionId);
    },
    [postDecision],
  );

  const decline = useCallback(
    async (actionId?: string) => {
      const pc = pendingRef.current;
      if (!pc) return;
      await postDecision('reject', pc, actionId ?? pc.actionId);
    },
    [postDecision],
  );

  // Abort any in-flight request/stream and reset status to idle.
  const cancel = useCallback(() => {
    activeAbortRef.current?.abort();
    activeAbortRef.current = null;
    setState((prev) => ({ ...prev, status: 'idle' }));
  }, []);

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
